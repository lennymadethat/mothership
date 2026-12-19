'use strict';
// The catalog the phone renders comes from the CLIs, not from a hand-typed
// list. Fixtures below are what each CLI printed on Workstation, 2026-09-23.
const test = require('node:test');
const assert = require('node:assert/strict');
const mc = require('./model-catalog');

const GROK_CACHE = {
  fetched_at: '2026-09-23T16:56:42Z',
  models: {
    'grok-4.7': { info: { id: 'grok-4.7', name: 'Grok 4.7', hidden: false, supported_in_api: true, context_window: 500000, reasoning_effort: 'high', reasoning_efforts: [{ id: 'xhigh' }, { id: 'high' }, { id: 'medium' }, { id: 'low' }] } },
    'grok-4.7-build-fast': { info: { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Build Fast', hidden: false, supported_in_api: true, context_window: 500000 } },
    'grok-4.6': { info: { id: 'grok-4.6', name: 'Grok 4.6', hidden: false, supported_in_api: true } },
    'grok-4.5': { info: { id: 'grok-4.5', name: 'Grok 4.5', hidden: false, supported_in_api: true } },
    'grok-secret': { info: { id: 'grok-secret', name: 'Hidden', hidden: true, supported_in_api: true } },
  },
};
const AGY_OUT = `Fetching available models...
gemini-3.8-flash-high\tGemini 3.8 Flash (High)
gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)
gemini-3.7-flash-high\tGemini 3.7 Flash (High)
claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
`;
const OC_OUT = `anthropic/claude-opus-5
opencode/big-pickle
opencode/ling-3.0-flash-fin-free
opencode/mimo-v2.6-flash-free
opencode/muse-spark-1.3-contributor-free
opencode/nemotron-3.5-lightning-free
opencode/space-bunny-free
openai/gpt-6-astra
`;

test('the Grok list comes from the CLI cache: 4.7 / 4.7 build fast / 4.6 / 4.5, hidden rows dropped, Grok 3 and 4 gone', () => {
  const m = mc.parseGrokCache(GROK_CACHE);
  assert.deepEqual(m.map((x) => x.id), ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5']);
  assert.equal(m[0].name, 'Grok 4.7');
  assert.deepEqual(m[0].efforts, ['xhigh', 'high', 'medium', 'low']);
  assert.equal(m[0].defaultEffort, 'high');
  assert.equal(mc.parseGrokCache({}), null);
});

test('the Antigravity list comes from `agy models` and uses display names (what the runner passes)', () => {
  const m = mc.parseAgyModels(AGY_OUT);
  assert.deepEqual(m.map((x) => x.id), ['Gemini 3.8 Flash (High)', 'Gemini 3.8 Flash (Medium)', 'Gemini 3.7 Flash (High)', 'Claude Opus 4.6 (Thinking)', 'GPT-OSS 120B (Medium)']);
  assert.equal(m[0].slug, 'gemini-3.8-flash-high');
  assert.equal(mc.parseAgyModels('Fetching available models...\n'), null);
});

test('the opencode list keeps only opencode/* rows and never a contributor model (prompts used for training)', () => {
  const m = mc.parseOpencodeModels(OC_OUT);
  assert.deepEqual(m.map((x) => x.id), ['opencode/big-pickle', 'opencode/ling-3.0-flash-fin-free', 'opencode/mimo-v2.6-flash-free', 'opencode/nemotron-3.5-lightning-free', 'opencode/space-bunny-free']);
  assert.equal(m[0].name, 'big pickle (free)');
  assert.equal(mc.parseOpencodeModels(''), null);
});

test('every default is a model its own list contains', () => {
  for (const [p, s] of Object.entries(mc.STATIC)) {
    if (!s.default) continue;
    assert.ok(s.models.some((m) => m.id === s.default), `${p}: default ${s.default} not in list`);
  }
  assert.equal(mc.STATIC.codex.default, 'gpt-6-astra');
  assert.equal(mc.STATIC.opencode.default, 'opencode/big-pickle');
  assert.equal(mc.STATIC.antigravity.default, 'Gemini 3.8 Flash (High)');
  assert.equal(mc.STATIC.gemini.default, 'gemini-3.8-flash');
  assert.equal(mc.STATIC.openai.default, 'gpt-6-astra');
});

test('the Claude picker lists explicit ids only — no floating alias, no retired name', () => {
  const ids = mc.STATIC.anthropic.models.map((m) => m.id);
  for (const id of ids) assert.match(id, /^claude-[a-z]+-\d/, id);
  assert.ok(ids.includes('claude-opus-5-5'));
  assert.ok(ids.includes('claude-opus-5'));
  assert.ok(ids.includes('claude-fable-5-1'));
  assert.ok(ids.includes('claude-sonnet-5'));
  assert.ok(!ids.includes('opus'));
  assert.ok(!ids.includes('opus[1m]'));
  assert.ok(!ids.includes('opus-5'));
});

test('retired OpenAI ids are gone from both GPT pickers', () => {
  for (const p of ['codex', 'openai']) {
    const ids = mc.STATIC[p].models.map((m) => m.id);
    for (const gone of ['gpt-5.4', 'gpt-5', 'gpt-4.1']) assert.ok(!ids.includes(gone), `${p} still lists ${gone}`);
    assert.deepEqual(ids.slice(0, 3), ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna']);
  }
});

test('the retired Gemini 3.5 Flash / 3.5 Flash Lite are gone from the Gemini picker', () => {
  const ids = mc.STATIC.gemini.models.map((m) => m.id);
  assert.ok(!ids.some((id) => id.includes('3.5-flash')), `gemini still lists a 3.5-flash id: ${ids.join(', ')}`);
});

test('no provider list carries the same model id twice — one catalog, no drift-in duplicates', () => {
  for (const [p, s] of Object.entries(mc.STATIC)) {
    const ids = s.models.map((m) => m.id);
    assert.equal(new Set(ids).size, ids.length, `${p} has a duplicate model id: ${ids.join(', ')}`);
  }
});

test('a live reading beats the static row, and a silent oracle falls back to it', () => {
  mc._setLive('grok', { models: mc.parseGrokCache(GROK_CACHE), source: 'grok-models-cache', checkedAt: 'x' });
  assert.equal(mc.catalog('grok').source, 'grok-models-cache');
  assert.equal(mc.catalog('grok').models.length, 4);
  mc._setLive('grok', null);
  // With no live entry the module reads ~/.grok/models_cache.json if present — either way it answers.
  const c = mc.catalog('grok');
  assert.ok(c.models.length >= 4);
  mc._setLive('antigravity', null);
  assert.ok(mc.catalog('antigravity').models.length >= 10);
  // Codex: the registry hands in openai-models' catalog; an empty one falls back.
  assert.equal(mc.catalog('codex', { codexCatalog: { models: [], source: 'unavailable' } }).source, 'static-fallback');
  assert.equal(mc.catalog('codex', { codexCatalog: { models: [{ id: 'gpt-6-astra', name: 'x' }], source: 'codex-model/list', checkedAt: 'y' } }).source, 'codex-model/list');
});
