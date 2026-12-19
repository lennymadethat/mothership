'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hasPrimableTurns, withoutTrailingPrompt } = require('./prime-history');

const u = (text, extra) => ({ role: 'user', text, ts: 1, ...extra });
const a = (text, extra) => ({ role: 'assistant', text, ok: true, ts: 2, ...extra });

test('fresh key: the just-appended user line alone is NOT primable history', () => {
  assert.equal(hasPrimableTurns([]), false);
  assert.equal(hasPrimableTurns([u('hello, new card')]), false);
  assert.equal(hasPrimableTurns([u('   ')]), false);
});

test('a card with a reply IS primable', () => {
  assert.equal(hasPrimableTurns([u('q1'), a('a1')]), true);
  assert.equal(hasPrimableTurns([u('q1'), a('a1'), u('q2')]), true, 'history + the new line');
  assert.equal(hasPrimableTurns([a('a1 only')]), true);
});

test('two unanswered user lines: the earlier one is history', () => {
  assert.equal(hasPrimableTurns([u('q1'), u('q2 (queued)')]), true);
});

test('an answered (even empty-reply) user line is history; only the trailing user line is set aside', () => {
  assert.equal(hasPrimableTurns([u('q1'), a('')]), true);
  assert.equal(hasPrimableTurns([u('q1'), a(''), u('q2')]), true);
  assert.equal(hasPrimableTurns([a(''), u('q2')]), false);
});

test('withoutTrailingPrompt drops only the trailing user line equal to the prompt', () => {
  const turns = [u('q1'), a('a1'), u('q2')];
  assert.deepEqual(withoutTrailingPrompt(turns, 'q2').map((t) => t.text), ['q1', 'a1']);
  assert.deepEqual(withoutTrailingPrompt(turns, 'q2  ').map((t) => t.text), ['q1', 'a1'], 'whitespace-insensitive');
  assert.equal(withoutTrailingPrompt(turns, 'something else').length, 3);
  assert.equal(withoutTrailingPrompt([u('q1'), a('a1')], 'q1').length, 2, 'never drops a non-trailing line');
  assert.deepEqual(withoutTrailingPrompt([], 'x'), []);
  assert.equal(withoutTrailingPrompt(turns, undefined), turns);
});
