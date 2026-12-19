'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ms = require('./media-shrink');

const noFfmpeg = !ms.findFfmpeg();

test('shrink: junk bytes come back unchanged, never a broken file', async () => {
  const junk = Buffer.alloc(5000, 7);
  assert.equal(await ms.speech(junk), junk);
  assert.equal(await ms.webp(junk), junk);
});

test('shrink: a PNG becomes a smaller WebP', { skip: noFfmpeg && 'no ffmpeg here' }, async () => {
  const { spawnSync } = require('child_process');
  const os = require('os'); const path = require('path'); const fs = require('fs');
  const png = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shrink-')), 'a.png');
  spawnSync(ms.findFfmpeg(), ['-v', 'error', '-f', 'lavfi', '-i', 'mandelbrot=size=512x512', '-frames:v', '1', png]);
  const buf = fs.readFileSync(png);
  const out = await ms.webp(buf);
  assert.equal(out.slice(8, 12).toString(), 'WEBP');
  assert.ok(out.length < buf.length);
});
