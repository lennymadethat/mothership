'use strict';
// lib/claude.js run({profile:'fieldagent'}): the REAL arg/env builder, with spawn
// spied so no CLI starts. Fieldagent is run as his own Telegram listener runs him:
// no browser MCP config, no persona file, --max-turns, the caller's env only.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const CLAUDE_PATH = require.resolve('./claude');
const SPAWN_CLI_PATH = require.resolve('./spawn-cli');

function load() {
  const calls = [];
  const realSpawn = cp.spawn;
  const realExecSync = cp.execSync;
  cp.spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 424242; child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('data', (d) => { child.stdinText = (child.stdinText || '') + d; });
    calls.push({ cmd, args, opts, child });
    return child;
  };
  cp.execSync = (c) => (/^where claude/.test(String(c)) ? 'C:\\fake\\claude.exe\r\n' : '');
  delete require.cache[CLAUDE_PATH]; delete require.cache[SPAWN_CLI_PATH];
  const claude = require('./claude');
  return { claude, calls, restore: () => { cp.spawn = realSpawn; cp.execSync = realExecSync; delete require.cache[CLAUDE_PATH]; delete require.cache[SPAWN_CLI_PATH]; } };
}

test('profile fieldagent: no --mcp-config, no --append-system-prompt-file, --max-turns 40, the CALLER\'s env (no ANTHROPIC_API_KEY), fixed cwd', () => {
  const { claude, calls, restore } = load();
  try {
    claude.run({ key: 'work-fieldagent', prompt: 'hi', cwd: 'X:\\work-agent', profile: 'fieldagent', maxTurns: 40, resumeSessionId: 'abcd1234-5678',
      env: { PATH: 'p', W2_CHAT: '1', ANTHROPIC_API_KEY: 'sk-testfixture-should-go' }, onEvent: () => {} });
    const c = calls[0];
    assert.equal(c.opts.cwd, 'X:\\work-agent');
    assert.ok(!c.args.includes('--mcp-config'), 'the bridge\'s browser MCP servers are not Fieldagent\'s');
    assert.ok(!c.args.includes('--append-system-prompt-file'));
    assert.deepEqual(c.args.slice(c.args.indexOf('--max-turns')), ['--max-turns', '40']);
    assert.ok(c.args.includes('--resume'));
    assert.deepEqual(Object.keys(c.opts.env).sort(), ['PATH', 'W2_CHAT']);
    assert.equal(c.opts.env.W2_CHAT, '1');
  } finally { restore(); }
});

test('without the profile, run() is unchanged: MCP config, headless append file and the bridge env are still used', () => {
  const { claude, calls, restore } = load();
  try {
    process.env.MS_TEST_MARKER = '1';
    claude.run({ key: 'k1', prompt: 'hi', cwd: 'X:\\somewhere', onEvent: () => {} });
    const c = calls[0];
    assert.ok(c.args.includes('--append-system-prompt-file'));
    assert.ok(!c.args.includes('--max-turns'));
    assert.equal(c.opts.env.MS_TEST_MARKER, '1');
  } finally { delete process.env.MS_TEST_MARKER; restore(); }
});

test('an unknown profile is refused; a maxTurns that is not a small integer is ignored', () => {
  const { claude, calls, restore } = load();
  try {
    assert.throws(() => claude.run({ key: 'k2', prompt: 'x', profile: 'root', onEvent: () => {} }), /invalid profile/);
    claude.run({ key: 'k3', prompt: 'x', profile: 'fieldagent', maxTurns: 'lots', env: {}, onEvent: () => {} });
    assert.ok(!calls.at(-1).args.includes('--max-turns'));
  } finally { restore(); }
});
