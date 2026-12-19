// Slice 4.0 — the de-elevation launch probe (node side of operator-launch.exe).
//
// The exe (hand/operator-launch.cs → hand/bin/operator-launch.exe, compiled ON
// THE BOX by build-operator-launch.ps1, never packed — same bin dir as hand.exe)
// measures which Windows launch mechanism hands a child a de-elevated, Medium,
// same-session token. This module owns the exe's lifecycle the way lib/hand.js
// owns hand.exe: build-if-stale by sha, run `--probe`, parse the one JSON
// document, choose the winning route by the gate, and persist it. It spawns NO
// claude, wires nothing into the live path, and runs only on op.probe (Lenny-
// driven). The probe child the exe launches is fixed and benign
// (cmd /c echo PROBE-OK && whoami /groups) — this side never launches anything
// but the probe exe, and in tests even that is an injected fake.
//
// Everything fails CLOSED: a Medium bridge, a missing/stale exe, a failed build,
// or no passing candidate all return a law-2 row by name and leave the machine
// byte-for-byte unchanged. Consuming the winner to launch a held child is
// 4.1–4.3, behind its own gate — not here.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const OP_DIR = path.join(__dirname, '..', '..', 'hand');          // source + build script live beside hand.cs
const DATA_DIR = path.join(__dirname, '..', '..', 'data', 'operator');
const CAP_MS = 60_000;                                            // overall node cap; the 10 s per-candidate kill lives in the exe

let deps = {
  exePath: path.join(OP_DIR, 'bin', 'operator-launch.exe'),
  srcPath: path.join(OP_DIR, 'operator-launch.cs'),
  stampPath: path.join(OP_DIR, 'bin', 'operator-launch.exe.src.sha256'),
  buildScript: path.join(OP_DIR, 'build-operator-launch.ps1'),
  dataDir: DATA_DIR,
  // Elevation gate: a Medium bridge cannot fetch the tokens the ladder needs.
  bridgeToken: (cb) => cb({ il: 'unknown', elevated: null }),
  // Injectable so tests drive a fake exe and never touch the real one / a real token / a real kill.
  spawn: (cmd, args, opts) => spawn(cmd, args, opts),
  build: (script, cb) => execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
    windowsHide: true, timeout: 180_000, encoding: 'utf8', cwd: OP_DIR, maxBuffer: 4 * 1024 * 1024,
  }, (err, out, serr) => cb(err ? { error: String((serr || '').trim() || (out || '').trim() || err.message).slice(-400) } : { ok: true, out })),
  kill: (child) => { try { child.kill(); } catch { /* a dead child is fine */ } },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (t) => clearTimeout(t),
  now: () => Date.now(),
  log: (line) => console.log(line),
  capMs: CAP_MS,
  receiptMs: 20_000,          // launchHeld: how long to wait for the one receipt line
};
const RECEIPT_CAP_BYTES = 64 * 1024;
function configure(d) { deps = { ...deps, ...d }; }
function settings() { return { ...deps }; }

function readToken() {
  return new Promise((resolve) => {
    try { deps.bridgeToken((t) => resolve(t || { il: 'unknown', elevated: null })); }
    catch (e) { resolve({ il: 'unknown', elevated: null, error: e.message }); }
  });
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Is operator-launch.exe present and built from today's operator-launch.cs? Read-only. */
function exeState() {
  const present = fs.existsSync(deps.exePath);
  if (!fs.existsSync(deps.srcPath)) {
    return { present, stale: true, reason: 'hand/operator-launch.cs missing — cannot build or verify operator-launch.exe' };
  }
  let src;
  try { src = sha256File(deps.srcPath); } catch (e) { return { present, stale: true, reason: `hand/operator-launch.cs unreadable: ${e.code || e.message}` }; }
  if (!present) return { present, stale: true, srcSha: src, reason: 'operator-launch.exe missing' };
  let stampHex = null;
  try {
    stampHex = (fs.readFileSync(deps.stampPath, 'utf8').replace(/^﻿/, '').trim().split(/\s+/)[0] || '').toLowerCase();
  } catch { /* no stamp = stale */ }
  if (!stampHex) return { present, stale: true, srcSha: src, reason: 'operator-launch.exe stale (no source stamp)' };
  if (stampHex !== src) return { present, stale: true, srcSha: src, stamp: stampHex, reason: 'operator-launch.exe stale (built from a different operator-launch.cs)' };
  return { present, stale: false, srcSha: src, reason: null };
}

let building = null;
function runBuild() {
  if (building) return building;
  building = new Promise((resolve) => {
    if (!fs.existsSync(deps.buildScript)) return resolve({ error: 'hand/build-operator-launch.ps1 missing' });
    try { deps.build(deps.buildScript, (r) => resolve(r || { error: 'no result' })); } catch (e) { resolve({ error: e.message }); }
  }).finally(() => { building = null; });
  return building;
}

/** Make the exe current; rebuild once if stale. A failure is named, never silent. */
async function ensureExe() {
  const s = exeState();
  if (!s.stale) return { ok: true };
  if (!fs.existsSync(deps.srcPath)) return { ok: false, reason: s.reason };   // src missing → "operator-launch.cs missing …"
  const b = await runBuild();
  if (b.error) return { ok: false, reason: `${s.reason} — build-operator-launch.ps1 failed: ${b.error}` };
  const again = exeState();
  if (again.stale) return { ok: false, reason: `${again.reason} — still stale after build-operator-launch.ps1` };
  deps.log(`[operator] rebuilt operator-launch.exe (${s.reason})`);
  return { ok: true, rebuilt: true };
}

/** Run operator-launch.exe --probe with the overall cap; return { ok, doc } or a named error row. */
function runProbeExe() {
  return new Promise((resolve) => {
    let child;
    let timer = null;
    let done = false;
    const finish = (r) => { if (done) return; done = true; if (timer) deps.clearTimer(timer); resolve(r); };
    try {
      child = deps.spawn(deps.exePath, ['--probe'], { windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, status: 'error', reason: `operator-launch.exe spawn failed: ${e.code || e.message}` });
    }
    let out = '';
    let err = '';
    if (child.stdout) child.stdout.on('data', (d) => { out += d; });
    if (child.stderr) child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish({ ok: false, status: 'error', reason: `operator-launch.exe spawn failed: ${e.code || e.message}` }));
    child.on('close', () => {
      const text = out.trim();
      if (!text) return finish({ ok: false, status: 'error', reason: `operator-launch.exe produced no output${err ? ` (stderr: ${err.trim().slice(-200)})` : ''}` });
      let doc;
      try { doc = JSON.parse(text); } catch (e) { return finish({ ok: false, status: 'error', reason: `operator-launch.exe stdout was not JSON: ${e.message}` }); }
      if (!doc || !Array.isArray(doc.candidates)) return finish({ ok: false, status: 'error', reason: 'operator-launch.exe JSON missing candidates[]' });
      finish({ ok: true, doc });
    });
    // Overall cap. On fire: resolve the error FIRST, then kill through the
    // injectable so a test never lets a fake pid reach a real kill.
    timer = deps.setTimer(() => {
      finish({ ok: false, status: 'error', reason: `operator-launch.exe exceeded the ${Math.round(deps.capMs / 1000)}s cap` });
      deps.kill(child);
    }, deps.capMs);
  });
}

// The winner is the first candidate that de-elevated as designed: integrity
// Medium, elevationType not Full, same TS session as the host, and the PROBE-OK
// marker read back off the child's own stdout. null when none passes — the exe
// JSON is kept intact so the reader sees every candidate's error.
function chooseWinner(doc) {
  const host = (doc && doc.host) || {};
  for (const c of (doc && doc.candidates) || []) {
    if (!c || c.attempted === false) continue;
    const isMedium = String(c.integrity || '').toLowerCase() === 'medium';
    const notFull = String(c.elevationType || '').toLowerCase() !== 'full';
    const sessionMatch = c.sessionId != null && host.sessionId != null && c.sessionId === host.sessionId;
    const marker = !!(c.stdio && c.stdio.marker === true);
    if (isMedium && notFull && sessionMatch && marker) return c.name;
  }
  return null;
}

function probeFile() { return path.join(deps.dataDir, 'launch-probe.json'); }

function persist(obj) {
  try {
    fs.mkdirSync(deps.dataDir, { recursive: true });
    const file = probeFile();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    deps.log(`[operator] launch probe: could not persist: ${e.code || e.message}`);
    return false;
  }
}

let inflight = null;

async function doProbe() {
  const ensured = await ensureExe();
  if (!ensured.ok) return { ok: false, status: 'error', reason: ensured.reason };
  const r = await runProbeExe();
  if (!r.ok) return r;                                  // already a named error row
  const doc = r.doc;
  const winner = chooseWinner(doc);
  const result = {
    candidates: doc.candidates, host: doc.host || null, exeSha256: doc.exeSha256 || null, at: doc.at || new Date(deps.now()).toISOString(), winner,
  };
  persist(result);
  if (winner) {
    const c = doc.candidates.find((x) => x && x.name === winner) || {};
    deps.log(`[operator] launch probe: winner ${winner} (il=${c.integrity} session=${c.sessionId})`);
  } else {
    deps.log('[operator] launch probe: no candidate passed');
  }
  return { ok: true, status: 'done', reason: null, ...result };
}

/**
 * op.probe's worker. Refuses a non-High bridge and a concurrent run; otherwise
 * builds-if-stale, runs the exe, chooses the winner, persists, and returns the
 * probe JSON + winner as a law-2 row. Read-only: writes only the exe stamp and
 * data/operator/launch-probe.json.
 */
async function probe(p = {}) {
  const t = await readToken();
  if (t.elevated !== true) {
    return { ok: false, status: 'refused', reason: `not elevated: ${t.il || 'unknown'}` };
  }
  if (inflight) {
    return { ok: false, status: 'busy', reason: 'busy: a launch probe is already running' };
  }
  const run = doProbe().catch((e) => ({ ok: false, status: 'error', reason: `launch probe threw: ${e && e.message ? e.message : String(e)}` }));
  inflight = run;
  try { return await run; } finally { if (inflight === run) inflight = null; }
}

/** Read-only: exe freshness, whether a probe is running, and the last persisted result. */
function status() {
  const ex = exeState();
  let last = null;
  try { last = JSON.parse(fs.readFileSync(probeFile(), 'utf8')); } catch { /* none yet */ }
  return { exe: { present: ex.present, stale: ex.stale, reason: ex.reason }, running: !!inflight, last };
}

/**
 * Slice 4.3 — hold ONE Medium child (claude) through operator-launch.exe
 * `--launch` (the proven b3 shell-token route). brain.js is the only caller.
 *
 * It spawns the exe WITH the caller's scrubbed env (so the exe never merges a
 * separate High env — lens 8), passes the child's exe/args/cwd on the exe's own
 * argv (node does the Windows quoting; the exe re-quotes for claude), reads
 * exactly ONE `RECEIPT {json}` line off the front of stdout with a byte cap and
 * a timeout, pauses the stream and UNSHIFTS every byte after that newline so
 * held.js sees claude's stream byte-exact (R8). The returned kill() is the ONLY
 * kill — it terminates the exe, whose KILL_ON_JOB_CLOSE job then reaps claude
 * and its MCP child. Fails CLOSED and by name; spawns nothing but the exe.
 *
 * opts: { exe, args[], cwd, env, envFile, envScrubClaude?, log? }
 * -> { ok:true, child, receipt, kill } | { ok:false, status, reason }
 */
async function launchHeld(opts = {}) {
  const { exe, args = [], cwd, env, envFile } = opts;
  if (!exe) return { ok: false, status: 'error', reason: 'launchHeld: no child exe given' };
  const t = await readToken();
  if (t.elevated !== true) return { ok: false, status: 'refused', reason: `not elevated: ${t.il || 'unknown'} — CARL launches only from the elevated bridge` };
  const ensured = await ensureExe();
  if (!ensured.ok) return { ok: false, status: 'error', reason: ensured.reason };

  // NB: the flag is --envfile, not --env-file, because the test harness runs
  // the fake exe through node, and node 20+ reserves --env-file for itself.
  const exeArgs = ['--launch', '--child-exe', exe];
  if (cwd) exeArgs.push('--cwd', cwd);
  if (envFile) exeArgs.push('--envfile', envFile);
  exeArgs.push('--', ...args);

  let child;
  try {
    child = deps.spawn(deps.exePath, exeArgs, { windowsHide: true, env: env || undefined });
  } catch (e) {
    return { ok: false, status: 'error', reason: `operator-launch.exe --launch spawn failed: ${e.code || e.message}` };
  }

  return await new Promise((resolve) => {
    let settled = false;
    const bufs = [];
    let total = 0;
    let err = '';
    let timer = null;
    const kill = () => { try { deps.kill(child); } catch { /* a dead child is fine */ } };

    function cleanup() {
      if (timer) { deps.clearTimer(timer); timer = null; }
      if (child.stdout) child.stdout.removeListener('data', onData);
      if (child.stderr) child.stderr.removeListener('data', onErr);
      child.removeListener('error', onSpawnErr);
      child.removeListener('exit', onExit);
      child.removeListener('close', onExit);
    }
    const finishFail = (reason) => {
      if (settled) return; settled = true;
      cleanup();
      kill();                                     // through the injectable; never a pid
      resolve({ ok: false, status: 'error', reason });
    };
    const finishOk = (headBuf, restBuf) => {
      if (settled) return; settled = true;
      cleanup();
      let line = headBuf.toString('utf8').replace(/\r$/, '');
      if (line.startsWith('RECEIPT ')) line = line.slice('RECEIPT '.length);
      let receipt;
      try { receipt = JSON.parse(line); } catch (e) { kill(); return resolve({ ok: false, status: 'error', reason: `operator-launch.exe receipt line was not JSON: ${e.message}` }); }
      // Hand the stream to held.js byte-exact: pause, and unshift everything
      // after the receipt newline so the first stream-json line is intact (R8).
      try { child.stdout.pause(); } catch { /* */ }
      if (restBuf && restBuf.length) { try { child.stdout.unshift(restBuf); } catch { /* */ } }
      resolve({ ok: true, child, receipt, kill });
    };
    const onData = (chunk) => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const nl = b.indexOf(0x0a);
      if (nl < 0) {
        bufs.push(b); total += b.length;
        if (total > RECEIPT_CAP_BYTES) finishFail(`operator-launch.exe sent ${total} bytes with no receipt newline (cap ${RECEIPT_CAP_BYTES})`);
        return;
      }
      finishOk(Buffer.concat([...bufs, b.slice(0, nl)]), b.slice(nl + 1));
    };
    const onErr = (d) => { if (err.length < 4096) err += Buffer.isBuffer(d) ? d.toString('utf8') : String(d); };
    const onExit = (code) => finishFail(`operator-launch.exe exited (${code}) before a receipt${err ? `: ${err.trim().slice(-400)}` : ''}`);
    const onSpawnErr = (e) => finishFail(`operator-launch.exe --launch error: ${e.code || e.message}`);

    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onErr);
    child.on('error', onSpawnErr);
    child.on('exit', onExit);
    child.on('close', onExit);
    timer = deps.setTimer(() => finishFail(`operator-launch.exe sent no receipt within ${Math.round(deps.receiptMs / 1000)} s${err ? `: ${err.trim().slice(-200)}` : ''}`), deps.receiptMs);
  });
}

function _reset() { inflight = null; building = null; }

module.exports = { configure, settings, probe, status, exeState, ensureExe, chooseWinner, launchHeld, _reset };
