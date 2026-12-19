const { test } = require('node:test');
const assert = require('node:assert/strict');
const { usageRow } = require('./usage-row');

test('Muse completion without reported tokens survives with time and unknown counts', () => {
  const row = usageRow('muse-card', 'muse', 'muse-wonder-full-1.0', { ok: true, usage: null, turnMs: 120000 }, 123);
  assert.equal(row.provider, 'muse');
  assert.equal(row.turnMs, 120000);
  assert.equal(row.tokenKnown, false);
  assert.equal(row.in, null);
  assert.equal(row.out, null);
  assert.equal(usageRow('other', 'codex', 'gpt-6-astra', { ok: true, usage: null }, 123), null);
  assert.equal(usageRow('failed', 'muse', 'muse-wonder-full-1.0', { ok: false, usage: null }, 123), null);
});

test('Codex row retains cached subset for an honest API-equivalent estimate', () => {
  const row = usageRow('a', 'codex', 'gpt-6-astra', { ok: true, usage: {
    input_tokens: 100, cached_subset_tokens: 60, output_tokens: 10,
  } }, 123);
  assert.equal(row.in, 100);
  assert.equal(row.cachedSubset, 60);
  assert.equal(row.tokenKnown, true);
});
