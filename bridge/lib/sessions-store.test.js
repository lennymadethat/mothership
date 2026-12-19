'use strict';
// S1 + S2 (assessment 2026-09-23): sessions.json saves atomically and a corrupt
// file never boots an empty fleet. Real files under the OS temp folder; the
// "kill mid-write" case uses an fs stub whose rename throws.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadSessions, saveSessionsFile } = require('./sessions-store');

const made = [];
function tmpDir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-sessions-store-')); made.push(d); return d; }
test.after(() => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } });
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const corruptFiles = (dir) => fs.readdirSync(dir).filter((f) => f.startsWith('sessions.json.corrupt-'));

test('S1: a good save lands the new content and keeps the previous good file as .bak', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sessions.json');
  saveSessionsFile(file, { a: { name: 'first' } });
  assert.deepEqual(read(file), { a: { name: 'first' } });
  saveSessionsFile(file, { a: { name: 'second' } });
  assert.deepEqual(read(file), { a: { name: 'second' } });
  assert.ok(fs.existsSync(file + '.bak'), '.bak exists after a good save');
  assert.deepEqual(read(file + '.bak'), { a: { name: 'first' } }, '.bak holds the previous good file');
  assert.ok(!fs.existsSync(file + '.tmp'), 'no tmp left behind');
});

test('S1: a rename that throws (kill mid-write) leaves the original file intact', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sessions.json');
  fs.writeFileSync(file, JSON.stringify({ keep: { name: 'original' } }, null, 2));
  const before = fs.readFileSync(file, 'utf8');
  let renames = 0;
  const stub = {
    ...fs,
    writeFileSync: fs.writeFileSync,
    existsSync: fs.existsSync,
    copyFileSync: fs.copyFileSync,
    unlinkSync: fs.unlinkSync,
    renameSync: () => { renames++; const e = new Error('simulated kill during rename'); e.code = 'EIO'; throw e; },
  };
  assert.throws(() => saveSessionsFile(file, { keep: { name: 'NEW' }, extra: {} }, { fs: stub }), /simulated kill/);
  assert.ok(renames >= 1, 'the save went through the rename');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'original bytes untouched');
  assert.ok(!fs.existsSync(file + '.tmp'), 'tmp cleaned up after the failed rename');
  // and the file still loads as the full fleet
  assert.deepEqual(loadSessions(file).sessions, { keep: { name: 'original' } });
});

test('S1: the new content is never written straight onto sessions.json', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sessions.json');
  fs.writeFileSync(file, '{"x":{}}');
  const direct = [];
  const renames = [];
  const stub = {
    ...fs,
    writeFileSync: (p, d) => { direct.push(p); return fs.writeFileSync(p, d); },
    renameSync: (a, b) => { renames.push([a, b]); return fs.renameSync(a, b); },
  };
  saveSessionsFile(file, { y: {} }, { fs: stub });
  assert.ok(direct.length >= 1 && !direct.includes(file), `wrote via a temp file, not directly (writes: ${direct.join(', ')})`);
  assert.deepEqual(renames, [[direct[0], file]], 'the temp file was renamed over sessions.json');
  assert.deepEqual(read(file), { y: {} });
});

test('S2: corrupt sessions.json + a good .bak -> file moved aside, .bak loaded, alert raised', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sessions.json');
  fs.writeFileSync(file, '{"half": {"name": "trunc');
  fs.writeFileSync(file + '.bak', JSON.stringify({ s1: { name: 'from bak' }, s2: {} }));
  const r = loadSessions(file, { now: () => Date.UTC(2026, 8, 23, 12, 0, 0) });
  assert.equal(r.source, 'bak');
  assert.deepEqual(r.sessions, { s1: { name: 'from bak' }, s2: {} });
  assert.ok(r.alert && /corrupt/.test(r.alert) && /2 session/.test(r.alert), r.alert);
  const c = corruptFiles(dir);
  assert.equal(c.length, 1, 'exactly one .corrupt-* file');
  assert.equal(fs.readFileSync(path.join(dir, c[0]), 'utf8'), '{"half": {"name": "trunc', 'bad bytes preserved');
  assert.ok(!fs.existsSync(file), 'the corrupt file no longer sits at sessions.json');
});

test('S2: corrupt sessions.json + no .bak -> {} with a loud alert (never a silent empty fleet)', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sessions.json');
  fs.writeFileSync(file, 'not json at all');
  const r = loadSessions(file);
  assert.equal(r.source, 'empty');
  assert.deepEqual(r.sessions, {});
  assert.ok(r.alert && /NO sessions/.test(r.alert), 'alert names the empty boot');
  assert.equal(corruptFiles(dir).length, 1);
});

test('S2: a JSON array / non-object is treated as corrupt too, and a BOM is still accepted', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sessions.json');
  fs.writeFileSync(file, '[1,2,3]');
  assert.equal(loadSessions(file).source, 'empty');
  fs.writeFileSync(file, '﻿{"k":{"name":"bom"}}');
  const r = loadSessions(file);
  assert.equal(r.source, 'file');
  assert.deepEqual(r.sessions, { k: { name: 'bom' } });
  assert.equal(r.alert, undefined);
});

test('S2: the .corrupt-* file survives later saves byte-for-byte', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sessions.json');
  fs.writeFileSync(file, '{broken');
  const r = loadSessions(file);
  const [c] = corruptFiles(dir);
  saveSessionsFile(file, r.sessions);
  saveSessionsFile(file, { after: { name: 'save 2' } });
  saveSessionsFile(file, { after: { name: 'save 3' } });
  assert.deepEqual(corruptFiles(dir), [c], 'still the one quarantined file');
  assert.equal(fs.readFileSync(path.join(dir, c), 'utf8'), '{broken');
  assert.deepEqual(read(file), { after: { name: 'save 3' } });
  assert.deepEqual(read(file + '.bak'), { after: { name: 'save 2' } });
});

test('missing sessions.json is a quiet fresh install ({}), or restores .bak when one exists', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sessions.json');
  const fresh = loadSessions(file);
  assert.equal(fresh.source, 'missing');
  assert.deepEqual(fresh.sessions, {});
  assert.equal(fresh.alert, undefined);
  fs.writeFileSync(file + '.bak', '{"b":{}}');
  const r = loadSessions(file);
  assert.equal(r.source, 'bak');
  assert.deepEqual(r.sessions, { b: {} });
  assert.ok(r.alert);
});

test('a good file loads as-is with no alert and no quarantine', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sessions.json');
  fs.writeFileSync(file, JSON.stringify({ a: { name: 'ok' } }));
  const r = loadSessions(file);
  assert.equal(r.source, 'file');
  assert.equal(r.alert, undefined);
  assert.equal(corruptFiles(dir).length, 0);
});
