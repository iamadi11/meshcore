/**
 * Text diffing for collaborative editing on MeshCore RGA text fields.
 *
 * MeshCore text positions count Unicode scalar values (code points), not UTF-16 code
 * units, so every function here works on `[...str]` arrays. DOM selection offsets are
 * UTF-16; `utf16ToCp` / `cpToUtf16` convert between the two.
 *
 * Pure module: no SDK, DOM or framework imports (unit-tested under node:test).
 */

export type TextOp = { type: 'delete'; pos: number; len: number } | { type: 'insert'; pos: number; text: string };

/** One contiguous replacement: delete `del` scalars at `pos`, then insert `ins` there. */
export interface Region {
  pos: number;
  del: number;
  ins: string[];
}

export function chars(s: string): string[] {
  return Array.from(s);
}

/**
 * Minimal single-region diff by common prefix / common suffix, in scalar values.
 * Returns null when the strings are equal.
 */
export function diffRegion(oldStr: string, newStr: string): Region | null {
  if (oldStr === newStr) return null;
  const a = chars(oldStr);
  const b = chars(newStr);
  let pre = 0;
  const max = Math.min(a.length, b.length);
  while (pre < max && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < max - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return { pos: pre, del: a.length - pre - suf, ins: b.slice(pre, b.length - suf) };
}

/** Ops turning `oldStr` into `newStr`: at most one delete followed by at most one insert. */
export function editOps(oldStr: string, newStr: string): TextOp[] {
  const r = diffRegion(oldStr, newStr);
  if (r === null) return [];
  const ops: TextOp[] = [];
  if (r.del > 0) ops.push({ type: 'delete', pos: r.pos, len: r.del });
  if (r.ins.length > 0) ops.push({ type: 'insert', pos: r.pos, text: r.ins.join('') });
  return ops;
}

/** Apply ops to a string (scalar-value positions). Used by tests and as a local model. */
export function applyOps(s: string, ops: readonly TextOp[]): string {
  let c = chars(s);
  for (const op of ops) {
    if (op.type === 'delete') {
      c = [...c.slice(0, op.pos), ...c.slice(op.pos + op.len)];
    } else {
      const p = Math.min(op.pos, c.length);
      c = [...c.slice(0, p), ...chars(op.text), ...c.slice(p)];
    }
  }
  return c.join('');
}

/** Map a base position through a remote region (positions inside a deleted span collapse to its end). */
function mapThrough(i: number, r: Region): number {
  if (i <= r.pos) return i;
  if (i >= r.pos + r.del) return i - r.del + r.ins.length;
  return r.pos + r.ins.length;
}

/**
 * Three-way rebase. `base` is the text both the editor and the SDK last agreed on; the
 * editor now holds `local`, the SDK (after remote ops) holds `remote`. Returns the ops that
 * apply the local edit to `remote`, in order (positions valid when applied sequentially).
 * Characters the remote side already deleted are not deleted twice.
 */
export function rebaseOps(base: string, local: string, remote: string): TextOp[] {
  const l = diffRegion(base, local);
  if (l === null) return [];
  const r = diffRegion(base, remote);
  if (r === null) return editOps(base, local);
  const ops: TextOp[] = [];
  const lEnd = l.pos + l.del;
  // Part of the local deletion after the remote region (apply first: higher positions).
  const s2 = Math.max(l.pos, r.pos + r.del);
  if (lEnd > s2) ops.push({ type: 'delete', pos: mapThrough(s2, r), len: lEnd - s2 });
  // Part before the remote region (positions unaffected by the remote edit).
  const e1 = Math.min(lEnd, r.pos);
  if (e1 > l.pos) ops.push({ type: 'delete', pos: l.pos, len: e1 - l.pos });
  if (l.ins.length > 0) ops.push({ type: 'insert', pos: mapThrough(l.pos, r), text: l.ins.join('') });
  return ops;
}

/** Map a caret (scalar index into `oldStr`) to the corresponding index in `newStr`. */
export function transformCaret(oldStr: string, newStr: string, caret: number): number {
  const r = diffRegion(oldStr, newStr);
  if (r === null) return caret;
  if (caret <= r.pos) return caret;
  if (caret >= r.pos + r.del) return caret - r.del + r.ins.length;
  return r.pos + r.ins.length;
}

/** UTF-16 offset (DOM selection) → scalar index. A lone half of a pair rounds down. */
export function utf16ToCp(s: string, offset: number): number {
  let u = 0;
  let cp = 0;
  for (const ch of s) {
    if (u + ch.length > offset) break;
    u += ch.length;
    cp++;
  }
  return cp;
}

/** Scalar index → UTF-16 offset. */
export function cpToUtf16(s: string, cp: number): number {
  let u = 0;
  let i = 0;
  for (const ch of s) {
    if (i >= cp) break;
    u += ch.length;
    i++;
  }
  return u;
}
