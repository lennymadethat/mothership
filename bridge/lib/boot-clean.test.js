'use strict';
// S3 (assessment 2026-09-23): boot clears _bgFollowUp, wrapState:'wrapping' and
// rolling:true on every card, alongside the _hangKill / _active* markers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { cleanBootMarkers, INTERRUPTED } = require('./boot-clean');

test('S3: every live-process-only marker is cleared on every card', () => {
  const sessions = {
    a: { name: 'A', _bgFollowUp: true, wrapState: 'wrapping', rolling: true, _hangKill: true },
    b: { name: 'B', _bgFollowUp: true },
    c: { name: 'C', wrapState: 'wrapping', wrapError: null },
    d: { name: 'D', rolling: true },
    e: { name: 'E', _activePrompt: 'hi', _activeProvider: 'grok', _activeRunId: 'r1', _hangRetried: true, _hangEscalated: true },
  };
  const n = cleanBootMarkers(sessions);
  assert.equal(n, 5);
  for (const s of Object.values(sessions)) {
    assert.ok(!s._bgFollowUp, `${s.name} _bgFollowUp cleared`);
    assert.notEqual(s.wrapState, 'wrapping', `${s.name} not left wrapping`);
    assert.ok(!s.rolling, `${s.name} rolling cleared`);
    assert.ok(!s._hangKill && !s._hangRetried && !s._hangEscalated, `${s.name} hang flags cleared`);
    assert.equal(s._activePrompt ?? null, null);
    assert.equal(s._activeProvider ?? null, null);
    assert.equal(s._activeRunId ?? null, null);
  }
  // an interrupted wrap is reported honestly, not as done
  assert.equal(sessions.a.wrapState, 'error');
  assert.equal(sessions.c.wrapError, INTERRUPTED);
});

test('R3: a background close-out still "running" at boot died with the process — marked failed, never left running', () => {
  const sessions = {
    a: { name: 'A', part: 4, closeout: { state: 'running', part: 3, startedAt: 1, at: null, reason: null, error: null } },
  };
  assert.equal(cleanBootMarkers(sessions), 1);
  assert.equal(sessions.a.closeout.state, 'error');
  assert.equal(sessions.a.closeout.part, 3, 'the closed part is still named');
  assert.equal(sessions.a.closeout.error, INTERRUPTED);
  assert.equal(sessions.a.part, 4, 'the roll stands');
});

test('S3: finished wraps and clean cards are left alone (fields never dropped)', () => {
  const sessions = {
    done: { name: 'done', wrapState: 'done', wrapError: null, rolling: false, part: 3, closeout: { state: 'done', part: 2 } },
    closeoutFailed: { name: 'cf', closeout: { state: 'error', part: 2, error: 'timed out' } },
    err: { name: 'err', wrapState: 'error', wrapError: 'save could not be proven' },
    plain: { name: 'plain' },
    junk: null,
  };
  const snap = JSON.stringify(sessions);
  assert.equal(cleanBootMarkers(sessions), 0);
  assert.equal(JSON.stringify(sessions), snap, 'nothing changed');
});

test('S3: bridge.js boot path calls the extracted cleaner', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  assert.match(src, /require\('\.\/lib\/boot-clean'\)/);
  assert.match(src, /bootClean\.cleanBootMarkers\(sessions\)/);
});
