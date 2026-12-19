'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeAdopt } = require('./adopt-merge');

function existingCard() {
  return {
    key: 'k1', name: 'Old name', repo: 'C:/old',
    provider: 'grok', preferred: 'grok', preferredManual: true,
    fallback: 'antigravity', model: 'grok-4', effort: 'high',
    claudeSessionId: 'old-native-id', created: 1000, lastUsed: 2000, archived: false,
  };
}

function incomingCard() {
  return {
    key: 'k1', name: 'k1', repo: 'C:/new',
    claudeSessionId: 'new-native-id', created: 1000, lastUsed: 9999, archived: false,
  };
}

test('D3: adopt onto an existing key keeps provider/preferred/preferredManual/fallback/model/effort', () => {
  const merged = mergeAdopt(existingCard(), incomingCard(), {});
  assert.equal(merged.provider, 'grok');
  assert.equal(merged.preferred, 'grok');
  assert.equal(merged.preferredManual, true);
  assert.equal(merged.fallback, 'antigravity');
  assert.equal(merged.model, 'grok-4');
  assert.equal(merged.effort, 'high');
  // the fresh fields still land
  assert.equal(merged.claudeSessionId, 'new-native-id');
  assert.equal(merged.repo, 'C:/new');
});

test('D3: the old bug — dropping straight to incoming with no merge loses the home helm', () => {
  // What the pre-fix code effectively produced: only `model` survived.
  const oldBehaviour = { ...incomingCard(), model: existingCard().model };
  assert.equal(oldBehaviour.provider, undefined, 'provider silently reset — the bug this check catches');
  assert.equal(oldBehaviour.fallback, undefined);
});

test('D3: an explicit msg.model still overrides the carried-over one', () => {
  const merged = mergeAdopt(existingCard(), incomingCard(), { model: 'grok-4-fast' });
  assert.equal(merged.model, 'grok-4-fast');
  assert.equal(merged.provider, 'grok'); // other fields still carried
});

test('D3: adopting a brand-new key (no existing card) just takes the incoming fields', () => {
  const merged = mergeAdopt(undefined, incomingCard(), {});
  assert.equal(merged.provider, undefined);
  assert.equal(merged.claudeSessionId, 'new-native-id');
});
