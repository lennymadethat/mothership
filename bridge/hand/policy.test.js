const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

/* hand/policy.json is read by hand.exe at arm time; this test is the CI
 * guard on it. Lenny's Q4 picks (2026-10-02) are pinned here so no edit can
 * quietly move them: stop = Ctrl+Alt+Pause, grant = Ctrl+Alt+Y, excluded =
 * none. Ctrl+Alt+G is taken by another app on Workstation and must never come back. */

const policy = JSON.parse(fs.readFileSync(path.join(__dirname, 'policy.json'), 'utf8'));

test('policy.json parses and carries a version', () => {
  assert.equal(typeof policy, 'object');
  assert.equal(policy.version, 1);
});

test('stop key is Ctrl+Alt+Pause (vk 19)', () => {
  const k = policy.keys.stop;
  assert.deepEqual(k.mods, ['ctrl', 'alt']);
  assert.equal(k.key, 'Pause');
  assert.equal(k.vk, 19);
});

test('grant key is Ctrl+Alt+Y (vk 89) — never Ctrl+Alt+G', () => {
  const k = policy.keys.grant;
  assert.deepEqual(k.mods, ['ctrl', 'alt']);
  assert.equal(k.key, 'Y');
  assert.equal(k.vk, 89);
  for (const name of Object.keys(policy.keys)) {
    const x = policy.keys[name];
    const combo = `${x.mods.join('+')}+${x.key}`.toLowerCase();
    assert.notEqual(combo, 'ctrl+alt+g', `${name} must not be Ctrl+Alt+G (taken on Workstation)`);
    assert.notEqual(x.vk, 71, `${name} must not be vk 71 (G) with Ctrl+Alt`);
  }
  assert.notEqual(policy.keys.stop.vk, policy.keys.grant.vk, 'stop and grant are different keys');
});

test('excluded paths and title keywords are EMPTY on purpose', () => {
  // Lenny, 2026-10-02: "I disagree with the list" — no exclusion list at all.
  // The tiers and the refuse-by-name rules still apply in every window; the
  // excluded block stays (empty) so the exe keeps the code path, and entries
  // go in only on his word. A non-empty list here is a change he did not make.
  assert.ok(policy.excluded && typeof policy.excluded === 'object');
  assert.deepEqual(policy.excluded.paths, []);
  assert.deepEqual(policy.excluded.titleKeywords, []);
});

test('tiers are well-formed: read and click list image paths, full is the default', () => {
  assert.deepEqual(Object.keys(policy.tiers).sort(), ['click', 'full', 'read']);
  for (const tier of ['read', 'click']) {
    const t = policy.tiers[tier];
    assert.ok(Array.isArray(t.paths) && t.paths.length > 0, `${tier} has paths`);
    for (const p of t.paths) {
      assert.equal(typeof p, 'string');
      assert.ok(p.startsWith('\\'), `${tier} path "${p}" is an image-path substring starting at a separator`);
      assert.ok(!/[*?]/.test(p), `${tier} path "${p}" is a plain substring, not a glob`);
    }
    assert.equal(typeof t.note, 'string');
  }
  assert.equal(policy.tiers.full.paths, undefined, 'full is everything else — it has no list');
  // No image is in two tiers.
  const lower = (a) => a.map((x) => x.toLowerCase());
  const both = lower(policy.tiers.read.paths).filter((x) => lower(policy.tiers.click.paths).includes(x));
  assert.deepEqual(both, []);
  // The ones the plan names by hand are where the plan put them.
  assert.ok(policy.tiers.read.paths.includes('\\AnthropicClaude\\claude.exe'));
  assert.ok(policy.tiers.read.paths.includes('\\chrome.exe'));
  assert.ok(policy.tiers.click.paths.includes('\\WindowsTerminal.exe'));
  assert.ok(policy.tiers.click.paths.includes('\\Code.exe'));
});

test('refuseByName is a non-empty list of named refusals', () => {
  assert.ok(Array.isArray(policy.refuseByName) && policy.refuseByName.length >= 5);
  for (const r of policy.refuseByName) assert.ok(typeof r === 'string' && r.trim().length > 5);
  const all = policy.refuseByName.join(' | ');
  assert.match(all, /password/i);
  assert.match(all, /resiz/i);
  assert.match(all, /did not open/i);
});

test('screenshot block is sane: 1280x720 at 1.5x of a 1920x1080 monitor', () => {
  const s = policy.screenshot;
  assert.equal(s.width, 1280);
  assert.equal(s.height, 720);
  assert.equal(s.scale, 1.5);
  assert.equal(s.width * s.scale, 1920);
  assert.equal(s.height * s.scale, 1080);
  assert.ok(Number.isInteger(s.monitors) && s.monitors >= 1);
  const v = s.virtualScreen;
  for (const k of ['left', 'top', 'width', 'height']) assert.equal(typeof v[k], 'number', k);
  assert.ok(v.width > 0 && v.height > 0);
});
