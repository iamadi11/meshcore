import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromHex, toHex } from '../src/bytes.ts';
import { XXHandshake, PROTOCOL_NAME } from '../src/noise.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const here = dirname(fileURLToPath(import.meta.url));

test('Noise XX community vectors (cacophony, snow)', () => {
  const file = JSON.parse(readFileSync(join(here, 'vectors', 'noise-xx-25519-chachapoly-blake2s.json'), 'utf8'));
  let count = 0;
  for (const src of file.sources) {
    for (const v of src.vectors as Any[]) {
      assert.equal(v.protocol_name, PROTOCOL_NAME);
      const ini = new XXHandshake({
        initiator: true,
        prologue: fromHex(v.init_prologue),
        staticSecret: fromHex(v.init_static),
        ephemeralSecret: fromHex(v.init_ephemeral),
      });
      const res = new XXHandshake({
        initiator: false,
        prologue: fromHex(v.resp_prologue),
        staticSecret: fromHex(v.resp_static),
        ephemeralSecret: fromHex(v.resp_ephemeral),
      });
      const msgs = v.messages as { payload: string; ciphertext: string }[];
      for (let i = 0; i < 3; i++) {
        const [w, r] = i % 2 === 0 ? [ini, res] : [res, ini];
        const ct = w.writeMessage(fromHex(msgs[i]!.payload));
        assert.equal(toHex(ct), msgs[i]!.ciphertext, `${src.url} handshake msg ${i}`);
        assert.equal(toHex(r.readMessage(ct)), msgs[i]!.payload);
      }
      if (v.handshake_hash) assert.equal(toHex(ini.handshakeHash), v.handshake_hash);
      assert.deepEqual(ini.handshakeHash, res.handshakeHash);
      const ic = ini.split();
      const rc = res.split();
      for (let i = 3; i < msgs.length; i++) {
        // After the handshake the vectors alternate senders, continuing the handshake pattern.
        const [send, recv] = i % 2 === 0 ? [ic.send, rc.recv] : [rc.send, ic.recv];
        const ct = send.encrypt(fromHex(msgs[i]!.payload));
        assert.equal(toHex(ct), msgs[i]!.ciphertext, `${src.url} transport msg ${i}`);
        assert.equal(toHex(recv.decrypt(ct)), msgs[i]!.payload);
      }
      count++;
    }
  }
  assert.ok(count >= 2);
});

// ---------------------------------------------------------------- sessions over an in-memory pipe

import { Identity } from '../src/crypto.ts';
import { memoryPipePair, PipeBase, type MessagePipe, type PipeHandlers } from '../src/pipe.ts';
import { SecureSession } from '../src/session.ts';
import type { Message } from '../src/proto.ts';
import { waitFor } from './helpers.ts';

const idA = new Identity(new Uint8Array(32).fill(1));
const idB = new Identity(new Uint8Array(32).fill(2));

function collect(s: SecureSession): Message[] {
  const out: Message[] = [];
  s.setMessageHandler((m) => out.push(m));
  return out;
}

test('TS initiator ↔ TS responder: handshake, identity proofs, records incl. multi-chunk', async () => {
  const [pa, pb] = memoryPipePair();
  const ini = new SecureSession(pa, { initiator: true, identity: idA, expectedPeer: idB.peerId });
  const res = new SecureSession(pb, { initiator: false, identity: idB });
  assert.deepEqual(await ini.ready, idB.peerId);
  assert.deepEqual(await res.ready, idA.peerId);
  const got = collect(res);
  const back = collect(ini);
  ini.send({ t: 'hello', versions: [1], agent: 'test' });
  const big = new Uint8Array(200_000).fill(7); // > 3 Noise chunks
  ini.send({ t: 'blob.data', ws: new Uint8Array(32), hash: new Uint8Array(32), offset: 0, total: big.length, data: big });
  res.send({ t: 'synced', ws: new Uint8Array(32).fill(3) });
  await waitFor(() => got.length === 2 && back.length === 1);
  assert.equal(got[0]!.t, 'hello');
  const d = got[1]!;
  assert.ok(d.t === 'blob.data' && d.data.length === big.length && d.data.every((x) => x === 7));
  assert.equal(back[0]!.t, 'synced');
  ini.close();
  await waitFor(() => res.closed);
});

test('identity mismatch aborts the handshake', async () => {
  const [pa, pb] = memoryPipePair();
  const wrong = new Identity(new Uint8Array(32).fill(9)).peerId;
  const ini = new SecureSession(pa, { initiator: true, identity: idA, expectedPeer: wrong });
  const res = new SecureSession(pb, { initiator: false, identity: idB });
  await assert.rejects(ini.ready, /unexpected peer identity/);
  await assert.rejects(res.ready);
});

/** A pipe wrapper that lets the test mutate outgoing messages. */
class TamperPipe extends PipeBase implements MessagePipe {
  readonly inner: MessagePipe;
  mutate: (d: Uint8Array, i: number) => Uint8Array = (d) => d;
  #n = 0;
  constructor(inner: MessagePipe) {
    super();
    this.inner = inner;
    inner.setHandlers({ message: (d) => this.deliver(d), close: (r) => this.markClosed(r) } satisfies PipeHandlers);
  }
  send(d: Uint8Array): void {
    this.inner.send(this.mutate(d.slice(), this.#n++));
  }
  close(reason?: string): void {
    this.markClosed(reason);
    this.inner.close(reason);
  }
}

test('tampered transport ciphertext is rejected and closes the session', async () => {
  const [pa, pb] = memoryPipePair();
  const tp = new TamperPipe(pa);
  const ini = new SecureSession(tp, { initiator: true, identity: idA });
  const res = new SecureSession(pb, { initiator: false, identity: idB });
  await ini.ready;
  await res.ready;
  const got = collect(res);
  let reason: string | undefined;
  res.onClose = (r) => (reason = r);
  tp.mutate = (d) => {
    d[d.length - 1]! ^= 0x01;
    return d;
  };
  ini.send({ t: 'ping', n: 1 });
  await waitFor(() => res.closed);
  assert.match(reason ?? '', /decryption failed/);
  assert.equal(got.length, 0);
});

test('tampered handshake message (identity proof / static key) fails', async () => {
  for (const which of [1, 2]) {
    const [pa, pb] = memoryPipePair();
    const tp = new TamperPipe(pb);
    tp.mutate = (d, i) => {
      if (i === 0 && which === 1) d[40]! ^= 0x80; // encrypted responder static key
      if (i === 0 && which === 2) d[d.length - 20]! ^= 0x01; // encrypted proof
      return d;
    };
    const ini = new SecureSession(pa, { initiator: true, identity: idA });
    new SecureSession(tp, { initiator: false, identity: idB });
    await assert.rejects(ini.ready, /decryption failed/);
  }
});

test('handshake timeout', async () => {
  const [pa] = memoryPipePair(); // nobody answers
  const ini = new SecureSession(pa, { initiator: true, identity: idA, handshakeTimeoutMs: 50 });
  await assert.rejects(ini.ready, /handshake timeout/);
});

test('keepalive: ping on silence, idle close without records', async () => {
  const [pa, pb] = memoryPipePair();
  const ini = new SecureSession(pa, { initiator: true, identity: idA, pingIntervalMs: 20, idleTimeoutMs: 1000 });
  const res = new SecureSession(pb, { initiator: false, identity: idB, pingIntervalMs: 20, idleTimeoutMs: 1000 });
  await ini.ready;
  await res.ready;
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!ini.closed && !res.closed, 'pings keep both sides alive');
  // A silent peer (handshake done, never sends) is dropped after the idle timeout.
  const [pc, pd] = memoryPipePair();
  const quiet = new SecureSession(pc, { initiator: true, identity: idA, pingIntervalMs: 10_000, idleTimeoutMs: 60 });
  const other = new SecureSession(pd, { initiator: false, identity: idB, pingIntervalMs: 10_000, idleTimeoutMs: 10_000 });
  await quiet.ready;
  await other.ready;
  await waitFor(() => quiet.closed, 2000, 'idle close');
  ini.close();
  other.close();
});
