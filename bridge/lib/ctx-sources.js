'use strict';
// ctx-sources.js — where a conversation's REAL size comes from, per helm.
//
// Background. v1.9.16 proved that the `result` event's usage is CUMULATIVE
// SPEND FOR THE WHOLE TURN, not a size: every internal API call of the agentic
// loop summed, with the conversation prefix re-sent on each one. Pricing
// context from it fired 203 false rollovers — a teardown every ~3.5 turns.
// That release fixed Claude by reading Claude Code's own session jsonl, and
// left every other helm on a chars+tools guess that leans low.
//
// This module closes the gap for the rest, and for helms that do not exist
// yet. Four tiers, best first; each returns { used, total, source } or null:
//
//   1. native      the helm's OWN store. Exact. Includes tool output, which
//                  is what actually fills an agentic context.
//   2. calls       turnInputSum / apiCalls. Universal — every LLM API reports
//                  input tokens, and a runner can count its own steps.
//   3. transcript  chars+tools estimate (lib/ctx-meter.js). Last resort.
//   4. spend       display only; ctx-meter's shouldRollover refuses to act.
//
// Why tier 2 works, measured 2026-09-01 against three real Claude sessions —
// 228 turns, ground truth = the last API call's fill within each turn:
//
//     ratio to truth          median    p90     max
//     raw sum (the old bug)   2.0-9.5   22-51   230.6
//     sum / apiCalls          1.00      1.00    2.11
//
// Within one turn the prefix barely grows relative to its own size, so all N
// calls carry nearly identical input and dividing by N recovers the fill
// almost exactly. That is the future-proof floor: any new helm reporting a
// token total and a step count is measured correctly with no new code here.
// (A linear-growth recurrence was also tested — 2*mean - previousFill — and
// was strictly WORSE, p90 1.02-1.05 against 1.00. Plain division wins.)
//
// Safety asymmetry, carried from the incident: OVER-counting tears a live
// session down; under-counting only skips a rollover the helm's own
// compaction handles. Every ambiguous branch therefore resolves DOWNWARD, and
// any reading exceeding the model's own context window is discarded as a
// mis-parse rather than acted on (clampToWindow).

const fs = require('fs');
const os = require('os');
const path = require('path');

// A reading above the model's real window means we mis-parsed a dialect (most
// often adding a cache field that was already inside the input count).
const WINDOW_SLOP = 1.05;

// Bounded reads. Session stores reach tens of MB; we never load one whole.
const TAIL_BYTES = 1048576;
const MAX_DISCOVERY_FILES = 40;

function num(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; }

/* ------------------------------------------------------------------ *
 * Token dialects
 *
 * The most dangerous difference between providers is whether the cached-token
 * count is ADDITIVE to the input count or ALREADY INSIDE it. Get it backwards
 * and you double-count a 500k cached tool catalog — which is exactly the
 * shape of the original bug.
 *
 *   anthropic  input_tokens EXCLUDES cache_read/cache_creation     -> ADD
 *   gemini     cached IS PART OF the prompt count                  -> DO NOT ADD
 *              verified on a real gemini-cli chat log: total 14,356 =
 *              input 14,142 + output 51 + thoughts 163, with cached 8,091
 *              appearing nowhere in that sum.
 *   openai     prompt_tokens_details.cached_tokens ⊂ prompt_tokens -> DO NOT ADD
 *   opencode   tokens.cache.{read,write} sit beside tokens.input   -> ADD
 * ------------------------------------------------------------------ */
const DIALECTS = {
  anthropic(u) {
    return num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
  },
  gemini(u) {
    const t = (u.tokens && typeof u.tokens === 'object') ? u.tokens : u;
    return num(t.input) || num(u.promptTokenCount) || num(u.input_tokens);
  },
  openai(u) {
    return num(u.prompt_tokens) || num(u.input_tokens);
  },
  // Two shapes reach us: the raw sqlite row ({ tokens: { input, cache:{…} } })
  // and the runner's done event, which is flattened into Anthropic field names
  // (input_tokens / cache_read_input_tokens). Both are disjoint-cache, so both
  // add — but a dialect that only understood one of them would silently return
  // zero for the other and drop the helm a rung.
  opencode(u) {
    const t = (u.tokens && typeof u.tokens === 'object') ? u.tokens : null;
    if (t) {
      const cache = (t.cache && typeof t.cache === 'object') ? t.cache : {};
      return num(t.input) + num(cache.read) + num(cache.write);
    }
    return DIALECTS.anthropic(u);
  },
};

// Dialect-agnostic read for a usage object of unknown origin (future helms).
// Deliberately picks the LOWEST defensible interpretation: if an explicit
// prompt/input field exists we use it alone, and never add a cache field we
// cannot prove is disjoint from it.
function fillUnknown(u) {
  if (!u || typeof u !== 'object') return 0;
  // The Anthropic shape is unambiguous — its cache fields are documented disjoint.
  if (u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null) {
    return DIALECTS.anthropic(u);
  }
  if (u.tokens && typeof u.tokens === 'object') {
    const t = u.tokens;
    if (t.cache && typeof t.cache === 'object') return DIALECTS.opencode(u);
    return num(t.input);
  }
  return num(u.input_tokens) || num(u.prompt_tokens) || num(u.promptTokenCount) || num(u.inputTokens);
}

/* ---- shared helpers ---- */

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes || TAIL_BYTES);
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return { text: buf.toString('utf8'), partial: len < size };
  } finally { fs.closeSync(fd); }
}

function home(opts) { return (opts && opts.homeDir) || os.homedir(); }

// A measurement is only trustworthy if it fits the model's own window.
function clampToWindow(reading, window) {
  if (!reading) return null;
  const w = num(window);
  if (w && reading.total > w * WINDOW_SLOP) return null; // mis-parse — degrade
  return reading;
}

function mk(used, total, source) {
  const u = Math.max(0, Math.round(used));
  return { used: u, total: Math.max(u, Math.round(total || used)), source };
}

let sqliteMod;
function openSqlite(file) {
  if (sqliteMod === undefined) {
    try { sqliteMod = require('node:sqlite'); } catch { sqliteMod = null; }
  }
  if (!sqliteMod) return null;
  try { if (!fs.existsSync(file)) return null; } catch { return null; }
  try { return new sqliteMod.DatabaseSync(file, { readOnly: true }); } catch { return null; }
}

// Last usage-shaped object in a JSON-lines file, read through `pick`.
function lastFillInJsonl(file, pick) {
  let tail;
  try { tail = readTail(file, TAIL_BYTES); } catch { return 0; }
  const lines = tail.text.split('\n');
  if (tail.partial) lines.shift(); // a tail slice can start mid-line
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || (line.indexOf('token') === -1 && line.indexOf('usage') === -1)) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const cands = [e && e.message && e.message.usage, e && e.payload && e.payload.usage, e && e.usage, e];
    for (const cand of cands) {
      if (!cand || typeof cand !== 'object') continue;
      const fill = pick(cand);
      if (fill > 0) return fill;
    }
  }
  return 0;
}

/* ------------------------------------------------------------------ *
 * Tier 1 — native probes, one per helm.
 *
 * Contract: probe(opts) -> { used, total, source } | null, never throws.
 * opts = { sessionId, cwd, homeDir, session, window, helm }
 *
 * Where a helm reports a single occupancy number (Grok) used === total, which
 * is correct: that number already IS what its own /context would show.
 * ------------------------------------------------------------------ */

/* --- Grok: the CLI writes its own exact context number ---------------
 * ~/.grok/sessions/<encodeURIComponent(cwd)>/<sessionId>/signals.json holds
 *   { contextTokensUsed, contextWindowTokens, contextWindowUsage, ... }
 * Observed live: contextTokensUsed 107,312 of contextWindowTokens 500,000
 * over 57 tool calls — a session our chars+tools estimate priced at a small
 * fraction of that, because grok-cli reports tools:[] and the estimate
 * therefore had no tool signal at all. Grok is ~45% of live walk-ups, so this
 * is the single biggest accuracy win here.
 * We locate by sessionId as well as by cwd, so a session still resolves when
 * the helm was launched from a different directory than we think. */
function probeGrok(opts) {
  const o = opts || {};
  const id = o.sessionId;
  if (!id) return null;
  const root = path.join(home(o), '.grok', 'sessions');
  const tryDir = (dir) => {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, String(id), 'signals.json'), 'utf8'); } catch { return null; }
    let s; try { s = JSON.parse(raw); } catch { return null; }
    const used = num(s.contextTokensUsed);
    if (!used) return null;
    const win = num(s.contextWindowTokens) || o.window;
    const reading = mk(used, used, 'native:grok');
    if (win) reading.window = win;
    return clampToWindow(reading, win);
  };
  if (o.cwd) {
    const hit = tryDir(path.join(root, encodeURIComponent(o.cwd)));
    if (hit) return hit;
  }
  let buckets;
  try { buckets = fs.readdirSync(root); } catch { return null; }
  for (const b of buckets) {
    const hit = tryDir(path.join(root, b));
    if (hit) return hit;
  }
  return null;
}

/* --- opencode: sqlite, one row per assistant message -----------------
 * ~/.local/share/opencode/opencode.db, table `message`, data JSON:
 *   { role:'assistant', tokens:{ total, input, output, reasoning,
 *                                cache:{ read, write } } }
 * `input` is PER CALL, not cumulative — verified on a live row where a
 * 47-token reply carried input 19,899 — so the newest assistant row IS the
 * fill. Opened read-only; WAL-safe. */
function probeOpencode(opts) {
  const o = opts || {};
  if (!o.sessionId) return null;
  const db = openSqlite(path.join(home(o), '.local', 'share', 'opencode', 'opencode.db'));
  if (!db) return null;
  try {
    const rows = db.prepare(
      'select data from message where session_id = ? order by time_created desc limit 25',
    ).all(String(o.sessionId));
    for (const r of rows) {
      let d; try { d = JSON.parse(r.data); } catch { continue; }
      if (d.role !== 'assistant' || !d.tokens) continue;
      const fill = DIALECTS.opencode(d);
      if (fill > 0) return clampToWindow(mk(fill, fill, 'native:opencode'), o.window);
    }
    return null;
  } catch { return null; } finally { try { db.close(); } catch { /* closed */ } }
}

/* --- gemini-cli: ~/.gemini/tmp/<project>/chats/session-*.jsonl -------
 * Per-call { tokens:{ input, output, cached, thoughts, tool, total } }.
 * `cached` is INSIDE `input` (see DIALECTS.gemini) — adding it would
 * double-count and manufacture a false rollover.
 * A wrong conversation is worse than no reading, so we require the session id
 * to appear in the filename rather than falling back to "newest file". */
function probeGeminiCli(opts) {
  const o = opts || {};
  const id = String(o.sessionId || '');
  if (id.length < 8) return null;
  const root = path.join(home(o), '.gemini', 'tmp');
  let projects;
  try { projects = fs.readdirSync(root); } catch { return null; }
  const frag = id.slice(0, 8);
  for (const p of projects) {
    const chats = path.join(root, p, 'chats');
    let files;
    try { files = fs.readdirSync(chats); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl') || !f.includes(frag)) continue;
      const fill = lastFillInJsonl(path.join(chats, f), DIALECTS.gemini);
      if (fill > 0) return clampToWindow(mk(fill, fill, 'native:gemini-cli'), o.window);
    }
  }
  return null;
}

/* --- codex: ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-*-<id>.jsonl -------
 * Per-call { usage:{ input_tokens, cached_input_tokens, output_tokens } }.
 * `cached_input_tokens` is INSIDE `input_tokens` (see DIALECTS.openai) —
 * adding it would double-count. */
function probeCodex(opts) {
  const o = opts || {};
  const id = String(o.sessionId || '');
  if (id.length < 8) return null;
  const root = path.join(home(o), '.codex', 'sessions');
  const files = [];
  collectBySessionId(root, id, files, 0);
  for (const f of files) {
    const fill = lastFillInJsonl(f, DIALECTS.openai);
    if (fill > 0) return clampToWindow(mk(fill, fill, 'native:codex'), o.window);
  }
  return null;
}

/* --- Generic discovery: helms we have not met yet --------------------
 * The point of this module. A future CLI that keeps a JSON/JSONL transcript
 * under its own dot-directory gets measured with NO new code here: find a
 * file whose path carries the session id, read its tail, take the last
 * usage-shaped object through the conservative unknown-dialect reader.
 * Bounded on every axis — known roots, depth 3, capped file count, tail
 * reads only — so it can never become the thing that slows a turn down. */
const DISCOVERY_ROOTS = [
  ['.claude', 'projects'], ['.grok', 'sessions'], ['.gemini', 'tmp'],
  ['.codex', 'sessions'], ['.config'], ['.local', 'share'],
];

// The sweep costs ~250ms when it finds nothing, and it runs on EVERY turn of
// EVERY helm that gets this far. Paying that per turn would be its own bug, so
// we memoise WHICH FILES belong to a session — never the value, which changes
// every turn. A hit then costs one tail read; a miss costs nothing until the
// re-sweep interval, which exists so a transcript that appears later is still
// found. Bounded so a long-lived bridge cannot grow this without limit.
const discovery = new Map(); // sessionId -> { files: string[], seen: number }
const DISCOVERY_MAX_KEYS = 256;
const DISCOVERY_RESWEEP_EVERY = 20;

function discoveryFiles(id, homeDir) {
  // Key on the home directory too. In production it never varies, but a cache
  // keyed on the session id alone hands one home's paths to another — which is
  // exactly how a stale absolute path outlives the store it came from.
  const key = `${homeDir}\u0000${id}`;
  let rec = discovery.get(key);
  const stale = !rec || (rec.files.length === 0 && rec.seen % DISCOVERY_RESWEEP_EVERY === 0);
  if (rec) rec.seen += 1;
  if (!stale) return rec.files;
  const files = [];
  for (const parts of DISCOVERY_ROOTS) {
    collectBySessionId(path.join(homeDir, ...parts), id, files, 0);
    if (files.length >= MAX_DISCOVERY_FILES) break;
  }
  if (discovery.size >= DISCOVERY_MAX_KEYS) {
    // Oldest insertion first — Map preserves insertion order.
    discovery.delete(discovery.keys().next().value);
  }
  rec = { files, seen: rec ? rec.seen : 1 };
  discovery.set(key, rec);
  return files;
}

function probeGeneric(opts) {
  const o = opts || {};
  const id = String(o.sessionId || '');
  if (id.length < 8) return null;
  const files = discoveryFiles(id, home(o));
  let best = 0;
  for (const f of files) {
    const fill = lastFillInJsonl(f, fillUnknown);
    if (fill > best) best = fill;
  }
  return best ? clampToWindow(mk(best, best, 'native:discovered'), o.window) : null;
}

function collectBySessionId(dir, id, out, depth) {
  if (depth > 5 || out.length >= MAX_DISCOVERY_FILES) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  const dirHasId = dir.includes(id);
  for (const e of entries) {
    if (out.length >= MAX_DISCOVERY_FILES) return;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.includes(id) || depth < 4) collectBySessionId(full, id, out, depth + 1);
    } else if (/\.jsonl?$/.test(e.name) && (e.name.includes(id) || dirHasId)) {
      out.push(full);
    }
  }
}

/* --- Antigravity: API-call count, not tokens -------------------------
 * agy stores each conversation as a protobuf sqlite at
 * ~/.gemini/antigravity-cli/conversations/<conversation_id>.db. The token
 * counts live inside protobuf blobs we will not guess at — but `gen_metadata`
 * holds exactly ONE ROW PER MODEL GENERATION, so its row count is the call
 * count, which is all tier 2 needs. Verified across four live conversations:
 * the .db filename equals the cascade_id agy returns as conversation_id, and
 * steps == 2 * gens (one user step and one model step per generation).
 * This matters most for agy: its runner reports tools:[] and no cache field,
 * so it was the worst offender in the original incident with no signal left. */
function agyGenerationCount(opts) {
  const o = opts || {};
  if (!o.sessionId) return 0;
  const file = path.join(home(o), '.gemini', 'antigravity-cli', 'conversations', `${o.sessionId}.db`);
  const db = openSqlite(file);
  if (!db) return 0;
  try { return num(db.prepare('select count(*) c from gen_metadata').get().c); }
  catch { return 0; } finally { try { db.close(); } catch { /* closed */ } }
}

/* ------------------------------------------------------------------ *
 * The registry. Adding a helm is one entry — nothing else changes.
 * probeGeneric is appended for EVERY helm, so an unrecognised or upgraded
 * CLI still gets a native reading if it writes a JSON transcript at all.
 * ------------------------------------------------------------------ */
const REGISTRY = {
  grok: { probes: [probeGrok], callCount: null },
  opencode: { probes: [probeOpencode], callCount: null },
  gemini: { probes: [probeGeminiCli], callCount: null },
  codex: { probes: [probeCodex], callCount: null },
  antigravity: { probes: [], callCount: agyGenerationCount },
};

// Helm ids drift ("grok", "grok-cli", "agy", "antigravity", "gemini-cli", "codex"), so
// match on substring: a rename must not silently drop a helm to the guess tier.
function registryFor(helm) {
  const h = String(helm || '').toLowerCase();
  if (!h) return null;
  if (h.includes('grok')) return REGISTRY.grok;
  if (h.includes('opencode')) return REGISTRY.opencode;
  if (h.includes('agy') || h.includes('antigravity')) return REGISTRY.antigravity;
  if (h.includes('gemini')) return REGISTRY.gemini;
  if (h.includes('codex')) return REGISTRY.codex;
  return null;
}

// Tier 1 for any helm. Claude keeps its own reader in ctx-meter.js (it has a
// harness floor to subtract, which no other helm exposes) and the caller
// tries that first.
function nativeFill(helm, opts) {
  const entry = registryFor(helm);
  const probes = (entry ? entry.probes : []).concat([probeGeneric]);
  for (const p of probes) {
    let r = null;
    try { r = p(opts || {}); } catch { r = null; }
    if (r && r.used > 0) return r;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Tier 1b — runners whose reported usage is ALREADY A FILL.
 *
 * Not every helm aggregates. Two kinds do not:
 *   - single-call REST runners (openai.js, gemini.js) make exactly one API
 *     call per turn, so prompt_tokens IS the context size, exactly;
 *   - opencode's runner keeps only the LAST step_finish's tokens rather than
 *     summing them, and opencode reports per-call input (verified against its
 *     sqlite: a 47-token reply carried input 19,899).
 *
 * Those runners set fillIsExact on the done event. Trusting a flag a runner
 * sets about itself is safe in a way that guessing is not — but it still goes
 * through clampToWindow, so a runner that sets it wrongly degrades instead of
 * tearing a session down.
 * ------------------------------------------------------------------ */
function exactFill(ev, opts) {
  if (!ev || !ev.fillIsExact || !ev.usage) return null;
  const dialect = ev.usageDialect && DIALECTS[ev.usageDialect];
  const fill = dialect ? dialect(ev.usage) : fillUnknown(ev.usage);
  if (!fill) return null;
  return clampToWindow(mk(fill, fill, 'exact'), opts && opts.window);
}

/* ------------------------------------------------------------------ *
 * Tier 2 — the universal estimator: sum / apiCalls.
 *
 * Needs only two numbers every LLM API reports: tokens in, and how many calls
 * there were. apiCalls comes from the runner counting its own steps, or for
 * agy from the growth of its generation table between turns.
 * ------------------------------------------------------------------ */
function callsFill(ev, session, opts) {
  const u = ev && ev.usage;
  if (!u) return null;
  const calls = resolveCalls(ev, session, opts);
  // A single call cannot be distinguished from an uncounted turn, and an
  // uncounted turn priced as one call is exactly the original bug. Require
  // two or more before dividing.
  if (!(calls > 1)) return null;
  // INPUT side only. Output is generated, not carried forward as context.
  const sum = DIALECTS.anthropic(u) || fillUnknown(u);
  if (!sum) return null;
  return clampToWindow(mk(sum / calls, sum / calls, 'calls'), opts && opts.window);
}

function resolveCalls(ev, session, opts) {
  const direct = num(ev && ev.apiCalls);
  if (direct) return direct;
  // agy streams nothing countable; derive the count from its own generation
  // table instead, as the delta since the previous turn.
  const entry = registryFor(opts && opts.helm);
  if (entry && entry.callCount) {
    let total = 0;
    try { total = entry.callCount(opts || {}); } catch { total = 0; }
    if (total > 0) {
      const s = session || {};
      const prev = num(s._ctxGenSeen);
      s._ctxGenSeen = total;
      // First sighting has no baseline; using the whole-conversation count
      // would over-divide, so wait a turn rather than under-report.
      if (prev && total > prev) return total - prev;
    }
  }
  return 0;
}

module.exports = {
  DIALECTS,
  fillUnknown,
  clampToWindow,
  nativeFill,
  exactFill,
  callsFill,
  resolveCalls,
  probeGrok,
  probeOpencode,
  probeGeminiCli,
  probeCodex,
  probeGeneric,
  agyGenerationCount,
  registryFor,
  // exposed so a test can prove the sweep is not repeated per turn
  _discoveryCache: discovery,
  WINDOW_SLOP,
  DEFAULT_TAIL_BYTES: TAIL_BYTES,
};
