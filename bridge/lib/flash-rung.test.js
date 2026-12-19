'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('gemini-flash bound to Argon is rewritten to Flash; an Argon rung is not', () => {
  const file = path.join(os.tmpdir(), `flash-rung-${process.pid}.json`);
  process.env.PROVIDER_POLICY_PATH = file;
  delete require.cache[require.resolve('./provider-policy')];
  const policy = require('./provider-policy');
  const plan = policy.correctFlashRung({
    revision: 9,
    policyCheckedAt: '2026-11-03T17:52:52.297Z',
    rungs: [
      { id: 'gemini-flash', provider: 'antigravity', model: 'gemini-4-argon-medium', effort: null },
      { id: 'gemini-argon', provider: 'antigravity', model: 'gemini-4-argon-high', effort: null },
      { id: 'grok-build', provider: 'grok', model: 'grok-4.7', effort: null },
    ],
  });
  assert.equal(plan.rungs[0].model, 'Gemini 3.8 Flash (High)');
  assert.equal(plan.rungs[1].model, 'gemini-4-argon-high');
  assert.equal(policy.correctFlashRung(plan), plan);
  assert.equal(policy.POLICY_PATH, file);
  const written = policy.syncShared(plan);
  assert.equal(written.models.antigravity, 'Gemini 3.8 Flash (High)');
  assert.equal(written.models.grok, 'grok-4.7');
  fs.unlinkSync(file);
});
