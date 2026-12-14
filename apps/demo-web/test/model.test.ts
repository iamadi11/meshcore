import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assignableRoles,
  buildPageTree,
  canManageMembers,
  canWrite,
  columnTasks,
  descendants,
  describeHistory,
  moveSideways,
  moveWithinColumn,
  newId,
  normaliseProjectKey,
  parseAttachment,
  parseHistory,
  parsePage,
  parseTask,
  search,
  type Page,
  type Task,
} from '../src/model.ts';

const task = (id: string, status: Task['status'], order: number): Task => parseTask(id, { project: 'p', title: id, status, order, created_at: 1 });

test('parseTask is defensive against malformed peer data', () => {
  const t = parseTask('x', { title: 42, status: 'bogus', priority: 'high', order: 1.5, assignee: '', created_at: 'no' });
  assert.equal(t.title, '(untitled task)');
  assert.equal(t.status, 'todo');
  assert.equal(t.priority, 'high');
  assert.equal(t.order, 0);
  assert.equal(t.assignee, null);
  assert.equal(parseTask('y', null).status, 'todo');
  assert.equal(parseTask('z', { title: 'x'.repeat(10_000) }).title.length, 200);
});

test('parseAttachment drops records with an invalid hash', () => {
  assert.equal(parseAttachment('a', { hash: 'nothex' }), null);
  const a = parseAttachment('a', { hash: 'ab'.repeat(32), size: 3, name: 'f.txt', mime: 'text/plain', task: 't' });
  assert.equal(a?.size, 3);
  assert.equal(a?.name, 'f.txt');
});

test('newId is 16 hex chars and unique', () => {
  const ids = new Set(Array.from({ length: 1000 }, newId));
  assert.equal(ids.size, 1000);
  for (const id of ids) assert.match(id, /^[0-9a-f]{16}$/);
});

test('normaliseProjectKey', () => {
  assert.equal(normaliseProjectKey('', 'Web Platform'), 'WP');
  assert.equal(normaliseProjectKey('web-1', 'x'), 'WEB1');
  assert.equal(normaliseProjectKey('1abc', 'x'), 'P1ABC');
  assert.equal(normaliseProjectKey('', 'x'), 'XX');
});

test('board columns, sideways and vertical moves', () => {
  const tasks = [task('a', 'todo', 0), task('b', 'todo', 1024), task('c', 'done', 5)];
  assert.deepEqual(columnTasks(tasks, 'todo').map((t) => t.id), ['a', 'b']);
  assert.deepEqual(moveSideways(tasks, tasks[0]!, 1), { status: 'in_progress', order: 0 });
  assert.equal(moveSideways(tasks, tasks[0]!, -1), null);
  assert.deepEqual(moveSideways(tasks, tasks[1]!, 1), { status: 'in_progress', order: 0 });
  const toDone = moveSideways([task('x', 'review', 0), ...tasks], task('x', 'review', 0), 1);
  assert.deepEqual(toDone, { status: 'done', order: 5 + 1024 });
  assert.deepEqual(moveWithinColumn(tasks, tasks[1]!, -1), [
    { id: 'b', order: 0 },
    { id: 'a', order: 1024 },
  ]);
  assert.deepEqual(moveWithinColumn(tasks, tasks[0]!, -1), []);
  const same = [task('a', 'todo', 7), task('b', 'todo', 7)];
  assert.deepEqual(moveWithinColumn(same, same[1]!, -1), [{ id: 'b', order: 6 }]);
});

test('page tree nests, sorts, and survives orphans and cycles', () => {
  const p = (id: string, parent: string | null, order = 0): Page => parsePage(id, { title: id, parent, order, created_at: 0 });
  const tree = buildPageTree([p('root', null), p('child2', 'root', 2), p('child1', 'root', 1), p('grand', 'child1'), p('orphan', 'missing'), p('c1', 'c2'), p('c2', 'c1')]);
  const roots = tree.map((n) => n.page.id).sort();
  assert.deepEqual(roots, ['c1', 'c2', 'orphan', 'root']);
  const root = tree.find((n) => n.page.id === 'root')!;
  assert.deepEqual(root.children.map((n) => n.page.id), ['child1', 'child2']);
  assert.deepEqual(root.children[0]!.children.map((n) => n.page.id), ['grand']);
  assert.deepEqual(descendants(tree, 'child1').sort(), ['child1', 'grand']);
  assert.deepEqual(descendants(tree, 'root').sort(), ['child1', 'child2', 'grand', 'root']);
});

test('search ranks title hits first and builds snippets', () => {
  const hits = search(
    [
      { kind: 'task', id: '1', title: 'Fix login', body: 'Users cannot sign in with emoji 🌍 passwords' },
      { kind: 'page', id: '2', title: 'Roadmap', body: 'Q1: login revamp' },
      { kind: 'page', id: '3', title: 'Other', body: 'nothing' },
    ],
    'LOGIN',
  );
  assert.deepEqual(hits.map((h) => h.id), ['1', '2']);
  assert.equal(hits[0]!.inTitle, true);
  assert.match(hits[1]!.snippet, /login revamp/);
  assert.deepEqual(search([], '  '), []);
});

test('roles: capabilities and assignable roles mirror the protocol rule', () => {
  assert.equal(canWrite('reader'), false);
  assert.equal(canWrite('writer'), true);
  assert.equal(canManageMembers('writer'), false);
  assert.equal(canManageMembers('admin'), true);
  assert.deepEqual(assignableRoles('owner', 'admin'), ['admin', 'writer', 'reader', 'none']);
  assert.deepEqual(assignableRoles('owner', 'owner'), []);
  assert.deepEqual(assignableRoles('admin', 'writer'), ['writer', 'reader', 'none']);
  assert.deepEqual(assignableRoles('admin', 'admin'), []);
  assert.deepEqual(assignableRoles('writer', 'reader'), []);
});

test('history parsing and descriptions', () => {
  const h = parseHistory([
    { op: 'o1', author: 'a', seq: 2, ts: 1024 * 5, kind: 'rec.put', coll: 'tasks', id: 't1' },
    { op: 'o0', author: 'a', seq: 1, ts: 1024, kind: 'genesis' },
    'garbage',
  ]);
  assert.equal(h.length, 3);
  assert.equal(describeHistory(h[0]!, () => 'Fix login'), 'updated task “Fix login”');
  assert.equal(describeHistory(h[1]!, () => null), 'created the workspace');
  assert.equal(describeHistory({ op: '', author: '', seq: 1, ts: 0, kind: 'text.ins', coll: 'pages', id: 'p9' }, () => null), 'typed in page p9');
});
