'use strict';
// muse-cli run()'s done event against a fake child (no real muse spawn).
// The bridge's turn pipeline reads ev.ok off the done event (lib/claude.js
// sets it; every runner must). A successful muse turn MUST carry ok:true —
// without it the turn log records ok=false and failover treats a good reply
// as a failure (observed live 2026-10-13, [turn] item2check muse ok=false
// with the correct text delivered).
// NOTE: the spawn stub is installed before the runner (and its spawn-cli
// helper) is first required — that helper captures spawn at load time.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const cp = require('child_process');

const SID = '01a13370-0000-7000-8000-000000000001';
const line = (payload_type, payload) => JSON.stringify({ stream: { kind: 'session', id: SID }, payload_type, payload }) + '\n';

let currentScript = () => {};
const realSpawn = cp.spawn;
cp.spawn = () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = { end: () => {}, on: () => {} };
  child.kill = () => {};
  const script = currentScript;
  setImmediate(() => { script(child); setTimeout(() => child.emit('close', 0), 20); });
  return child;
};
const muse = require('./muse-cli.js');
test.after(() => { cp.spawn = realSpawn; });

function runOnce(key, script) {
  currentScript = script;
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('no done event')), 5000);
    muse.run({ key, prompt: 'hi', onEvent: (ev) => { if (ev.kind === 'done') { clearTimeout(to); resolve(ev); } } });
  });
}

test('a completed muse turn ends with ok:true, the text and the session id', async () => {
  const done = await runOnce('run-test-ok', (child) => {
    child.stdout.write(line('run.output.delta', { text: 'MUSE-ITEM2-OK' }));
    child.stdout.write(line('run.terminal.completed', { terminal: 'completed', text: 'MUSE-ITEM2-OK' }));
  });
  assert.equal(done.ok, true);
  assert.equal(done.error, null);
  assert.equal(done.text, 'MUSE-ITEM2-OK');
  assert.equal(done.sessionId, SID);
});

test('a failed muse terminal ends with ok:false and the reason', async () => {
  const done = await runOnce('run-test-fail', (child) => {
    child.stdout.write(line('run.terminal.failed', { terminal: 'failed', reason: 'provider said no' }));
  });
  assert.equal(done.ok, false);
  assert.match(done.error, /provider said no/);
});
