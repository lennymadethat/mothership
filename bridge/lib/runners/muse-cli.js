// Muse CLI runner — Meta's Muse Code agentic CLI runner.
// Resolves binary via `where muse` or WSL fallback `wsl.exe muse`.
// Drives `muse exec --json --yolo --prompt-file <tmp>`; parses the MSP JSONL
// envelope (payload_type/payload) Muse Code 1.4.7 actually emits, and resumes
// via `--session-id <uuid>`. All verified live on this machine 2026-10-12.
const { spawn, execSync, exec } = require('child_process');
const { spawnCli, stopRun, stampRunId } = require('../spawn-cli');
const fs = require('fs');
const os = require('os');
const path = require('path');

let museCmd = null;
function resolveMuse() {
  if (museCmd && (museCmd === 'muse' || museCmd === 'wsl.exe muse' || fs.existsSync(museCmd))) return museCmd;
  museCmd = null;

  // 1. Try Windows PATH via `where muse`
  try {
    const out = execSync('where muse', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0];
    if (out) {
      // `where muse` lands on muse.cmd, a shim into .muse-launcher.ps1. Two
      // problems with spawning it: spawnCli's cmd.exe line breaks on an
      // absolute shim path, and the launcher's PS binder rejects some argv
      // shapes. The shim only picks muse-bin-<version>.exe beside it and
      // sometimes self-updates, so resolve that real exe and spawn it
      // directly (shell:false, child.pid IS the CLI). Interactive `muse`
      // runs still go through the launcher and keep updating.
      if (/\.(cmd|bat)$/i.test(out)) {
        try {
          const dir = path.dirname(out);
          let exe = null;
          try {
            const v = fs.readFileSync(path.join(dir, '.muse-version'), 'utf8').trim();
            const named = path.join(dir, `muse-bin-${v}.exe`);
            if (v && fs.existsSync(named)) exe = named;
          } catch {}
          if (!exe) {
            const bins = fs.readdirSync(dir).filter((f) => /^muse-bin-.*\.exe$/i.test(f)).sort().reverse();
            if (bins.length) exe = path.join(dir, bins[0]);
          }
          if (exe) { museCmd = exe; return museCmd; }
        } catch {}
      }
      museCmd = out; return museCmd;
    }
  } catch {}

  // 1b. The install dir directly: an elevated/system bridge's PATH often
  // lacks the per-user Programs folder, so `where muse` misses a perfectly
  // good install (observed live in the 1.9.77 bridge, 2026-10-13). The shim
  // only picks muse-bin-<version>.exe beside it; resolve that exe here too.
  try {
    const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'muse');
    let exe = null;
    try {
      const v = fs.readFileSync(path.join(dir, '.muse-version'), 'utf8').trim();
      const named = path.join(dir, `muse-bin-${v}.exe`);
      if (v && fs.existsSync(named)) exe = named;
    } catch {}
    if (!exe) {
      const bins = fs.readdirSync(dir).filter((f) => /^muse-bin-.*\.exe$/i.test(f)).sort().reverse();
      if (bins.length) exe = path.join(dir, bins[0]);
    }
    if (exe) { museCmd = exe; return museCmd; }
  } catch {}

  // 2. Try WSL fallback: `wsl.exe which muse`
  try {
    const out = execSync('wsl.exe which muse', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0];
    if (out && !out.includes('not found')) {
      museCmd = 'wsl.exe muse';
      return museCmd;
    }
  } catch {}

  museCmd = 'muse';
  return museCmd;
}

function version() {
  try {
    const cmd = resolveMuse();
    const runCmd = cmd === 'wsl.exe muse' ? 'wsl.exe muse --version' : `"${cmd}" --version`;
    return execSync(runCmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function versionAsync() {
  return new Promise((resolve) => {
    let cmd;
    try { cmd = resolveMuse(); } catch { return resolve(null); }
    const runCmd = cmd === 'wsl.exe muse' ? 'wsl.exe muse --version' : `"${cmd}" --version`;
    try {
      exec(runCmd, { encoding: 'utf8', windowsHide: true, timeout: 30_000 }, (err, out) => {
        if (err && err.killed) return resolve(undefined);
        resolve(err ? null : (String(out || '').trim() || null));
      });
    } catch {
      resolve(null);
    }
  });
}

// Muse Code 1.4.7 stores its login at ~/.config/muse/auth.json (NOT ~/.muse/).
const AUTH = path.join(os.homedir(), '.config', 'muse', 'auth.json');
function hasLogin() {
  try {
    if (fs.existsSync(AUTH)) {
      const a = JSON.parse(fs.readFileSync(AUTH, 'utf8'));
      return !!(a.access_token || a.token || a.logged_in || a.authenticated || Object.keys(a).length > 0);
    }
    return true;
  } catch {
    return true;
  }
}

function available() {
  try { return !!version() && hasLogin(); } catch { return false; }
}

async function availableAsync() {
  try {
    const v = await versionAsync();
    if (v === undefined) return null;
    return !!v && hasLogin();
  } catch { return false; }
}

const runs = new Map(); // key -> { child, runId }
function isBusy(key) { return runs.has(key); }
function busyKeys() { return [...runs.keys()]; }
function livePids() {
  const m = new Map();
  for (const [key, r] of runs) if (r && r.child && r.child.pid) m.set(r.child.pid, key);
  return m;
}
function stop(key) { return stopRun(runs, key); }

const DEFAULT_MODEL = 'muse-wonder-full-1.0';
function pickModel(model, providerCfg) {
  if (model && /^[a-zA-Z0-9._/-]{1,64}$/.test(model)) return model;
  return (providerCfg && providerCfg.defaultModel) || DEFAULT_MODEL;
}

/**
 * Run one prompt against a session.
 * onEvent(ev) receives {kind:'init'|'delta'|'tool'|'tool_input'|'done'}.
 */
function run({ key, prompt, cwd, model, effort, resumeSessionId, onEvent, providerCfg }) {
  if (runs.has(key)) throw new Error('session busy');
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  onEvent = stampRunId(onEvent, runId);

  const mdl = pickModel(model, providerCfg);
  if (!/^[a-zA-Z0-9._/-]{1,64}$/.test(mdl)) throw new Error('invalid model');
  if (resumeSessionId && !/^[a-zA-Z0-9_-]{6,80}$/.test(resumeSessionId)) throw new Error('invalid session id');

  // The prompt goes through --prompt-file, never argv/stdin: muse's Windows
  // launcher (muse.cmd -> .muse-launcher.ps1) crashes on a bare '-' argument,
  // and a long prompt must never ride cmd.exe quoting anyway.
  const promptFile = path.join(os.tmpdir(), `muse-prompt-${runId}.txt`);
  try {
    fs.writeFileSync(promptFile, String(prompt == null ? '' : prompt), 'utf8');
  } catch (e) {
    throw new Error(`muse prompt file: ${e.message}`);
  }
  const toWslPath = (p) => {
    const m = /^([A-Za-z]):\\(.*)$/.exec(p);
    return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : p;
  };

  const resolved = resolveMuse();
  let cmd, args;
  if (resolved === 'wsl.exe muse') {
    cmd = 'wsl.exe';
    args = ['muse', 'exec', '--json', '--yolo', '--prompt-file', toWslPath(promptFile)];
  } else {
    cmd = resolved;
    args = ['exec', '--json', '--yolo', '--prompt-file', promptFile];
  }
  // Headless resume is `--session-id <uuid>` on exec (verified: the run recalls
  // the earlier conversation). `muse exec resume ...` is not a real subcommand.
  if (resumeSessionId) args.push('--session-id', resumeSessionId);
  if (effort && /^(none|minimal|low|medium|high|xhigh|max|ultra)$/i.test(effort)) {
    args.push('--reasoning-effort', effort.toLowerCase());
  }
  // `--model`, not `-m`: 1.4.7 rejects `-m` as an unexpected argument.
  if (mdl) args.push('--model', mdl);

  const started = Date.now();
  let child;
  try { child = spawnCli(cmd, args, { cwd: cwd || process.env.USERPROFILE, windowsHide: true }); }
  catch (e) {
    try { fs.unlinkSync(promptFile); } catch {}
    throw e;
  }
  runs.set(key, { child, runId });

  // Prompt already delivered via --prompt-file; close stdin so nothing waits on it.
  try { child.stdin.end(); } catch {}
  child.stdin.on('error', () => {});

  onEvent({ kind: 'init', model: mdl, apiKeySource: 'subscription' });

  let deltaBuf = '';
  let flushTimer = null;
  const flushDeltas = () => { if (deltaBuf) { onEvent({ kind: 'delta', text: deltaBuf }); deltaBuf = ''; } flushTimer = null; };
  const pushDelta = (t) => { deltaBuf += t; if (!flushTimer) flushTimer = setTimeout(flushDeltas, 150); };

  const state = { sessionId: resumeSessionId || null, text: '', tools: [], done: false, usage: null, err: null };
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
    // MSP envelope (Muse Code 1.4.7 --json): every line is
    // { stream:{kind,id}, payload_type, payload:{...} }. Text streams as
    // run.output.delta payload.text; the run ends with run.terminal.* whose
    // payload.text is the full reply; the session id rides stream.id.
    const pt = typeof ev.payload_type === 'string' ? ev.payload_type : '';
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : null;
    if (p && pt) {
      if (ev.stream && ev.stream.kind === 'session' && ev.stream.id) {
        state.sessionId = ev.stream.id;
      }
      if (pt === 'run.output.delta' && typeof p.text === 'string' && p.text) {
        state.text += p.text;
        pushDelta(p.text);
      } else if (pt === 'task.lifecycle.proposed') {
        const kind = p.event && typeof p.event.task_kind === 'string' ? p.event.task_kind : '';
        if (kind && /tool/i.test(kind) && !/^reminder|^model\./i.test(kind)) {
          const name = kind.split('.').pop() || 'tool';
          const tid = p.task_id || `${name}-${state.tools.length}`;
          if (!toolSeen.has(tid)) {
            toolSeen.add(tid);
            state.tools.push({ name, id: tid });
            if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
            onEvent({ kind: 'tool', name });
          }
        }
      } else if (pt === 'tool.result' && state.tools.length === 0) {
        // Fallback only: task.lifecycle.proposed already names real tool calls;
        // a tool.result (call_id-keyed, nameless) would otherwise add a phantom
        // generic 'tool' beside every named one.
        const tid = p.call_id || `tool-${state.tools.length}`;
        if (!toolSeen.has(tid)) {
          toolSeen.add(tid);
          state.tools.push({ name: 'tool', id: tid });
          if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
          onEvent({ kind: 'tool', name: 'tool' });
        }
      } else if (pt.startsWith('run.terminal')) {
        if (p.terminal === 'completed') {
          if (!state.text && typeof p.text === 'string') state.text = p.text;
        } else if (p.terminal) {
          state.err = p.reason || `muse run ${p.terminal}`;
        }
      }
      return;
    }
    const type = ev.type || ev.event;
    if (ev.session_id || ev.sessionId || ev.thread_id || ev.threadId) {
      state.sessionId = ev.session_id || ev.sessionId || ev.thread_id || ev.threadId;
    }
    if (type === 'thread.started' || type === 'session.started' || type === 'session_start') {
      if (ev.thread_id || ev.sessionId || ev.session_id) state.sessionId = ev.thread_id || ev.sessionId || ev.session_id;
    }
    if (type === 'text' || type === 'delta' || type === 'agent_message_chunk') {
      const delta = typeof ev.text === 'string' ? ev.text : typeof ev.delta === 'string' ? ev.delta : '';
      if (delta) {
        state.text += delta;
        pushDelta(delta);
      }
    } else if (type === 'item.completed' && ev.item && ev.item.type === 'text') {
      const delta = ev.item.text || '';
      if (delta) {
        state.text += delta;
        pushDelta(delta);
      }
    }
    if (type === 'tool_call' || type === 'tool_use' || type === 'item.started') {
      const name = ev.name || ev.tool || (ev.item && (ev.item.name || ev.item.tool)) || 'tool';
      const tid = ev.id || ev.tool_call_id || (ev.item && ev.item.id) || `${name}-${state.tools.length}`;
      if (!toolSeen.has(tid)) {
        toolSeen.add(tid);
        state.tools.push({ name, id: tid });
        if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
        onEvent({ kind: 'tool', name });
      }
    }
    if (type === 'turn.completed' || type === 'turn_finish' || type === 'done') {
      if (ev.usage) state.usage = ev.usage;
    }
  }

  child.on('error', (err) => { state.err = err.message; finish(); });
  child.on('close', (code) => {
    if (code !== 0 && !state.text && !state.err) {
      state.err = `muse exited with code ${code}${stderrTail ? `: ${stderrTail.slice(0, 300)}` : ''}`;
    }
    finish();
  });

  function finish() {
    if (state.done) return;
    state.done = true;
    runs.delete(key);
    try { fs.unlinkSync(promptFile); } catch {}
    if (flushTimer) { clearTimeout(flushTimer); flushDeltas(); }
    onEvent({
      kind: 'done',
      ok: !state.err,
      text: state.text,
      sessionId: state.sessionId,
      tools: state.tools.map(t => t.name),
      usage: state.usage,
      turnMs: Date.now() - started,
      error: state.err,
    });
  }

  return runId;
}

module.exports = {
  resolveMuse,
  version,
  versionAsync,
  available,
  availableAsync,
  isBusy,
  busyKeys,
  livePids,
  stop,
  run,
  pickModel,
  DEFAULT_MODEL,
};
