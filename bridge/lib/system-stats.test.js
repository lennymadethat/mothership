const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');

// stats() feeds the bridge's 30 s `ping`, and that ping is the only thing that
// keeps the hub's `lastSeen` fresh. 2026-09-25: a powershell.exe disk probe
// blocked in a wedged Google Drive never came back (and could not be killed),
// stats() waited on it, no ping went out, and the hub called a perfectly
// responsive bridge "offline" for 2.5 hours while it answered every RPC.
// These tests pin the two rules that stop that:
//   1. stats() answers NOW, from the cache, even while a probe hangs forever;
//   2. a hanging probe is never re-spawned on top of itself.

// Stub execFile BEFORE system.js is loaded: the disk probe never calls back.
const realExecFile = cp.execFile;
let diskProbes = 0;
cp.execFile = function (file, args, opts, cb) {
  if (Array.isArray(args) && args.join(' ').includes('Get-PSDrive')) {
    diskProbes++;
    assert.ok(opts && opts.timeout > 0, 'the disk probe carries a hard timeout');
    return { pid: 0, kill() {} };   // hangs: cb is never called
  }
  return realExecFile.apply(this, arguments);
};
const sys = require('./system.js');

test('stats() answers immediately while the disk probe hangs', async () => {
  const t0 = Date.now();
  const s = await new Promise((resolve) => sys.stats(resolve));
  assert.ok(Date.now() - t0 < 200, `stats waited ${Date.now() - t0} ms on a hung probe`);
  assert.ok(Array.isArray(s.disks), 'disks come from the cache (an array, possibly empty)');
  assert.equal(typeof s.memTotal, 'number');
  assert.equal(typeof s.uptime, 'number');
});

test('three back-to-back stats() calls spawn ONE disk probe, not three', async () => {
  const before = diskProbes;
  await new Promise((r) => sys.stats(r));
  await new Promise((r) => sys.stats(r));
  await new Promise((r) => sys.stats(r));
  assert.ok(diskProbes - before <= 1, `spawned ${diskProbes - before} probes while one was already in flight`);
  assert.ok(diskProbes >= 1, 'a probe was started at all');
});
