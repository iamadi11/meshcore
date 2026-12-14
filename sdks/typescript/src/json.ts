/**
 * JSON mapping of protocol values (docs/development/api.md "Value mapping"):
 * int ↔ number (safe integers only), text ↔ string, bool, null, array ↔ array,
 * map ↔ object, bytes ↔ `{"$hex": "..."}`.
 */
import { compareCodePoints, fromHex, toHex } from './bytes.ts';
import type { Value } from './cbor.ts';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Build a JSON object whose keys are inserted in code-point (UTF-8 byte) order. */
export function sortedObject(entries: Iterable<readonly [string, Json]>): { [k: string]: Json } {
  const arr = [...entries].sort((a, b) => compareCodePoints(a[0], b[0]));
  const o: { [k: string]: Json } = {};
  for (const [k, v] of arr) {
    Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return o;
}

export function valueToJson(v: Value): Json {
  if (v instanceof Uint8Array) return { $hex: toHex(v) };
  if (Array.isArray(v)) return v.map(valueToJson);
  if (v instanceof Map) return sortedObject([...v].map(([k, x]) => [k, valueToJson(x)] as const));
  return v;
}

export class JsonValueError extends Error {}

/** Convert JSON to a protocol value; rejects floats/unsafe ints and malformed `$hex`. */
export function jsonToValue(j: unknown, depth = 0): Value {
  if (depth > 16) throw new JsonValueError('value nested too deeply');
  if (j === null || typeof j === 'boolean' || typeof j === 'string') return j;
  if (typeof j === 'number') {
    if (!Number.isSafeInteger(j)) throw new JsonValueError('numbers must be safe integers');
    return j;
  }
  if (Array.isArray(j)) return j.map((x) => jsonToValue(x, depth + 1));
  if (typeof j === 'object') {
    const keys = Object.keys(j);
    const rec = j as Record<string, unknown>;
    if (keys.length === 1 && keys[0] === '$hex') {
      const h = rec['$hex'];
      if (typeof h !== 'string' || !/^([0-9a-f]{2})*$/.test(h)) throw new JsonValueError('invalid $hex');
      return fromHex(h);
    }
    const m = new Map<string, Value>();
    for (const k of keys) m.set(k, jsonToValue(rec[k], depth + 1));
    return m;
  }
  throw new JsonValueError('unsupported JSON value');
}

/** Deterministic JSON text with keys sorted by code point at every level. */
export function canonicalJson(j: Json): string {
  if (j === null || typeof j !== 'object') return JSON.stringify(j);
  if (Array.isArray(j)) return '[' + j.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(j).sort(compareCodePoints);
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(j[k]!)).join(',') + '}';
}
