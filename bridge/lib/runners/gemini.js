const { stampRunId } = require('../spawn-cli'); // v1.9.19: events carry their runId
const gate = require('../llm-gate');
// Google Gemini REST runner — a hand-picked, METERED helm. Conversation runner
// (no tool/file/vault access) — the bridge supplies `history`.
//
// Since 2026-09-18 it buys through the llm-gate (lib/llm-gate.js), never with
// a key on this machine: POST <gate>/v1beta/models/<model>:generateContent,
// the gate's Gemini passthrough (receipted, dead under kill_paid, and refused
// unless app `mothership-bridge` holds the gate's spend grant). The gate's
// passthrough is non-streaming, so the whole reply arrives as one delta.
//
// This replaced the key-funded Gemini CLI as the `gemini` provider's runner:
// that CLI needed GEMINI_API_KEY in the bridge's own env, which the bridge no
// longer holds. Flat-rate agentic Gemini stays on Antigravity (agy-cli.js).

const runs = new Map(); // key -> AbortController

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

const SYSTEM =
  'You are Gemini, acting as a fallback co-pilot inside Lenny\'s "Mothership" phone hub. You have '
  + 'just taken over an ongoing conversation from another AI. Continue it seamlessly — do NOT '
  + 'reintroduce yourself, greet, or recap. In this mode you do NOT have file, shell, or vault tool '
  + 'access; answer from the conversation provided. Be direct and concise; Lenny uses voice input, '
  + 'so ignore typos. Give options with an explicit recommendation and honest pushback.';

function pickModel(model, cfg) {
  if (model && /^gemini[\w.-]*$/i.test(model)) return model;
  return cfg.defaultModel;
}

function buildContents({ history, prompt }) {
  const contents = [];
  for (const t of history || []) {
    if (!t || !t.text) continue;
    contents.push({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(t.text) }] });
  }
  const last = contents[contents.length - 1];
  if (!(last && last.role === 'user' && last.parts[0]?.text === prompt)) {
    contents.push({ role: 'user', parts: [{ text: prompt }] });
  }
  return contents;
}

function available() { return gate.available(); }

function run({ key, prompt, model, history, onEvent, providerCfg, maxOutputTokens }) {
  if (runs.has(key)) throw new Error('session busy');
  const cfg = providerCfg || {};
  if (!gate.available()) throw new Error('gemini: llm-gate not configured (LLM_GATE_URL / LLM_GATE_KEY in ~/vault-secrets/.env.master)');

  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  onEvent = stampRunId(onEvent, runId); // every event names its run (v1.9.19)
  const mdl = pickModel(model, cfg);
  const ac = new AbortController();
  runs.set(key, ac);
  const started = Date.now();

  onEvent({ kind: 'init', sessionId: runId, model: mdl });

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: buildContents({ history, prompt }),
  };
  if (maxOutputTokens) body.generationConfig = { maxOutputTokens };

  (async () => {
    let text = '';
    try {
      const out = await gate.post(`/v1beta/models/${encodeURIComponent(mdl)}:generateContent`, body, { signal: ac.signal });
      if (!out.res.ok) throw new Error(gate.errorOf(out));
      const j = out.json || {};
      for (const p of j.candidates?.[0]?.content?.parts || []) if (p.text && !p.thought) text += p.text;
      if (text) onEvent({ kind: 'delta', text });
      runs.delete(key);
      const u = j.usageMetadata || {};
      onEvent({
        // One generateContent call per turn — no agentic loop — so
        // promptTokenCount IS the context size. cachedContentTokenCount is a
        // SUBSET of it and must never be added on top.
        fillIsExact: true, usageDialect: 'gemini', apiCalls: 1,
        kind: 'done', ok: true, sessionId: runId, text, tools: [],
        cost: null, durationMs: Date.now() - started,
        usage: { input_tokens: u.promptTokenCount || 0, output_tokens: u.candidatesTokenCount || 0 },
        modelUsage: { [mdl]: { inputTokens: u.promptTokenCount || 0, cacheReadInputTokens: 0, contextWindow: cfg.ctx || 1048576 } },
      });
    } catch (err) {
      runs.delete(key);
      const aborted = err.name === 'AbortError';
      onEvent({
        kind: 'done', ok: false, sessionId: runId, text, tools: [],
        durationMs: Date.now() - started,
        error: aborted ? 'stopped' : `gemini error: ${err.message}`,
      });
    }
  })();

  return runId;
}

module.exports = { run, stop, isBusy, busyKeys, available, version: () => null };
