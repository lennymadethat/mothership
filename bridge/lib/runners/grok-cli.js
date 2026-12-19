// Grok Build headless runner — spawns `grok -p --output-format streaming-json`,
// an AGENTIC peer to the Claude runner (full built-in tools/MCP, reads the same
// CLAUDE.md + skills, native --resume for real session continuity). Rides the
// SuperGrok OAuth login in ~/.grok/auth.json — NO API key (a stale access token
// is auto-refreshed on the run via the stored refresh_token).
//
// Grok's -p streaming-json emits only three event types: `thought` (reasoning,
// dropped like Claude's thinking), `text` (answer deltas), and a terminal
// `end` carrying sessionId + usage. Tools run agentically but are NOT surfaced
// as separate stream events in this mode, so no tool chips render for Grok —
// the work still happens, just without the per-tool UI the Claude runner shows.
const { spawn, execSync, exec } = require('child_process');
const { spawnCli, stopRun, stampRunId } = require('../spawn-cli');
const fs = require('fs');
const os = require('os');
const path = require('path');

let grokCmd = null;
function resolveGrok() {
  if (grokCmd) return grokCmd;
  try {
    const out = execSync('where grok', { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    grokCmd = out || 'grok';
  } catch { grokCmd = 'grok'; }
  return grokCmd;
}

function version() {
  try { return execSync(`"${resolveGrok()}" --version`, { encoding: 'utf8' }).trim(); } catch { return null; }
}

// Async twin of version() for the availability cache (runners/index.js,
// v1.9.19): never blocks the bridge loop. Same command, same trim.
function versionAsync() {
  return new Promise((resolve) => {
    let cmd;
    try { cmd = resolveGrok(); } catch { return resolve(null); }
    try {
      exec(`"${cmd}" --version`, { encoding: 'utf8', windowsHide: true, timeout: 30_000 }, (err, out) => {
        if (err && err.killed) return resolve(undefined); // timed out: learned nothing
        resolve(err ? null : (String(out || '').trim() || null));
      });
    } catch { resolve(null); }
  });
}

// Available when the binary is present AND a SuperGrok login is on disk. The
// access token may be stale — a real run refreshes it via the stored
// refresh_token — so the presence of a refresh_token in auth.json is the gate,
// not whether `grok models` currently reports "authenticated".
const AUTH = path.join(os.homedir(), '.grok', 'auth.json');
function hasLogin() {
  try {
    const a = JSON.parse(fs.readFileSync(AUTH, 'utf8'));
    return Object.values(a).some((v) => v && typeof v === 'object' && v.refresh_token);
  } catch { return false; }
}
function available() {
  try { return !!version() && hasLogin(); } catch { return false; }
}
async function availableAsync() {
  try {
    const v = await versionAsync();
    if (v === undefined) return null; // timed out: unknown, not OFF
    return !!v && hasLogin();
  } catch { return false; }
}

const runs = new Map(); // key -> { child, runId }
function isBusy(key) { return runs.has(key); }
// Every key with a live run here (S4: the bridge counts ALL namespaces).
function busyKeys() { return [...runs.keys()]; }
// pid -> session key, for the dot map's ownership walk (see lib/dotmap.js).
function livePids() {
  const m = new Map();
  for (const [key, r] of runs) if (r && r.child && r.child.pid) m.set(r.child.pid, key);
  return m;
}
// v1.9.19 (fresh-eyes #5): tree-kill while the root is alive, release the busy
// slot on close — see lib/spawn-cli.js stopRun.
function stop(key) { return stopRun(runs, key); }

// Don't carry a Claude/other model name into grok — use a grok model or let the
// CLI pick its own default (grok-4.7).
function pickModel(model) {
  return (model && /^grok[a-z0-9._-]*$/i.test(model)) ? model : null;
}

/**
 * Run one prompt against a session. Same contract as the Claude runner:
 * onEvent(ev) receives {kind:'init'|'delta'|'done'}. Returns runId immediately.
 */
function run({ key, prompt, cwd, model, resumeSessionId, onEvent, providerCfg }) {
  if (runs.has(key)) throw new Error('session busy');
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  onEvent = stampRunId(onEvent, runId); // every event names its run (v1.9.19)
  const ctxWin = (providerCfg && providerCfg.ctx) || 500000;

  const mdl = pickModel(model);
  if (mdl && !/^[a-zA-Z0-9._-]{1,64}$/.test(mdl)) throw new Error('invalid model');
  if (resumeSessionId && !/^[a-zA-Z0-9-]{8,64}$/.test(resumeSessionId)) throw new Error('invalid session id');

  const cmd = resolveGrok();
  // Unlike Claude's `-p` (prompt on stdin), grok's single-turn prompt is an
  // ARGUMENT — and priming prompts can be 100k+ chars (verbatim transcript),
  // far past the Windows argv limit. So write it to a temp file and pass
  // --prompt-file: no argv cap, no shell-escaping of the prompt at all.
  const promptFile = path.join(os.tmpdir(), `grok-ms-${runId}.txt`);
  fs.writeFileSync(promptFile, prompt, 'utf8');
  const cleanupPrompt = () => { try { fs.unlinkSync(promptFile); } catch {} };

  // streaming-json headless; bypassPermissions auto-approves tools for the
  // unattended phone session (analog of the Claude runner's skip-permissions).
  // --no-memory: the Mothership transcript is the memory; don't let grok's own
  // cross-session memory bleed into a primed handoff.
  // v1.9.19 (fresh-eyes #5): args array + shell:false — child.pid is grok.exe
  // itself, so ◼ Stop's tree-kill reaches the helm (it used to kill only the
  // cmd.exe wrapper; the helm finished and a second run started beside it).
  const args = ['--prompt-file', promptFile, '--output-format', 'streaming-json', '--permission-mode', 'bypassPermissions', '--no-memory'];
  if (mdl) args.push('--model', mdl);
  if (resumeSessionId) args.push('--resume', resumeSessionId);

  const started = Date.now();
  const child = spawnCli(cmd, args, { cwd: cwd || process.env.USERPROFILE, windowsHide: true });
  runs.set(key, { child, runId });

  // init WITHOUT a sessionId — grok's real id arrives on `end`. Emitting a
  // placeholder id here would poison the agentic --resume slot in the bridge.
  onEvent({ kind: 'init', model: mdl || 'grok-4.7', apiKeySource: 'none' });
  // Liveness: tools run but streaming-json never names them — pulse phase only.
  onEvent({ kind: 'activity', phase: 'starting' });

  // delta throttling — flush text every 150ms instead of per-token
  let deltaBuf = '';
  let flushTimer = null;
  const flushDeltas = () => {
    if (deltaBuf) { onEvent({ kind: 'delta', text: deltaBuf }); deltaBuf = ''; }
    flushTimer = null;
  };
  const pushDelta = (t) => {
    deltaBuf += t;
    if (!flushTimer) flushTimer = setTimeout(flushDeltas, 150);
  };

  // Throttle thought → activity so the phone chip ticks without dumping reasoning.
  let lastThoughtAct = 0;
  let wrotePhase = false;
  const emitThinking = () => {
    const now = Date.now();
    if (now - lastThoughtAct < 1200) return;
    lastThoughtAct = now;
    onEvent({ kind: 'activity', phase: 'thinking' });
  };

  const state = { sessionId: null, text: '', done: false };
  let lineBuf = '';
  let stderrTail = '';

  child.stdout.on('data', (chunk) => {
    lineBuf += chunk.toString('utf8');
    let idx;
    while ((idx = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, idx).trim();
      lineBuf = lineBuf.slice(idx + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      handleEvent(ev);
    }
  });
  child.stderr.on('data', (c) => { stderrTail = (stderrTail + c.toString('utf8')).slice(-2000); });

  function handleEvent(ev) {
    if (ev && ev.sessionId) state.sessionId = ev.sessionId; // any event may carry it
    const t = ev && ev.type;
    if (t === 'text') {
      if (typeof ev.data === 'string') {
        if (!wrotePhase) {
          wrotePhase = true;
          onEvent({ kind: 'activity', phase: 'writing' });
        }
        state.text += ev.data;
        pushDelta(ev.data);
      }
    } else if (t === 'thought') {
      // reasoning tokens — not part of the answer; surface phase only (no text dump)
      emitThinking();
    } else if (t === 'error') {
      if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
      state.done = true;
      runs.delete(key);
      onEvent({
        kind: 'done', ok: false, sessionId: state.sessionId, text: state.text, tools: [],
        durationMs: Date.now() - started,
        error: `grok error: ${(ev.message || ev.data || 'unknown').toString().slice(0, 400)}`,
      });
    } else if (t === 'end') {
      if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
      state.done = true;
      runs.delete(key);
      const u = ev.usage || {};
      const ok = ev.stopReason !== 'Error' && !ev.isError;
      // Reuse grok's own modelUsage keys (e.g. "grok-4.6-build"), injecting the
      // context window so the bridge's meter reads correctly.
      let modelUsage = null;
      if (ev.modelUsage && typeof ev.modelUsage === 'object' && Object.keys(ev.modelUsage).length) {
        modelUsage = {};
        for (const [k, v] of Object.entries(ev.modelUsage)) {
          modelUsage[k] = {
            inputTokens: v.inputTokens || 0,
            cacheReadInputTokens: v.cacheReadInputTokens || 0,
            contextWindow: ctxWin,
          };
        }
      } else {
        modelUsage = { [mdl || 'grok-4.7']: {
          inputTokens: u.input_tokens || 0, cacheReadInputTokens: u.cache_read_input_tokens || 0, contextWindow: ctxWin,
        } };
      }
      onEvent({
        kind: 'done', ok, sessionId: state.sessionId, cost: ev.total_cost_usd ?? null,
        durationMs: Date.now() - started, text: state.text, tools: [],
        steps: ev.numTurns ?? ev.num_turns ?? null,
        usage: {
          input_tokens: u.input_tokens || 0,
          output_tokens: u.output_tokens || 0,
          cache_read_input_tokens: u.cache_read_input_tokens || 0,
        },
        modelUsage,
        error: ok ? null : (ev.stopReason || 'grok error'),
      });
    }
  }

  child.on('close', (code) => {
    runs.delete(key);
    cleanupPrompt();
    if (!state.done) {
      if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
      onEvent({
        kind: 'done', ok: false, sessionId: state.sessionId, cost: null, durationMs: Date.now() - started,
        text: state.text, tools: [],
        error: `grok exited (${code}) without result. ${stderrTail.slice(-400)}`,
      });
    }
  });
  child.on('error', (err) => {
    runs.delete(key);
    cleanupPrompt();
    // ENOENT is a missing exe OR a missing working folder — say which, so the
    // bridge repairs and retries the same helm instead of walking (v1.9.28).
    let text = `grok spawn failed: ${err.message}`;
    if (err && err.code === 'ENOENT') {
      const dir = cwd || process.env.USERPROFILE;
      if (dir && !fs.existsSync(dir)) text = `grok: working folder missing: ${dir}`;
      else if (cmd !== 'grok' && !fs.existsSync(cmd)) { grokCmd = null; text = `grok: exe moved — ${cmd} is gone, re-resolving`; }
    }
    onEvent({ kind: 'done', ok: false, text: state.text, tools: [], error: text });
  });

  return runId;
}

module.exports = { run, stop, isBusy, busyKeys, livePids, version, available, availableAsync, resolveGrok };
