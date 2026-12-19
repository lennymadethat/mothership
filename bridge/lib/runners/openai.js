const { stampRunId } = require('../spawn-cli'); // v1.9.19: events carry their runId
// OpenAI REST runner — a hand-picked, METERED helm. Since 2026-09-18 it buys
// through the llm-gate (lib/llm-gate.js), never with a key on this machine:
// POST <gate>/v1/chat/completions with x-gate-policy: paid. The gate answers
// in one JSON body (it does not stream), so the whole reply arrives as a
// single delta. Groq and OpenRouter were retired the same day. Events are the
// same {kind:'init'|'delta'|'done'} the Claude runner emits.
//
// This is a CONVERSATION runner, not an agent: no tool/file/vault access. The
// bridge hands it the recent transcript as `history` so it stays in context
// and can take the helm mid-session when Claude is exhausted.

const runs = new Map(); // key -> AbortController
const models = require('../openai-models');
const gate = require('../llm-gate');

function isBusy(key) { return runs.has(key); }
// Every key with a live run here (S4: the bridge counts ALL namespaces).
function busyKeys() { return [...runs.keys()]; }
function stop(key) {
  const ac = runs.get(key);
  if (!ac) return false;
  try { ac.abort(); } catch {}
  runs.delete(key);
  return true;
}

const SYSTEM = (label) =>
  `You are ${label}, acting as a fallback co-pilot inside Lenny's "Mothership" phone hub. `
  + `You have just taken over an ongoing conversation from another AI. Continue it seamlessly — `
  + `do NOT reintroduce yourself, greet, or recap. In this mode you do NOT have file, shell, or `
  + `vault tool access; answer from the conversation provided. Be direct and concise; Lenny uses `
  + `voice input, so ignore typos. Give options with an explicit recommendation and honest pushback.`;

// Don't carry a Claude model name (opus/sonnet/haiku/fable) into another
// provider — fall back to that provider's default when the session's model
// isn't one this provider would recognize.
function pickModel(model, cfg) {
  if (model && !/claude|opus|sonnet|haiku|fable|gemini|grok|llama|gpt/i.test(model)) return model;
  if (model && new RegExp(cfg.defaultModel.split(/[-/]/)[0], 'i').test(model)) return model;
  return cfg.defaultModel;
}

function buildMessages({ history, prompt, label }) {
  const msgs = [{ role: 'system', content: SYSTEM(label) }];
  for (const t of history || []) {
    if (!t || !t.text) continue;
    msgs.push({ role: t.role === 'assistant' ? 'assistant' : 'user', content: String(t.text) });
  }
  // The bridge appends the current user turn to the transcript before the run,
  // so it may already be the tail of `history` — only add it if it isn't.
  const last = msgs[msgs.length - 1];
  if (!(last && last.role === 'user' && last.content === prompt)) {
    msgs.push({ role: 'user', content: prompt });
  }
  return msgs;
}

function run({ key, prompt, model, effort, history, onEvent, providerCfg, provider }) {
  if (runs.has(key)) throw new Error('session busy');
  const cfg = providerCfg || {};
  const label = ({ openai: 'GPT' })[provider] || 'a fallback model';
  if (!gate.available()) throw new Error(`${provider}: llm-gate not configured (LLM_GATE_URL / LLM_GATE_KEY in ~/vault-secrets/.env.master)`);

  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  onEvent = stampRunId(onEvent, runId); // every event names its run (v1.9.19)
  const selected = provider === 'openai' ? models.selection(provider, model, effort, cfg.defaultModel) : null;
  const mdl = selected?.model || pickModel(model, cfg);
  const ac = new AbortController();
  runs.set(key, ac);
  const started = Date.now();

  onEvent({ kind: 'init', sessionId: runId, model: mdl });

  const body = {
    model: mdl,
    messages: buildMessages({ history, prompt, label }),
  };
  if (selected?.effort) body.reasoning_effort = selected.effort;

  (async () => {
    let text = '';
    let usage = null;
    try {
      const out = await gate.post('/v1/chat/completions', body, { policy: 'paid', signal: ac.signal });
      if (!out.res.ok) throw new Error(gate.errorOf(out));
      const j = out.json || {};
      usage = j.usage || null;
      text = String(j.choices?.[0]?.message?.content || '');
      // The gate names the lane that actually answered. A hand-picked GPT turn
      // answered by the subscription lane (no spend grant, or kill_paid set)
      // must say so, not pass itself off as GPT.
      const route = out.res.headers.get('x-gate-route') || '';
      if (route && route !== 'paid') {
        text = `_(llm-gate served this on the ${route} lane, not OpenAI — check the gate's spend grant / kill_paid)_\n\n${text}`;
      }
      if (text) onEvent({ kind: 'delta', text });
      runs.delete(key);
      const u = usage || {};
      onEvent({
        // One chat-completion call per turn — no agentic loop — so
        // prompt_tokens IS the context size, not a sum over calls.
        // cached_tokens is a SUBSET of prompt_tokens in the OpenAI API and is
        // deliberately not surfaced as an additive cache field.
        fillIsExact: true, usageDialect: 'openai', apiCalls: 1,
        kind: 'done', ok: true, sessionId: runId, text, tools: [],
        cost: null, durationMs: Date.now() - started,
        usage: { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0 },
        modelUsage: { [mdl]: { inputTokens: u.prompt_tokens || 0, cacheReadInputTokens: 0, contextWindow: selected?.contextWindow || cfg.ctx || 128000 } },
      });
    } catch (err) {
      runs.delete(key);
      const aborted = err.name === 'AbortError';
      onEvent({
        kind: 'done', ok: false, sessionId: runId, text, tools: [],
        durationMs: Date.now() - started,
        error: aborted ? 'stopped' : `${provider} error: ${err.message}`,
      });
    }
  })();

  return runId;
}

module.exports = { run, stop, isBusy, busyKeys, version: () => null };
