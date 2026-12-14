/**
 * MeshCore Deterministic CBOR (MDCBOR), protocol spec §1.
 *
 * Value model:
 * - integers: `number` (safe integers only; non-integers are rejected by the encoder)
 * - byte strings: `Uint8Array`
 * - text strings: `string`
 * - `boolean`, `null`
 * - arrays: `Value[]`
 * - maps: `Map<string, Value>`; the decoder yields entries in canonical order, the encoder
 *   sorts entries canonically regardless of insertion order.
 */
import { compareBytes, utf8Decode, utf8Encode } from './bytes.ts';

export type Value = number | Uint8Array | string | boolean | null | Value[] | CborMap;
export type CborMap = Map<string, Value>;

export const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 2^53 - 1
export const MAX_DEPTH = 16;
export const MAX_ENTRIES = 4096;

export class CborError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`cbor: ${reason}`);
    this.name = 'CborError';
    this.reason = reason;
  }
}

/** Build a map value from entries (order irrelevant). */
export function cmap(entries: Iterable<readonly [string, Value]>): CborMap {
  const m: CborMap = new Map();
  for (const [k, v] of entries) m.set(k, v);
  return m;
}

export function isMap(v: Value | undefined): v is CborMap {
  return v instanceof Map;
}

/** Nesting depth (scalars = 0), as used by the value depth limit of spec §3.1. */
export function valueDepth(v: Value): number {
  if (Array.isArray(v)) {
    let d = 0;
    for (const x of v) d = Math.max(d, valueDepth(x));
    return 1 + d;
  }
  if (v instanceof Map) {
    let d = 0;
    for (const x of v.values()) d = Math.max(d, valueDepth(x));
    return 1 + d;
  }
  return 0;
}

// ---------------------------------------------------------------- encoder

class Writer {
  private buf = new Uint8Array(256);
  len = 0;
  private reserve(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  byte(b: number): void {
    this.reserve(1);
    this.buf[this.len++] = b;
  }
  bytes(b: Uint8Array): void {
    this.reserve(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  head(major: number, arg: number): void {
    const m = major << 5;
    if (arg < 24) this.byte(m | arg);
    else if (arg <= 0xff) {
      this.byte(m | 24);
      this.byte(arg);
    } else if (arg <= 0xffff) {
      this.byte(m | 25);
      this.byte(arg >> 8);
      this.byte(arg & 0xff);
    } else if (arg <= 0xffffffff) {
      this.byte(m | 26);
      this.byte((arg >>> 24) & 0xff);
      this.byte((arg >>> 16) & 0xff);
      this.byte((arg >>> 8) & 0xff);
      this.byte(arg & 0xff);
    } else {
      this.byte(m | 27);
      const hi = Math.floor(arg / 0x100000000);
      const lo = arg >>> 0;
      for (const w of [hi, lo]) {
        this.byte((w >>> 24) & 0xff);
        this.byte((w >>> 16) & 0xff);
        this.byte((w >>> 8) & 0xff);
        this.byte(w & 0xff);
      }
    }
  }
  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function encodeKey(k: string): Uint8Array {
  const w = new Writer();
  const b = utf8Encode(k);
  w.head(3, b.length);
  w.bytes(b);
  return w.result();
}

function enc(w: Writer, v: Value, depth: number): void {
  if (depth > MAX_DEPTH) throw new CborError('depth');
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new CborError('integer range');
    if (v >= 0) w.head(0, v);
    else w.head(1, -1 - v);
  } else if (typeof v === 'string') {
    const b = utf8Encode(v);
    w.head(3, b.length);
    w.bytes(b);
  } else if (v instanceof Uint8Array) {
    w.head(2, v.length);
    w.bytes(v);
  } else if (typeof v === 'boolean') {
    w.byte(v ? 0xf5 : 0xf4);
  } else if (v === null) {
    w.byte(0xf6);
  } else if (Array.isArray(v)) {
    if (v.length > MAX_ENTRIES) throw new CborError('too many entries');
    w.head(4, v.length);
    for (const x of v) enc(w, x, depth + 1);
  } else if (v instanceof Map) {
    if (v.size > MAX_ENTRIES) throw new CborError('too many entries');
    const entries = [...v.entries()].map(([k, x]) => [encodeKey(k), x] as const);
    entries.sort((a, b) => compareBytes(a[0], b[0]));
    w.head(5, entries.length);
    for (const [k, x] of entries) {
      w.bytes(k);
      enc(w, x, depth + 1);
    }
  } else {
    throw new CborError('unsupported value');
  }
}

/** Encode a value canonically. Throws CborError for values outside the MDCBOR model/limits. */
export function encode(v: Value): Uint8Array {
  const w = new Writer();
  enc(w, v, 0);
  return w.result();
}

// ---------------------------------------------------------------- decoder

class Reader {
  pos = 0;
  readonly buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }
  remaining(): number {
    return this.buf.length - this.pos;
  }
  byte(): number {
    if (this.pos >= this.buf.length) throw new CborError('length');
    return this.buf[this.pos++]!;
  }
  take(n: number): Uint8Array {
    if (n > this.remaining()) throw new CborError('length');
    const s = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return s;
  }
  uint(n: number): number {
    const s = this.take(n);
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + s[i]!;
    return v;
  }
}

/** Returns [major, info, arg]; `arg` is exact for values < 2^53 and > MAX_SAFE otherwise. */
function head(r: Reader): [number, number, number] {
  const b = r.byte();
  const major = b >> 5;
  const info = b & 0x1f;
  if (major === 7) {
    if (info >= 20 && info <= 22) return [7, info, 0];
    throw new CborError('forbidden');
  }
  if (major === 6) throw new CborError('forbidden');
  let arg: number;
  if (info < 24) arg = info;
  else if (info === 24) {
    arg = r.byte();
    if (arg < 24) throw new CborError('non-shortest encoding');
  } else if (info === 25) {
    arg = r.uint(2);
    if (arg <= 0xff) throw new CborError('non-shortest encoding');
  } else if (info === 26) {
    arg = r.uint(4);
    if (arg <= 0xffff) throw new CborError('non-shortest encoding');
  } else if (info === 27) {
    const hi = r.uint(4);
    const lo = r.uint(4);
    if (hi === 0) throw new CborError('non-shortest encoding');
    // hi > 0x1fffff means the value is >= 2^53: clamp to a sentinel above MAX_SAFE.
    arg = hi > 0x1fffff ? MAX_SAFE + 2 : hi * 0x100000000 + lo;
  } else {
    throw new CborError('forbidden'); // 28..30 reserved, 31 indefinite
  }
  return [major, info, arg];
}

function item(r: Reader, depth: number): Value {
  if (depth > MAX_DEPTH) throw new CborError('depth');
  const [major, info, arg] = head(r);
  switch (major) {
    case 0:
      if (arg > MAX_SAFE) throw new CborError('integer range');
      return arg;
    case 1:
      if (arg >= MAX_SAFE) throw new CborError('integer range');
      return -1 - arg;
    case 2:
      return r.take(arg).slice();
    case 3: {
      const s = r.take(arg);
      try {
        return utf8Decode(s);
      } catch {
        throw new CborError('invalid utf-8');
      }
    }
    case 4: {
      if (arg > MAX_ENTRIES) throw new CborError('too many entries');
      // Each entry needs at least one byte: reject impossible counts before looping.
      if (arg > r.remaining()) throw new CborError('length');
      const a: Value[] = [];
      for (let i = 0; i < arg; i++) a.push(item(r, depth + 1));
      return a;
    }
    case 5: {
      if (arg > MAX_ENTRIES) throw new CborError('too many entries');
      if (arg * 2 > r.remaining()) throw new CborError('length');
      const m: CborMap = new Map();
      let prev: Uint8Array | null = null;
      for (let i = 0; i < arg; i++) {
        const kstart = r.pos;
        const k = item(r, depth + 1);
        if (typeof k !== 'string') throw new CborError('key type');
        const kenc = r.buf.subarray(kstart, r.pos);
        if (prev !== null && compareBytes(prev, kenc) >= 0) throw new CborError('key order');
        prev = kenc;
        m.set(k, item(r, depth + 1));
      }
      return m;
    }
    case 7:
      return info === 20 ? false : info === 21 ? true : null;
    default:
      throw new CborError('forbidden');
  }
}

/** Decode exactly one MDCBOR item occupying the whole input. */
export function decode(buf: Uint8Array): Value {
  const r = new Reader(buf);
  const v = item(r, 0);
  if (r.pos !== buf.length) throw new CborError('trailing bytes');
  return v;
}

/** Structural equality of values (maps compared as key sets). */
export function valueEquals(a: Value, b: Value): boolean {
  if (a instanceof Uint8Array) return b instanceof Uint8Array && compareBytes(a, b) === 0;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => valueEquals(x, b[i]!));
  }
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) {
      const w = b.get(k);
      if (w === undefined || !valueEquals(v, w)) return false;
    }
    return true;
  }
  return a === b;
}
