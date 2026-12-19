'use strict';
// gate-session.js — the GOVERNED session layer client (checklist D8/D9,
// Nov 15, 2026). A desk build session whose key is listed in
// bridge/gate-session.json registers with the counting gate as a
// governed caller (identity: the bridge's own gate caller,
// mothership-bridge, key_id cgk_bd19fc16f5) and lets the GATE execute
// its drops down the Rev 36 build ladder:
//
//   - the session OPENS at the gate on Lenny's pick (born-empty door);
//   - a pool exhaustion mid-session is reported through the gate's
//     DECISION door; the gate latches the pool, computes the drop and
//     moves the session's recorded position — the bridge then moves
//     the helm to the gate's answer. The bridge never chooses a drop
//     target itself on the governed path, and the X1(b)
//     helm-switch-on-cap path (rev-24 policy failover) is superseded
//     for governed sessions: if the gate cannot be reached or does
//     not order a drop, the session STAYS on its helm and the failure
//     surfaces — it never silently falls back to the old walk.
//   - the gate never authors wrap content: the session's own wrap
//     machinery (manual wrap / Lane A rollover) carries the context,
//     exactly as the design rules.
//
// Flag: gate-session.json { enabled, governedKeys[] } is re-read on
// every call, so governing a session (or rolling back) needs no
// bridge restart: empty governedKeys (or enabled:false) and every
// session is back on the ungoverned path. The gate key is read BY
// NAME from the vault secrets file at call time and never logged,
// stored, or returned. Fail-open for open/checkpoint (a gate outage
// must not block Lenny's typing); fail-CLOSED for drops.
const fs = require('fs');
const path = require('path');
const { envMasterPath } = require('./paths');

const CONFIG_PATH = path.join(__dirname, '..', 'gate-session.json');
// C3: the .env.master location comes from paths.js (envMasterPath) — the
// one place filesystem locations are decided; never a literal home path.
const MASTER_ENV = envMasterPath;
const GATE_DEFAULT = 'https://your-worker.example.com';
const KEY_ENV = 'MOTHERSHIP_BRIDGE_COUNTING_GATE_KEY';
const TIMEOUT_MS = 12000;

function loadConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return {
      enabled: cfg.enabled === true,
      gate: typeof cfg.gate === 'string' && cfg.gate ? cfg.gate : GATE_DEFAULT,
      governedKeys: Array.isArray(cfg.governedKeys) ? cfg.governedKeys.map((k) => String(k).toLowerCase()) : [],
    };
  } catch { return { enabled: false, gate: GATE_DEFAULT, governedKeys: [] }; }
}

function isGoverned(key) {
  const cfg = loadConfig();
  return cfg.enabled && cfg.governedKeys.includes(String(key || '').toLowerCase());
}
// Enrol a key into governedKeys (born-governed create path, Nov 16,
// 2026 — Lenny's ruling: build sessions go on the build ladder, new
// ones included). Appends to the flag file in place, preserving
// every other field (including _note); a no-op returning false
// while the layer is disabled, so the full-disable still means NO
// session is governed and none enrols. Rollback is unchanged:
// remove the key from governedKeys and the session is ungoverned
// on the very next call (the flag is re-read on every call).
function enrolKey(key) {
  const k = String(key || '').toLowerCase();
  if (!k) return false;
  const cfg = loadConfig();
  if (!cfg.enabled) return false;
  if (cfg.governedKeys.includes(k)) return true;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return false; }
  if (!Array.isArray(raw.governedKeys)) raw.governedKeys = [];
  if (!raw.governedKeys.map((x) => String(x).toLowerCase()).includes(k)) raw.governedKeys.push(k);
  try { fs.writeFileSync(CONFIG_PATH, JSON.stringify(raw)); } catch { return false; }
  return isGoverned(k);
}

function gateKey() {
  try {
    for (const line of fs.readFileSync(MASTER_ENV, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (m && m[1] === KEY_ENV) return m[2].trim().trim('"').trim("'") || null;
    }
  } catch { /* missing file/key: governed calls fail closed below */ }
  return null;
}

// Test seam (unit tests only): _setTestDeps({fetch, key, gate}) swaps
// the transport gateCall uses, so tests can capture the exact body a
// receipt would post and simulate a gate outage without ever touching
// the real gate or the real key file. Production code never calls it;
// with no deps set, gateCall behaves exactly as before.
let testDeps = null;
function _setTestDeps(deps) { testDeps = deps || null; }
function _resetTestDeps() { testDeps = null; }

async function gateCall(doorPath, body) {
  const cfg = loadConfig();
  const key = testDeps && testDeps.key !== undefined ? testDeps.key : gateKey();
  if (!key) return { ok: false, status: 0, error: 'gate key unavailable' };
  const doFetch = (testDeps && testDeps.fetch) || fetch;
  const gateBase = (testDeps && testDeps.gate) || cfg.gate;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await doFetch(gateBase + doorPath, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-gate-key': key, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, error: String((e && e.message) || e) };
  } finally { clearTimeout(timer); }
}

// ---- provider <-> pool mapping (pure; unit-tested) ----
// Mirrors the D7 meter's quotaPoolFor: Antigravity splits by model
// group — Gemini models ride subscription-antigravity, Claude/GPT-OSS
// models ride subscription-antigravity-partner (per-model-group AGY
// quotas, lib/agy-meter groupFor). Pools with no bridge provider
// (paid-anthropic-api — the bridge's paid Anthropic lane is the
// anthropiccredits runner) map to that runner where one exists.
function poolForProvider(provider, model) {
  const m = String(model || '');
  switch (provider) {
    case 'anthropic': return 'subscription-anthropic';
    case 'anthropiccredits': return 'subscription-anthropiccredits';
    case 'antigravity': return /^(claude|gpt-oss)/i.test(m) || /^(Claude|GPT-OSS)\s/.test(m)
      ? 'subscription-antigravity-partner' : 'subscription-antigravity';
    case 'codex': return 'subscription-codex';
    case 'grok': return 'subscription-grok';
    case 'opencode': return 'subscription-opencode';
    case 'muse': return 'subscription-muse';
    case 'openai': return 'paid-openai-api';
    case 'gemini': return 'paid-gemini-api';
    default: return null;
  }
}

// The helm a gate pool orders. model:null = the runner's own default
// for that pool's family (never invent a model name).
function providerForPool(pool) {
  switch (pool) {
    case 'subscription-antigravity': return { provider: 'antigravity', model: null };
    case 'subscription-antigravity-partner': return { provider: 'antigravity', model: 'claude-sonnet-5-5-medium' };
    case 'subscription-anthropic': return { provider: 'anthropic', model: null };
    case 'subscription-anthropiccredits': return { provider: 'anthropiccredits', model: null };
    case 'subscription-codex': return { provider: 'codex', model: null };
    case 'subscription-grok': return { provider: 'grok', model: null };
    case 'subscription-opencode': return { provider: 'opencode', model: null };
    case 'subscription-muse': return { provider: 'muse', model: null };
    case 'paid-openai-api': return { provider: 'openai', model: null };
    case 'paid-gemini-api': return { provider: 'gemini', model: null };
    case 'paid-anthropic-api': return { provider: 'anthropiccredits', model: null };
    default: return null;
  }
}

const sessionIdFor = (key) => 'desk:' + String(key || '').toLowerCase();

// Open the gate session at Lenny's pick. Returns the gate's reply
// data ({pool, born_empty_skip}) or null when the gate is unreachable
// (fail-open: the session still starts locally; the caller decides
// what a born-empty mismatch means).
async function openSession(key, provider, model) {
  const startPool = poolForProvider(provider, model);
  if (!startPool) return null;
  const r = await gateCall('/session/open', {
    session_id: sessionIdFor(key), capability: 'build',
    start_pool: startPool, start_model: model || undefined,
  });
  return r.ok ? r.data : null;
}

// Report through the decision door. Returns the gate's ruling
// ({action:'drop'|'stay'|'pinned'|'hard_stop'|'refused_whitelist',
// pool, model}) or null when the gate is unreachable — the governed
// path treats null as STAY + surface, never as licence to walk.
async function decision(key, { currentPool, event, errorStatus, errorBody } = {}) {
  const r = await gateCall('/session/decision', {
    session_id: sessionIdFor(key), capability: 'build', current_pool: currentPool,
    event, error_status: errorStatus, error_body: errorBody,
  });
  if (!r.ok && r.status !== 403) return null;
  return r.data || null;
}

async function checkpoint(key) {
  const r = await gateCall('/session/checkpoint', { session_id: sessionIdFor(key) });
  return r.ok ? r.data : null;
}

// The gate's recorded position for this session (via /registry).
async function sessionPosition(key) {
  const r = await gateCall('/registry');
  if (!r.ok || !r.data || !Array.isArray(r.data.sessions)) return null;
  return r.data.sessions.find((s) => s.session_id === sessionIdFor(key)) || null;
}

// ---- Second Opinion (checklist D10, Nov 15, 2026) ----
// Second Opinion is a PROTECTED feature (Rev 36 DESIGN): Lenny picks
// the second model in the desk picker and it answers under the helm's
// answer. Its routing mode is CALLER-SPECIFIED, owner-picked — the
// ladder must never override the pick. The opinion itself is a held
// local CLI run (bridge.js startOpinion -> claude.run on a sibling
// key), a lane the gate cannot proxy, so — exactly as the D7
// agent-bridge pipe does for Hub turns — the governed path receipts
// the settled call through the gate's /receipt door: caller
// mothership-bridge, purpose 'second-opinion', the pool the picked
// provider/model actually draws, and the picked model recorded
// verbatim. Governed sessions only: an ungoverned session's opinion
// never reaches the gate (this helper refuses before any fetch), so
// the ungoverned path is byte-for-byte the pre-D10 behaviour.
// Fail-open like D7: a gate outage loses the receipt, never the
// opinion.

// Normalise a CLI runner's reported usage into the gate's separate
// fields (mirrors the D7 meter's normUsage; dialects vary by CLI).
// A field the CLI never reported stays 0 and reported=false says so —
// zeros mean "served, unmetered by its CLI", never an estimate.
function normUsage(u) {
  const zero = { tok_in: 0, tok_out: 0, tok_cache_read: 0, tok_cache_write: 0, tok_reasoning: 0, reported: false };
  if (!u || typeof u !== 'object') return zero;
  const pick = (...ks) => {
    for (const k of ks) { if (u[k] != null && Number.isFinite(Number(u[k]))) return { n: Number(u[k]), hit: true }; }
    return { n: 0, hit: false };
  };
  const a = pick('input_tokens', 'prompt_tokens', 'promptTokenCount');
  const b = pick('output_tokens', 'completion_tokens', 'candidatesTokenCount');
  const c = pick('cache_read_input_tokens', 'cache_read_tokens', 'cached_input_tokens', 'cached_tokens');
  const d = pick('cache_creation_input_tokens');
  const e = pick('reasoning_tokens', 'thinking_tokens', 'reasoning_output_tokens', 'thoughtsTokenCount');
  return { tok_in: a.n, tok_out: b.n, tok_cache_read: c.n, tok_cache_write: d.n, tok_reasoning: e.n, reported: a.hit || b.hit || c.hit || d.hit || e.hit };
}

// The model the opinion actually ran on: Lenny's pick when he forced
// one (the pick is the record — never substituted), else the model
// the runner itself reported in its modelUsage keys, else null (the
// runner's own default ran; never invent a name).
function effectiveOpinionModel(pickedModel, modelUsage) {
  if (pickedModel) return String(pickedModel);
  if (modelUsage && typeof modelUsage === 'object') {
    const ks = Object.keys(modelUsage);
    if (ks.length) return ks[0];
  }
  return null;
}

// Receipt one settled Second Opinion call for a GOVERNED session.
// Returns the gate's reply ({logged, seq}) or null — null for an
// ungoverned session (no fetch is made), an unmappable provider, or
// any gate failure (fail-open; the caller logs and moves on).
async function secondOpinionReceipt(key, { provider, model, usage, modelUsage, outcome, ms } = {}) {
  if (!isGoverned(key)) return null;
  const effectiveModel = effectiveOpinionModel(model, modelUsage);
  const pool = poolForProvider(provider, effectiveModel);
  if (!pool) return null;
  const u = normUsage(usage);
  const r = await gateCall('/receipt', {
    pool, model: effectiveModel, capability: 'text',
    session_id: sessionIdFor(key), purpose: 'second-opinion',
    outcome: outcome || 'ok',
    tok_in: u.tok_in, tok_out: u.tok_out,
    tok_cache_read: u.tok_cache_read, tok_cache_write: u.tok_cache_write,
    tok_reasoning: u.tok_reasoning, ms: ms || 0,
  });
  return r.ok && r.data && r.data.logged ? r.data : null;
}

// ---- Wrap receipts (checklist C12, Nov 15, 2026) ----
// A governed session's wrap is the measurement C12's checkpoint
// cadence must be set from — but until now a governed wrap receipted
// ONLY to the live gate's meter (the D8 proof wrap is live-meter id
// 26161), so the counting gate's wrap set stayed at zero no matter
// how many governed sessions ran (launch-c12-checkpoint-measurement-
// 2026-11-15.md, section 4). This is the missing door, built on the exact
// D7/D10 pattern: the wrap turn is a held local CLI run the gate
// cannot proxy, so its settled usage is receipted through /receipt
// under the bridge's own caller (mothership-bridge), purpose 'wrap',
// carrying the gate session_id, the serving pool/model, the wrap
// turn's OWN usage with token kinds in separate fields, and ms wall
// time (the C12 bar requires ms; the live meter's wrap rows carry
// none). The wrap itself is untouched — this only receipts it; the
// session being wrapped still writes its own wrap. Governed sessions
// only: the helper refuses before any fetch for an ungoverned key, so
// ungoverned wraps behave exactly as before (live meter only).
// Fail-open: a gate outage loses only the receipt, never the wrap.

// The model the wrap actually ran on: the session's recorded model
// when there is one (it is the serving record — never substituted),
// else the model the runner itself reported in its modelUsage keys,
// else null (the runner's own default ran; never invent a name).
function effectiveWrapModel(model, modelUsage) {
  return effectiveOpinionModel(model, modelUsage);
}

// The exact body a wrap receipt posts (pure; unit-tested), or null
// when the provider maps to no pool.
function wrapReceiptBody(key, { provider, model, usage, modelUsage, outcome, ms } = {}) {
  const effectiveModel = effectiveWrapModel(model, modelUsage);
  const pool = poolForProvider(provider, effectiveModel);
  if (!pool) return null;
  const u = normUsage(usage);
  return {
    pool, model: effectiveModel, capability: 'text',
    session_id: sessionIdFor(key), purpose: 'wrap',
    outcome: outcome || 'ok',
    tok_in: u.tok_in, tok_out: u.tok_out,
    tok_cache_read: u.tok_cache_read, tok_cache_write: u.tok_cache_write,
    tok_reasoning: u.tok_reasoning,
    ms: Math.max(0, Math.round(Number(ms) || 0)),
  };
}

// Receipt one settled wrap turn for a GOVERNED session. Returns the
// gate's reply ({logged, seq}) or null — null for an ungoverned
// session (no fetch is made), an unmappable provider, or any gate
// failure (fail-open; the caller logs and moves on).
async function wrapReceipt(key, opts = {}) {
  if (!isGoverned(key)) return null;
  const body = wrapReceiptBody(key, opts);
  if (!body) return null;
  const r = await gateCall('/receipt', body);
  return r.ok && r.data && r.data.logged ? r.data : null;
}

module.exports = {
  loadConfig, isGoverned, enrolKey, poolForProvider, providerForPool, sessionIdFor,
  openSession, decision, checkpoint, sessionPosition,
  normUsage, effectiveOpinionModel, secondOpinionReceipt,
  effectiveWrapModel, wrapReceiptBody, wrapReceipt,
  _setTestDeps, _resetTestDeps,
};
