'use strict';
// lib/uploads.js — the one set of naming + size rules both upload doors use
// (the app's upload.begin in bridge.js and CARL's Telegram lane).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const u = require('./uploads.js');

test('safeUploadName: separators/devices stripped, trailing dots gone, reserved and dot-only names become "file"', () => {
  assert.equal(u.safeUploadName('a/b\\c:d*e?.txt'), 'c_d_e_.txt');
  assert.equal(u.safeUploadName('..\\..\\evil.js'), 'evil.js');
  assert.equal(u.safeUploadName('report. '), 'report');
  assert.equal(u.safeUploadName('CON.txt'), 'file');
  assert.equal(u.safeUploadName('...'), 'file');
  assert.equal(u.safeUploadName(''), 'file');
  assert.equal(u.safeUploadName('x'.repeat(300)).length, 120);
});

test('uploadDest: inside the folder, -2 / -3 on a collision; the cap is 200 MB', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-'));
  try {
    const a = u.uploadDest(d, 'pic.jpg');
    assert.deepEqual(a, { ok: true, path: path.join(d, 'pic.jpg') });
    fs.writeFileSync(a.path, '1');
    assert.equal(u.uploadDest(d, 'pic.jpg').path, path.join(d, 'pic-2.jpg'));
    fs.writeFileSync(path.join(d, 'pic-2.jpg'), '2');
    assert.equal(u.uploadDest(d, 'pic.jpg').path, path.join(d, 'pic-3.jpg'));
    assert.equal(u.MAX_UPLOAD, 200 * 1024 * 1024);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('attachText: the exact block the web app sends, then the text (or the app\'s default line)', () => {
  assert.equal(u.attachText(['C:\\x\\a.jpg', 'C:\\x\\b.pdf'], 'hi'),
    '[Attached files — uploaded to this machine, read them from these paths:\n- C:\\x\\a.jpg\n- C:\\x\\b.pdf]\n\nhi');
  assert.equal(u.attachText(['p'], '  '), '[Attached files — uploaded to this machine, read them from these paths:\n- p]\n\nTake a look at the attached file(s).');
  assert.equal(u.attachText([], 'only words'), 'only words');
});
