// Active liveness watchdog for the Mothership bridge.
//
// Why this exists: the WS-level heartbeat (ws.ping/pong in bridge.js) only
// proves the socket is alive — it does NOT prove dispatch() is still
// answering. Twice in one week (2026-08-14/15) the bridge held an
// ESTABLISHED connection, even answered low-level pings, while every real
// RPC through the hub relay timed out or came back "bridge unreachable".
// Only a real request/reply round-trip catches that class of failure.
//
// Run every 5 min via Scheduled Task MothershipBridgeWatchdog:
//   node tools/watchdog.mjs
//
// Escalation ladder on a failed probe:
//   1. REST /kick — cheap, fixes a corpse-socket relay without touching the
//      local process at all (this alone resolved the 2026-08-14 zombie-socket
//      incident before the DO-side fix shipped).
//   2. Re-probe.
//   3. Still dead → kill the local bridge.js node process and let
//      run-hidden.vbs's supervisor (single-instance-guarded) respawn it.
//   4. Re-probe once more and log the final outcome either way — recovered
//      or not, so a persistent failure is visible in watchdog.log instead of
//      silently retrying forever.
//
// Process targeting for step 3 is by PARENT CHAIN, not a CommandLine text
// match: THIS repo's run-hidden.vbs supervisor (found by its unique full
// path) -> its cmd.exe child -> that child's node.exe child. A bare
// CommandLine match on "bridge.js" would also match LoneZone's own
// bridge.js (a different product on this same machine) — this never
// touches any process outside this repo's own supervisor's descendants.
//
// Rate-limited to one recycle per COOLDOWN_MS so a persistently broken
// bridge can't turn this into a restart storm.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import os from 'os';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const LOG = path.join(ROOT, 'data', 'watchdog.log');
const STATE = path.join(ROOT, 'data', 'watchdog-state.json');
// bridge.js writes its own pid here at boot. Lets the taskkill fallback name
// the right node process without PowerShell/CIM, which is the whole point —
// PowerShell is what fails first when the box runs out of memory.
const PIDFILE = path.join(ROOT, 'data', 'bridge.pid.json');
const MAX_LOG = 2 * 1024 * 1024; // 2MB — this log should stay tiny; rotate defensively anyway
const COOLDOWN_MS = 10 * 60_000; // don't recycle more than once per 10 minutes
const RPC_TIMEOUT_MS = 20_000;

// Q6 (2026-10-02): the bridge runs ELEVATED (task MothershipBridge, RunLevel
// Highest). A watchdog at Limited cannot kill that tree — taskkill said
// "Access is denied" every night 09-29..10-02 and the old code then logged
// "no local bridge process found to kill", which was false. The watchdog now
// reads its own integrity level and names it when a kill is denied. The fix
// for a Limited watchdog is tools/elevate-tasks.ps1 (sets both helper tasks
// to Highest); this file only tells the truth about it.
// Absolute path: a shell with Git's usr\bin first resolves GNU whoami, which
// rejects /groups (the same trap lib/system.js hit on 2026-10-02).
const WHOAMI = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
function selfIntegrity() {
  try {
    const out = execFileSync(WHOAMI, ['/groups'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
    const m = /(Untrusted|Low|Medium Plus|Medium|High|System)\s+Mandatory Level/i.exec(out || '');
    return m ? m[1] : 'unknown';
  } catch (e) {
    return `unknown (${e.message})`;
  }
}
const SELF_IL = selfIntegrity();
// Set when the last recycle attempt was refused by Windows (an elevated
// target, a Limited watchdog). Read by the callers so the final log line and
// the alert say WHY nothing was recycled instead of "no process found".
let lastKillDenied = null;

function rotateLogIfHuge() {
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > MAX_LOG) {
      fs.renameSync(LOG, `${LOG}.1`);
    }
  } catch {}
}
function log(line) {
  rotateLogIfHuge();
  const stamp = new Date().toISOString();
  try { fs.appendFileSync(LOG, `${stamp} ${line}\n`); } catch {}
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; }
}
function saveState(s) {
  try { fs.writeFileSync(STATE, JSON.stringify(s)); } catch {}
}

// One real RPC round-trip through the hub relay to THIS machine's bridge.
function probe() {
  return new Promise((resolve) => {
    let done = false;
    let ws;
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      try { ws && ws.terminate(); } catch {}
      resolve({ ok, detail });
    };
    try {
      const wsUrl = `${cfg.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/api/machine/${cfg.machine}/ws`;
      ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${cfg.token}` } });
    } catch (e) {
      return finish(false, `ws construct failed: ${e.message}`);
    }
    const timer = setTimeout(() => finish(false, 'timeout waiting for session.list reply'), RPC_TIMEOUT_MS);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'client.hello' }));
      ws.send(JSON.stringify({ type: 'session.list', id: 'watchdog' }));
    });
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.id === 'watchdog') {
        clearTimeout(timer);
        if (m.sessions) finish(true, `ok, ${m.sessions.length} sessions`);
        else finish(false, `error reply: ${m.error || 'unknown'}`);
      }
    });
    ws.on('error', (e) => { clearTimeout(timer); finish(false, `ws error: ${e.message}`); });
    ws.on('close', (code) => finish(false, `closed before reply (code ${code})`));
  });
}

async function kick() {
  try {
    const url = `${cfg.hubUrl.replace(/\/$/, '')}/api/machine/${cfg.machine}/kick`;
    const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${cfg.token}` } });
    const body = await res.json().catch(() => ({}));
    log(`kick: HTTP ${res.status} ${JSON.stringify(body)}`);
  } catch (e) {
    log(`kick failed: ${e.message}`);
  }
}

// Kill only THIS repo's own bridge.js — matched by walking the process tree
// down from this repo's own run-hidden.vbs supervisor (identified by its
// unique full path), never by a text match on "bridge.js" alone.
function recycleLocalBridge() {
  // Match the supervisor by its OWN FULL SCRIPT PATH (this repo's own
  // run-hidden.vbs), never by "any wscript.exe mentioning that folder".
  //
  // 2026-08-22, caught by an end-to-end test: the loose $root match also matched
  // THIS watchdog's own launcher, which Task Scheduler invokes as
  //   run_hidden_cwd.vbs "<bridge folder>" "<...>MothershipBridgeWatchdog.cmd"
  // -- that command line contains the bridge folder too. The walk then went
  // wrapper -> cmd.exe -> node.exe and killed the watchdog MID-RECYCLE (exit
  // -1, log ending mid-sentence, bridge left down). It was survivable only
  // while run_hidden_cwd.vbs was fire-and-forget, because the wrapper had
  // already exited by the time we looked; the moment that wrapper started
  // waiting to report real exit codes, this became self-immolation.
  //
  // The header comment above always claimed "found by its unique full path" --
  // the code just never did it. It does now.
  const supPath = path.join(ROOT, 'run-hidden.vbs');
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$supPath = '${supPath.replace(/'/g, "''")}'
$self = ${process.pid}
$sup = Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" | Where-Object { $_.CommandLine -like "*$supPath*" }
if (-not $sup) { Write-Output "NO_SUPERVISOR_FOUND"; exit 0 }
$killed = @()
$denied = @()
foreach ($s in $sup) {
  $cmdChildren = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($s.ProcessId)"
  foreach ($c in $cmdChildren) {
    $nodeChildren = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($c.ProcessId) AND Name='node.exe'"
    foreach ($n in $nodeChildren) {
      if ($n.ProcessId -eq $self) { continue }  # never recycle the watchdog itself
      # taskkill /t, not Stop-Process (fresh-eyes #10, v1.9.19): Stop-Process
      # killed only node.exe and every CLI grandchild (claude/grok/agy, their
      # MCP servers) survived the recycle, still holding native session ids.
      # Q6: a pid counts as killed ONLY when taskkill said so. The old code
      # appended it regardless and reported KILLED on an "Access is denied".
      & taskkill.exe /pid $n.ProcessId /t /f | Out-Null
      if ($LASTEXITCODE -eq 0) { $killed += $n.ProcessId } else { $denied += ("{0}:exit{1}" -f $n.ProcessId, $LASTEXITCODE) }
    }
  }
}
if ($killed.Count -eq 0 -and $denied.Count -gt 0) { Write-Output ("DENIED " + ($denied -join ",")) }
elseif ($killed.Count -eq 0) { Write-Output "NO_NODE_CHILD_FOUND" }
else { Write-Output (("KILLED " + ($killed -join ",")) + $(if ($denied.Count) { " DENIED " + ($denied -join ",") } else { "" })) }
`.trim();
  const tmpFile = path.join(os.tmpdir(), `ms-watchdog-recycle-${Date.now()}.ps1`);
  try {
    fs.writeFileSync(tmpFile, psScript, 'utf8');
    // 45s, not 15s: the machine is BY DEFINITION sick when this runs, and
    // 2026-08-17 it failed with `spawnSync powershell.exe ETIMEDOUT` — the box
    // was so memory-starved it could not launch PowerShell inside 15s, so the
    // self-heal died exactly when it was needed and logged "needs manual
    // attention" instead of recovering.
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpFile], {
      encoding: 'utf8', timeout: 45_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    log(`recycle (watchdog at ${SELF_IL} integrity): ${out}`);
    if (/^KILLED/.test(out)) return true;
    if (/^DENIED/.test(out)) {
      // Windows refused the kill: an elevated bridge, a non-elevated watchdog.
      // The taskkill fallback would be refused the same way, so do not pretend.
      lastKillDenied = `taskkill refused (${out}) — this watchdog runs at ${SELF_IL} integrity and cannot kill an elevated bridge; the task must run at Highest (bridge\\tools\\elevate-tasks.ps1)`;
      log(`recycle: ${lastKillDenied}`);
      return false;
    }
    log('recycle: PowerShell ran but killed nothing — trying taskkill fallback');
  } catch (e) {
    log(`recycle: PowerShell path failed (${e.message}) — trying taskkill fallback`);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
  return recycleViaTaskkill();
}

/**
 * Last-resort recycle for a machine too starved to start PowerShell.
 * taskkill.exe is a tiny native binary with none of PowerShell's startup cost,
 * so it still runs when the heavier path cannot. It cannot walk the process
 * tree, so it targets the supervisor's node child by PID discovered from
 * bridge.js's own pidfile-equivalent: the node process whose command line we
 * can read via `wmic`-free `tasklist`. If even that fails there is nothing
 * further this script can do without a human.
 */
function recycleViaTaskkill() {
  try {
    // /FI on IMAGENAME is cheap; /V gives the window title column we ignore.
    const list = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq node.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', timeout: 30_000, windowsHide: true,
    });
    const pids = list.split('\n')
      .map((l) => (/^"node\.exe","(\d+)"/.exec(l.trim()) || [])[1])
      .filter(Boolean);
    if (!pids.length) { log('taskkill fallback: no node.exe found'); return false; }
    // We cannot tell WHICH node is the bridge from tasklist alone, and killing
    // every node on this box would take out unrelated workers. Only proceed
    // when the bridge recorded its own pid.
    let bridgePid = null;
    try { bridgePid = String(JSON.parse(fs.readFileSync(PIDFILE, 'utf8')).pid || ''); } catch {}
    if (bridgePid && Number(bridgePid) === process.pid) {
      log('taskkill fallback: pidfile points at THIS process — refusing to kill the watchdog');
      return false;
    }
    if (!bridgePid || !pids.includes(bridgePid)) {
      log(`taskkill fallback: no usable bridge pid (pidfile=${bridgePid || 'none'}) — refusing to kill ${pids.length} unrelated node processes`);
      return false;
    }
    execFileSync('taskkill.exe', ['/PID', bridgePid, '/T', '/F'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    log(`taskkill fallback: KILLED ${bridgePid}`);
    return true;
  } catch (e) {
    log(`taskkill fallback failed: ${e.message}`);
    return false;
  }
}

/**
 * The rung that was missing from this whole ladder.
 *
 * Every step above only RECYCLES a bridge that is already running — kick the
 * socket, kill the node child, let the supervisor respawn it. All of that is
 * useless when the supervisor itself is gone, and on 2026-08-22 that is exactly
 * what happened: the MothershipBridge task sat in state `Ready` (terminated by
 * a Stop back on 08/19), so there was no supervisor and no node child. This
 * script then logged NO_SUPERVISOR_FOUND -> "cannot self-heal further" once
 * every 5 minutes for 12.5 hours while the machine was awake the entire time.
 *
 * Starting the scheduled task is safe to call unconditionally: the task is
 * registered MultipleInstances=IgnoreNew, and run-hidden.vbs carries its own
 * live-process single-instance guard. So we do not try to detect whether the
 * supervisor is alive (that detection is what failed) — we just ask Windows to
 * ensure it is running and let both guards no-op if it already is.
 */
function coldStart() {
  try {
    execFileSync('schtasks.exe', ['/run', '/tn', 'MothershipBridge'], {
      encoding: 'utf8', timeout: 30_000, windowsHide: true,
    });
    log('cold start: asked Task Scheduler to run MothershipBridge');
    return true;
  } catch (e) {
    // 0x41301 ("already running") arrives here as a non-zero exit; that is a
    // success for our purposes — the supervisor is up, which is all we wanted.
    const txt = `${e.stdout || ''}${e.stderr || ''}${e.message || ''}`;
    if (/already running|0x41301/i.test(txt)) { log('cold start: task already running'); return true; }
    log(`cold start FAILED: ${txt.trim().slice(0, 200)}`);
    return false;
  }
}

/**
 * Reach a human. A watchdog whose only output is a local logfile cannot report
 * its own defeat — see the 12.5-hour outage above. Routed through the hub's
 * /api/alert (NOT through this machine's bridge socket, which is usually the
 * very thing that is broken).
 */
async function alert(title, body) {
  try {
    const res = await fetch(`${cfg.hubUrl}/api/alert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({ machine: cfg.machine, title, body, tag: 'bridge-watchdog' }),
      signal: AbortSignal.timeout(15_000),
    });
    log(`alert: HTTP ${res.status}`);
  } catch (e) {
    log(`alert FAILED: ${e.message}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Same round-trip as probe(), but also asks for sys.stats — used only by the
// nightly path to check activeRuns before recycling, so a preventive restart
// never lands mid-turn on a live session.
function probeStats() {
  return new Promise((resolve) => {
    let done = false;
    let ws;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { ws && ws.terminate(); } catch {}
      resolve(result);
    };
    try {
      const wsUrl = `${cfg.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/api/machine/${cfg.machine}/ws`;
      ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${cfg.token}` } });
    } catch (e) { return finish(null); }
    const timer = setTimeout(() => finish(null), RPC_TIMEOUT_MS);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'client.hello' }));
      ws.send(JSON.stringify({ type: 'sys.stats', id: 'watchdog-stats' }));
    });
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.id === 'watchdog-stats') { clearTimeout(timer); finish(m.stats || null); }
    });
    ws.on('error', () => { clearTimeout(timer); finish(null); });
    ws.on('close', () => finish(null));
  });
}

// Nightly preventive recycle (Scheduled Task MothershipBridgeNightlyRestart,
// once/night in a low-activity window): clears any slow memory/resource creep
// before it causes a live freeze, the way today's unhealthy-bridge incidents
// went. Only fires when the bridge is healthy AND idle — if it's unresponsive,
// defer to the normal escalation ladder (main()); if sessions are actively
// running, skip and retry next scheduled night rather than kill mid-turn.
async function nightlyMain() {
  const health = await probe();
  if (!health.ok) {
    log(`nightly check: bridge already unhealthy (${health.detail}) — running normal recovery instead of a plain recycle`);
    return main();
  }
  const stats = await probeStats();
  const activeRuns = stats ? stats.activeRuns : null;
  if (activeRuns) {
    log(`nightly recycle skipped: ${activeRuns} session(s) actively running — will retry next scheduled night`);
    return;
  }
  log(`nightly preventive recycle: bridge healthy and idle, recycling anyway to clear any slow creep (watchdog at ${SELF_IL} integrity)`);
  lastKillDenied = null;
  const killed = recycleLocalBridge();
  saveState({ lastRecycleAt: Date.now() });
  if (!killed) {
    if (lastKillDenied) {
      log(`nightly recycle: NOT DONE — ${lastKillDenied}`);
      await alert('Workstation bridge: nightly restart refused', `The watchdog task runs at ${SELF_IL} integrity and Windows refused to stop the elevated bridge. Run bridge\\tools\\elevate-tasks.ps1 as admin once.`);
    } else {
      log('nightly recycle: no local bridge process found to kill');
    }
    return;
  }
  await sleep(20000);
  const after = await probe();
  log(after.ok
    ? `nightly recycle: recovered cleanly (${after.detail})`
    : `nightly recycle: STILL UNHEALTHY after recycle (${after.detail}) — needs manual attention`);
}

/**
 * Re-probe until healthy or the budget runs out.
 * A restarted bridge is NOT back in 20s: run-hidden.vbs sleeps 5s before it
 * respawns node, then the process connects and runs stuck-recovery (2.5s) +
 * boot rehydrate across ~28 sessions. The old single 20s check declared
 * "needs manual attention" on a bridge that was merely still booting
 * (2026-08-17 outage), which is a false alarm that also reads as a dead
 * machine in the log. Poll instead, and report the moment it answers.
 */
async function waitForHealthy(budgetMs, label) {
  const deadline = Date.now() + budgetMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    const r = await probe();
    if (r.ok) {
      log(`recovered after ${label} (${Math.round((budgetMs - (deadline - Date.now())) / 1000)}s, probe ${attempt}): ${r.detail}`);
      return true;
    }
    if (Date.now() >= deadline) break;
    await sleep(10_000);
  }
  return false;
}

async function main() {
  const first = await probe();
  if (first.ok) {
    log(`healthy: ${first.detail}`);
    return;
  }
  log(`UNHEALTHY: ${first.detail}`);

  const state = loadState();
  const sinceLast = Date.now() - (state.lastRecycleAt || 0);
  const recycleAllowed = sinceLast >= COOLDOWN_MS;

  // The kick is cheap and non-destructive — it just closes the hub-side socket
  // so the bridge reconnects. Only the PROCESS RECYCLE needs a cooldown. The
  // old code returned early on cooldown and did nothing at all for 10 minutes
  // while the machine sat unusable (2026-08-17).
  await kick();
  if (await waitForHealthy(30_000, 'kick')) return;

  if (!recycleAllowed) {
    log(`still unhealthy, but recycle is on cooldown (${Math.round((COOLDOWN_MS - sinceLast) / 1000)}s left) — kicked only, will retry next tick`);
    return;
  }

  log(`still unhealthy after kick — recycling local bridge process (watchdog at ${SELF_IL} integrity)`);
  lastKillDenied = null;
  const killed = recycleLocalBridge();
  saveState({ lastRecycleAt: Date.now() });
  if (!killed && lastKillDenied) {
    // A cold start cannot help here: the supervisor is alive and its bridge is
    // the thing we could not stop. Say so and reach a human.
    log(`could not recycle: ${lastKillDenied} — needs manual attention`);
    await alert('Workstation bridge unhealthy — watchdog cannot restart it', `Windows refused the kill: the watchdog task runs at ${SELF_IL} integrity and the bridge is elevated. Run bridge\\tools\\elevate-tasks.ps1 as admin, or restart the MothershipBridge task by hand.`);
    return;
  }

  // Killing only helps if something respawns. Ensure the supervisor exists —
  // idempotent, so it covers all three states: supervisor alive (no-op),
  // supervisor dead after our kill (respawn), supervisor never there at all
  // (the cold-start case that stranded this machine for 12.5h).
  const started = coldStart();

  if (!killed && !started) {
    log('could not recycle AND could not cold-start the task — needs manual attention');
    await alert('Workstation bridge is DOWN', 'Self-heal failed: no bridge process to recycle and the scheduled task would not start. Needs hands.');
    return;
  }

  // Generous budget: supervisor respawn + connect + rehydrate. Anything under
  // ~90s here just manufactures false alarms.
  if (!await waitForHealthy(150_000, killed ? 'recycle' : 'cold start')) {
    log('STILL UNHEALTHY 150s after self-heal — needs manual attention');
    await alert('Workstation bridge still down', 'Recycle + cold start both ran, bridge did not come back within 150s. Needs hands.');
  }
}

const NIGHTLY = process.argv.includes('--nightly');
(NIGHTLY ? nightlyMain() : main()).catch((e) => log(`watchdog crashed: ${e.message}`));
