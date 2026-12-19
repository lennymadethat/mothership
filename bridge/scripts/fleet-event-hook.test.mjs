// Tests for fleet-event-hook.mjs — always against a temp file via --file;
// never the real ~/.mothership folder, never ~/.claude/settings.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fleet-event-hook.mjs');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-hook-'));
  return path.join(dir, 'nested', 'events.jsonl'); // nested: the hook must create the folder
}
function run(file, input) {
  return spawnSync(process.execPath, [HOOK, '--file', file], { input });
}
function lines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
}
const stop = (extra = {}) => JSON.stringify({
  session_id: 'aaaaaaaa-1111-2222-3333-444444444444', transcript_path: 'C:/x.jsonl', cwd: 'C:/Users/operator',
  hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done — all green.', ...extra,
});

test('Stop payload → exactly one line, stdout empty, exit 0', () => {
  const file = tmpFile();
  const r = run(file, stop());
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 0);
  const ls = lines(file);
  assert.equal(ls.length, 1);
  const rec = JSON.parse(ls[0]);
  assert.equal(rec.v, 1);
  assert.equal(rec.event, 'Stop');
  assert.equal(rec.sessionId, 'aaaaaaaa-1111-2222-3333-444444444444');
  assert.equal(rec.payload.last_assistant_message, 'Done — all green.');
  assert.equal(rec.payload.last_assistant_message_truncated, undefined);
  assert.equal(typeof rec.ms, 'number');
  assert.ok(!Number.isNaN(Date.parse(rec.at)));
  assert.equal(typeof rec.ppid, 'number');
  assert.equal(typeof rec.pid, 'number');
});

test('garbage stdin → one raw record, stdout empty, exit 0', () => {
  const file = tmpFile();
  const r = run(file, Buffer.from('not json {{{ \u00e9'));
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 0);
  const ls = lines(file);
  assert.equal(ls.length, 1);
  const rec = JSON.parse(ls[0]);
  assert.equal(rec.event, null);
  assert.equal(rec.sessionId, null);
  assert.equal(rec.payload.raw, 'not json {{{ \u00e9');
});

test('raw is capped at the first 2 KB', () => {
  const file = tmpFile();
  const r = run(file, 'x'.repeat(10 * 1024));
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 0);
  assert.equal(JSON.parse(lines(file)[0]).payload.raw.length, 2048);
});

test('empty stdin (EOF at once) → exit 0, stdout empty, one unattributed record (the fire is the evidence)', () => {
  const file = tmpFile();
  const r = run(file, Buffer.alloc(0));
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 0);
  const ls = lines(file);
  assert.equal(ls.length, 1);
  const rec = JSON.parse(ls[0]);
  assert.deepEqual([rec.event, rec.sessionId, rec.payload], [null, null, { raw: '' }]);
});

test('a UTF-8 BOM before the JSON is stripped — the Stop is still a Stop', () => {
  const file = tmpFile();
  const r = run(file, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(stop())]));
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 0);
  const rec = JSON.parse(lines(file)[0]);
  assert.equal(rec.event, 'Stop');
  assert.equal(rec.sessionId, 'aaaaaaaa-1111-2222-3333-444444444444');
});

test('100 KB last_assistant_message → first 16 K kept + truncated flag', () => {
  const file = tmpFile();
  const r = run(file, stop({ last_assistant_message: 'y'.repeat(100 * 1024) }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 0);
  const rec = JSON.parse(lines(file)[0]);
  assert.equal(rec.payload.last_assistant_message.length, 16 * 1024);
  assert.equal(rec.payload.last_assistant_message_truncated, true);
});

test('the 16 K cut never leaves a lone high surrogate (emoji are two UTF-16 units)', () => {
  const file = tmpFile();
  const r = run(file, stop({ last_assistant_message: `a${'\u{1F600}'.repeat(10000)}` }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 0);
  const s = JSON.parse(lines(file)[0]).payload.last_assistant_message;
  assert.equal(s.length, 16 * 1024 - 1, 'the cut landed mid-pair, so the half was dropped');
  assert.ok(!(s.charCodeAt(s.length - 1) >= 0xD800 && s.charCodeAt(s.length - 1) <= 0xDBFF), 'no lone high surrogate at the end');
  assert.equal(JSON.parse(lines(file)[0]).payload.last_assistant_message_truncated, true);
});

test('prompt over 4 K → capped + truncated flag', () => {
  const file = tmpFile();
  const r = run(file, JSON.stringify({ session_id: 's-123456', hook_event_name: 'UserPromptSubmit', prompt: 'p'.repeat(9000), source: 'user' }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 0);
  const rec = JSON.parse(lines(file)[0]);
  assert.equal(rec.event, 'UserPromptSubmit');
  assert.equal(rec.payload.prompt.length, 4096);
  assert.equal(rec.payload.prompt_truncated, true);
});

test('two concurrent runs → two whole lines that both parse', async () => {
  const file = tmpFile();
  const go = (tag) => new Promise((resolve) => {
    const c = spawn(process.execPath, [HOOK, '--file', file]);
    let out = 0;
    c.stdout.on('data', (d) => { out += d.length; });
    c.on('close', (code) => resolve({ code, out }));
    c.stdin.end(stop({ session_id: tag, last_assistant_message: tag.repeat(15000) }));
  });
  const rs = await Promise.all([go('A'), go('B')]);
  for (const r of rs) { assert.equal(r.code, 0); assert.equal(r.out, 0); }
  const ls = lines(file);
  assert.equal(ls.length, 2);
  const ids = ls.map((l) => JSON.parse(l).sessionId).sort();
  assert.deepEqual(ids, ['A', 'B']);
  for (const l of ls) {
    const rec = JSON.parse(l);
    assert.equal(rec.payload.last_assistant_message, rec.sessionId.repeat(15000));
  }
});

test('unwritable target → stdout still empty, exit 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-hook-'));
  const blocker = path.join(dir, 'file-not-folder');
  fs.writeFileSync(blocker, 'x');
  const r = run(path.join(blocker, 'events.jsonl'), stop());
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 0);
});
