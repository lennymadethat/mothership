'use strict';
// muse-held.js against fake children only. The event lines are the MSP
// envelope Muse Code 1.4.7 emits on `muse exec --json` (measured
// 2026-10-12/13): the session id on stream.id, run.lifecycle.started,
// run.output.delta, task.lifecycle.proposed with task_kind
// "tool.mcp__mothership__helm_status", run.terminal.*.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createMuseHeld } = require('./muse-held.js');

const SID = '01a132ee-9912-7673-8874-7954eb6485fa';
const line = (payload_type, payload, stream) => JSON.stringify({ stream: stream || { kind: 'session', id: SID }, payload_type, payload }) + '\n';

function rig({ proof } = {}) {
  const frames = [];
  let child = null, kills = 0, launches = [];
  const held = createMuseHeld({
    launchTurn: async (p) => {
      launches.push(p);
      child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.stdin = { end: () => { child.stdinEnded = true; } };
      child.exitCode = null; child.signalCode = null;
      return { ok: true, child, receipt: { childPid: 777, integrity: 'Medium', elevationType: 'limited' }, kill: () => { kills += 1; } };
    },
    verifyTurn: () => proof || { ok: true, failures: [], record: { ok: true, model: 'muse-wonder-full-1.0', cliVersion: '1.4.7' }, door: { verified: true, calls: [] } },
    onEvent: (name, p) => frames.push({ name, ...p }),
    now: () => 1000, setTimer: () => 0, clearTimer: () => {},
  });
  const emit = (s) => child.stdout.write(s);
  const finish = (code = 0) => { child.emit('exit', code); child.emit('close', code); };
  return { held, frames, emit, finish, launches, kills: () => kills, child: () => child };
}

function goodTurn(r, text = 'All good.') {
  r.emit(line('run.lifecycle.started', { kind: 'run_started' }));
  r.emit(line('run.output.delta', { text }));
  r.emit(line('task.lifecycle.proposed', { task_id: 't1', event: { task_kind: 'tool.mcp__mothership__helm_status' } }));
  r.emit(line('task.lifecycle.completed', { task_id: 't1', event: {} }));
  r.emit(line('run.terminal.completed', { terminal: 'completed', text }));
  r.finish(0);
}

test('a fresh turn: adopts the session, streams text + the door tool, and closes only on a verified record', async () => {
  const r = rig();
  assert.deepEqual(r.held.start({ model: 'muse-wonder-full-1.0' }), { ok: true, sessionId: null });
  const w = await r.held.write('said-1', 'hello muse');
  assert.equal(w.sent, true);
  assert.equal(r.launches[0].text, 'hello muse', 'the prompt reaches the launch (it rides the prompt file, never stdin)');
  assert.equal(r.child().stdinEnded, true, 'stdin is closed, never written');
  goodTurn(r);
  const done = r.frames.find((f) => f.name === 'op.done');
  assert.equal(done.ok, undefined); // frames carry no ok; status says it
  assert.equal(done.status, 'success', JSON.stringify(done.errors));
  assert.deepEqual(done.saidIds, ['said-1']);
  assert.equal(done.receiptBasis, 'muse-run.lifecycle.started');
  assert.equal(r.held.status().sessionId, SID);
  assert.equal(r.held.status().state, 'idle');
  assert.equal(r.held.status().lastInit.apiKeySource, 'subscription');
  assert.ok(r.frames.some((f) => f.name === 'op.started'));
  assert.ok(r.frames.some((f) => f.kind === 'tooluse' && f.name === 'mcp__mothership__helm_status'));
  assert.ok(r.frames.some((f) => f.kind === 'text' && f.delta === 'All good.'));
});

test('a second write mid-turn is refused; a failed terminal and a rejected record each close as errors', async () => {
  const r = rig();
  r.held.start({ model: 'muse-wonder-full-1.0' });
  const w = r.held.write('said-1', 'one');
  assert.equal((await r.held.write('said-2', 'two')).sent, false);
  await w;
  r.emit(line('run.lifecycle.started', { kind: 'run_started' }));
  r.emit(line('run.terminal.failed', { terminal: 'failed', reason: 'provider said no' }));
  r.finish(1);
  const done = r.frames.find((f) => f.name === 'op.done');
  assert.equal(done.status, 'error');
  assert.deepEqual(done.failedSaidIds, ['said-1']);
  assert.match(done.errors.join(' '), /provider said no/);

  const bad = rig({ proof: { ok: false, failures: [{ check: 'model', detail: 'expected muse-wonder-full-1.0' }] } });
  bad.held.start({ model: 'muse-wonder-full-1.0' });
  await bad.held.write('said-9', 'check me');
  goodTurn(bad);
  const bd = bad.frames.find((f) => f.name === 'op.done');
  assert.equal(bd.status, 'error');
  assert.match(bd.errors.join(' '), /model: expected/);
  assert.equal(bad.held.status().lastInit, null, 'an unverified turn sets no init');
});

test('a foreign session id poisons the turn; stop kills only its own child and reports the partial text', async () => {
  const r = rig();
  r.held.start({ model: 'muse-wonder-full-1.0', sessionId: SID });
  await r.held.write('said-1', 'go');
  r.emit(JSON.stringify({ stream: { kind: 'session', id: '01a132ee-9912-7673-8874-7954eb6485fb' }, payload_type: 'run.lifecycle.started', payload: {} }) + '\n');
  r.finish(0);
  assert.equal(r.frames.find((f) => f.name === 'op.done').status, 'error');
  assert.match(r.frames.find((f) => f.name === 'op.done').errors.join(' '), /unexpected session id/);

  const s = rig();
  s.held.start({ model: 'muse-wonder-full-1.0' });
  await s.held.write('said-2', 'go');
  s.emit(line('run.lifecycle.started', { kind: 'run_started' }));
  s.emit(line('run.output.delta', { text: 'partial…' }));
  const stop = s.held.stop();
  assert.equal(stop.how, 'kill-own-turn');
  assert.equal(stop.partialText, 'partial…');
  assert.equal(s.kills(), 1);
  const sd = s.frames.find((f) => f.name === 'op.done');
  assert.equal(sd.status, 'stopped');
  assert.deepEqual(sd.stoppedSaidIds, ['said-2']);
  assert.deepEqual(await s.held.interrupt(), { acked: false, reason: 'Muse exec has no acknowledged interrupt; op.stop kills only its current child' });
});
