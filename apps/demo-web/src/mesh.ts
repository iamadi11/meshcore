/**
 * The only module (besides UI components calling node methods) that touches the SDK.
 * Imports exclusively the public entry point `@meshcore/sdk` (aliased to
 * sdks/typescript/src/index.ts by the build and tsconfig).
 */
import { encodeTicket, fromHex, IndexedDBStore, MeshError, MeshNode, type MeshEvent } from '@meshcore/sdk';
import type { JsonLike, Role } from './model.ts';
import { parseRole } from './model.ts';
import type { TextOp } from './textdiff.ts';

export type { MeshEvent };
export { MeshNode };

export const DB_DEFAULT = 'meshcore-demo';

/** `?db=name` lets one browser profile hold several identities (one per tab). */
export function dbName(): string {
  const p = new URLSearchParams(location.search).get('db');
  return p !== null && /^[A-Za-z0-9_-]{1,40}$/.test(p) ? `meshcore-demo-${p}` : DB_DEFAULT;
}

/**
 * One node per identity: two tabs on the same IndexedDB would sign ops with the same key and
 * the same sequence numbers (equivocation). A Web Lock guards the database.
 */
export async function acquireTabLock(name: string): Promise<boolean> {
  const locks = (navigator as { locks?: LockManager }).locks;
  if (!locks) return true; // very old browsers: best effort
  return new Promise<boolean>((resolve) => {
    void locks.request(`lock:${name}`, { ifAvailable: true }, (lock) => {
      if (lock === null) {
        resolve(false);
        return undefined;
      }
      resolve(true);
      return new Promise<void>(() => {}); // hold for the page lifetime
    });
  });
}

export async function openNode(name: string): Promise<MeshNode> {
  const store = await IndexedDBStore.open(name);
  // Reconnect quickly to relays after they come back (default max backoff is 60 s).
  return MeshNode.create({ store, reconnectInitialMs: 500, reconnectMaxMs: 3000 });
}

export function asJson(v: unknown): JsonLike {
  return v as JsonLike;
}

export function roleOf(node: MeshNode, ws: string): Role {
  const w = node.workspaces().find((x) => (x as { ws?: unknown }).ws === ws) as { role?: unknown } | undefined;
  return parseRole(w?.role);
}

export function isSynced(node: MeshNode, ws: string): boolean {
  const w = node.workspaces().find((x) => (x as { ws?: unknown }).ws === ws) as { owner?: unknown } | undefined;
  return typeof w?.owner === 'string';
}

export function applyTextOp(node: MeshNode, ws: string, coll: string, id: string, field: string, op: TextOp): Promise<unknown> {
  return op.type === 'insert' ? node.textInsert(ws, coll, id, field, op.pos, op.text) : node.textDelete(ws, coll, id, field, op.pos, op.len);
}

export function readText(node: MeshNode, ws: string, coll: string, id: string, field: string): string {
  try {
    return node.text(ws, coll, id, field).text ?? '';
  } catch {
    return '';
  }
}

export interface Connection {
  peer: string | null;
  addr: string;
  dir: string;
  state: string;
  error?: string;
}

export function connections(node: MeshNode): Connection[] {
  const s = node.status() as { connections?: unknown };
  return Array.isArray(s.connections) ? (s.connections as Connection[]) : [];
}

/**
 * Ticket that points the joiner at a relay instead of at this browser.
 *
 * `invite()` on a browser node names the browser as the ticket's peer with no address
 * (browsers cannot listen), and a joiner only starts syncing a workspace it does not hold
 * yet with the ticket's peer. When the relay is a member of the workspace, a ticket naming
 * the relay (and its address) lets the joiner sync through it. Built with the SDK's public
 * `encodeTicket`; the role itself is granted by `invite()` / `setRole()` beforehand.
 */
export function relayTicket(ws: string, relayPeer: string, relayAddr: string): string {
  return encodeTicket({ ws: fromHex(ws), peer: fromHex(relayPeer), addrs: [relayAddr] });
}

export function errorCode(e: unknown): string | null {
  if (e instanceof MeshError) return e.code;
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : null;
}

/** User-facing message for an SDK error; the code is always shown verbatim. */
export function describeError(e: unknown, action: string, role: Role | null): string {
  const code = errorCode(e);
  const msg = e instanceof Error ? e.message : String(e);
  switch (code) {
    case 'not_authorized':
      return `${action} refused (not_authorized): your role in this workspace is “${role ?? 'unknown'}”, which does not allow this. MeshCore enforces permissions on every peer.`;
    case 'unknown_workspace':
      return `${action} failed (unknown_workspace): ${msg}. If you just joined, wait until the workspace has synced from a peer.`;
    case 'network':
      return `${action} failed (network): ${msg}`;
    case 'not_found':
      return `${action} failed (not_found): ${msg}`;
    case null:
      return `${action} failed: ${msg}`;
    default:
      return `${action} failed (${code}): ${msg}`;
  }
}
