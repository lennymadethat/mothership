'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isHangResetKind, decorateHangOwnedDone } = require('./hang-policy');

test('D5: text/tool/result kinds reset the hang clock', () => {
  for (const k of ['init', 'delta', 'tool', 'tool_input', 'thought', 'thinking', 'reasoning']) {
    assert.equal(isHangResetKind(k), true, k);
  }
});

test('D5: an Antigravity activity heartbeat does NOT reset the hang clock', () => {
  assert.equal(isHangResetKind('activity'), false);
});

test('D5: unrelated/unknown kinds do not reset it either', () => {
  assert.equal(isHangResetKind('hang'), false);
  assert.equal(isHangResetKind('stopped'), false);
  assert.equal(isHangResetKind(undefined), false);
});

test('D4: a hang-owned done carries no failoverTo, even if one was already set', () => {
  const ev = { kind: 'done', failoverTo: 'stale value' };
  const out = decorateHangOwnedDone(ev, true);
  assert.equal(out.soft, true);
  assert.equal(out.ok, false);
  assert.equal(out._hangOwned, true);
  assert.equal('failoverTo' in out, false);
});

test('D4: a real (non-hang) done is left untouched — a cap handoff still shows failoverTo', () => {
  const ev = { kind: 'done', ok: false, soft: true, failoverTo: 'codex' };
  const out = decorateHangOwnedDone(ev, false);
  assert.equal(out, ev); // same object, no mutation
  assert.equal(out.failoverTo, 'codex');
});
