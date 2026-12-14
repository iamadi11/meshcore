/**
 * Secure sessions (wire spec §4.2–§4.3) and the sync protocol (§4.4–§4.6).
 *
 * `SecureSession`: Noise XX handshake with identity proofs over a MessagePipe, then a
 * record stream (`u32 BE length ‖ MDCBOR message`, ≤ 1 MiB) split into Noise transport
 * messages with ≤ 65519-byte plaintext chunks; keepalive ping/pong and idle close.
 *
 * `PeerConnection`: the per-peer sync state machine (hello, sync, ops, synced, live
 * forwarding, blobs, errors) on top of a SecureSession, driven by a `SyncHost`.
 */
import { bytesEqual, concat, fromHex, toHex } from './bytes.ts';
import { blobHash, type Identity } from './crypto.ts';
import type { Workspace } from './engine.ts';
import { CipherState, MAX_NOISE_MESSAGE, NoiseError, TAGLEN, XXHandshake } from './noise.ts';
import type { MessagePipe } from './pipe.ts';
import {
  decodeIdentityProof,
  decodeMessage,
  encodeIdentityProof,
  encodeMessage,
  encodeSignedOp,
  errorMessage,
  LIMITS,
  makeIdentityProof,
  PROTOCOL_VERSION,
  ProtoError,
  roleRank,
  verifyIdentityProof,
  type ErrorCode,
  type Message,
  type SignedOp,
  type VersionVector,
} from './proto.ts';

export const MAX_CHUNK_PLAINTEXT = MAX_NOISE_MESSAGE - TAGLEN; // 65519
export const SUPPORTED_VERSIONS = [PROTOCOL_VERSION];

export interface SessionOptions {
  initiator: boolean;
  identity: Identity;
  /** Abort unless the remote proves this PeerId (required when dialling a known peer). */
  expectedPeer?: Uint8Array;
  handshakeTimeoutMs?: number;
  pingIntervalMs?: number;
  idleTimeoutMs?: number;
}

/** Reassembly buffer for the record stream (bounded by the caller). */
class ByteQueue {
  #chunks: Uint8Array[] = [];
  length = 0;
  push(b: Uint8Array): void {
    if (b.length === 0) return;
    this.#chunks.push(b);
    this.length += b.length;
  }
  peek(n: number): Uint8Array {
    return this.#read(n, false);
  }
  take(n: number): Uint8Array {
    return this.#read(n, true);
  }
  #read(n: number, consume: boolean): Uint8Array {
    const out = new Uint8Array(n);
    let o = 0;
    let i = 0;
    while (o < n) {
      const c = this.#chunks[i]!;
      const k = Math.min(c.length, n - o);
      out.set(c.subarray(0, k), o);
      o += k;
      if (consume) {
        if (k === c.length) this.#chunks.shift();
        else this.#chunks[0] = c.subarray(k);
      } else i++;
    }
    if (consume) this.length -= n;
    return out;
  }
}

/** Delay before re-requesting sync after receiving ops with missing dependencies. */
export const RESYNC_DELAY_MS = 1000;
/** Backoff cap and give-up threshold for resyncs that make no progress (as in the Rust node). */
export const RESYNC_MAX_DELAY_MS = 300_000;
export const RESYNC_MAX_IDLE = 5;
/** Backlog streaming: pause while more than this many bytes are queued on the pipe. */
const STREAM_WINDOW_BYTES = 2 * 1024 * 1024;
/** A remaining backlog of at most this many ops is sent together with the live subscription. */
const INLINE_TAIL = 1024;

interface ResyncState {
  scheduled: boolean;
  fired: boolean;
  progressed: boolean;
  delay: number;
  idle: number;
}

function unref(t: ReturnType<typeof setTimeout>): void {
  (t as { unref?: () => void }).unref?.();
}

/** Encrypted, authenticated session with one remote peer. */
export class SecureSession {
  readonly initiator: boolean;
  /** Resolves with the remote PeerId once the handshake (incl. identity proofs) completes. */
  readonly ready: Promise<Uint8Array>;
  remotePeer: Uint8Array | null = null;
  #onMessage: ((m: Message) => void) | null = null;
  #inbox: Message[] = [];
  /** Called once when the session ends (with a reason for abnormal ends). */
  onClose: (reason?: string) => void = () => {};

  readonly #pipe: MessagePipe;
  readonly #identity: Identity;
  readonly #expected: Uint8Array | undefined;
  readonly #hs: XXHandshake;
  #send: CipherState | null = null;
  #recv: CipherState | null = null;
  readonly #rx = new ByteQueue();
  #closed = false;
  #resolveReady!: (p: Uint8Array) => void;
  #rejectReady!: (e: Error) => void;
  #hsTimer: ReturnType<typeof setTimeout> | null = null;
  #keepalive: ReturnType<typeof setInterval> | null = null;
  #lastRecv = Date.now();
  #lastSend = Date.now();
  #pingN = 0;
  readonly #pingIntervalMs: number;
  readonly #idleTimeoutMs: number;

  constructor(pipe: MessagePipe, opts: SessionOptions) {
    this.#pipe = pipe;
    this.initiator = opts.initiator;
    this.#identity = opts.identity;
    this.#expected = opts.expectedPeer;
    this.#pingIntervalMs = opts.pingIntervalMs ?? 20_000;
    this.#idleTimeoutMs = opts.idleTimeoutMs ?? 60_000;
    this.#hs = new XXHandshake({ initiator: opts.initiator });
    this.ready = new Promise((res, rej) => {
      this.#resolveReady = res;
      this.#rejectReady = rej;
    });
    this.ready.catch(() => {}); // observed via onClose as well
    this.#hsTimer = setTimeout(() => this.close('handshake timeout'), opts.handshakeTimeoutMs ?? 10_000);
    pipe.setHandlers({
      message: (d) => this.#onPipeMessage(d),
      close: (reason) => this.#finish(reason ?? 'closed by remote'),
    });
    if (this.initiator && !this.#closed) this.#guard(() => this.#pipe.send(this.#hs.writeMessage(new Uint8Array(0))));
  }

  /** Install the record handler; records received before this call are delivered now. */
  setMessageHandler(h: (m: Message) => void): void {
    this.#onMessage = h;
    const q = this.#inbox;
    this.#inbox = [];
    for (const m of q) h(m);
  }

  get established(): boolean {
    return this.#send !== null && !this.#closed;
  }
  get closed(): boolean {
    return this.#closed;
  }

  #guard(f: () => void): void {
    try {
      f();
    } catch (e) {
      this.close(e instanceof Error ? e.message : 'error');
    }
  }

  #onPipeMessage(d: Uint8Array): void {
    if (this.#closed) return;
    this.#guard(() => {
      if (this.#recv === null) this.#onHandshake(d);
      else this.#onTransport(d);
    });
  }

  #proofPayload(): Uint8Array {
    return encodeIdentityProof(makeIdentityProof(this.#identity, this.#hs.localStatic));
  }

  #checkProof(payload: Uint8Array): Uint8Array {
    const rs = this.#hs.remoteStatic;
    if (rs === null) throw new NoiseError('missing remote static key');
    const p = decodeIdentityProof(payload);
    if (!verifyIdentityProof(p, rs)) throw new NoiseError('identity proof invalid');
    if (this.#expected && !bytesEqual(this.#expected, p.id)) throw new NoiseError('unexpected peer identity');
    return p.id;
  }

  #onHandshake(d: Uint8Array): void {
    if (d.length > LIMITS.MAX_HANDSHAKE_MSG) throw new NoiseError('handshake message too large');
    const payload = this.#hs.readMessage(d);
    if (this.initiator) {
      // message 2: responder proof; reply with message 3 carrying ours.
      this.remotePeer = this.#checkProof(payload);
      this.#pipe.send(this.#hs.writeMessage(this.#proofPayload()));
    } else if (!this.#hs.isFinished) {
      // message 1 (payload ignored; spec: empty); reply with message 2.
      this.#pipe.send(this.#hs.writeMessage(this.#proofPayload()));
      return;
    } else {
      this.remotePeer = this.#checkProof(payload);
    }
    const { send, recv } = this.#hs.split();
    this.#send = send;
    this.#recv = recv;
    if (this.#hsTimer) clearTimeout(this.#hsTimer);
    this.#hsTimer = null;
    this.#lastRecv = this.#lastSend = Date.now();
    const period = Math.max(10, Math.min(this.#pingIntervalMs, this.#idleTimeoutMs) / 4);
    this.#keepalive = setInterval(() => this.#tick(), period);
    unref(this.#keepalive);
    this.#resolveReady(this.remotePeer);
  }

  #tick(): void {
    const now = Date.now();
    if (now - this.#lastRecv >= this.#idleTimeoutMs) {
      this.close('idle timeout');
      return;
    }
    if (now - this.#lastSend >= this.#pingIntervalMs) this.#guard(() => this.send({ t: 'ping', n: this.#pingN++ }));
  }

  #onTransport(d: Uint8Array): void {
    const pt = this.#recv!.decrypt(d);
    this.#lastRecv = Date.now();
    this.#rx.push(pt);
    for (;;) {
      if (this.#rx.length < 4) return;
      const h = this.#rx.peek(4);
      const len = ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
      if (len > LIMITS.MAX_RECORD_BYTES) throw new ProtoError('TooLarge', 'record length exceeds limit');
      if (this.#rx.length < 4 + len) return;
      this.#rx.take(4);
      const rec = this.#rx.take(len);
      let m: Message;
      try {
        m = decodeMessage(rec);
      } catch (e) {
        // A malformed known message: report and continue (record boundaries stay intact).
        this.#trySend(errorMessage('bad_message', null, e instanceof Error ? e.message : 'bad message'));
        this.#badMessages++;
        if (this.#badMessages > 16) throw new Error('too many malformed messages');
        continue;
      }
      if (m.t === 'ping') {
        this.#trySend({ t: 'pong', n: m.n });
        continue;
      }
      if (m.t === 'pong') continue;
      if (this.#onMessage) this.#onMessage(m);
      else if (this.#inbox.length < 1024) this.#inbox.push(m);
      else throw new Error('inbox overflow');
      if (this.#closed) return;
    }
  }
  #badMessages = 0;

  #trySend(m: Message): void {
    try {
      this.send(m);
    } catch {
      /* closing */
    }
  }

  /** Send one message as a record. Throws if the session is not established. */
  send(m: Message): void {
    if (this.#closed || this.#send === null) throw new Error('session not established');
    const body = encodeMessage(m);
    if (body.length > LIMITS.MAX_RECORD_BYTES) throw new ProtoError('TooLarge', 'record');
    const len = body.length;
    const rec = concat(Uint8Array.of((len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff), body);
    for (let o = 0; o < rec.length; o += MAX_CHUNK_PLAINTEXT) {
      this.#pipe.send(this.#send.encrypt(rec.subarray(o, Math.min(rec.length, o + MAX_CHUNK_PLAINTEXT))));
    }
    this.#lastSend = Date.now();
  }

  /** Bytes queued on the underlying pipe (0 if the pipe cannot tell). */
  get bufferedAmount(): number {
    return this.#pipe.bufferedAmount?.() ?? 0;
  }

  close(reason?: string): void {
    if (this.#closed) return;
    this.#pipe.close(reason);
    this.#finish(reason);
  }

  #finish(reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#hsTimer) clearTimeout(this.#hsTimer);
    if (this.#keepalive) clearInterval(this.#keepalive);
    this.#rejectReady(new Error(reason ?? 'session closed'));
    this.onClose(reason);
  }
}

// ---------------------------------------------------------------- sync protocol

/** What a PeerConnection needs from the node. */
export interface SyncHost {
  readonly agent: string;
  /** Workspace ids (hex) for which we should send `sync` to `peer` (member, or joining via its ticket). */
  syncTargets(peer: string): string[];
  /** Local replica of `ws` (a replica without genesis is being joined). */
  replica(ws: string): Workspace | undefined;
  /** Validate, ingest, persist and forward ops received from `conn`. */
  receiveOps(ws: string, ops: Uint8Array[], conn: PeerConnection): Promise<void>;
  /** A blob associated with `ws`, or null. */
  blob(ws: string, hash: string): Promise<Uint8Array | null>;
  readonly maxBlobSize: number;
  onSynced(ws: string, conn: PeerConnection): void;
  onRemoteError(conn: PeerConnection, code: string, ws: string | null, msg: string): void;
}

interface BlobFetch {
  chunks: Uint8Array[];
  received: number;
  total: number;
  resolve: (b: Uint8Array | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_OPS_MESSAGE_BYTES = LIMITS.MAX_RECORD_BYTES - 4096;

/** Sync protocol state machine for one established session. */
export class PeerConnection {
  readonly session: SecureSession;
  readonly peer: string;
  readonly addr: string;
  readonly dir: 'out' | 'in';
  readonly #host: SyncHost;
  version: number | null = null;
  readonly #sentSync = new Set<string>();
  /** Workspaces for which we sent `synced` (and now forward live ops). */
  readonly #live = new Set<string>();
  readonly #fetches = new Map<string, BlobFetch>();
  /** `sync` requests received while we were still joining the workspace. */
  readonly #deferredSync = new Map<string, VersionVector>();
  #queue: Promise<void> = Promise.resolve();
  blobTimeoutMs = 30_000;

  constructor(session: SecureSession, host: SyncHost, addr: string, dir: 'out' | 'in') {
    if (session.remotePeer === null) throw new Error('session not established');
    this.session = session;
    this.peer = toHex(session.remotePeer);
    this.#host = host;
    this.addr = addr;
    this.dir = dir;
    this.send({ t: 'hello', versions: SUPPORTED_VERSIONS, agent: host.agent });
    session.setMessageHandler((m) => {
      // Process records strictly in order, even when handlers are asynchronous.
      this.#queue = this.#queue.then(() => this.#handle(m)).catch((e: unknown) => {
        this.session.close(e instanceof Error ? e.message : 'internal error');
      });
    });
  }

  send(m: Message): boolean {
    if (this.session.closed) return false;
    try {
      this.session.send(m);
      return true;
    } catch {
      return false;
    }
  }

  sendError(code: ErrorCode, ws: string | null, msg: string): void {
    this.send(errorMessage(code, ws === null ? null : fromHex(ws), msg));
  }

  /** Send `sync{ws, vv}` once per workspace (rule §4.5.2 is the caller's responsibility). */
  sendSync(ws: string): void {
    if (this.version === null || this.#sentSync.has(ws)) return;
    const rep = this.#host.replica(ws);
    const vv: VersionVector = rep ? rep.versionVector() : [];
    if (this.send({ t: 'sync', ws: fromHex(ws), vv })) this.#sentSync.add(ws);
  }

  readonly #resync = new Map<string, ResyncState>();
  /** Workspaces whose backlog is being streamed to this peer. */
  readonly #streaming = new Set<string>();

  /** Ops from this peer were applied: resets the resync backoff for `ws`. */
  noteProgress(ws: string): void {
    const r = this.#resync.get(ws);
    if (r) r.progressed = true;
  }

  /**
   * Ask the peer for `ws` again later: it sent ops whose dependencies we lack or that we could
   * not buffer. One request per workspace is outstanding; the delay doubles (to 5 min) while
   * resyncs apply nothing, and after RESYNC_MAX_IDLE such rounds we stop for this session.
   */
  scheduleResync(ws: string): void {
    if (!this.#sentSync.has(ws)) return;
    let r = this.#resync.get(ws);
    if (!r) {
      r = { scheduled: false, fired: false, progressed: false, delay: RESYNC_DELAY_MS, idle: 0 };
      this.#resync.set(ws, r);
    }
    if (r.scheduled) return;
    if (!r.fired || r.progressed) {
      r.delay = RESYNC_DELAY_MS;
      r.idle = 0;
    } else {
      r.idle += 1;
      if (r.idle > RESYNC_MAX_IDLE) return;
      r.delay = Math.min(r.delay * 2, RESYNC_MAX_DELAY_MS);
    }
    r.scheduled = true;
    r.progressed = false;
    const st = r;
    unref(
      setTimeout(() => {
        st.scheduled = false;
        st.fired = true;
        const rep = this.#host.replica(ws);
        if (rep) this.send({ t: 'sync', ws: fromHex(ws), vv: rep.versionVector() });
      }, st.delay),
    );
  }

  hasSentSync(ws: string): boolean {
    return this.#sentSync.has(ws);
  }

  isLive(ws: string): boolean {
    return this.#live.has(ws);
  }

  /** Current role of the remote in `ws` is at least reader. */
  #remoteIsReader(rep: Workspace): boolean {
    return rep.owner !== null && roleRank(rep.role(this.peer)) >= roleRank('reader');
  }

  /** Send ops in `ops` batches (≤ 256 ops and ≤ ~1 MiB per record), preserving order. */
  sendOps(ws: string, ops: SignedOp[]): void {
    let batch: Uint8Array[] = [];
    let bytes = 0;
    const flush = (): void => {
      if (batch.length > 0) this.send({ t: 'ops', ws: fromHex(ws), ops: batch });
      batch = [];
      bytes = 0;
    };
    for (const o of ops) {
      const enc = encodeSignedOp(o);
      if (batch.length >= LIMITS.MAX_OPS_PER_BATCH || bytes + enc.length + 8 > MAX_OPS_MESSAGE_BYTES) flush();
      batch.push(enc);
      bytes += enc.length + 8;
    }
    flush();
  }

  /** Forward newly applied ops live if the remote is subscribed and still a reader. */
  forward(ws: string, ops: SignedOp[]): void {
    if (!this.#live.has(ws) || ops.length === 0) return;
    const rep = this.#host.replica(ws);
    if (!rep || !this.#remoteIsReader(rep)) {
      // No longer a reader: only tell the peer about its own role change, then stop.
      this.#live.delete(ws);
      this.sendOps(
        ws,
        ops.filter((o) => o.op.body.t === 'member' && toHex(o.op.body.peer) === this.peer),
      );
      return;
    }
    this.sendOps(ws, ops);
  }

  /** Request a blob from this peer; resolves null if missing/invalid/timeout. */
  fetchBlob(ws: string, hash: string): Promise<Uint8Array | null> {
    const key = `${ws}:${hash}`;
    const existing = this.#fetches.get(key);
    if (existing) {
      return new Promise((res) => {
        const prev = existing.resolve;
        existing.resolve = (b) => {
          prev(b);
          res(b);
        };
      });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#finishFetch(key, null), this.blobTimeoutMs);
      unref(timer);
      this.#fetches.set(key, { chunks: [], received: 0, total: -1, resolve, timer });
      if (!this.send({ t: 'blob.get', ws: fromHex(ws), hash: fromHex(hash) })) this.#finishFetch(key, null);
    });
  }

  #finishFetch(key: string, data: Uint8Array | null): void {
    const f = this.#fetches.get(key);
    if (!f) return;
    this.#fetches.delete(key);
    clearTimeout(f.timer);
    f.resolve(data);
  }

  /** Called when the session closed. */
  closed(): void {
    for (const k of [...this.#fetches.keys()]) this.#finishFetch(k, null);
  }

  async #handle(m: Message): Promise<void> {
    if (this.version === null) {
      if (m.t === 'unknown') return;
      if (m.t !== 'hello') {
        this.sendError('bad_message', null, 'expected hello');
        this.session.close('protocol violation: expected hello');
        return;
      }
      const common = m.versions.filter((v) => SUPPORTED_VERSIONS.includes(v));
      if (common.length === 0) {
        this.sendError('unsupported_version', null, 'no common protocol version');
        this.session.close('unsupported version');
        return;
      }
      this.version = Math.max(...common);
      for (const ws of this.#host.syncTargets(this.peer)) this.sendSync(ws);
      return;
    }
    switch (m.t) {
      case 'hello':
        return; // duplicate hello: ignore
      case 'sync':
        return this.#onSync(toHex(m.ws), m.vv);
      case 'ops': {
        const ws = toHex(m.ws);
        // Only accept ops inside a sync session (we asked, or the peer is subscribed): avoids
        // verifying unsolicited ops and does not reveal which workspaces are held.
        if (!this.#sentSync.has(ws) && !this.#live.has(ws)) {
          this.sendError('bad_message', ws, 'ops without a sync session');
          return;
        }
        if (!this.#host.replica(ws)) {
          this.sendError('unknown_workspace', ws, 'unknown workspace');
          return;
        }
        await this.#host.receiveOps(ws, m.ops, this);
        return;
      }
      case 'synced':
        this.#host.onSynced(toHex(m.ws), this);
        return;
      case 'blob.get':
        return this.#onBlobGet(toHex(m.ws), toHex(m.hash));
      case 'blob.data':
        return this.#onBlobData(toHex(m.ws), toHex(m.hash), m.offset, m.total, m.data);
      case 'blob.missing':
        this.#finishFetch(`${toHex(m.ws)}:${toHex(m.hash)}`, null);
        return;
      case 'error': {
        const ws = m.ws === null ? null : toHex(m.ws);
        // Our sync was refused: allow a later retry (e.g. once we have been granted a role).
        if (ws !== null && (m.code === 'not_member' || m.code === 'unknown_workspace')) this.#sentSync.delete(ws);
        this.#host.onRemoteError(this, m.code, ws, m.msg);
        return;
      }
      default:
        return; // unknown types are ignored (forward compatibility)
    }
  }

  /** Serve a `sync` that arrived before we held `ws` (called after ops were applied). */
  retryDeferred(ws: string): void {
    const vv = this.#deferredSync.get(ws);
    if (vv === undefined || this.#host.replica(ws)?.owner == null) return;
    this.#deferredSync.delete(ws);
    this.#onSync(ws, vv);
  }

  #onSync(ws: string, vv: VersionVector): void {
    const rep = this.#host.replica(ws);
    if (!rep) {
      this.sendError('unknown_workspace', ws, 'unknown workspace');
      return;
    }
    if (rep.owner === null) {
      // We are joining this workspace ourselves: answer once we hold it (see retryDeferred).
      if (this.#deferredSync.size < 1024) this.#deferredSync.set(ws, vv);
      if (this.#host.syncTargets(this.peer).includes(ws)) this.sendSync(ws);
      return;
    }
    if (!this.#remoteIsReader(rep)) {
      this.sendError('not_member', ws, 'peer is not a member');
      return;
    }
    if (this.#streaming.has(ws)) return; // a backlog stream for ws is already running
    this.#streaming.add(ws);
    // Pause live forwarding while streaming; the final step re-subscribes together with the
    // tail so live ops never overtake the backlog they depend on.
    this.#live.delete(ws);
    void this.#streamBacklog(ws, vv)
      .catch((e: unknown) => this.session.close(e instanceof Error ? e.message : 'internal error'))
      .finally(() => this.#streaming.delete(ws));
  }

  /** Stream what the peer lacks with flow control, then subscribe it to live ops. */
  async #streamBacklog(ws: string, theirs: VersionVector): Promise<void> {
    const vv = new Map<string, number>();
    for (const [p, s] of theirs) vv.set(toHex(p), s);
    for (;;) {
      const rep = this.#host.replica(ws);
      if (!rep || this.session.closed) return;
      if (!this.#remoteIsReader(rep)) {
        // Revoked while streaming (live forwarding was paused): still deliver the membership
        // ops that target this peer so it learns of the change (spec §4.5).
        this.sendOps(ws, rep.ops().filter((o) => o.op.body.t === 'member' && toHex(o.op.body.peer) === this.peer));
        this.sendError('not_member', ws, 'access revoked');
        return;
      }
      const ops = rep.opsMissingFrom([...vv].map(([p, s]) => [fromHex(p), s] as [Uint8Array, number]));
      if (ops.length <= INLINE_TAIL) {
        this.sendOps(ws, ops);
        this.send({ t: 'synced', ws: fromHex(ws) });
        this.#live.add(ws);
        this.sendSync(ws);
        return;
      }
      for (const o of ops) {
        const a = toHex(o.op.author);
        vv.set(a, Math.max(vv.get(a) ?? 0, o.op.seq));
      }
      for (let i = 0; i < ops.length; i += 128) {
        while (this.session.bufferedAmount > STREAM_WINDOW_BYTES) {
          if (this.session.closed) return;
          await new Promise((r) => setTimeout(r, 5));
        }
        this.sendOps(ws, ops.slice(i, i + 128));
        await new Promise((r) => setTimeout(r, 0)); // yield to other sessions and the UI
      }
    }
  }

  async #onBlobGet(ws: string, hash: string): Promise<void> {
    const rep = this.#host.replica(ws);
    if (!rep || rep.owner === null) {
      this.sendError('unknown_workspace', ws, 'unknown workspace');
      return;
    }
    if (!this.#remoteIsReader(rep)) {
      this.sendError('not_member', ws, 'peer is not a member');
      return;
    }
    const data = await this.#host.blob(ws, hash);
    if (data === null) {
      this.send({ t: 'blob.missing', ws: fromHex(ws), hash: fromHex(hash) });
      return;
    }
    const total = data.length;
    let offset = 0;
    do {
      const chunk = data.subarray(offset, Math.min(total, offset + LIMITS.MAX_BLOB_CHUNK));
      if (!this.send({ t: 'blob.data', ws: fromHex(ws), hash: fromHex(hash), offset, total, data: chunk })) return;
      offset += chunk.length;
    } while (offset < total);
  }

  #onBlobData(ws: string, hash: string, offset: number, total: number, data: Uint8Array): void {
    const key = `${ws}:${hash}`;
    const f = this.#fetches.get(key);
    if (!f) return; // unsolicited
    if (total > this.#host.maxBlobSize || (f.total !== -1 && f.total !== total) || offset !== f.received) {
      this.#finishFetch(key, null);
      return;
    }
    f.total = total;
    if (f.received + data.length > total) {
      this.#finishFetch(key, null);
      return;
    }
    f.chunks.push(data);
    f.received += data.length;
    if (f.received === total) {
      const bytes = concat(...f.chunks);
      this.#finishFetch(key, toHex(blobHash(bytes)) === hash ? bytes : null);
    }
  }
}
