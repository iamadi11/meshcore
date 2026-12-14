/** Conformance: every vector file in specifications/test-vectors/ must pass. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromHex, toHex } from '../src/bytes.ts';
import { decode, encode, type Value } from '../src/cbor.ts';
import { blobHash, hash, Identity, lanTag, opId, verify, workspaceId } from '../src/crypto.ts';
import { IngestError, Workspace } from '../src/engine.ts';
import {
  decodeBeacon,
  decodeIdentityProof,
  decodeMessage,
  decodeSignedOp,
  decodeTicket,
  encodeBeacon,
  encodeIdentityProof,
  encodeMessage,
  encodeSignedOp,
  encodeTicket,
  makeIdentityProof,
  opToValue,
  verifyIdentityProof,
} from '../src/proto.ts';

const VECTORS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'specifications', 'test-vectors');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
function load(name: string): Any {
  return JSON.parse(readFileSync(join(VECTORS, name), 'utf8'));
}

/** Typed value JSON (vectors README) → Value. */
function typed(t: Any): Value {
  if ('int' in t) return t.int as number;
  if ('bytes' in t) return fromHex(t.bytes);
  if ('text' in t) return t.text as string;
  if ('bool' in t) return t.bool as boolean;
  if ('null' in t) return null;
  if ('array' in t) return (t.array as Any[]).map(typed);
  if ('map' in t) return new Map((t.map as [string, Any][]).map(([k, v]) => [k, typed(v)]));
  throw new Error('unknown typed value ' + JSON.stringify(t));
}

/** Value → typed JSON, preserving map entry order (canonical order after decode). */
function toTyped(v: Value): Any {
  if (typeof v === 'number') return { int: v };
  if (typeof v === 'string') return { text: v };
  if (typeof v === 'boolean') return { bool: v };
  if (v === null) return { null: true };
  if (v instanceof Uint8Array) return { bytes: toHex(v) };
  if (Array.isArray(v)) return { array: v.map(toTyped) };
  return { map: [...v].map(([k, x]) => [k, toTyped(x)]) };
}

const KNOWN = new Set(['cbor.json', 'crypto.json', 'ops.json', 'state.json', 'messages.json']);
test('every vector file is covered by this suite', () => {
  const files = readdirSync(VECTORS).filter((f) => f.endsWith('.json'));
  assert.ok(files.length > 0);
  for (const f of files) assert.ok(KNOWN.has(f), `uncovered vector file ${f}`);
});

test('cbor.json valid: encode(value) == hex and decode(hex) == value', () => {
  const v = load('cbor.json');
  assert.ok(v.valid.length > 0);
  for (const c of v.valid) {
    const val = typed(c.value);
    assert.equal(toHex(encode(val)), c.hex, c.name);
    assert.deepEqual(toTyped(decode(fromHex(c.hex))), c.value, c.name);
  }
});

test('cbor.json invalid: decode fails with the named reason', () => {
  const v = load('cbor.json');
  assert.ok(v.invalid.length > 0);
  for (const c of v.invalid) {
    assert.throws(() => decode(fromHex(c.hex)), (e: Any) => e.reason === c.error, `${c.name}: ${c.error}`);
  }
});

test('crypto.json: identities, signatures, workspace id, LAN tag, blob hash, op id domain', () => {
  const v = load('crypto.json');
  for (const i of v.identities) assert.equal(toHex(new Identity(fromHex(i.seed)).peerId), i.peer_id);
  for (const s of v.signatures) {
    const id = new Identity(fromHex(s.seed));
    const sig = id.sign(s.domain, fromHex(s.msg));
    assert.equal(toHex(sig), s.sig);
    assert.ok(verify(id.peerId, s.domain, fromHex(s.msg), sig));
    assert.ok(!verify(id.peerId, s.domain + 'x', fromHex(s.msg), sig));
  }
  assert.equal(toHex(workspaceId(fromHex(v.workspace_id.owner), fromHex(v.workspace_id.nonce))), v.workspace_id.ws);
  assert.equal(toHex(lanTag(fromHex(v.lan_tag.ws))), v.lan_tag.tag);
  assert.equal(toHex(blobHash(fromHex(v.blob_hash.data))), v.blob_hash.hash);
  assert.equal(toHex(hash(...v.hash_concat_example.parts.map(fromHex))), v.hash_concat_example.hash);
  assert.equal(v.op_id_domain, 'meshcore/op/v1');
});

test('ops.json valid: decode, op_id, typed op, re-encode identity', () => {
  const v = load('ops.json');
  assert.ok(v.valid.length > 0);
  for (const c of v.valid) {
    const s = decodeSignedOp(fromHex(c.signed_op));
    assert.equal(toHex(s.opBytes), c.op_bytes);
    assert.equal(s.idHex, c.op_id);
    assert.equal(toHex(opId(s.opBytes)), c.op_id);
    assert.equal(toHex(s.op.author), c.author);
    assert.equal(s.op.seq, c.seq);
    assert.equal(s.op.ts, c.ts);
    assert.equal(s.op.body.t, c.kind);
    assert.deepEqual(toTyped(decode(s.opBytes)), c.op_typed);
    // Re-encoding the parsed op reproduces the exact bytes.
    assert.equal(toHex(encode(opToValue(s.op))), c.op_bytes);
    assert.equal(toHex(encodeSignedOp(s)), c.signed_op);
  }
});

test('ops.json invalid: decode must fail', () => {
  const v = load('ops.json');
  assert.ok(v.invalid.length > 0);
  for (const c of v.invalid) assert.throws(() => decodeSignedOp(fromHex(c.signed_op)), c.name);
});

test('state.json: replay (reverse order, re-offering transient refusals) gives the canonical state; rejected_after ops fail', () => {
  const v = load('state.json');
  assert.ok(v.scenarios.length > 0);
  for (const sc of v.scenarios) {
    const ops = (sc.ops as string[]).map((h) => decodeSignedOp(fromHex(h)));
    const genesis = ops.find((o) => o.op.body.t === 'genesis');
    assert.ok(genesis, sc.name);
    const ws = new Workspace(genesis.op.ws);
    // Re-offer transiently refused ops until no progress (semantics §2 rule 3).
    let queue = [...ops].reverse();
    while (queue.length > 0) {
      const refused = queue.filter((o) => {
        try {
          ws.ingest(o, sc.now_ms);
          return false;
        } catch (e) {
          if (e instanceof IngestError && e.transient) return true;
          throw e;
        }
      });
      if (refused.length === queue.length) break;
      queue = refused;
    }
    assert.equal(ws.size, ops.length, `${sc.name}: all ops applied`);
    assert.equal(ws.pendingSize, 0);
    assert.deepEqual(ws.canonicalState(), sc.expected_state, sc.name);
    for (const r of sc.rejected_after) {
      const op = decodeSignedOp(fromHex(r.signed_op));
      assert.throws(
        () => ws.ingest(op, sc.now_ms),
        (e: Any) => e instanceof IngestError && e.kind === r.error,
        `${sc.name}: expected ${r.error}`,
      );
    }
    assert.deepEqual(ws.canonicalState(), sc.expected_state, `${sc.name} unchanged after rejections`);
  }
});

test('state.json: forward order and duplicated delivery converge to the same state', () => {
  const v = load('state.json');
  for (const sc of v.scenarios) {
    const ops = (sc.ops as string[]).map((h) => decodeSignedOp(fromHex(h)));
    const ws = new Workspace(ops[0]!.op.ws);
    for (const o of [...ops, ...ops]) ws.ingest(o, sc.now_ms);
    assert.deepEqual(ws.canonicalState(), sc.expected_state, sc.name);
  }
});

test('messages.json: session messages encode/decode', () => {
  const v = load('messages.json');
  assert.ok(v.messages.length > 0);
  for (const c of v.messages) {
    const bytes = fromHex(c.hex);
    assert.deepEqual(toTyped(decode(bytes)), c.typed, c.name);
    const m = decodeMessage(bytes);
    assert.notEqual(m.t, 'unknown', c.name);
    assert.equal(toHex(encodeMessage(m)), c.hex, c.name);
    assert.equal(toHex(encode(typed(c.typed))), c.hex, c.name);
  }
});

test('messages.json: unknown message type is ignored, not rejected', () => {
  const v = load('messages.json');
  const m = decodeMessage(fromHex(v.unknown_type.hex));
  assert.equal(m.t, 'unknown');
});

test('messages.json: identity proof', () => {
  const v = load('messages.json');
  const id = new Identity(fromHex(v.identity_proof.seed));
  const ns = fromHex(v.identity_proof.noise_static);
  const p = makeIdentityProof(id, ns);
  assert.equal(toHex(encodeIdentityProof(p)), v.identity_proof.hex);
  const d = decodeIdentityProof(fromHex(v.identity_proof.hex));
  assert.ok(verifyIdentityProof(d, ns));
  const other = ns.slice();
  other[0]! ^= 1;
  assert.ok(!verifyIdentityProof(d, other));
});

test('messages.json: ticket', () => {
  const v = load('messages.json');
  const t = decodeTicket(v.ticket.text);
  assert.equal(toHex(t.ws), v.ticket.ws);
  assert.equal(toHex(t.peer), v.ticket.peer);
  assert.deepEqual(t.addrs, v.ticket.addrs);
  assert.equal(encodeTicket({ ws: fromHex(v.ticket.ws), peer: fromHex(v.ticket.peer), addrs: v.ticket.addrs }), v.ticket.text);
});

test('messages.json: beacon', () => {
  const v = load('messages.json');
  const b = decodeBeacon(fromHex(v.beacon.hex));
  assert.equal(toHex(encodeBeacon(b)), v.beacon.hex);
  assert.equal(b.port, 7400);
  assert.equal(b.tags.length, 1);
});
