// opencode headless runner — spawns `opencode run --format json`, a THIRD
// AGENTIC runner (peer to Claude + Grok): full built-in tools, reads the same
// CLAUDE.md, native session resume (`-s <id>`). It is the universal harness —
// it can drive dozens of providers, but its killer feature here is opencode's
// OWN FREE hosted models (`opencode/*-free`), which need NO API key and NO
// local GPU. That makes it the "never goes dark" floor: a vault-reading agent
// that keeps talking even when every paid model is exhausted, at $0 cost.
//
// Interface (probed on Workstation, opencode 1.18.3):
//   opencode run --format json --auto -m <provider/model> [-s <sessionId>]
//   - prompt is read from STDIN (clean — no argv limit for big priming prompts,
//     exactly like the Claude runner's -p stdin).
//   - --auto auto-approves tool permissions for the unattended phone session.
//   - --format json streams newline-delimited events:
//       {type:"step_start", sessionID, part:{...}}          -> capture sessionID
//       {type:"text",       part:{id, text}}                -> answer (per-part cumulative)
//       {type:"tool_use",   part:{type:"tool", tool, callID, state:{status,input}}} -> tool chip
//       {type:"step_finish",part:{reason, tokens:{total,input,output,reasoning,cache:{read,write}}, cost}}
//   - A run is multi-step (step/tool/step ... final text/step); the LAST
//     step_finish carries the cumulative token usage. Terminal on process close.
const fs = require('fs');
const path = require('path');
const { spawn, execSync, exec } = require('child_process');
const { stopRun, stampRunId } = require('../spawn-cli');
const os = require('os');

// The global house rules every other helm reads: ~/.claude/CLAUDE.md.
// OpenCode does not auto-fetch it from there (that's a Claude Code convention),
// and the bridge spawns it in the user's home folder, so nothing lands on its
// prompt unless we put it there. Mirror codex-cli.js's first-turn prepend.
function houseRulesText() {
  let out = '';
  try {
    const g = path.join(os.homedir(), '.claude', 'CLAUDE.md');
    if (fs.existsSync(g)) out += fs.readFileSync(g, 'utf8') + '\n\n';
  } catch {}
  return out;
}

let ocCmd = null;
function resolveOc() {
  if (ocCmd) return ocCmd;
  try {
    const out = execSync('where opencode', { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    ocCmd = out || 'opencode';
  } catch { ocCmd = 'opencode'; }
  return ocCmd;
}

function version() {
  try { return execSync(`"${resolveOc()}" --version`, { encoding: 'utf8' }).trim(); } catch { return null; }
}

// Async twin of version() for the availability cache (runners/index.js,
// v1.9.19): never blocks the bridge loop. Same command, same trim.
function versionAsync() {
  return new Promise((resolve) => {
    let cmd;
    try { cmd = resolveOc(); } catch { return resolve(null); }
    try {
      exec(`"${cmd}" --version`, { encoding: 'utf8', windowsHide: true, timeout: 30_000 }, (err, out) => {
        if (err && err.killed) return resolve(undefined); // timed out: learned nothing
        resolve(err ? null : (String(out || '').trim() || null));
      });
    } catch { resolve(null); }
  });
}

// Available when the binary is present. opencode's own free models run with no
// credentials on disk (probed: `auth.json` had 0 credentials, the free model
// still ran) — so binary presence is the gate. Runtime rate-limits, if any,
// surface as a `done` error and the UI/failover handles them.
function available() { return !!version(); }
async function availableAsync() {
  const v = await versionAsync();
  if (v === undefined) return null; // timed out: unknown, not OFF
  return !!v;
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

// opencode models are "provider/model" slugs. A bare Claude/Grok model name
// (no slash) won't match and falls through to the default free model.
function pickModel(model, def) {
  // provider/model slug; the model half may carry a ":tag". `ollama/*` slugs are
  // refused (Ollama was uninstalled from Workstation 2026-09-18) and fall to the free default.
  if (model && !/^ollama\//i.test(model) && /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:-]+$/.test(model)) return model;
  return def || 'opencode/big-pickle';
}

/**
 * Run one prompt against a session. Same contract as the other runners:
 * onEvent(ev) receives {kind:'init'|'delta'|'tool'|'tool_input'|'done'}.
 */
function run({ key, prompt, cwd, model, resumeSessionId, onEvent, providerCfg }) {
  if (runs.has(key)) throw new Error('session busy');
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  onEvent = stampRunId(onEvent, runId); // every event names its run (v1.9.19)
  const ctxWin = (providerCfg && providerCfg.ctx) || 131072;

  const mdl = pickModel(model, providerCfg && providerCfg.defaultModel);
  if (!/^[a-zA-Z0-9._/:-]{1,80}$/.test(mdl)) throw new Error('invalid model');
  if (resumeSessionId && !/^[a-zA-Z0-9_-]{6,80}$/.test(resumeSessionId)) throw new Error('invalid session id');

  const cmd = resolveOc();
  // Prompt goes over STDIN (no argv limit) — only validated flags on the line,
  // so there's no shell-injection surface from user text.
  let cmdline = `"${cmd}" run --format json --auto -m ${mdl}`;
  if (resumeSessionId) cmdline += ` -s ${resumeSessionId}`;

  const started = Date.now();
  const child = spawn(cmdline, { shell: true, cwd: cwd || process.env.USERPROFILE, windowsHide: true });
  runs.set(key, { child, runId });

  // Feed the prompt on stdin (chunked — large primes must not stall the bridge).
  // New threads (not a native resume) get the house rules prepended so OpenCode
  // arrives with the same standing instructions as Claude, Grok, agy and Codex.
  // Mirrors codex-cli.js's first-turn HOUSE_RULES prepend and agy-helm.js's
  // CLAUDE.md read. The global ~/.claude/CLAUDE.md is the machine's house rules;
  // a CLAUDE.md inside cwd is the repo's project rules.
  let outbound = prompt;
  if (!resumeSessionId) {
    const rules = houseRulesText();
    let projectMd = '';
    try {
      if (cwd && fs.existsSync(path.join(cwd, 'CLAUDE.md'))) {
        projectMd = fs.readFileSync(path.join(cwd, 'CLAUDE.md'), 'utf8');
      }
    } catch {}
    outbound = (rules + projectMd + prompt).trimStart();
  }
  try {
    const { writeStdin } = require('../write-stdin');
    writeStdin(child.stdin, outbound).catch(() => {});
  } catch {
    try { child.stdin.write(outbound); child.stdin.end(); } catch {}
  }
  child.stdin.on('error', () => {}); // ignore EPIPE if the child closes early

  // init WITHOUT a sessionId — opencode's real id arrives on step_start; the
  // bridge saves it from the `done` event (like the Grok runner).
  onEvent({ kind: 'init', model: mdl, apiKeySource: 'none' });

  // delta throttling — flush text every 150ms instead of per-chunk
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

  const state = { sessionId: null, text: '', tools: [], done: false, lastTokens: null, err: null, apiCalls: 0 };
  const textSeen = new Map(); // part.id -> chars already emitted (handles cumulative text parts)
  const toolSeen = new Map(); // callID -> tool obj (dedupe chips across status updates)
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

  /* Flatten whatever an opencode error event carries into a readable string.
     Accepts a string, an Error, or a nested {message,data} object where `data`
     may itself be an object. Never returns a non-string. */
  function errText(v, depth = 0) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v !== 'object') return String(v);
    if (depth < 3) {
      const inner = errText(v.message, depth + 1) || errText(v.data, depth + 1);
      if (inner) return inner;
    }
    try { return JSON.stringify(v).slice(0, 500); } catch { return String(v); }
  }

  function handleEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.sessionID) state.sessionId = ev.sessionID;
    else if (ev.part && ev.part.sessionID) state.sessionId = ev.part.sessionID;
    const t = ev.type;
    const p = ev.part || {};

    if (t === 'text') {
      const full = typeof p.text === 'string' ? p.text : '';
      const prev = textSeen.get(p.id) || 0;
      if (full.length > prev) {
        const chunk = full.slice(prev);
        textSeen.set(p.id, full.length);
        state.text += chunk;
        pushDelta(chunk);
      }
    } else if (t === 'tool_use') {
      // Real tool chips (unlike Grok, whose headless stream hides tools).
      const cid = p.callID || p.id || `${p.tool}-${state.tools.length}`;
      const name = p.tool || 'tool';
      let obj = toolSeen.get(cid);
      if (!obj) {
        obj = { name };
        toolSeen.set(cid, obj);
        state.tools.push(obj);
        if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
        onEvent({ kind: 'tool', name });
      }
      const input = p.state && p.state.input;
      if (input && !obj.input) {
        obj.input = JSON.stringify(input).slice(0, 160);
        onEvent({ kind: 'tool_input', name, input: obj.input });
      }
    } else if (t === 'step_finish') {
      // Keep the LAST step's tokens, never a running sum: opencode reports
      // input PER CALL (verified in its own sqlite — a 47-token reply carried
      // input 19,899), so the final step's input already IS the context fill.
      if (p.tokens) { state.lastTokens = p.tokens; state.apiCalls += 1; }
    } else if (t === 'error' || t === 'session_error') {
      // `ev.error.data` is a STRUCTURED OBJECT on some opencode error events, so
      // this used to hand an object down as the error string — and the notify
      // body did `.slice()` on it, which threw and killed the whole bridge
      // (2026-08-09 crash loop: boot → stuck-recovery replays this session on
      // opencode → same error → crash → respawn, forever). Every branch must
      // come out a string.
      state.err = errText(ev.error) || errText(ev.message) || 'opencode error';
    }
  }

  function finish(ok, error) {
    if (state.done) return;
    state.done = true;
    runs.delete(key);
    if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
    const tk = state.lastTokens || {};
    const cache = tk.cache || {};
    const usage = {
      input_tokens: tk.input || 0,
      output_tokens: tk.output || 0,
      cache_read_input_tokens: cache.read || 0,
    };
    const modelUsage = { [mdl]: {
      inputTokens: tk.input || 0,
      cacheReadInputTokens: cache.read || 0,
      contextWindow: ctxWin,
    } };
    onEvent({
      kind: 'done', ok, sessionId: state.sessionId, cost: 0,
      durationMs: Date.now() - started, text: state.text, tools: state.tools,
      usage, modelUsage,
      // Already a SIZE, not a sum — see the step_finish handler. The meter
      // still clamps it against the model window, so a wrong claim here
      // degrades to the next rung instead of tearing the session down.
      fillIsExact: true,
      usageDialect: 'opencode',
      apiCalls: state.apiCalls,
      error: ok ? null : (error || state.err || 'opencode error'),
    });
  }

  child.on('close', (code) => {
    if (state.done) return;
    if (code === 0 && !state.err) finish(true, null);
    else finish(false, state.err || `opencode exited (${code}). ${stderrTail.slice(-400)}`);
  });
  child.on('error', (err) => {
    runs.delete(key);
    if (!state.done) { state.done = true; onEvent({ kind: 'done', ok: false, text: state.text, tools: state.tools, error: `opencode spawn failed: ${err.message}` }); }
  });

  return runId;
}

module.exports = { run, stop, isBusy, busyKeys, livePids, version, available, availableAsync, resolveOc };
