'use strict';
// GPT-6 Astra is the Codex brain Lenny gets. Probed 2026-09-23 with the
// bridge's own flags: `codex exec - --ephemeral ... -m gpt-6-astra` answered
// ASTRA-OK on thread 01a0cef5; the ledger holds 7 ok turns on gpt-6-astra.
// Terra was the silent default before this; the picker still lists it.
const test = require('node:test');
const assert = require('node:assert/strict');
const models = require('./openai-models');
const runners = require('./runners');

// ~/.codex/models_cache.json as fetched 2026-09-23T15:45Z, normalized.
const CACHE = models.normalizeModels([
  { model: 'gpt-6-astra', displayName: 'GPT-6-Astra', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((e) => ({ reasoningEffort: e })), defaultReasoningEffort: 'medium', contextWindow: 1050000 },
  { model: 'gpt-6-sol', displayName: 'GPT-6-Sol', supportedReasoningEfforts: ['low', 'medium'].map((e) => ({ reasoningEffort: e })) },
  { model: 'gpt-5.6-terra', displayName: 'GPT-5.6-Terra', supportedReasoningEfforts: ['low', 'medium', 'high'].map((e) => ({ reasoningEffort: e })) },
  { model: 'gpt-reserve', displayName: 'GPT-Reserve', hidden: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
]);

const saved = models.catalog('codex');
test.after(() => models._setCatalog('codex', saved));

test('the Codex default is gpt-6-astra, in the registry and in the runner', () => {
  assert.equal(runners.PROVIDERS.codex.cfg.defaultModel, 'gpt-6-astra');
});

test('an empty Codex model becomes gpt-6-astra when the catalog lists it', () => {
  models._setCatalog('codex', { models: CACHE, source: 'codex-cache', checkedAt: '2026-09-23T15:45:43Z' });
  const s = models.selection('codex', null, null, runners.PROVIDERS.codex.cfg.defaultModel);
  assert.equal(s.model, 'gpt-6-astra');
  assert.equal(s.effort, 'medium');
  // A hand-picked Terra still runs as Terra.
  assert.equal(models.selection('codex', 'gpt-5.6-terra', 'high', 'gpt-6-astra').model, 'gpt-5.6-terra');
});

test('when the catalog lacks Astra the catalog decides, not a hard-coded Terra', () => {
  models._setCatalog('codex', { models: CACHE.filter((m) => m.id !== 'gpt-6-astra'), source: 'codex-cache', checkedAt: 'x' });
  const s = models.selection('codex', null, null, 'gpt-6-astra');
  assert.equal(s.model, 'gpt-6-sol'); // first row the account lists
});

test('an empty catalog does not kill every GPT turn', () => {
  models._setCatalog('codex', { models: [], source: 'unavailable', checkedAt: null });
  // Used to throw "model unavailable in current catalog" for every Codex run
  // whenever model/list lost its 12 s race under load.
  const s = models.selection('codex', null, null, 'gpt-6-astra');
  assert.equal(s.model, 'gpt-6-astra');
  // A well-formed id the catalog does not know is handed to the CLI as-is.
  assert.equal(models.selection('codex', 'gpt-7-nova', 'high', 'gpt-6-astra').model, 'gpt-7-nova');
  // Garbage is still refused before it reaches the command line.
  assert.throws(() => models.selection('codex', 'not a model!', null, 'gpt-6-astra'));
});

// 1.9.122 (2026-10-28): the ChatGPT plan dropped gpt-6-astra; the account's list wins.
test('a Codex model the account list no longer offers runs on the account default', () => {
  const om = require('./openai-models');
  om._setCatalog('codex', { models: om.normalizeModels([{ id: 'gpt-6-luna', displayName: 'GPT-6 Luna', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }], defaultReasoningEffort: 'medium' }, { id: 'gpt-5.6-terra', displayName: 'GPT-5.6 Terra', supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high' }]), source: 'codex-model/list', checkedAt: new Date().toISOString() });
  const r = om.selection('codex', 'gpt-6-astra', 'xhigh', 'gpt-6-astra');
  assert.equal(r.model, 'gpt-6-luna'); assert.equal(r.swappedFrom, 'gpt-6-astra'); assert.equal(r.effort, 'medium');
  assert.equal(om.selection('codex', 'gpt-5.6-terra').model, 'gpt-5.6-terra');
  om._setCatalog('codex', { models: [], source: 'none', checkedAt: null });
});
