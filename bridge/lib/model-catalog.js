'use strict';
// ONE model catalog for every brain (v1.9.29, 2026-09-23).
//
// The phone used to carry two hand-typed copies (sessions.js + settings.js)
// and the bridge a third. They drifted: "Opus 4.8" labelled an `opus` alias
// that resolves to claude-opus-5-5 today, Grok 3/4 were listed but not
// served, opencode's default `north-mini-code-free` no longer exists, and
// Antigravity's Gemini 3.8 was missing. Now the bridge serves the list and
// the phone renders it.
//
// Live where a CLI can tell us (read, never guessed):
//   grok        ~/.grok/models_cache.json  (the CLI's own /v1/models cache)
//   antigravity `agy models`               (id<TAB>display name)
//   opencode    `opencode models`          (opencode/* rows)
//   codex       lib/openai-models.js       (app-server model/list + cache)
// Verified static where there is no local oracle:
//   anthropic   Claude Code ids probed headless 2026-09-23 on this login +
//               the Claude API model table (claude-api skill, 2026-06-24)
//   openai      developers.openai.com/api/docs/models (2026-09-23)
//   gemini      ai.google.dev/gemini-api/docs/models  (2026-09-23)
// Every live reader falls back to the static row when its oracle is silent,
// and says so in `source`.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec } = require('child_process');

// Aliases float: `opus` meant Opus 4.8 in August and means Opus 5.5 today.
// The picker lists explicit ids only, so what you see is what runs.
const STATIC = {
  anthropic: {
    default: null, // '' = the login's account default
    models: [
      { id: 'claude-fable-5-1', name: 'Fable 5.1', contextWindow: 1000000 },
      { id: 'claude-fable-5', name: 'Fable 5', contextWindow: 1000000 },
      { id: 'claude-opus-5-5', name: 'Opus 5.5', contextWindow: 1000000 },
      { id: 'claude-opus-5', name: 'Opus 5', contextWindow: 1000000 },
      { id: 'claude-opus-4-8', name: 'Opus 4.8', contextWindow: 1000000 },
      { id: 'claude-sonnet-5', name: 'Sonnet 5', contextWindow: 1000000 },
      { id: 'claude-haiku-4-5', name: 'Haiku 4.5', contextWindow: 200000 },
    ],
    source: 'verified-2026-09-23',
  },
  codex: {
    default: 'gpt-6-astra',
    models: [
      { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { id: 'gpt-6-sol', name: 'GPT-6 Sol' },
      { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
      { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
      { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra' },
      { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
      { id: 'gpt-5.5', name: 'GPT-5.5' },
    ],
    source: 'static-fallback',
  },
  muse: {
    // Verified 2026-10-12 against the live provider catalog (Muse Code 1.4.7,
    // ~/.local/share/muse/model-catalog): these four are the VISIBLE rows. The
    // hidden -contributor variants and muse-image-1.0 are deliberately not
    // listed. Spark 1.2 tops out at xhigh; the rest reach max.
    default: 'muse-wonder-full-1.0',
    models: [
      { id: 'muse-wonder-full-1.0', name: 'Muse Wonder Full 1.0', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', contextWindow: 1000000 },
      { id: 'muse-wonder-1.0', name: 'Muse Wonder 1.0', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', contextWindow: 1000000 },
      { id: 'muse-spark-1.3', name: 'Muse Spark 1.3', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', contextWindow: 1000000 },
      { id: 'muse-spark-1.2', name: 'Muse Spark 1.2', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', contextWindow: 1000000 },
    ],
    source: 'verified-2026-10-12',
  },
  grok: {
    default: 'grok-4.7',
    models: [
      { id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 500000 },
      { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Build Fast', contextWindow: 500000 },
      { id: 'grok-4.6', name: 'Grok 4.6', contextWindow: 500000 },
      { id: 'grok-4.5', name: 'Grok 4.5', contextWindow: 500000 },
    ],
    source: 'static-fallback',
  },
  antigravity: {
    default: 'Gemini 3.8 Flash (High)',
    models: [
      'Gemini 4 Argon (High)', 'Gemini 4 Argon (Medium)', 'Gemini 4 Argon (Low)',
      'Gemini 3.8 Flash (High)', 'Gemini 3.8 Flash (Medium)', 'Gemini 3.8 Flash (Low)',
      'Gemini 3.7 Flash (High)', 'Gemini 3.7 Flash (Medium)', 'Gemini 3.7 Flash (Low)',
      'Gemini 3.6 Flash (High)', 'Gemini 3.6 Flash (Medium)', 'Gemini 3.6 Flash (Low)',
      'Gemini 3.1 Pro (High)', 'Gemini 3.1 Pro (Low)',
      'Claude Sonnet 4.6 (Thinking)', 'Claude Opus 4.6 (Thinking)', 'GPT-OSS 120B (Medium)',
    ].map((n) => ({ id: n, name: n })),
    source: 'static-fallback',
  },
  opencode: {
    default: 'opencode/big-pickle',
    models: [
      { id: 'opencode/big-pickle', name: 'big-pickle (free)' },
      { id: 'opencode/space-bunny-free', name: 'space-bunny (free)' },
      { id: 'opencode/mimo-v2.6-flash-free', name: 'mimo v2.6 flash (free)' },
      { id: 'opencode/nemotron-3.5-lightning-free', name: 'nemotron 3.5 lightning (free)' },
    ],
    source: 'static-fallback',
  },
  openai: {
    default: 'gpt-6-astra',
    models: [
      { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { id: 'gpt-6-sol', name: 'GPT-6 Sol' },
      { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
      { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
      { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra' },
      { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
      { id: 'gpt-5.5', name: 'GPT-5.5' },
    ],
    source: 'verified-2026-09-23',
  },
  gemini: {
    default: 'gemini-3.8-flash',
    models: [
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' },
      { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash' },
      { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro (preview)' },
    ],
    source: 'verified-2026-09-23',
  },
};


// ── parsers (pure, tested) ────────────────────────────────────────────────
STATIC.anthropiccredits = STATIC.anthropic;
function parseGrokCache(json) {
  const models = json && json.models && typeof json.models === 'object' ? json.models : null;
  if (!models) return null;
  const out = [];
  for (const [id, row] of Object.entries(models)) {
    const info = (row && row.info) || row || {};

    if (info.hidden) continue;
    if (info.supported_in_api === false) continue;
    const efforts = Array.isArray(info.reasoning_efforts) ? info.reasoning_efforts.map((e) => e.id || e.value).filter(Boolean) : [];
    out.push({
      id: info.id || id,
      name: info.name || id,
      efforts,
      defaultEffort: info.reasoning_effort || null,
      contextWindow: info.context_window || 500000,
    });
  }
  return out.length ? out : null;
}

// `agy models` prints "id<TAB>Display Name" per row (after a "Fetching…" line).
function parseAgyModels(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^([a-z0-9][a-z0-9.-]*)\t(.+?)\s*$/i);
    if (m) out.push({ id: m[2], name: m[2], slug: m[1] });
  }
  return out.length ? out : null;
}

// `opencode models` prints one "provider/model" per line. Only opencode's own
// hosted rows are free; "contributor" rows trade prompts for training and are
// left out on purpose (the vault goes through these agents).
function parseOpencodeModels(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const id = line.trim();
    if (!/^opencode\/[a-z0-9][a-z0-9.-]*$/i.test(id)) continue;
    if (/contributor/i.test(id)) continue;
    const bare = id.slice('opencode/'.length).replace(/-free$/, '').replace(/-/g, ' ');
    out.push({ id, name: `${bare} (free)` });
  }
  return out.length ? out : null;
}

// ── live readers ──────────────────────────────────────────────────────────
const live = {};
 // provider -> { models, source, checkedAt }
const TTL_MS = 6 * 60 * 60 * 1000;
let lastWarm = 0;
let inflight = null;

function readGrokCache() {
  try {
    const p = path.join(os.homedir(), '.grok', 'models_cache.json');
    const json = JSON.parse(fs.readFileSync(p, 'utf8'));
    const models = parseGrokCache(json);
    if (models) live.grok = { models, source: 'grok-models-cache', checkedAt: json.fetched_at || new Date().toISOString() };

  } catch { /* stays static */ }
}

function execText(cmd, args, timeoutMs, resolveCmd) {
  return new Promise((resolve) => {
    let bin = cmd;
    try { if (resolveCmd) bin = resolveCmd() || cmd; } catch {}
    const line = `"${bin}" ${args.join(' ')}`;
    try {
      exec(line, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
        resolve(err ? null : String(out || ''));
      });
    } catch { resolve(null); }
  });
}

async function readAgy(resolveAgy) {
  const out = await execText('agy', ['models'], 60_000, resolveAgy);
  const models = parseAgyModels(out);
  if (models) live.antigravity = { models, source: 'agy-models', checkedAt: new Date().toISOString() };

}

async function readOpencode(resolveOc) {
  const out = await execText('opencode', ['models'], 90_000, resolveOc);
  const models = parseOpencodeModels(out);
  if (models) live.opencode = { models, source: 'opencode-models', checkedAt: new Date().toISOString() };

}

// Refresh the live readers (at most every TTL unless forced). Never throws,
// never blocks: callers keep serving whatever is cached meanwhile.
function warm({ force, resolveAgy, resolveOc } = {}) {
  if (inflight) return inflight;
  if (!force && Date.now() - lastWarm < TTL_MS) return Promise.resolve();
  lastWarm = Date.now();
  readGrokCache();
  inflight = Promise.all([readAgy(resolveAgy), readOpencode(resolveOc)])
    .catch(() => {})
    .finally(() => { inflight = null; });
  return inflight;
}

// The list for one provider. `codexCatalog` is lib/openai-models.catalog('codex')
// handed in by the registry so this module has no dependency on it.
function catalog(provider, { codexCatalog } = {}) {
  const s = STATIC[provider];
  if (!s) return { models: [], default: null, source: 'none', checkedAt: null };

  if (provider === 'codex' && codexCatalog && codexCatalog.models && codexCatalog.models.length) {
    return { models: codexCatalog.models, default: s.default, source: codexCatalog.source, checkedAt: codexCatalog.checkedAt };

  }
  if (provider === 'grok' && !live.grok) readGrokCache();
  const l = live[provider];
  if (l && l.models && l.models.length) return { models: l.models, default: s.default, source: l.source, checkedAt: l.checkedAt };

  return { models: s.models, default: s.default, source: s.source, checkedAt: null };

}

function defaultModel(provider, opts) { return catalog(provider, opts).default; }

// Test seam.
function _setLive(provider, entry) { if (entry) live[provider] = entry; else delete live[provider]; }

module.exports = { STATIC, catalog, defaultModel, warm, parseGrokCache, parseAgyModels, parseOpencodeModels, _setLive };

