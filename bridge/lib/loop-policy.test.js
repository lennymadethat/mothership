'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { nextLoopContinue, reArmOnUserSend } = require('./loop-policy');

test('D2: continues normally under the cap', () => {
  const s = { _loopContinues: 3 };
  const r = nextLoopContinue(s, 5);
  assert.equal(r.allow, true);
  assert.equal(r.n, 4);
  assert.equal(r.patch._loopContinues, 4);
});

test('D2: hitting the cap refuses AND arms _loopStopped so a user send can re-arm it', () => {
  const s = { _loopContinues: 5 };
  const r = nextLoopContinue(s, 5);
  assert.equal(r.allow, false);
  assert.equal(r.patch._loopStopped, true);
});

test('D2: the old bug — cap-hit left _loopContinues pinned with no _loopStopped, so a user send never reset it', () => {
  // Simulate the pre-fix world: only a notify, no patch applied at all.
  const s = { _loopContinues: 5 };
  // No patch applied here (this is what turn 1..N of the old code effectively did).
  const rearm = reArmOnUserSend(s, false);
  assert.equal(rearm, null, 'old behaviour: _loopStopped never got set, so re-arm never fires — the bug');
});

test('D2: after the cap, one real user send resets _loopContinues to 0', () => {
  const s = { _loopContinues: 5 };
  const cap = nextLoopContinue(s, 5);
  Object.assign(s, cap.patch); // s._loopStopped = true now
  const rearm = reArmOnUserSend(s, false);
  assert.deepEqual(rearm, { _loopStopped: false, _loopContinues: 0 });
  Object.assign(s, rearm);
  const after = nextLoopContinue(s, 5);
  assert.equal(after.allow, true, 'the next success continues rather than pausing again');
  assert.equal(after.n, 1);
});

test('D2: a system-prefixed auto-prompt never re-arms (only a REAL user send does)', () => {
  const s = { _loopStopped: true, _loopContinues: 5 };
  const rearm = reArmOnUserSend(s, true);
  assert.equal(rearm, null);
});

test('D2: a user send when the loop was never stopped is a no-op', () => {
  const s = { _loopStopped: false, _loopContinues: 2 };
  assert.equal(reArmOnUserSend(s, false), null);
});
