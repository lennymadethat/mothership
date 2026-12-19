// spine.js — the forever-memory spine. Background layer that makes session
// re-primes cheap: watches every enabled session's transcript, incrementally
// feeds NEW turns into the ported engine (Store + Compactor + Recall at
// bridge/lib/forever/), and pre-assembles a bounded briefing (charter +
// summary ladder + recent verbatim turns, default <=12k tokens) that
// bridge.js can drop in wherever it used to pay for a ~64k-token
// history-index + verbatim-tail re-prime (see bridge.js startRun()'s
// needsReprime block).
//
// This is the "spine" the retired 'forever' provider pointed to (see
// bridge/lib/runners/forever.js available()'s header comment, 2026-08-21):
// the engine + adapters live on here, off the session-selector path,
// purely as background memory infrastructure under the REAL agentic
// helms (Claude/Grok/Antigravity/opencode/...).
//
// CommonJS wrapper around the ESM engine, loaded the same way
// bridge/lib/runners/forever.js already does (dynamic import()).
//
// Design constraints (all deliberate — see the landing report):
//   - Never blocks the turn path: getBriefing() is synchronous, reading a
//     cache rebuilt after every ingest/compaction, never touching disk or
//     awaiting anything on the caller's turn.
//   - Never throws into the bridge: startSpine() boot and every tick/ingest/
//     compaction step is wrapped so one bad file or one failed compaction
//     lane never stops the spine or the bridge — it just logs and retries
//     next cycle.
//   - Cheap when idle: a lightweight offsets file (byte position per key,
//     NOT the engine Store) lets an unpoll tick skip an untouched key with
//     one fs.statSync — it never opens that key's Store/engine at all until
//     there is real new transcript content for it.
//   - Reuses the production compaction chain byte-for-byte
//     (claude-sub -> grok-sub -> llm-gate, the SAME lanes and
//     SAME fail-closed posture bridge/lib/runners/forever.js already wires
//     for compactor/digest calls) — nothing about those adapters is
//     touched or loosened here. The only seam added is an optional
//     `compactAdapter` override on startSpine(), used exclusively by
//     spine-smoke.mjs to inject the $0 mock adapter; bridge.js's real call
//     never passes it, so production always gets the real chain.
'use strict';

const fs = require('fs');
const path = require('path');

/* ---------------------------------------------------------------------- */
/* module state — one process-wide spine, keyed by session key            */
/* ---------------------------------------------------------------------- */

let started = false;
let timer = null;
let transcriptsDir = null;
let dataRoot = null;
let enabledKeys = false; // true | string[] | false
let offsetsFile = null;
let offsets = {}; // key -> bytes of the transcript already ingested
let injectedCompactAdapter = null; // test-only seam, see header comment

const perKey = new Map(); // key -> { store, recall, compactor, mods, pendingCompaction, lastCompact, briefingCache }

let engineModsPromise = null;
let compactAdapterPromise = null;

// Mirrors bridge/lib/forever/engine.mjs DEFAULTS for the four fields
// compactor.mjs actually reads (segmentSize/promoteEvery/summaryBudget/
// charterCap). Not imported from engine.mjs because the spine drives
// Store/Compactor/Recall directly — it never constructs a ForeverSession
// (that class also builds an LLM-facing `messages` array via buildContext()
// and calls adapter.chat() for ASSISTANT replies, neither of which the
// spine needs: it is ingesting turns that already happened, not generating
// new ones). Kept equal to engine.mjs on purpose; if those DEFAULTS ever
// change there, update both.
const COMPACT_CONFIG = {
  segmentSize: 12,
  promoteEvery: 10,
  summaryBudget: 250,
  charterCap: 800,
};
const HOT_WINDOW_CAP = 60; // mirrors engine.mjs DEFAULTS.hotWindowCap
const DEFAULT_BUDGET = 12000;

/* ---------------------------------------------------------------------- */
/* ESM engine loader — same pattern as bridge/lib/runners/forever.js       */
/* ---------------------------------------------------------------------- */

function loadEngine() {
  if (!engineModsPromise) {
    engineModsPromise = (async () => {
      const [
        { Store },
        { Compactor },
        { Recall },
        { estimate, truncateToTokens },
        { makeChainAdapter },
        { makeClaudeSubAdapter },
        { makeGrokSubAdapter },
        { makeLlmGateAdapter },
      ] = await Promise.all([
        import('./store.mjs'),
        import('./compactor.mjs'),
        import('./recall.mjs'),
        import('./budget.mjs'),
        import('./adapters/chain.mjs'),
        import('./adapters/claude-sub.mjs'),
        import('./adapters/grok-sub.mjs'),
        import('./adapters/llm-gate.mjs'),
      ]);
      return {
        Store, Compactor, Recall, estimate, truncateToTokens,
        makeChainAdapter, makeClaudeSubAdapter, makeGrokSubAdapter, makeLlmGateAdapter,
      };
    })().catch((err) => {
      engineModsPromise = null; // don't poison future attempts — next tick retries the import
      throw err;
    });
  }
  return engineModsPromise;
}

function getCompactAdapter(mods) {
  if (!compactAdapterPromise) {
    compactAdapterPromise = Promise.resolve().then(() => {
      if (injectedCompactAdapter) return injectedCompactAdapter; // spine-smoke.mjs only
      // SAME lanes, SAME order, SAME construction as
      // bridge/lib/runners/forever.js's compactChain (the local Ollama rung
      // was dropped 2026-09-18 — Ollama is uninstalled). Nothing here loosens
      // any lane's own availability/fail-closed checks; this just assembles them.
      const claudeSub = mods.makeClaudeSubAdapter();
      const grokSub = mods.makeGrokSubAdapter();
      const gate = mods.makeLlmGateAdapter({ policy: 'sub' });
      return mods.makeChainAdapter([claudeSub, grokSub, gate], { name: 'forever-spine-compact' });
    }).catch((err) => {
      compactAdapterPromise = null;
      throw err;
    });
  }
  return compactAdapterPromise;
}

/* ---------------------------------------------------------------------- */
/* offsets file — cheap growth detection without opening a Store          */
/* ---------------------------------------------------------------------- */

function loadOffsets() {
  try {
    const raw = fs.readFileSync(offsetsFile, 'utf8').trim();
    offsets = raw ? JSON.parse(raw) : {};
  } catch { offsets = {}; }
}
function saveOffsets() {
  try { fs.writeFileSync(offsetsFile, JSON.stringify(offsets)); } catch (err) {
    console.error('[forever-spine] failed to save offsets:', err && err.message);
  }
}

function isEnabledForKey(key) {
  if (enabledKeys === true) return true;
  if (Array.isArray(enabledKeys)) return enabledKeys.includes(key);
  return false;
}

/* Byte-accurate incremental read: only COMPLETE lines (ending in '\n') are
   consumed, so a read that races an in-flight appendFileSync never eats a
   half-written line — the leftover bytes are picked up whole next tick. */
function readNewLines(filePath, fromOffset, toSize) {
  const len = toSize - fromOffset;
  if (len <= 0) return { lines: [], newOffset: fromOffset };
  const buf = Buffer.alloc(len);
  let fd;
  try { fd = fs.openSync(filePath, 'r'); } catch { return { lines: [], newOffset: fromOffset }; }
  let bytesRead = 0;
  try { bytesRead = fs.readSync(fd, buf, 0, len, fromOffset); } finally { fs.closeSync(fd); }
  const slice = buf.subarray(0, bytesRead);
  const lastNl = slice.lastIndexOf(10); // '\n'
  if (lastNl === -1) return { lines: [], newOffset: fromOffset }; // no complete line yet
  const complete = slice.subarray(0, lastNl + 1);
  const text = complete.toString('utf8');
  return { lines: text.split('\n').filter(Boolean), newOffset: fromOffset + complete.length };
}

/* Transcript record -> engine event. Only real conversation content is
   worth compacting/recalling: role user/assistant with non-empty text.
   role:'user' + system:true marks a synthetic bridge-injected line (loop
   auto-continue, rehydrate breadcrumb, unstuck notice — see bridge.js
   armLoopContinue()/buildHistoryIndex()'s own "[system rehydrate" skip and
   the operator-unstuck handler) — boilerplate the human never typed, so it
   is excluded here the same way buildHistoryIndex() already excludes the
   rehydrate breadcrumb from its own index. Every other role (rollover,
   handoff, recap, walk, system, opinion) is bridge/session bookkeeping, not
   conversation, and is skipped too. */
function mapRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (rec.role !== 'user' && rec.role !== 'assistant') return null;
  if (rec.role === 'user' && rec.system === true) return null;
  const text = typeof rec.text === 'string' ? rec.text.trim() : '';
  if (!text) return null;
  return { role: rec.role, text };
}

/* ---------------------------------------------------------------------- */
/* per-key engine state                                                   */
/* ---------------------------------------------------------------------- */

// keyStateInit memoizes the IN-FLIGHT construction promise (not just the
// resolved value): loadEngine()'s dynamic import() can take well over one
// poll interval on its very first call, and safeTick()'s overlap guard
// (below) already prevents a second tick from starting while one is
// running, but ensureKeyState is also reachable from within a single
// tick's own per-line loop — without this memoization two lines processed
// in the same batch, both hitting the "key not seen yet" branch before
// either await resolves, would each construct their OWN Store for the
// SAME directory and race writing log.jsonl/summaries.json/charter.json.
const keyStateInit = new Map(); // key -> Promise<state>, deleted once settled
function ensureKeyState(key) {
  const existing = perKey.get(key);
  if (existing) return Promise.resolve(existing);
  const inFlight = keyStateInit.get(key);
  if (inFlight) return inFlight;
  const p = (async () => {
    const mods = await loadEngine();
    const adapter = await getCompactAdapter(mods);
    const dir = path.join(dataRoot, key);
    const store = new mods.Store(dir);
    const recall = new mods.Recall();
    const compactor = new mods.Compactor({ store, adapter, recall, config: COMPACT_CONFIG });
    const st = {
      key, dir, store, recall, compactor, mods,
      pendingCompaction: Promise.resolve(),
      lastCompact: null, // in-memory only — a restart's diagnostic staleness is accepted, see landing report
      briefingCache: null,
    };
    perKey.set(key, st);
    return st;
  })();
  keyStateInit.set(key, p);
  p.finally(() => keyStateInit.delete(key));
  return p;
}

function refreshBriefingCache(st) {
  try {
    st.briefingCache = { budgetTokens: DEFAULT_BUDGET, text: assembleBriefing(st, DEFAULT_BUDGET) };
  } catch (err) {
    console.error(`[forever-spine] briefing assembly failed for ${st.key}:`, err && err.message);
  }
}

/* Charter (durable facts) + summary ladder (newest first) + last few
   verbatim turns — the same three ingredients engine.mjs's buildContext()
   assembles as FRAME/WARM/HOT, minus the RECALL layer (no "current user
   text" to search against in a background briefing) and minus the
   LLM-facing `messages` wrapping (this is a flat string dropped straight
   into bridge.js's prompt, not a chat completion request). */
function assembleBriefing(st, budgetTokens) {
  const { estimate, truncateToTokens } = st.mods;
  const store = st.store;

  const frameBudget = Math.min(1000, Math.max(100, Math.round(budgetTokens * 0.10)));
  const warmBudget = Math.round(budgetTokens * 0.35);
  const hotBudget = Math.max(200, budgetTokens - frameBudget - warmBudget - 150);

  const charter = store.getCharter();
  let frameText = '';
  if (charter.entries.length) {
    frameText = truncateToTokens(charter.entries.map((e) => `- ${e.text}`).join('\n'), frameBudget);
  }

  const summaries = store.getSummaries().entries
    .filter((e) => !e.superseded && e.coversSeq[0] >= 0)
    .sort((a, b) => b.coversSeq[1] - a.coversSeq[1]); // newest first
  let warmUsed = 0;
  const warmLines = [];
  for (const s of summaries) {
    const line = `[turns ${s.coversSeq[0]}-${s.coversSeq[1]}, L${s.level}] ${s.text}`;
    const t = estimate(line);
    if (warmUsed + t > warmBudget) continue; // greedy: skip, try a smaller/older one next
    warmLines.push(line);
    warmUsed += t;
  }

  const candidates = store.lastN(HOT_WINDOW_CAP);
  let hotUsed = 0;
  const hotLines = [];
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const e = candidates[i];
    const t = e.tokens != null ? e.tokens : estimate(e.text);
    if (hotUsed + t > hotBudget) break;
    hotLines.unshift(`${e.role}: ${e.text}`);
    hotUsed += t;
  }

  const sections = [
    '[FOREVER MEMORY BRIEFING — background spine summary standing in for the '
    + 'full history index + verbatim tail. Sections: durable facts, '
    + 'summarized history (newest first), most recent verbatim turns.]',
  ];
  if (frameText) sections.push(`[DURABLE FACTS]\n${frameText}`);
  if (warmLines.length) sections.push(`[SUMMARIZED HISTORY — newest first]\n${warmLines.join('\n')}`);
  if (hotLines.length) sections.push(`[RECENT VERBATIM TURNS]\n${hotLines.join('\n')}`);
  if (sections.length <= 1) return null; // nothing but the header — no real data yet

  return truncateToTokens(sections.join('\n\n'), budgetTokens);
}

/* ---------------------------------------------------------------------- */
/* ingest                                                                  */
/* ---------------------------------------------------------------------- */

async function ingestKey(key, size, knownOffset) {
  let offset = knownOffset;
  if (size < offset) {
    console.log(`[forever-spine] ${key} transcript shrank (${offset}->${size}) — resetting spine offset`);
    offset = 0;
  }
  const transcriptPath = path.join(transcriptsDir, `${key}.jsonl`);
  const { lines, newOffset } = readNewLines(transcriptPath, offset, size);
  offsets[key] = newOffset;
  saveOffsets();
  if (!lines.length) return; // grew, but no complete line landed yet

  const st = await ensureKeyState(key);
  let appended = false;
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const mapped = mapRecord(rec);
    if (!mapped) continue;
    const ev = st.store.append({ role: mapped.role, text: mapped.text, tokens: st.mods.estimate(mapped.text) });
    appended = true;
    // Check the segment boundary ONCE PER COMPLETED TURN, mirroring
    // engine.mjs ForeverSession.turn() exactly (it appends user, THEN
    // assistant, THEN calls maybeCompact exactly once with the
    // post-turn count). Checking on every event instead of just the
    // assistant-closing one double-fires: floor(N/2) repeats for two
    // consecutive N (store.length=24 AND 25 both give turnCount=12), and
    // floor(1/2)=0 satisfies `0 % segmentSize === 0` on the very first
    // event ever appended — both produce a bogus extra compaction call.
    if (mapped.role !== 'assistant') continue;
    const turnCount = Math.floor(st.store.length / 2);
    // Chained (not awaited here) so this never blocks ingestion, and never
    // races a second compaction for the same key — mirrors engine.mjs
    // ForeverSession's own _pendingCompaction pattern. A failed lane/chain
    // is caught and logged; it never throws out of the spine, and the next
    // segment boundary (or the next tick, nothing lost — the events are
    // already durably appended to the Store) gets another attempt.
    st.pendingCompaction = st.pendingCompaction
      .then(() => st.compactor.maybeCompact(turnCount, ev.seq))
      .then((res) => {
        if (res) {
          st.lastCompact = new Date().toISOString();
          refreshBriefingCache(st);
        }
      })
      .catch((err) => {
        console.error(`[forever-spine] compaction failed for ${key}:`, err && err.message);
      });
  }
  if (appended) {
    try { st.store.fsync(); } catch { /* best-effort */ }
    refreshBriefingCache(st);
  }
}

async function tick() {
  let files;
  try { files = fs.readdirSync(transcriptsDir); } catch { return; }
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue;
    const key = f.slice(0, -'.jsonl'.length);
    if (!isEnabledForKey(key)) continue;
    let size;
    try { size = fs.statSync(path.join(transcriptsDir, f)).size; } catch { continue; }
    const known = offsets[key] || 0;
    if (size === known) continue; // idle key — no Store/engine touched at all
    try {
      // eslint-disable-next-line no-await-in-loop
      await ingestKey(key, size, known);
    } catch (err) {
      console.error(`[forever-spine] ingest failed for ${key}:`, err && err.message);
    }
  }
}

// Never let two ticks run concurrently — the very first tick's loadEngine()
// dynamic import() can take longer than one poll interval, and an overlap
// would let two calls race ensureKeyState/ingestKey for the same key
// against the same on-disk files (see ensureKeyState's own comment).
let tickInFlight = false;
function safeTick() {
  if (tickInFlight) return;
  tickInFlight = true;
  tick()
    .catch((err) => console.error('[forever-spine] tick failed:', err && err.message))
    .finally(() => { tickInFlight = false; });
}

/* ---------------------------------------------------------------------- */
/* public API                                                             */
/* ---------------------------------------------------------------------- */

/**
 * Boot the spine. Flag-gated, additive, idempotent. `keys` = true (all
 * sessions) | string[] (only those keys) | anything falsy (no-op — the
 * caller's own `if (cfg.foreverSpine)` guard is expected to prevent this
 * from even being called when the feature is off, but this is a second,
 * cheap belt-and-suspenders check).
 */
function startSpine({ transcriptsDir: tDir, dataDir, keys, pollMs = 6000, compactAdapter = null } = {}) {
  if (started) return;
  if (!tDir || !dataDir || !keys) return;
  started = true;
  transcriptsDir = tDir;
  dataRoot = dataDir;
  enabledKeys = keys;
  injectedCompactAdapter = compactAdapter;
  try { fs.mkdirSync(dataRoot, { recursive: true }); } catch { /* best-effort */ }
  offsetsFile = path.join(dataRoot, '_spine-offsets.json');
  loadOffsets();
  safeTick(); // ingest whatever already exists on disk now, don't wait a full poll interval
  timer = setInterval(safeTick, pollMs);
  if (timer.unref) timer.unref(); // background maintenance only — never keeps the process alive on its own
  console.log(`[forever-spine] started (poll ${pollMs}ms, keys=${keys === true ? 'ALL' : JSON.stringify(keys)})`);
}

/** Test/ops-only: stop polling and reset module state. bridge.js never calls this. */
function stopSpine() {
  if (timer) { clearInterval(timer); timer = null; }
  started = false;
}

/**
 * Synchronous, cache-first. Returns null if the spine has no data yet for
 * this key (not booted, not enabled for this key, or nothing ingested
 * yet) — callers must treat null as "fall back to the old path," never as
 * an error.
 */
function getBriefing(key, opts = {}) {
  const budgetTokens = opts.budgetTokens || DEFAULT_BUDGET;
  const st = perKey.get(key);
  if (!st) return null;
  if (st.briefingCache && st.briefingCache.budgetTokens === budgetTokens) {
    return st.briefingCache.text || null;
  }
  try {
    return assembleBriefing(st, budgetTokens) || null;
  } catch (err) {
    console.error(`[forever-spine] getBriefing failed for ${key}:`, err && err.message);
    return null;
  }
}

function dirBytes(dir) {
  let total = 0;
  let files;
  try { files = fs.readdirSync(dir); } catch { return 0; }
  for (const f of files) {
    try { total += fs.statSync(path.join(dir, f)).size; } catch { /* skip */ }
  }
  return total;
}

/** Diagnostics: per-key {ingestedSeq, summaries, lastCompact, dirBytes}. */
function spineStatus() {
  const out = {};
  for (const [key, st] of perKey) {
    out[key] = {
      ingestedSeq: st.store.length,
      summaries: st.store.getSummaries().entries.length,
      lastCompact: st.lastCompact,
      dirBytes: dirBytes(st.dir),
    };
  }
  return out;
}

module.exports = { startSpine, stopSpine, getBriefing, spineStatus };
