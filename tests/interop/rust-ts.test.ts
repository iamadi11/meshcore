/**
 * Cross-implementation interoperability: the Rust native node (`meshcore run`, a separate
 * process) and the independent TypeScript SDK talk over WebSocket + Noise XX and must converge
 * to byte-identical canonical state. Run via `make test-interop` (scripts/interop.sh).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { MeshNode, MeshError } from '../../sdks/typescript/src/index.ts';

const BIN = process.env.MESHCORE_BIN ?? 'target/debug/meshcore';
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

class RustPeer {
  #proc: ChildProcessWithoutNullStreams;
  #next = 1;
  #pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  events: Json[] = [];
  ready: Promise<Json>;

  constructor(args: string[]) {
    this.#proc = spawn(BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.#proc.stderr.on('data', (d) => process.stderr.write(`[rust] ${d}`));
    let onReady: (v: Json) => void = () => {};
    this.ready = new Promise((r) => (onReady = r));
    createInterface({ input: this.#proc.stdout }).on('line', (line) => {
      const m = JSON.parse(line);
      if (m.ready) onReady(m.ready);
      else if (m.event) this.events.push(m.event);
      else if (m.id !== undefined && this.#pending.has(m.id)) {
        const p = this.#pending.get(m.id)!;
        this.#pending.delete(m.id);
        if (m.error) p.reject(Object.assign(new Error(m.error.message), { code: m.error.code }));
        else p.resolve(m.result);
      }
    });
  }

  call(method: string, args: Json = {}): Promise<Json> {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#proc.stdin.write(JSON.stringify({ id, method, args }) + '\n');
    });
  }

  stop(): Promise<void> {
    return new Promise((r) => {
      this.#proc.on('exit', () => r());
      this.#proc.stdin.end('quit\n');
      setTimeout(() => this.#proc.kill('SIGKILL'), 3000).unref();
    });
  }
}

/** Key-sorted JSON so the two implementations' canonical states compare exactly. */
function canon(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

async function until(what: string, f: () => Promise<boolean> | boolean, ms = 20000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out: ${what}`);
}

test('Rust and TypeScript peers interoperate over WebSocket + Noise', { timeout: 120000 }, async () => {
  const rust = new RustPeer(['--ws-listen', '127.0.0.1:0', 'run']);
  const ts = await MeshNode.create();
  try {
    const ready = await rust.ready;
    const wsAddr: string = ready.listen.find((a: string) => a.startsWith('ws://'));
    assert.ok(wsAddr, `rust peer has a ws listener: ${JSON.stringify(ready.listen)}`);
    const tsPeer = ((await ts.call('peer_id')) as Json).peer_id as string;

    // 1. Rust owns a workspace with records, text and a blob; invites the TS peer.
    const { ws } = await rust.call('create_workspace', { name: 'interop' });
    for (let i = 0; i < 300; i++) {
      await rust.call('put', { ws, coll: 'tasks', id: `t${i % 50}`, fields: { n: i, title: `task ${i}`, raw: { $hex: '00ff' } } });
    }
    await rust.call('text_insert', { ws, coll: 'docs', id: 'd1', field: 'body', pos: 0, text: 'héllo wörld 🌍' });
    const blobData = Buffer.from('blob from rust '.repeat(1000));
    const { hash: rustBlob } = await rust.call('blob_put', { ws, data_b64: blobData.toString('base64') });
    const { ticket } = await rust.call('invite', { ws, peer: tsPeer, role: 'writer' });
    assert.ok(String(ticket).startsWith('mc1:'));

    // 2. TS joins with the ticket (dials the ws:// address in it) and converges.
    await ts.call('join', { ticket });
    await until('TS converges to Rust state', async () => {
      try {
        return canon(ts.canonicalState(ws)) === canon(await rust.call('state', { ws }));
      } catch {
        return false;
      }
    });
    assert.equal(((await ts.call('text', { ws, coll: 'docs', id: 'd1', field: 'body' })) as Json).text, 'héllo wörld 🌍');

    // 3. Blob transfer Rust → TS, hash-verified by the receiver.
    await ts.call('blob_fetch', { ws, hash: rustBlob });
    const got = (await ts.call('blob_get', { ws, hash: rustBlob })) as Json;
    assert.equal(Buffer.from(got.data_b64, 'base64').toString(), blobData.toString());

    // 4. Concurrent edits on both sides, including concurrent text inserts at the same position.
    await Promise.all([
      (async () => {
        for (let i = 0; i < 100; i++) await rust.call('put', { ws, coll: 'tasks', id: `t${i % 10}`, fields: { by: 'rust', i } });
        for (let i = 0; i < 20; i++) await rust.call('text_insert', { ws, coll: 'docs', id: 'd1', field: 'body', pos: 0, text: 'R' });
      })(),
      (async () => {
        for (let i = 0; i < 100; i++) await ts.call('put', { ws, coll: 'tasks', id: `t${i % 10}`, fields: { by: 'ts', i } });
        for (let i = 0; i < 20; i++) await ts.call('text_insert', { ws, coll: 'docs', id: 'd1', field: 'body', pos: 0, text: 'T' });
        await ts.call('delete', { ws, coll: 'tasks', id: 't49' });
      })(),
    ]);
    const tsBlob = ((await ts.call('blob_put', { ws, data_b64: Buffer.from('blob from ts').toString('base64') })) as Json).hash;
    try {
      await until('both converge after concurrent edits', async () => {
        const [a, b] = [canon(ts.canonicalState(ws)), canon(await rust.call('state', { ws }))];
        // TS's delete of t49 and its 20 text inserts must have reached Rust.
        const rt = ((await rust.call('text', { ws, coll: 'docs', id: 'd1', field: 'body' })) as Json).text as string;
        const ts20 = [...rt].filter((c) => c === 'T').length === 20;
        return a === b && ts20 && !(await rust.call('get', { ws, coll: 'tasks', id: 't49' }));
      });
    } catch (e) {
      const a = canon(ts.canonicalState(ws));
      const b = canon(await rust.call('state', { ws }));
      let i = 0;
      while (i < a.length && a[i] === b[i]) i++;
      console.error(`first difference at ${i}:\n TS:   ${a.slice(Math.max(0, i - 200), i + 300)}\n Rust: ${b.slice(Math.max(0, i - 200), i + 300)}`);
      console.error('rust events (last 10):', JSON.stringify(rust.events.slice(-10)));
      throw e;
    }
    const text = ((await rust.call('text', { ws, coll: 'docs', id: 'd1', field: 'body' })) as Json).text as string;
    assert.equal([...text].filter((c) => c === 'R').length, 20);
    assert.equal([...text].filter((c) => c === 'T').length, 20);

    // 5. Blob transfer TS → Rust over the same session.
    await rust.call('blob_fetch', { ws, hash: tsBlob });
    const rb = await rust.call('blob_get', { ws, hash: tsBlob });
    assert.equal(Buffer.from(rb.data_b64, 'base64').toString(), 'blob from ts');

    // 6. A TS-owned workspace replicates to Rust over the existing connection
    //    (Rust joins with a ticket that has no addresses: TS browsers cannot listen).
    const rustPeer = ready.peer_id as string;
    const { ws: ws2 } = (await ts.call('create_workspace', { name: 'from ts' })) as Json;
    await ts.call('put', { ws: ws2, coll: 'notes', id: 'n1', fields: { body: 'made in TS' } });
    const { ticket: t2 } = (await ts.call('invite', { ws: ws2, peer: rustPeer, role: 'reader' })) as Json;
    await rust.call('join', { ticket: t2 });
    await until('Rust receives TS-owned workspace', async () => {
      try {
        return canon(ts.canonicalState(ws2)) === canon(await rust.call('state', { ws: ws2 }));
      } catch {
        return false;
      }
    });
    // Rust is only a reader there: its local write must be refused.
    await assert.rejects(rust.call('put', { ws: ws2, coll: 'notes', id: 'n2', fields: { body: 'x' } }), (e: Json) => e.code === 'not_authorized');

    // 7. Revocation: Rust downgrades TS to reader; TS learns it and refuses local writes.
    await rust.call('set_role', { ws, peer: tsPeer, role: 'reader' });
    await until('TS learns its downgrade', async () => ((await ts.call('members', { ws })) as Json)[tsPeer] === 'reader');
    await assert.rejects(ts.call('put', { ws, coll: 'tasks', id: 'x', fields: { a: 1 } }), (e: unknown) => e instanceof MeshError && e.code === 'not_authorized');
    await until('final convergence', async () => canon(ts.canonicalState(ws)) === canon(await rust.call('state', { ws })));
  } finally {
    ts.close();
    await rust.stop();
  }
});
