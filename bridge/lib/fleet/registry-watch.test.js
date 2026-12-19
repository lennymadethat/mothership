const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rw = require('./registry-watch.js');

/* The watcher only ever says "something in the registry changed, at this
 * time, these files" — it never opens them. These pin that it fires on a
 * record write, ignores the sessions' .key files, debounces, and fails by
 * name when the folder is missing. Never run against the real registry. */

const waitFor = (fn, ms = 3000) => new Promise((res, rej) => {
  const t0 = Date.now();
  const tick = () => { if (fn()) return res(); if (Date.now() - t0 > ms) return rej(new Error('timed out')); setTimeout(tick, 25); };
  tick();
});

test('a record write fires one debounced change naming the file; .key writes are ignored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-sessions-'));
  const events = [];
  const r = rw.start({ dir, debounceMs: 150, onChange: (e) => events.push(e) });
  assert.equal(r.ok, true);
  assert.equal(rw.active(), true);
  await new Promise((res) => setTimeout(res, 100));   // let the watch arm
  fs.writeFileSync(path.join(dir, '123.json'), '{"pid":123}');
  fs.writeFileSync(path.join(dir, '123.json'), '{"pid":123,"status":"busy"}');
  await waitFor(() => events.length >= 1);
  assert.equal(events.length, 1, 'two writes inside the debounce window → one event');
  assert.ok(events[0].at > 0);
  assert.deepEqual(events[0].files, ['123.json']);
  const before = events.length;
  fs.writeFileSync(path.join(dir, '123.deadbeef.key'), '{"x":1}');
  await new Promise((res) => setTimeout(res, 400));
  assert.equal(events.length, before, 'a .key write is not a registry change');
  rw.stop();
  assert.equal(rw.active(), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a missing folder is refused by name, not thrown', () => {
  const r = rw.start({ dir: path.join(os.tmpdir(), 'rw-missing-' + process.pid), onChange: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reason, /registry folder missing/);
  assert.equal(rw.active(), false);
  assert.match(rw.start({ dir: os.tmpdir() }).reason, /no onChange/);
  rw.stop();
});
