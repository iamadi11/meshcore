/**
 * Persistence interface and two implementations: `MemoryStore` (tests, ephemeral nodes)
 * and `IndexedDBStore` (browsers; uses only the IndexedDB API).
 *
 * Ops are stored per workspace as encoded `signed_op` bytes in apply (topological) order;
 * blobs are scoped per workspace; `kv` holds small node-level values (identity seed, tickets).
 */

export interface Store {
  /** Workspace ids (lowercase hex) known to this store, in insertion order. */
  listWorkspaces(): Promise<string[]>;
  addWorkspace(ws: string): Promise<void>;
  /** Append encoded signed ops, preserving the given order. */
  appendOps(ws: string, ops: Uint8Array[]): Promise<void>;
  /** All ops of a workspace in append order. */
  loadOps(ws: string): Promise<Uint8Array[]>;
  putBlob(ws: string, hash: string, data: Uint8Array): Promise<void>;
  getBlob(ws: string, hash: string): Promise<Uint8Array | null>;
  getKv(key: string): Promise<Uint8Array | null>;
  setKv(key: string, value: Uint8Array): Promise<void>;
  deleteKv(key: string): Promise<void>;
  close(): Promise<void>;
}

export class MemoryStore implements Store {
  readonly #workspaces: string[] = [];
  readonly #ops = new Map<string, Uint8Array[]>();
  readonly #blobs = new Map<string, Uint8Array>();
  readonly #kv = new Map<string, Uint8Array>();

  async listWorkspaces(): Promise<string[]> {
    return [...this.#workspaces];
  }
  async addWorkspace(ws: string): Promise<void> {
    if (!this.#workspaces.includes(ws)) this.#workspaces.push(ws);
  }
  async appendOps(ws: string, ops: Uint8Array[]): Promise<void> {
    await this.addWorkspace(ws);
    const l = this.#ops.get(ws) ?? [];
    for (const o of ops) l.push(o.slice());
    this.#ops.set(ws, l);
  }
  async loadOps(ws: string): Promise<Uint8Array[]> {
    return (this.#ops.get(ws) ?? []).map((o) => o.slice());
  }
  async putBlob(ws: string, hash: string, data: Uint8Array): Promise<void> {
    this.#blobs.set(`${ws}:${hash}`, data.slice());
  }
  async getBlob(ws: string, hash: string): Promise<Uint8Array | null> {
    return this.#blobs.get(`${ws}:${hash}`)?.slice() ?? null;
  }
  async getKv(key: string): Promise<Uint8Array | null> {
    return this.#kv.get(key)?.slice() ?? null;
  }
  async setKv(key: string, value: Uint8Array): Promise<void> {
    this.#kv.set(key, value.slice());
  }
  async deleteKv(key: string): Promise<void> {
    this.#kv.delete(key);
  }
  async close(): Promise<void> {}
}

// ---------------------------------------------------------------- IndexedDB

/* Minimal structural typings so this module type-checks without relying on DOM IDB types. */
interface IdbRequest<T = unknown> {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}
interface IdbOpenRequest extends IdbRequest<IdbDatabase> {
  onupgradeneeded: (() => void) | null;
}
interface IdbIndex {
  getAll(query?: unknown): IdbRequest<unknown[]>;
}
interface IdbObjectStore {
  put(value: unknown, key?: unknown): IdbRequest;
  add(value: unknown, key?: unknown): IdbRequest;
  get(key: unknown): IdbRequest<unknown>;
  delete(key: unknown): IdbRequest;
  getAllKeys(): IdbRequest<unknown[]>;
  getAll(): IdbRequest<unknown[]>;
  index(name: string): IdbIndex;
  createIndex(name: string, keyPath: string): unknown;
}
interface IdbTransaction {
  objectStore(name: string): IdbObjectStore;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  error: unknown;
}
interface IdbDatabase {
  createObjectStore(name: string, opts?: { keyPath?: string; autoIncrement?: boolean }): IdbObjectStore;
  transaction(stores: string[], mode: 'readonly' | 'readwrite'): IdbTransaction;
  close(): void;
}
interface IdbFactory {
  open(name: string, version: number): IdbOpenRequest;
}

function req<T>(r: IdbRequest<T>): Promise<T> {
  return new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error instanceof Error ? r.error : new Error('IndexedDB request failed'));
  });
}

function done(tx: IdbTransaction): Promise<void> {
  return new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error instanceof Error ? tx.error : new Error('IndexedDB transaction failed'));
    tx.onabort = () => rej(tx.error instanceof Error ? tx.error : new Error('IndexedDB transaction aborted'));
  });
}

function toU8(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v.slice();
  if (v instanceof ArrayBuffer) return new Uint8Array(v.slice(0));
  throw new Error('IndexedDB: unexpected value type');
}

/**
 * IndexedDB-backed store (object stores: `workspaces`, `ops` (auto-increment, index `ws`),
 * `blobs` (key `ws:hash`), `kv`).
 */
export class IndexedDBStore implements Store {
  readonly #db: IdbDatabase;
  private constructor(db: IdbDatabase) {
    this.#db = db;
  }

  static async open(name = 'meshcore', factory?: unknown): Promise<IndexedDBStore> {
    const idb = (factory ?? (globalThis as { indexedDB?: unknown }).indexedDB) as IdbFactory | undefined;
    if (!idb) throw new Error('IndexedDB is not available');
    const r = idb.open(name, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('workspaces', { keyPath: 'ws' });
      db.createObjectStore('ops', { autoIncrement: true }).createIndex('ws', 'ws');
      db.createObjectStore('blobs');
      db.createObjectStore('kv');
    };
    return new IndexedDBStore(await req(r));
  }

  async listWorkspaces(): Promise<string[]> {
    const tx = this.#db.transaction(['workspaces'], 'readonly');
    const rows = (await req(tx.objectStore('workspaces').getAll())) as { ws: string; n: number }[];
    return rows.sort((a, b) => a.n - b.n).map((r) => r.ws);
  }
  async addWorkspace(ws: string): Promise<void> {
    const tx = this.#db.transaction(['workspaces'], 'readwrite');
    const st = tx.objectStore('workspaces');
    const existing = await req(st.get(ws));
    if (existing === undefined) {
      const n = (await req(st.getAllKeys())).length;
      st.put({ ws, n });
    }
    await done(tx);
  }
  async appendOps(ws: string, ops: Uint8Array[]): Promise<void> {
    await this.addWorkspace(ws);
    const tx = this.#db.transaction(['ops'], 'readwrite');
    const st = tx.objectStore('ops');
    for (const o of ops) st.add({ ws, op: o.slice() });
    await done(tx);
  }
  async loadOps(ws: string): Promise<Uint8Array[]> {
    const tx = this.#db.transaction(['ops'], 'readonly');
    // Index order is (ws, primary key) → append order within a workspace.
    const rows = (await req(tx.objectStore('ops').index('ws').getAll(ws))) as { op: unknown }[];
    return rows.map((r) => toU8(r.op));
  }
  async putBlob(ws: string, hash: string, data: Uint8Array): Promise<void> {
    const tx = this.#db.transaction(['blobs'], 'readwrite');
    tx.objectStore('blobs').put(data.slice(), `${ws}:${hash}`);
    await done(tx);
  }
  async getBlob(ws: string, hash: string): Promise<Uint8Array | null> {
    const tx = this.#db.transaction(['blobs'], 'readonly');
    const v = await req(tx.objectStore('blobs').get(`${ws}:${hash}`));
    return v === undefined ? null : toU8(v);
  }
  async getKv(key: string): Promise<Uint8Array | null> {
    const tx = this.#db.transaction(['kv'], 'readonly');
    const v = await req(tx.objectStore('kv').get(key));
    return v === undefined ? null : toU8(v);
  }
  async setKv(key: string, value: Uint8Array): Promise<void> {
    const tx = this.#db.transaction(['kv'], 'readwrite');
    tx.objectStore('kv').put(value.slice(), key);
    await done(tx);
  }
  async deleteKv(key: string): Promise<void> {
    const tx = this.#db.transaction(['kv'], 'readwrite');
    tx.objectStore('kv').delete(key);
    await done(tx);
  }
  async close(): Promise<void> {
    this.#db.close();
  }
}
