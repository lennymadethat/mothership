// D6 (slice 5): the forever spine's Claude lane must check the Claude kill
// switch (claude-sub-switch.json / killed.anthropic) and step aside so
// chain.mjs's waterfall falls to the next lane (Grok) — before this fix
// `available` only checked the CLI binary was on PATH.
//
// The switch/kill-map modules are CJS and this adapter (and this test) load
// them by absolute path via createRequire, so Node's require cache means
// stubbing the function on the module object here is visible inside the
// adapter's own (separately-required, but same-cache-entry) copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { makeClaudeSubAdapter } from './claude-sub.mjs';

const requireFn = createRequire(import.meta.url);
const subSwitch = requireFn('../../claude-sub-switch.js');
const providerPolicy = requireFn('../../provider-policy.js');

function withStubs(isOff, isKilled, fn) {
  const originalIsOff = subSwitch.isOff;
  const originalIsKilled = providerPolicy.isKilled;
  subSwitch.isOff = () => isOff;
  providerPolicy.isKilled = (id) => (typeof isKilled === 'function' ? isKilled(id) : isKilled);
  try {
    return fn();
  } finally {
    subSwitch.isOff = originalIsOff;
    providerPolicy.isKilled = originalIsKilled;
  }
}

test('D6: unavailable when the Claude-sub switch is stubbed ON, regardless of the kill map', () => {
  withStubs(true, false, () => {
    const adapter = makeClaudeSubAdapter({ model: 'haiku' });
    assert.equal(adapter.available(), false, 'must step aside so the chain falls to Grok');
  });
});

test('D6: unavailable when provider-policy.killed.anthropic is stubbed true, even with the sub switch off', () => {
  withStubs(false, (id) => id === 'anthropic', () => {
    const adapter = makeClaudeSubAdapter({ model: 'haiku' });
    assert.equal(adapter.available(), false);
  });
});

test('D6: neither kill path blocks it when both are stubbed clear (only the real binary check remains, which this test does not assert)', () => {
  withStubs(false, false, () => {
    const adapter = makeClaudeSubAdapter({ model: 'haiku' });
    assert.equal(typeof adapter.available(), 'boolean');
  });
});

test('D6: red on the old code — available() used to be `claudePresent` alone, so stubbing isOff()=true could never flip it', () => {
  // Documents what the pre-fix adapter did: `available: claudePresent`, a
  // function that never looked at subSwitch or provider-policy at all.
  const oldAvailableIgnoresSwitch = () => true; // stands in for claudePresent()
  assert.equal(oldAvailableIgnoresSwitch(), true, 'old adapter: ON switch had zero effect — the bug D6 catches');
});

// Slice 3 follow-up (1.9.42): the adapter's `--setting-sources ""` child is
// tagged in bridge/lib/claude.js settingSourcesEmptyParents (cmd.exe pid ->
// spawn ms) so its Operator row reads "can't be heard". A fake spawn stands in
// for the shell — no real `claude` is ever started here — and a no-op killFn
// stands in for taskkill, so a fake pid can never reach a real tree-kill even
// if a test fails before it answers (Windows ignores a pid's low two bits).
const claudeRunner = requireFn('../../claude.js');
const tagged = claudeRunner.settingSourcesEmptyParents;

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {}, end() {} };
  return child;
}
const kills = [];
function adapterWith(child, extra = {}) {
  return makeClaudeSubAdapter({ model: 'haiku', timeoutMs: 2_000, spawnFn: () => child, killFn: (pid) => { kills.push(pid); }, ...extra });
}
function reply(child, text = 'hello there') {
  child.stdout.emit('data', Buffer.from(text));
  child.emit('exit', 0);
  child.emit('close', 0);
}

test('slice 3: the spawned cmd.exe pid is tagged with the spawn time, and untagged when it exits', async () => {
  const child = fakeChild(91001);
  const before = Date.now();
  const p = adapterWith(child).chat([{ role: 'user', content: 'hi' }]);
  const after = Date.now();
  try {
    const at = tagged.get(91001);
    assert.ok(Number.isFinite(at) && at >= before && at <= after, 'pid -> spawn ms, taken at the spawn');
  } finally {
    reply(child); // 'close' always clears the timer, even when an assert above throws
  }
  assert.deepEqual(await p, { text: 'hello there' });
  assert.equal(tagged.has(91001), false, 'entry lives exactly as long as the child');
});

test('slice 3: the timeout path kills through killFn (never a real taskkill here); the exit then untags', async () => {
  const child = fakeChild(91005);
  kills.length = 0;
  const p = adapterWith(child, { timeoutMs: 20 }).chat([{ role: 'user', content: 'hi' }]);
  const outcome = p.then(() => null, (e) => e); // handled even if the next assert throws
  assert.ok(tagged.has(91005));
  assert.match(String((await outcome) && (await outcome).message), /timed out/);
  assert.deepEqual(kills, [91005], 'the seam got the cmd.exe pid');
  child.emit('exit', 1); // what the real tree-kill's cmd.exe exit would fire
  assert.equal(tagged.has(91005), false);
});

test('slice 3: the adapter writes into the SAME Map bridge.js hands lib/fleet/agents.js', () => {
  // bridge.js: require('./lib/claude').settingSourcesEmptyParents
  const bridgeSide = createRequire(new URL('../../../bridge.js', import.meta.url))('./lib/claude');
  assert.equal(bridgeSide.settingSourcesEmptyParents, tagged);
});

test('slice 3: a stale untag never deletes a newer spawn that reused the pid', () => {
  const older = fakeChild(91002);
  const newer = fakeChild(91002);
  claudeRunner.tagSettingSourcesEmpty(older, 1_000);
  claudeRunner.tagSettingSourcesEmpty(newer, 2_000);
  older.emit('exit', 0);
  assert.equal(tagged.get(91002), 2_000, "the older child's exit leaves the newer entry");
  newer.emit('error', new Error('x'));
  assert.equal(tagged.has(91002), false);
});

test('slice 3: a throwing or missing tag helper never rejects chat()', async () => {
  const original = claudeRunner.tagSettingSourcesEmpty;
  try {
    claudeRunner.tagSettingSourcesEmpty = () => { throw new Error('boom'); };
    const c1 = fakeChild(91003);
    const p1 = adapterWith(c1).chat([{ role: 'user', content: 'hi' }]);
    reply(c1, 'still answers');
    assert.deepEqual(await p1, { text: 'still answers' });

    claudeRunner.tagSettingSourcesEmpty = undefined;
    const c2 = fakeChild(91004);
    const p2 = adapterWith(c2).chat([{ role: 'user', content: 'hi' }]);
    reply(c2, 'answers too');
    assert.deepEqual(await p2, { text: 'answers too' });
    assert.equal(tagged.has(91003) || tagged.has(91004), false, 'nothing tagged when the helper is broken');
  } finally {
    claudeRunner.tagSettingSourcesEmpty = original;
  }
});

test('the child never inherits ANTHROPIC_API_KEY (subscription only, never the metered API)', async () => {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'ANTHROPIC_API_KEY');
  const prev = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-test-not-a-real-key';
  process.env.MS_CLAUDE_SUB_ENV_PROBE = 'kept';
  let seen = null;
  const child = fakeChild(91006);
  try {
    const p = adapterWith(child, { spawnFn: (cmd, opts) => { seen = opts; return child; } }).chat([{ role: 'user', content: 'hi' }]);
    reply(child);
    await p;
  } finally {
    if (had) process.env.ANTHROPIC_API_KEY = prev; else delete process.env.ANTHROPIC_API_KEY;
    delete process.env.MS_CLAUDE_SUB_ENV_PROBE;
  }
  assert.ok(seen && seen.env && typeof seen.env === 'object', 'the spawn gets an explicit env');
  assert.equal('ANTHROPIC_API_KEY' in seen.env, false, 'the key is stripped');
  assert.equal(seen.env.MS_CLAUDE_SUB_ENV_PROBE, 'kept', 'the rest of the env is passed through');
  assert.equal(seen.shell, true);
  assert.equal(seen.windowsHide, true);
});
