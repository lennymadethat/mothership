import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionContextLabel } from '../../web/js/session-context.js';
test('a missing context report is unknown, including after a model handoff', () => {
  for (const ctx of [null, undefined, {}, {pct:NaN}]) {
    assert.equal(sessionContextLabel({ctx}).label, 'Context unknown');
  }
});
test('measured zero and estimated usage stay distinct', () => {
  assert.equal(sessionContextLabel({ctx:{pct:0}}).label,'0%');
  assert.equal(sessionContextLabel({ctx:{pct:37,estimated:true}}).label,'~37%');
});
test('changing models does not reset the conversation archive number', () => {
  assert.equal(sessionContextLabel({part:4,provider:'muse',ctx:null}).part,4);
});
