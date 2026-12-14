/**
 * Data model of the demo on top of MeshCore collections (see README "Data model").
 *
 * Records arrive from other peers, so every parser here is defensive: wrong types fall back
 * to defaults and strings are length-bounded. Pure module: no SDK, DOM or framework imports.
 */

export type JsonLike = null | boolean | number | string | JsonLike[] | { [k: string]: JsonLike };
export type Fields = { [k: string]: JsonLike };

export const COLL = {
  projects: 'projects',
  tasks: 'tasks',
  comments: 'comments',
  pages: 'pages',
  attachments: 'attachments',
  profiles: 'profiles',
} as const;

/** RGA text fields. */
export const TEXT = { taskDescription: 'description', pageBody: 'body' } as const;

export const STATUSES = ['todo', 'in_progress', 'review', 'done'] as const;
export type Status = (typeof STATUSES)[number];
export const STATUS_LABEL: Record<Status, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  review: 'Review',
  done: 'Done',
};

export const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

export type Role = 'none' | 'reader' | 'writer' | 'admin' | 'owner';
export const ROLE_RANK: Record<Role, number> = { none: 0, reader: 1, writer: 2, admin: 3, owner: 4 };

export interface Project {
  id: string;
  name: string;
  key: string;
  description: string;
  created_at: number;
}
export interface Task {
  id: string;
  project: string;
  title: string;
  status: Status;
  assignee: string | null;
  priority: Priority;
  order: number;
  created_at: number;
  parent: string | null;
}
export interface Comment {
  id: string;
  task: string;
  author: string;
  created_at: number;
  body: string;
}
export interface Page {
  id: string;
  title: string;
  parent: string | null;
  order: number;
  created_at: number;
}
export interface Attachment {
  id: string;
  task: string;
  hash: string;
  size: number;
  name: string;
  mime: string;
  author: string;
  created_at: number;
}

const MAX_SHORT = 200;
const MAX_LONG = 20_000;
const HEX64 = /^[0-9a-f]{64}$/;

function str(f: Fields, k: string, def = '', max = MAX_SHORT): string {
  const v = f[k];
  return typeof v === 'string' ? v.slice(0, max) : def;
}
function int(f: Fields, k: string, def = 0): number {
  const v = f[k];
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : def;
}
function optStr(f: Fields, k: string): string | null {
  const v = f[k];
  return typeof v === 'string' && v !== '' ? v.slice(0, MAX_SHORT) : null;
}
function oneOf<T extends string>(v: JsonLike | undefined, all: readonly T[], def: T): T {
  return typeof v === 'string' && (all as readonly string[]).includes(v) ? (v as T) : def;
}
function asFields(v: JsonLike | undefined): Fields {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

export function parseProject(id: string, raw: JsonLike | undefined): Project {
  const f = asFields(raw);
  return {
    id,
    name: str(f, 'name', '(untitled project)'),
    key: str(f, 'key', 'PRJ', 10),
    description: str(f, 'description', '', MAX_LONG),
    created_at: int(f, 'created_at'),
  };
}
export function parseTask(id: string, raw: JsonLike | undefined): Task {
  const f = asFields(raw);
  return {
    id,
    project: str(f, 'project'),
    title: str(f, 'title', '(untitled task)'),
    status: oneOf(f['status'], STATUSES, 'todo'),
    assignee: optStr(f, 'assignee'),
    priority: oneOf(f['priority'], PRIORITIES, 'medium'),
    order: int(f, 'order'),
    created_at: int(f, 'created_at'),
    parent: optStr(f, 'parent'),
  };
}
export function parseComment(id: string, raw: JsonLike | undefined): Comment {
  const f = asFields(raw);
  return { id, task: str(f, 'task'), author: str(f, 'author'), created_at: int(f, 'created_at'), body: str(f, 'body', '', MAX_LONG) };
}
export function parsePage(id: string, raw: JsonLike | undefined): Page {
  const f = asFields(raw);
  return { id, title: str(f, 'title', '(untitled page)'), parent: optStr(f, 'parent'), order: int(f, 'order'), created_at: int(f, 'created_at') };
}
/** Attachments with an invalid hash are dropped (null): they could never be fetched. */
export function parseAttachment(id: string, raw: JsonLike | undefined): Attachment | null {
  const f = asFields(raw);
  const hash = str(f, 'hash');
  if (!HEX64.test(hash)) return null;
  return {
    id,
    task: str(f, 'task'),
    hash,
    size: Math.max(0, int(f, 'size')),
    name: str(f, 'name', 'file') || 'file',
    mime: str(f, 'mime', 'application/octet-stream') || 'application/octet-stream',
    author: str(f, 'author'),
    created_at: int(f, 'created_at'),
  };
}

/** Random record id (16 hex chars = 64 bits; records are never resurrected after delete). */
export function newId(): string {
  const b = new Uint8Array(8);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Project key: 2–10 uppercase letters/digits starting with a letter, derived from the name if empty. */
export function normaliseProjectKey(key: string, name: string): string {
  const src = key.trim() !== '' ? key : name.split(/\s+/).map((w) => w[0] ?? '').join('');
  let k = src.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  if (!/^[A-Z]/.test(k)) k = `P${k}`.slice(0, 10);
  if (k.length < 2) k = (k + 'X').slice(0, 10);
  return k;
}

export function taskKey(project: Project | undefined, task: Task): string {
  return `${project?.key ?? '??'}-${task.id.slice(0, 4).toUpperCase()}`;
}

/** Tasks of one column, in board order (order, then created_at, then id for determinism). */
export function columnTasks(tasks: readonly Task[], status: Status): Task[] {
  return tasks.filter((t) => t.status === status).sort(compareTasks);
}
export function compareTasks(a: Task, b: Task): number {
  return a.order - b.order || a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

const ORDER_STEP = 1024;

/** Order value that appends to the end of a column. */
export function orderAtEnd(tasks: readonly Task[], status: Status): number {
  const col = columnTasks(tasks, status);
  const last = col[col.length - 1];
  return last ? last.order + ORDER_STEP : 0;
}

/** Field updates for moving `task` one column left (-1) or right (+1); null at the edge. */
export function moveSideways(tasks: readonly Task[], task: Task, dir: -1 | 1): { status: Status; order: number } | null {
  const i = STATUSES.indexOf(task.status) + dir;
  const status = STATUSES[i];
  if (status === undefined) return null;
  return { status, order: orderAtEnd(tasks, status) };
}

/**
 * Updates for moving `task` up (-1) or down (+1) inside its column: the two neighbours swap
 * order values (distinct values are forced if they were equal). Empty at the edge.
 */
export function moveWithinColumn(tasks: readonly Task[], task: Task, dir: -1 | 1): { id: string; order: number }[] {
  const col = columnTasks(tasks, task.status);
  const i = col.findIndex((t) => t.id === task.id);
  const other = col[i + dir];
  if (i < 0 || other === undefined) return [];
  let a = task.order;
  let b = other.order;
  if (a === b) {
    if (dir === -1) a = b - 1;
    else a = b + 1;
    return [{ id: task.id, order: a }];
  }
  [a, b] = [b, a];
  return [
    { id: task.id, order: a },
    { id: other.id, order: b },
  ];
}

export interface PageNode {
  page: Page;
  children: PageNode[];
}

/**
 * Nested page tree. Pages whose parent is missing (deleted, not synced) or that sit on a
 * parent cycle (impossible from this UI, but peers are untrusted) become roots.
 */
export function buildPageTree(pages: readonly Page[]): PageNode[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const nodes = new Map<string, PageNode>(pages.map((p) => [p.id, { page: p, children: [] }]));
  const roots: PageNode[] = [];
  for (const p of pages) {
    const n = nodes.get(p.id)!;
    const parent = p.parent !== null ? nodes.get(p.parent) : undefined;
    if (parent && !onCycle(p, byId)) parent.children.push(n);
    else roots.push(n);
  }
  const sort = (l: PageNode[]): void => {
    l.sort((a, b) => a.page.order - b.page.order || a.page.created_at - b.page.created_at || (a.page.id < b.page.id ? -1 : 1));
    for (const c of l) sort(c.children);
  };
  sort(roots);
  return roots;
}

function onCycle(p: Page, byId: Map<string, Page>): boolean {
  const seen = new Set<string>([p.id]);
  let cur = p.parent;
  while (cur !== null) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    cur = byId.get(cur)?.parent ?? null;
  }
  return false;
}

/** Ids of `id` and all its descendants (for cascading page deletes). */
export function descendants(tree: readonly PageNode[], id: string): string[] {
  const find = (l: readonly PageNode[]): PageNode | undefined => {
    for (const n of l) {
      if (n.page.id === id) return n;
      const f = find(n.children);
      if (f) return f;
    }
    return undefined;
  };
  const out: string[] = [];
  const walk = (n: PageNode): void => {
    out.push(n.page.id);
    n.children.forEach(walk);
  };
  const n = find(tree);
  if (n) walk(n);
  return out;
}

export interface SearchDoc {
  kind: 'task' | 'page';
  id: string;
  title: string;
  body: string;
}
export interface SearchHit {
  kind: 'task' | 'page';
  id: string;
  title: string;
  snippet: string;
  inTitle: boolean;
}

/** Case-insensitive substring search over titles and bodies; title hits rank first. */
export function search(docs: readonly SearchDoc[], query: string, limit = 50): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [];
  const hits: SearchHit[] = [];
  for (const d of docs) {
    const inTitle = d.title.toLowerCase().includes(q);
    const bi = d.body.toLowerCase().indexOf(q);
    if (!inTitle && bi < 0) continue;
    let snippet = '';
    if (bi >= 0) {
      const start = Math.max(0, bi - 30);
      const end = Math.min(d.body.length, bi + q.length + 50);
      snippet = (start > 0 ? '…' : '') + d.body.slice(start, end) + (end < d.body.length ? '…' : '');
    }
    hits.push({ kind: d.kind, id: d.id, title: d.title, snippet, inTitle });
  }
  hits.sort((a, b) => Number(b.inTitle) - Number(a.inTitle) || a.title.localeCompare(b.title));
  return hits.slice(0, limit);
}

export function parseRole(v: unknown): Role {
  return typeof v === 'string' && v in ROLE_RANK ? (v as Role) : 'none';
}
export function canWrite(role: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK.writer;
}
export function canManageMembers(role: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK.admin;
}

/**
 * Roles `me` may assign to a member currently holding `target` (mirrors the protocol's
 * authorization rule; the SDK enforces it, this only drives which options the UI offers).
 * Owner: anything for non-owners; admin: up to writer for targets that are at most writer.
 */
export function assignableRoles(me: Role, target: Role): Role[] {
  if (target === 'owner') return [];
  if (me === 'owner') return ['admin', 'writer', 'reader', 'none'];
  if (me === 'admin' && ROLE_RANK[target] <= ROLE_RANK.writer) return ['writer', 'reader', 'none'];
  return [];
}

export function shortPeer(peer: string): string {
  return peer.length > 12 ? `${peer.slice(0, 8)}…${peer.slice(-4)}` : peer;
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

/** MeshCore op timestamps are milliseconds × 1024 (hybrid logical clock). */
export function opTimeMs(ts: number): number {
  return Math.floor(ts / 1024);
}

export interface HistoryEntry {
  op: string;
  author: string;
  seq: number;
  ts: number;
  kind: string;
  coll?: string;
  id?: string;
}

export function parseHistory(raw: JsonLike): HistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: HistoryEntry[] = [];
  for (const r of raw) {
    const f = asFields(r);
    const e: HistoryEntry = { op: str(f, 'op'), author: str(f, 'author'), seq: int(f, 'seq'), ts: int(f, 'ts'), kind: str(f, 'kind') };
    const c = optStr(f, 'coll');
    const i = optStr(f, 'id');
    if (c !== null) e.coll = c;
    if (i !== null) e.id = i;
    out.push(e);
  }
  return out;
}

const COLL_NOUN: Record<string, string> = {
  projects: 'project',
  tasks: 'task',
  comments: 'comment',
  pages: 'page',
  attachments: 'attachment',
  profiles: 'profile',
};

/** Human sentence for a history entry, e.g. "edited the text of task “Fix login”". */
export function describeHistory(e: HistoryEntry, titleOf: (coll: string, id: string) => string | null): string {
  switch (e.kind) {
    case 'genesis':
      return 'created the workspace';
    case 'member':
      return 'changed workspace membership';
  }
  const noun = (e.coll !== undefined ? COLL_NOUN[e.coll] : undefined) ?? e.coll ?? 'record';
  const title = e.coll !== undefined && e.id !== undefined ? titleOf(e.coll, e.id) : null;
  const what = title !== null ? `${noun} “${title}”` : `${noun} ${e.id ?? ''}`.trim();
  switch (e.kind) {
    case 'rec.put':
      return `updated ${what}`;
    case 'rec.del':
      return `deleted ${what}`;
    case 'text.ins':
      return `typed in ${what}`;
    case 'text.del':
      return `deleted text in ${what}`;
    default:
      return `${e.kind} on ${what}`;
  }
}
