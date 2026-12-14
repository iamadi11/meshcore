/**
 * Replication engine (pure, no I/O): causal ingest with the validity rules of
 * semantics §3, membership (§4), revocation-wins (§5), LWW records (§6), RGA text (§7)
 * and the canonical state document (§8).
 *
 * Invariant: the materialised state is a pure function of the set of valid ops.
 */
import { charLen, compareBytes, fromHex, toHex } from './bytes.ts';
import type { Value } from './cbor.ts';
import { sortedObject, type Json } from './json.ts';
import {
  isDataBody,
  LIMITS,
  encodeSignedOp,
  roleRank,
  type Body,
  type DelRange,
  type Op,
  type Role,
  type SignedOp,
  type VersionVector,
} from './proto.ts';
import { compareKeys, orderKey, State, type CharRef } from './state.ts';

/** Maximum number of ops buffered while waiting for missing deps. */
export const MAX_PENDING = 10_000;
/** Maximum buffered ops per author. */
export const MAX_PENDING_PER_AUTHOR = 2_000;
/** Maximum total encoded bytes of buffered ops. */
export const MAX_PENDING_BYTES = 64 * 1024 * 1024;
/** Maximum buffered bytes per author (one writer uses at most 1/8 of the byte budget). */
export const MAX_PENDING_BYTES_PER_AUTHOR = MAX_PENDING_BYTES / 8;
/** Buffered ops older than this are evicted under pressure (re-offered by a later sync). */
export const PENDING_TTL_MS = 10 * 60 * 1000;

interface PendingOp {
  op: SignedOp;
  at: number;
  bytes: number;
}

export type IngestErrorKind =
  | 'WrongWorkspace'
  | 'ChainBroken'
  | 'Equivocation'
  | 'TsNotMonotonic'
  | 'Genesis'
  | 'Unauthorized'
  | 'BadTextRef'
  | 'Deferred'
  | 'PendingFull'
  | 'NotPendable';

/** Why an op was rejected. All kinds except `Deferred`/`PendingFull` are permanent. */
export class IngestError extends Error {
  readonly kind: IngestErrorKind;
  constructor(kind: IngestErrorKind) {
    super(kind);
    this.name = 'IngestError';
    this.kind = kind;
  }
  /** Wire error code (protocol §4.4). */
  get code(): 'invalid_op' | 'rate_limited' {
    return this.transient ? 'rate_limited' : 'invalid_op';
  }
  /** Not judged invalid: the op may be accepted when offered again later. */
  get transient(): boolean {
    return this.kind === 'PendingFull' || this.kind === 'Deferred' || this.kind === 'NotPendable';
  }
}

export type Ingested =
  /** Newly applied ops in apply (topological) order: the op plus unblocked pending ops. */
  | { status: 'applied'; ops: SignedOp[] }
  | { status: 'duplicate' }
  | { status: 'pending' };

type Vv = Map<string, number>;

interface Entry {
  op: SignedOp;
  author: string;
  vv: Vv;
}

function vvMerge(into: Vv, other: Vv): void {
  for (const [p, s] of other) if (s > (into.get(p) ?? 0)) into.set(p, s);
}

/** Replica of one workspace. */
export class Workspace {
  readonly ws: Uint8Array;
  readonly wsHex: string;
  #owner: string | null = null;
  #name: string | null = null;
  readonly #entries = new Map<string, Entry>();
  readonly #order: string[] = [];
  readonly #byAuthorSeq = new Map<string, string>();
  readonly #memberOpsByTarget = new Map<string, string[]>();
  readonly #vv: Vv = new Map();
  readonly #heads = new Set<string>();
  #maxTs = 0;
  readonly #pending = new Map<string, PendingOp>();
  #pendingBytes = 0;
  /** Per author: buffered op count and bytes. */
  readonly #pendingByAuthor = new Map<string, { n: number; bytes: number }>();
  /** Missing dep → pending ops waiting for it. */
  readonly #waiting = new Map<string, Set<string>>();
  #state = new State();
  #stateDirty = false;

  constructor(ws: Uint8Array) {
    this.ws = ws.slice();
    this.wsHex = toHex(ws);
  }

  get owner(): string | null {
    return this.#owner;
  }
  get name(): string | null {
    return this.#name;
  }
  get size(): number {
    return this.#order.length;
  }
  get pendingSize(): number {
    return this.#pending.size;
  }
  contains(idHex: string): boolean {
    return this.#entries.has(idHex);
  }
  getOp(idHex: string): SignedOp | undefined {
    return this.#entries.get(idHex)?.op;
  }

  /** All ops in apply (topological) order. */
  ops(): SignedOp[] {
    return this.#order.map((id) => this.#entries.get(id)!.op);
  }

  /** Current version vector, sorted by peer id. */
  versionVector(): VersionVector {
    return [...this.#vv]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([p, s]) => [fromHex(p), s] as [Uint8Array, number]);
  }

  /** Ops the holder of `remote` lacks, in topological order (semantics §9). */
  opsMissingFrom(remote: VersionVector): SignedOp[] {
    const rv = new Map<string, number>();
    for (const [p, s] of remote) rv.set(toHex(p), s);
    return this.#order
      .map((id) => this.#entries.get(id)!)
      .filter((e) => e.op.op.seq > (rv.get(e.author) ?? 0))
      .map((e) => e.op);
  }

  /** Offer a decoded, signature-checked op. `nowMs` is the local wall clock. Throws IngestError. */
  ingest(op: SignedOp, nowMs: number): Ingested {
    const r = this.#tryApply(op, nowMs);
    if (r === 'duplicate') return { status: 'duplicate' };
    if (r === 'missing') {
      if (this.#pending.has(op.idHex)) return { status: 'pending' };
      // Buffer only ops by current writers, within quotas (threat model T-7): throwaway
      // identities cannot fill the buffer. Refused ops are re-offered by a later sync.
      const author = toHex(op.op.author);
      if (roleRank(this.role(author)) < roleRank('writer')) throw new IngestError('NotPendable');
      const bytes = encodeSignedOp(op).length;
      const over = (): boolean => {
        const a = this.#pendingByAuthor.get(author) ?? { n: 0, bytes: 0 };
        return (
          this.#pending.size >= MAX_PENDING ||
          this.#pendingBytes + bytes > MAX_PENDING_BYTES ||
          a.n >= MAX_PENDING_PER_AUTHOR ||
          a.bytes + bytes > MAX_PENDING_BYTES_PER_AUTHOR
        );
      };
      if (over()) {
        this.#evictExpired(nowMs);
        if (over()) throw new IngestError('PendingFull');
      }
      this.#pending.set(op.idHex, { op, at: nowMs, bytes });
      this.#pendingBytes += bytes;
      const a = this.#pendingByAuthor.get(author) ?? { n: 0, bytes: 0 };
      this.#pendingByAuthor.set(author, { n: a.n + 1, bytes: a.bytes + bytes });
      for (const d of op.op.deps) {
        const dh = toHex(d);
        if (this.#entries.has(dh)) continue;
        let w = this.#waiting.get(dh);
        if (!w) {
          w = new Set();
          this.#waiting.set(dh, w);
        }
        w.add(op.idHex);
      }
      return { status: 'pending' };
    }
    this.#unbuffer(op.idHex);
    const applied = [op];
    this.#drainPending(applied, nowMs);
    return { status: 'applied', ops: applied };
  }

  #unbuffer(id: string): SignedOp | undefined {
    const p = this.#pending.get(id);
    if (!p) return undefined;
    this.#pending.delete(id);
    this.#pendingBytes -= p.bytes;
    const author = toHex(p.op.op.author);
    const a = this.#pendingByAuthor.get(author);
    if (a) {
      if (a.n <= 1) this.#pendingByAuthor.delete(author);
      else this.#pendingByAuthor.set(author, { n: a.n - 1, bytes: a.bytes - p.bytes });
    }
    for (const d of p.op.op.deps) {
      const dh = toHex(d);
      const w = this.#waiting.get(dh);
      if (w) {
        w.delete(id);
        if (w.size === 0) this.#waiting.delete(dh);
      }
    }
    return p.op;
  }

  /** Drop buffered ops older than PENDING_TTL_MS (e.g. dependents of a rejected fork). */
  #evictExpired(nowMs: number): void {
    for (const [id, p] of [...this.#pending]) if (nowMs - p.at > PENDING_TTL_MS) this.#unbuffer(id);
  }

  #drainPending(applied: SignedOp[], nowMs: number): void {
    let frontier = [applied[0]!.idHex];
    for (;;) {
      const ready = new Map<string, SignedOp>();
      for (const id of frontier) {
        const ws = this.#waiting.get(id);
        if (!ws) continue;
        this.#waiting.delete(id);
        for (const w of ws) {
          const p = this.#pending.get(w)?.op;
          if (p && p.op.deps.every((d) => this.#entries.has(toHex(d)))) ready.set(w, p);
        }
      }
      if (ready.size === 0) return;
      const ops = [...ready.values()].sort((a, b) => compareKeys(orderKey(a), orderKey(b)));
      frontier = [];
      for (const p of ops) {
        this.#unbuffer(p.idHex);
        // Invalid or deferred pending ops are dropped (deferred ones are re-sent later).
        try {
          if (this.#tryApply(p, nowMs) === 'applied') {
            applied.push(p);
            frontier.push(p.idHex);
          }
        } catch {
          /* dropped */
        }
      }
    }
  }

  #tryApply(s: SignedOp, nowMs: number): 'applied' | 'duplicate' | 'missing' {
    const op = s.op;
    if (compareBytes(op.ws, this.ws) !== 0) throw new IngestError('WrongWorkspace');
    if (this.#entries.has(s.idHex)) return 'duplicate';
    const depHex = op.deps.map(toHex);
    if (depHex.some((d) => !this.#entries.has(d))) return 'missing';
    const author = toHex(op.author);
    // Causal past vector and ts monotonicity (rule 5).
    const past: Vv = new Map();
    for (const d of depHex) {
      const e = this.#entries.get(d)!;
      if (op.ts <= e.op.op.ts) throw new IngestError('TsNotMonotonic');
      vvMerge(past, e.vv);
    }
    // Author chain + uniqueness (rule 4).
    const existing = this.#byAuthorSeq.get(`${author}:${op.seq}`);
    if (existing !== undefined && existing !== s.idHex) throw new IngestError('Equivocation');
    if ((past.get(author) ?? 0) !== op.seq - 1) throw new IngestError('ChainBroken');
    // Genesis (rule 6; the genesis shape itself is checked statelessly at decode).
    if (op.body.t === 'genesis') {
      if (this.#owner !== null) throw new IngestError('Genesis');
    } else if (this.#owner === null || (past.get(this.#owner) ?? 0) < 1) {
      throw new IngestError('Genesis');
    }
    // Local clock policy: defer far-future ops (not invalid).
    if (Math.floor(op.ts / 1024) > nowMs + LIMITS.MAX_FUTURE_SKEW_MS) throw new IngestError('Deferred');
    // Authorization in causal past (rule 7).
    if (op.body.t !== 'genesis') {
      const r = roleRank(this.roleAt(author, past));
      let ok: boolean;
      if (op.body.t === 'member') {
        const target = toHex(op.body.peer);
        if (target === this.#owner) ok = false;
        else if (r === roleRank('owner')) ok = true;
        else if (r === roleRank('admin')) {
          ok =
            roleRank(this.roleAt(target, past)) <= roleRank('writer') &&
            roleRank(op.body.role) <= roleRank('writer');
        } else ok = false;
      } else {
        ok = r >= roleRank('writer');
      }
      if (!ok) throw new IngestError('Unauthorized');
    }
    // Text references (rule 8).
    const b = op.body;
    if (b.t === 'text.ins' && b.after !== null) {
      this.#checkTextRef(past, b, toHex(b.after.op), b.after.idx, 1);
    } else if (b.t === 'text.del') {
      for (const r of b.ranges) this.#checkTextRef(past, b, toHex(r.op), r.start, r.len);
    }
    // Apply.
    const own: Vv = past;
    own.set(author, op.seq);
    this.#vv.set(author, Math.max(this.#vv.get(author) ?? 0, op.seq));
    for (const d of depHex) this.#heads.delete(d);
    this.#heads.add(s.idHex);
    this.#maxTs = Math.max(this.#maxTs, op.ts);
    this.#byAuthorSeq.set(`${author}:${op.seq}`, s.idHex);
    this.#order.push(s.idHex);
    if (b.t === 'genesis') {
      this.#owner = author;
      this.#name = b.name;
    } else if (b.t === 'member') {
      const target = toHex(b.peer);
      const l = this.#memberOpsByTarget.get(target) ?? [];
      l.push(s.idHex);
      this.#memberOpsByTarget.set(target, l);
      this.#stateDirty = true; // effectiveness may change (semantics §5)
    }
    this.#entries.set(s.idHex, { op: s, author, vv: own });
    if (!this.#stateDirty && isDataBody(b)) this.#state.apply(s, this.#effective(s.idHex));
    return 'applied';
  }

  #checkTextRef(
    past: Vv,
    target: { coll: string; id: string; field: string },
    refOp: string,
    start: number,
    len: number,
  ): void {
    const e = this.#entries.get(refOp);
    if (!e || (past.get(e.author) ?? 0) < e.op.op.seq) throw new IngestError('BadTextRef');
    const b = e.op.op.body;
    if (
      b.t !== 'text.ins' ||
      b.coll !== target.coll ||
      b.id !== target.id ||
      b.field !== target.field ||
      start + len > charLen(b.text)
    ) {
      throw new IngestError('BadTextRef');
    }
  }

  /** `a ≤ b` for known ops. */
  #le(a: string, b: string): boolean {
    const ea = this.#entries.get(a)!;
    const eb = this.#entries.get(b)!;
    return (eb.vv.get(ea.author) ?? 0) >= ea.op.op.seq;
  }

  /** Role of `peer` (hex) in the downward-closed cut described by `cut` (semantics §4). */
  roleAt(peer: string, cut: Vv): Role {
    if (peer === this.#owner) return 'owner';
    const inCut = (this.#memberOpsByTarget.get(peer) ?? []).filter((m) => {
      const e = this.#entries.get(m)!;
      return (cut.get(e.author) ?? 0) >= e.op.op.seq;
    });
    let best: Role | null = null;
    for (const m of inCut) {
      if (inCut.some((o) => o !== m && this.#le(m, o))) continue; // not maximal
      const b = this.#entries.get(m)!.op.op.body;
      if (b.t === 'member' && (best === null || roleRank(b.role) < roleRank(best))) best = b.role;
    }
    return best ?? 'none';
  }

  /** Current role of a peer given all known ops. */
  role(peer: Uint8Array | string): Role {
    return this.roleAt(typeof peer === 'string' ? peer : toHex(peer), this.#vv);
  }

  /** All peers (hex) with a current role above `none`, including the owner. */
  members(): Map<string, Role> {
    const out = new Map<string, Role>();
    if (this.#owner !== null) out.set(this.#owner, 'owner');
    for (const p of this.#memberOpsByTarget.keys()) {
      const r = this.role(p);
      if (r !== 'none') out.set(p, r);
    }
    return new Map([...out].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  }

  /** Semantics §5: a data op is effective unless a downgrade of its author below writer is concurrent. */
  #effective(x: string): boolean {
    const author = this.#entries.get(x)!.author;
    const ms = this.#memberOpsByTarget.get(author);
    if (!ms) return true;
    return !ms.some((m) => {
      const b = this.#entries.get(m)!.op.op.body;
      return b.t === 'member' && roleRank(b.role) < roleRank('writer') && !this.#le(m, x) && !this.#le(x, m);
    });
  }

  #ensureState(): State {
    if (this.#stateDirty) {
      const st = new State();
      for (const id of this.#order) {
        const e = this.#entries.get(id)!;
        if (isDataBody(e.op.op.body)) st.apply(e.op, this.#effective(id));
      }
      this.#state = st;
      this.#stateDirty = false;
    }
    return this.#state;
  }

  /** Materialised state (rebuilt lazily after membership changes). */
  get state(): State {
    return this.#ensureState();
  }

  get(coll: string, id: string): Map<string, Value> | null {
    return this.state.get(coll, id);
  }
  list(coll: string): [string, Map<string, Value>][] {
    return this.state.list(coll);
  }
  text(coll: string, id: string, field: string): string | null {
    return this.state.text(coll, id, field);
  }

  /** Build the next local op for `author` (deps = heads ≤ 32 keeping own previous op, HLC ts). */
  prepare(author: Uint8Array, body: Body, nowMs: number): Op {
    const a = toHex(author);
    const seq = (this.#vv.get(a) ?? 0) + 1;
    let deps = [...this.#heads].sort();
    if (deps.length > LIMITS.MAX_DEPS) {
      const ownLast = this.#byAuthorSeq.get(`${a}:${seq - 1}`);
      const first = deps.slice(0, LIMITS.MAX_DEPS);
      // Keep our previous op (it may not even be a head) so the author chain rule holds.
      if (ownLast === undefined || first.includes(ownLast)) deps = first;
      else deps = [...deps.slice(0, LIMITS.MAX_DEPS - 1), ownLast].sort();
    }
    let depTs = 0;
    for (const d of deps) depTs = Math.max(depTs, this.#entries.get(d)?.op.op.ts ?? 0);
    const ts = Math.max(Math.floor(nowMs) * 1024, Math.max(depTs, this.#maxTs) + 1);
    return { ws: this.ws, author, seq, deps: deps.map(fromHex), ts, body };
  }

  /** Visible character ids of a text field, in document order. */
  textCharIds(coll: string, id: string, field: string): CharRef[] {
    return this.state.textCharIds(coll, id, field);
  }

  /** Body inserting `text` at visible position `pos` (clamped to the end). */
  textInsertBody(coll: string, id: string, field: string, pos: number, text: string): Body {
    const ids = this.textCharIds(coll, id, field);
    const p = Math.min(Math.max(0, pos), ids.length);
    const a = p === 0 ? null : ids[p - 1]!;
    return { t: 'text.ins', coll, id, field, after: a === null ? null : { op: fromHex(a.op), idx: a.idx }, text };
  }

  /**
   * Body deleting visible chars `pos..pos+len`, or null if the range is empty. At most 256
   * ranges are emitted; callers loop until null for larger deletions.
   */
  textDeleteBody(coll: string, id: string, field: string, pos: number, len: number): Body | null {
    const ids = this.textCharIds(coll, id, field);
    const start = Math.max(0, pos);
    const end = Math.min(ids.length, start + Math.max(0, len));
    if (start >= end) return null;
    const ranges: { op: string; start: number; len: number }[] = [];
    for (const c of ids.slice(start, end)) {
      const last = ranges[ranges.length - 1];
      if (last && last.op === c.op && last.start + last.len === c.idx) last.len++;
      else ranges.push({ op: c.op, start: c.idx, len: 1 });
    }
    const out: DelRange[] = ranges
      .slice(0, LIMITS.MAX_DEL_RANGES)
      .map((r) => ({ op: fromHex(r.op), start: r.start, len: r.len }));
    return { t: 'text.del', coll, id, field, ranges: out };
  }

  /** Canonical state document (semantics §8) as JSON (keys sorted). */
  canonicalState(): { members: Json; records: Json; texts: Json } {
    const members = sortedObject([...this.members()].map(([p, r]) => [p, r] as const));
    const { records, texts } = this.state.canonical();
    return { members, records, texts };
  }
}
