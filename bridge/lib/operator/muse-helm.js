'use strict';
// CARL's Muse helm (Meta Muse Code), the zero-turn + evidence half.
// Mirrors codex-helm.js/codex-turn.js, adapted to what Muse Code 1.4.7
// actually does (measured live on this machine, 2026-10-12/13):
//   - The door mounts per run with ONE -c override (settings dialect, JSON
//     value): -c mcpServers.mothership={"transport":"stdio","command":<node>,
//     "args":[<mcp-server.mjs>],"env":{"MOTHERSHIP_OP_TOKEN":"${MOTHERSHIP_OP_TOKEN}"}}
//     The token is never a literal value: Muse expands a whole-value ${VAR}
//     from the child's env (the launch env file carries it). A whole-map
//     `mcpServers=...` override is refused by the CLI (measured, exit 2).
//   - Zero model turns are provable: an `--provider echo` exec still spawns
//     the door, and its session record (runtime.mcp_tool_identity_catalog in
//     ~/.local/share/muse/sessions/YYYY/MM/DD/<id>/session.jsonl) lists
//     mcp__mothership__* — measured with the real mcp-server.mjs.
//   - A real turn's native record proves the rest: runtime.session.metadata
//     (workspace_root, provider_id "meta", model_id, build.semver),
//     run.model.configured after the send, and the MCP catalog. Muse has no
//     `login status` CLI: the login is ~/.config/muse/auth.json, read as a
//     file (never its value), exactly like the other helms' auth proofs.
//   - Turns are one exec per message, prompt via --prompt-file (never argv,
//     never stdin: the Windows launcher breaks on a bare '-'), resumed with
//     --session-id <uuid>. --yolo is unconditional (Lenny's standing rule).
// PURE: every launch, clock and file read is the caller's (brain.js); nothing
// here spawns (except through the caller's launch), kills, or runs at require.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { mask } = require('./oplog');

const DOOR = 'mothership';
const TOKEN_ENV = 'MOTHERSHIP_OP_TOKEN';
const DEFAULT_MODEL = 'muse-wonder-full-1.0';
const MODEL_RE = /^muse-[a-z0-9][a-z0-9._-]{0,58}$/i;
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const EXE_RE = /(^|[\\/])muse(?:-bin-[^\\/]+)?\.exe$/i;
const STEP_TIMEOUT_MS = 30_000;
const EXIT_GRACE_MS = 250;
const OUT_CAP = 4000;
const RAW_CAP = 2 * 1024 * 1024;
const PROBE_MARKER = 'PROBE-OK';
const CAPABILITIES = Object.freeze({ receipt: 'muse-run-started', interrupt: false, steer: false, sendMessage: false, perTurnProcess: true });
const SELF_CHECK = `You are CARL, now using Muse (Meta Muse). This is the one-turn Muse self-check, including "what is running?".
Call mcp__mothership__helm_status and mcp__mothership__fleet_list once each. Quote what those calls actually returned, briefly naming what is running. A refusal is a refusal; never invent a successful connection. Do not message, spawn, close, edit or schedule anything during this check. Do not inspect credentials.
State these limits plainly: this helm has a run-started receipt, not Claude's replay echo; it has no SendMessage gate, no Send now and no acknowledged interrupt. Stop ends only its current process. End with the usual plain-English summary. The bridge judges the CLI's native session record and the actual door calls, not your claims.`;

/** The door's per-run -c override. The token goes by ${VAR} name only. Pure. */
function doorOverrides({ nodeExe, serverPath } = {}) {
  const entry = { transport: 'stdio', command: String(nodeExe), args: [String(serverPath)], env: { [TOKEN_ENV]: '${' + TOKEN_ENV + '}' } };
  return ['-c', `mcpServers.${DOOR}=${JSON.stringify(entry)}`];
}

function checkModel(model) {
  if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new Error('Muse model must be a Muse model id');
  return model;
}

/**
 * One exec turn's argv (or the probe's echo run). The prompt rides a file the
 * caller wrote; sessionId resumes. `echo:true` is the probe only — a real
 * CARL turn never carries it. Pure.
 */
function argsFor({ sessionId, model = DEFAULT_MODEL, nodeExe, serverPath, promptFile, echo = false } = {}) {
  checkModel(model);
  if (sessionId != null && !UUID_RE.test(sessionId)) throw new Error('invalid Muse session id');
  if (typeof promptFile !== 'string' || !promptFile) throw new Error('a prompt file is required');
  return ['exec', '--json', '--yolo', '--prompt-file', promptFile,
    ...(echo ? ['--provider', 'echo'] : []),
    ...(sessionId ? ['--session-id', sessionId] : []),
    // --model refuses an echo run (measured: "--model requires --provider
    // meta or local"), and echo ignores the model; its proof is the record.
    ...(echo ? [] : ['--model', model]), ...doorOverrides({ nodeExe, serverPath })];
}

/** The launch-settings hash: model + door shape + the door's code. No prompt file, no session id, no token. Pure. */
function launchHash({ model, nodeExe, serverPath, cwd, read = fs.readFileSync } = {}) {
  const args = argsFor({ model, nodeExe, serverPath, promptFile: '<prompt-file>' });
  return crypto.createHash('sha256').update(JSON.stringify({ args, cwd, server: read(serverPath, 'utf8') })).digest('hex');
}

/**
 * The exe the Muse runner's resolver returned → its stamp, or a refusal by
 * name. Only an absolute path to an existing muse-bin-*.exe passes: the
 * resolver's last resort is the bare word 'muse' (a PATH lookup through the
 * .cmd shim, whose argv breaks under a supervisor).
 */
function checkExe(p, { statFile } = {}) {
  const s = typeof p === 'string' ? p.trim() : '';
  if (!s || !path.win32.isAbsolute(s) || !/^[A-Za-z]:[\\/]/.test(s)) {
    return { ok: false, reason: `the Muse resolver returned ${JSON.stringify(s.slice(0, 160) || null)}, not an absolute path to the muse exe: the helm never launches a PATH lookup` };
  }
  if (!EXE_RE.test(s)) return { ok: false, reason: `the Muse resolver returned ${s.slice(0, 200)}, which is not a muse exe` };
  let st;
  try { st = statFile(s); } catch (e) { return { ok: false, reason: `the muse exe is not at ${s.slice(0, 200)} (${e.code || e.message}): it may have moved on update; the next resolve finds the new folder` }; }
  if (!st || (typeof st.isFile === 'function' && !st.isFile())) return { ok: false, reason: `${s.slice(0, 200)} is not a file` };
  return { ok: true, path: s, size: Number(st.size), mtimeMs: Number(st.mtimeMs), binDir: path.win32.basename(path.win32.dirname(s)) };
}

/** ~/.config/muse/auth.json → the login exists (subscription). The token lives at providers.meta.access_token (measured 1.4.7); a flat shape is accepted too. Never a value. Pure. */
function authProof(authDir, read = fs.readFileSync) {
  try {
    const a = JSON.parse(read(path.join(authDir, 'auth.json'), 'utf8'));
    const meta = a && a.providers && typeof a.providers === 'object' ? a.providers.meta : null;
    const ok = !!(a && typeof a === 'object' && ((meta && (meta.access_token || meta.subs_active === true)) || a.access_token || a.token || a.refresh_token));
    return { ok, mode: ok ? 'subscription' : 'none' };
  } catch { return { ok: false, mode: 'unread' }; }
}

/** "Muse Code 1.4.7 (1.4.7-R6101.1)" → "1.4.7"; anything else → null. Pure. */
function parseVersion(text) {
  const m = String(text || '').match(/\b(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.]+)?\b/);
  return m ? m[1] : null;
}

/** cmd's `echo PROBE-OK && set` → the env's KEY names only, judged. Never a value. Pure. */
function parseEnvReadBack(text, isForbiddenEnvKey) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim());
  const marker = lines.some((l) => l === PROBE_MARKER);
  const keys = lines.filter((l) => /^[^=\s]+=/.test(l)).map((l) => l.split('=')[0]);
  const dirtyKeys = keys.filter((k) => isForbiddenEnvKey(k));
  const bridgeMark = lines.some((l) => /^MOTHERSHIP_BRIDGE=1$/i.test(l));
  return { marker, dirtyKeys, bridgeMark, keys: keys.length, clean: marker && bridgeMark && dirtyKeys.length === 0 };
}

/** An echo run's stdout → its session id (the session stream's id). Pure. */
function parseEchoSession(stdout) {
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && ev.stream && ev.stream.kind === 'session' && UUID_RE.test(String(ev.stream.id || ''))) return ev.stream.id;
    } catch { /* not JSON */ }
  }
  return null;
}

/* -------------------------------------------------------- native record --- */

const normPath = (p) => path.win32.normalize(String(p || '').replace(/^\\\\\?\\(?:UNC\\)?/i, '')).toLowerCase().replace(/[\\/]+$/, '');

/** session.jsonl under <root>/YYYY/MM/DD/<id>/, or null. Bounded walk (depth ≤ 3 dirs). */
function findRecord(root, sessionId, { readdir = fs.readdirSync } = {}) {
  if (!UUID_RE.test(String(sessionId || ''))) return null;
  const walk = (dir, depth) => {
    let rows; try { rows = readdir(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of rows) {
      if (!e.isDirectory()) continue;
      if (e.name === sessionId) {
        const f = path.join(dir, e.name, 'session.jsonl');
        try { fs.statSync(f); return f; } catch { return null; }
      }
      if (depth < 3) {
        const found = walk(path.join(dir, e.name), depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(root, 0);
}

/**
 * One session's native record (no message bodies leave):
 * the metadata (workspace/provider/model/build), the last MCP catalog's
 * server→tools map, the last model configuration, and whether a run was
 * configured at/after sentAt (recorded_at is microseconds since epoch).
 */
function readRecord({ root, sessionId, sentAt, read = fs.readFileSync, find = findRecord } = {}) {
  const file = find(root, sessionId);
  if (!file) return { ok: false, reason: 'Muse native session record is absent; configuration cannot be proved', sessionId };
  let text;
  try { text = read(file, 'utf8'); } catch (e) { return { ok: false, reason: `Muse record could not be read: ${e.code || e.message}`, sessionId }; }
  // Metadata and the MCP catalog are birth records, not repeated on resume.
  // A tail-only scan loses them as soon as a conversation grows past its cap.
  // Keep the complete evidence sequence; do not parse unrelated message bodies.
  let meta = null, catalog = null, modelConf = null, freshRun = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/"payload_type"\s*:\s*"(?:runtime\.session\.metadata|runtime\.mcp_tool_identity_catalog|run\.model\.configured)"/.test(line)) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    const rec = j && j.payload && typeof j.payload === 'object' ? (j.payload.record || j.payload) : null;
    if (j.payload_type === 'runtime.session.metadata' && rec) {
      meta = { workspace: rec.workspace_root || null, provider: rec.provider_id || null, model: rec.model_id || null, cliVersion: (rec.build && rec.build.semver) || null };
    } else if (j.payload_type === 'runtime.mcp_tool_identity_catalog' && j.payload && Array.isArray(j.payload.entries)) {
      catalog = {};
      for (const e of j.payload.entries) {
        if (e && e.server_name && e.raw_tool_name) (catalog[e.server_name] = catalog[e.server_name] || []).push(String(e.raw_tool_name));
      }
    } else if (j.payload_type === 'run.model.configured' && rec) {
      modelConf = { model: rec.model_id || null, provider: rec.provider_id || null };
      if (Number.isFinite(sentAt) && Number(j.recorded_at) / 1000 >= sentAt) freshRun = true;
    }
  }
  if (!meta) return { ok: false, reason: 'Muse record lacks session metadata', sessionId, file };
  const doorTools = catalog && Array.isArray(catalog[DOOR]) ? [...new Set(catalog[DOOR])].sort() : [];
  return { ok: true, sessionId, file, cliVersion: meta.cliVersion, provider: meta.provider, model: (modelConf && modelConf.model) || meta.model, cwd: meta.workspace, doorTools, freshRun };
}

function judge({ record, model, cwd, version, executableVerified = false, auth, envClean, receipt, doorCalls = [], doorVerified = false, selfCheck = false } = {}) {
  const failures = [];
  const check = (ok, name, detail) => { if (!ok) failures.push({ check: name, detail }); };
  check(record?.ok === true, 'record', record?.reason || 'no Muse native record');
  check(record?.model === model, 'model', `expected ${model}; record reports ${record?.model || 'unknown'}`);
  check(normPath(record?.cwd) === normPath(cwd), 'cwd', 'the native session must name CARL’s desk');
  check(record?.provider === 'meta', 'provider', 'the native session must report the meta provider (never echo, never an API-key provider)');
  check(executableVerified === true, 'executable', 'the launched muse executable must still match its probed stamp');
  check(!!version && record?.cliVersion === version, 'version', `the native record must name the probed CLI (${version || 'unknown'}); it reports ${record?.cliVersion || 'unknown'}`);
  check(record?.freshRun === true, 'freshness', 'no run was configured in the native record at or after this turn was sent');
  check(auth?.ok === true && envClean === true, 'auth', 'subscription login and a vendor-key-free launch are required');
  check(String(receipt?.integrity).toLowerCase() === 'medium' && String(receipt?.elevationType).toLowerCase() === 'limited', 'launch', 'Muse must run at Medium/limited');
  check(Array.isArray(record?.doorTools) && record.doorTools.includes('helm_status') && record.doorTools.includes('fleet_list'), 'door-catalog', `the native MCP catalog must list the mothership door tools helm_status + fleet_list; it lists [${Array.isArray(record?.doorTools) ? record.doorTools.join(', ') : 'none'}]`);
  if (selfCheck) {
    check(doorVerified, 'door', 'the bridge must verify this turn’s MCP process parent chain');
    for (const verb of ['op.status', 'fleet.list']) check(doorCalls.some(c => c.verb === verb && c.ok === true), verb, `no successful ${verb} call through this turn’s verified door`);
  }
  return { ok: failures.length === 0, failures, record: record || null,
    door: { verified: doorVerified, calls: doorCalls.map(c => ({ verb: c.verb, ok: c.ok, at: c.at })) },
    auth: { mode: auth?.mode || null, envClean: envClean === true },
    launch: { childPid: receipt?.childPid || null, integrity: receipt?.integrity || null, elevationType: receipt?.elevationType || null, cliVersion: version || null, executableVerified: executableVerified === true } };
}

/* ------------------------------------------------------------ the probe --- */

/** The probe, in order: the env read-back (cmd.exe), --version, then ONE echo run that mounts the door. Pure. */
function probeSteps({ museExe, cmdExe, nodeExe, serverPath, model = DEFAULT_MODEL, promptFile } = {}) {
  return [
    { id: 'env', exe: cmdExe, args: ['/c', `echo ${PROBE_MARKER} && set`], what: 'the launch env, read back by cmd.exe (key names only, never a value)' },
    { id: 'version', exe: museExe, args: ['--version'], what: 'muse --version' },
    { id: 'echo', exe: museExe, args: argsFor({ model, nodeExe, serverPath, promptFile, echo: true }), what: 'one --provider echo exec with the door override: zero model turns; its session record must list the mothership tools' },
  ];
}

const launchFacts = (rc) => (rc ? {
  route: rc.route || null, childPid: rc.childPid ?? null, integrity: rc.integrity || null, elevationType: rc.elevationType || null,
  sessionId: rc.sessionId ?? null, hostSessionId: rc.hostSessionId ?? null, launchMs: rc.launchMs ?? null,
} : null);

/**
 * One step through the caller's launch (same contract as codex-helm.runStep):
 * stdin closed at once, stdout+stderr read to RAW_CAP, ends on close (or exit
 * + a short grace) or at timeoutMs, always through the launch's own kill.
 */
async function runStep(step, { launch, cwd, env, envFile, now, setTimer, clearTimer, timeoutMs = STEP_TIMEOUT_MS } = {}) {
  const t0 = now();
  let r;
  try { r = await launch({ exe: step.exe, args: step.args, cwd, env, envFile }); } catch (e) { r = { ok: false, status: 'error', reason: `the launch threw: ${e.message}` }; }
  if (!r || !r.ok || !r.child) {
    return { id: step.id, launched: false, reason: (r && r.reason) || 'the launch gave no child', ms: now() - t0, launch: launchFacts(r && r.receipt) };
  }
  const { child } = r;
  const out = await new Promise((resolve) => {
    const dOut = new StringDecoder('utf8');
    const dErr = new StringDecoder('utf8');
    let stdout = '', stderr = '', cut = false, finished = false, timer = null, grace = null;
    const take = (cur, dec, d) => {
      const s = typeof d === 'string' ? d : dec.write(d);
      if (cur.length >= RAW_CAP) { cut = true; return cur; }
      if (cur.length + s.length > RAW_CAP) { cut = true; return cur + s.slice(0, RAW_CAP - cur.length); }
      return cur + s;
    };
    const finish = (how, code) => {
      if (finished) return;
      finished = true;
      if (timer != null) clearTimer(timer);
      if (grace != null) clearTimer(grace);
      resolve({ stdout, stderr, how, code: code == null ? null : code, cut });
    };
    if (child.stdout) { child.stdout.on('data', (d) => { stdout = take(stdout, dOut, d); }); if (typeof child.stdout.resume === 'function') child.stdout.resume(); }
    if (child.stderr) { child.stderr.on('data', (d) => { stderr = take(stderr, dErr, d); }); if (typeof child.stderr.resume === 'function') child.stderr.resume(); }
    if (child.stdin && typeof child.stdin.end === 'function') { try { child.stdin.end(); } catch { /* a closed pipe is fine */ } }
    child.on('close', (code) => finish('exit', code));
    child.on('exit', (code) => { if (grace == null) grace = setTimer(() => finish('exit', code), EXIT_GRACE_MS); });
    timer = setTimer(() => finish('timeout', null), timeoutMs);
  });
  try { r.kill(); } catch { /* the launch's own kill; a finished child is fine */ }
  return { id: step.id, launched: true, exitCode: out.code, how: out.how, ms: now() - t0, stdout: out.stdout, stderr: out.stderr, cut: out.cut, launch: launchFacts(r.receipt) };
}

const capMasked = (s, n = OUT_CAP) => {
  const t = mask(String(s == null ? '' : s));
  return t.length > n ? `${t.slice(0, n)}…[+${t.length - n} chars]` : t;
};
const errWords = (stderr) => capMasked(String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' '), 300);

/**
 * The probe's receipt from its step results + the echo session's native
 * record. ok only when nothing failed. The env step's values, the token and
 * any other server's details are never recorded. Pure.
 */
function buildReceipt({ at, now, exe, model, cwd, env, nodeExe, serverPath, isForbiddenEnvKey, auth = null, record = null, steps, results }) {
  const failures = [];
  const byId = new Map(results.map((x) => [x.id, x]));
  let readBack = null, version = null, echoSession = null, door = null;
  const rows = steps.map((step) => {
    const res = byId.get(step.id);
    if (!res) return { id: step.id, what: step.what, ran: false, note: 'not run: an earlier launch was refused, so the probe stopped there' };
    const row = { id: step.id, what: step.what, args: step.args.map((a) => capMasked(a, 600)), ran: res.launched, exitCode: res.launched ? res.exitCode : null, how: res.launched ? res.how : 'not launched', ms: res.ms, launch: res.launch || null };
    if (!res.launched) {
      row.reason = capMasked(res.reason, 400);
      failures.push(`${step.id}: the launch was refused or failed: ${row.reason}`);
      return row;
    }
    if (res.cut) row.cut = true;
    if (res.how === 'timeout') failures.push(`${step.id}: no exit within ${Math.round(STEP_TIMEOUT_MS / 1000)} s (ended through the launch's own kill)`);
    const exitWords = () => `${step.id}: exited ${res.exitCode == null ? 'with no exit code' : res.exitCode}${errWords(res.stderr) ? `: ${errWords(res.stderr)}` : ''}`;
    if (step.id === 'env') {
      readBack = parseEnvReadBack(res.stdout, isForbiddenEnvKey);
      row.output = 'withheld: the child env values are never recorded (key names only: see env)';
      if (!readBack.marker) failures.push(`env: no ${PROBE_MARKER} read back from the launched child`);
      if (readBack.dirtyKeys.length) failures.push(`env: the launched child still carries ${readBack.dirtyKeys.join(', ')}`);
      if (!readBack.bridgeMark) failures.push('env: the launched child lacks MOTHERSHIP_BRIDGE=1');
      return row;
    }
    if (res.how !== 'timeout' && res.exitCode !== 0) failures.push(exitWords());
    if (step.id === 'version') {
      version = parseVersion(res.stdout) || parseVersion(res.stderr);
      row.stdout = capMasked(String(res.stdout || '').trim().split(/\r?\n/)[0] || '');
      if (!version) failures.push('version: muse --version printed no version');
    } else if (step.id === 'echo') {
      echoSession = parseEchoSession(res.stdout);
      row.stdout = 'withheld: the echo transcript is never recorded (its session record is the proof)';
      if (!echoSession) failures.push('echo: the echo run printed no session id');
    }
    return row;
  });
  if (echoSession) {
    if (!record || record.ok !== true) failures.push(`door NOT mounted: ${record?.reason || 'the echo session record could not be read'}`);
    else {
      const tools = record.doorTools || [];
      door = { mounted: tools.includes('helm_status') && tools.includes('fleet_list'), tools, sessionId: echoSession };
      if (!door.mounted) failures.push(`door NOT mounted: the echo session's MCP catalog lists mothership tools [${tools.join(', ') || 'none'}], not helm_status + fleet_list`);
      if (normPath(record.cwd) !== normPath(cwd)) failures.push('echo: the native session did not run in CARL’s desk');
    }
  }
  if (!auth || auth.ok !== true) failures.push(`auth: Muse is not on a readable subscription login (${auth?.mode || 'unknown'}): CARL never rides an API key`);
  const launches = results.map((x) => x.launch).filter(Boolean);
  const first = launches[0] || {};
  const sent = Object.keys(env || {});
  return {
    v: 1, at: new Date(at).toISOString(), helm: 'muse', ok: failures.length === 0, failures, turns: 0,
    note: 'zero model turns: an env read-back, muse --version, and one --provider echo exec whose native session record lists the door',
    exe: { path: exe.path, size: exe.size, mtimeMs: exe.mtimeMs, binDir: exe.binDir, version },
    launch: { route: first.route || null, integrity: first.integrity || null, elevationType: first.elevationType || null,
      sessionId: first.sessionId ?? null, hostSessionId: first.hostSessionId ?? null,
      mediumLimited: launches.length > 0 && launches.every((l) => String(l.integrity).toLowerCase() === 'medium' && String(l.elevationType).toLowerCase() === 'limited'),
      launches: launches.length },
    env: { clean: !!(readBack && readBack.clean) && !sent.some((k) => isForbiddenEnvKey(k)), vendorKeys: readBack ? readBack.dirtyKeys : null,
      bridgeMark: readBack ? readBack.bridgeMark : null, readBack: readBack ? { marker: readBack.marker, keys: readBack.keys } : null, sentKeys: sent.length },
    cwd, model, auth: auth ? { mode: auth.mode, ok: auth.ok === true } : null,
    door, cliVersion: version, steps: rows, ms: now() - at,
  };
}

/** The whole probe: each step in order through o.launch; a refused launch stops it — fail closed. o.readEchoRecord(sessionId) reads the echo session's native record. */
async function runProbe(o) {
  const at = o.now();
  const steps = probeSteps({ museExe: o.exe.path, cmdExe: o.cmdExe, nodeExe: o.nodeExe, serverPath: o.serverPath, model: o.model, promptFile: o.promptFile });
  const results = [];
  for (const step of steps) {
    const res = await runStep(step, o);
    results.push(res);
    if (!res.launched) break;
  }
  const echoRes = results.find((r) => r.id === 'echo');
  const echoSession = echoRes && echoRes.launched ? parseEchoSession(echoRes.stdout) : null;
  let record = null;
  if (echoSession && typeof o.readEchoRecord === 'function') {
    try { record = o.readEchoRecord(echoSession); } catch (e) { record = { ok: false, reason: e.message }; }
  }
  return buildReceipt({ ...o, at, steps, results, record });
}

function carry(saved, ready, sessionId) {
  if (!saved?.ok || !Number.isFinite(saved.at) || !UUID_RE.test(sessionId || '') || saved.threadId !== sessionId) return { ok: false, why: 'Muse has no passing self-check for its saved conversation' };
  if (saved.launchHash !== ready.hash || !ready.exe || saved.cliStamp?.path !== ready.exe.path || saved.cliStamp?.size !== ready.exe.size || saved.cliStamp?.mtimeMs !== ready.exe.mtimeMs || saved.cliVersion !== ready.version) return { ok: false, why: 'Muse executable or launch settings changed since its self-check' };
  return { ok: true, at: saved.at, cliVersion: saved.cliVersion };
}

module.exports = {
  DOOR, TOKEN_ENV, DEFAULT_MODEL, MODEL_RE, UUID_RE, CAPABILITIES, SELF_CHECK, PROBE_MARKER, STEP_TIMEOUT_MS,
  doorOverrides, argsFor, launchHash, checkExe, authProof, parseVersion, parseEnvReadBack, parseEchoSession,
  findRecord, readRecord, judge, carry, probeSteps, runStep, runProbe, buildReceipt, checkModel,
};
