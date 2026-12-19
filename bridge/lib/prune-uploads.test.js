'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { pruneUploads } = require('./prune-uploads');

const made = [];
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-uploads-'));
  made.push(d);
  return d;
}
test.after(() => {
  for (const d of made) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});
function write(dir, name, bytes, ageMs) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(bytes, 'a'));
  if (ageMs != null) {
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(p, t, t);
  }
  return p;
}

test('P2: an empty/missing uploads dir prunes nothing and does not throw', () => {
  const dir = path.join(os.tmpdir(), 'ms-uploads-missing-' + Date.now());
  const r = pruneUploads(dir, {});
  assert.deepStrictEqual(r.removed, []);
});

test('P2: a file older than maxAgeMs is removed even if the dir is small (RED on the old code: no age prune existed at all)', () => {
  const dir = tmpDir();
  write(dir, 'old.png', 100, 40 * 24 * 3600 * 1000); // 40 days old
  write(dir, 'new.png', 100, 1 * 24 * 3600 * 1000);  // 1 day old
  const r = pruneUploads(dir, { maxAgeMs: 30 * 24 * 3600 * 1000, maxTotalBytes: 999 * 1024 * 1024 });
  assert.strictEqual(r.removed.length, 1);
  assert.strictEqual(r.removed[0].name, 'old.png');
  assert.strictEqual(r.removed[0].reason, 'age');
  assert.ok(fs.existsSync(path.join(dir, 'new.png')));
  assert.strictEqual(fs.existsSync(path.join(dir, 'old.png')), false);
});

test('P2: over the total-size cap, the oldest files go first until under the cap (RED on the old code: 849MB live and growing, per loop-facts)', () => {
  const dir = tmpDir();
  write(dir, 'a-oldest.bin', 200, 5 * 24 * 3600 * 1000);
  write(dir, 'b-middle.bin', 200, 3 * 24 * 3600 * 1000);
  write(dir, 'c-newest.bin', 200, 1 * 24 * 3600 * 1000);
  const r = pruneUploads(dir, { maxAgeMs: 999 * 24 * 3600 * 1000, maxTotalBytes: 400 });
  const removedNames = r.removed.map((x) => x.name).sort();
  assert.deepStrictEqual(removedNames, ['a-oldest.bin']);
  assert.ok(fs.existsSync(path.join(dir, 'b-middle.bin')));
  assert.ok(fs.existsSync(path.join(dir, 'c-newest.bin')));
  assert.strictEqual(fs.existsSync(path.join(dir, 'a-oldest.bin')), false);
  assert.ok(r.keptBytes <= 400);
});

test('P2: under both caps, nothing is removed', () => {
  const dir = tmpDir();
  write(dir, 'keep.bin', 100, 1000);
  const r = pruneUploads(dir, { maxAgeMs: 30 * 24 * 3600 * 1000, maxTotalBytes: 500 * 1024 * 1024 });
  assert.deepStrictEqual(r.removed, []);
  assert.ok(fs.existsSync(path.join(dir, 'keep.bin')));
});

test('P2: what was removed is logged (name + reason)', () => {
  const dir = tmpDir();
  write(dir, 'old.png', 100, 40 * 24 * 3600 * 1000);
  const lines = [];
  pruneUploads(dir, { maxAgeMs: 30 * 24 * 3600 * 1000, log: (l) => lines.push(l) });
  assert.ok(lines.some((l) => l.includes('old.png') && l.includes('age')));
});

test('P2: default caps are 30 days / 500 MB (matching the check)', () => {
  const dir = tmpDir();
  write(dir, 'borderline.bin', 100, 29 * 24 * 3600 * 1000);
  const r = pruneUploads(dir, {}); // no overrides — real defaults
  assert.deepStrictEqual(r.removed, []);
});
