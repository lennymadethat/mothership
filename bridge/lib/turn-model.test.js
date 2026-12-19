'use strict';
// The phone sent localStorage ms_model on every message; startRun ran
// `model || s.model`. The ledger holds 56 Grok/Antigravity turns stamped
// "opus-5". The card's model must win, and a foreign id must never be sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const tm = require('./turn-model');

test('model ids sort into their brain', () => {
  assert.equal(tm.modelFamily('claude-opus-5'), 'anthropic');
  assert.equal(tm.modelFamily('claude-opus-5-5'), 'anthropic');
  assert.equal(tm.modelFamily('claude-fable-5-1'), 'anthropic');
  assert.equal(tm.modelFamily('opus[1m]'), 'anthropic');
  assert.equal(tm.modelFamily('sonnet'), 'anthropic');
  assert.equal(tm.modelFamily('opus-5'), 'anthropic');
  assert.equal(tm.modelFamily('gpt-6-astra'), 'gpt');
  assert.equal(tm.modelFamily('gpt-5.6-terra'), 'gpt');
  assert.equal(tm.modelFamily('grok-4.7'), 'grok');
  assert.equal(tm.modelFamily('Gemini 3.7 Flash (High)'), 'antigravity');
  assert.equal(tm.modelFamily('Claude Opus 4.6 (Thinking)'), 'antigravity');
  assert.equal(tm.modelFamily('GPT-OSS 120B (Medium)'), 'antigravity');
  assert.equal(tm.modelFamily('opencode/north-mini-code-free'), 'opencode');
  assert.equal(tm.modelFamily('gemini-2.5-flash'), 'gemini');
  assert.equal(tm.modelFamily(''), null);
  assert.equal(tm.fitsProvider('gpt-6-astra', 'codex'), true);
  assert.equal(tm.fitsProvider('gpt-6-astra', 'openai'), true);
  assert.equal(tm.fitsProvider('claude-opus-5', 'codex'), false);
  assert.equal(tm.fitsProvider('claude-opus-5', 'grok'), false);
  assert.equal(tm.fitsProvider('Claude Opus 4.6 (Thinking)', 'anthropic'), false);
});

test('ms_model cannot silently override a card model the user just picked', () => {
  // Card: Opus 5. Phone Settings: Sonnet. Every message used to run Sonnet.
  const r = tm.resolveTurnModel({ provider: 'anthropic', cardModel: 'claude-opus-5', requestedModel: 'sonnet' });
  assert.equal(r.model, 'claude-opus-5');
  assert.equal(r.source, 'card');
  // Even an "explicit" request does not beat a set card model.
  assert.equal(tm.resolveTurnModel({ provider: 'anthropic', cardModel: 'claude-opus-5', requestedModel: 'sonnet', explicit: true }).model, 'claude-opus-5');
});

test('a phone default never lands on a card with no model of its own', () => {
  // Card on Claude, model "Account default"; phone Settings says Opus.
  const r = tm.resolveTurnModel({ provider: 'anthropic', cardModel: null, requestedModel: 'claude-opus-5' });
  assert.equal(r.model, null);
  assert.equal(r.source, 'default');
  assert.equal(r.ignored, 'claude-opus-5');
  // A schedule/template says so explicitly → honoured when it fits.
  assert.equal(tm.resolveTurnModel({ provider: 'anthropic', cardModel: null, requestedModel: 'claude-opus-5', explicit: true }).model, 'claude-opus-5');
});

test('a Claude id never reaches Grok, Codex or Antigravity', () => {
  for (const provider of ['grok', 'codex', 'antigravity', 'opencode']) {
    const r = tm.resolveTurnModel({ provider, cardModel: 'opus-5', requestedModel: 'claude-opus-5', explicit: true });
    assert.equal(r.model, null, provider);
    assert.equal(r.source, 'default', provider);
  }
  // And the runner's own default takes over for an empty Codex card.
  assert.equal(tm.resolveTurnModel({ provider: 'codex', cardModel: null, requestedModel: 'claude-opus-5' }).model, null);
});

test('opus-5 becomes claude-opus-5 on the way to the CLI', () => {
  assert.equal(tm.resolveTurnModel({ provider: 'anthropic', cardModel: 'opus-5' }).model, 'claude-opus-5');
  assert.equal(tm.resolveTurnModel({ provider: 'anthropic', cardModel: 'fable-5-1' }).model, 'claude-fable-5-1');
  assert.equal(tm.resolveTurnModel({ provider: 'anthropic', cardModel: null, requestedModel: 'opus-5', explicit: true }).model, 'claude-opus-5');
});

test("Antigravity's own Claude / GPT-OSS ids belong to Antigravity, native Claude ids stay Anthropic", () => {
  assert.equal(tm.modelFamily('claude-sonnet-5-5-medium'), 'antigravity');
  assert.equal(tm.modelFamily('claude-opus-5-5-low'), 'antigravity');
  assert.equal(tm.modelFamily('gpt-oss-120b-medium'), 'antigravity');
  assert.equal(tm.modelFamily('claude-opus-5-5'), 'anthropic');
  assert.equal(tm.modelFamily('claude-sonnet-5'), 'anthropic');
  assert.equal(tm.resolveTurnModel({ provider: 'antigravity', cardModel: 'claude-sonnet-5-5-medium' }).model, 'claude-sonnet-5-5-medium');
  assert.equal(tm.resolveTurnModel({ provider: 'anthropic', cardModel: 'claude-sonnet-5-5-medium' }).model, null);
});
