'use strict';
// M1 (slice 4): a hand-picked metered helm (openai, gemini) is refused by
// name in runners/index.js run() when provider-policy.extraUsage is false —
// ONE gate for every caller, not only cascade() (cascade only filters the
// AUTO chain; a direct hand-picked run() call skipped it entirely before
// this fix). Stubs the policy file both ways; never spawns a real runner —
// openai.js/gemini.js .run are monkey-patched to spies so an "allowed" call
// never actually reaches the network.
//
// Scratch policy file lives under the OS temp folder (never bridge/data).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// PROVIDER_POLICY_PATH is read into a module-level const at require time, so
// it must be set before provider-policy.js (or anything that requires it,
// including runners/index.js) is first required anywhere in this process.
const POLICY_PATH = path.join(os.tmpdir(), `metered-gate-test-${process.pid}-${Date.now()}.json`);
process.env.PROVIDER_POLICY_PATH = POLICY_PATH;

function writePolicy(extraUsage) {
  fs.writeFileSync(POLICY_PATH, JSON.stringify({
    version: 1, extraUsage: !!extraUsage, killed: {}, models: {}, efforts: {}, order: [],
  }, null, 2) + '\n', 'utf8');
}

test.before(() => writePolicy(false));
test.after(() => { try { fs.unlinkSync(POLICY_PATH); } catch {} });

const runners = require('./index');
const openaiRunner = require('./openai');
const geminiRunner = require('./gemini');

function stubRunnerRun(mod, name) {
  const original = mod.run;
  const calls = [];
  mod.run = (args) => { calls.push(args); return `stub-run-${name}`; };
  return { calls, restore: () => { mod.run = original; } };
}

test('run() throws by name for a hand-picked openai helm when extraUsage is false', () => {
  writePolicy(false);
  const stub = stubRunnerRun(openaiRunner, 'openai');
  try {
    assert.throws(
      () => runners.run({ provider: 'openai', key: 'k1', prompt: 'hi' }),
      (err) => {
        assert.match(err.message, /openai/i);
        assert.equal(err.code, 'METERED_BLOCKED');
        assert.equal(err.provider, 'openai');
        return true;
      },
    );
    assert.equal(stub.calls.length, 0, 'the real openai runner must never be invoked when refused');
  } finally {
    stub.restore();
  }
});

test('run() throws by name for a hand-picked gemini helm when extraUsage is false', () => {
  writePolicy(false);
  const stub = stubRunnerRun(geminiRunner, 'gemini');
  try {
    assert.throws(
      () => runners.run({ provider: 'gemini', key: 'k2', prompt: 'hi' }),
      (err) => {
        assert.match(err.message, /google|gemini/i);
        assert.equal(err.code, 'METERED_BLOCKED');
        assert.equal(err.provider, 'gemini');
        return true;
      },
    );
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test('run() lets a hand-picked openai helm through once extraUsage is true', () => {
  writePolicy(true);
  const stub = stubRunnerRun(openaiRunner, 'openai');
  try {
    const runId = runners.run({ provider: 'openai', key: 'k3', prompt: 'hi' });
    assert.equal(runId, 'stub-run-openai');
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].provider, 'openai');
  } finally {
    stub.restore();
    writePolicy(false);
  }
});

test('run() lets a hand-picked gemini helm through once extraUsage is true', () => {
  writePolicy(true);
  const stub = stubRunnerRun(geminiRunner, 'gemini');
  try {
    const runId = runners.run({ provider: 'gemini', key: 'k4', prompt: 'hi' });
    assert.equal(runId, 'stub-run-gemini');
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].provider, 'gemini');
  } finally {
    stub.restore();
    writePolicy(false);
  }
});

test('a non-metered provider (anthropic) is never gated by extraUsage', () => {
  writePolicy(false);
  assert.doesNotThrow(() => runners.assertMeteredAllowed(runners.PROVIDERS.anthropic));
});

test('assertMeteredAllowed is the exact seam run() calls — false blocks, true allows', () => {
  writePolicy(false);
  assert.throws(() => runners.assertMeteredAllowed(runners.PROVIDERS.openai));
  assert.throws(() => runners.assertMeteredAllowed(runners.PROVIDERS.gemini));
  writePolicy(true);
  assert.doesNotThrow(() => runners.assertMeteredAllowed(runners.PROVIDERS.openai));
  assert.doesNotThrow(() => runners.assertMeteredAllowed(runners.PROVIDERS.gemini));
  writePolicy(false);
});
