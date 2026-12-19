// H1 (slice 6): `claude --version` is read once at boot (async execFile, 5 s
// timeout) and cached; claudeVersion() — what hello / client.hello call via
// info() — never spawns anything.
//
// Red on the old code: the old claudeVersion() was
//   execSync(`"${resolveClaude()}" --version`)
// on EVERY call, so the "never spawns" test sees an execSync --version call,
// and primeClaudeVersion did not exist.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const CLAUDE_PATH = require.resolve('./claude');

// Install spies on child_process BEFORE lib/claude.js is required (it
// destructures execSync at load), and load a fresh copy of the module.
function loadWithSpies({ onExecFile } = {}) {
  const calls = { execSync: [], execFile: [] };
  const realExecSync = cp.execSync;
  const realExecFile = cp.execFile;
  cp.execSync = (cmd, opts) => {
    calls.execSync.push(String(cmd));
    if (/^where claude/.test(String(cmd))) return 'C:\\fake\\bin\\claude.exe\r\n';
    return '9.9.9 (from execSync)\n';
  };
  cp.execFile = (file, args, opts, cb) => {
    calls.execFile.push({ file, args, opts });
    if (onExecFile) onExecFile({ file, args, opts, cb });
    else setImmediate(() => cb(null, '2.1.99 (Claude Code)\n', ''));
    return { pid: 1234 };
  };
  delete require.cache[CLAUDE_PATH];
  const claude = require('./claude');
  const restore = () => { cp.execSync = realExecSync; cp.execFile = realExecFile; delete require.cache[CLAUDE_PATH]; };
  return { claude, calls, restore };
}

const versionSpawns = (calls) =>
  calls.execSync.filter((c) => /--version/.test(c)).length
  + calls.execFile.filter((c) => (c.args || []).join(' ').includes('--version')).length;

test('H1: claudeVersion() (the hello path) never spawns — not before prime, not after', async () => {
  const { claude, calls, restore } = loadWithSpies();
  try {
    for (let i = 0; i < 5; i++) claude.claudeVersion();
    assert.equal(versionSpawns(calls), 0, 'a hello before boot prime must not spawn claude --version');
    await claude.primeClaudeVersion();
    const afterPrime = versionSpawns(calls);
    for (let i = 0; i < 20; i++) assert.equal(claude.claudeVersion(), '2.1.99 (Claude Code)');
    assert.equal(versionSpawns(calls), afterPrime, '20 hellos after boot spawned nothing more');
    assert.equal(calls.execSync.filter((c) => /--version/.test(c)).length, 0, 'no execSync --version anywhere');
  } finally { restore(); }
});

test('H1: boot prime is ONE async execFile(claude, [--version]) with a 5 s timeout, cached', async () => {
  const { claude, calls, restore } = loadWithSpies();
  try {
    const p1 = claude.primeClaudeVersion();
    const p2 = claude.primeClaudeVersion();
    assert.equal(p1, p2, 'a second prime reuses the first');
    assert.ok(p1 && typeof p1.then === 'function', 'prime is async (returns a promise)');
    const v = await p1;
    assert.equal(v, '2.1.99 (Claude Code)');
    assert.equal(calls.execFile.length, 1, 'exactly one spawn');
    const c = calls.execFile[0];
    assert.equal(c.file, 'C:\\fake\\bin\\claude.exe');
    assert.deepEqual(c.args, ['--version']);
    assert.equal(c.opts.timeout, 5000, '5 s timeout');
    assert.equal(c.opts.windowsHide, true);
  } finally { restore(); }
});

test('H1: a prime that times out caches null and never retries on hello', async () => {
  const { claude, calls, restore } = loadWithSpies({
    onExecFile: ({ cb }) => setImmediate(() => { const e = new Error('timed out'); e.killed = true; cb(e, '', ''); }),
  });
  try {
    assert.equal(await claude.primeClaudeVersion(), null);
    assert.equal(claude.claudeVersion(), null);
    claude.claudeVersion();
    assert.equal(calls.execFile.length, 1);
    assert.equal(versionSpawns(calls), 1);
  } finally { restore(); }
});

test('H1: prime never blocks — execFile is called, the callback lands later', async () => {
  let pending = null;
  const { claude, restore } = loadWithSpies({ onExecFile: ({ cb }) => { pending = cb; } });
  try {
    let settled = false;
    const p = claude.primeClaudeVersion().then(() => { settled = true; });
    assert.equal(settled, false);
    assert.equal(claude.claudeVersion(), null, 'hello during the prime reads the (empty) cache');
    pending(null, '2.2.0 (Claude Code)\n', '');
    await p;
    assert.equal(claude.claudeVersion(), '2.2.0 (Claude Code)');
  } finally { restore(); }
});

test('H1: source — no execSync --version in claude.js; bridge primes once at boot before connect', () => {
  const claudeSrc = fs.readFileSync(path.join(__dirname, 'claude.js'), 'utf8');
  assert.equal(/execSync\([^)]*--version/.test(claudeSrc), false, 'claude.js must not execSync --version');
  const bridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  const prime = bridgeSrc.indexOf('claude.primeClaudeVersion()');
  assert.ok(prime > 0, 'bridge.js primes the version');
  assert.ok(/primeClaudeVersion\(\)[\s\S]{0,200}\.finally\(\(\) => connect\(\)\)/.test(bridgeSrc), 'first connect waits for the prime');
  assert.equal((bridgeSrc.match(/primeClaudeVersion\(/g) || []).length, 1, 'primed exactly once');
  const runners = fs.readFileSync(path.join(__dirname, 'runners', 'index.js'), 'utf8');
  assert.ok(/primeClaudeVersion/.test(runners), 'runners registry exposes primeClaudeVersion');
});
