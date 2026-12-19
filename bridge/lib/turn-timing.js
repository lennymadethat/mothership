'use strict';
// Per-turn instrumentation (fresh-eyes #1, bridge 1.9.19).
//
// One record per phone turn, stamped at the six points that matter:
//   t_recv        the bridge received the prompt (or the queue item was created)
//   t_spawn       startRun handed the prompt to a runner
//   t_first_event first runner event of any kind (init/activity/delta/...)
//   t_first_text  first delta carrying visible text
//   t_done        the runner's done event arrived
//   t_sent        the done event was handed to the hub socket
// plus steps / tool_calls where the runner exposes them.
//
// The record is appended to the assistant transcript line (`timing`) and to
// bridge/data/turns.jsonl (one JSON line per turn) so an evening can be
// measured against the audit baseline (Grok p50 199 s, 2.2 turns per part).
//
// Pure module: no bridge state, so it unit-tests in isolation.

const fs = require('fs');

function begin({ tRecv, tSpawn } = {}) {
  const now = Date.now();
  return {
    t_recv: Number.isFinite(tRecv) ? tRecv : now,
    t_spawn: Number.isFinite(tSpawn) ? tSpawn : now,
    t_first_event: null,
    t_first_text: null,
    t_done: null,
    t_sent: null,
    steps: null,
    tool_calls: 0,
  };
}

// Stamp from a runner event. Returns the same object (mutated).
function onEvent(t, ev, now = Date.now()) {
  if (!t || !ev) return t;
  if (t.t_first_event == null) t.t_first_event = now;
  if (ev.kind === 'delta' && t.t_first_text == null && ev.text && String(ev.text).trim()) t.t_first_text = now;
  if (ev.kind === 'tool') t.tool_calls += 1;
  if (ev.kind === 'done') {
    if (t.t_done == null) t.t_done = now;
    if (ev.steps != null && Number.isFinite(Number(ev.steps))) t.steps = Number(ev.steps);
    // Runners that never emit `tool` events (grok/agy) still may list tools.
    if (Array.isArray(ev.tools) && ev.tools.length > t.tool_calls) t.tool_calls = ev.tools.length;
  }
  return t;
}

function markSent(t, now = Date.now()) {
  if (t && t.t_sent == null) t.t_sent = now;
  return t;
}

// Derived durations (ms). null when a stamp is missing.
function derive(t) {
  const d = (a, b) => (a != null && b != null ? Math.max(0, b - a) : null);
  return {
    queued_ms: d(t.t_recv, t.t_spawn),
    to_first_event_ms: d(t.t_spawn, t.t_first_event),
    to_first_text_ms: d(t.t_spawn, t.t_first_text),
    helm_ms: d(t.t_spawn, t.t_done),
    send_ms: d(t.t_done, t.t_sent),
    total_ms: d(t.t_recv, t.t_sent != null ? t.t_sent : t.t_done),
  };
}

// The line written to turns.jsonl.
function record(t, { key, provider, model, runId, part, ok, soft, promptChars, primedChars, textChars, cost, durationMs, error, reprime } = {}) {
  return {
    ts: t.t_done != null ? t.t_done : Date.now(),
    key: key || null,
    provider: provider || null,
    model: model || null,
    runId: runId != null ? runId : null,
    part: part || 1,
    ok: !!ok,
    soft: !!soft,
    reprime: !!reprime,
    prompt_chars: promptChars || 0,
    primed_chars: primedChars || 0,
    text_chars: textChars || 0,
    cost: cost != null ? cost : null,
    runner_duration_ms: durationMs != null ? durationMs : null,
    error: error ? String(error).slice(0, 200) : null,
    t_recv: t.t_recv, t_spawn: t.t_spawn, t_first_event: t.t_first_event,
    t_first_text: t.t_first_text, t_done: t.t_done, t_sent: t.t_sent,
    steps: t.steps, tool_calls: t.tool_calls,
    ...derive(t),
  };
}

// Append one line; never throws (instrumentation must not take a turn down).
function append(file, rec) {
  try { fs.appendFileSync(file, JSON.stringify(rec) + '\n'); return true; }
  catch { return false; }
}

// Phone-side meta text, mirrored in web/js/views/sessions.js finalizeAI.
function metaText(rec) {
  if (!rec) return '';
  const s = (ms) => `${Math.round(ms / 1000)}s`;
  const bits = [];
  if (rec.queued_ms != null && rec.queued_ms >= 1000) bits.push(`queued ${s(rec.queued_ms)}`);
  if (rec.helm_ms != null) bits.push(`helm ${s(rec.helm_ms)}${rec.steps != null ? ` (${rec.steps} steps)` : ''}`);
  return bits.join(' · ');
}

module.exports = { begin, onEvent, markSent, derive, record, append, metaText };
