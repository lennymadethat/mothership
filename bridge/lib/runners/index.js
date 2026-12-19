// Runner registry — makes the hub LLM-agnostic.
// Agentic runners: Anthropic (lib/claude.js), Codex, Grok, Antigravity and
// opencode — real CLIs on subscription logins, with native --resume, tools,
// and CLAUDE.md/vault access. opencode adds a FREE
// agentic floor via its own hosted `opencode/*-free` models (no key, no GPU).
// The METERED pair (openai.js, gemini.js) are conversation-aware REST runners
// that buy through the llm-gate (lib/llm-gate.js) — no vendor key on this
// machine. REST runners: they get the whole
// transcript as message history and can take the helm mid-session, but they do
// NOT have file/shell/vault tool access (that lives in an agentic CLI).
//
// Every runner exposes the same shape:
//   run({ key, prompt, cwd, model, resumeSessionId, history, onEvent,
//         providerCfg, provider }) -> runId
//   stop(key) -> bool ;  isBusy(key) -> bool
// onEvent kinds: init | delta | tool | done  (same contract as the Claude runner)
//
// history (non-anthropic only): [{role:'user'|'assistant', text}] — the bridge
// supplies the recent transcript so stateless APIs stay in the conversation.

const { exec } = require('child_process');
const spawnCli = require('../spawn-cli');
const subSwitch = require('../claude-sub-switch'); // system-wide Claude-SUBSCRIPTION cut switch (bridge/data/claude-sub-switch.json) — NOT a governor for any future API-credit Claude provider
const anthropic = require('../claude'); // the agentic Claude Code CLI runner
const grokCli = require('./grok-cli');  // Grok Build CLI — a second AGENTIC runner (SuperGrok OAuth)
const opencodeCli = require('./opencode'); // opencode CLI — a THIRD AGENTIC runner (free hosted models, no key)
const gemini = require('./gemini');     // Gemini REST — METERED, buys through the llm-gate (no key on this machine)
const agyCli = require('./agy-cli');    // Antigravity CLI — FIFTH AGENTIC runner (Google AI Pro OAuth, flat-rate, no key)
const codexCli = require('./codex-cli'); // Codex CLI — SIXTH AGENTIC runner (ChatGPT subscription OAuth, flat-rate, no key)
const museCli = require('./muse-cli');   // Muse CLI — SEVENTH AGENTIC runner (Meta Muse Code CLI)
const openai = require('./openai');     // OpenAI REST — METERED, buys through the llm-gate (no key on this machine)
const openaiModels = require('../openai-models');
const modelCatalog = require('../model-catalog'); // ONE catalog for every brain (v1.9.29)
const usageCheck = require('../usage-check');     // real meters + probes (v1.9.29)
const llmGate = require('../llm-gate');
const foreverRunner = require('./forever'); // Forever Sessions — NON-agentic persistent chat engine (bridge/lib/forever/), own memory, flat ceiling

// Provider table. `agentic` = has real tool/file/vault access.
// `cfg.keyEnv` = which env var funds it (merged from bridge config.json -> process.env at boot);
// anthropic needs no key here (the CLI carries the claude.ai subscription / ANTHROPIC_API_KEY itself).
const PROVIDERS = {
  anthropic: { id: 'anthropic', label: 'Claude', short: 'Claude', agentic: true, runner: anthropic },
  anthropiccredits: {
    id: 'anthropiccredits', label: 'Claude (API Credits from Sub)', short: 'Claude (Sub Credits)', agentic: true, runner: anthropic,
    available: () => require('fs').existsSync(require('path').join(require('os').homedir(), '.claude-sub-credits', 'AppData', 'Roaming', 'Anthropic', 'credentials', 'default.json')) && !!(anthropic.claudeVersion() || anthropic.claudeInstalled()),
    cfg: { appDataDir: require('path').join(require('os').homedir(), '.claude-sub-credits', 'AppData', 'Roaming') },
  },
  // Codex (`codex`) is AGENTIC + FLAT-RATE — OpenAI's own agentic CLI on the
  // ChatGPT subscription OAuth login in ~/.codex/auth.json (no API key, NOT
  // per-token metered). Exposes GPT-6 Astra, GPT-5.6 Terra/Luna/Sol, GPT-5.5, GPT-5.4, GPT-5;
  // default GPT-6 Astra (see below). Full tools, reads CLAUDE.md, native conversation resume.
  // Default GPT-6 Astra (v1.9.28, 2026-09-23): probed headless with the
  // bridge's own flags — `codex exec -m gpt-6-astra` answered on thread
  // 01a0cef5, and the ledger holds 7 ok Astra turns. Terra is no longer the
  // silent default; it stays one tap away in the picker. If the catalog ever
  // lacks Astra, openai-models.selection falls to the catalog's own first row.
  codex: {
    id: 'codex', label: 'GPT (ChatGPT)', short: 'GPT', agentic: true, runner: codexCli,
    cfg: { defaultModel: 'gpt-6-astra', ctx: 272000 },
  },
  muse: {
    id: 'muse', label: 'Meta (Muse)', short: 'Muse', agentic: true, runner: museCli,
    cfg: { defaultModel: 'muse-wonder-full-1.0', ctx: 1000000 },
  },
  // Grok is AGENTIC — it runs through the Grok Build CLI (native --resume, full
  // built-in tools, reads the same CLAUDE.md + skills), riding the SuperGrok
  // OAuth login in ~/.grok/auth.json. No API key needed (SuperGrok ≠ xAI API).
  grok: {
    id: 'grok', label: 'XAI (Grok)', short: 'XAI', agentic: true, runner: grokCli,
    cfg: { defaultModel: 'grok-4.7', ctx: 500000 },
  },
  // Antigravity (`agy`) is AGENTIC + FLAT-RATE — Google's own agentic CLI on the
  // Google AI Pro OAuth login (no API key, NOT per-token metered). One sub exposes
  // Gemini 3.x / Claude Opus·Sonnet 4.6 / GPT-OSS; default Gemini 3.7 Flash. Full
  // tools, reads CLAUDE.md, native conversation resume. This is the flat-rate
  // agentic Gemini lane (supersedes the metered gemini-API path for auto-failover).
  antigravity: {
    id: 'antigravity', label: 'Anti-Gravity', short: 'Anti-Gravity', agentic: true, runner: agyCli,
    // Default Gemini 3.8 Flash (High) since v1.9.29 — `agy models` lists it and a
    // headless probe answered 2026-09-23. It does NOT take --effort (3.7 did).
    cfg: { defaultModel: 'Gemini 3.8 Flash (High)', ctx: 1048576 },
  },
  // opencode is AGENTIC (full tools, reads CLAUDE.md, native -s resume) AND free:
  // it drives opencode's own hosted `opencode/*-free` models with no API key and
  // no local GPU. This is the "never goes dark" floor — a vault-reading agent
  // that keeps working ($0) when every paid model is exhausted.
  opencode: {
    id: 'opencode', label: 'OpenCode', short: 'OpenCode', agentic: true, runner: opencodeCli,
    // north-mini-code-free is gone from `opencode models` (2026-09-23: every
    // call returned "Unexpected server error"). big-pickle is opencode's own
    // free coding model and answered the probe in 12 s.
    cfg: { defaultModel: 'opencode/big-pickle', ctx: 131072 },
  },
  // PAID pair (openai, gemini) — hand-pick only, and since 2026-09-18 both buy
  // through the llm-gate as app `mothership-bridge`: the gate holds the vendor
  // keys, receipts every call, and refuses unless that app holds its spend
  // grant. Available = the gate's URL + key are on this machine.
  openai: {
    id: 'openai', label: 'OpenAI', short: 'OpenAI', runner: openai, metered: true,
    available: () => llmGate.available(),
    cfg: { defaultModel: 'gpt-6-astra', ctx: 1050000 },
  },
  // Gemini REST through the llm-gate's :generateContent passthrough. Replaced
  // the key-funded Gemini CLI (2026-09-18): the bridge holds no vendor key now.
  // Conversation runner (history, no tools). Flat-rate agentic Gemini is
  // Antigravity. Groq + OpenRouter were retired the same day (no keys anywhere).
  gemini: {
    id: 'gemini', label: 'Google', short: 'Google', agentic: false, metered: true, runner: gemini,
    available: () => llmGate.available(),
    cfg: { defaultModel: 'gemini-3.8-flash', ctx: 1048576 },
  },
  // Forever Sessions (bridge/lib/forever/, since landing 2026-08-21) is a
  // NON-agentic chat engine — no tools, no file/vault access, no CLAUDE.md.
  // It owns its OWN persistent memory (one append-only log per session under
  // bridge/data/forever/<sessionKey>/, ported from the forever-sessions
  // prototype — see bridge/lib/forever/SMOKE.md) instead of relying on
  // native --resume or the bridge's transcript re-prime: every turn
  // assembles a flat <=12k-token context (frame+hot+warm+recall) regardless
  // of session age, then answers through a flat-rate waterfall (claude-sub →
  // grok-sub → llm-gate sub policy — see
  // bridge/lib/runners/forever.js). metered:false — every lane in that
  // default chain is subscription/flat-rate or genuinely free, never a
  // per-token vendor bill. INERT as landed: not in FAILOVER_ORDER, not the
  // DEFAULT, not in the RUNNERS fan-out array below — a session must
  // explicitly pick provider:'forever' to use it.
  forever: {
    id: 'forever', label: 'Forever (chat engine)', short: 'Forever', agentic: false, runner: foreverRunner,
    cfg: { defaultModel: null, ctx: 12000 },
  },
};

// Default only when caller omits provider — free helm home, not Claude.
const DEFAULT = 'codex';

function def(id) { return PROVIDERS[id] || PROVIDERS[DEFAULT]; }

// ── Availability cache (v1.9.19, fresh-eyes #4) ─────────────────────────────
// available() used to shell out (`where X` + `X --version`) on EVERY call, and
// providers.list on chat open ran that for six providers synchronously — the
// single bridge loop blocked 5–28 s while the phone waited on a skeleton. Now
// an async probe warms `_avail` every AVAIL_TTL ms in the background, and
// available()/meta()/list() stay synchronous and read the cache (20+ sync call
// sites in bridge.js). A provider with no cache entry yet is probed
// synchronously exactly once (boot only). Gates that can flip without a probe
// (the Claude-SUB switch, REST key env vars) are evaluated live on top.
const AVAIL_TTL = 60_000;
const _avail = new Map(); // id -> boolean (binary/login probe only)

function hasBinaryProbe(p) {
  return typeof p.available === 'function' || p.id === 'anthropic'
    || !!(p.runner && typeof p.runner.available === 'function');
}
function probeSync(p) {
  if (typeof p.available === 'function') return !!p.available(); // provider-level override (e.g. openai/gemini = llm-gate configured)
  // H1: claudeVersion() is now a cache (primed once at boot, async); before it
  // lands, fall back to "the `where claude` path exists" — never a spawn here.
  if (p.id === 'anthropic') return !!(anthropic.claudeVersion() || anthropic.claudeInstalled());
  if (p.runner && typeof p.runner.available === 'function') return !!p.runner.available();
  return null;
}
function claudeVersionAsync() {
  // lib/claude.js is byte-for-byte untouched for this item; the async twin
  // of its execSync probe lives here and rides PATH like `where claude` does.
  // Resolves undefined when the probe TIMED OUT (box busy) — that is not a
  // missing binary and must not count as a miss (see recordProbe).
  return new Promise((resolve) => {
    try {
      exec('claude --version', { encoding: 'utf8', windowsHide: true, timeout: 30_000 }, (err, out) => {
        if (err && err.killed) return resolve(undefined);
        resolve(err ? null : (String(out || '').trim() || null));
      });
    } catch { resolve(null); }
  });
}
// true / false = a real read; null = the probe could not learn anything
// (a `--version` that hit its timeout while the machine ran a heavy turn).
async function probeAsync(p) {
  const tri = (v) => (v === undefined || v === null ? null : !!v);
  if (typeof p.availableAsync === 'function') return tri(await p.availableAsync());
  if (typeof p.available === 'function') return !!p.available();
  if (p.id === 'anthropic') {
    const v = await claudeVersionAsync();
    return v === undefined ? null : !!v;
  }
  if (p.runner && typeof p.runner.availableAsync === 'function') return tri(await p.runner.availableAsync());
  if (p.runner && typeof p.runner.available === 'function') return !!p.runner.available();
  return null;
}
// A probe is `X --version` + a login-file read. It fails for reasons that have
// nothing to do with the brain being usable: the box is busy, the CLI is
// mid-self-update (Codex replaced its own exe on 2026-09-18), a file lock. One
// such miss used to flip the picker to OFF instantly, and Lenny would be told a
// brain was dead while a fresh process ran it fine — twice on 2026-09-19.
// A brain must MISS THREE PROBES IN A ROW (~3 min) before it goes dark; a
// single success clears the streak. Nothing delays turning a brain back ON.
const AVAIL_MISSES_BEFORE_OFF = 3;
const _misses = new Map(); // id -> consecutive failed probes

function recordProbe(id, ok) {
  if (ok === null) return; // nothing to learn from
  if (ok) {
    _misses.delete(id);
    if (_avail.get(id) === false) console.log(`[avail] ${id}: back ON`);
    _avail.set(id, true);
    return;
  }
  const n = (_misses.get(id) || 0) + 1;
  _misses.set(id, n);
  if (!_avail.has(id)) { _avail.set(id, false); return; } // boot: believe the first read
  if (_avail.get(id) === false) return;
  if (n < AVAIL_MISSES_BEFORE_OFF) {
    console.log(`[avail] ${id}: probe miss ${n}/${AVAIL_MISSES_BEFORE_OFF} — holding ON`);
    return;
  }
  console.log(`[avail] ${id}: OFF after ${n} consecutive probe misses`);
  _avail.set(id, false);
}

// Real meters (Codex rate limits, Claude OAuth usage) are free reads — refresh
// them every 10 min so the picker shows live percentages. Probe-style checks
// (Grok/agy/opencode) cost a tiny turn and run only on demand (see bridge.js).
const USAGE_WARM_MS = 10 * 60 * 1000;
let _lastUsageWarm = 0;
function warmUsageMeters() {
  if (Date.now() - _lastUsageWarm < USAGE_WARM_MS) return;
  _lastUsageWarm = Date.now();
  usageCheck.check('codex', { resolveCodex: codexCli.resolveCodex }).catch(() => {});
  usageCheck.check('anthropic').catch(() => {});
  usageCheck.check('anthropiccredits').catch(() => {});
}
function warmAvailability() {
  openaiModels.refresh(codexCli.resolveCodex()).catch(() => {});
  modelCatalog.warm({ resolveAgy: agyCli.resolveAgy, resolveOc: opencodeCli.resolveOc }).catch?.(() => {});
  warmUsageMeters();
  for (const p of Object.values(PROVIDERS)) {
    if (!hasBinaryProbe(p)) continue;
    probeAsync(p).then((ok) => recordProbe(p.id, ok)).catch(() => {});
  }
}
let _warmTimer = null;
// T1: requiring this module must never spawn a CLI or schedule a timer —
// `cd bridge && npm test` has to pass with PATH emptied. The bridge (and only
// the bridge, at boot, after it has decided it's really starting up) calls
// this explicitly; tests that only need `recordProbe`/`_avail` never touch it.
function startProbes() {
  if (_warmTimer) return;
  // First warm on the next tick so calling this never blocks the caller.
  setImmediate(() => { try { warmAvailability(); } catch {} });
  _warmTimer = setInterval(() => { try { warmAvailability(); } catch {} }, AVAIL_TTL);
  if (_warmTimer.unref) _warmTimer.unref();
}

// A provider is usable if: it's anthropic (CLI present); its runner exposes its
// own availability check (agentic CLIs like Grok — binary present + logged in);
// or its API key env var is set (the REST providers). SYNCHRONOUS by contract.
function available(id) {
  const p = PROVIDERS[id];
  if (!p) return false;
  if (!hasBinaryProbe(p)) return !!(p.cfg && p.cfg.keyEnv && process.env[p.cfg.keyEnv]);
  // Claude-SUB switch (Lenny 2026-08-21): while ON, the anthropic lane reports
  // unavailable everywhere — picker, failover-chain selection, and walk-up all
  // fan out from this one check. Only the subscription CLI lane; a future
  // API-credit Claude provider would need its own id and is NOT gated here.
  if (p.id === 'anthropic' && subSwitch.isOff()) return false;
  if (!_avail.has(id)) _avail.set(id, !!probeSync(p)); // first call only (boot)
  return _avail.get(id);
}

function meta(id) {
  const p = def(id);
  return {
    id: p.id, label: p.label, short: p.short, agentic: !!p.agentic,
    metered: !!p.metered, heavy: !!p.heavy, available: available(p.id),
  };
}

// Provider list for the UI picker (availability + whether it needs a key).
// v1.9.29: every provider carries its model list and its live usage meter.
// The phone renders these; it keeps no catalog of its own any more.
function list() {
  return Object.values(PROVIDERS).map((p) => {
    const cat = modelCatalog.catalog(p.id, { codexCatalog: p.id === 'codex' ? openaiModels.catalog('codex') : null });
    const u = usageCheck.lastFor(p.id);
    return {
      id: p.id, label: p.label, short: p.short, agentic: !!p.agentic,
      metered: !!p.metered, heavy: !!p.heavy,
      available: available(p.id), keyEnv: p.cfg?.keyEnv || null,
      defaultModel: p.cfg?.defaultModel || cat.default || null,
      models: cat.models, modelCatalogSource: cat.source, modelCatalogCheckedAt: cat.checkedAt,
      usage: u ? { capped: u.capped, pct5h: u.pct5h, pct7d: u.pct7d, resetsAt: u.resetsAt, plan: u.plan, extraUsage: u.extraUsage, source: u.source, checkedAt: u.checkedAt, error: u.error } : null,
    };
  });
}

// M1 (slice 4): the ONE gate every caller of run() passes through for a
// metered helm (openai, gemini) — cascade() already drops these from the
// AUTO chain when provider-policy.extraUsage is off, but a hand-picked
// direct run() call (session helm, carl.ask, assist, recap, anywhere else)
// never went through cascade() at all. Refuse it here by name instead, so
// no future caller can reintroduce a metered spend path that forgets the
// switch.
function assertMeteredAllowed(p) {
  if (!p.metered) return;
  const policy = require('../provider-policy').load();
  if (policy.extraUsage) return;
  const label = p.label || p.id;
  const err = new Error(`money-guard: ${label} is metered — Extra usage is off`);
  err.code = 'METERED_BLOCKED';
  err.provider = p.id;
  throw err;
}

function run(args) {
  const p = def(args.provider);
  assertMeteredAllowed(p);
  const defaults=require('../provider-policy').load();
  args={...args,model:args.model||defaults.models[p.id]||null,effort:args.effort||defaults.efforts?.[p.id]||null};
  if (['codex', 'openai'].includes(p.id)) {
    const policy = require('../provider-policy').load();
    const requestedModel = args.model || policy.models[p.id] || null;
    const policyEffort = !args.model || args.model === policy.models[p.id] ? policy.efforts?.[p.id] : null;
    const selected = openaiModels.selection(p.id, requestedModel, args.effort || policyEffort, p.cfg.defaultModel);
    args = { ...args, model: selected.model, effort: selected.effort };
  }
  return p.runner.run({ ...args, providerCfg: p.cfg, provider: p.id });
}

// key runs on exactly one provider at a time, but each runner keeps its own
// process/request map — so fan isBusy/stop across all of them.
const RUNNERS = [anthropic, grokCli, opencodeCli, gemini, agyCli, codexCli, museCli, openai];
function isBusy(key) { return RUNNERS.some((r) => r.isBusy(key)); }
// Every key ANY runner holds a live run for — session, carl:, agents:,
// second-brain, assist. The Forever engine is a provider but not in RUNNERS
// (its isBusy is never fanned), so it is added here explicitly: a Forever turn
// is a live run too. Optional-chained so a runner without busyKeys never throws.
function busyKeys() {
  const out = new Set();
  for (const r of [...RUNNERS, foreverRunner]) {
    try { for (const k of (r.busyKeys?.() || [])) out.add(k); } catch {}
  }
  return [...out];
}
function stop(key) { let s = false; for (const r of RUNNERS) { try { if (r.stop(key)) s = true; } catch {} } return s; }
// True between a stop()'s tree-kill and the root's close (v1.9.19) — the
// bridge's scheduleStart waits this out instead of starting into 'session busy'.
function isStopping(key) { return spawnCli.isStopping(key); }
// Union of every runner's live pid -> session key map, for the dot map's
// ownership walk. `openai`/`gemini` are REST (an AbortController, no process) and simply
// has no livePids — optional-chained so a runner without it can never throw here.
function livePids() {
  const m = new Map();
  for (const r of RUNNERS) {
    try { for (const [pid, key] of (r.livePids?.() || [])) m.set(pid, key); } catch {}
  }
  return m;
}

const WALL_RE = /spend limit|quota|limit reached|rate limit|reached your|usage limit|hit your|overloaded|too many requests|upgrade to continue/i;

// Dual spoken pack after each reply:
//   glance — lock-screen push + ⚡ short listen (~40 words)
//   walk   — 🚶 walk brief for on-the-go decisions (~120–200 words)
// One cheap model pass produces both; extractive fallback if every LLM walls.
const DUAL_RECAP_PROMPT =
  'Turn this assistant reply into TWO spoken pieces for a phone listener walking and building.\n\n'
  + 'GLANCE: 1-2 plain sentences, max 40 words. Lead with the outcome; end with any action needed from the user. '
  + 'No markdown, lists, code, or file paths.\n\n'
  + 'WALK: A spoken walk brief, 120-200 words of plain prose (not bullets). Cover: '
  + '(1) what was asked and the outcome, '
  + '(2) key decisions or findings the listener needs in order to decide, '
  + '(3) anything blocked or needing the user, '
  + '(4) one concrete next step if any. '
  + 'No markdown, no tool theater, no file paths, no command dumps, no code, no commit hashes. '
  + 'Write as if speaking to someone on a walk — decision-useful, not a full essay.\n\n'
  + 'Output EXACTLY this format (no other text):\n'
  + 'GLANCE: …\n'
  + 'WALK: …\n\n'
  + '---\n';

// The reply's own plain-English summary (house format: a label line, then a
// fence; legacy: "PLAIN ENGLISH:" inside the fence). null when absent.
function plainEnglishOf(text) {
  const t = String(text || '');
  const m = t.match(/in plain english:?\s*\n?\s*```[^\n]*\n([\s\S]*?)```/i)
    || t.match(/```[^\n]*\n\s*PLAIN ENGLISH:?\s*([\s\S]*?)```/i);
  const p = m ? m[1].replace(/\s+/g, ' ').trim() : '';
  return p.length >= 20 ? p : null;
}

function firstSentences(text, maxLen) {
  const s = String(text || '').match(/[^.!?]+[.!?]+(?=\s|$)/g) || [];
  let out = '';
  for (const x of s) { if ((out + x).length > maxLen) break; out += x; }
  return out.trim() || null;
}

function extractiveTail(text, { minFill, maxLen, minOk }) {
  // Fences, quote marks and headings are layout, not speech.
  const p = String(text || '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/^\s*(>\s*)+/gm, '').replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ').trim();
  if (p.length < 40) return null;
  if (WALL_RE.test(p) && p.length < 200) return null;
  const sentences = p.match(/[^.!?]+[.!?]+(?=\s|$)/g);
  if (!sentences?.length) {
    const tail = p.slice(-Math.min(maxLen, 220)).trim();
    return tail.length >= minOk && !WALL_RE.test(tail) ? tail : null;
  }
  let out = '';
  while (sentences.length && out.length < minFill) out = `${sentences.pop().trim()} ${out}`;
  const r = out.trim().slice(0, maxLen);
  if (!r || WALL_RE.test(r)) return null;
  return r;
}

function extractiveGlance(text) {
  return extractiveTail(text, { minFill: 140, maxLen: 320, minOk: 20 });
}

function extractiveWalk(text) {
  return extractiveTail(text, { minFill: 520, maxLen: 1100, minOk: 40 });
}

function cleanPiece(rec, maxLen) {
  if (!rec) return null;
  let r = String(rec).trim().replace(/^["'\s]+|["'\s]+$/g, '');
  r = r.replace(/^\[?(?:GLANCE|WALK)\]?\s*[:\-–—]?\s*/i, '').trim();
  if (r.length < 15 || r.length > maxLen) return null;
  if (WALL_RE.test(r)) return null;
  return r;
}

// Parse model output into { glance, walk }. Accepts dual labels or legacy single-string.
function parseDualRecap(raw) {
  const text = String(raw || '').trim();
  if (!text) return { glance: null, walk: null };

  const glanceM = text.match(/(?:^|\n)\s*GLANCE\s*:\s*([\s\S]*?)(?=\n\s*WALK\s*:|$)/i);
  const walkM = text.match(/(?:^|\n)\s*WALK\s*:\s*([\s\S]*?)$/i);
  let glance = glanceM ? cleanPiece(glanceM[1], 600) : null;
  let walk = walkM ? cleanPiece(walkM[1], 1600) : null;

  // Legacy single recap (no labels) → treat as glance only
  if (!glance && !walk) {
    glance = cleanPiece(text, 600);
  }
  return { glance, walk };
}

function packOrNull(pack) {
  if (!pack) return null;
  if (!pack.glance && !pack.walk) return null;
  return pack;
}

// Flat-rate one-shot text via the Grok CLI (SuperGrok OAuth, $0 marginal).
// Raw assistant text → cb(text|null). Silent on fail.
// v1.9.19 (fresh-eyes #7): one-shots ran with the default effort and a 45 s
// timeout — 426/day, ~95% killed at their own timeout, mid-answer, while
// competing with live phone turns. Now: low reasoning effort (a summary is
// not a coding task), 120 s so they finish, no cmd.exe wrapper so the
// timeout kill reaches the helm, and the callers gate them on an idle bridge.
const ONESHOT_TIMEOUT_MS = 120_000;
// SAFE one-shots (bridge 1.9.92). The Morning Brief's prompt now carries text
// the bridge did not write (Agent Hub agents' newest lines, which can
// quote an outside email; Ops alert bodies). A one-shot that only has to WRITE
// prose must not be able to act on it: `safe` runs each CLI with its tools
// locked down (grok dontAsk + no web, agy plan mode in its sandbox, codex a
// read-only sandbox) from an empty folder, so injected words can at worst
// change the words that come back. Recaps keep the old flags (unchanged here).
function safeCwd() {
  const dir = require('path').join(require('os').tmpdir(), 'mothership-oneshot-safe');
  try { require('fs').mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

function grokText(prompt, cb, { timeoutMs = ONESHOT_TIMEOUT_MS, safe = false,model=PROVIDERS.grok.cfg.defaultModel } = {}) {
  if (!grokCli.available()) return cb(null);
  try {
    const path = require('path');
    const fs = require('fs');
    const runId = Math.random().toString(36).slice(2, 8);
    const promptFile = path.join(require('os').tmpdir(), `grok-oneshot-${runId}.txt`);
    fs.writeFileSync(promptFile, String(prompt), 'utf8');
    const perm = safe ? ['--permission-mode', 'dontAsk', '--disable-web-search'] : ['--permission-mode', 'bypassPermissions'];
    const child = spawnCli.spawnCli(grokCli.resolveGrok(), ['--prompt-file', promptFile, '--model',model, '--output-format', 'streaming-json', ...perm, '--no-memory', '--reasoning-effort', 'low'], {
      cwd: safe ? safeCwd() : process.env.USERPROFILE, windowsHide: true,
    });
    let out = '';
    const timer = setTimeout(() => { try { spawnCli.killTree(child); } catch {} }, timeoutMs);
    child.stdout.on('data', (c) => {
      const raw = c.toString('utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const ev = JSON.parse(trimmed);
          if (ev.type === 'text' && typeof ev.data === 'string') out += ev.data;
        } catch {}
      }
    });
    child.on('close', () => {
      clearTimeout(timer);
      try { fs.unlinkSync(promptFile); } catch {}
      cb(out.trim() || null);
    });
    child.on('error', () => {
      clearTimeout(timer);
      try { fs.unlinkSync(promptFile); } catch {}
      cb(null);
    });
  } catch {
    cb(null);
  }
}

// Flat-rate one-shot text via the Antigravity CLI (Google AI Pro OAuth).
function agyText(prompt, cb, { timeoutMs = ONESHOT_TIMEOUT_MS, safe = false,model=PROVIDERS.antigravity.cfg.defaultModel } = {}) {
  if (!agyCli.available()) return cb(null);
  try {
    const { spawn } = require('child_process');
    // No --effort: Gemini 3.8 Flash rejects the flag ("--effort is not supported for model").
    const perm = safe ? ['--mode', 'plan', '--sandbox'] : ['--dangerously-skip-permissions'];
    const child = spawn(agyCli.resolveAgy(), ['-p', String(prompt), ...perm, '--model', model, '--output-format', 'json'], {
      cwd: safe ? safeCwd() : process.env.USERPROFILE, windowsHide: true, shell: false
    });
    let out = '';
    const timer = setTimeout(() => { try { spawnCli.killTree(child); } catch {} }, timeoutMs);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const res = JSON.parse(out.trim());
        if (res && res.status === 'SUCCESS' && typeof res.response === 'string') return cb(res.response.trim() || null);
      } catch {}
      cb(null);
    });
    child.on('error', () => {
      clearTimeout(timer);
      cb(null);
    });
  } catch {
    cb(null);
  }
}

// Grok-driven dual recap (flat-rate SuperGrok). Silent on fail → cb(null).
function grokRecap(text, cb) {
  grokText(DUAL_RECAP_PROMPT + String(text).slice(0, 12000), (out) => cb(out ? packOrNull(parseDualRecap(out)) : null));
}

// Antigravity-driven dual recap (flat-rate Gemini). Silent on fail → cb(null).
function agyRecap(text, cb) {
  agyText(DUAL_RECAP_PROMPT + String(text).slice(0, 12000), (out) => cb(out ? packOrNull(parseDualRecap(out)) : null));
}

// Flat-rate one-shot text via the Codex CLI (ChatGPT subscription OAuth).
function codexText(prompt, cb, { timeoutMs = ONESHOT_TIMEOUT_MS, safe = false,model=PROVIDERS.codex.cfg.defaultModel } = {}) {
  if (!codexCli.available()) return cb(null);
  // 1.9.127: one-shots ask for the policy's model too; the account list wins
  // (gpt-6-astra left the plan on 10-28 and every recap failed on it).
  try { model = require('../openai-models').selection('codex', model).model; } catch {}
  try {
    const cmd = codexCli.resolveCodex();
    const env = { ...process.env }; delete env.OPENAI_API_KEY;
    const perm = safe ? ['--sandbox', 'read-only'] : ['--dangerously-bypass-approvals-and-sandbox'];
    const child = spawnCli.spawnCli(cmd, ['exec', '-', '--ephemeral', '--skip-git-repo-check', '--json', ...perm, '-m', model, '-c', 'model_reasoning_effort="low"', '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"'], {
      cwd: safe ? safeCwd() : process.env.USERPROFILE, windowsHide: true, env,
    });
    let out = '';
    const timer = setTimeout(() => { try { spawnCli.killTree(child); } catch {} }, timeoutMs);
    try {
      const { writeStdin } = require('../write-stdin');
      writeStdin(child.stdin, String(prompt)).catch(() => {});
    } catch {
      try { child.stdin.write(String(prompt)); child.stdin.end(); } catch {}
    }
    child.stdin.on('error', () => {});
    let lineBuf = '';
    child.stdout.on('data', (c) => {
      lineBuf += c.toString('utf8');
      let idx;
      while ((idx = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, idx).trim();
        lineBuf = lineBuf.slice(idx + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
            out += (out ? '\n\n' : '') + ev.item.text;
          }
        } catch {}
      }
    });
    child.on('close', () => {
      clearTimeout(timer);
      cb(out.trim() || null);
    });
    child.on('error', () => {
      clearTimeout(timer);
      cb(null);
    });
  } catch {
    cb(null);
  }
}

// Codex-driven dual recap (flat-rate ChatGPT). Silent on fail → cb(null).
function codexRecap(text, cb) {
  codexText(DUAL_RECAP_PROMPT + String(text).slice(0, 12000), (out) => cb(out ? packOrNull(parseDualRecap(out)) : null));
}

// Flat-rate one-shot for anything that is not a recap (Morning Brief
// summaries, etc.): Grok → Antigravity → Codex → null. Never spends metered keys; the
// caller supplies its own floor (extractive, or keep the previous text).
let sharedPolicyClient=null;
function configureSharedPolicy(client){sharedPolicyClient=client;}
// 1.9.127: the bridge's provider walls. A walled lane is skipped, not spawned
// to hear its refusal again (each try cost 5-20 s per reply on 10-28).
let laneWalled=()=>false;
function configureWalls(fn){laneWalled=typeof fn==='function'?fn:()=>false;}
// C2 step 5 (Nov 17, 2026): counting-gate receipt pipe for the one-shot door
// (workloads bridge-oneshot + bridge-recap). Metering only - the rev-24
// resolve and the rung walk below are unchanged. Fail-open: a receipt can
// never break or delay a one-shot. The CLI adapters surface no token usage,
// so tokens post as honest zeros; the model is the rung's own (the
// citations/OpenCode honest-fields precedent).
let countingGate=null;
function configureCountingGate(cfg){countingGate=cfg&&cfg.key?cfg:null;}
const CG_POOLS={grok:'subscription-grok',antigravity:'subscription-antigravity',codex:'subscription-codex',anthropic:'subscription-anthropic',opencode:'subscription-opencode',muse:'subscription-muse'};
function cgReceipt(workload,rung,outcome,ms){
  if(!countingGate||!rung)return;
  try{
    const pool=CG_POOLS[rung.provider];if(!pool)return;
    fetch((countingGate.url || '')+'/receipt',{method:'POST',headers:{'content-type':'application/json','x-gate-key':countingGate.key},body:JSON.stringify({purpose:workload,pool,model:rung.model||null,capability:'text',outcome,tok_in:0,tok_out:0,ms:Math.max(0,Math.round(ms||0))}),signal:AbortSignal.timeout(4000)}).catch(()=>{});
  }catch{}
}
function oneShot(prompt, cb, opts = {}) {
  // C2 model step (Nov 17, 2026): when the counting gate is configured for
  // this door (bridge.js wires BRIDGE_ONESHOT_COUNTING_GATE_KEY from
  // .env.master), one-shots ride the gate's text ladder via /route under
  // bridge-oneshot's own key (purpose = the caller's workload, so recap
  // calls land as bridge-recap). The /route chain rows ARE the receipts, so
  // the walk's cgReceipt does not fire on this path (no double-metering).
  // Key absent -> the rev-24 walk below verbatim, receipted as before.
  // One-move revert: delete the key line from .env.master (bridge.js then
  // configures no gate). A routed failure answers cb(null) - the same
  // signal as an exhausted walk; every caller already supplies its own
  // floor (extractive / previous text). Takes effect at the bridge's next
  // restart; no restart is forced by this change.
  if (countingGate && countingGate.key) {
    let settled = false;
    const done = (t) => { if (!settled) { settled = true; cb(t); } };
    fetch((countingGate.url || '') + '/route/text', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gate-key': countingGate.key, 'x-cg-purpose': opts.workload || 'bridge-oneshot' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 8192, messages: [{ role: 'user', content: String(prompt) }] }),
      signal: AbortSignal.timeout(600000),
    }).then(async (r) => {
      if (!r.ok) return done(null);
      const j = await r.json().catch(() => null);
      const t = j && Array.isArray(j.content) ? j.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('').trim() : '';
      done(t || null);
    }).catch(() => done(null));
    return;
  }
  if(sharedPolicyClient){
    const adapters={grok:grokText,antigravity:agyText,codex:codexText};
    sharedPolicyClient.resolve({workload:opts.workload||'bridge-oneshot',adapters:Object.keys(adapters)}).then(plan=>{
      const rungs=plan.rungs.filter(r=>{try{return !laneWalled(r.provider);}catch{return true;}});
      const walk=i=>{
        if(i>=rungs.length)return cb(null);
        const rung=rungs[i],began=Date.now();
        adapters[rung.provider](prompt,t=>{cgReceipt(opts.workload||'bridge-oneshot',rung,t?'ok':'error',Date.now()-began);t?cb(t):walk(i+1);},{...opts,model:rung.model});
      };walk(0);
    }).catch(()=>cb(null));return;
  }
  const steps = [];
  if (grokCli.available()) steps.push((next) => grokText(prompt, (t) => (t ? cb(t) : next()), opts));
  if (agyCli.available()) steps.push((next) => agyText(prompt, (t) => (t ? cb(t) : next()), opts));
  if (codexCli.available()) steps.push((next) => codexText(prompt, (t) => (t ? cb(t) : next()), opts));
  const walk = (i) => (i < steps.length ? steps[i](() => walk(i + 1)) : cb(null));
  walk(0);
}

const claudeVersion = () => anthropic.claudeVersion();
const primeClaudeVersion = (o) => anthropic.primeClaudeVersion(o);

// Wall-proof dual spoken pack: { glance, walk } or null.
// opts.provider / opts.skipAnthropic: when helm ≠ Claude (or caller knows Claude
// is walled), skip the Haiku step entirely — wall residue used to poison 🔊.
//
// USAGE DIET (v1.8.17): order is now FLAT-RATE FIRST — Grok → Antigravity → Codex →
// (stripped Haiku, only when safe) → extractive. The old order fired a Haiku
// spawn after EVERY successful Claude-helm turn, and that bare spawn loaded the
// full desk context: measured ~39,600 input-side tokens per recap. Grok/agy/codex do
// the same summary on flat-rate subscriptions ($0 marginal), and the Haiku
// last-resort is now a stripped spawn (~160 tokens, see lib/claude.js).
// Never cb(wall text).
const recap = (text, cb, opts = {}) => {
  const extractivePack = () => {
    const glance = extractiveGlance(text);
    const walk = extractiveWalk(text) || glance;
    if (!glance && !walk) return null;
    return { glance: glance || walk, walk: walk || glance };
  };

  const finish = (pack) => {
    if (pack && (pack.glance || pack.walk)) {
      // Fill missing half from extractive so both buttons always work when possible
      const glance = pack.glance || extractiveGlance(text);
      const walk = pack.walk || extractiveWalk(text) || glance;
      if (glance || walk) return cb({ glance: glance || walk, walk: walk || glance });
    }
    cb(extractivePack());
  };

  // 1.9.127: a reply that already carries its "In plain English" block IS its
  // own summary. Use it as-is: no model call, and never a cut-off tail of the
  // reply (quote marks, half a fence) as the spoken walk.
  const pe = plainEnglishOf(text);
  if (pe) return cb({ glance: firstSentences(pe, 320) || pe.slice(0, 320), walk: pe.slice(0, 1600) });

  const skipAnthropic = !!(opts.skipAnthropic
    || (opts.provider && opts.provider !== 'anthropic')
    || WALL_RE.test(String(text || '').slice(0, 400)));
  if(sharedPolicyClient){
    oneShot(DUAL_RECAP_PROMPT+String(text).slice(0,12000),out=>finish(out?packOrNull(parseDualRecap(out)):null),{...opts,workload:'bridge-recap'});return;
  }

  // anthropic.recap may return string (legacy) or {glance,walk}
  const haikuStep = (next) => anthropic.recap(text, (pack) => {
    const normalized = pack && typeof pack === 'object' && !Array.isArray(pack)
      ? pack
      : (pack ? parseDualRecap(pack) : null);
    if (normalized && (normalized.glance || normalized.walk)) return finish(normalized);
    next();
  });

  // Flat-rate first; stripped Haiku only as the last LLM resort (and only when
  // the helm is Claude with no wall smell); extractive floor always works.
  const steps = [];
  if (grokCli.available()) steps.push((next) => grokRecap(text, (p) => (p ? finish(p) : next())));
  if (agyCli.available()) steps.push((next) => agyRecap(text, (p) => (p ? finish(p) : next())));
  if (codexCli.available()) steps.push((next) => codexRecap(text, (p) => (p ? finish(p) : next())));
  if (!skipAnthropic) steps.push(haikuStep);
  const walk = (i) => (i < steps.length ? steps[i](() => walk(i + 1)) : finish(null));
  walk(0);
};

module.exports = { configureSharedPolicy, configureWalls, configureCountingGate, plainEnglishOf, run, stop, isBusy, busyKeys, isStopping, livePids, claudeVersion, primeClaudeVersion, recap, oneShot, available, meta, list, PROVIDERS, DEFAULT, subSwitch, warmAvailability, startProbes,
  usageCheck, modelCatalog, runnerResolvers: { resolveCodex: codexCli.resolveCodex, resolveGrok: grokCli.resolveGrok, resolveAgy: agyCli.resolveAgy, resolveOc: opencodeCli.resolveOc },
  // test seam for the sticky-availability rule (see recordProbe)
  _avail, _misses, recordProbe, AVAIL_MISSES_BEFORE_OFF,
  // test seam for the metered gate (M1)
  assertMeteredAllowed };
