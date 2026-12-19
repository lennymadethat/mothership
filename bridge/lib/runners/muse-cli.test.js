'use strict';
// Muse runner contract, offline (never spawns the real CLI). Pins the pieces
// that silently broke in the first ship (2026-10-12): model ids must be the
// exact provider-catalog ids Muse Code accepts, the runner's fallback default
// must agree with the ONE catalog, and every catalog effort must be a tier
// `muse exec --reasoning-effort` accepts.
const test = require('node:test');
const assert = require('node:assert/strict');

const museCli = require('./muse-cli');
const mc = require('../model-catalog');

// The effort tiers `muse exec --help` lists (Muse Code 1.4.7).
const CLI_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

test('pickModel passes a valid model id through unchanged', () => {
  assert.equal(museCli.pickModel('muse-spark-1.3', null), 'muse-spark-1.3');
});

test('pickModel falls back to the provider config default, then DEFAULT_MODEL', () => {
  assert.equal(museCli.pickModel(null, { defaultModel: 'muse-wonder-1.0' }), 'muse-wonder-1.0');
  assert.equal(museCli.pickModel('bad model!', { defaultModel: 'muse-wonder-1.0' }), 'muse-wonder-1.0');
  assert.equal(museCli.pickModel(null, null), museCli.DEFAULT_MODEL);
  assert.equal(museCli.pickModel(undefined, {}), museCli.DEFAULT_MODEL);
});

test('runner DEFAULT_MODEL is the catalog default, and the catalog lists it', () => {
  const cat = mc.catalog('muse');
  assert.equal(museCli.DEFAULT_MODEL, cat.default);
  assert.ok(cat.models.some((m) => m.id === cat.default), `catalog default ${cat.default} missing from muse models`);
});

test('every muse catalog id survives pickModel and every effort is a real CLI tier', () => {
  const cat = mc.catalog('muse');
  assert.ok(cat.models.length >= 4, 'expected the four visible muse models');
  for (const m of cat.models) {
    assert.equal(museCli.pickModel(m.id, null), m.id, `catalog id ${m.id} rejected by pickModel`);
    for (const e of m.efforts || []) {
      assert.ok(CLI_EFFORTS.has(e), `${m.id} lists unknown effort ${e}`);
    }
    if (m.defaultEffort) assert.ok((m.efforts || []).includes(m.defaultEffort), `${m.id} defaultEffort not in its efforts`);
  }
});
