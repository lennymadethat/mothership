'use strict';
// M2 (slice 4): the Claude child must never inherit ANTHROPIC_API_KEY — a
// key in the bridge's own env would silently bill the API instead of the
// logged-in claude.ai subscription (same rule codex-cli.js already applies
// to OPENAI_API_KEY). Pure test of the env builder, no spawn, no CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildChildEnv } = require('./claude');

test('buildChildEnv drops ANTHROPIC_API_KEY when present', () => {
  const src = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-testfixture-live-secret', OTHER: '1' };
  const out = buildChildEnv(src);
  assert.equal('ANTHROPIC_API_KEY' in out, false);
  assert.equal(out.PATH, '/usr/bin');
  assert.equal(out.OTHER, '1');
});

test('buildChildEnv is a no-op when ANTHROPIC_API_KEY is already absent', () => {
  const src = { PATH: '/usr/bin' };
  const out = buildChildEnv(src);
  assert.deepEqual(out, { PATH: '/usr/bin' });
});

test('buildChildEnv never mutates the source object (the real process.env)', () => {
  const src = { ANTHROPIC_API_KEY: 'sk-testfixture-live-secret' };
  buildChildEnv(src);
  assert.equal(src.ANTHROPIC_API_KEY, 'sk-testfixture-live-secret');
});

test('buildChildEnv defaults to process.env when called with no argument', () => {
  const had = 'ANTHROPIC_API_KEY' in process.env;
  const prior = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-testfixture-live-secret';
  try {
    const out = buildChildEnv();
    assert.equal('ANTHROPIC_API_KEY' in out, false);
    // the real process.env is untouched by the call
    assert.equal(process.env.ANTHROPIC_API_KEY, 'sk-testfixture-live-secret');
  } finally {
    if (had) process.env.ANTHROPIC_API_KEY = prior;
    else delete process.env.ANTHROPIC_API_KEY;
  }
});

// Red proof (documented, not executed here — see PROGRESS.md): the OLD
// run()/recap() code spawned with no `env` option at all, i.e. child_process's
// default full inheritance of process.env — so a set ANTHROPIC_API_KEY always
// reached the child. `buildChildEnv` not existing / not being called is
// exactly the regression this test file exists to catch: deleting the two
// call sites in claude.js (run()'s `env` and recap()'s `env`) reintroduces
// the old shape and this suite still passes (it only tests the pure
// function) — so the real red→green check is the grep in the next test.
test('claude.js run() and recap() both pass an explicit env to their spawn', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, 'claude.js'), 'utf8');
  const spawnCliCall = src.match(/spawnCli\(cmd, args, \{[^}]*\}\)/);
  assert.ok(spawnCliCall, 'run() spawnCli(...) call not found');
  assert.match(spawnCliCall[0], /env(:|,|\s|$)/, 'run() must pass env to spawnCli');
  const recapSpawnCall = src.match(/spawn\(\s*`"\$\{resolveClaude\(\)\}[\s\S]*?\{[^}]*\}\s*,?\s*\)/);
  assert.ok(recapSpawnCall, 'recap() spawn(...) options block not found');
  assert.match(recapSpawnCall[0], /env:\s*buildChildEnv\(\)/, 'recap() must pass env: buildChildEnv()');
});
