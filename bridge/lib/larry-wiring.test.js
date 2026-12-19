'use strict';
// Static checks on bridge.js: the ways a message can reach Fieldagent are exactly
// two, each with a fixed source, and nothing else can run him.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
const larryLib = fs.readFileSync(path.join(__dirname, 'fieldagent.js'), 'utf8');

test('fieldagent.ask is called from exactly two places: the tab (source lenny) and card_send (source carl)', () => {
  const calls = [...src.matchAll(/fieldagent\.ask\(\{[^}]*\}\)/g)].map((m) => m[0]);
  assert.equal(calls.length, 2, calls.join(' | '));
  assert.ok(calls.some((c) => /source: 'lenny'/.test(c) && /msg\.text/.test(c)));
  assert.ok(calls.some((c) => /source: 'carl'/.test(c)));
  // the caller's frame never supplies a source, a folder, a model or a persona
  assert.doesNotMatch(src, /fieldagent\.ask\(\{[^}]*msg\.(source|cwd|model|system|env|provider)/);
});

test('Fieldagent\'s cwd comes from the fixed lane resolver, and bridge.js never passes a caller folder to him', () => {
  assert.match(src, /root: laneCwd\('work', 'fieldagent'\)/);
  assert.doesNotMatch(larryLib, /msg\.cwd|req\.cwd|opts\.cwd/);
  assert.match(larryLib, /cwd: root,\s+\/\/ fixed; never from a caller/);
  assert.match(larryLib, /profile: 'fieldagent'/);
});

test('the only Fieldagent doors are the seven tab verbs; none of them edits his folder, hook or settings', () => {
  const cases = [...src.matchAll(/case 'fieldagent\.([a-z]+)'/g)].map((m) => m[1]).sort();
  // unstick (1.9.90, Stuck?) stops his run and clears the shared turn lock in logs/ — nothing else.
  // image (2026-10-29) only READS a jpg/png under his out/photos/ so the tab can show the pictures he sent.
  assert.deepEqual(cases, ['history', 'image', 'reset', 'send', 'status', 'stop', 'unstick']);
  assert.doesNotMatch(larryLib, /writeFileSync\([^)]*(guard|settings\.json|CLAUDE\.md|hooks)/);
});

test('card_send and fleet_stop on Fieldagent\'s card key go through fieldagent, not the phone-card runner', () => {
  assert.match(src, /if \(key === larryLib\.KEY\) return larryTell\(\{ text, waitMs \}\);/);
  assert.match(src, /if \(key === larryLib\.KEY\) return \{ \.\.\.fieldagent\.stop\(\), key \};/);
});
