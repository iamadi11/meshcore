/** Negative/adversarial tests: malformed records, oversize frames, forged ops, replays, fuzzing. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { concat, fromHex, toHex } from '../src/bytes.ts';
import { CborError, decode, encode, type Value } from '../src/cbor.ts';
import { Identity, verify } from '../src/crypto.ts';
import type { MeshEvent } from '../src/node.ts';
import { XXHandshake, type CipherState } from '../src/noise.ts';
import { memoryPipePair, type MessagePipe } from '../src/pipe.ts';
import {
  decodeMessage,
  decodeSignedOp,
  encodeIdentityProof,
  encodeMessage,
  encodeSignedOp,
  makeIdentityProof,
  ProtoError,
  type Message,
} from '../src/proto.ts';
import { newNode, prng, waitFor } from './helpers.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const VECTORS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'specifications', 'test-vectors');

/** A hand-driven initiator speaking raw Noise + records to a MeshNode responder. */
class RawPeer {
  readonly id = new Identity(new Uint8Array(32).fill(77));
  readonly pipe: MessagePipe;
  readonly received: Message[] = [];
  closed = false;
  send!: CipherState;
  recv!: CipherState;
  #rx: Uint8Array = new Uint8Array(0);
  constructor(pipe: MessagePipe) {
    this.pipe = pipe;
  }
  async handshake(): Promise<void> {
    const hs = new XXHandshake({ initiator: true });
    const inbox: Uint8Array[] = [];
    this.pipe.setHandlers({
      message: (d) => {
        if (!hs.isFinished) inbox.push(d);
        else this.#onData(d);
      },
      close: () => (this.closed = true),
    });
    this.pipe.send(hs.writeMessage(new Uint8Array(0)));
    await waitFor(() => inbox.length > 0);
    hs.readMessage(inbox.shift()!);
    this.pipe.send(hs.writeMessage(encodeIdentityProof(makeIdentityProof(this.id, hs.localStatic))));
    ({ send: this.send, recv: this.recv } = hs.split());
  }
  #onData(d: Uint8Array): void {
    this.#rx = concat(this.#rx, this.recv.decrypt(d));
    while (this.#rx.length >= 4) {
      const len = new DataView(this.#rx.buffer, this.#rx.byteOffset).getUint32(0);
      if (this.#rx.length < 4 + len) return;
      this.received.push(decodeMessage(this.#rx.slice(4, 4 + len)));
      this.#rx = this.#rx.slice(4 + len);
    }
  }
  rawRecord(body: Uint8Array, lenOverride?: number): void {
    const len = lenOverride ?? body.length;
    const hdr = Uint8Array.of(len >>> 24, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff);
    this.pipe.send(this.send.encrypt(concat(hdr, body)));
  }
  msg(m: Message): void {
    this.rawRecord(encodeMessage(m));
  }
  errors(): string[] {
    return this.received.filter((m) => m.t === 'error').map((m) => (m as { code: string }).code);
  }
}

async function setupRaw(): Promise<{ node: Awaited<ReturnType<typeof newNode>>; raw: RawPeer; ws: string; events: MeshEvent[] }> {
  const node = await newNode(1);
  const { ws } = await node.createWorkspace('sec');
  const [pa, pb] = memoryPipePair();
  const raw = new RawPeer(pa);
  void node.accept(pb).catch(() => {});
  await raw.handshake();
  const events: MeshEvent[] = [];
  node.on((e) => events.push(e));
  return { node, raw, ws, events };
}

test('message before hello is a protocol violation', async () => {
  const { node, raw, ws } = await setupRaw();
  raw.msg({ t: 'synced', ws: fromHex(ws) });
  await waitFor(() => raw.closed, 2000, 'close');
  assert.deepEqual(raw.errors(), ['bad_message']);
  node.close();
});

test('malformed records → bad_message; unknown types ignored; oversize length prefix closes', async () => {
  const { node, raw } = await setupRaw();
  raw.msg({ t: 'hello', versions: [1], agent: 'raw' });
  await waitFor(() => raw.received.some((m) => m.t === 'hello'));
  raw.rawRecord(Uint8Array.of(0xff, 0x00)); // invalid CBOR
  raw.rawRecord(encode(new Map<string, Value>([['t', 'sync'], ['ws', new Uint8Array(3)], ['vv', []]]))); // malformed known type
  raw.rawRecord(encode(new Map<string, Value>([['t', 'future.thing'], ['x', 1]]))); // unknown type: ignored
  raw.rawRecord(new Uint8Array(0)); // empty record
  await waitFor(() => raw.errors().length === 3, 2000, 'three bad_message errors');
  assert.deepEqual(raw.errors(), ['bad_message', 'bad_message', 'bad_message']);
  assert.ok(!raw.closed);
  raw.rawRecord(new Uint8Array(0), 1_048_577); // length prefix above 1 MiB
  await waitFor(() => raw.closed, 2000, 'close on oversize record');
  node.close();
});

test('unsupported version is refused', async () => {
  const { node, raw } = await setupRaw();
  raw.msg({ t: 'hello', versions: [2, 3], agent: 'future' });
  await waitFor(() => raw.closed, 2000, 'close');
  assert.ok(raw.errors().includes('unsupported_version'));
  node.close();
});

test('forged, malformed and unknown-key ops are rejected; replays are idempotent', async () => {
  const { node, raw, ws, events } = await setupRaw();
  const genesis = node.replicaOf(ws)!.ops()[0]!;
  // Unsolicited ops (no sync session) are refused before verification, identically for a held
  // and an unknown workspace (no oracle for which workspaces exist).
  raw.msg({ t: 'hello', versions: [1], agent: 'raw' });
  await waitFor(() => raw.received.some((m) => m.t === 'hello'));
  raw.msg({ t: 'ops', ws: fromHex(ws), ops: [encodeSignedOp(genesis)] });
  raw.msg({ t: 'ops', ws: new Uint8Array(32).fill(1), ops: [encodeSignedOp(genesis)] });
  await waitFor(() => raw.errors().length === 2, 2000, 'bad_message errors');
  assert.deepEqual(raw.errors(), ['bad_message', 'bad_message']);
  raw.received.length = 0;
  // Make the raw peer a reader: the node then opens a sync session with it.
  await node.call('set_role', { ws, peer: toHex(raw.id.peerId), role: 'reader' });
  await waitFor(() => raw.received.some((m) => m.t === 'sync'), 2000, 'sync from node');
  const size0 = node.replicaOf(ws)!.size;
  events.length = 0;
  // A valid op for our workspace authored by the raw peer (not a member → Unauthorized).
  const ops = JSON.parse(readFileSync(join(VECTORS, 'ops.json'), 'utf8'));
  const invalid = (ops.invalid as Any[]).map((c) => fromHex(c.signed_op));
  // Forge: flip a byte inside the signature of the genesis op.
  const forged = encodeSignedOp(genesis);
  forged[forged.length - 1]! ^= 1;
  raw.msg({ t: 'ops', ws: fromHex(ws), ops: [forged, ...invalid] });
  await waitFor(() => raw.errors().length === invalid.length + 1, 2000, 'invalid_op errors');
  assert.ok(raw.errors().every((c) => c === 'invalid_op'));
  assert.equal(events.filter((e) => e.type === 'rejected').length, invalid.length + 1);
  assert.equal(node.replicaOf(ws)!.size, size0);
  // Replay: the genuine genesis op again (several times) changes nothing.
  const genuine = encodeSignedOp(genesis);
  raw.msg({ t: 'ops', ws: fromHex(ws), ops: [genuine, genuine, genuine] });
  raw.msg({ t: 'ping', n: 5 });
  await waitFor(() => raw.received.some((m) => m.t === 'pong'));
  assert.equal(node.replicaOf(ws)!.size, size0);
  assert.equal(raw.errors().length, invalid.length + 1, 'duplicates are not errors');
  assert.equal(events.filter((e) => e.type === 'op').length, 0);
  node.close();
});

test('non-member cannot sync or fetch blobs', async () => {
  const { node, raw, ws } = await setupRaw();
  const blob = await node.blobPut(ws, new Uint8Array([1, 2, 3]));
  raw.msg({ t: 'hello', versions: [1], agent: 'raw' });
  raw.msg({ t: 'sync', ws: fromHex(ws), vv: [] });
  raw.msg({ t: 'blob.get', ws: fromHex(ws), hash: fromHex(blob.hash) });
  await waitFor(() => raw.errors().length === 2);
  assert.deepEqual(raw.errors(), ['not_member', 'not_member']);
  assert.ok(!raw.received.some((m) => m.t === 'ops' || m.t === 'blob.data' || m.t === 'synced'));
  node.close();
});

test('signed-op strictness: unknown keys, sizes, non-canonical encodings', () => {
  const ops = JSON.parse(readFileSync(join(VECTORS, 'ops.json'), 'utf8'));
  const valid = decodeSignedOp(fromHex(ops.valid[0].signed_op));
  // Unknown key in the signed_op wrapper.
  const wrapped = encode(new Map<string, Any>([['op', valid.opBytes], ['sig', valid.sig], ['x', 1]]));
  assert.throws(() => decodeSignedOp(wrapped), (e: Any) => e instanceof ProtoError && e.kind === 'UnknownKey');
  // Oversize signed op.
  assert.throws(() => decodeSignedOp(new Uint8Array(262_145)), (e: Any) => e instanceof ProtoError && e.kind === 'TooLarge');
  // Trailing bytes after a valid op.
  assert.throws(() => decodeSignedOp(concat(encodeSignedOp(valid), Uint8Array.of(0))));
  // Small-order public key and S >= L are rejected by strict verification.
  const id = new Identity(new Uint8Array(32).fill(1));
  const sig = id.sign('d', Uint8Array.of(1));
  assert.ok(verify(id.peerId, 'd', Uint8Array.of(1), sig));
  const smallOrder = new Uint8Array(32);
  smallOrder[0] = 1;
  assert.ok(!verify(smallOrder, 'd', Uint8Array.of(1), sig));
  const highS = sig.slice();
  // Add L to S (little-endian) → non-canonical S.
  const L = fromHex('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010');
  let carry = 0;
  for (let i = 0; i < 32; i++) {
    const v = highS[32 + i]! + L[i]! + carry;
    highS[32 + i] = v & 0xff;
    carry = v >> 8;
  }
  assert.ok(!verify(id.peerId, 'd', Uint8Array.of(1), highS));
});

test('CBOR decoder fuzz: random and mutated inputs fail cleanly', () => {
  const rnd = prng(42);
  const seeds = [
    encode(new Map<string, Any>([['a', [1, 2, { b: 1 } as Any].slice(0, 2)], ['bb', fromHex('00ff')], ['c', 'é']])),
    fromHex('a2626f70589da76176016274731b00066bc8cac800006277735820'),
  ];
  for (let i = 0; i < 5000; i++) {
    let input: Uint8Array;
    if (i % 2 === 0) {
      input = new Uint8Array(Math.floor(rnd() * 40));
      for (let j = 0; j < input.length; j++) input[j] = Math.floor(rnd() * 256);
    } else {
      input = seeds[i % seeds.length]!.slice();
      const k = Math.floor(rnd() * input.length);
      input[k] = Math.floor(rnd() * 256);
    }
    try {
      const v = decode(input);
      // Anything accepted must re-encode to exactly the same bytes (canonical).
      assert.equal(toHex(encode(v)), toHex(input));
    } catch (e) {
      assert.ok(e instanceof CborError, `unexpected error type ${String(e)}`);
    }
  }
  // Huge claimed counts never pre-allocate.
  assert.throws(() => decode(fromHex('991001')), (e: Any) => e.reason === 'too many entries');
  assert.throws(() => decode(fromHex('990fff')), (e: Any) => e.reason === 'length');
  assert.throws(() => decode(fromHex('bb0020000000000000')), CborError);
});

test('strict verify is cofactorless: mixed-order keys do not verify (ed25519-dalek verify_strict parity)', async () => {
  const { ed25519 } = await import('@noble/curves/ed25519.js');
  const { sha512 } = await import('@noble/hashes/sha2.js');
  const { bytesToNumberLE, numberToBytesLE } = await import('@noble/curves/utils.js');
  const P = ed25519.Point;
  const L = P.Fn.ORDER;
  const T = P.fromBytes(fromHex('26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05'));
  assert.ok(T.isSmallOrder() && !T.multiplyUnsafe(4n).is0(), 'T has order 8');
  const a = 123456789n;
  const A = P.BASE.multiply(a).add(T); // mixed-order public key
  const Ab = A.toBytes();
  let rejectedOnly = 0;
  for (let i = 0; i < 16; i++) {
    const msg = Uint8Array.of(i);
    const dm = concat(new TextEncoder().encode('d'), msg);
    const r = 1000n + BigInt(i);
    const R = P.BASE.multiply(r).toBytes();
    const k = P.Fn.create(bytesToNumberLE(sha512(concat(R, Ab, dm))));
    const S = (r + k * a) % L;
    const sig = concat(R, numberToBytesLE(S, 32));
    const cofactored = ed25519.verify(sig, dm, Ab, { zip215: false });
    assert.ok(cofactored, 'cofactored verification accepts');
    const ours = verify(Ab, 'd', msg, sig);
    assert.equal(ours, k % 8n === 0n, `cofactorless verdict for k mod 8 = ${k % 8n}`);
    if (!ours) rejectedOnly++;
  }
  assert.ok(rejectedOnly > 0);
});
