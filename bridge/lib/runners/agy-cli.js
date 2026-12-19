// Antigravity CLI (`agy`) headless runner — Google's agentic CLI, an AGENTIC
// peer to the Claude/Grok runners (full built-in tools, reads the same CLAUDE.md,
// native conversation resume). Rides the user's **Google AI Pro OAuth login** —
// NO API key, FLAT-RATE (not per-token metered). One subscription exposes Gemini
// 3.x, Claude Opus/Sonnet 4.6, and GPT-OSS; we default to Gemini 3.7 Flash.
//
// Interface (probed 2026-07-18, agy 1.1.4):
//   agy -p "<prompt>" --dangerously-skip-permissions --model "<name>"
//       --output-format json [--conversation <id>]
// `--output-format json` prints ONE buffered JSON object at completion:
//   { conversation_id, status:"SUCCESS", response, duration_seconds, num_turns,
//     usage:{input_tokens,output_tokens,thinking_tokens,total_tokens} }
// So this runner is NON-streaming: no live token deltas — we emit the whole
// answer as one delta + done when the process closes. conversation_id → native
// resume via --conversation. Prompt is an ARG (no stdin), so we spawn WITHOUT a
// shell (args array, CreateProcess ~32k limit, zero shell-escaping/injection) and
// cap an over-long prime — native resume keeps every later turn tiny anyway.
const { spawn, execSync, exec } = require('child_process');
const { stopRun, stampRunId } = require('../spawn-cli');
const fs = require('fs');
const path = require('path');

let agyCmd = null;
function resolveAgy() {
  if (agyCmd) return agyCmd;
  try {
    const out = execSync('where agy', { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    if (out) { agyCmd = out; return agyCmd; }
  } catch {}
  // The installer added %LOCALAPPDATA%\agy\bin to User PATH, but the bridge may
  // predate that — fall back to the known install path.
  const la = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
  agyCmd = path.join(la, 'agy', 'bin', 'agy.exe');
  return agyCmd;
}

function version() {
  try { return execSync(`"${resolveAgy()}" --version`, { encoding: 'utf8' }).trim(); } catch { return null; }
}

// Async twin of version() for the availability cache (runners/index.js,
// v1.9.19): never blocks the bridge loop. Same command, same trim.
function versionAsync() {
  return new Promise((resolve) => {
    let cmd;
    try { cmd = resolveAgy(); } catch { return resolve(null); }
    try {
      exec(`"${cmd}" --version`, { encoding: 'utf8', windowsHide: true, timeout: 30_000 }, (err, out) => {
        if (err && err.killed) return resolve(undefined); // timed out: learned nothing
        resolve(err ? null : (String(out || '').trim() || null));
      });
    } catch { resolve(null); }
  });
}

// Available when the binary is present. Auth is an interactive Google OAuth login
// that agy persists itself (Windows credential store) — a real headless run picks
// it up for the same user, so binary-present is the gate. If the login ever
// lapses, the run errors and the failover chain moves on.
function available() { return !!version(); }
async function availableAsync() {
  const v = await versionAsync();
  if (v === undefined) return null; // timed out: unknown, not OFF
  return !!v;
}

// The runner default: Gemini Flash at its highest effort — the model-
// catalog's antigravity default and ladder step 1. (The pre-fix pickModel
// REJECTED every Gemini 3.x name/slug and silently rewrote the lane to
// Argon; the agy-cli tests pin the corrected behaviour.)
const FLASH_HIGH = 'Gemini 3.8 Flash (High)';

// Ignore a Claude/other model name handed down from the session (e.g. "opus") —
// use an agy model or the default. Accept agy's own model names in BOTH
// forms the estate uses: display names ('Gemini 3.8 Flash (High)',
// 'Claude Opus 4.6 (Thinking)', 'GPT-OSS 120B (Medium)') and slugs
// ('gemini-3.8-flash-high', 'claude-opus-4-6-thinking'). A bare alias like
// 'opus' names no Antigravity family and falls back.
const AGY_MODEL_RE = /^[A-Za-z0-9 .()\-]{1,40}$/;
function pickModel(model, providerCfg) {
  if (model && AGY_MODEL_RE.test(model) && /gemini|argon|claude|gpt/i.test(model)) return model;
  return (providerCfg && providerCfg.defaultModel) || FLASH_HIGH;
}

// Brain transcript JSONL -> UI events. agy writes one JSON object per line
// to the conversation's transcript.jsonl; a chunk may end mid-line, so the
// unterminated tail is returned as `carry` for the next call. A record's
// thinking (or a content record that isn't the user's own input) surfaces
// as a thinking event; each tool call surfaces as tool + tool_input.
function extractTranscriptEvents(chunk, carry) {
  const text = String(carry || '') + String(chunk || '');
  const lines = text.split('\n');
  const nextCarry = lines.pop();
  const events = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    let rec;
    try { rec = JSON.parse(t); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    const hasThinking = typeof rec.thinking === 'string' && !!rec.thinking;
    const hasContent = typeof rec.content === 'string' && !!rec.content && rec.type !== 'USER_INPUT';
    if (hasThinking || hasContent) events.push({ kind: 'thinking' });
    if (Array.isArray(rec.tool_calls)) {
      for (const call of rec.tool_calls) {
        if (!call || typeof call.name !== 'string') continue;
        events.push({ kind: 'tool', name: call.name });
        events.push({ kind: 'tool_input', name: call.name, input: call.args || {} });
      }
    }
  }
  return { events, carry: nextCarry };
}

// Read a file's first line WHOLE (the line can exceed 16 KB on its own —
// a fixed-size prefix read would cut a long primed USER_INPUT in half).
function readFirstLine(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunks = [];
    const buf = Buffer.alloc(65536);
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      const eol = slice.indexOf(0x0a);
      if (eol >= 0) { chunks.push(slice.subarray(0, eol)); break; }
      chunks.push(Buffer.from(slice));
      pos += n;
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { fs.closeSync(fd); }
}

// Locate the brain transcript for a primed run: scan the conversation
// dirs under the brain root for .system_generated/logs/transcript.jsonl
// fresh enough (>= sinceMs) whose opening USER_INPUT carries this exact
// prompt inside <USER_REQUEST>…</USER_REQUEST>. Newest match wins.
function findBrainTranscript(rootDir, sinceMs, promptArg) {
  if (!rootDir || !promptArg) return null;
  let entries;
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return null; }
  const candidates = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const f = path.join(rootDir, e.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = fs.statSync(f);
      if (sinceMs && st.mtimeMs < sinceMs) continue;
      candidates.push({ f, mtimeMs: st.mtimeMs });
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { f } of candidates) {
    try {
      const rec = JSON.parse(readFirstLine(f));
      if (!rec || rec.type !== 'USER_INPUT' || typeof rec.content !== 'string') continue;
      const m = rec.content.match(/<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/);
      const asked = m ? m[1] : rec.content;
      if (asked && (asked === promptArg || asked.includes(promptArg) || promptArg.includes(asked))) return f;
    } catch {}
  }
  return null;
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

const MAX_PROMPT = 30000; // CreateProcess arg ceiling guard; native resume keeps later turns small

// Keep SEAMLESS CONTINUATION / STATE / INDEX head + newest user tail.
// Naive slice(-MAX) dropped the re-prime preamble after host restart —
// agent got recent text but "forgot" every earlier gate/link (the agenthub
// checklist amnesia). Prefer bridge's user-message marker; else head+tail.
function fitPromptArg(prompt, max) {
  const s = prompt || '';
  if (s.length <= max) return s;
  const marker = "[The user's newest message follows — just continue.]\n\n";
  const idx = s.lastIndexOf(marker);
  if (idx > 0) {
    const head = s.slice(0, idx + marker.length);
    const tail = s.slice(idx + marker.length);
    const headBudget = Math.floor(max * 0.55);
    let headPart = head;
    if (head.length > headBudget) {
      const headKeep = Math.floor(headBudget * 0.40);
      const tailKeep = Math.floor(headBudget * 0.50);
      headPart = head.slice(0, headKeep)
        + '\n\n[…re-prime middle truncated for argv ceiling — use recall.mjs for dropped turns…]\n\n'
        + head.slice(-tailKeep);
    }
    const room = Math.max(1500, max - headPart.length - 20);
    const tailPart = tail.length > room ? tail.slice(-room) : tail;
    const combined = headPart + tailPart;
    return combined.length <= max ? combined : combined.slice(0, max);
  }
  const headN = Math.floor(max * 0.4);
  const tailN = max - headN - 60;
  return s.slice(0, headN) + '\n\n[…truncated…]\n\n' + s.slice(-tailN);
}

/**
 * Run one prompt against a session. Same contract as the Claude runner:
 * onEvent(ev) receives {kind:'init'|'delta'|'done'}. Returns runId immediately.
 */
function run({ key, prompt, cwd, model, resumeSessionId, onEvent, providerCfg }) {
  if (runs.has(key)) throw new Error('session busy');
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  onEvent = stampRunId(onEvent, runId); // every event names its run (v1.9.19)
  const ctxWin = (providerCfg && providerCfg.ctx) || 1048576;

  const mdl = pickModel(model, providerCfg);
  if (!AGY_MODEL_RE.test(mdl)) throw new Error('invalid model');
  if (resumeSessionId && !/^[a-f0-9-]{8,64}$/i.test(resumeSessionId)) throw new Error('invalid session id');

  // Prompt is an ARG (no stdin / no --prompt-file). On the first prime after a
  // provider switch or boot rehydrate the package can be large — fit head+tail
  // under the CreateProcess ceiling so STATE/INDEX survive. Later turns are
  // just the new message (native --conversation resume).
  const promptArg = fitPromptArg(prompt, MAX_PROMPT);

  const args = ['-p', promptArg, '--dangerously-skip-permissions', '--model', mdl, '--output-format', 'json', '--print-timeout', '15m'];
  if (resumeSessionId) args.push('--conversation', resumeSessionId);

  const started = Date.now();
  const child = spawn(resolveAgy(), args, {
    cwd: cwd || process.env.USERPROFILE, windowsHide: true, shell: false,
  });
  runs.set(key, { child, runId });

  // init WITHOUT a sessionId — agy's conversation_id arrives in the final JSON.
  onEvent({ kind: 'init', model: mdl, apiKeySource: 'oauth' });
  // Non-streaming: honest "buffering" phase so the chip isn't a dead light.
  onEvent({ kind: 'activity', phase: 'buffering' });

  let out = '';
  let stderrTail = '';
  const state = { done: false };
  // Heartbeat while the whole answer is buffered — elapsed still ticks client-side;
  // this re-asserts phase if the UI resyncs mid-wait.
  const beat = setInterval(() => {
    if (state.done) return;
    onEvent({ kind: 'activity', phase: 'buffering' });
  }, 5000);

  child.stdout.on('data', (c) => { out += c.toString('utf8'); });
  child.stderr.on('data', (c) => { stderrTail = (stderrTail + c.toString('utf8')).slice(-2000); });

  // Pull the JSON object out of stdout (agy prints exactly one; be defensive
  // about any stray leading/trailing lines).
  function parseResult(s) {
    const t = (s || '').trim();
    try { return JSON.parse(t); } catch {}
    const i = t.indexOf('{'); const j = t.lastIndexOf('}');
    if (i >= 0 && j > i) { try { return JSON.parse(t.slice(i, j + 1)); } catch {} }
    return null;
  }

  // agy often returns status ERROR after a successful multi-tool turn when a
  // late Read fails (G: Drive lag, missing path, re-read of just-written file)
  // while still delivering a full useful response. Red-failing those is a lie.
  // Seen on Harvestor Harry: full Operator Recap + vault write + /events, then
  // "unable to read the target file" → UI said Failed while work was done.
  const SOFT_AGY_ERR = /unable to read the target file|could not read (?:the )?file|file not found|ENOENT|no such file or directory|path does not exist|is not a valid file|target file|no such file/i;
  const HARD_AGY_ERR = /not authenticated|auth(?:entication)? failed|login required|oauth|quota|rate.?limit|billing|api[_ ]?key|permission denied|content.?filter|output blocked/i;
  // Strong completion signals (harvest recaps, long agent deliverables).
  const LOOKS_COMPLETE = /operator (?:ingest )?recap|history log status|vault path|vault_page|## |### |\*\*Video Title\*\*|sharpest takeaways/i;

  function agyOk(status, text, rawErr) {
    if (status === 'SUCCESS') return true;
    const t = String(text || '').trim();
    const e = String(rawErr || '');
    if (t.length < 80) return false;
    if (HARD_AGY_ERR.test(e)) return false;
    if (SOFT_AGY_ERR.test(e)) return true;
    // Long complete answer + no hard error → treat as success (status ERROR is noisy).
    if (t.length >= 400 && LOOKS_COMPLETE.test(t) && !/^\s*error\b/i.test(t.slice(0, 40))) return true;
    return false;
  }

  function finish(res, closeCode) {
    if (state.done) return;
    state.done = true;
    clearInterval(beat);
    runs.delete(key);
    if (!res) {
      onEvent({
        kind: 'done', ok: false, text: '', tools: [], durationMs: Date.now() - started,
        error: `agy exited (${closeCode}) without JSON. ${stderrTail.slice(-400)}`,
      });
      return;
    }
    const text = typeof res.response === 'string' ? res.response.replace(/\n+$/, '') : '';
    const rawErr = res.error || '';
    const ok = agyOk(res.status, text, rawErr);
    if (text) {
      onEvent({ kind: 'activity', phase: 'writing' });
      onEvent({ kind: 'delta', text }); // non-streaming: surface the whole answer at once
    }
    const u = res.usage || {};
    // Soft-promoted turns keep a quiet note for logs; UI treats as success (ok:true).
    const errOut = ok
      ? null
      : `agy: ${(res.status || 'error')}${rawErr ? ' — ' + rawErr : ''}${(!res.status && text) ? ' — ' + text.slice(0, 200) : ''}`;
    onEvent({
      kind: 'done', ok, sessionId: res.conversation_id || null, cost: null,
      durationMs: Date.now() - started, text, tools: [],
      steps: res.num_turns ?? null,
      usage: {
        input_tokens: u.input_tokens || 0,
        output_tokens: u.output_tokens || 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: { [mdl]: { inputTokens: u.input_tokens || 0, cacheReadInputTokens: 0, contextWindow: ctxWin } },
      error: errOut,
      // so operators can see we overrode a soft tool ERROR when status≠SUCCESS
      softPromote: (!!ok && res.status !== 'SUCCESS') || undefined,
    });
  }

  child.on('close', (code) => finish(parseResult(out), code));
  child.on('error', (err) => {
    if (state.done) return;
    state.done = true;
    clearInterval(beat);
    runs.delete(key);
    onEvent({ kind: 'done', ok: false, text: '', tools: [], error: `agy spawn failed: ${err.message}` });
  });

  return runId;
}

module.exports = { run, stop, isBusy, busyKeys, livePids, version, available, availableAsync, resolveAgy, pickModel, extractTranscriptEvents, findBrainTranscript, FLASH_HIGH };
