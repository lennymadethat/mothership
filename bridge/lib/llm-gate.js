'use strict';
// llm-gate.js — the ONE door the bridge's paid runners buy through (2026-09-18).
//
// The bridge used to hold vendor API keys (OPENAI / GEMINI / GROQ / OPENROUTER)
// and call the vendors directly. Now every metered call goes through the
// estate's toll booth, fleet/workers/llm-gate ("Workstation-llm-gate"): it holds
// the only vendor keys, leaves a receipt for every call (GET /meter), and dies
// under its kill_paid switch. This machine holds only the gate's own key.
//
// Two locks, both must be open for money to move:
//   1. The bridge's own "Extra usage" switch (provider-policy.json) — the real
//      on/off Lenny sees on the phone. Unchanged by this file.
//   2. The gate's spend grant for app `mothership-bridge`
//      (POST /policy {"spend":{"mothership-bridge":true}}).
//
// URL + key come from env first, then ~/vault-secrets/.env.master by NAME.
// Values are never logged.

const fs = require('fs');
const os = require('os');
const path = require('path');

const APP = 'mothership-bridge';
const ENV_MASTER = path.join(os.homedir(), 'vault-secrets', '.env.master');
const TTL_MS = 5 * 60 * 1000;

let cache = { at: 0, url: null, key: null };

function readEnvMaster(names) {
  const out = {};
  try {
    const raw = fs.readFileSync(ENV_MASTER, 'utf8');
    for (const name of names) {
      const m = raw.match(new RegExp(`^\\s*${name}\\s*=\\s*(.*?)\\s*$`, 'm'));
      if (m) out[name] = m[1].replace(/^["']|["']$/g, '');
    }
  } catch { /* file optional — env may carry the values */ }
  return out;
}

function config() {
  if (cache.url && cache.key && Date.now() - cache.at < TTL_MS) return cache;
  let url = process.env.LLM_GATE_URL || null;
  let key = process.env.LLM_GATE_KEY || null;
  if (!url || !key) {
    const f = readEnvMaster(['LLM_GATE_URL', 'LLM_GATE_KEY']);
    url = url || f.LLM_GATE_URL || null;
    key = key || f.LLM_GATE_KEY || null;
  }
  cache = { at: Date.now(), url: url ? String(url).replace(/\/+$/, '') : null, key };
  return cache;
}

function available() {
  const c = config();
  return !!(c.url && c.key);
}

// POST a JSON body to a gate path. `policy` = the x-gate-policy lane request
// ('paid' for a hand-picked metered helm). Returns { res, text, json }.
async function post(p, body, { policy = null, signal } = {}) {
  const c = config();
  if (!c.url || !c.key) throw new Error('llm-gate: LLM_GATE_URL / LLM_GATE_KEY not found (env, then ~/vault-secrets/.env.master)');
  const headers = { 'content-type': 'application/json', 'x-gate-key': c.key, 'x-gate-app': APP };
  if (policy) headers['x-gate-policy'] = policy;
  const res = await fetch(`${c.url}${p}`, { method: 'POST', headers, body: JSON.stringify(body), signal });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { res, text, json };
}

// One readable error line from a gate refusal. A 403 `denied` means the gate
// spend grant is missing; a 503 `blocked` means kill_paid / kill_all.
function errorOf({ res, text, json }) {
  const msg = (json && (json.error?.message || json.error)) || String(text || '').slice(0, 300) || `HTTP ${res.status}`;
  if (json && json.denied) return `llm-gate refused: ${msg}`;
  if (json && json.blocked) return `llm-gate blocked: ${msg}`;
  return `llm-gate ${res.status}: ${String(msg).slice(0, 300)}`;
}

module.exports = { APP, available, post, errorOf, config };
