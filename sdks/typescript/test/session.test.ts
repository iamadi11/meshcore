import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base64Encode, toHex } from '../src/bytes.ts';
import { blobHash } from '../src/crypto.ts';
import { MeshError, type MeshEvent } from '../src/node.ts';
import { decodeTicket } from '../src/proto.ts';
import { link, newNode, waitFor } from './helpers.ts';

test('owner invites B; concurrent offline edits converge after reconnect', async () => {
  const a = await newNode(1, { advertiseAddrs: ['ws://127.0.0.1:7401'] });
  const b = await newNode(2);
  const { ws } = await a.createWorkspace('team');
  await a.put(ws, 'tasks', 't1', { title: 'first', n: 1 });
  await a.textInsert(ws, 'pages', 'home', 'body', 0, 'hello');
  const { ticket } = await a.invite(ws, b.peerIdHex, 'writer');
  const t = decodeTicket(ticket);
  assert.equal(toHex(t.peer), a.peerIdHex);
  assert.deepEqual(t.addrs, ['ws://127.0.0.1:7401']);

  const events: MeshEvent[] = [];
  b.on((e) => events.push(e));
  assert.deepEqual(await b.join(ticket), { ws });
  const [ca] = await link(b, a);
  await waitFor(() => b.text(ws, 'pages', 'home', 'body').text === 'hello', 5000, 'initial sync');
  assert.deepEqual(b.get(ws, 'tasks', 't1'), { fields: { n: 1, title: 'first' } });
  assert.equal(b.members(ws)[b.peerIdHex], 'writer');
  await waitFor(() => events.some((e) => e.type === 'synced' && e.ws === ws && e.peer === a.peerIdHex));
  assert.ok(events.some((e) => e.type === 'peer' && e.state === 'connected'));

  // Live forwarding while connected.
  await b.put(ws, 'tasks', 't2', { title: 'from b' });
  await waitFor(() => a.get(ws, 'tasks', 't2') !== null, 5000, 'live op b→a');

  // Disconnect, edit concurrently offline, reconnect.
  ca.session.close('test disconnect');
  await waitFor(() => a.connectedPeers().length === 0 && b.connectedPeers().length === 0);
  await a.put(ws, 'tasks', 't1', { title: 'A edit' });
  await b.put(ws, 'tasks', 't1', { title: 'B edit', extra: true });
  await a.textInsert(ws, 'pages', 'home', 'body', 5, ' world');
  await b.textInsert(ws, 'pages', 'home', 'body', 0, '¡');
  await b.textDelete(ws, 'pages', 'home', 'body', 1, 1);
  await link(a, b);
  await waitFor(
    () => JSON.stringify(a.canonicalState(ws)) === JSON.stringify(b.canonicalState(ws)),
    5000,
    'convergence',
  );
  assert.equal(a.text(ws, 'pages', 'home', 'body').text, '¡ello world');
  assert.equal(a.history(ws).length, b.history(ws).length);
  a.close();
  b.close();
});

test('non-member gets not_member and receives nothing', async () => {
  const a = await newNode(3);
  const c = await newNode(4);
  const { ws } = await a.createWorkspace('private');
  await a.put(ws, 'x', 'y', { secret: 'v' });
  const { ticket } = await a.invite(ws, toHex(new Uint8Array(32).fill(9)), 'reader'); // ticket for someone else
  await c.join(ticket); // c tries anyway
  const [cc] = await link(c, a);
  const errors: string[] = [];
  // Observe raw messages through the host error hook.
  const orig = c.onRemoteError.bind(c);
  c.onRemoteError = (...args: Parameters<typeof orig>) => {
    errors.push(args[1]);
    orig(...args);
  };
  cc.sendSync(ws); // explicit retry after hook installed
  await waitFor(() => errors.includes('not_member'), 5000, 'not_member error');
  assert.equal(c.replicaOf(ws)!.size, 0);
  assert.deepEqual(c.workspaces(), [{ ws, name: null, owner: null, role: 'none', ops: 0 }]);
  a.close();
  c.close();
});

test('revoked peer stops receiving live ops', async () => {
  const a = await newNode(5);
  const b = await newNode(6);
  const { ws } = await a.createWorkspace('w');
  const { ticket } = await a.invite(ws, b.peerIdHex, 'reader');
  await b.join(ticket);
  await link(b, a);
  await waitFor(() => b.replicaOf(ws)!.size === 2);
  await a.setRole(ws, b.peerIdHex, 'none');
  await waitFor(() => b.replicaOf(ws)!.size === 3, 5000, 'revocation delivered');
  await a.put(ws, 'c', 'r', { v: 1 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(b.get(ws, 'c', 'r'), null);
  a.close();
  b.close();
});

test('blob transfer with hash verification', async () => {
  const a = await newNode(7);
  const b = await newNode(8);
  const { ws } = await a.createWorkspace('blobs');
  const big = new Uint8Array(600_000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
  const r = (await a.call('blob_put', { ws, data_b64: base64Encode(big) })) as { hash: string; size: number };
  assert.equal(r.size, big.length);
  assert.equal(r.hash, toHex(blobHash(big)));
  const empty = await a.blobPut(ws, new Uint8Array(0));
  const { ticket } = await a.invite(ws, b.peerIdHex, 'reader');
  await b.join(ticket);
  await link(b, a);
  await waitFor(() => b.replicaOf(ws)!.owner !== null);
  assert.equal(await b.blobGet(ws, r.hash), null);
  assert.deepEqual(await b.call('blob_fetch', { ws, hash: r.hash }), { hash: r.hash, size: big.length });
  assert.deepEqual(await b.blobGet(ws, r.hash), big);
  assert.deepEqual(await b.blobFetch(ws, empty.hash), { hash: empty.hash, size: 0 });
  // Missing blob → not_found.
  await assert.rejects(b.blobFetch(ws, '00'.repeat(32)), (e: unknown) => e instanceof MeshError && e.code === 'not_found');
  a.close();
  b.close();
});

test('call() JSON API surface and errors', async () => {
  const a = await newNode(10);
  assert.deepEqual(await a.call('peer_id'), { peer_id: a.peerIdHex });
  const { ws } = (await a.call('create_workspace', { name: 'api' })) as { ws: string };
  await a.call('put', { ws, coll: 'c', id: 'r1', fields: { b: { $hex: '00ff' }, n: null, l: [1, 'x'] } });
  assert.deepEqual(await a.call('get', { ws, coll: 'c', id: 'r1' }), { fields: { b: { $hex: '00ff' }, l: [1, 'x'], n: null } });
  assert.deepEqual(await a.call('list', { ws, coll: 'c' }), [{ id: 'r1', fields: { b: { $hex: '00ff' }, l: [1, 'x'], n: null } }]);
  await a.call('text_insert', { ws, coll: 'c', id: 'r1', field: 'body', pos: 0, text: 'héllo 😀!' });
  await a.call('text_delete', { ws, coll: 'c', id: 'r1', field: 'body', pos: 6, len: 1 });
  assert.deepEqual(await a.call('text', { ws, coll: 'c', id: 'r1', field: 'body' }), { text: 'héllo !' });
  assert.deepEqual(await a.call('text_delete', { ws, coll: 'c', id: 'r1', field: 'body', pos: 100, len: 1 }), { op: null });
  const h = (await a.call('history', { ws, limit: 2 })) as { kind: string }[];
  assert.deepEqual(h.map((x) => x.kind), ['text.del', 'text.ins']);
  assert.equal(((await a.call('workspaces')) as { role: string }[])[0]!.role, 'owner');
  assert.deepEqual(await a.call('members', { ws }), { [a.peerIdHex]: 'owner' });
  await a.call('delete', { ws, coll: 'c', id: 'r1' });
  assert.equal(await a.call('get', { ws, coll: 'c', id: 'r1' }), null);
  const st = (await a.call('status')) as { peer_id: string; workspaces: string[] };
  assert.equal(st.peer_id, a.peerIdHex);
  assert.deepEqual(st.workspaces, [ws]);
  const codes = async (m: string, args: unknown): Promise<string> => {
    const r = (await a.callJson(m, args)) as { error?: { code: string } };
    return r.error?.code ?? 'ok';
  };
  assert.equal(await codes('nope', {}), 'unknown_method');
  assert.equal(await codes('put', { ws, coll: 'c', id: 'r', fields: { f: 1.5 } }), 'bad_args');
  assert.equal(await codes('put', { ws, coll: 'c', id: 'r', fields: { _x: 1 } }), 'bad_args');
  assert.equal(await codes('get', { ws: '11'.repeat(32), coll: 'c', id: 'r' }), 'unknown_workspace');
  assert.equal(await codes('set_role', { ws, peer: a.peerIdHex, role: 'writer' }), 'not_authorized');
  assert.equal(await codes('set_role', { ws, peer: a.peerIdHex, role: 'owner' }), 'bad_args');
  assert.equal(await codes('connect', { addr: 'tcp://127.0.0.1:1' }), 'network');
  a.close();
});

test('identity and ops persist through the store', async () => {
  const { MemoryStore } = await import('../src/store.ts');
  const { MeshNode } = await import('../src/node.ts');
  const store = new MemoryStore();
  const a = await MeshNode.create({ store });
  const { ws } = await a.createWorkspace('persist');
  await a.put(ws, 'c', 'r', { v: 1 });
  await a.textInsert(ws, 'c', 'r', 'body', 0, 'x'.repeat(20000)); // split into 2 ops
  const state = JSON.stringify(a.canonicalState(ws));
  a.close();
  const a2 = await MeshNode.create({ store });
  assert.equal(a2.peerIdHex, a.peerIdHex);
  assert.equal(JSON.stringify(a2.canonicalState(ws)), state);
  assert.equal(a2.text(ws, 'c', 'r', 'body').text!.length, 20000);
  assert.equal(a2.history(ws).length, 4);
  a2.close();
});
