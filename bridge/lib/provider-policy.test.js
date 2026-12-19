const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const policy = require('./provider-policy');

test('a shared empty ladder stays closed instead of restoring historical defaults',()=>{
 assert.deepEqual(policy.cascade({sharedRevision:3,order:[],killed:{},extraUsage:false}),[]);
});

test('provider-policy order and cascade', async (t) => {
  await t.test('SUB_ORDER includes codex in expected position', () => {
    assert.deepEqual(policy.SUB_ORDER, ['anthropic', 'codex', 'muse', 'grok', 'antigravity', 'opencode']);
  });

  await t.test('ALL_ORDER includes all subscription and paid providers in sequence', () => {
    assert.deepEqual(policy.ALL_ORDER, [
      'anthropic', 'codex', 'muse', 'grok', 'antigravity', 'opencode',
      'openai', 'gemini',
    ]);
  });

  await t.test('load() auto-merges missing providers from ALL_ORDER into existing order', () => {
    // If a policy on disk was saved before codex was added, load() must insert codex
    const pol = policy.load();
    assert.ok(pol.order.includes('codex'));
    const anthropicIdx = pol.order.indexOf('anthropic');
    const codexIdx = pol.order.indexOf('codex');
    const grokIdx = pol.order.indexOf('grok');
    assert.ok(anthropicIdx < codexIdx);
    // Grok is switched off in the shared policy (Lenny, 2026-11-06), so it may be absent; when present it stays after codex.
    if (grokIdx >= 0) assert.ok(codexIdx < grokIdx);
  });

  await t.test('cascade() returns free/flat chain when extraUsage is off', () => {
    const pol = {
      version: 1,
      extraUsage: false,
      killed: {},
      models: {},
      order: policy.ALL_ORDER.slice(),
    };
    const c = policy.cascade(pol);
    assert.deepEqual(c, ['anthropic', 'codex', 'muse', 'grok', 'antigravity', 'opencode']);
  });

  await t.test('cascade() excludes killed providers', () => {
    const pol = {
      version: 1,
      extraUsage: false,
      killed: { codex: true },
      models: {},
      order: policy.ALL_ORDER.slice(),
    };
    const c = policy.cascade(pol);
    assert.deepEqual(c, ['anthropic', 'muse', 'grok', 'antigravity', 'opencode']);
  });

  await t.test('nextLive() walks to next unkilled provider in order', () => {
    const pol = {
      version: 1,
      extraUsage: false,
      killed: { grok: true },
      models: {},
      order: policy.ALL_ORDER.slice(),
    };
    assert.equal(policy.nextLive('anthropic', pol), 'codex');
    assert.equal(policy.nextLive('codex', pol), 'anthropic');
  });
});
