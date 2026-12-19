'use strict';
// A brain must not read OFF because one `--version` probe lost a race.
// (Lenny saw Claude and GPT both report OFF on 2026-09-19 while a fresh
// process ran them fine.)

const { test } = require('node:test');
const assert = require('node:assert');
const runners = require('./runners');

const { _avail: avail, _misses: misses, recordProbe, AVAIL_MISSES_BEFORE_OFF: LIMIT } = runners;
const reset = (id, state) => { avail.delete(id); misses.delete(id); if (state !== undefined) avail.set(id, state); };

test('one failed probe does not turn a live brain off', () => {
  reset('grok', true);
  recordProbe('grok', false);
  assert.strictEqual(avail.get('grok'), true);
});

test('it goes off only after the limit of consecutive misses', () => {
  reset('grok', true);
  for (let i = 1; i < LIMIT; i++) {
    recordProbe('grok', false);
    assert.strictEqual(avail.get('grok'), true, `still on after ${i} miss(es)`);
  }
  recordProbe('grok', false);
  assert.strictEqual(avail.get('grok'), false, `off after ${LIMIT} misses`);
});

test('a success resets the streak', () => {
  reset('anthropic', true);
  recordProbe('anthropic', false);
  recordProbe('anthropic', true);
  recordProbe('anthropic', false);
  assert.strictEqual(avail.get('anthropic'), true, 'streak restarted, so still on');
  assert.strictEqual(misses.get('anthropic'), 1);
});

test('recovery is immediate — one success turns it back on', () => {
  reset('codex', false);
  recordProbe('codex', true);
  assert.strictEqual(avail.get('codex'), true);
});

test('a brain with no reading yet believes its first probe', () => {
  reset('opencode');
  recordProbe('opencode', false);
  assert.strictEqual(avail.get('opencode'), false, 'boot reading is trusted');
});

test('an unknown probe result changes nothing', () => {
  reset('antigravity', true);
  recordProbe('antigravity', null);
  assert.strictEqual(avail.get('antigravity'), true);
  assert.strictEqual(misses.has('antigravity'), false);
});

test('a probe that timed out teaches nothing: the streak and the state stay as they were', () => {
  // `agy --version` losing its 30 s race during a heavy turn used to count as
  // a miss; three in a row read OFF four times in two hours on 2026-09-22.
  reset('antigravity', true);
  recordProbe('antigravity', false);
  recordProbe('antigravity', null);
  recordProbe('antigravity', null);
  recordProbe('antigravity', null);
  assert.strictEqual(avail.get('antigravity'), true);
  assert.strictEqual(misses.get('antigravity'), 1);
  // And a dark brain does not come back on a timeout either.
  reset('antigravity', false);
  recordProbe('antigravity', null);
  assert.strictEqual(avail.get('antigravity'), false);
});
