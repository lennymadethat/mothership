#!/usr/bin/env node
// Unattended proof for fresh-eyes #5 (v1.9.19): start each agentic runner with
// a trivial prompt, stop() it after 3 s, and report every process of the
// spawned tree that survived. Must print "survivors: 0" per runner.
//
//   node bridge/tools/spawn-kill-check.mjs [grok,opencode,claude,agy]
//
// Tree = the runner's root pid plus every descendant (Win32_Process parent
// walk) snapshotted just before stop(). Survivors = tree pids still present
// 2 s after stop(), by name. Also reports how long the busy slot took to
// release (stopRun waits for the root's close).
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import os from 'node:os';

const require = createRequire(import.meta.url);
const RUNNERS = {
  grok: () => require('../lib/runners/grok-cli.js'),
  opencode: () => require('../lib/runners/opencode.js'),
  claude: () => require('../lib/claude.js'),
  agy: () => require('../lib/runners/agy-cli.js'),
};
const want = (process.argv[2] || 'grok,opencode').split(',').map((s) => s.trim()).filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function snapshot() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'],
  { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const rows = JSON.parse(out || '[]');
  const byPid = new Map();
  for (const r of Array.isArray(rows) ? rows : [rows]) byPid.set(Number(r.ProcessId), { ppid: Number(r.ParentProcessId), name: String(r.Name || '') });
  return byPid;
}
function tree(byPid, root) {
  const out = new Map();
  const walk = (pid) => {
    if (!byPid.has(pid) || out.has(pid)) return;
    out.set(pid, byPid.get(pid).name);
    for (const [p, r] of byPid) if (r.ppid === pid) walk(p);
  };
  walk(root);
  return out;
}

let failed = 0;
for (const name of want) {
  const load = RUNNERS[name];
  if (!load) { console.log(`[${name}] unknown runner`); failed++; continue; }
  const runner = load();
  const key = `spawn-check-${name}-${Date.now().toString(36)}`;
  let events = 0, sawDone = null;
  const t0 = Date.now();
  let runId;
  try {
    runId = runner.run({
      key, prompt: 'Reply with the single word OK and nothing else.', cwd: os.homedir(),
      onEvent: (ev) => { events++; if (ev.kind === 'done') sawDone = ev; },
      providerCfg: {},
    });
  } catch (e) { console.log(`[${name}] run() threw: ${e.message}`); failed++; continue; }
  await sleep(3000);
  const root = [...runner.livePids()].find(([, k]) => k === key)?.[0];
  if (!root) {
    console.log(`[${name}] no live root pid after 3 s (events=${events}, done=${sawDone ? (sawDone.ok ? 'ok' : 'err:' + String(sawDone.error).slice(0, 80)) : 'no'}) — nothing to kill, survivors: 0`);
    continue;
  }
  const before = tree(snapshot(), root);
  const stopAt = Date.now();
  runner.stop(key);
  let released = null;
  for (let i = 0; i < 60; i++) { if (!runner.isBusy(key)) { released = Date.now() - stopAt; break; } await sleep(50); }
  await sleep(2000);
  const after = snapshot();
  const survivors = [...before].filter(([pid]) => after.has(pid));
  console.log(`[${name}] runId=${runId} root=${root} tree=${[...before.values()].join(',')} (${before.size}) · events=${events} · slot released in ${released == null ? '>3000' : released} ms · survivors: ${survivors.length}${survivors.length ? ' → ' + survivors.map(([p, n]) => `${n}#${p}`).join(', ') : ''}`);
  if (survivors.length) failed++;
}
console.log(failed ? `FAIL (${failed})` : 'PASS — zero survivors');
process.exit(failed ? 1 : 0);
