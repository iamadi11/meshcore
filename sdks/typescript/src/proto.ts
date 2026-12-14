/**
 * Protocol structures (spec §3–§6): ops, bodies and signed ops (strict: unknown keys
 * rejected), session messages (lenient: unknown keys ignored, unknown `t` tolerated),
 * identity proofs, tickets and LAN beacons.
 */
import {
  base64UrlDecode,
  base64UrlEncode,
  charLen,
  compareBytes,
  toHex,
  utf8Length,
} from './bytes.ts';
import { cmap, CborError, decode, encode, isMap, valueDepth, type CborMap, type Value } from './cbor.ts';
import { DOMAIN, opId, verify, workspaceId, type Identity } from './crypto.ts';

export const LIMITS = {
  MAX_DEPS: 32,
  MAX_NAME_BYTES: 64,
  MAX_ID_BYTES: 128,
  MAX_WS_NAME_BYTES: 256,
  MAX_FIELDS: 128,
  MAX_VALUE_DEPTH: 8,
  MAX_TEXT_BYTES: 16384,
  MAX_DEL_RANGES: 256,
  MAX_SIGNED_OP_BYTES: 262144,
  MAX_RECORD_BYTES: 1048576,
  MAX_OPS_PER_BATCH: 256,
  MAX_VV_ENTRIES: 4096,
  MAX_BLOB_CHUNK: 262144,
  MAX_HANDSHAKE_MSG: 1024,
  MAX_ERROR_MSG_BYTES: 256,
  MAX_AGENT_BYTES: 64,
  MAX_BEACON_BYTES: 1200,
  MAX_TICKET_CHARS: 4096,
  MAX_TICKET_ADDRS: 16,
  MAX_ADDR_BYTES: 256,
  MAX_BEACON_TAGS: 64,
  MAX_FUTURE_SKEW_MS: 24 * 3600 * 1000,
} as const;

export const PROTOCOL_VERSION = 1;

export type ProtoErrorKind = 'Cbor' | 'Invalid' | 'Missing' | 'UnknownKey' | 'BadSignature' | 'TooLarge';

export class ProtoError extends Error {
  readonly kind: ProtoErrorKind;
  constructor(kind: ProtoErrorKind, detail: string) {
    super(`${kind}: ${detail}`);
    this.name = 'ProtoError';
    this.kind = kind;
  }
}

function decodeCbor(b: Uint8Array): Value {
  try {
    return decode(b);
  } catch (e) {
    if (e instanceof CborError) throw new ProtoError('Cbor', e.reason);
    throw e;
  }
}

// ---------------------------------------------------------------- roles

export type Role = 'none' | 'reader' | 'writer' | 'admin' | 'owner';
export type AssignableRole = Exclude<Role, 'owner'>;
const ROLE_RANK: Record<Role, number> = { none: 0, reader: 1, writer: 2, admin: 3, owner: 4 };

export function roleRank(r: Role): number {
  return ROLE_RANK[r];
}

export function parseAssignableRole(s: string): AssignableRole | null {
  return s === 'none' || s === 'reader' || s === 'writer' || s === 'admin' ? s : null;
}

// ---------------------------------------------------------------- strict field access

/** Field reader over a decoded map; `finish()` rejects leftovers when strict. */
class Fields {
  private readonly m: Map<string, Value>;
  private readonly strict: boolean;
  private readonly what: string;
  constructor(v: Value, what: string, strict: boolean) {
    if (!isMap(v)) throw new ProtoError('Invalid', what);
    this.m = new Map(v);
    this.strict = strict;
    this.what = what;
  }
  opt(k: string): Value | undefined {
    const v = this.m.get(k);
    this.m.delete(k);
    return v;
  }
  take(k: string): Value {
    const v = this.opt(k);
    if (v === undefined) throw new ProtoError('Missing', `${this.what}.${k}`);
    return v;
  }
  text(k: string): string {
    const v = this.take(k);
    if (typeof v !== 'string') throw new ProtoError('Invalid', k);
    return v;
  }
  bytes(k: string): Uint8Array {
    const v = this.take(k);
    if (!(v instanceof Uint8Array)) throw new ProtoError('Invalid', k);
    return v;
  }
  bytesN(k: string, n: number): Uint8Array {
    const b = this.bytes(k);
    if (b.length !== n) throw new ProtoError('Invalid', k);
    return b;
  }
  int(k: string): number {
    const v = this.take(k);
    if (typeof v !== 'number') throw new ProtoError('Invalid', k);
    return v;
  }
  uint(k: string): number {
    const v = this.int(k);
    if (v < 0) throw new ProtoError('Invalid', k);
    return v;
  }
  array(k: string): Value[] {
    const v = this.take(k);
    if (!Array.isArray(v)) throw new ProtoError('Invalid', k);
    return v;
  }
  finish(): void {
    if (this.strict && this.m.size > 0) throw new ProtoError('UnknownKey', this.what);
  }
}

function asBytesN(v: Value | undefined, n: number, what: string): Uint8Array {
  if (!(v instanceof Uint8Array) || v.length !== n) throw new ProtoError('Invalid', what);
  return v;
}
function asUint(v: Value | undefined, what: string): number {
  if (typeof v !== 'number' || v < 0) throw new ProtoError('Invalid', what);
  return v;
}
function checkLen(s: string, min: number, max: number, what: string): string {
  const n = utf8Length(s);
  if (n < min || n > max) throw new ProtoError('Invalid', what);
  return s;
}
function checkFieldName(k: string): string {
  checkLen(k, 1, LIMITS.MAX_NAME_BYTES, 'field name');
  if (k.startsWith('_')) throw new ProtoError('Invalid', 'field name reserved prefix');
  return k;
}

// ---------------------------------------------------------------- bodies and ops

export interface CharId {
  op: Uint8Array;
  idx: number;
}
export interface DelRange {
  op: Uint8Array;
  start: number;
  len: number;
}

export type Body =
  | { t: 'genesis'; name: string; nonce: Uint8Array }
  | { t: 'member'; peer: Uint8Array; role: AssignableRole }
  | { t: 'rec.put'; coll: string; id: string; fields: CborMap }
  | { t: 'rec.del'; coll: string; id: string }
  | { t: 'text.ins'; coll: string; id: string; field: string; after: CharId | null; text: string }
  | { t: 'text.del'; coll: string; id: string; field: string; ranges: DelRange[] };

export type BodyKind = Body['t'];

export function isDataBody(b: Body): boolean {
  return b.t !== 'genesis' && b.t !== 'member';
}

export interface Op {
  ws: Uint8Array;
  author: Uint8Array;
  seq: number;
  deps: Uint8Array[];
  ts: number;
  body: Body;
}

export function bodyToValue(b: Body): CborMap {
  switch (b.t) {
    case 'genesis':
      return cmap([['t', b.t], ['name', b.name], ['nonce', b.nonce]]);
    case 'member':
      return cmap([['t', b.t], ['peer', b.peer], ['role', b.role]]);
    case 'rec.put':
      return cmap([['t', b.t], ['coll', b.coll], ['id', b.id], ['fields', b.fields]]);
    case 'rec.del':
      return cmap([['t', b.t], ['coll', b.coll], ['id', b.id]]);
    case 'text.ins':
      return cmap([
        ['t', b.t],
        ['coll', b.coll],
        ['id', b.id],
        ['field', b.field],
        ['after', b.after === null ? null : [b.after.op, b.after.idx]],
        ['text', b.text],
      ]);
    case 'text.del':
      return cmap([
        ['t', b.t],
        ['coll', b.coll],
        ['id', b.id],
        ['field', b.field],
        ['ranges', b.ranges.map((r) => [r.op, r.start, r.len])],
      ]);
  }
}

function parseCharId(v: Value): CharId {
  if (!Array.isArray(v) || v.length !== 2) throw new ProtoError('Invalid', 'char_id');
  return { op: asBytesN(v[0], 32, 'char_id.op'), idx: asUint(v[1], 'char_id.idx') };
}

export function bodyFromValue(v: Value): Body {
  const f = new Fields(v, 'body', true);
  const t = f.text('t');
  let body: Body;
  switch (t) {
    case 'genesis': {
      const name = checkLen(f.text('name'), 1, LIMITS.MAX_WS_NAME_BYTES, 'genesis.name');
      body = { t, name, nonce: f.bytesN('nonce', 16) };
      break;
    }
    case 'member': {
      const peer = f.bytesN('peer', 32);
      const role = parseAssignableRole(f.text('role'));
      if (role === null) throw new ProtoError('Invalid', 'member.role');
      body = { t, peer, role };
      break;
    }
    case 'rec.put': {
      const coll = checkLen(f.text('coll'), 1, LIMITS.MAX_NAME_BYTES, 'coll');
      const id = checkLen(f.text('id'), 1, LIMITS.MAX_ID_BYTES, 'id');
      const fields = f.take('fields');
      if (!isMap(fields)) throw new ProtoError('Invalid', 'rec.put.fields');
      if (fields.size === 0 || fields.size > LIMITS.MAX_FIELDS) {
        throw new ProtoError('Invalid', 'rec.put.fields count');
      }
      for (const [k, val] of fields) {
        checkFieldName(k);
        if (valueDepth(val) > LIMITS.MAX_VALUE_DEPTH) throw new ProtoError('Invalid', 'value depth');
      }
      body = { t, coll, id, fields };
      break;
    }
    case 'rec.del':
      body = {
        t,
        coll: checkLen(f.text('coll'), 1, LIMITS.MAX_NAME_BYTES, 'coll'),
        id: checkLen(f.text('id'), 1, LIMITS.MAX_ID_BYTES, 'id'),
      };
      break;
    case 'text.ins': {
      const coll = checkLen(f.text('coll'), 1, LIMITS.MAX_NAME_BYTES, 'coll');
      const id = checkLen(f.text('id'), 1, LIMITS.MAX_ID_BYTES, 'id');
      const field = checkFieldName(f.text('field'));
      const a = f.take('after');
      const after = a === null ? null : parseCharId(a);
      const text = checkLen(f.text('text'), 1, LIMITS.MAX_TEXT_BYTES, 'text.ins.text');
      body = { t, coll, id, field, after, text };
      break;
    }
    case 'text.del': {
      const coll = checkLen(f.text('coll'), 1, LIMITS.MAX_NAME_BYTES, 'coll');
      const id = checkLen(f.text('id'), 1, LIMITS.MAX_ID_BYTES, 'id');
      const field = checkFieldName(f.text('field'));
      const arr = f.array('ranges');
      if (arr.length === 0 || arr.length > LIMITS.MAX_DEL_RANGES) {
        throw new ProtoError('Invalid', 'text.del.ranges count');
      }
      const ranges = arr.map((r): DelRange => {
        if (!Array.isArray(r) || r.length !== 3) throw new ProtoError('Invalid', 'text.del range');
        const len = asUint(r[2], 'range len');
        if (len === 0) throw new ProtoError('Invalid', 'text.del range len');
        return { op: asBytesN(r[0], 32, 'range op'), start: asUint(r[1], 'range start'), len };
      });
      body = { t, coll, id, field, ranges };
      break;
    }
    default:
      throw new ProtoError('Invalid', 'body.t');
  }
  f.finish();
  return body;
}

export function opToValue(op: Op): CborMap {
  return cmap([
    ['v', PROTOCOL_VERSION],
    ['ws', op.ws],
    ['author', op.author],
    ['seq', op.seq],
    ['deps', op.deps],
    ['ts', op.ts],
    ['body', bodyToValue(op.body)],
  ]);
}

/** Stateless structural rules (spec §3, semantics §3.6 genesis shape). */
export function checkStateless(op: Op): void {
  if (op.seq < 1) throw new ProtoError('Invalid', 'op.seq must be >= 1');
  if (op.body.t === 'genesis') {
    if (op.seq !== 1 || op.deps.length !== 0) {
      throw new ProtoError('Invalid', 'genesis must have seq 1 and no deps');
    }
    if (compareBytes(workspaceId(op.author, op.body.nonce), op.ws) !== 0) {
      throw new ProtoError('Invalid', 'genesis ws id mismatch');
    }
  } else if (op.deps.length === 0) {
    throw new ProtoError('Invalid', 'non-genesis op needs deps');
  }
}

export function opFromValue(v: Value): Op {
  const f = new Fields(v, 'op', true);
  if (f.int('v') !== PROTOCOL_VERSION) throw new ProtoError('Invalid', 'op.v');
  const ws = f.bytesN('ws', 32);
  const author = f.bytesN('author', 32);
  const seq = f.uint('seq');
  const da = f.array('deps');
  if (da.length > LIMITS.MAX_DEPS) throw new ProtoError('Invalid', 'op.deps count');
  const deps = da.map((d) => asBytesN(d, 32, 'op.deps'));
  for (let i = 1; i < deps.length; i++) {
    if (compareBytes(deps[i - 1]!, deps[i]!) >= 0) throw new ProtoError('Invalid', 'op.deps not sorted/unique');
  }
  const ts = f.uint('ts');
  const body = bodyFromValue(f.take('body'));
  f.finish();
  const op: Op = { ws, author, seq, deps, ts, body };
  checkStateless(op);
  return op;
}

/** A signed, validated op with its canonical bytes and id. */
export interface SignedOp {
  op: Op;
  opBytes: Uint8Array;
  sig: Uint8Array;
  id: Uint8Array;
  /** Lowercase hex of `id` (convenience for map keys). */
  idHex: string;
}

export function encodeSignedOp(s: SignedOp): Uint8Array {
  return encode(cmap([['op', s.opBytes], ['sig', s.sig]]));
}

/** Decode and fully check (structure, limits, signature) a `signed_op`. */
export function decodeSignedOp(bytes: Uint8Array): SignedOp {
  if (bytes.length > LIMITS.MAX_SIGNED_OP_BYTES) throw new ProtoError('TooLarge', 'signed_op');
  const f = new Fields(decodeCbor(bytes), 'signed_op', true);
  const opBytes = f.bytes('op');
  const sig = f.bytesN('sig', 64);
  f.finish();
  const op = opFromValue(decodeCbor(opBytes));
  if (!verify(op.author, DOMAIN.SIG_OP, opBytes, sig)) throw new ProtoError('BadSignature', 'op signature');
  const id = opId(opBytes);
  return { op, opBytes, sig, id, idHex: toHex(id) };
}

/** Encode, sign and wrap an op authored by `identity` (author is overwritten). */
export function signOp(identity: Identity, op: Op): SignedOp {
  const deps = [...op.deps].sort(compareBytes).filter((d, i, a) => i === 0 || compareBytes(a[i - 1]!, d) !== 0);
  const o: Op = { ...op, author: identity.peerId, deps };
  checkStateless(o);
  let opBytes: Uint8Array;
  try {
    opBytes = encode(opToValue(o));
  } catch (e) {
    if (e instanceof CborError) throw new ProtoError('Cbor', e.reason);
    throw e;
  }
  // Round-trip through the strict parser so locally created ops obey every rule.
  opFromValue(decodeCbor(opBytes));
  const sig = identity.sign(DOMAIN.SIG_OP, opBytes);
  const id = opId(opBytes);
  const s: SignedOp = { op: o, opBytes, sig, id, idHex: toHex(id) };
  if (encodeSignedOp(s).length > LIMITS.MAX_SIGNED_OP_BYTES) throw new ProtoError('TooLarge', 'signed_op');
  return s;
}

// ---------------------------------------------------------------- session messages

export type ErrorCode =
  | 'unsupported_version'
  | 'not_member'
  | 'unknown_workspace'
  | 'bad_message'
  | 'invalid_op'
  | 'too_large'
  | 'rate_limited'
  | 'internal';

export type VersionVector = [Uint8Array, number][];

export type Message =
  | { t: 'hello'; versions: number[]; agent: string }
  | { t: 'sync'; ws: Uint8Array; vv: VersionVector }
  | { t: 'ops'; ws: Uint8Array; ops: Uint8Array[] }
  | { t: 'synced'; ws: Uint8Array }
  | { t: 'blob.get'; ws: Uint8Array; hash: Uint8Array }
  | { t: 'blob.data'; ws: Uint8Array; hash: Uint8Array; offset: number; total: number; data: Uint8Array }
  | { t: 'blob.missing'; ws: Uint8Array; hash: Uint8Array }
  | { t: 'error'; code: string; ws: Uint8Array | null; msg: string }
  | { t: 'ping'; n: number }
  | { t: 'pong'; n: number }
  | { t: 'unknown'; type: string };

/** Truncate `msg` to at most 256 UTF-8 bytes on a character boundary. */
export function errorMessage(code: ErrorCode, ws: Uint8Array | null, msg: string): Message {
  let m = '';
  let n = 0;
  for (const ch of msg) {
    const l = utf8Length(ch);
    if (n + l > LIMITS.MAX_ERROR_MSG_BYTES) break;
    m += ch;
    n += l;
  }
  return { t: 'error', code, ws, msg: m };
}

export function messageToValue(m: Message): CborMap {
  switch (m.t) {
    case 'hello':
      return cmap([['t', m.t], ['versions', m.versions], ['agent', m.agent]]);
    case 'sync':
      return cmap([['t', m.t], ['ws', m.ws], ['vv', m.vv.map(([p, s]) => [p, s])]]);
    case 'ops':
      return cmap([['t', m.t], ['ws', m.ws], ['ops', m.ops]]);
    case 'synced':
      return cmap([['t', m.t], ['ws', m.ws]]);
    case 'blob.get':
    case 'blob.missing':
      return cmap([['t', m.t], ['ws', m.ws], ['hash', m.hash]]);
    case 'blob.data':
      return cmap([
        ['t', m.t],
        ['ws', m.ws],
        ['hash', m.hash],
        ['offset', m.offset],
        ['total', m.total],
        ['data', m.data],
      ]);
    case 'error': {
      const e = cmap([['t', m.t], ['code', m.code], ['msg', m.msg]]);
      if (m.ws !== null) e.set('ws', m.ws);
      return e;
    }
    case 'ping':
    case 'pong':
      return cmap([['t', m.t], ['n', m.n]]);
    case 'unknown':
      return cmap([['t', m.type]]);
  }
}

export function encodeMessage(m: Message): Uint8Array {
  return encode(messageToValue(m));
}

/** Decode a session message: unknown keys ignored, unknown `t` → `{t:'unknown'}`. */
export function decodeMessage(bytes: Uint8Array): Message {
  if (bytes.length > LIMITS.MAX_RECORD_BYTES) throw new ProtoError('TooLarge', 'message');
  const f = new Fields(decodeCbor(bytes), 'message', false);
  const t = f.text('t');
  switch (t) {
    case 'hello': {
      const a = f.array('versions');
      if (a.length === 0 || a.length > 8) throw new ProtoError('Invalid', 'hello.versions count');
      const versions = a.map((x) => asUint(x, 'hello.versions'));
      const agent = f.text('agent');
      if (utf8Length(agent) > LIMITS.MAX_AGENT_BYTES) throw new ProtoError('Invalid', 'hello.agent');
      return { t, versions, agent };
    }
    case 'sync': {
      const ws = f.bytesN('ws', 32);
      const a = f.array('vv');
      if (a.length > LIMITS.MAX_VV_ENTRIES) throw new ProtoError('Invalid', 'sync.vv count');
      const vv: VersionVector = a.map((e) => {
        if (!Array.isArray(e) || e.length !== 2) throw new ProtoError('Invalid', 'sync.vv entry');
        return [asBytesN(e[0], 32, 'sync.vv peer'), asUint(e[1], 'sync.vv seq')];
      });
      for (let i = 1; i < vv.length; i++) {
        if (compareBytes(vv[i - 1]![0], vv[i]![0]) >= 0) throw new ProtoError('Invalid', 'sync.vv not sorted/unique');
      }
      return { t, ws, vv };
    }
    case 'ops': {
      const ws = f.bytesN('ws', 32);
      const a = f.array('ops');
      if (a.length === 0 || a.length > LIMITS.MAX_OPS_PER_BATCH) throw new ProtoError('Invalid', 'ops.ops count');
      const ops = a.map((o) => {
        if (!(o instanceof Uint8Array)) throw new ProtoError('Invalid', 'ops entry');
        return o;
      });
      return { t, ws, ops };
    }
    case 'synced':
      return { t, ws: f.bytesN('ws', 32) };
    case 'blob.get':
    case 'blob.missing':
      return { t, ws: f.bytesN('ws', 32), hash: f.bytesN('hash', 32) };
    case 'blob.data': {
      const m: Message = {
        t,
        ws: f.bytesN('ws', 32),
        hash: f.bytesN('hash', 32),
        offset: f.uint('offset'),
        total: f.uint('total'),
        data: f.bytes('data'),
      };
      if (m.data.length > LIMITS.MAX_BLOB_CHUNK) throw new ProtoError('TooLarge', 'blob.data');
      return m;
    }
    case 'error': {
      const code = f.text('code');
      const msg = f.text('msg');
      const w = f.opt('ws');
      const ws = w === undefined ? null : asBytesN(w, 32, 'error.ws');
      if (utf8Length(msg) > LIMITS.MAX_ERROR_MSG_BYTES || utf8Length(code) > LIMITS.MAX_NAME_BYTES) {
        throw new ProtoError('Invalid', 'error fields');
      }
      return { t, code, ws, msg };
    }
    case 'ping':
    case 'pong':
      return { t, n: f.uint('n') };
    default:
      return { t: 'unknown', type: t };
  }
}

// ---------------------------------------------------------------- identity proof (§4.2)

export interface IdentityProof {
  id: Uint8Array;
  sig: Uint8Array;
}

export function makeIdentityProof(identity: Identity, noiseStatic: Uint8Array): IdentityProof {
  return { id: identity.peerId, sig: identity.sign(DOMAIN.SIG_NOISE, noiseStatic) };
}

export function encodeIdentityProof(p: IdentityProof): Uint8Array {
  return encode(cmap([['id', p.id], ['sig', p.sig]]));
}

export function decodeIdentityProof(bytes: Uint8Array): IdentityProof {
  const f = new Fields(decodeCbor(bytes), 'identity_proof', true);
  const p = { id: f.bytesN('id', 32), sig: f.bytesN('sig', 64) };
  f.finish();
  return p;
}

/** Verify a proof against the remote Noise static key received in the handshake. */
export function verifyIdentityProof(p: IdentityProof, remoteStatic: Uint8Array): boolean {
  return verify(p.id, DOMAIN.SIG_NOISE, remoteStatic, p.sig);
}

// ---------------------------------------------------------------- ticket (§5)

export interface Ticket {
  ws: Uint8Array;
  peer: Uint8Array;
  addrs: string[];
}

export function encodeTicket(t: Ticket): string {
  const v = cmap([['ws', t.ws], ['peer', t.peer], ['addrs', t.addrs.slice(0, LIMITS.MAX_TICKET_ADDRS)]]);
  return 'mc1:' + base64UrlEncode(encode(v));
}

export function decodeTicket(s: string): Ticket {
  const trimmed = s.trim();
  if (!trimmed.startsWith('mc1:')) throw new ProtoError('Invalid', 'ticket prefix');
  const body = trimmed.slice(4);
  if (body.length > LIMITS.MAX_TICKET_CHARS) throw new ProtoError('TooLarge', 'ticket');
  let raw: Uint8Array;
  try {
    raw = base64UrlDecode(body);
  } catch {
    throw new ProtoError('Invalid', 'ticket base64');
  }
  const f = new Fields(decodeCbor(raw), 'ticket', true);
  const ws = f.bytesN('ws', 32);
  const peer = f.bytesN('peer', 32);
  const a = f.array('addrs');
  if (a.length > LIMITS.MAX_TICKET_ADDRS) throw new ProtoError('Invalid', 'ticket.addrs count');
  const addrs = a.map((x) => {
    if (typeof x !== 'string' || utf8Length(x) > LIMITS.MAX_ADDR_BYTES) throw new ProtoError('Invalid', 'ticket.addr');
    return x;
  });
  f.finish();
  return { ws, peer, addrs };
}

// ---------------------------------------------------------------- beacon (§6)

export interface Beacon {
  peer: Uint8Array;
  port: number;
  tags: Uint8Array[];
}

export function encodeBeacon(b: Beacon): Uint8Array {
  return encode(
    cmap([
      ['t', 'mc.beacon'],
      ['v', 1],
      ['peer', b.peer],
      ['port', b.port],
      ['tags', b.tags.slice(0, LIMITS.MAX_BEACON_TAGS)],
    ]),
  );
}

export function decodeBeacon(bytes: Uint8Array): Beacon {
  if (bytes.length > LIMITS.MAX_BEACON_BYTES) throw new ProtoError('TooLarge', 'beacon');
  const f = new Fields(decodeCbor(bytes), 'beacon', true);
  if (f.text('t') !== 'mc.beacon' || f.int('v') !== 1) throw new ProtoError('Invalid', 'beacon');
  const peer = f.bytesN('peer', 32);
  const port = f.uint('port');
  if (port < 1 || port > 65535) throw new ProtoError('Invalid', 'beacon.port');
  const ta = f.array('tags');
  if (ta.length > LIMITS.MAX_BEACON_TAGS) throw new ProtoError('Invalid', 'beacon.tags count');
  const tags = ta.map((t) => asBytesN(t, 8, 'beacon.tag'));
  f.finish();
  return { peer, port, tags };
}

/** Number of Unicode scalar values in `s` (re-exported for text indices). */
export { charLen };
