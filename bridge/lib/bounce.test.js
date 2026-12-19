'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bounceTarget, computeBouncePlan } = require('./bounce');

test('bounceTarget alternates grok <-> antigravity, defaults to antigravity for anything else', () => {
  assert.equal(bounceTarget('antigravity'), 'grok');
  assert.equal(bounceTarget('grok'), 'antigravity');
  assert.equal(bounceTarget('codex'), 'antigravity');
});

test('D8: the plan clears the departing native id BEFORE the return switch', () => {
  const plan = computeBouncePlan('antigravity');
  assert.equal(plan.bounceTo, 'grok');
  const rpcs = plan.steps.map((s) => s.rpc);
  const clearIdx = rpcs.indexOf('session.clearnativeid');
  const returnSwitchIdx = rpcs.lastIndexOf('session.setprovider');
  assert.ok(clearIdx > -1, 'the bounce must clear the stashed native id, not just switch back');
  assert.ok(clearIdx < returnSwitchIdx, 'clear must happen before the return switch, or switchProvider restores the poisoned id');
  assert.equal(plan.steps[clearIdx].provider, 'antigravity', 'clears the DEPARTING (preferred) helm, not the bounce-via one');
});

test('D8: the old (buggy) two-leg bounce had no clear step at all — this is the red', () => {
  // What the pre-fix tool actually sent: stop, switch(bounceTo), switch(preferred).
  const oldSteps = ['claude.stop', 'session.setprovider', 'session.setprovider'];
  assert.ok(
    !oldSteps.includes('session.clearnativeid'),
    'pre-fix: switchProvider\'s own stash silently restored the poisoned id on the return leg',
  );
});
