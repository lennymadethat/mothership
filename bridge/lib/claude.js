// Claude Code headless runner — spawns `claude -p` with stream-json output,
// maps raw events to simple UI events, accumulates transcripts.
const { spawn, execSync } = require('child_process');
const { spawnCli, stopRun, stampRunId } = require('./spawn-cli');
const fs = require('fs');
const path = require('path');
const { writeStdin } = require('./write-stdin');
const { canonicalClaudeModel } = require('./turn-errors');

let claudeCmd = null;
function resolveClaude() {
  if (claudeCmd) return claudeCmd;
  try {
    const out = execSync('where claude', { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    claudeCmd = out;
  } catch {
    claudeCmd = 'claude';
  }
  return claudeCmd;
}

const runs = new Map(); // key -> { child, runId }
// The same string Agent Core launches Claude with (src/core/memory/adapters.js IDLE_COMPACTION_OFF).
const IDLE_COMPACTION_OFF = '{"idleCompaction":false}';

// M2 (slice 4): the Claude child's env, with ANTHROPIC_API_KEY stripped —
// same pattern as codex-cli.js deleting OPENAI_API_KEY. A pure function of
// the env object passed in (defaults to the live process.env) so a test can
// prove it without touching process.env itself.
function buildChildEnv(src = process.env, appDataDir = null) {
  const env = { ...src };
  delete env.ANTHROPIC_API_KEY;
  if (appDataDir) env.APPDATA = String(appDataDir);
  return env;
}

// Headless Mothership runs must not "fire and forget" background agents —
// the -p process exits on result, so mothership paints ✓ done while subagents
// keep working and never surface their reply. Force foreground completion.
const HEADLESS_APPEND = path.join(__dirname, 'mothership-headless-append.md');
const HEADLESS_APPEND_TEXT =
  'You are running headlessly via the Mothership bridge (no interactive terminal).\n'
  + 'CRITICAL: Do NOT use background agents, run_in_background, or fire-and-forget shell jobs.\n'
  + 'Run every Task/Agent/Bash tool in the FOREGROUND and wait for full completion before your final answer.\n'
  + 'If work must be multi-step, finish it in THIS turn and report results here — there is no later notification channel.\n';

function ensureHeadlessAppendFile() {
  try {
    if (!fs.existsSync(HEADLESS_APPEND)) {
      fs.writeFileSync(HEADLESS_APPEND, HEADLESS_APPEND_TEXT, 'utf8');
    }
  } catch { /* best-effort */ }
  return HEADLESS_APPEND;
}

function isBusy(key) { return runs.has(key); }
// Every key with a live run here (S4: the bridge counts ALL namespaces).
function busyKeys() { return [...runs.keys()]; }

// MCP servers for headless turns (fresh-eyes #8, v1.9.19). ../claude-mcp.json is
// a TEMPLATE: `${BRIDGE}` in args resolves to this bridge's folder, where both
// servers are installed with exact versions (bridge/node_modules). The resolved
// copy is written to data/claude-mcp.resolved.json and handed to --mcp-config.
// If a machine's node_modules lacks a server, its pinned `npx` line is used
// instead — never @latest (two npx@latest boots cost ~8.3 s per Claude turn).
const MCP_TEMPLATE = path.join(__dirname, '..', 'claude-mcp.json');
const MCP_RESOLVED = path.join(__dirname, '..', 'data', 'claude-mcp.resolved.json');
let _mcpCache = null; // { mtimeMs, file }
function resolveMcpConfig() {
  let st;
  try { st = fs.statSync(MCP_TEMPLATE); } catch { return null; }
  if (_mcpCache && _mcpCache.mtimeMs === st.mtimeMs && fs.existsSync(_mcpCache.file)) return _mcpCache.file;
  try {
    const tpl = JSON.parse(fs.readFileSync(MCP_TEMPLATE, 'utf8'));
    const bridgeRoot = path.resolve(__dirname, '..');
    const out = { mcpServers: {} };
    for (const [name, srv] of Object.entries(tpl.mcpServers || {})) {
      const args = (srv.args || []).map((a) => String(a).replace(/\$\{BRIDGE\}/g, bridgeRoot));
      let command = srv.command;
      let finalArgs = args;
      if (command === 'node') {
        // Absolute node (the bridge's own) — a Scheduled-Task PATH may lack it.
        command = process.execPath;
        const script = args[0];
        if (!script || !fs.existsSync(script)) {
          if (Array.isArray(srv.npx) && srv.npx.length) { command = 'npx'; finalArgs = srv.npx.slice(); }
          else continue;
        }
      }
      const entry = { command, args: finalArgs };
      if (srv.env && typeof srv.env === 'object') entry.env = srv.env;
      out.mcpServers[name] = entry;
    }
    fs.mkdirSync(path.dirname(MCP_RESOLVED), { recursive: true });
    fs.writeFileSync(MCP_RESOLVED, JSON.stringify(out, null, 2), 'utf8');
    _mcpCache = { mtimeMs: st.mtimeMs, file: MCP_RESOLVED };
    return MCP_RESOLVED;
  } catch (e) {
    console.warn('[claude] mcp config resolve failed:', e.message);
    return null;
  }
}

// pid -> session key, for the dot map's ownership walk. Since v1.9.19 the CLI
// is spawned shell:false, so this pid IS claude.exe; the dot map's ancestor
// walk still works either way.
function livePids() {
  const m = new Map();
  for (const [key, r] of runs) if (r && r.child && r.child.pid) m.set(r.child.pid, key);
  return m;
}

// v1.9.19 (fresh-eyes #5): tree-kill while the root is alive, release the busy
// slot on close — see lib/spawn-cli.js stopRun.
function stop(key) { return stopRun(runs, key); }

/** True if tool name / input looks like a background agent or async shell. */
function looksBackground(name, inputPreview) {
  const n = String(name || '');
  const inp = String(inputPreview || '');
  if (/^(Task|Agent|TaskCreate|AgentCreate)$/i.test(n) && /run_in_background|background\s*[:=]\s*true/i.test(inp)) return true;
  if (/^Bash$/i.test(n) && /run_in_background|background\s*[:=]\s*true/i.test(inp)) return true;
  if (/background/i.test(n)) return true;
  return false;
}

/**
 * Run one prompt against a session.
 * onEvent(ev) receives: {kind:'init'|'delta'|'tool'|'done'|'error'|'activity', ...}
 * Returns runId immediately.
 */
function run({ key, prompt, cwd, model, resumeSessionId, onEvent, effort, system, profile, env: profileEnv, maxTurns, providerCfg }) {
  if (runs.has(key)) throw new Error('session busy');
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  onEvent = stampRunId(onEvent, runId); // every event names its run (v1.9.19)

  // Values arriving over the relay are validated against strict shapes before
  // touching the command line — quoting alone is not trustworthy on cmd.exe.
  // opus-5 is not a Claude Code id (the flag is claude-opus-5). Map before
  // the shape check so a phone still sending the short name actually runs.
  if (model) model = canonicalClaudeModel(model);
  if (model && !/^[a-zA-Z0-9._[\]-]{1,64}$/.test(model)) throw new Error('invalid model'); // allow the [1m] 1M-context suffix
  if (resumeSessionId && !/^[a-zA-Z0-9-]{8,64}$/.test(resumeSessionId)) throw new Error('invalid session id');
  // v1.9.21 (Agent Hub agents): effort is one of three words; a persona is
  // plain text capped at 32k and only ever reaches the CLI through a file.
  if (effort && !/^(low|medium|high)$/.test(String(effort))) throw new Error('invalid effort');
  if (system != null && typeof system !== 'string') throw new Error('invalid system');
  if (system && system.length > 32768) throw new Error('system too long');

  const cmd = resolveClaude();
  // v1.9.19 (fresh-eyes #5): args array + shell:false — child.pid is claude.exe
  // itself, so ◼ Stop's tree-kill reaches the CLI and its MCP children, and no
  // flag ever passes through cmd.exe parsing. lib/spawn-cli.js falls back to an
  // explicit cmd.exe wrapper only if `claude` ever resolves to a .cmd shim.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--dangerously-skip-permissions'];
  // Browser power for headless sessions: Playwright + Chrome DevTools MCP servers
  // (the Claude-in-Chrome extension can't pair with -p sessions; this closes the gap).
  // profile 'fieldagent' (lib/fieldagent.js, bridge 1.9.86): the WORK work agent is run
  // exactly as his own Telegram listener runs him (work-agent/chat.mjs) - no
  // browser MCP servers from this bridge, no persona/headless append file, a
  // turn cap, and an env the CALLER built from an allowlist (never ours).
  // His walls are the guard hook in his own folder; none of this can widen it.
  const fieldagent = profile === 'fieldagent';
  if (profile && !fieldagent) throw new Error('invalid profile');
  const mcpConfig = fieldagent ? null : resolveMcpConfig();
  if (mcpConfig) args.push('--mcp-config', mcpConfig);
  if (model) args.push('--model', model);
  if (resumeSessionId) args.push('--resume', resumeSessionId);
  // Agent Core slice 26 (Q3; loop-facts section 10): a build session wraps at
  // its memory line with auto-wrap, never by Claude Code's idle compaction (a
  // model-written summary at an unpredictable moment). Fieldagent keeps the launch
  // his own listener uses.
  if (!fieldagent) args.push('--settings', IDLE_COMPACTION_OFF);
  // File form keeps the multi-line policy off the command line entirely.
  const appendFile = fieldagent ? null : ensureHeadlessAppendFile();
  // One append file per run: the standing headless policy first, then the
  // caller's persona (Agent Hub agents, v1.9.21). The CLI takes one
  // --append-system-prompt-file, so the two are joined into a temp file that
  // is removed when the run closes.
  let appendPath = appendFile && fs.existsSync(appendFile) ? appendFile : null;
  let tmpAppend = null;
  if (system) {
    tmpAppend = path.join(require('os').tmpdir(), `bridge-system-${runId}.md`);
    const base = appendPath ? fs.readFileSync(appendPath, 'utf8') + '\n\n' : '';
    fs.writeFileSync(tmpAppend, base + system, 'utf8');
    appendPath = tmpAppend;
  }
  if (appendPath) args.push('--append-system-prompt-file', appendPath);
  if (effort) args.push('--effort', String(effort));
  if (fieldagent && Number.isInteger(maxTurns) && maxTurns > 0 && maxTurns <= 200) args.push('--max-turns', String(maxTurns));

  // M2 (slice 4): never let the child inherit ANTHROPIC_API_KEY — a key in
  // the bridge's own env would silently bill the API instead of the
  // logged-in claude.ai subscription. Same pattern as codex-cli.js dropping
  // OPENAI_API_KEY from its spawn env.
  const appDataDir = !fieldagent && providerCfg && providerCfg.appDataDir ? providerCfg.appDataDir : null;
  const env = fieldagent ? buildChildEnv(profileEnv && typeof profileEnv === 'object' ? profileEnv : {}) : buildChildEnv(process.env, appDataDir);
  const child = spawnCli(cmd, args, { cwd: cwd || process.env.USERPROFILE, windowsHide: true, env });
  runs.set(key, { child, runId });

  // Chunked non-blocking stdin — large seamless-continuation primes used to
  // stall the whole bridge (session clicks hung on skeleton until wake).
  writeStdin(child.stdin, prompt).catch(() => {});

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

  const state = {
    sessionId: null, text: '', tools: [], cost: null, durationMs: null, done: false,
    sawBackground: false,
  };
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
    if (ev.type === 'system' && ev.subtype === 'init') {
      state.sessionId = ev.session_id;
      onEvent({ kind: 'init', sessionId: ev.session_id, model: ev.model, cwd: ev.cwd, apiKeySource: ev.apiKeySource });
    } else if (ev.type === 'stream_event') {
      const e = ev.event || {};
      if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        state.text += e.delta.text;
        pushDelta(e.delta.text);
      } else if (e.type === 'content_block_start' && e.content_block?.type === 'tool_use') {
        const tool = { name: e.content_block.name };
        state.tools.push(tool);
        if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
        onEvent({ kind: 'tool', name: tool.name });
      } else if (e.type === 'content_block_delta' && (e.delta?.type === 'thinking_delta' || e.delta?.thinking)) {
        // Keep hang-watch alive during long silent reasoning (Fable/Opus).
        onEvent({ kind: 'activity', phase: 'thinking' });
      }
    } else if (ev.type === 'assistant' && ev.message?.content) {
      for (const block of ev.message.content) {
        if (block.type === 'tool_use' && block.input) {
          const last = state.tools.findLast?.((t) => t.name === block.name && !t.input) ||
            state.tools.slice().reverse().find((t) => t.name === block.name && !t.input);
          const preview = JSON.stringify(block.input).slice(0, 400);
          if (last) last.input = preview;
          if (looksBackground(block.name, preview)) {
            state.sawBackground = true;
            onEvent({ kind: 'activity', phase: 'background', name: block.name });
          }
          onEvent({ kind: 'tool_input', name: block.name, input: preview });
        }
      }
    } else if (ev.type === 'result') {
      if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
      state.done = true;
      state.cost = ev.total_cost_usd ?? null;
      state.durationMs = ev.duration_ms ?? null;
      if (ev.session_id) state.sessionId = ev.session_id;
      const ok = ev.subtype === 'success' && !ev.is_error;
      // result text is authoritative (includes text we may have missed)
      if (typeof ev.result === 'string' && ev.result.length > state.text.length) state.text = ev.result;
      // Clear busy BEFORE done so failover can start Grok/agy immediately and
      // subsequent phone messages don't queue forever while claude.exe lingers.
      // (v1.7.7 — root cause of "Still dead" after Claude spend-limit walls.)
      runs.delete(key);
      onEvent({
        kind: 'done', ok, sessionId: state.sessionId, cost: state.cost,
        durationMs: state.durationMs, text: state.text, tools: state.tools,
        usage: ev.usage || null, modelUsage: ev.modelUsage || null,
        steps: ev.num_turns ?? null,
        sawBackground: state.sawBackground || undefined,
        error: ok ? null : (ev.result || ev.subtype || 'unknown error'),
      });
    }
  }

  child.on('close', (code) => {
    runs.delete(key);
    if (tmpAppend) { try { fs.unlinkSync(tmpAppend); } catch {} }
    if (!state.done) {
      state.done = true;
      if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
      onEvent({
        kind: 'done', ok: false, sessionId: state.sessionId, cost: state.cost, durationMs: null,
        text: state.text, tools: state.tools, sawBackground: state.sawBackground || undefined,
        error: `claude exited (${code}) without result. ${stderrTail.slice(-400)}`,
      });
    }
  });
  child.on('error', (err) => {
    runs.delete(key);
    if (tmpAppend) { try { fs.unlinkSync(tmpAppend); } catch {} }
    if (state.done) return;
    state.done = true;
    // ENOENT is a missing exe OR a missing working folder — say which, so the
    // bridge repairs and retries the same helm instead of walking (v1.9.28).
    let text = `spawn failed: ${err.message}`;
    if (err && err.code === 'ENOENT') {
      const dir = cwd || process.env.USERPROFILE;
      if (dir && !fs.existsSync(dir)) text = `claude: working folder missing: ${dir}`;
      else if (cmd !== 'claude' && !fs.existsSync(cmd)) { claudeCmd = null; text = `claude: exe moved — ${cmd} is gone, re-resolving`; }
    }
    onEvent({ kind: 'done', ok: false, text: state.text, tools: state.tools, error: text });
  });

  return runId;
}

// H1 (slice 6): `claude --version` is read ONCE, at boot, asynchronously, under
// a 5 s timeout, and cached. It used to be an execSync on every `hello` (each
// hub reconnect) and every `client.hello` (each phone open) — a synchronous
// child spawn that froze the whole bridge while the CLI booted. claudeVersion()
// now only returns the cache; it never spawns anything.
const VERSION_TIMEOUT_MS = 5000;
let cachedVersion = null;
let versionPromise = null;
function primeClaudeVersion({ timeoutMs = VERSION_TIMEOUT_MS } = {}) {
  if (versionPromise) return versionPromise;
  versionPromise = new Promise((resolve) => {
    const finish = (err, stdout) => {
      cachedVersion = err ? null : (String(stdout || '').trim() || null);
      resolve(cachedVersion);
    };
    try {
      // Looked up at call time (not destructured at load) so a test can spy on it.
      const { execFile } = require('child_process');
      const cmd = resolveClaude();
      const opts = { encoding: 'utf8', timeout: timeoutMs, windowsHide: true };
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
        execFile('cmd.exe', ['/d', '/s', '/c', `""${cmd}" --version"`], opts, finish);
      } else {
        execFile(cmd, ['--version'], opts, finish);
      }
    } catch (e) { finish(e); }
  });
  return versionPromise;
}
function claudeVersion() { return cachedVersion; }
// Cheap synchronous presence check (no spawn beyond the once-per-process
// `where claude`): true when that lookup found a real file.
function claudeInstalled() {
  const cmd = resolveClaude();
  try { return cmd !== 'claude' && fs.existsSync(cmd); } catch { return false; }
}

/**
 * Dual spoken pack via cheap Haiku: { glance, walk } or null.
 * Fire-and-forget; never throws. Callers also accept a legacy plain string.
 *
 * USAGE DIET (v1.8.17): a bare `claude -p` spawn loads the FULL desk context —
 * global CLAUDE.md + memory + skills + plugins — measured at ~39,600 input-side
 * tokens PER RECAP for a 200-word summary. The stripped spawn below (replaced
 * system prompt, no tools, no setting sources, no MCP, neutral cwd) measured
 * 160 tokens total for the same job — a ~250x reduction. Summary quality is
 * unaffected: the task never needed tools or Lenny's project context.
 */
const os = require('os');
let recapCwd = null;
function ensureRecapCwd() {
  if (recapCwd) return recapCwd;
  // Neutral cwd with no CLAUDE.md in its ancestry (tmp, not the repo/home).
  const dir = path.join(os.tmpdir(), 'ms-recap-cwd');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  recapCwd = dir;
  return dir;
}
const RECAP_SYSTEM_PROMPT =
  'You turn assistant replies into short spoken summaries for a phone listener. '
  + 'Output EXACTLY the format the user requests. No preamble, no markdown.';
// Slice 3 (2026-10-02): the recap child runs with `--setting-sources ""`, so
// it loads no user settings and therefore runs NO user hooks — the fleet
// event bus can never hear it. Its spawn is tagged here so lib/fleet/agents.js
// can say so by name (`bridge child started with --setting-sources ""`)
// instead of "nothing heard yet". shell:true → child.pid is the cmd.exe; the
// registry/process-table row is the claude.exe UNDER it, so agents.js ties a
// row only when that claude.exe's ppid is a pid in this map AND it started
// after the spawn (a pid Windows reused for an orphan's dead parent cannot
// match). Entries live exactly as long as the cmd.exe does. A row that cannot
// be tied that way is left untagged — never guessed.
// lib/forever/adapters/claude-sub.mjs (the forever spine's reply lane, run
// in-process) spawns the same kind of child and tags it through the helper.
const settingSourcesEmptyParents = new Map(); // cmd.exe pid -> spawn time (ms)
// Record child.pid -> spawnedMs (Date.now() taken just before the spawn) and
// drop it on the child's exit/error — only if the entry is still this spawn's,
// so a late untag never deletes a newer spawn that reused the pid.
function tagSettingSourcesEmpty(child, spawnedMs) {
  if (!child || !child.pid) return;
  const cmdPid = child.pid;
  settingSourcesEmptyParents.set(cmdPid, spawnedMs);
  const untag = () => { if (settingSourcesEmptyParents.get(cmdPid) === spawnedMs) settingSourcesEmptyParents.delete(cmdPid); };
  child.once('exit', untag);
  child.once('error', untag);
}

function recap(text, cb) {
  try {
    const spawnedMs = Date.now();
    const child = spawn(
      `"${resolveClaude()}" -p --model haiku`
      + ` --system-prompt "${RECAP_SYSTEM_PROMPT}"`
      + ' --tools "" --setting-sources "" --strict-mcp-config',
      { shell: true, cwd: ensureRecapCwd(), windowsHide: true, env: buildChildEnv() },
    );
    tagSettingSourcesEmpty(child, spawnedMs);
    let out = '';
    const timer = setTimeout(() => {
      // H1: async tree-kill (was execSync) — never block the bridge's loop.
      try { require('child_process').execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {}); } catch {}
    }, 60_000);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.on('close', () => {
      clearTimeout(timer);
      const raw = out.trim().replace(/^["'\s]+|["'\s]+$/g, '');
      if (!raw || raw.length < 15) return cb(null);
      // Prefer dual labels; fall back to raw string for the registry parser
      const glanceM = raw.match(/(?:^|\n)\s*GLANCE\s*:\s*([\s\S]*?)(?=\n\s*WALK\s*:|$)/i);
      const walkM = raw.match(/(?:^|\n)\s*WALK\s*:\s*([\s\S]*?)$/i);
      if (glanceM || walkM) {
        const glance = glanceM ? glanceM[1].trim() : null;
        const walk = walkM ? walkM[1].trim() : null;
        if ((glance && glance.length >= 15) || (walk && walk.length >= 15)) {
          return cb({ glance: glance || null, walk: walk || null });
        }
      }
      cb(raw.length <= 1600 ? raw : null);
    });
    child.on('error', () => { clearTimeout(timer); cb(null); });
    child.stdin.write(
      'Turn this assistant reply into TWO spoken pieces for a phone listener walking and building.\n\n'
      + 'GLANCE: 1-2 plain sentences, max 40 words. Outcome + any action needed. No markdown, lists, code, or file paths.\n\n'
      + 'WALK: Spoken walk brief, 120-200 words of plain prose. Cover outcome, key decisions/findings, '
      + 'anything needing the user, and one next step. No tool theater, file paths, commands, or code.\n\n'
      + 'Output EXACTLY:\nGLANCE: …\nWALK: …\n\n---\n'
      + String(text).slice(0, 12000),
    );
    child.stdin.end();
  } catch { cb(null); }
}

// resolveClaude is exported (slice 1, 2026-10-02) so lib/wrap.js and
// lib/fleet/agents.js resolve the CLI the same way this runner does, instead
// of a second hard-coded path. Behaviour of the runner itself is unchanged.
module.exports = { run, stop, isBusy, busyKeys, livePids, claudeVersion, primeClaudeVersion, claudeInstalled, recap, resolveMcpConfig, canonicalClaudeModel, buildChildEnv, resolveClaude, settingSourcesEmptyParents, tagSettingSourcesEmpty, IDLE_COMPACTION_OFF };
