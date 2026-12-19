'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { rotateIfNeeded, appendRotating } = require('./rotate');

const made = [];
function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-rotate-'));
  made.push(dir);
  return path.join(dir, name);
}
test.after(() => {
  for (const d of made) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

test('P1/P3: a file under the cap is left alone', () => {
  const f = tmpFile('bridge.log');
  fs.writeFileSync(f, 'x'.repeat(100));
  const rotated = rotateIfNeeded(f, { maxBytes: 10 * 1024 * 1024 });
  assert.strictEqual(rotated, false);
  assert.ok(fs.existsSync(f));
  assert.strictEqual(fs.existsSync(`${f}.1`), false);
});

test('P1: a file over the cap rotates to .1, dropping any previous .1 (RED on the old code: this loop-facts scenario had no in-process check at all)', () => {
  const f = tmpFile('bridge.log');
  fs.writeFileSync(f, 'stale generation');
  fs.writeFileSync(`${f}.1`, 'even older, must be dropped');
  fs.writeFileSync(f, 'x'.repeat(11 * 1024 * 1024)); // 11 MB, over the 10 MB default cap
  const rotated = rotateIfNeeded(f, { maxBytes: 10 * 1024 * 1024 });
  assert.strictEqual(rotated, true);
  assert.strictEqual(fs.existsSync(f), false); // renamed away — caller reopens/appends fresh
  const kept = fs.readFileSync(`${f}.1`, 'utf8');
  assert.strictEqual(kept.length, 11 * 1024 * 1024);
});

test('a missing file rotates to nothing (fresh install, no crash)', () => {
  const f = tmpFile('bridge.log');
  const rotated = rotateIfNeeded(f, { maxBytes: 10 });
  assert.strictEqual(rotated, false);
});

test('P3: appendRotating rotates BEFORE the write once the file is already over 5 MB, so the .1 keeps the old rows and the live file stays small', () => {
  const f = tmpFile('turns.jsonl');
  fs.writeFileSync(f, `${'a'.repeat(5 * 1024 * 1024 + 10)}\n`);
  appendRotating(f, '{"ok":true}\n', { maxBytes: 5 * 1024 * 1024 });
  assert.ok(fs.existsSync(`${f}.1`), '.1 holds the rotated-out generation');
  const live = fs.readFileSync(f, 'utf8');
  assert.strictEqual(live, '{"ok":true}\n', 'the live file only carries the new row, not the old 5MB');
});

test('P3: a file under the cap just appends, no rotation, matching the old behaviour for the common case', () => {
  const f = tmpFile('usage.jsonl');
  fs.writeFileSync(f, '{"a":1}\n');
  appendRotating(f, '{"b":2}\n', { maxBytes: 5 * 1024 * 1024 });
  assert.strictEqual(fs.existsSync(`${f}.1`), false);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), '{"a":1}\n{"b":2}\n');
});

test('rotateIfNeeded never throws on an unwritable/locked target', () => {
  const f = tmpFile('bridge.log');
  fs.writeFileSync(f, 'x'.repeat(11 * 1024 * 1024));
  // point .1 at a directory so the unlink+rename dance cannot succeed cleanly
  const rotatedDir = `${f}.1`;
  fs.mkdirSync(rotatedDir);
  fs.mkdirSync(path.join(rotatedDir, 'keep-nonempty')); // non-empty dir: unlinkSync must fail, not delete it
  assert.doesNotThrow(() => rotateIfNeeded(f, { maxBytes: 10 * 1024 * 1024 }));
});
