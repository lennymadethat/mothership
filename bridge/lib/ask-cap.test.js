'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { askCapExceeded, DEFAULT_CAP } = require('./ask-cap');

test('D7: default cap is 2', () => {
  assert.equal(DEFAULT_CAP, 2);
});

test('D7: under the cap is allowed', () => {
  assert.equal(askCapExceeded(0, 2), false);
  assert.equal(askCapExceeded(1, 2), false);
});

test('D7: at/above the cap refuses', () => {
  assert.equal(askCapExceeded(2, 2), true);
  assert.equal(askCapExceeded(5, 2), true);
});

test('D7: the old bug — no cap at all means an unbounded count is always allowed', () => {
  const noCap = () => false; // what carl.ask did before: always spawn
  assert.equal(noCap(50), false, 'pre-fix: 50 concurrent claude.exe spawns, never refused');
  assert.equal(askCapExceeded(50, 2), true, 'post-fix: refused');
});

test('D7: a bad/zero/negative configured cap falls back to the default', () => {
  assert.equal(askCapExceeded(2, 0), true);
  assert.equal(askCapExceeded(1, 0), false);
  assert.equal(askCapExceeded(2, -1), true);
  assert.equal(askCapExceeded(2, 'nope'), true);
});
