'use strict';
// D1: queue.edit works when the caller identifies the item by `itemId`
// (matching queue.cancel's already-correct field, and app.js's req() which
// overwrites any payload field literally named `id`).
const test = require('node:test');
const assert = require('node:assert/strict');
const { queueEdit, queueCancel } = require('./queue');

function items() {
  return [
    { id: 'q1', prompt: 'first' },
    { id: 'q2', prompt: 'second' },
  ];
}

test('queueEdit changes the prompt of the item matching itemId', () => {
  const r = queueEdit(items(), 'q2', { prompt: 'second, edited' });
  assert.equal(r.ok, true);
  assert.equal(r.items.find((x) => x.id === 'q2').prompt, 'second, edited');
  assert.equal(r.items.find((x) => x.id === 'q1').prompt, 'first');
});

test('queueEdit fails "not in queue" when itemId does not match (the old bug: an RPC id like r17 never matches a real item)', () => {
  const r = queueEdit(items(), 'r17', { prompt: 'whatever' });
  assert.equal(r.error, 'not in queue');
});

test('queueEdit refuses an empty prompt without touching the item', () => {
  const list = items();
  const r = queueEdit(list, 'q1', { prompt: '   ' });
  assert.equal(r.error, 'empty prompt');
  assert.equal(list[0].prompt, 'first');
});

test('queueEdit updates model when provided, clears it on explicit null', () => {
  const list = items();
  let r = queueEdit(list, 'q1', { prompt: 'first', model: 'sonnet' });
  assert.equal(r.items.find((x) => x.id === 'q1').model, 'sonnet');
  r = queueEdit(list, 'q1', { prompt: 'first', model: null });
  assert.equal(r.items.find((x) => x.id === 'q1').model, null);
});

test('queueCancel removes only the matching item', () => {
  const r = queueCancel(items(), 'q1');
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].id, 'q2');
});

test('queueCancel "not in queue" for an unknown id', () => {
  const r = queueCancel(items(), 'ghost');
  assert.equal(r.error, 'not in queue');
});
