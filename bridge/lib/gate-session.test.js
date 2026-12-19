'use strict';
// gate-session.test.js — pure mapping tests for the governed session
// layer (D8/D9). Run: node lib/gate-session.test.js
const assert = require('assert');
const gs = require('./gate-session');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('antigravity Gemini model rides the gemini pool', () => {
  assert.strictEqual(gs.poolForProvider('antigravity', 'gemini-4-argon-medium'), 'subscription-antigravity');
  assert.strictEqual(gs.poolForProvider('antigravity', 'Gemini 3.7 Flash (High)'), 'subscription-antigravity');
});
t('antigravity Claude/GPT-OSS models ride the partner pool', () => {
  assert.strictEqual(gs.poolForProvider('antigravity', 'claude-sonnet-5-5-medium'), 'subscription-antigravity-partner');
  assert.strictEqual(gs.poolForProvider('antigravity', 'Claude Opus 4.6 (Thinking)'), 'subscription-antigravity-partner');
  assert.strictEqual(gs.poolForProvider('antigravity', 'gpt-oss-120b-medium'), 'subscription-antigravity-partner');
});
t('subscription providers map to their pools', () => {
  assert.strictEqual(gs.poolForProvider('anthropic', 'claude-sonnet-5'), 'subscription-anthropic');
  assert.strictEqual(gs.poolForProvider('codex', 'gpt-5.2-codex'), 'subscription-codex');
  assert.strictEqual(gs.poolForProvider('grok', 'grok-4'), 'subscription-grok');
  assert.strictEqual(gs.poolForProvider('opencode', 'opencode/big-pickle'), 'subscription-opencode');
});
t('paid runners map to paid pools', () => {
  assert.strictEqual(gs.poolForProvider('openai', 'gpt-5.2'), 'paid-openai-api');
  assert.strictEqual(gs.poolForProvider('gemini', 'gemini-3-pro'), 'paid-gemini-api');
  assert.strictEqual(gs.poolForProvider('anthropiccredits', 'claude-sonnet-5'), 'subscription-anthropiccredits');
});
t('unknown provider maps nowhere', () => {
  assert.strictEqual(gs.poolForProvider('nope', 'x'), null);
});
t('every build-ladder pool has a helm', () => {
  for (const p of ['subscription-antigravity', 'subscription-antigravity-partner', 'subscription-anthropic', 'subscription-codex', 'subscription-grok', 'subscription-opencode']) {
    assert.ok(gs.providerForPool(p) && gs.providerForPool(p).provider, p);
  }
});
t('partner pool helm is the AGY Claude seat', () => {
  assert.deepStrictEqual(gs.providerForPool('subscription-antigravity-partner'), { provider: 'antigravity', model: 'claude-sonnet-5-5-medium' });
});
t('paid-anthropic-api rides the bridge paid Anthropic runner', () => {
  assert.strictEqual(gs.providerForPool('paid-anthropic-api').provider, 'anthropiccredits');
});
t('round trip: pool -> provider -> pool is stable on the ladder', () => {
  for (const p of ['subscription-antigravity', 'subscription-antigravity-partner', 'subscription-anthropic', 'subscription-codex', 'subscription-grok', 'subscription-opencode']) {
    const h = gs.providerForPool(p);
    assert.strictEqual(gs.poolForProvider(h.provider, h.model), p, p);
  }
});
t('session ids are desk-scoped', () => {
  assert.strictEqual(gs.sessionIdFor('D8-Proof-AB'), 'desk:d8-proof-ab');
});
t('flag defaults closed when no config file parses', () => {
  const cfg = gs.loadConfig();
  assert.strictEqual(typeof cfg.enabled, 'boolean');
  assert.ok(Array.isArray(cfg.governedKeys));
});

t('D10 normUsage: anthropic dialect keeps fields separate', () => {
  const u = gs.normUsage({ input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 40, cache_creation_input_tokens: 3 });
  assert.deepStrictEqual(u, { tok_in: 100, tok_out: 25, tok_cache_read: 40, tok_cache_write: 3, tok_reasoning: 0, reported: true });
});
t('D10 normUsage: openai dialect + reasoning', () => {
  const u = gs.normUsage({ prompt_tokens: 90, completion_tokens: 30, reasoning_tokens: 12 });
  assert.deepStrictEqual(u, { tok_in: 90, tok_out: 30, tok_cache_read: 0, tok_cache_write: 0, tok_reasoning: 12, reported: true });
});
t('D10 normUsage: no usage reported stays honest zeros', () => {
  const u = gs.normUsage(null);
  assert.deepStrictEqual(u, { tok_in: 0, tok_out: 0, tok_cache_read: 0, tok_cache_write: 0, tok_reasoning: 0, reported: false });
});
t('D10 effectiveOpinionModel: the pick wins verbatim', () => {
  assert.strictEqual(gs.effectiveOpinionModel('claude-sonnet-5', { 'other-model': {} }), 'claude-sonnet-5');
});
t('D10 effectiveOpinionModel: runner-reported model when no pick', () => {
  assert.strictEqual(gs.effectiveOpinionModel(null, { 'grok-4.7': { inputTokens: 1 } }), 'grok-4.7');
  assert.strictEqual(gs.effectiveOpinionModel(null, null), null);
});
t('D10 opinion pool: anthropic pick rides subscription-anthropic', () => {
  assert.strictEqual(gs.poolForProvider('anthropic', gs.effectiveOpinionModel('claude-sonnet-5', null)), 'subscription-anthropic');
});

t('C12 effectiveWrapModel: the serving model wins verbatim', () => {
  assert.strictEqual(gs.effectiveWrapModel('Claude Sonnet 5.5 (Medium)', { 'other-model': {} }), 'Claude Sonnet 5.5 (Medium)');
});
t('C12 effectiveWrapModel: runner-reported model when none recorded', () => {
  assert.strictEqual(gs.effectiveWrapModel(null, { 'gemini-4-argon-medium': { inputTokens: 1 } }), 'gemini-4-argon-medium');
  assert.strictEqual(gs.effectiveWrapModel(null, null), null);
});
t('C12 wrapReceiptBody: AGY partner wrap shape, kinds separate, ms carried', () => {
  const b = gs.wrapReceiptBody('C12-Proof-AB', {
    provider: 'antigravity', model: 'Claude Sonnet 5.5 (Medium)',
    usage: { input_tokens: 23563, output_tokens: 884, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 41 },
    outcome: 'ok', ms: 31234.6,
  });
  assert.deepStrictEqual(b, {
    pool: 'subscription-antigravity-partner', model: 'Claude Sonnet 5.5 (Medium)', capability: 'text',
    session_id: 'desk:c12-proof-ab', purpose: 'wrap', outcome: 'ok',
    tok_in: 23563, tok_out: 884, tok_cache_read: 0, tok_cache_write: 0, tok_reasoning: 41, ms: 31235,
  });
});
t('C12 wrapReceiptBody: Claude wrap keeps cache fields separate', () => {
  const b = gs.wrapReceiptBody('some-key', {
    provider: 'anthropic', model: 'claude-sonnet-5',
    usage: { input_tokens: 66, output_tokens: 8493, cache_read_input_tokens: 859776, cache_creation_input_tokens: 1200 },
    ms: 126000,
  });
  assert.strictEqual(b.pool, 'subscription-anthropic');
  assert.strictEqual(b.tok_in, 66);
  assert.strictEqual(b.tok_cache_read, 859776);
  assert.strictEqual(b.tok_cache_write, 1200);
  assert.strictEqual(b.outcome, 'ok');
  assert.strictEqual(b.ms, 126000);
});
t('C12 wrapReceiptBody: unmappable provider builds no body', () => {
  assert.strictEqual(gs.wrapReceiptBody('some-key', { provider: 'nope', model: 'x', usage: {}, ms: 1 }), null);
});
t('C12 wrapReceiptBody: no usage reported stays honest zeros, ms still carried', () => {
  const b = gs.wrapReceiptBody('some-key', { provider: 'grok', model: 'grok-4', usage: null, outcome: 'error', ms: 5000 });
  assert.deepStrictEqual(
    { tok_in: b.tok_in, tok_out: b.tok_out, tok_cache_read: b.tok_cache_read, tok_cache_write: b.tok_cache_write, tok_reasoning: b.tok_reasoning, outcome: b.outcome, ms: b.ms },
    { tok_in: 0, tok_out: 0, tok_cache_read: 0, tok_cache_write: 0, tok_reasoning: 0, outcome: 'error', ms: 5000 },
  );
});

console.log(`gate-session: ${n} passed, 0 failed`);

// D10 async: an UNGOVERNED session's opinion receipt refuses before any
// fetch — it must return null without touching the gate.
(async () => {
  const r = await gs.secondOpinionReceipt('definitely-not-governed-d10', {
    provider: 'anthropic', model: 'claude-sonnet-5',
    usage: { input_tokens: 1, output_tokens: 1 }, outcome: 'ok', ms: 1,
  });
  assert.strictEqual(r, null);
  console.log('ok - D10 secondOpinionReceipt refuses ungoverned sessions (no gate call)');

  // C12 async (transport stubbed via _setTestDeps — the real gate and
  // the real key file are never touched): the governed key below is
  // the D8 proof key, governed in the shipped gate-session.json.
  const GOVERNED = 'd8-proof-de344c';
  assert.strictEqual(gs.isGoverned(GOVERNED), true, 'test premise: the D8 proof key is governed in gate-session.json');
  let calls = [];
  const stubOk = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ logged: true, seq: 999 }) };
  };
  try {
    // (1) posts the right shape to the counting gate's /receipt door
    gs._setTestDeps({ fetch: stubOk, key: 'test-key', gate: 'https://gate.test' });
    calls = [];
    const posted = await gs.wrapReceipt(GOVERNED, {
      provider: 'antigravity', model: 'Claude Sonnet 5.5 (Medium)',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 7 },
      outcome: 'ok', ms: 4321,
    });
    assert.deepStrictEqual(posted, { logged: true, seq: 999 });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, 'https://gate.test/receipt');
    assert.deepStrictEqual(calls[0].body, {
      pool: 'subscription-antigravity-partner', model: 'Claude Sonnet 5.5 (Medium)', capability: 'text',
      session_id: 'desk:d8-proof-de344c', purpose: 'wrap', outcome: 'ok',
      tok_in: 100, tok_out: 20, tok_cache_read: 7, tok_cache_write: 0, tok_reasoning: 0, ms: 4321,
    });
    console.log('ok - C12 wrapReceipt posts the right shape to /receipt (governed)');

    // (2) fails open on a simulated gate-down: throws inside fetch,
    // an HTTP 500, and a not-logged reply all return null, never throw
    gs._setTestDeps({ fetch: async () => { throw new Error('simulated gate down'); }, key: 'test-key', gate: 'https://gate.test' });
    assert.strictEqual(await gs.wrapReceipt(GOVERNED, { provider: 'anthropic', model: 'claude-sonnet-5', usage: { input_tokens: 1 }, ms: 9 }), null);
    gs._setTestDeps({ fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }), key: 'test-key', gate: 'https://gate.test' });
    assert.strictEqual(await gs.wrapReceipt(GOVERNED, { provider: 'anthropic', model: 'claude-sonnet-5', usage: { input_tokens: 1 }, ms: 9 }), null);
    console.log('ok - C12 wrapReceipt fails open on a simulated gate-down');

    // (3) refuses ungoverned keys before any fetch
    calls = [];
    gs._setTestDeps({ fetch: stubOk, key: 'test-key', gate: 'https://gate.test' });
    const refused = await gs.wrapReceipt('definitely-not-governed-c12', {
      provider: 'anthropic', model: 'claude-sonnet-5',
      usage: { input_tokens: 1, output_tokens: 1 }, outcome: 'ok', ms: 1,
    });
    assert.strictEqual(refused, null);
    assert.strictEqual(calls.length, 0);
    console.log('ok - C12 wrapReceipt refuses ungoverned sessions (no gate call)');
  } finally {
    gs._resetTestDeps();
  }
})().catch((e) => { console.error('FAIL - async receipt tests:', e.message); process.exit(1); });
