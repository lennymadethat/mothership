'use strict';
// S4 (assessment 2026-09-23): activeRunCount() counts every running key
// namespace (session, carl:, agents:, agent lane) and bridgeIdle() is false
// while any of them runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { countActiveRuns, activeRunKeys } = require('./run-count');

// A fake run map: key -> which source holds it. Mirrors what bridge.js feeds in.
function fake({ sessions = {}, runs = [], inFlight = [], slotHeld = [], bg = [] } = {}) {
  const runSet = new Set(runs);
  const isSessionBusy = (k) => runSet.has(k) || slotHeld.includes(k) || bg.includes(k);
  return { sessionKeys: Object.keys(sessions), isSessionBusy, runnerKeys: [...runSet], inFlightKeys: inFlight };
}
const bridgeIdle = (opts) => countActiveRuns(opts) === 0;

test('S4: a carl: ask alone makes the bridge busy', () => {
  const opts = fake({ sessions: { 'session-a': {} }, runs: ['carl:abc'] });
  assert.equal(countActiveRuns(opts), 1);
  assert.equal(bridgeIdle(opts), false);
});

test('S4: a agents: agent turn alone makes the bridge busy (running, or held before spawn)', () => {
  assert.equal(countActiveRuns(fake({ runs: ['agents:engine'] })), 1);
  assert.equal(countActiveRuns(fake({ inFlight: ['agents:vera'] })), 1);
  assert.equal(bridgeIdle(fake({ inFlight: ['agents:vera'] })), false);
});

test('S4: every namespace counts, each key once', () => {
  const opts = fake({
    sessions: { 'session-a': {}, 'session-b': {}, 'session-c': {}, 'session-idle': {} },
    runs: ['session-a', 'carl:1', 'carl:2', 'agents:engine', 'session-a::second', 'assist:x'],
    inFlight: ['agents:engine', 'agents:vera'], // engine is both held + running -> once
    slotHeld: ['session-b'],
    bg: ['session-c'],
  });
  const keys = activeRunKeys(opts);
  assert.deepEqual([...keys].sort(), [
    'assist:x', 'carl:1', 'carl:2', 'agents:engine', 'agents:vera',
    'session-a', 'session-a::second', 'session-b', 'session-c',
  ]);
  assert.equal(countActiveRuns(opts), 9);
});

test('S4: nothing running -> idle', () => {
  const opts = fake({ sessions: { 'session-a': {}, 'session-b': {} } });
  assert.equal(countActiveRuns(opts), 0);
  assert.equal(bridgeIdle(opts), true);
  assert.equal(countActiveRuns(), 0);
});

test('S4: bridge.js activeRunCount feeds runner keys + agentInFlight into the counter', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  const body = src.slice(src.indexOf('function activeRunCount()'), src.indexOf('function bridgeIdle()'));
  assert.match(body, /runCount\.countActiveRuns\(/);
  assert.match(body, /runnerKeys:\s*claude\.busyKeys\(\)/);
  assert.match(body, /inFlightKeys:\s*agentInFlight\.keys\(\)/);
  assert.match(src, /function bridgeIdle\(\) \{ return activeRunCount\(\) === 0; \}/);
});

test('S4: every runner in the registry exposes busyKeys over its own run map', () => {
  const dir = path.join(__dirname, 'runners');
  for (const f of ['../claude.js', 'agy-cli.js', 'codex-cli.js', 'gemini.js', 'grok-cli.js', 'openai.js', 'opencode.js', 'forever.js']) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.match(src, /function busyKeys\(\)/, `${f} defines busyKeys`);
    assert.match(src.slice(src.lastIndexOf('module.exports')), /busyKeys/, `${f} exports busyKeys`);
  }
  const idx = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
  assert.match(idx, /function busyKeys\(\)/);
  assert.match(idx, /\[\.\.\.RUNNERS, foreverRunner\]/);
});
