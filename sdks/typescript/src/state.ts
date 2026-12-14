/**
 * Materialised CRDT state: LWW records with remove-wins deletion (semantics §6) and RGA
 * text (semantics §7). `apply` is commutative over effective ops given validity.
 */
import { compareCodePoints } from './bytes.ts';
import type { Value } from './cbor.ts';
import { sortedObject, valueToJson, type Json } from './json.ts';
import type { CharId, SignedOp } from './proto.ts';
import { toHex } from './bytes.ts';

/** Order key `(ts, author bytes, OpId bytes)` (semantics §1); hex compares like bytes. */
export interface OrderKey {
  ts: number;
  author: string;
  id: string;
}

export function compareKeys(a: OrderKey, b: OrderKey): number {
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  if (a.author !== b.author) return a.author < b.author ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export function orderKey(s: SignedOp): OrderKey {
  return { ts: s.op.ts, author: toHex(s.op.author), id: s.idHex };
}

/** Visible character id with hex op id. */
export interface CharRef {
  op: string;
  idx: number;
}

interface RecState {
  fields: Map<string, { key: OrderKey; value: Value }>;
  exists: boolean;
  deleted: boolean;
}

interface Run {
  key: OrderKey;
  chars: string[];
  deleted: boolean[];
  visible: boolean;
}

interface Child {
  key: OrderKey;
  id: string;
}

const ROOT = '';
function anchorKey(op: string, idx: number): string {
  return `${op}:${idx}`;
}

class Text {
  private readonly runs = new Map<string, Run>();
  /** Anchor (ROOT or "op:idx") → inserting ops, sorted by descending order key. */
  private readonly children = new Map<string, Child[]>();
  /** Deletions that arrived before the run they target (robustness for arbitrary order). */
  private readonly earlyDels = new Map<string, [number, number][]>();

  insert(s: SignedOp, after: CharId | null, text: string, visible: boolean): void {
    if (this.runs.has(s.idHex)) return;
    const chars = Array.from(text);
    const deleted = new Array<boolean>(chars.length).fill(false);
    const early = this.earlyDels.get(s.idHex);
    if (early) {
      this.earlyDels.delete(s.idHex);
      for (const [start, len] of early) markDeleted(deleted, start, len);
    }
    const key = orderKey(s);
    const anchor = after === null ? ROOT : anchorKey(toHex(after.op), after.idx);
    let sibs = this.children.get(anchor);
    if (!sibs) {
      sibs = [];
      this.children.set(anchor, sibs);
    }
    let pos = 0;
    while (pos < sibs.length && compareKeys(sibs[pos]!.key, key) > 0) pos++;
    sibs.splice(pos, 0, { key, id: s.idHex });
    this.runs.set(s.idHex, { key, chars, deleted, visible });
  }

  delete(op: string, start: number, len: number): void {
    const run = this.runs.get(op);
    if (run) markDeleted(run.deleted, start, len);
    else {
      const l = this.earlyDels.get(op) ?? [];
      l.push([start, len]);
      this.earlyDels.set(op, l);
    }
  }

  /** Pre-order traversal; children in descending order-key order (continuation included). */
  walk(f: (c: CharRef, ch: string) => void): void {
    const stack: [string, number][] = [];
    const roots = this.children.get(ROOT) ?? [];
    for (let i = roots.length - 1; i >= 0; i--) stack.push([roots[i]!.id, 0]);
    while (stack.length > 0) {
      const [op, i] = stack.pop()!;
      const run = this.runs.get(op);
      if (!run || i >= run.chars.length) continue;
      if (run.visible && !run.deleted[i]) f({ op, idx: i }, run.chars[i]!);
      stack.push([op, i + 1]);
      const kids = this.children.get(anchorKey(op, i));
      if (kids) {
        const bigger = kids.filter((k) => compareKeys(k.key, run.key) > 0);
        const smaller = kids.filter((k) => compareKeys(k.key, run.key) <= 0);
        if (smaller.length > 0) {
          stack.pop();
          for (let j = smaller.length - 1; j >= 0; j--) stack.push([smaller[j]!.id, 0]);
          stack.push([op, i + 1]);
        }
        for (let j = bigger.length - 1; j >= 0; j--) stack.push([bigger[j]!.id, 0]);
      }
    }
  }

  render(): string {
    let s = '';
    this.walk((_, ch) => {
      s += ch;
    });
    return s;
  }
}

function markDeleted(d: boolean[], start: number, len: number): void {
  const end = Math.min(d.length, start + len);
  for (let i = start; i < end; i++) d[i] = true;
}

type Nested<T> = Map<string, Map<string, T>>;
function nestedGet<T>(m: Nested<T>, a: string, b: string): T | undefined {
  return m.get(a)?.get(b);
}
function nestedGetOrInsert<T>(m: Nested<T>, a: string, b: string, mk: () => T): T {
  let inner = m.get(a);
  if (!inner) {
    inner = new Map();
    m.set(a, inner);
  }
  let v = inner.get(b);
  if (v === undefined) {
    v = mk();
    inner.set(b, v);
  }
  return v;
}

export class State {
  /** coll → id → record */
  private readonly records: Nested<RecState> = new Map();
  /** coll → id → field → text */
  private readonly texts: Nested<Map<string, Text>> = new Map();

  apply(s: SignedOp, effective: boolean): void {
    const b = s.op.body;
    switch (b.t) {
      case 'rec.put': {
        if (!effective) return;
        const r = nestedGetOrInsert(this.records, b.coll, b.id, newRec);
        r.exists = true;
        const key = orderKey(s);
        for (const [k, v] of b.fields) {
          const cur = r.fields.get(k);
          if (!cur || compareKeys(cur.key, key) < 0) r.fields.set(k, { key, value: v });
        }
        return;
      }
      case 'rec.del':
        if (effective) nestedGetOrInsert(this.records, b.coll, b.id, newRec).deleted = true;
        return;
      case 'text.ins':
        this.textFor(b.coll, b.id, b.field).insert(s, b.after, b.text, effective);
        return;
      case 'text.del': {
        if (!effective) return;
        const t = this.textFor(b.coll, b.id, b.field);
        for (const r of b.ranges) t.delete(toHex(r.op), r.start, r.len);
        return;
      }
      default:
        return;
    }
  }

  private textFor(coll: string, id: string, field: string): Text {
    const fields = nestedGetOrInsert(this.texts, coll, id, () => new Map<string, Text>());
    let t = fields.get(field);
    if (!t) {
      t = new Text();
      fields.set(field, t);
    }
    return t;
  }

  private live(coll: string, id: string): RecState | undefined {
    const r = nestedGet(this.records, coll, id);
    return r && r.exists && !r.deleted ? r : undefined;
  }

  isDeleted(coll: string, id: string): boolean {
    return nestedGet(this.records, coll, id)?.deleted ?? false;
  }

  /** Fields of a live record, or null. */
  get(coll: string, id: string): Map<string, Value> | null {
    const r = this.live(coll, id);
    return r ? fieldsOf(r) : null;
  }

  /** Live records of a collection sorted by id (code-point order). */
  list(coll: string): [string, Map<string, Value>][] {
    const m = this.records.get(coll);
    if (!m) return [];
    return [...m]
      .filter(([, r]) => r.exists && !r.deleted)
      .sort((a, b) => compareCodePoints(a[0], b[0]))
      .map(([id, r]) => [id, fieldsOf(r)]);
  }

  /** Visible text of a field; null if no insert exists or the record is deleted. */
  text(coll: string, id: string, field: string): string | null {
    if (this.isDeleted(coll, id)) return null;
    const t = nestedGet(this.texts, coll, id)?.get(field);
    return t ? t.render() : null;
  }

  textCharIds(coll: string, id: string, field: string): CharRef[] {
    const out: CharRef[] = [];
    nestedGet(this.texts, coll, id)?.get(field)?.walk((c) => out.push(c));
    return out;
  }

  /** `records` and `texts` parts of the canonical state document (semantics §8). */
  canonical(): { records: Json; texts: Json } {
    const records: [string, Json][] = [];
    for (const [coll, ids] of this.records) {
      const recs: [string, Json][] = [];
      for (const [id, r] of ids) {
        if (r.exists && !r.deleted) recs.push([id, valueToJson(fieldsOf(r))]);
      }
      if (recs.length > 0) records.push([coll, sortedObject(recs)]);
    }
    const texts: [string, Json][] = [];
    for (const [coll, ids] of this.texts) {
      const byId: [string, Json][] = [];
      for (const [id, fields] of ids) {
        if (this.isDeleted(coll, id)) continue;
        byId.push([id, sortedObject([...fields].map(([f, t]) => [f, t.render()] as const))]);
      }
      if (byId.length > 0) texts.push([coll, sortedObject(byId)]);
    }
    return { records: sortedObject(records), texts: sortedObject(texts) };
  }
}

function newRec(): RecState {
  return { fields: new Map(), exists: false, deleted: false };
}

function fieldsOf(r: RecState): Map<string, Value> {
  const m = new Map<string, Value>();
  for (const k of [...r.fields.keys()].sort(compareCodePoints)) m.set(k, r.fields.get(k)!.value);
  return m;
}
