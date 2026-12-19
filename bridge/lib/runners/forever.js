// forever.js — the Forever Sessions runner. Wires the ESM engine at
// bridge/lib/forever/ (ported from the forever-sessions prototype, see
// bridge/lib/forever/SMOKE.md) into the same run/stop/isBusy/livePids/
// available contract every other runner in bridge/lib/runners/ implements
// (see index.js's header comment for the contract, and grok-cli.js /
// claude.js for the shape this mirrors).
//
// NON-agentic, NON-metered: no tools, no file/vault access, no CLAUDE.md.
// The engine owns its OWN persistent memory — one append-only log per
// session under bridge/data/forever/<sessionKey>/ — instead of relying on
// bridge.js's native --resume / transcript re-prime machinery. Because
// index.js's PROVIDERS.forever entry is `agentic:false`, bridge.js's
// startRun() takes the REST-provider branch: it forces `resume = null` and
// hands us the recent transcript as `history` (see bridge.js
// providerHistory()). We do not use `history` — the engine's own Store is
// the source of truth for a key it has already turned at least once — but a
// key with history in the bridge transcript and NOTHING yet in
// bridge/data/forever/<key>/ (i.e. a session created under another provider
// and switched to `forever`) starts the engine with an empty charter/log.
// That is a known, accepted gap for this inert landing (see the landing
// report) — seeding the engine's store from bridge history on first turn is
// a small, separate follow-up, not required for this runner to be safe to
// register.
//
// Reply lane order (assembled in buildAdapterChain below): claude-sub →
// grok-sub → llm-gate (policy 'sub'). Compaction/digest calls (role
// 'compactor'/'digest', fired by the engine's Compactor — see
// forever/compactor.mjs) use the same order. The local Ollama rung was
// removed 2026-09-18 when Ollama was uninstalled from Workstation.
'use strict';

const path = require('path');

const DATA_ROOT = path.join(__dirname, '..', '..', 'data', 'forever');

// ---- ESM engine loader (bridge.js is CommonJS; the engine is ESM) --------
let enginePromise = null;
function loadEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const [
        { Store },
        { ForeverSession },
        { makeChainAdapter },
        { makeClaudeSubAdapter },
        { makeGrokSubAdapter },
        { makeLlmGateAdapter },
      ] = await Promise.all([
        import('../forever/store.mjs'),
        import('../forever/engine.mjs'),
        import('../forever/adapters/chain.mjs'),
        import('../forever/adapters/claude-sub.mjs'),
        import('../forever/adapters/grok-sub.mjs'),
        import('../forever/adapters/llm-gate.mjs'),
      ]);
      return {
        Store, ForeverSession, makeChainAdapter,
        makeClaudeSubAdapter, makeGrokSubAdapter, makeLlmGateAdapter,
      };
    })();
  }
  return enginePromise;
}

let adapterPromise = null;
function getAdapter() {
  if (!adapterPromise) {
    adapterPromise = loadEngine().then((mods) => {
      const claudeSub = mods.makeClaudeSubAdapter();
      const grokSub = mods.makeGrokSubAdapter();
      const gate = mods.makeLlmGateAdapter({ policy: 'sub' });

      const replyChain = mods.makeChainAdapter([claudeSub, grokSub, gate], { name: 'forever-reply-chain' });
      const compactChain = mods.makeChainAdapter([claudeSub, grokSub, gate], { name: 'forever-compact-chain' });

      return {
        name: 'forever-chain',
        async chat(messages, opts) {
          const role = (opts && opts.role) || 'assistant';
          const chain = (role === 'compactor' || role === 'digest') ? compactChain : replyChain;
          return chain.chat(messages, opts);
        },
      };
    });
  }
  return adapterPromise;
}

// ---- per-key ForeverSession cache (one live engine instance per key) -----
const sessionsByKey = new Map(); // key -> { session, dir }
async function getSession(mods, key) {
  let entry = sessionsByKey.get(key);
  if (entry) return entry;
  const dir = path.join(DATA_ROOT, key);
  const store = new mods.Store(dir);
  const adapter = await getAdapter();
  const session = new mods.ForeverSession({ id: key, dir, adapter, store });
  entry = { session, dir };
  sessionsByKey.set(key, entry);
  return entry;
}

// ---- run/stop/isBusy contract ---------------------------------------------
const runs = new Map(); // key -> { runId, busy, stopped }

function isBusy(key) {
  const r = runs.get(key);
  return !!(r && r.busy);
}
// Every key with a run in flight here (S4: the bridge counts ALL namespaces).
function busyKeys() { const out = []; for (const [k, r] of runs) if (r && r.busy) out.push(k); return out; }

// Best-effort stop: each turn here is one bounded (12k-token-context)
// one-shot completion, not a long-running agentic loop, so there is no
// long-lived child process to reliably own and kill across every lane in
// the chain (unlike claude.js/grok-cli.js, which track a single spawned
// child for the whole run). Marking `stopped` suppresses the eventual
// onEvent so the phone never sees a reply for a turn the user cancelled;
// the underlying spawn (if any) still runs to completion in the background.
// Flagged as a known limitation in the landing report.
function stop(key) {
  const r = runs.get(key);
  if (!r) return false;
  r.stopped = true;
  return true;
}

// No OS process is owned directly by this runner between turns (each
// adapter attempt is its own short-lived spawn) — nothing for the dot map's
// ownership walk to key off between turns.
function livePids() { return new Map(); }

// True if at least one of the CLI/HTTP lanes looks reachable. Mirrors the
// sync-check style grok-cli.js uses (`where grok` + auth.json) — cheap,
// process-spawn-based, no network round-trip.
function available() {
  // ALWAYS false (Lenny, 2026-08-21): every session must be a full BUILDER —
  // a chat-only helm is not a product he wants selectable, no negotiation.
  // This runner's engine + adapters live on as the forever memory SPINE
  // (bridge/lib/forever/spine.js): background compaction + cheap re-prime
  // briefings under the real agentic helms. Selecting 'forever' as a session
  // provider is retired, not the code.
  return false;
}

/**
 * Run one prompt against a session. Same event contract as every other
 * runner: onEvent({kind:'init'|'delta'|'done', ...}). Returns runId
 * immediately (per index.js's documented contract) — the actual turn runs
 * async and reports through onEvent.
 */
function run({ key, prompt, onEvent }) {
  if (runs.has(key) && runs.get(key).busy) throw new Error('session busy');
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const rec = { runId, busy: true, stopped: false };
  runs.set(key, rec);

  // No native session id (this runner is non-agentic — bridge.js's
  // startRun() already forces resume=null for it), no tool/apiKeySource
  // concept. init still fires so the phone's "thinking" state starts.
  onEvent({ kind: 'init', sessionId: null, model: 'forever', apiKeySource: 'none' });
  onEvent({ kind: 'activity', phase: 'starting' });

  (async () => {
    let session;
    try {
      const mods = await loadEngine();
      ({ session } = await getSession(mods, key));
    } catch (err) {
      rec.busy = false;
      if (!rec.stopped) {
        onEvent({ kind: 'done', ok: false, text: '', tools: [], error: `forever: engine failed to load: ${err && err.message}` });
      }
      runs.delete(key);
      return;
    }

    onEvent({ kind: 'activity', phase: 'thinking' });

    let result;
    try {
      result = await session.turn(String(prompt || ''));
    } catch (err) {
      rec.busy = false;
      if (!rec.stopped) {
        onEvent({ kind: 'done', ok: false, text: '', tools: [], error: `forever: ${err && err.message}` });
      }
      runs.delete(key);
      return;
    }

    rec.busy = false;
    if (rec.stopped) { runs.delete(key); return; }

    const { reply, receipt, recallHits } = result;
    onEvent({ kind: 'delta', text: reply });

    // Usage-ledger mapping (see bridge.js logUsage(), which reads
    // ev.usage.input_tokens/cache_creation_input_tokens/cache_read_input_tokens
    // /output_tokens and ev.cost/ev.wrap): the engine's Receipt IS an honest
    // token accounting of exactly what was sent as context this turn — there
    // is no "cache" concept in this engine (no native --resume), so the
    // entire assembled context (frame+hot+warm+recall) maps to input_tokens
    // and the reply maps to output_tokens. cost is 0 — every lane in the
    // default chain is subscription/flat-rate;
    // none of them bill this engine per token.
    const inputTokens = (receipt.frame || 0) + (receipt.hot || 0) + (receipt.warm || 0) + (receipt.recall || 0);
    const outputTokens = Math.max(1, Math.ceil(String(reply || '').length / 4));
    const usage = {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };

    onEvent({
      kind: 'done',
      ok: true,
      sessionId: null,
      cost: 0,
      durationMs: null,
      text: reply,
      tools: [],
      usage,
      // modelUsage feeds bridge/lib/ctx-meter.js windowLimit(): naming the
      // engine's own ceiling as the context window means the phone's context
      // meter reads the TRUE fact about this provider — it is flat by
      // design, so the meter should read low and flat forever, never
      // triggering bridge.js's rollover/re-prime machinery (which this
      // engine has no use for — it never re-primes, it recomputes).
      modelUsage: { forever: { inputTokens, cacheReadInputTokens: 0, contextWindow: (session.config && session.config.ceiling) || 12000 } },
      receipt,
      recallHits: (recallHits || []).length,
    });
    runs.delete(key);
  })();

  return runId;
}

module.exports = { run, stop, isBusy, busyKeys, livePids, available };
