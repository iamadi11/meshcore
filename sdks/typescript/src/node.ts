/**
 * `MeshNode`: the application API of docs/development/api.md on top of the engine,
 * store and sync sessions. Browsers cannot listen, so this node always dials (WebSocket
 * client); `accept(pipe)` exists for custom transports and tests.
 */
import { base64Decode, base64Encode, fromHex, toHex, utf8Decode, utf8Encode, utf8Length } from './bytes.ts';
import { blobHash, Identity, randomBytes, workspaceId } from './crypto.ts';
import { IngestError, Workspace } from './engine.ts';
import { jsonToValue, JsonValueError, sortedObject, valueToJson, type Json } from './json.ts';
import { openWebSocketPipe, type MessagePipe } from './pipe.ts';
import {
  decodeSignedOp,
  decodeTicket,
  encodeSignedOp,
  encodeTicket,
  LIMITS,
  parseAssignableRole,
  ProtoError,
  roleRank,
  signOp,
  type Body,
  type SignedOp,
} from './proto.ts';
import { PeerConnection, SecureSession, type SyncHost } from './session.ts';
import { MemoryStore, type Store } from './store.ts';

export type ErrorCodeApi =
  | 'bad_args'
  | 'unknown_workspace'
  | 'not_authorized'
  | 'invalid_op'
  | 'not_found'
  | 'io'
  | 'network'
  | 'unknown_method';

/** API error; `toJSON()` gives `{"error": {"code", "message"}}`. */
export class MeshError extends Error {
  readonly code: ErrorCodeApi;
  constructor(code: ErrorCodeApi, message: string) {
    super(message);
    this.name = 'MeshError';
    this.code = code;
  }
  toJSON(): Json {
    return { error: { code: this.code, message: this.message } };
  }
}

export type MeshEvent =
  | { type: 'op'; ws: string; op: string; kind: string; author: string; local: boolean }
  | { type: 'peer'; peer: string; addr: string; state: 'connected' | 'disconnected'; error?: string }
  | { type: 'synced'; ws: string; peer: string }
  | { type: 'rejected'; ws: string; peer: string; error: string };

export interface MeshNodeOptions {
  store?: Store;
  /** Use this identity seed instead of the stored/generated one (it is persisted if none is stored). */
  seed?: Uint8Array;
  agent?: string;
  /** Wall clock in ms (tests). */
  now?: () => number;
  /** Addresses put into tickets created by `invite` (this node cannot listen itself). */
  advertiseAddrs?: string[];
  /** Redial addresses of persisted join tickets on start (default true). */
  autoConnect?: boolean;
  handshakeTimeoutMs?: number;
  pingIntervalMs?: number;
  idleTimeoutMs?: number;
  maxBlobSize?: number;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  /** WebSocket constructor (defaults to the global one). */
  WebSocket?: unknown;
}

interface ConnInfo {
  peer: string | null;
  addr: string;
  dir: 'out' | 'in';
  state: 'handshaking' | 'connected' | 'disconnected' | 'failed';
  error?: string;
}

interface Joining {
  peer: string;
  addrs: string[];
}

const HEX32 = /^[0-9a-f]{64}$/;
const DEFAULT_MAX_BLOB = 64 * 1024 * 1024;

type Args = Record<string, unknown>;

function argStr(a: Args, k: string): string {
  const v = a[k];
  if (typeof v !== 'string') throw new MeshError('bad_args', `"${k}" must be a string`);
  return v;
}
function argId(a: Args, k: string): string {
  const v = argStr(a, k);
  if (!HEX32.test(v)) throw new MeshError('bad_args', `"${k}" must be 64 lowercase hex characters`);
  return v;
}
function argUint(a: Args, k: string): number {
  const v = a[k];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new MeshError('bad_args', `"${k}" must be a non-negative integer`);
  }
  return v;
}
function checkId(v: string, k: string): string {
  if (!HEX32.test(v)) throw new MeshError('bad_args', `"${k}" must be 64 lowercase hex characters`);
  return v;
}

/** Split `text` into pieces of at most `max` UTF-8 bytes on scalar-value boundaries. */
function splitUtf8(text: string, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  let n = 0;
  for (const ch of text) {
    const l = utf8Length(ch);
    if (n + l > max) {
      out.push(cur);
      cur = '';
      n = 0;
    }
    cur += ch;
    n += l;
  }
  if (cur !== '') out.push(cur);
  return out;
}

function unref(t: ReturnType<typeof setTimeout>): void {
  (t as { unref?: () => void }).unref?.();
}

export class MeshNode implements SyncHost {
  readonly identity: Identity;
  readonly peerIdHex: string;
  readonly store: Store;
  readonly agent: string;
  readonly maxBlobSize: number;
  readonly #opts: MeshNodeOptions;
  readonly #now: () => number;
  readonly #replicas = new Map<string, Workspace>();
  readonly #joining = new Map<string, Joining>();
  readonly #conns = new Set<PeerConnection>();
  readonly #connInfos: ConnInfo[] = [];
  readonly #listeners = new Set<(e: MeshEvent) => void>();
  readonly #persistChains = new Map<string, Promise<void>>();
  readonly #dialers = new Map<string, { stop: () => void }>();
  #closed = false;

  private constructor(identity: Identity, store: Store, opts: MeshNodeOptions) {
    this.identity = identity;
    this.peerIdHex = toHex(identity.peerId);
    this.store = store;
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
    this.agent = opts.agent ?? 'meshcore-ts/0.1';
    this.maxBlobSize = opts.maxBlobSize ?? DEFAULT_MAX_BLOB;
  }

  /** Open a node: load (or create and persist) the identity, then replay stored workspaces. */
  static async create(opts: MeshNodeOptions = {}): Promise<MeshNode> {
    const store = opts.store ?? new MemoryStore();
    let seed = await store.getKv('identity');
    if (seed === null || seed.length !== 32) {
      seed = opts.seed ?? randomBytes(32);
      await store.setKv('identity', seed);
    } else if (opts.seed) {
      seed = opts.seed;
    }
    const node = new MeshNode(new Identity(seed), store, opts);
    await node.#load();
    return node;
  }

  async #load(): Promise<void> {
    for (const ws of await this.store.listWorkspaces()) {
      const rep = new Workspace(fromHex(ws));
      this.#replicas.set(ws, rep);
      for (const b of await this.store.loadOps(ws)) {
        try {
          rep.ingest(decodeSignedOp(b), this.#now());
        } catch {
          /* a stored op that no longer validates is skipped */
        }
      }
      const t = await this.store.getKv(`ticket:${ws}`);
      if (t !== null) {
        try {
          const ticket = decodeTicket(utf8Decode(t));
          this.#joining.set(ws, { peer: toHex(ticket.peer), addrs: ticket.addrs });
        } catch {
          /* ignore a corrupt ticket */
        }
      }
    }
    if (this.#opts.autoConnect ?? true) {
      for (const j of this.#joining.values()) for (const a of j.addrs) this.#dial(a, j.peer);
    }
  }

  // ------------------------------------------------------------ events

  /** Subscribe to events; returns an unsubscribe function. */
  on(listener: (e: MeshEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  subscribe(listener: (e: MeshEvent) => void): () => void {
    return this.on(listener);
  }
  #emit(e: MeshEvent): void {
    for (const l of this.#listeners) {
      try {
        l(e);
      } catch {
        /* listener errors are not our concern */
      }
    }
  }

  // ------------------------------------------------------------ JSON dispatch

  /** Dispatch an api.md method with JSON args; throws MeshError on failure. */
  async call(method: string, args: unknown = {}): Promise<Json> {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new MeshError('bad_args', 'args must be an object');
    }
    const a = args as Args;
    switch (method) {
      case 'peer_id':
        return this.peerId();
      case 'create_workspace':
        return this.createWorkspace(argStr(a, 'name'));
      case 'workspaces':
        return this.workspaces();
      case 'members':
        return this.members(argId(a, 'ws'));
      case 'set_role':
        return this.setRole(argId(a, 'ws'), argId(a, 'peer'), argStr(a, 'role'));
      case 'invite':
        return this.invite(argId(a, 'ws'), argId(a, 'peer'), argStr(a, 'role'));
      case 'join':
        return this.join(argStr(a, 'ticket'));
      case 'put':
        return this.put(argId(a, 'ws'), argStr(a, 'coll'), argStr(a, 'id'), a['fields']);
      case 'delete':
        return this.delete(argId(a, 'ws'), argStr(a, 'coll'), argStr(a, 'id'));
      case 'get':
        return this.get(argId(a, 'ws'), argStr(a, 'coll'), argStr(a, 'id'));
      case 'list':
        return this.list(argId(a, 'ws'), argStr(a, 'coll'));
      case 'text_insert':
        return this.textInsert(argId(a, 'ws'), argStr(a, 'coll'), argStr(a, 'id'), argStr(a, 'field'), argUint(a, 'pos'), argStr(a, 'text'));
      case 'text_delete':
        return this.textDelete(argId(a, 'ws'), argStr(a, 'coll'), argStr(a, 'id'), argStr(a, 'field'), argUint(a, 'pos'), argUint(a, 'len'));
      case 'text':
        return this.text(argId(a, 'ws'), argStr(a, 'coll'), argStr(a, 'id'), argStr(a, 'field'));
      case 'blob_put': {
        let data: Uint8Array;
        try {
          data = base64Decode(argStr(a, 'data_b64'));
        } catch (e) {
          if (e instanceof MeshError) throw e;
          throw new MeshError('bad_args', 'data_b64 is not valid base64');
        }
        return this.blobPut(argId(a, 'ws'), data);
      }
      case 'blob_get': {
        const d = await this.blobGet(argId(a, 'ws'), argId(a, 'hash'));
        return d === null ? null : { data_b64: base64Encode(d) };
      }
      case 'blob_fetch':
        return this.blobFetch(argId(a, 'ws'), argId(a, 'hash'));
      case 'connect': {
        const p = a['peer'];
        if (p !== undefined && p !== null && typeof p !== 'string') throw new MeshError('bad_args', '"peer" must be a string');
        return this.connect(argStr(a, 'addr'), typeof p === 'string' ? checkId(p, 'peer') : undefined);
      }
      case 'history': {
        const l = a['limit'];
        return this.history(argId(a, 'ws'), l === undefined || l === null ? undefined : argUint(a, 'limit'));
      }
      case 'status':
        return this.status();
      default:
        throw new MeshError('unknown_method', `unknown method "${method}"`);
    }
  }

  /** Like `call`, but returns `{"error": {...}}` instead of throwing (api.md error shape). */
  async callJson(method: string, args: unknown = {}): Promise<Json> {
    try {
      return await this.call(method, args);
    } catch (e) {
      if (e instanceof MeshError) return e.toJSON();
      return { error: { code: 'io', message: e instanceof Error ? e.message : String(e) } };
    }
  }

  // ------------------------------------------------------------ helpers

  #replica(ws: string): Workspace {
    const r = this.#replicas.get(checkId(ws, 'ws'));
    if (!r) throw new MeshError('unknown_workspace', 'unknown workspace');
    return r;
  }
  #held(ws: string): Workspace {
    const r = this.#replica(ws);
    if (r.owner === null) throw new MeshError('unknown_workspace', 'workspace not synced yet');
    return r;
  }

  #persist(ws: string, ops: SignedOp[]): Promise<void> {
    const prev = this.#persistChains.get(ws) ?? Promise.resolve();
    const next = prev.then(() => this.store.appendOps(ws, ops.map(encodeSignedOp)));
    this.#persistChains.set(ws, next.catch(() => {}));
    return next;
  }

  /** Persist, notify and forward newly applied ops. */
  async #afterApplied(ws: string, ops: SignedOp[], from: PeerConnection | null, localId: string | null): Promise<void> {
    if (ops.length === 0) return;
    try {
      await this.#persist(ws, ops);
    } catch (e) {
      throw new MeshError('io', e instanceof Error ? e.message : 'store failure');
    }
    for (const c of this.#conns) if (c !== from) c.forward(ws, ops);
    for (const o of ops) {
      this.#emit({ type: 'op', ws, op: o.idHex, kind: o.op.body.t, author: toHex(o.op.author), local: o.idHex === localId });
    }
    if (ops.some((o) => o.op.body.t === 'member' || o.op.body.t === 'genesis')) this.#membershipChanged(ws);
  }

  /** Start syncing with connected peers that became members. */
  #membershipChanged(ws: string): void {
    for (const c of this.#conns) {
      if (c.version !== null && !c.hasSentSync(ws) && this.syncTargets(c.peer).includes(ws)) c.sendSync(ws);
      c.retryDeferred(ws);
    }
  }

  async #commit(ws: string, body: Body): Promise<string> {
    const rep = this.#held(ws);
    let s: SignedOp;
    try {
      s = signOp(this.identity, rep.prepare(this.identity.peerId, body, this.#now()));
    } catch (e) {
      if (e instanceof ProtoError) throw new MeshError('bad_args', e.message);
      throw e;
    }
    let applied: SignedOp[];
    try {
      const r = rep.ingest(s, this.#now());
      applied = r.status === 'applied' ? r.ops : [];
    } catch (e) {
      if (e instanceof IngestError) {
        throw new MeshError(e.kind === 'Unauthorized' ? 'not_authorized' : 'invalid_op', e.kind);
      }
      throw e;
    }
    await this.#afterApplied(ws, applied, null, s.idHex);
    return s.idHex;
  }

  // ------------------------------------------------------------ API methods

  peerId(): { peer_id: string } {
    return { peer_id: this.peerIdHex };
  }

  async createWorkspace(name: string): Promise<{ ws: string }> {
    const nonce = randomBytes(16);
    const ws = workspaceId(this.identity.peerId, nonce);
    let s: SignedOp;
    try {
      s = signOp(this.identity, {
        ws,
        author: this.identity.peerId,
        seq: 1,
        deps: [],
        ts: Math.floor(this.#now()) * 1024,
        body: { t: 'genesis', name, nonce },
      });
    } catch (e) {
      if (e instanceof ProtoError) throw new MeshError('bad_args', e.message);
      throw e;
    }
    const wsHex = toHex(ws);
    const rep = new Workspace(ws);
    rep.ingest(s, this.#now());
    this.#replicas.set(wsHex, rep);
    try {
      await this.store.addWorkspace(wsHex);
    } catch (e) {
      throw new MeshError('io', e instanceof Error ? e.message : 'store failure');
    }
    await this.#afterApplied(wsHex, [s], null, s.idHex);
    return { ws: wsHex };
  }

  workspaces(): Json[] {
    return [...this.#replicas].map(([ws, r]) => ({
      ws,
      name: r.name,
      owner: r.owner,
      role: r.owner === null ? 'none' : r.role(this.peerIdHex),
      ops: r.size,
    }));
  }

  members(ws: string): { [peer: string]: Json } {
    return sortedObject([...this.#replica(ws).members()]);
  }

  async setRole(ws: string, peer: string, role: string): Promise<{ op: string }> {
    const r = parseAssignableRole(role);
    if (r === null) throw new MeshError('bad_args', 'role must be admin, writer, reader or none');
    return { op: await this.#commit(ws, { t: 'member', peer: fromHex(checkId(peer, 'peer')), role: r }) };
  }

  async invite(ws: string, peer: string, role: string): Promise<{ ticket: string }> {
    await this.setRole(ws, peer, role);
    return { ticket: encodeTicket({ ws: fromHex(ws), peer: this.identity.peerId, addrs: this.#opts.advertiseAddrs ?? [] }) };
  }

  async join(ticket: string): Promise<{ ws: string }> {
    let t;
    try {
      t = decodeTicket(ticket);
    } catch (e) {
      throw new MeshError('bad_args', e instanceof Error ? e.message : 'invalid ticket');
    }
    const ws = toHex(t.ws);
    const peer = toHex(t.peer);
    if (!this.#replicas.has(ws)) this.#replicas.set(ws, new Workspace(t.ws));
    if (peer !== this.peerIdHex) this.#joining.set(ws, { peer, addrs: t.addrs });
    try {
      await this.store.addWorkspace(ws);
      await this.store.setKv(`ticket:${ws}`, utf8Encode(ticket.trim()));
    } catch (e) {
      throw new MeshError('io', e instanceof Error ? e.message : 'store failure');
    }
    for (const c of this.#conns) if (c.peer === peer && c.version !== null) c.sendSync(ws);
    if (peer !== this.peerIdHex) for (const a of t.addrs) this.#dial(a, peer);
    return { ws };
  }

  async put(ws: string, coll: string, id: string, fields: unknown): Promise<{ op: string }> {
    let v;
    try {
      v = jsonToValue(fields);
    } catch (e) {
      if (e instanceof JsonValueError) throw new MeshError('bad_args', e.message);
      throw e;
    }
    if (!(v instanceof Map)) throw new MeshError('bad_args', '"fields" must be an object');
    return { op: await this.#commit(ws, { t: 'rec.put', coll, id, fields: v }) };
  }

  async delete(ws: string, coll: string, id: string): Promise<{ op: string }> {
    return { op: await this.#commit(ws, { t: 'rec.del', coll, id }) };
  }

  get(ws: string, coll: string, id: string): { fields: Json } | null {
    const f = this.#replica(ws).get(coll, id);
    return f === null ? null : { fields: valueToJson(f) };
  }

  list(ws: string, coll: string): Json[] {
    return this.#replica(ws)
      .list(coll)
      .map(([id, f]) => ({ id, fields: valueToJson(f) }));
  }

  async textInsert(ws: string, coll: string, id: string, field: string, pos: number, text: string): Promise<{ op: string }> {
    if (text === '') throw new MeshError('bad_args', '"text" must not be empty');
    const rep = this.#held(ws);
    let op = '';
    let p = pos;
    for (const piece of splitUtf8(text, LIMITS.MAX_TEXT_BYTES)) {
      op = await this.#commit(ws, rep.textInsertBody(coll, id, field, p, piece));
      p = Math.min(p, rep.textCharIds(coll, id, field).length) + Array.from(piece).length;
    }
    return { op };
  }

  async textDelete(ws: string, coll: string, id: string, field: string, pos: number, len: number): Promise<{ op: string | null }> {
    const rep = this.#held(ws);
    let op: string | null = null;
    let remaining = len;
    while (remaining > 0) {
      const before = rep.textCharIds(coll, id, field).length;
      const body = rep.textDeleteBody(coll, id, field, pos, remaining);
      if (body === null) break;
      op = await this.#commit(ws, body);
      const removed = before - rep.textCharIds(coll, id, field).length;
      if (removed <= 0) break;
      remaining -= removed;
    }
    return { op };
  }

  text(ws: string, coll: string, id: string, field: string): { text: string | null } {
    return { text: this.#replica(ws).text(coll, id, field) };
  }

  async blobPut(ws: string, data: Uint8Array): Promise<{ hash: string; size: number }> {
    this.#replica(ws);
    if (data.length > this.maxBlobSize) throw new MeshError('bad_args', 'blob exceeds maximum size');
    const hash = toHex(blobHash(data));
    try {
      await this.store.putBlob(ws, hash, data);
    } catch (e) {
      throw new MeshError('io', e instanceof Error ? e.message : 'store failure');
    }
    return { hash, size: data.length };
  }

  async blobGet(ws: string, hash: string): Promise<Uint8Array | null> {
    this.#replica(ws);
    return this.store.getBlob(ws, checkId(hash, 'hash'));
  }

  /** Fetch a blob from connected members (hash-verified) and store it locally. */
  async blobFetch(ws: string, hash: string): Promise<{ hash: string; size: number }> {
    const rep = this.#replica(ws);
    checkId(hash, 'hash');
    const local = await this.store.getBlob(ws, hash);
    if (local !== null) return { hash, size: local.length };
    for (const c of [...this.#conns]) {
      if (rep.owner === null || roleRank(rep.role(c.peer)) < roleRank('reader')) continue;
      const data = await c.fetchBlob(ws, hash);
      if (data !== null) {
        await this.store.putBlob(ws, hash, data);
        return { hash, size: data.length };
      }
    }
    throw new MeshError('not_found', 'blob not available from connected members');
  }

  history(ws: string, limit?: number): Json[] {
    const ops = this.#replica(ws).ops();
    const out: Json[] = [];
    for (let i = ops.length - 1; i >= 0 && (limit === undefined || out.length < limit); i--) {
      const o = ops[i]!;
      const b = o.op.body;
      const e: { [k: string]: Json } = { op: o.idHex, author: toHex(o.op.author), seq: o.op.seq, ts: o.op.ts, kind: b.t };
      if (b.t !== 'genesis' && b.t !== 'member') {
        e['coll'] = b.coll;
        e['id'] = b.id;
      }
      out.push(e);
    }
    return out;
  }

  status(): Json {
    return {
      peer_id: this.peerIdHex,
      listen: [],
      connections: this.#connInfos
        .filter((c) => c.state === 'connected' || c.state === 'handshaking')
        .map((c) => {
          const o: { [k: string]: Json } = { peer: c.peer, addr: c.addr, dir: c.dir, state: c.state };
          if (c.error !== undefined) o['error'] = c.error;
          return o;
        }),
      workspaces: [...this.#replicas.keys()],
    };
  }

  // ------------------------------------------------------------ networking

  /** Dial `addr` (`ws://` or `wss://`) and complete the handshake; returns the remote peer id. */
  async connect(addr: string, expectedPeer?: string): Promise<{ peer: string }> {
    const conn = await this.#dialOnce(addr, expectedPeer);
    return { peer: conn.peer };
  }

  async #dialOnce(addr: string, expectedPeer?: string): Promise<PeerConnection> {
    if (this.#closed) throw new MeshError('network', 'node closed');
    if (!/^wss?:\/\//.test(addr)) {
      throw new MeshError('network', 'only ws:// and wss:// addresses can be dialled from this node');
    }
    let pipe: MessagePipe;
    try {
      pipe = await openWebSocketPipe(addr, { WebSocket: this.#opts.WebSocket, timeoutMs: this.#opts.handshakeTimeoutMs });
    } catch (e) {
      throw new MeshError('network', e instanceof Error ? e.message : 'connect failed');
    }
    return this.#attach(pipe, { initiator: true, addr, dir: 'out', expectedPeer });
  }

  /** Run a session as initiator over an existing pipe (custom transports, tests). */
  connectPipe(pipe: MessagePipe, opts: { addr?: string; expectedPeer?: string } = {}): Promise<PeerConnection> {
    return this.#attach(pipe, { initiator: true, addr: opts.addr ?? 'pipe', dir: 'out', expectedPeer: opts.expectedPeer });
  }

  /** Run a session as responder over an existing pipe (custom transports, tests). */
  accept(pipe: MessagePipe, opts: { addr?: string } = {}): Promise<PeerConnection> {
    return this.#attach(pipe, { initiator: false, addr: opts.addr ?? 'pipe', dir: 'in' });
  }

  async #attach(
    pipe: MessagePipe,
    o: { initiator: boolean; addr: string; dir: 'out' | 'in'; expectedPeer?: string | undefined },
  ): Promise<PeerConnection> {
    if (this.#closed) {
      pipe.close('node closed');
      throw new MeshError('network', 'node closed');
    }
    const session = new SecureSession(pipe, {
      initiator: o.initiator,
      identity: this.identity,
      ...(o.expectedPeer !== undefined ? { expectedPeer: fromHex(checkId(o.expectedPeer, 'peer')) } : {}),
      ...(this.#opts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: this.#opts.handshakeTimeoutMs } : {}),
      ...(this.#opts.pingIntervalMs !== undefined ? { pingIntervalMs: this.#opts.pingIntervalMs } : {}),
      ...(this.#opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: this.#opts.idleTimeoutMs } : {}),
    });
    const info: ConnInfo = { peer: o.expectedPeer ?? null, addr: o.addr, dir: o.dir, state: 'handshaking' };
    this.#connInfos.push(info);
    let conn: PeerConnection | null = null;
    session.onClose = (reason) => {
      const idx = this.#connInfos.indexOf(info);
      if (idx >= 0) this.#connInfos.splice(idx, 1);
      if (conn) {
        this.#conns.delete(conn);
        conn.closed();
        info.state = 'disconnected';
        this.#emit({
          type: 'peer',
          peer: conn.peer,
          addr: o.addr,
          state: 'disconnected',
          ...(reason !== undefined ? { error: reason } : {}),
        });
      } else {
        info.state = 'failed';
      }
    };
    let remote: Uint8Array;
    try {
      remote = await session.ready;
    } catch (e) {
      throw new MeshError('network', e instanceof Error ? e.message : 'handshake failed');
    }
    if (toHex(remote) === this.peerIdHex) {
      session.close('connected to self');
      throw new MeshError('network', 'connected to self');
    }
    conn = new PeerConnection(session, this, o.addr, o.dir);
    info.peer = conn.peer;
    info.state = 'connected';
    this.#conns.add(conn);
    this.#emit({ type: 'peer', peer: conn.peer, addr: o.addr, state: 'connected' });
    return conn;
  }

  /** Keep a connection to `addr` (expecting `peer`) with exponential backoff (1 s → 60 s). */
  #dial(addr: string, peer: string): void {
    if (this.#closed || this.#dialers.has(addr) || !/^wss?:\/\//.test(addr)) return;
    const initial = this.#opts.reconnectInitialMs ?? 1000;
    const max = this.#opts.reconnectMaxMs ?? 60_000;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backoff = initial;
    const schedule = (ms: number): void => {
      if (stopped || this.#closed) return;
      timer = setTimeout(attempt, ms);
      unref(timer);
    };
    const attempt = async (): Promise<void> => {
      if (stopped || this.#closed) return;
      if ([...this.#conns].some((c) => c.peer === peer)) {
        schedule(backoff);
        return;
      }
      try {
        const conn = await this.#dialOnce(addr, peer);
        backoff = initial;
        const prev = conn.session.onClose;
        conn.session.onClose = (reason) => {
          prev(reason);
          schedule(backoff);
        };
      } catch {
        schedule(backoff);
        backoff = Math.min(backoff * 2, max);
      }
    };
    this.#dialers.set(addr, {
      stop: () => {
        stopped = true;
        if (timer) clearTimeout(timer);
      },
    });
    void attempt();
  }

  /** Connected peers (hex). */
  connectedPeers(): string[] {
    return [...this.#conns].map((c) => c.peer);
  }

  /** Stop dialling and close all sessions (the store stays open). */
  close(): void {
    this.#closed = true;
    for (const d of this.#dialers.values()) d.stop();
    this.#dialers.clear();
    for (const c of [...this.#conns]) c.session.close('node closed');
  }

  /** Canonical state document of a workspace (semantics §8). */
  canonicalState(ws: string): Json {
    return this.#replica(ws).canonicalState();
  }

  /** Direct access to a replica (advanced use, tests). */
  replicaOf(ws: string): Workspace | undefined {
    return this.#replicas.get(ws);
  }

  // ------------------------------------------------------------ SyncHost

  syncTargets(peer: string): string[] {
    const out: string[] = [];
    for (const [ws, rep] of this.#replicas) {
      const j = this.#joining.get(ws);
      if (j && j.peer === peer) out.push(ws);
      else if (rep.owner !== null && roleRank(rep.role(peer)) >= roleRank('reader')) out.push(ws);
    }
    return out;
  }

  replica(ws: string): Workspace | undefined {
    return this.#replicas.get(ws);
  }

  async receiveOps(ws: string, ops: Uint8Array[], conn: PeerConnection): Promise<void> {
    const rep = this.#replicas.get(ws);
    if (!rep) return;
    const applied: SignedOp[] = [];
    let incomplete = false; // ops we could not apply yet: ask this peer again shortly
    for (const b of ops) {
      let s: SignedOp;
      try {
        s = decodeSignedOp(b);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'invalid op';
        conn.sendError('invalid_op', ws, msg);
        this.#emit({ type: 'rejected', ws, peer: conn.peer, error: msg });
        continue;
      }
      try {
        const r = rep.ingest(s, this.#now());
        if (r.status === 'applied') applied.push(...r.ops);
        else if (r.status === 'pending') incomplete = true;
      } catch (e) {
        if (!(e instanceof IngestError)) throw e;
        if (e.transient) {
          incomplete = true;
          continue;
        }
        conn.sendError(e.code, ws, e.kind);
        this.#emit({ type: 'rejected', ws, peer: conn.peer, error: e.kind });
      }
    }
    await this.#afterApplied(ws, applied, conn, null);
    if (applied.length > 0) conn.noteProgress(ws);
    if (incomplete) conn.scheduleResync(ws);
  }

  blob(ws: string, hash: string): Promise<Uint8Array | null> {
    return this.store.getBlob(ws, hash);
  }

  onSynced(ws: string, conn: PeerConnection): void {
    this.#emit({ type: 'synced', ws, peer: conn.peer });
  }

  /** Remote `error` messages are informational; sync retries happen on membership changes. */
  onRemoteError(_conn: PeerConnection, _code: string, _ws: string | null, _msg: string): void {}
}
