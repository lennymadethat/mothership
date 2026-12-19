'use strict';
// Slice 9.1 — codex-helm.js: CARL's second helm (OpenAI Codex, gpt-6-astra by
// default), the zero-turn half: the per-run door overrides, the exe check, and
// the probe that proves them through the SAME de-elevated launch CARL's Claude
// uses (operator-launch.exe --launch). PURE: every launch, clock and file read
// is the caller's (lib/operator/brain.js, op.start {helm:'codex', probe:true});
// nothing here spawns, kills or touches the network, and nothing runs at
// require time.
//
// What it knows — measured read-only on codex-cli 0.162.0-alpha.2, 2026-10-09
// (`--help` of each command first; never `codex exec`, never a model turn):
//   - The door is mounted per run with `-c` overrides, TOML single-quoted:
//       -c forced_login_method="chatgpt"  -c model_provider="openai"
//       -c mcp_servers.mothership.command='<node.exe>'
//       -c mcp_servers.mothership.args=['<abs mcp-server.mjs>']
//       -c mcp_servers.mothership.env_vars=['MOTHERSHIP_OP_TOKEN']
//       -c mcp_servers.mothership.startup_timeout_sec=20
//     and `codex mcp list --json` lists it as {name:'mothership', enabled:true,
//     transport:{type:'stdio', command, args:[…], env:null,
//     env_vars:['MOTHERSHIP_OP_TOKEN'], cwd:null}, startup_timeout_sec:20}.
//     The token is never on a command line and never a config value: env_vars
//     NAMES it and Codex forwards it from the env (the forwarding itself is
//     [UNVERIFIED] until 9.2 — mcp list does not start the server).
//   - `-c` falls back to the RAW STRING when its value is not TOML. For an
//     array field 0.162 then refuses to load ("invalid type: string …, expected
//     a sequence", exit 1); a string field silently takes the raw text. So the
//     door counts as mounted ONLY when mcp list shows exactly the command, the
//     args ARRAY and env_vars the bridge composed — never on an exit code.
//   - `--ignore-user-config` / `--ignore-rules` are `exec`-only: `login status`,
//     `mcp list`, `features list` and `debug prompt-input` refuse them (exit 2,
//     "unexpected argument"). The probe therefore runs without them and these
//     four read his ~/.codex/config.toml: mcp list also shows his own servers
//     (recorded by NAME only — the vault server's URL carries its key). The 9.2
//     exec turn carries both flags.
//   - `login status` answers on STDERR: "Logged in using ChatGPT", exit 0.
//   - `features list`: one row per feature, "<name>  <stage>  <true|false>";
//     daemon_auto_start and the sequencing class (goals, sleep_tool,
//     in_app_local_automation, computer_use, browser_use) are on by default,
//     and his config changes none of the 161 rows.
//   - `debug prompt-input` renders the model-visible input as JSON (no model
//     call): developer messages (skills, multi-agent role), then one user
//     message with the project doc and <environment_context>. With
//     project_doc_fallback_filenames=['CLAUDE.md'] the desk's CLAUDE.md is in
//     it (without that override it is not); ~/.codex/AGENTS.md is in it too.

const path = require('path');
const { StringDecoder } = require('string_decoder');
const { mask } = require('./oplog');

const DOOR = 'mothership';
const TOKEN_ENV = 'MOTHERSHIP_OP_TOKEN';
const DOOR_STARTUP_S = 20;
const DEFAULT_CODEX_MODEL = 'gpt-6-astra';
const EXEC_ONLY_FLAGS = Object.freeze(['--ignore-user-config', '--ignore-rules']);
const SEQUENCING_FEATURES = Object.freeze(['goals', 'sleep_tool', 'in_app_local_automation', 'computer_use', 'browser_use']);
const WATCHED_FEATURES = Object.freeze(['daemon_auto_start', ...SEQUENCING_FEATURES]);
const STEP_TIMEOUT_MS = 30_000;
const EXIT_GRACE_MS = 250;
const OUT_CAP = 4000;                     // chars kept per stream in the receipt (masked)
const RAW_CAP = 2 * 1024 * 1024;          // chars read per stream before the parse; a runaway is cut
const PROBE_MARKER = 'PROBE-OK';
const CODEX_EXE_RE = /(^|[\\/])codex\.exe$/i;

/**
 * One `-c` value as a TOML string: a single-quoted literal (backslashes kept
 * as they are, so a Windows path needs no escaping), or a basic string with
 * escapes when the text holds a ' or a control character. Pure.
 */
function tomlString(s) {
  const t = String(s);
  if (!/['\u0000-\u001f\u007f]/.test(t)) return `'${t}'`;
  return `"${t.replace(/[\\"\u0000-\u001f\u007f]/g, (c) => (c === '\\' ? '\\\\' : c === '"' ? '\\"' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))}"`;
}

/** The door's per-run overrides (no token: env_vars names it). Pure. */
function doorOverrides({ nodeExe, serverPath } = {}) {
  return [
    '-c', 'forced_login_method="chatgpt"',
    '-c', 'model_provider="openai"',
    '-c', `mcp_servers.${DOOR}.command=${tomlString(nodeExe)}`,
    '-c', `mcp_servers.${DOOR}.args=[${tomlString(serverPath)}]`,
    '-c', `mcp_servers.${DOOR}.env_vars=[${tomlString(TOKEN_ENV)}]`,
    '-c', `mcp_servers.${DOOR}.startup_timeout_sec=${DOOR_STARTUP_S}`,
  ];
}

/** What shapes the prompt a turn would get: the model, and the desk's CLAUDE.md as the project doc. Pure. */
function turnOverrides({ model = DEFAULT_CODEX_MODEL } = {}) {
  return ['-c', `model=${tomlString(model)}`, '-c', `project_doc_fallback_filenames=[${tomlString('CLAUDE.md')}]`];
}

/** The probe, in order: the env read-back (cmd.exe), then five read-only codex commands. Pure. */
function probeSteps({ codexExe, cmdExe, nodeExe, serverPath, model = DEFAULT_CODEX_MODEL } = {}) {
  const door = doorOverrides({ nodeExe, serverPath });
  return [
    { id: 'env', exe: cmdExe, args: ['/c', `echo ${PROBE_MARKER} && set`], what: 'the launch env, read back by cmd.exe (key names only, never a value)' },
    { id: 'version', exe: codexExe, args: ['--version'], what: 'codex --version' },
    { id: 'login', exe: codexExe, args: ['login', 'status', ...door.slice(0, 4)], what: 'codex login status' },
    { id: 'mcp', exe: codexExe, args: ['mcp', 'list', '--json', ...door], what: 'codex mcp list --json, with the door overrides' },
    { id: 'features', exe: codexExe, args: ['features', 'list', ...door], what: 'codex features list, with the door overrides' },
    { id: 'prompt', exe: codexExe, args: ['debug', 'prompt-input', ...door, ...turnOverrides({ model })], what: 'codex debug prompt-input, with the door and turn overrides (what CARL-on-Codex would be told)' },
  ];
}

/**
 * The exe the Codex runner's resolver returned → its stamp, or a refusal by
 * name. Only an absolute path to an existing codex.exe passes: the resolver's
 * last resort is the bare word 'codex' (a PATH lookup), and the app moves the
 * exe into a new bin\<hash>\ on every update.
 */
function checkExe(p, { statFile } = {}) {
  const s = typeof p === 'string' ? p.trim() : '';
  if (!s || !path.win32.isAbsolute(s) || !/^[A-Za-z]:[\\/]/.test(s)) {
    return { ok: false, reason: `the Codex resolver returned ${JSON.stringify(s.slice(0, 160) || null)}, not an absolute path to codex.exe: the probe never launches a PATH lookup` };
  }
  if (!CODEX_EXE_RE.test(s)) return { ok: false, reason: `the Codex resolver returned ${s.slice(0, 200)}, which is not codex.exe` };
  let st;
  try { st = statFile(s); } catch (e) { return { ok: false, reason: `codex.exe is not at ${s.slice(0, 200)} (${e.code || e.message}): the app may have moved it on update; the next resolve finds the new folder` }; }
  if (!st || (typeof st.isFile === 'function' && !st.isFile())) return { ok: false, reason: `${s.slice(0, 200)} is not a file` };
  return { ok: true, path: s, size: Number(st.size), mtimeMs: Number(st.mtimeMs), binDir: path.win32.basename(path.win32.dirname(s)) };
}

const launchFacts = (rc) => (rc ? {
  route: rc.route || null, childPid: rc.childPid ?? null, integrity: rc.integrity || null, elevationType: rc.elevationType || null,
  sessionId: rc.sessionId ?? null, hostSessionId: rc.hostSessionId ?? null, launchMs: rc.launchMs ?? null,
} : null);

/**
 * One step through the caller's launch ({exe, args, cwd, env, envFile} → the
 * launchHeld result, receipt-gated). stdin is closed at once (nothing here
 * reads a prompt); stdout AND stderr are read (login status answers on
 * stderr) up to RAW_CAP; the step ends on close (or exit + a short grace) or
 * at timeoutMs, and the launch's OWN kill runs after either — never a pid.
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
    let stdout = '';
    let stderr = '';
    let cut = false;
    let finished = false;
    let timer = null;
    let grace = null;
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
    if (child.stdout) {
      child.stdout.on('data', (d) => { stdout = take(stdout, dOut, d); });
      if (typeof child.stdout.resume === 'function') child.stdout.resume();
    }
    if (child.stderr) {
      child.stderr.on('data', (d) => { stderr = take(stderr, dErr, d); });
      if (typeof child.stderr.resume === 'function') child.stderr.resume();
    }
    if (child.stdin && typeof child.stdin.end === 'function') { try { child.stdin.end(); } catch { /* a closed pipe is fine */ } }
    child.on('close', (code) => finish('exit', code));
    child.on('exit', (code) => { if (grace == null) grace = setTimer(() => finish('exit', code), EXIT_GRACE_MS); });
    timer = setTimer(() => finish('timeout', null), timeoutMs);
  });
  try { r.kill(); } catch { /* the launch's own kill; a finished child is fine */ }
  return { id: step.id, launched: true, exitCode: out.code, how: out.how, ms: now() - t0, stdout: out.stdout, stderr: out.stderr, cut: out.cut, launch: launchFacts(r.receipt) };
}

/* ------------------------------------------------------------- parsers --- */

const capMasked = (s, n = OUT_CAP) => {
  const t = mask(String(s == null ? '' : s));
  return t.length > n ? `${t.slice(0, n)}…[+${t.length - n} chars]` : t;
};
/** stderr's own words on one line (masked, capped): the "Error: …" a refused override prints. */
const errWords = (stderr) => capMasked(String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' '), 300);

/** cmd's `echo PROBE-OK && set` → the env's KEY names only, judged. Never a value. Pure. */
function parseEnvReadBack(text, isForbiddenEnvKey) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim());
  const marker = lines.some((l) => l === PROBE_MARKER);
  const keys = lines.filter((l) => /^[^=\s]+=/.test(l)).map((l) => l.split('=')[0]);
  const dirtyKeys = keys.filter((k) => isForbiddenEnvKey(k));
  const bridgeMark = lines.some((l) => /^MOTHERSHIP_BRIDGE=1$/i.test(l));
  return { marker, dirtyKeys, bridgeMark, keys: keys.length, clean: marker && bridgeMark && dirtyKeys.length === 0 };
}

/** `codex login status` (it answers on stderr) → {mode: chatgpt | api-key | none | unknown, line}. Pure. */
function parseLogin(stdout, stderr) {
  const text = `${stdout || ''}\n${stderr || ''}`;
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => /logged in/i.test(l)) || null;
  let mode = 'unknown';
  if (/\blogged in using chatgpt\b/i.test(text)) mode = 'chatgpt';
  else if (/\blogged in using (an )?api key\b/i.test(text)) mode = 'api-key';
  else if (/\bnot logged in\b/i.test(text)) mode = 'none';
  return { mode, line: line ? capMasked(line, 200) : null };
}

/**
 * `codex mcp list --json` → is the door mounted EXACTLY as composed? Every
 * other server is kept by NAME only (his vault server's URL carries its key),
 * and the door's own env is kept by key name only. Pure.
 */
function parseDoor({ stdout, stderr, exitCode } = {}, { nodeExe, serverPath } = {}) {
  const reasons = [];
  let list = null;
  if (exitCode !== 0) {
    reasons.push(`codex mcp list exited ${exitCode == null ? 'with no exit code' : exitCode}${errWords(stderr) ? `: ${errWords(stderr)}` : ''}`);
  } else {
    try { list = JSON.parse(String(stdout || '')); } catch { reasons.push('codex mcp list --json did not print JSON'); }
    if (list != null && !Array.isArray(list)) { reasons.push('codex mcp list --json printed no server list'); list = null; }
  }
  const servers = Array.isArray(list) ? list.filter((s) => s && typeof s === 'object') : [];
  const door = servers.find((s) => s.name === DOOR) || null;
  const otherServers = servers.filter((s) => s.name !== DOOR).map((s) => String(s.name == null ? '?' : s.name).slice(0, 60));
  if (Array.isArray(list) && !door) reasons.push(`no "${DOOR}" server in the list (the overrides did not reach Codex)`);
  let entry = null;
  if (door) {
    const tr = door.transport && typeof door.transport === 'object' ? door.transport : {};
    const envKeys = tr.env && typeof tr.env === 'object' ? Object.keys(tr.env) : null;
    entry = {
      name: door.name, enabled: door.enabled ?? null,
      transport: { type: tr.type ?? null, command: tr.command ?? null, args: tr.args ?? null, envKeys, env_vars: tr.env_vars ?? null, cwd: tr.cwd ?? null },
      startup_timeout_sec: door.startup_timeout_sec ?? null,
    };
    if (door.enabled === false) reasons.push(`the door is disabled (${capMasked(door.disabled_reason || 'no reason given', 120)})`);
    if (tr.type !== 'stdio') reasons.push(`its transport is ${JSON.stringify(tr.type ?? null)}, not stdio`);
    if (tr.command !== nodeExe) reasons.push(`its command is ${JSON.stringify(tr.command ?? null).slice(0, 240)}, not ${JSON.stringify(nodeExe)} (a -c value that was not TOML is taken as raw text)`);
    if (!Array.isArray(tr.args)) reasons.push(`its args are ${tr.args == null ? 'missing' : `a ${typeof tr.args}, not an array`} (the raw-string fallback: the -c value was not TOML)`);
    else if (tr.args.length !== 1 || tr.args[0] !== serverPath) reasons.push(`its args are ${JSON.stringify(tr.args).slice(0, 300)}, not [${JSON.stringify(serverPath)}]`);
    if (!Array.isArray(tr.env_vars) || tr.env_vars.length !== 1 || tr.env_vars[0] !== TOKEN_ENV) reasons.push(`its env_vars are ${JSON.stringify(tr.env_vars ?? null).slice(0, 200)}, not ["${TOKEN_ENV}"]`);
    if (envKeys && envKeys.length) reasons.push(`it carries a literal env (${envKeys.join(', ').slice(0, 200)}): the token goes by env_vars only`);
    if (door.startup_timeout_sec !== DOOR_STARTUP_S) reasons.push(`its startup_timeout_sec is ${JSON.stringify(door.startup_timeout_sec ?? null)}, not ${DOOR_STARTUP_S}`);
  }
  return { mounted: reasons.length === 0, reasons, entry, otherServers };
}

/** `codex features list` → the watched rows ({stage, on}, null when absent). Pure. */
function parseFeatures(stdout) {
  const rows = {};
  for (const l of String(stdout || '').split(/\r?\n/)) {
    const m = l.match(/^(\S+)\s+(.+?)\s+(true|false)\s*$/);
    if (m) rows[m[1]] = { stage: m[2], on: m[3] === 'true' };
  }
  const watched = {};
  for (const n of WATCHED_FEATURES) watched[n] = rows[n] || null;
  return { count: Object.keys(rows).length, watched, sequencingOn: SEQUENCING_FEATURES.filter((n) => rows[n] && rows[n].on) };
}

/** `codex debug prompt-input` → its items (type, role, size, a masked head) and which instruction sources are in it. Pure. */
function parsePrompt(stdout, { deskMarker = null, userAgentsMarker = null } = {}) {
  let j;
  try { j = JSON.parse(String(stdout || '')); } catch { return { ok: false, reason: 'codex debug prompt-input did not print JSON' }; }
  if (!Array.isArray(j)) return { ok: false, reason: 'codex debug prompt-input printed no input list' };
  const textOf = (it) => (it && Array.isArray(it.content)
    ? it.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n')
    : (it && typeof it.text === 'string' ? it.text : ''));
  const texts = j.map(textOf);
  const all = texts.join('\n');
  return {
    ok: true,
    chars: all.length,
    items: j.slice(0, 24).map((it, i) => ({ type: (it && it.type) || null, role: (it && it.role) || null, chars: texts[i].length, head: capMasked(texts[i].replace(/\s+/g, ' ').trim(), 160) })),
    deskClaudeMd: deskMarker ? all.includes(deskMarker) : null,
    userAgentsMd: userAgentsMarker ? all.includes(userAgentsMarker) : null,
  };
}

/* ------------------------------------------------------------- receipt --- */

/**
 * The probe's receipt from its step results: what each command printed
 * (masked, capped; the env step's values and the other MCP servers' details
 * never), the facts parsed from it, and every failure in a plain line. ok only
 * when nothing failed. Pure.
 */
function buildReceipt({ at, now, exe, model, cwd, env, nodeExe, serverPath, isForbiddenEnvKey, deskMarker, userAgentsMarker, meter = null, carl = null, steps, results }) {
  const failures = [];
  const byId = new Map(results.map((x) => [x.id, x]));
  let readBack = null;
  let version = null;
  let login = null;
  let door = null;
  let features = null;
  let prompt = null;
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
    if (step.id === 'mcp') {
      door = parseDoor(res, { nodeExe, serverPath });
      // Never his servers' URLs, commands or env (the vault URL carries its key): the door + the others' names.
      row.stdout = capMasked(JSON.stringify({ door: door.entry, otherServers: door.otherServers }));
      row.filtered = 'the door entry in full; every other server by NAME only';
      row.stderr = capMasked(res.stderr);
      if (!door.mounted) failures.push(`door NOT mounted: ${door.reasons.join('; ')}`);
      return row;
    }
    row.stdout = capMasked(res.stdout);
    row.stderr = capMasked(res.stderr);
    if (res.how !== 'timeout' && res.exitCode !== 0) failures.push(exitWords());
    if (step.id === 'version') version = String(res.stdout || '').trim().split(/\r?\n/)[0].slice(0, 80) || null;
    else if (step.id === 'login') {
      login = parseLogin(res.stdout, res.stderr);
      if (login.mode !== 'chatgpt') failures.push(`login: Codex is not on the ChatGPT login (${login.line || 'no status line'}): CARL never rides an API key`);
    } else if (step.id === 'features') features = parseFeatures(res.stdout);
    else if (step.id === 'prompt') {
      prompt = parsePrompt(res.stdout, { deskMarker, userAgentsMarker });
      if (!prompt.ok) failures.push(`prompt: ${prompt.reason}`);
      else if (prompt.deskClaudeMd === false) failures.push('prompt: the desk CLAUDE.md is not in what Codex would be told');
    }
    return row;
  });
  const launches = results.map((x) => x.launch).filter(Boolean);
  const first = launches[0] || {};
  const sent = Object.keys(env || {});
  return {
    v: 1,
    at: new Date(at).toISOString(),
    helm: 'codex',
    ok: failures.length === 0,
    failures,
    turns: 0,
    note: 'zero model turns: an env read-back, then codex --version, login status, mcp list --json, features list and debug prompt-input, each through operator-launch.exe --launch',
    exe: { path: exe.path, size: exe.size, mtimeMs: exe.mtimeMs, binDir: exe.binDir, version },
    launch: {
      route: first.route || null, integrity: first.integrity || null, elevationType: first.elevationType || null,
      sessionId: first.sessionId ?? null, hostSessionId: first.hostSessionId ?? null,
      mediumLimited: launches.length > 0 && launches.every((l) => String(l.integrity).toLowerCase() === 'medium' && String(l.elevationType).toLowerCase() === 'limited'),
      launches: launches.length,
    },
    env: {
      clean: !!(readBack && readBack.clean) && !sent.some((k) => isForbiddenEnvKey(k)),
      vendorKeys: readBack ? readBack.dirtyKeys : null,
      bridgeMark: readBack ? readBack.bridgeMark : null,
      readBack: readBack ? { marker: readBack.marker, keys: readBack.keys } : null,
      sentKeys: sent.length,
    },
    cwd,
    model,
    overrides: {
      door: doorOverrides({ nodeExe, serverPath }),
      turn: turnOverrides({ model }),
      execOnly: [...EXEC_ONLY_FLAGS],
      note: 'the four probe commands refuse --ignore-user-config / --ignore-rules (exec-only, measured on 0.162.0-alpha.2), so they read his ~/.codex/config.toml; the 9.2 exec turn carries both flags',
    },
    login,
    door: door ? { mounted: door.mounted, reasons: door.reasons, entry: door.entry, otherServers: door.otherServers, note: 'otherServers come from his config.toml (mcp list cannot ignore it); an exec turn with --ignore-user-config does not load them' } : null,
    features: features ? { ...features.watched, rows: features.count, sequencingOn: features.sequencingOn } : null,
    prompt,
    meter,
    carl,
    steps: rows,
    ms: now() - at,
  };
}

/**
 * The whole probe: each step in order through o.launch; a step whose launch is
 * refused (not Medium, no receipt, …) stops it — fail closed — and the
 * receipt says which steps never ran. -> the receipt (buildReceipt).
 */
async function runProbe(o) {
  const at = o.now();
  const steps = probeSteps({ codexExe: o.exe.path, cmdExe: o.cmdExe, nodeExe: o.nodeExe, serverPath: o.serverPath, model: o.model });
  const results = [];
  for (const step of steps) {
    const res = await runStep(step, o);
    results.push(res);
    if (!res.launched) break;
  }
  return buildReceipt({ ...o, at, steps, results });
}

module.exports = {
  tomlString, doorOverrides, turnOverrides, probeSteps, checkExe, runStep, runProbe, buildReceipt,
  parseEnvReadBack, parseLogin, parseDoor, parseFeatures, parsePrompt,
  DOOR, TOKEN_ENV, DOOR_STARTUP_S, DEFAULT_CODEX_MODEL, EXEC_ONLY_FLAGS, SEQUENCING_FEATURES, WATCHED_FEATURES, STEP_TIMEOUT_MS, PROBE_MARKER, OUT_CAP,
};
