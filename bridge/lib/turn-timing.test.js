'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tt = require('./turn-timing');

const FIELDS = ['ts', 'key', 'provider', 'model', 'runId', 'part', 'ok', 'soft', 'reprime',
  'prompt_chars', 'primed_chars', 'text_chars', 'cost', 'runner_duration_ms', 'error',
  't_recv', 't_spawn', 't_first_event', 't_first_text', 't_done', 't_sent', 'steps', 'tool_calls',
  'queued_ms', 'to_first_event_ms', 'to_first_text_ms', 'helm_ms', 'send_ms', 'total_ms'];

test('record shape: every stamp, derived durations, steps and tool_calls', () => {
  const t = tt.begin({ tRecv: 1000, tSpawn: 1500 });
  tt.onEvent(t, { kind: 'init' }, 1600);
  tt.onEvent(t, { kind: 'activity', phase: 'thinking' }, 1700);
  tt.onEvent(t, { kind: 'tool', name: 'Read' }, 1800);
  tt.onEvent(t, { kind: 'delta', text: '   ' }, 1900); // whitespace is not first text
  tt.onEvent(t, { kind: 'delta', text: 'hello' }, 2000);
  tt.onEvent(t, { kind: 'tool', name: 'Edit' }, 2100);
  tt.onEvent(t, { kind: 'done', ok: true, steps: 7, tools: [{ name: 'Read' }] }, 3000);
  tt.markSent(t, 3050);
  const rec = tt.record(t, { key: 'k', provider: 'grok', model: 'grok-4.6', runId: 42, part: 2, ok: true, promptChars: 12, textChars: 5, cost: 0.01, durationMs: 1400 });
  assert.equal(rec.t_recv, 1000);
  assert.equal(rec.t_spawn, 1500);
  assert.equal(rec.t_first_event, 1600);
  assert.equal(rec.t_first_text, 2000);
  assert.equal(rec.t_done, 3000);
  assert.equal(rec.t_sent, 3050);
  assert.equal(rec.steps, 7);
  assert.equal(rec.tool_calls, 2); // two tool events beat the shorter tools[] list
  assert.equal(rec.queued_ms, 500);
  assert.equal(rec.to_first_event_ms, 100);
  assert.equal(rec.to_first_text_ms, 500);
  assert.equal(rec.helm_ms, 1500);
  assert.equal(rec.send_ms, 50);
  assert.equal(rec.total_ms, 2050);
  assert.equal(rec.key, 'k');
  assert.equal(rec.provider, 'grok');
  assert.equal(rec.runId, 42);
  assert.equal(rec.part, 2);
  assert.equal(rec.ok, true);
  assert.equal(rec.ts, 3000);
  for (const k of FIELDS) assert.ok(k in rec, `missing ${k}`);
  assert.equal(Object.keys(rec).length, FIELDS.length);
});

test('missing stamps derive to null, tools[] fills tool_calls for silent runners', () => {
  const t = tt.begin({ tRecv: 10, tSpawn: 10 });
  tt.onEvent(t, { kind: 'done', ok: false, error: 'x'.repeat(500), tools: [{}, {}, {}] }, 900);
  const rec = tt.record(t, { error: 'x'.repeat(500) });
  assert.equal(rec.queued_ms, 0);
  assert.equal(rec.t_first_text, null);
  assert.equal(rec.to_first_text_ms, null);
  assert.equal(rec.t_sent, null);
  assert.equal(rec.send_ms, null);
  assert.equal(rec.total_ms, 890); // falls back to t_done
  assert.equal(rec.steps, null);
  assert.equal(rec.tool_calls, 3);
  assert.equal(rec.error.length, 200);
});

test('append writes one JSON line per turn and never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turns-'));
  const file = path.join(dir, 'turns.jsonl');
  const t = tt.begin({ tRecv: 1, tSpawn: 2 });
  tt.onEvent(t, { kind: 'done', ok: true }, 3);
  assert.equal(tt.append(file, tt.record(t, { key: 'a' })), true);
  assert.equal(tt.append(file, tt.record(t, { key: 'b' })), true);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).key, 'b');
  assert.equal(tt.append(path.join(dir, 'nope', 'x', 'turns.jsonl'), {}), false);
});

test('metaText matches the phone meta line', () => {
  const t = tt.begin({ tRecv: 0, tSpawn: 4000 });
  tt.onEvent(t, { kind: 'done', ok: true, steps: 12 }, 204000);
  assert.equal(tt.metaText(tt.record(t)), 'queued 4s · helm 200s (12 steps)');
  const t2 = tt.begin({ tRecv: 0, tSpawn: 200 });
  tt.onEvent(t2, { kind: 'done', ok: true }, 5200);
  assert.equal(tt.metaText(tt.record(t2)), 'helm 5s');
});
