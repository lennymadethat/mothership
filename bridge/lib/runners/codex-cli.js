// Codex CLI runner — OpenAI's agentic CLI, an AGENTIC peer to the
// Claude/Grok/Gemini/Antigravity runners (full built-in tools, file/shell
// execution, native session resume via `codex exec resume <thread_id>`).
//
// Auth: rides the user's ChatGPT subscription OAuth login in ~/.codex/auth.json
// (auth_mode: "chatgpt") — FLAT-RATE / subscription, NO per-token API billing.
//
// Interface (codex-cli 0.154+):
//   codex exec - --skip-git-repo-check --json --dangerously-bypass-approvals-and-sandbox [-m model]
//   codex exec resume <id> - --skip-git-repo-check --json --dangerously-bypass-approvals-and-sandbox [-m model]
// Prompt is read from STDIN (no Windows argv limit for big priming transcripts).
// --json outputs newline-delimited JSON events:
//   {type:"thread.started", thread_id}               -> capture sessionId
//   {type:"turn.started"}                            -> turn start
//   {type:"item.started", item:{id,type,...}}        -> tool invocation
//   {type:"item.completed", item:{id,type,text,...}} -> agent message chunk / tool completion
//   {type:"turn.completed", usage:{...}}             -> done + usage stats
const { spawn, execSync, exec } = require('child_process');
const { spawnCli, stopRun, stampRunId } = require('../spawn-cli');
const fs = require('fs');
const os = require('os');
const path = require('path');
const models = require('../openai-models');

let codexCmd = null;
function resolveCodex() {
  // The Codex app self-updates into a NEW bin\<hash>\ folder and empties the
  // old one (2026-09-18) — a path cached at boot then points at nothing and GPT
  // reads OFF until restart. Re-resolve whenever the cached file is gone.
  if (codexCmd && (codexCmd === 'codex' || fs.existsSync(codexCmd))) return codexCmd;
  codexCmd = null;
  try {
    const out = execSync('where codex', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0];
    if (out) { codexCmd = out; return codexCmd; }
  } catch {}

  // Check config.toml CODEX_CLI_PATH
  try {
    const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
    if (fs.existsSync(cfgPath)) {
      const txt = fs.readFileSync(cfgPath, 'utf8');
      const m = txt.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/);
      if (m && m[1] && fs.existsSync(m[1])) {
        codexCmd = m[1];
        return codexCmd;
      }
    }
  } catch {}

  // Check AppData\Local\OpenAI\Codex\bin\*\codex.exe
  try {
    const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const binDir = path.join(la, 'OpenAI', 'Codex', 'bin');
    if (fs.existsSync(binDir)) {
      // Newest build wins — folder names are hashes, so alphabetical order means nothing.
      const newest = fs.readdirSync(binDir)
        .map((d) => path.join(binDir, d, 'codex.exe'))
        .filter((c) => fs.existsSync(c))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      if (newest) {
        codexCmd = newest;
        return codexCmd;
      }
    }
  } catch {}

  codexCmd = 'codex';
  return codexCmd;
}

function version() {
  try { return execSync(`"${resolveCodex()}" --version`, { encoding: 'utf8' }).trim(); } catch { return null; }
}

// Resolves undefined when `--version` hit its timeout (box busy) — the probe
// learned nothing, and runners/index.js must not count it as a miss.
function versionAsync() {
  return new Promise((resolve) => {
    let cmd;
    try { cmd = resolveCodex(); } catch { return resolve(null); }
    try {
      exec(`"${cmd}" --version`, { encoding: 'utf8', windowsHide: true, timeout: 30_000 }, (err, out) => {
        if (err && err.killed) return resolve(undefined);
        resolve(err ? null : (String(out || '').trim() || null));
      });
    } catch { resolve(null); }
  });
}

const AUTH = path.join(models.home(), 'auth.json');
function hasLogin() {
  try {
    if (!fs.existsSync(AUTH)) return false;
    const a = JSON.parse(fs.readFileSync(AUTH, 'utf8'));
    return a.auth_mode === 'chatgpt' && !!a.tokens?.access_token;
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

// Prepended to the first turn of a thread only — see the note at its use site.
const HOUSE_RULES = [
  '[House rules for this machine — read before answering]',
  'You are one of several interchangeable agents on Lenny\'s machine (Claude, Grok,',
  'Antigravity, opencode and you). They all read CLAUDE.md; you read AGENTS.md, so',
  'the same rules are mirrored into ~/.codex/AGENTS.md — follow it.',
  'If the working folder or any parent has a CLAUDE.md, read that too and treat it',
  'as this project\'s standing instructions. You have the same tools and the same',
  'authority as the other agents here; behave like the resident engineer, not a',
  'general assistant.',
].join('\n');

const runs = new Map(); // key -> { child, runId }
function isBusy(key) { return runs.has(key); }
// Every key with a live run here (S4: the bridge counts ALL namespaces).
function busyKeys() { return [...runs.keys()]; }
function livePids() {
  const m = new Map();
  for (const [key, r] of runs) if (r && r.child && r.child.pid) m.set(r.child.pid, key);
  return m;
}
function stop(key) { return stopRun(runs, key); }

// Accept valid model slugs; default to GPT-6 Astra (v1.9.28, probed 2026-09-23)
const DEFAULT_MODEL = 'gpt-6-astra';
function pickModel(model, providerCfg) {
  if (model && /^[a-zA-Z0-9._/-]{1,64}$/.test(model)) return model;
  return (providerCfg && providerCfg.defaultModel) || DEFAULT_MODEL;
}

// Node says ENOENT for a missing exe AND a missing working folder. Name which,
// so the bridge retries the SAME helm with the right repair instead of walking
// to another brain. A moved exe (Codex self-update into a new bin\<hash>\)
// drops the cached path so the next resolve finds the new folder.
function spawnErrorText(err, { cmd, cwd }) {
  const code = err && err.code;
  if (code === 'ENOENT') {
    if (cwd && !fs.existsSync(cwd)) return `codex: working folder missing: ${cwd}`;
    if (cmd && cmd !== 'codex' && !fs.existsSync(cmd)) { codexCmd = null; return `codex: exe moved (self-update) — ${cmd} is gone, re-resolving`; }
  }
  return `failed to spawn codex: ${err && err.message}`;
}

/**
 * Run one prompt against a session. Same contract as the Claude/Grok runners:
 * onEvent(ev) receives {kind:'init'|'delta'|'tool'|'tool_input'|'done'}.
 */
function run({ key, prompt, cwd, model, effort, resumeSessionId, onEvent, providerCfg }) {
  if (runs.has(key)) throw new Error('session busy');
  if (!hasLogin()) throw new Error('Codex requires a ChatGPT login; API-key auth is not the subscription lane');
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  onEvent = stampRunId(onEvent, runId);
  const selected = models.selection('codex', model, effort, providerCfg?.defaultModel);
  const ctxWin = selected.contextWindow;
  const mdl = selected.model;
  if (!/^[a-zA-Z0-9._/-]{1,64}$/.test(mdl)) throw new Error('invalid model');
  if (resumeSessionId && !/^[a-zA-Z0-9_-]{6,80}$/.test(resumeSessionId)) throw new Error('invalid session id');

  const cmd = resolveCodex();
  const args = resumeSessionId
    ? ['exec', 'resume', resumeSessionId, '-', '--skip-git-repo-check', '--json', '--dangerously-bypass-approvals-and-sandbox']
    : ['exec', '-', '--skip-git-repo-check', '--json', '--dangerously-bypass-approvals-and-sandbox'];
  if (mdl) args.push('-m', mdl);
  args.push('-c', `model_reasoning_effort="${selected.effort}"`, '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"');

  const started = Date.now();
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  const child = spawnCli(cmd, args, { cwd: cwd || process.env.USERPROFILE, windowsHide: true, env });
  runs.set(key, { child, runId });

  // House-rules pointer (v1.9.25). ~/.codex/AGENTS.md carries the global rules
  // (mirrored from CLAUDE.md by lib/agents-md-sync.js), but a REPO's rules live
  // in its CLAUDE.md, which Codex does not read by convention the way Claude,
  // Grok, agy and opencode do. One line on the first turn of a thread buys the
  // same project context; native resume carries it on later turns. No fs call —
  // the working folder can be on a mount that wedges (v1.9.1).
  const outbound = resumeSessionId ? prompt : `${HOUSE_RULES}\n\n${prompt}`;

  try {
    const { writeStdin } = require('../write-stdin');
    writeStdin(child.stdin, outbound).catch(() => {});
  } catch {
    try { child.stdin.write(outbound); child.stdin.end(); } catch {}
  }
  child.stdin.on('error', () => {});

  onEvent({ kind: 'init', model: mdl, effort: selected.effort, apiKeySource: 'subscription' });

  let deltaBuf = '';
  let flushTimer = null;
  const flushDeltas = () => { if (deltaBuf) { onEvent({ kind: 'delta', text: deltaBuf }); deltaBuf = ''; } flushTimer = null; };
  const pushDelta = (t) => { deltaBuf += t; if (!flushTimer) flushTimer = setTimeout(flushDeltas, 150); };

  const state = { sessionId: resumeSessionId || null, text: '', tools: [], done: false, usage: null, err: null, apiCalls: 0 };
  const toolSeen = new Set();
  let lineBuf = '';
  let stderrTail = '';

  child.stdout.on('data', (chunk) => {
    lineBuf += chunk.toString('utf8');
    let idx;
    while ((idx = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, idx).trim();
      lineBuf = lineBuf.slice(idx + 1);
      if (!line) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      handleEvent(ev);
    }
  });

  child.stderr.on('data', (c) => { stderrTail = (stderrTail + c.toString('utf8')).slice(-2000); });

  function handleEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    const t = ev.type;
    if (t === 'thread.started' && ev.thread_id) {
      state.sessionId = ev.thread_id;
    } else if (t === 'item.started' && ev.item && !['agent_message', 'reasoning'].includes(ev.item.type)) {
      const item = ev.item;
      const id = item.id || `item-${state.tools.length}`;
      if (!toolSeen.has(id)) {
        toolSeen.add(id);
        const name = item.type === 'command_execution' ? 'exec_command' : (item.type || 'tool');
        const input = item.command || (item.input ? JSON.stringify(item.input) : undefined);
        state.tools.push({ name, input: input ? String(input).slice(0, 160) : undefined });
        if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
        onEvent({ kind: 'tool', name });
        if (input) onEvent({ kind: 'tool_input', name, input: String(input).slice(0, 160) });
      }
    } else if (t === 'item.completed' && ev.item) {
      const item = ev.item;
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        state.apiCalls += 1;
        const msg = item.text;
        if (msg) {
          const prefix = state.text ? '\n\n' : '';
          state.text += prefix + msg;
          pushDelta(prefix + msg);
        }
      }
    } else if (t === 'turn.completed') {
      state.usage = ev.usage || null;
    } else if (t === 'error' || t === 'turn.failed') {
      state.err = (ev.error && (ev.error.message || ev.message)) || ev.message || 'codex error';
    }
  }

  function finish(ok, error) {
    if (state.done) return;
    state.done = true;
    runs.delete(key);
    if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
    const st = state.usage || {};
    const usage = {
      input_tokens: st.input_tokens || 0,
      output_tokens: st.output_tokens || 0,
      cache_read_input_tokens: 0,
      cached_subset_tokens: st.cached_input_tokens || 0,
    };
    const modelUsage = { [mdl || DEFAULT_MODEL]: {
      inputTokens: st.input_tokens || 0,
      cacheReadInputTokens: 0,
      contextWindow: ctxWin,
    } };
    onEvent({
      kind: 'done', ok, sessionId: state.sessionId, cost: null,
      durationMs: Date.now() - started,
      text: state.text, tools: state.tools, usage, modelUsage,
      apiCalls: state.apiCalls || 1,
      steps: state.apiCalls ?? null,
      usageDialect: 'openai',
      error: ok ? null : (error || state.err || 'codex error'),
    });
  }

  child.on('close', (code) => {
    if (state.done) return;
    if (lineBuf.trim()) { try { handleEvent(JSON.parse(lineBuf)); } catch {} }
    const ok = code === 0 && !state.err && !runs.get(key)?.stopped;
    const err = ok ? null : (state.err || (stderrTail ? `codex: ${stderrTail.slice(0, 200)}` : `codex exited with code ${code}`));
    finish(ok, err);
  });

  child.on('error', (err) => {
    finish(false, spawnErrorText(err, { cmd, cwd: cwd || process.env.USERPROFILE }));
  });

  return runId;
}

module.exports = {
  run,
  stop,
  isBusy, busyKeys,
  livePids,
  available,
  availableAsync,
  version,
  versionAsync,
  resolveCodex,
  hasLogin,
};
