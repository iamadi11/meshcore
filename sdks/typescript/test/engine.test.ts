import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toHex } from '../src/bytes.ts';
import { Identity, randomBytes, workspaceId } from '../src/crypto.ts';
import { IngestError, MAX_PENDING, Workspace } from '../src/engine.ts';
import { canonicalJson } from '../src/json.ts';
import { signOp, type AssignableRole, type Body, type SignedOp } from '../src/proto.ts';
import { prng, seed } from './helpers.ts';

const T0 = 1_765_000_000_000;

/** A replica owned by one identity with its own clock. */
class Peer {
  readonly id: Identity;
  readonly ws: Workspace;
  clock: number;
  constructor(id: Identity, ws: Uint8Array, clock = T0) {
    this.id = id;
    this.ws = new Workspace(ws);
    this.clock = clock;
  }
  get hex(): string {
    return toHex(this.id.peerId);
  }
  /** Create, sign and locally apply an op; throws IngestError if invalid locally. */
  do(body: Body): SignedOp {
    this.clock += 1;
    const s = signOp(this.id, this.ws.prepare(this.id.peerId, body, this.clock));
    this.ws.ingest(s, this.clock);
    return s;
  }
  /** Pull everything `from` has that we lack (sync protocol §4.5 / semantics §9). */
  pull(from: Peer): void {
    for (const o of from.ws.opsMissingFrom(this.ws.versionVector())) this.ws.ingest(o, this.clock + 1e9);
  }
}

function genesis(owner: Identity, name = 'w'): { ws: Uint8Array; op: SignedOp } {
  const nonce = randomBytes(16);
  const ws = workspaceId(owner.peerId, nonce);
  const op = signOp(owner, { ws, author: owner.peerId, seq: 1, deps: [], ts: T0 * 1024, body: { t: 'genesis', name, nonce } });
  return { ws, op };
}

function setup(n: number): Peer[] {
  const ids = Array.from({ length: n }, (_, i) => new Identity(seed(i + 1)));
  const g = genesis(ids[0]!);
  const peers = ids.map((id) => new Peer(id, g.ws));
  for (const p of peers) p.ws.ingest(g.op, T0);
  return peers;
}

const member = (p: Peer, role: AssignableRole): Body => ({ t: 'member', peer: p.id.peerId, role });
const put = (id: string, fields: Record<string, number | string | null>): Body => ({
  t: 'rec.put',
  coll: 'c',
  id,
  fields: new Map(Object.entries(fields)),
});

function kindOf(f: () => unknown): string {
  try {
    f();
    return 'ok';
  } catch (e) {
    if (e instanceof IngestError) return e.kind;
    throw e;
  }
}

test('LWW: concurrent puts resolve by order key; null is stored; remove-wins', () => {
  const [a, b] = setup(2);
  a!.do(member(b!, 'writer'));
  b!.pull(a!);
  a!.do(put('r', { x: 'a', y: 1 }));
  b!.clock = a!.clock + 100; // b's concurrent write is later
  b!.do(put('r', { x: 'b', z: null }));
  a!.pull(b!);
  b!.pull(a!);
  for (const p of [a!, b!]) assert.deepEqual(p.ws.get('c', 'r'), new Map<string, unknown>([['x', 'b'], ['y', 1], ['z', null]]));
  // Remove-wins: a delete concurrent with a put deletes the record permanently.
  a!.do({ t: 'rec.del', coll: 'c', id: 'r' });
  b!.do(put('r', { x: 'resurrect?' }));
  a!.pull(b!);
  b!.pull(a!);
  assert.equal(a!.ws.get('c', 'r'), null);
  assert.equal(canonicalJson(a!.ws.canonicalState()), canonicalJson(b!.ws.canonicalState()));
  a!.do(put('r', { x: 'later' }));
  assert.equal(a!.ws.get('c', 'r'), null, 'deletion is permanent');
});

test('LWW tie on ts breaks by author bytes', () => {
  const [a, b] = setup(2);
  a!.do(member(b!, 'writer'));
  b!.pull(a!);
  const ts = Math.max(a!.clock, b!.clock) + 10;
  a!.clock = ts - 1;
  b!.clock = ts - 1;
  a!.do(put('r', { v: 'a' }));
  b!.do(put('r', { v: 'b' }));
  a!.pull(b!);
  const winner = a!.hex > b!.hex ? 'a' : 'b';
  assert.equal(a!.ws.get('c', 'r')!.get('v'), winner);
});

test('revocation wins over concurrent writes; earlier writes stay effective', () => {
  const [o, w] = setup(2);
  o!.do(member(w!, 'writer'));
  w!.pull(o!);
  w!.do(put('before', { v: 1 }));
  o!.pull(w!);
  o!.do(member(w!, 'none')); // revoke
  w!.do(put('concurrent', { v: 2 })); // w has not seen the revocation
  w!.do({ t: 'text.ins', coll: 'c', id: 'doc', field: 'body', after: null, text: 'hidden' });
  o!.pull(w!);
  w!.pull(o!);
  for (const p of [o!, w!]) {
    assert.ok(p.ws.get('c', 'before'));
    assert.equal(p.ws.get('c', 'concurrent'), null);
    assert.equal(p.ws.text('c', 'doc', 'body'), '', 'ineffective insert stays as invisible anchor');
  }
  // After seeing its revocation, w cannot write any more.
  assert.equal(kindOf(() => w!.do(put('after', { v: 3 }))), 'Unauthorized');
});

test('membership rules: admin limits, owner immutable, readers/writers cannot grant, most restrictive wins', () => {
  const [o, adm, x, y] = setup(4);
  o!.do(member(adm!, 'admin'));
  adm!.pull(o!);
  assert.equal(kindOf(() => adm!.do(member(x!, 'admin'))), 'Unauthorized', 'admin cannot grant admin');
  adm!.do(member(x!, 'writer'));
  x!.pull(adm!);
  assert.equal(kindOf(() => x!.do(member(y!, 'reader'))), 'Unauthorized', 'writer cannot grant');
  assert.equal(kindOf(() => adm!.do(member(o!, 'none'))), 'Unauthorized', 'owner cannot be targeted');
  assert.equal(kindOf(() => o!.do(member(o!, 'reader'))), 'Unauthorized', 'not even by the owner');
  o!.pull(adm!);
  o!.do(member(y!, 'admin'));
  adm!.pull(o!);
  assert.equal(kindOf(() => adm!.do(member(y!, 'none'))), 'Unauthorized', 'admin cannot demote admin');
  // Concurrent grants → most restrictive.
  adm!.do(member(x!, 'reader'));
  o!.do(member(x!, 'writer'));
  o!.pull(adm!);
  adm!.pull(o!);
  assert.equal(o!.ws.role(x!.id.peerId), 'reader');
  assert.equal(adm!.ws.role(x!.id.peerId), 'reader');
  // A later op that has seen both resolves it.
  o!.do(member(x!, 'writer'));
  assert.equal(o!.ws.role(x!.id.peerId), 'writer');
  // Revocation is not transitive: x's grant by adm survives adm's revocation.
  o!.do(member(adm!, 'none'));
  assert.equal(o!.ws.role(x!.id.peerId), 'writer');
  assert.equal(o!.ws.members().get(adm!.hex), undefined);
});

test('text: concurrent inserts converge, unicode scalar indexing, deletes', () => {
  const [a, b] = setup(2);
  a!.do(member(b!, 'writer'));
  b!.pull(a!);
  a!.do(a!.ws.textInsertBody('c', 'd', 'f', 0, 'h😀llo'));
  b!.pull(a!);
  assert.equal(b!.ws.textCharIds('c', 'd', 'f').length, 5);
  a!.do(a!.ws.textInsertBody('c', 'd', 'f', 2, 'A'));
  b!.do(b!.ws.textInsertBody('c', 'd', 'f', 2, 'B'));
  b!.do(b!.ws.textDeleteBody('c', 'd', 'f', 1, 1)!); // delete the emoji
  a!.pull(b!);
  b!.pull(a!);
  const t = a!.ws.text('c', 'd', 'f');
  assert.equal(t, b!.ws.text('c', 'd', 'f'));
  assert.ok(t === 'hABllo' || t === 'hBAllo', t ?? 'null');
  assert.equal(a!.ws.textDeleteBody('c', 'd', 'f', 99, 1), null);
  // A delete spanning several runs produces one range per run.
  const del = a!.ws.textDeleteBody('c', 'd', 'f', 0, 6)!;
  assert.equal(del.t, 'text.del');
  a!.do(del);
  assert.equal(a!.ws.text('c', 'd', 'f'), '');
  // Bad references are rejected.
  const ins = a!.ws.ops().find((o) => o.op.body.t === 'text.ins')!;
  assert.equal(
    kindOf(() => a!.do({ t: 'text.del', coll: 'c', id: 'd', field: 'f', ranges: [{ op: ins.id, start: 4, len: 2 }] })),
    'BadTextRef',
  );
  assert.equal(
    kindOf(() => a!.do({ t: 'text.ins', coll: 'c', id: 'd', field: 'other', after: { op: ins.id, idx: 0 }, text: 'x' })),
    'BadTextRef',
  );
});

test('prepare(): deps capped at 32 and keep the author\'s previous op', () => {
  const peers = setup(40);
  const o = peers[0]!;
  for (const p of peers.slice(1)) o.do(member(p, 'writer'));
  for (const p of peers.slice(1)) {
    p.pull(o);
    p.do(put(p.hex.slice(0, 8), { v: 1 }));
  }
  o.do(put('mine', { v: 0 }));
  for (const p of peers.slice(1)) o.pull(p);
  const op = o.ws.prepare(o.id.peerId, put('x', { v: 2 }), o.clock + 1);
  assert.equal(op.deps.length, 32);
  const own = o.ws.ops().filter((x) => toHex(x.op.author) === o.hex).pop()!;
  assert.ok(op.deps.some((d) => toHex(d) === own.idHex));
  const s = o.do(put('x', { v: 2 }));
  assert.equal(s.op.seq, own.op.seq + 1);
  assert.ok(s.op.ts > own.op.ts);
});

test('randomized convergence: random actions/syncs, then shuffled+duplicated delivery to a fresh replica', () => {
  const rnd = prng(0xc0ffee);
  const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;
  const peers = setup(4);
  const [o] = peers;
  o!.do(member(peers[1]!, 'admin'));
  o!.do(member(peers[2]!, 'writer'));
  o!.do(member(peers[3]!, 'writer'));
  for (const p of peers.slice(1)) p.pull(o!);
  const roles: AssignableRole[] = ['writer', 'reader', 'none', 'writer'];
  const ids = ['a', 'b', 'c'];
  const alphabet = ['x', 'y', 'é', '😀', ' '];
  let applied = 0;
  let rejected = 0;
  const ITER = 300;
  for (let i = 0; i < ITER; i++) {
    const p = pick(peers);
    p.clock += Math.floor(rnd() * 3);
    const r = rnd();
    let body: Body | null;
    if (r < 0.3) body = put(pick(ids), { [pick(['f', 'g'])]: Math.floor(rnd() * 100) });
    else if (r < 0.33) body = { t: 'rec.del', coll: 'c', id: pick(ids) };
    else if (r < 0.6) {
      const len = p.ws.textCharIds('c', 'doc', 'body').length;
      body = p.ws.textInsertBody('c', 'doc', 'body', Math.floor(rnd() * (len + 1)), pick(alphabet) + pick(alphabet));
    } else if (r < 0.72) {
      const len = p.ws.textCharIds('c', 'doc', 'body').length;
      body = p.ws.textDeleteBody('c', 'doc', 'body', Math.floor(rnd() * (len + 1)), 1 + Math.floor(rnd() * 3));
    } else if (r < 0.8) body = member(pick(peers.slice(1)), pick(roles));
    else body = null;
    if (body) {
      try {
        p.do(body);
        applied++;
      } catch (e) {
        if (!(e instanceof IngestError)) throw e;
        rejected++;
      }
    }
    if (rnd() < 0.5) {
      const q = pick(peers);
      if (q !== p) p.pull(q);
    }
  }
  // Full sync until quiescent.
  for (let round = 0; round < 3; round++) for (const p of peers) for (const q of peers) if (p !== q) p.pull(q);
  const states = peers.map((p) => canonicalJson(p.ws.canonicalState()));
  for (const s of states) assert.equal(s, states[0]);
  assert.ok(applied > 100, `applied ${applied}, rejected ${rejected}`);
  // Fresh replica: shuffled and duplicated delivery.
  const all = o!.ws.ops();
  assert.equal(all.length, peers[1]!.ws.size);
  const deliveries = [...all, ...all.filter(() => rnd() < 0.5)];
  for (let i = deliveries.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [deliveries[i], deliveries[j]] = [deliveries[j]!, deliveries[i]!];
  }
  const fresh = new Workspace(o!.ws.ws);
  for (const d of deliveries) fresh.ingest(d, T0 + 1e9);
  assert.equal(fresh.size, all.length);
  assert.equal(fresh.pendingSize, 0);
  assert.equal(canonicalJson(fresh.canonicalState()), states[0]);
  // Duplicates of everything are no-ops.
  for (const d of all) assert.equal(fresh.ingest(d, T0 + 1e9).status, 'duplicate');
});

test('genesis rules and far-future deferral', () => {
  const [a] = setup(1);
  const other = genesis(a!.id);
  assert.equal(kindOf(() => a!.ws.ingest(other.op, T0)), 'WrongWorkspace');
  // A second genesis for the same ws (same nonce) is a duplicate; a non-genesis op on an empty replica fails.
  const empty = new Workspace(a!.ws.ws);
  const op = a!.do(put('r', { v: 1 }));
  assert.equal(empty.ingest(op, T0).status, 'pending');
  const far = signOp(a!.id, a!.ws.prepare(a!.id.peerId, put('r', { v: 2 }), T0 + 2 * 86_400_000));
  assert.equal(kindOf(() => a!.ws.ingest(far, T0)), 'Deferred');
  assert.equal(a!.ws.ingest(far, T0 + 2 * 86_400_000).status, 'applied');
});

test('pending buffer is bounded', () => {
  const [a] = setup(1);
  const ws = new Workspace(a!.ws.ws);
  const op = a!.do(put('r', { v: 1 }));
  // Distinct fake ids referencing a missing dep (ingest trusts decode for ids/signatures).
  for (let i = 0; i < MAX_PENDING; i++) {
    assert.equal(ws.ingest({ ...op, idHex: i.toString(16).padStart(64, '0') }, T0).status, 'pending');
  }
  assert.equal(kindOf(() => ws.ingest({ ...op, idHex: 'f'.repeat(64) }, T0)), 'PendingFull');
  assert.equal(new IngestError('PendingFull').code, 'rate_limited');
});
