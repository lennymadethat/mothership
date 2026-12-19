'use strict';
// Spawn hardening shared by the agentic runners (v1.9.19, fresh-eyes #5).
//
// 1. spawnCli(cmd, args): a real .exe is spawned with shell:false and an args
//    array, so child.pid IS the CLI (not a cmd.exe wrapper) and no prompt or
//    id ever passes through cmd.exe parsing. An npm .cmd/.bat shim cannot be
//    CreateProcess'd directly (ENOENT/EINVAL under shell:false), so those go
//    through cmd.exe explicitly — same wrapper as shell:true, made visible.
// 2. stopRun(runs, key): kill the WHOLE tree while the root is still alive.
//    `taskkill /t` walks children by parent pid — killing the root first (the
//    old order: child.kill then taskkill) left the helm running to completion
//    and a second run started beside it. The busy slot is released only when
//    the root's close fires (or after a bounded grace), so a successor never
//    starts while the old CLI still owns stdout.
// 3. stampRunId(onEvent, runId): every event carries the run it belongs to,
//    so the bridge can drop a superseded run's late events.

const { spawn, execFileSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

function isShim(cmd) { return /\.(cmd|bat)$/i.test(String(cmd || '')); }

// cmd.exe-safe quoting for the shim fallback only. Runner args are validated
// flags, temp-file paths and ids; a double quote inside is doubled.
function q(a) {
  const s = String(a);
  return /[\s"&|<>^()]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function spawnCli(cmd, args, opts = {}) {
  const list = Array.isArray(args) ? args : [];
  if (IS_WIN && isShim(cmd)) {
    const line = `""${cmd}" ${list.map(q).join(' ')}"`;
    return spawn('cmd.exe', ['/d', '/s', '/c', line], { ...opts, shell: false });
  }
  return spawn(cmd, list, { ...opts, shell: false });
}

// Kill a process tree rooted at child.pid. Returns true when taskkill ran.
function killTree(child, { exec = execFileSync } = {}) {
  const pid = child && child.pid;
  if (!pid) return false;
  let ran = false;
  if (IS_WIN) {
    try {
      exec('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
      ran = true;
    } catch {}
  }
  try { child.kill('SIGKILL'); } catch {}
  return ran;
}

// key -> run entry whose tree was killed but whose root has not closed yet.
// bridge.js scheduleStart waits this out so a successor never starts into
// 'session busy' (the close lands ~300 ms after the tree-kill on Workstation).
const stopping = new Map();
function isStopping(key) { return stopping.has(key); }

function stopRun(runs, key, { grace = 5000, kill = killTree } = {}) {
  const r = runs.get(key);
  if (!r) return false;
  r.stopped = true;
  stopping.set(key, r);
  const child = r.child;
  try { kill(child); } catch {}
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    if (runs.get(key) === r) runs.delete(key);
    if (stopping.get(key) === r) stopping.delete(key);
  };
  const exited = !!child && (child.exitCode != null || child.signalCode != null);
  if (!child || exited) { release(); return true; }
  try {
    child.once('close', release);
    child.once('exit', release);
  } catch { release(); return true; }
  const t = setTimeout(release, grace);
  if (t && t.unref) t.unref();
  return true;
}

function stampRunId(onEvent, runId) {
  return (ev) => {
    if (ev && typeof ev === 'object' && ev.runId == null) ev.runId = runId;
    return onEvent(ev);
  };
}

module.exports = { spawnCli, killTree, stopRun, isStopping, stampRunId, isShim, q };
