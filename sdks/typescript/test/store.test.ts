import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { MeshNode } from '../src/node.ts';
import { IndexedDBStore, MemoryStore, type Store } from '../src/store.ts';

async function exercise(store: Store): Promise<void> {
  assert.deepEqual(await store.listWorkspaces(), []);
  await store.addWorkspace('w1');
  await store.appendOps('w2', [Uint8Array.of(1), Uint8Array.of(2)]);
  await store.appendOps('w1', [Uint8Array.of(9)]);
  await store.appendOps('w2', [Uint8Array.of(3)]);
  await store.addWorkspace('w1');
  assert.deepEqual(await store.listWorkspaces(), ['w1', 'w2']);
  assert.deepEqual(await store.loadOps('w2'), [Uint8Array.of(1), Uint8Array.of(2), Uint8Array.of(3)]);
  assert.deepEqual(await store.loadOps('w1'), [Uint8Array.of(9)]);
  assert.deepEqual(await store.loadOps('nope'), []);
  await store.putBlob('w1', 'h', Uint8Array.of(5, 6));
  assert.deepEqual(await store.getBlob('w1', 'h'), Uint8Array.of(5, 6));
  assert.equal(await store.getBlob('w2', 'h'), null, 'blobs are scoped per workspace');
  assert.equal(await store.getKv('k'), null);
  await store.setKv('k', Uint8Array.of(7));
  assert.deepEqual(await store.getKv('k'), Uint8Array.of(7));
  await store.deleteKv('k');
  assert.equal(await store.getKv('k'), null);
}

test('MemoryStore contract', async () => {
  await exercise(new MemoryStore());
});

test('IndexedDBStore contract (fake-indexeddb)', async () => {
  const store = await IndexedDBStore.open('t1', new IDBFactory());
  await exercise(store);
  await store.close();
});

test('MeshNode persists identity, ops and tickets in IndexedDB', async () => {
  const factory = new IDBFactory();
  const n1 = await MeshNode.create({ store: await IndexedDBStore.open('node', factory) });
  const { ws } = await n1.createWorkspace('idb');
  await n1.put(ws, 'c', 'r', { v: 1 });
  await n1.textInsert(ws, 'c', 'r', 'body', 0, 'héllo');
  const before = JSON.stringify(n1.canonicalState(ws));
  n1.close();
  await n1.store.close();
  const n2 = await MeshNode.create({ store: await IndexedDBStore.open('node', factory), autoConnect: false });
  assert.equal(n2.peerIdHex, n1.peerIdHex);
  assert.equal(JSON.stringify(n2.canonicalState(ws)), before);
  assert.equal(n2.text(ws, 'c', 'r', 'body').text, 'héllo');
  n2.close();
});
