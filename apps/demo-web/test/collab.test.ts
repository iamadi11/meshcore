import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CollabText, type EditorLike, type TextBackend } from '../src/collab.ts';
import { applyOps, type TextOp } from '../src/textdiff.ts';

class FakeEditor implements EditorLike {
  value = '';
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;
  setSelectionRange(s: number, e: number): void {
    this.selectionStart = s;
    this.selectionEnd = e;
  }
  /** Simulate typing `text` at the caret (UTF-16 offsets, like a DOM textarea). */
  type(text: string): void {
    const c = this.selectionStart ?? this.value.length;
    this.value = this.value.slice(0, c) + text + this.value.slice(c);
    this.selectionStart = this.selectionEnd = c + text.length;
  }
}

class FakeBackend implements TextBackend {
  text = '';
  calls: TextOp[] = [];
  refuse = false;
  read(): string {
    return this.text;
  }
  async apply(op: TextOp): Promise<void> {
    await new Promise((r) => setTimeout(r, 1));
    if (this.refuse) throw Object.assign(new Error('Unauthorized'), { code: 'not_authorized' });
    this.calls.push(op);
    this.text = applyOps(this.text, [op]);
  }
}

test('local typing becomes minimal insert calls at scalar positions', async () => {
  const b = new FakeBackend();
  b.text = '🌍';
  const ed = new FakeEditor();
  const c = new CollabText(ed, b);
  assert.equal(ed.value, '🌍');
  ed.selectionStart = ed.selectionEnd = 2;
  ed.type('x');
  c.input();
  await c.idle();
  assert.deepEqual(b.calls, [{ type: 'insert', pos: 1, text: 'x' }]);
  assert.equal(b.text, '🌍x');
});

test('remote change re-renders and keeps the caret on the same text', async () => {
  const b = new FakeBackend();
  b.text = 'hello world';
  const ed = new FakeEditor();
  const c = new CollabText(ed, b);
  ed.setSelectionRange(5, 5); // after "hello"
  b.text = '🚀 hello world'; // remote insert before the caret
  c.remoteChanged();
  await c.idle();
  assert.equal(ed.value, '🚀 hello world');
  assert.equal(ed.value.slice(0, ed.selectionStart!), '🚀 hello');
});

test('typing while a remote op arrives converges to both edits', async () => {
  const b = new FakeBackend();
  b.text = 'abc';
  const ed = new FakeEditor();
  const c = new CollabText(ed, b);
  ed.setSelectionRange(3, 3);
  ed.type('D'); // local: abcD
  b.text = 'Zabc'; // remote landed in the SDK before our sync ran
  c.input();
  await c.idle();
  assert.equal(b.text, 'ZabcD');
  assert.equal(ed.value, 'ZabcD');
});

test('keystrokes during an in-flight apply are not lost', async () => {
  const b = new FakeBackend();
  const ed = new FakeEditor();
  const c = new CollabText(ed, b);
  for (const ch of 'hello 🌍 world') {
    ed.type(ch);
    c.input();
    await new Promise((r) => setTimeout(r, 0));
  }
  await c.idle();
  await c.idle();
  assert.equal(b.text, 'hello 🌍 world');
  assert.equal(ed.value, 'hello 🌍 world');
});

test('a refused edit reverts the editor and reports the error', async () => {
  const b = new FakeBackend();
  b.text = 'keep';
  const ed = new FakeEditor();
  const c = new CollabText(ed, b);
  const errors: unknown[] = [];
  c.onError = (e) => errors.push(e);
  b.refuse = true;
  ed.setSelectionRange(4, 4);
  ed.type('!');
  c.input();
  await c.idle();
  assert.equal(ed.value, 'keep');
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as { code: string }).code, 'not_authorized');
});

test('busy state brackets queued work', async () => {
  const b = new FakeBackend();
  const ed = new FakeEditor();
  const c = new CollabText(ed, b);
  const states: boolean[] = [];
  c.onBusyChange = (x) => states.push(x);
  ed.type('ab');
  c.input();
  assert.equal(c.busy, true);
  await c.idle();
  await c.idle();
  assert.equal(c.busy, false);
  assert.deepEqual(states, [true, false]);
  assert.equal(b.text, 'ab');
});
