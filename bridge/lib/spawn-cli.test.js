'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const sc = require('./spawn-cli');

function fakeChild(pid) {
  const c = new EventEmitter();
  c.pid = pid; c.exitCode = null; c.signalCode = null;
  c.kill = () => { c.killed = true; return true; };
  return c;
}

test('isShim + q: npm shims are detected, cmd.exe quoting doubles inner quotes', () => {
  assert.equal(sc.isShim('C:\\Users\\x\\AppData\\Roaming\\npm\\gemini.cmd'), true);
  assert.equal(sc.isShim('C:\\Users\\x\\.grok\\bin\\grok.exe'), false);
  assert.equal(sc.isShim(undefined), false);
  assert.equal(sc.q('--flag'), '--flag');
  assert.equal(sc.q('C:\\tmp\\a b.txt'), '"C:\\tmp\\a b.txt"');
  assert.equal(sc.q('say "hi"'), '"say ""hi"""');
});

test('stopRun: tree-kill runs while the run is still registered, slot released on close', () => {
  const runs = new Map();
  const child = fakeChild(4242);
  runs.set('k', { child, runId: 'r1' });
  const order = [];
  const kill = (c) => { order.push(`kill:${c.pid}:busy=${runs.has('k')}`); };
  assert.equal(sc.stopRun(runs, 'k', { kill, grace: 10_000 }), true);
  assert.deepEqual(order, ['kill:4242:busy=true']);
  assert.equal(runs.has('k'), true, 'slot stays busy until the root closes');
  assert.equal(runs.get('k').stopped, true);
  assert.equal(sc.isStopping('k'), true, 'stopping is visible to the bridge scheduler');
  child.emit('close', null);
  assert.equal(runs.has('k'), false, 'close releases the slot');
  assert.equal(sc.isStopping('k'), false);
  assert.equal(sc.stopRun(runs, 'k'), false, 'nothing to stop');
});

test('stopRun: a root that never closes is released after the grace period', async () => {
  const runs = new Map();
  const child = fakeChild(1);
  runs.set('k', { child, runId: 'r1' });
  sc.stopRun(runs, 'k', { kill: () => {}, grace: 30 });
  assert.equal(runs.has('k'), true);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(runs.has('k'), false);
});

test('stopRun: a successor registered under the same key is never released by the old close', () => {
  const runs = new Map();
  const old = fakeChild(1);
  runs.set('k', { child: old, runId: 'old' });
  sc.stopRun(runs, 'k', { kill: () => {}, grace: 10_000 });
  runs.delete('k'); // runner's own close handler cleared it early
  const next = { child: fakeChild(2), runId: 'new' };
  runs.set('k', next);
  old.emit('close', null);
  assert.equal(runs.get('k'), next, 'the new run keeps its slot');
});

test('stopRun: an already-exited root releases immediately', () => {
  const runs = new Map();
  const child = fakeChild(9);
  child.exitCode = 1;
  runs.set('k', { child, runId: 'r' });
  sc.stopRun(runs, 'k', { kill: () => {} });
  assert.equal(runs.has('k'), false);
});

test('stampRunId: every event carries the run id, an explicit one is kept', () => {
  const seen = [];
  const emit = sc.stampRunId((ev) => seen.push(ev), 'run-7');
  emit({ kind: 'init' });
  emit({ kind: 'delta', text: 'x' });
  emit({ kind: 'done', runId: 'other' });
  assert.deepEqual(seen.map((e) => e.runId), ['run-7', 'run-7', 'other']);
});

test('killTree: taskkill gets the numeric pid as an argument array, then SIGKILL', () => {
  const calls = [];
  const child = fakeChild(777);
  const ran = sc.killTree(child, { exec: (file, args) => calls.push([file, args]) });
  if (process.platform === 'win32') {
    assert.equal(ran, true);
    assert.deepEqual(calls, [['taskkill', ['/pid', '777', '/t', '/f']]]);
  }
  assert.equal(child.killed, true);
  assert.equal(sc.killTree({ pid: null }), false);
});
