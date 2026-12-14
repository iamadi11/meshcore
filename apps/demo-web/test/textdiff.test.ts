import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOps, cpToUtf16, diffRegion, editOps, rebaseOps, transformCaret, utf16ToCp } from '../src/textdiff.ts';

test('editOps: equal strings produce no ops', () => {
  assert.deepEqual(editOps('abc', 'abc'), []);
});

test('editOps: single insert, delete and replace are minimal', () => {
  assert.deepEqual(editOps('helo', 'hello'), [{ type: 'insert', pos: 3, text: 'l' }]);
  assert.deepEqual(editOps('hello', 'helo'), [{ type: 'delete', pos: 3, len: 1 }]);
  assert.deepEqual(editOps('the cat sat', 'the dog sat'), [
    { type: 'delete', pos: 4, len: 3 },
    { type: 'insert', pos: 4, text: 'dog' },
  ]);
  assert.deepEqual(editOps('', 'abc'), [{ type: 'insert', pos: 0, text: 'abc' }]);
  assert.deepEqual(editOps('abc', ''), [{ type: 'delete', pos: 0, len: 3 }]);
});

test('editOps: positions count Unicode scalar values, not UTF-16 units', () => {
  // '🌍' is one scalar value but two UTF-16 code units.
  assert.deepEqual(editOps('🌍a', '🌍ba'), [{ type: 'insert', pos: 1, text: 'b' }]);
  assert.deepEqual(editOps('a🌍b', 'ab'), [{ type: 'delete', pos: 1, len: 1 }]);
  assert.deepEqual(editOps('x', 'x👩‍💻'), [{ type: 'insert', pos: 1, text: '👩‍💻' }]);
  // ZWJ sequence = 3 scalar values.
  assert.deepEqual(editOps('x👩‍💻y', 'xy'), [{ type: 'delete', pos: 1, len: 3 }]);
});

test('diffRegion never splits a surrogate pair', () => {
  // Same high surrogate, different low surrogate: a UTF-16 diff would split the pair.
  const r = diffRegion('a😀b', 'a😁b');
  assert.deepEqual(r, { pos: 1, del: 1, ins: ['😁'] });
});

test('applyOps(editOps(a,b)) === b for many pairs including astral text', () => {
  const samples = ['', 'a', 'hello', 'héllo wörld 🌍', '🌍🌍🌍', 'a😀b😁c', '𝒜𝒷𝒸', 'tab\tnew\nline', '👩‍💻 code'];
  for (const a of samples) for (const b of samples) assert.equal(applyOps(a, editOps(a, b)), b, `${a} -> ${b}`);
});

test('rebaseOps: no remote change equals plain diff', () => {
  assert.deepEqual(rebaseOps('abc', 'abXc', 'abc'), editOps('abc', 'abXc'));
});

test('rebaseOps: concurrent edits in different places both survive', () => {
  const base = 'hello world';
  const local = 'hello brave world';
  const remote = 'hello world!';
  assert.equal(applyOps(remote, rebaseOps(base, local, remote)), 'hello brave world!');
  // Local edit after the remote one (positions must shift).
  assert.equal(applyOps('XXhello world', rebaseOps(base, 'hello world?', 'XXhello world')), 'XXhello world?');
});

test('rebaseOps: astral characters on both sides', () => {
  const base = '🌍 one 🌍';
  const local = '🌍 one two 🌍';
  const remote = '🚀🌍 one 🌍';
  assert.equal(applyOps(remote, rebaseOps(base, local, remote)), '🚀🌍 one two 🌍');
});

test('rebaseOps: overlapping deletes do not delete twice', () => {
  const base = 'abcdefgh';
  const local = 'ah'; // deleted bcdefg
  const remote = 'abXgh'; // replaced cdef with X
  // b and g are still deleted by local; X (remote insert) survives.
  assert.equal(applyOps(remote, rebaseOps(base, local, remote)), 'aXh');
});

test('rebaseOps: local insert inside a remotely deleted span lands after the remote insert', () => {
  assert.equal(applyOps('aZe', rebaseOps('abcde', 'abcQde', 'aZe')), 'aZQe');
});

test('transformCaret keeps the caret on the same text', () => {
  assert.equal(transformCaret('hello', 'XXhello', 3), 5);
  assert.equal(transformCaret('hello', 'helloXX', 3), 3);
  assert.equal(transformCaret('hello', 'heo', 4), 2);
  assert.equal(transformCaret('🌍ab', '🚀🌍ab', 2), 3);
});

test('UTF-16 offset <-> scalar index conversion', () => {
  const s = 'a🌍b👩‍💻c';
  assert.equal(utf16ToCp(s, 0), 0);
  assert.equal(utf16ToCp(s, 1), 1);
  assert.equal(utf16ToCp(s, 3), 2); // after the globe
  assert.equal(utf16ToCp(s, 2), 1); // inside the pair rounds down
  assert.equal(cpToUtf16(s, 2), 3);
  assert.equal(cpToUtf16(s, [...s].length), s.length);
  for (let i = 0; i <= [...s].length; i++) assert.equal(utf16ToCp(s, cpToUtf16(s, i)), i);
});
