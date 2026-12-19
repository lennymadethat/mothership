// llm-gate.mjs — production adapter for Lenny's llm-gate worker (the real
// worker at C:\Users\operator\Documents\fleet\workers\llm-gate — read-only
// reference, not part of this repo). This is NOT the prototype's placeholder
// shape ({policy,role,messages} to a bespoke /v1/chat) — the real gate speaks
// vendor wire formats so migrating a caller is "a URL and a header, not a
// rewrite" (its own header comment). We speak POST /v1/messages, the
// Anthropic Messages API shape in and out, auth via `x-gate-key` +
// `x-gate-app` (see fleet/workers/llm-gate/src/index.js gateOk()).
//
// Policy ('sub' vs 'paid' vs 'local') is NOT a body field on the real gate —
// it is resolved server-side per `x-gate-app` via policyFor() (fleet's
// policy.js), defaulting to DEFAULT_POLICY (env-configured on the gate;
// per vault memory 2026-08-20 this was moved from 'local' to 'sub'). The
// `policy` constructor option here is therefore advisory only until an
// operator runs `POST /policy {"apps":{"<app>":"sub"}}` against the gate —
// documented so a future caller isn't surprised the option is a no-op today.
// We never send tools/response_format, so route.js's `structured` escalation
// to a paid vendor can never fire from this adapter — the sub lane is safe
// by construction, not just by policy default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WallError } from './errors.mjs';
import { flattenMessages, roleInstruction } from './prompt-shape.mjs';

const ENV_MASTER = path.join(os.homedir(), 'vault-secrets', '.env.master');
function readEnvMaster(key) {
  try {
    const raw = fs.readFileSync(ENV_MASTER, 'utf8');
    const m = raw.match(new RegExp(`^${key}=(.*)$`, 'm'));
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

export function makeLlmGateAdapter({
  gateUrl = process.env.LLM_GATE_URL || readEnvMaster('LLM_GATE_URL'),
  gateKey = process.env.LLM_GATE_KEY || readEnvMaster('LLM_GATE_KEY'),
  app = 'mothership-forever',
  policy = 'sub', // advisory — see header comment; the gate decides server-side
  model = 'sonnet',
  fetchImpl = fetch,
  timeoutMs = 120_000,
} = {}) {
  return {
    name: `llm-gate:${app}:${policy}`,
    available() { return !!(gateUrl && gateKey); },
    async chat(messages, opts = {}) {
      if (!gateUrl || !gateKey) throw new Error('llm-gate: LLM_GATE_URL / LLM_GATE_KEY not configured (checked env then ~/vault-secrets/.env.master)');
      const role = (opts && opts.role) || 'assistant';
      const system = roleInstruction(role);
      const prompt = flattenMessages(messages);
      const url = `${String(gateUrl).replace(/\/+$/, '')}/v1/messages`;

      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gate-key': gateKey,
          'x-gate-app': app,
        },
        body: JSON.stringify({
          model,
          system,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: opts.maxTokens || 1024,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const raw = await res.text();
      let json = null;
      try { json = JSON.parse(raw); } catch { /* non-JSON error body */ }

      if (!res.ok) {
        const msg = (json && json.error) || raw || `HTTP ${res.status}`;
        // The gate answers a kill-switch / offline-subscription-lane refusal
        // with 503 + {error, blocked:true} (route.js Blocked class) — that is
        // this engine's "out of runway on this lane" signal, same family as a
        // vendor's own quota wall.
        if (res.status === 503 || (json && json.blocked) || /kill switch|blocked|not configured|is down/i.test(String(msg))) {
          throw new WallError(`llm-gate: ${String(msg).slice(0, 300)}`);
        }
        throw new Error(`llm-gate ${res.status}: ${String(msg).slice(0, 300)}`);
      }

      const text = ((json && json.content) || []).map((b) => b.text || '').join('');
      const usage = json && json.usage
        ? { promptTokens: json.usage.input_tokens, completionTokens: json.usage.output_tokens }
        : undefined;
      return { text, usage };
    },
  };
}
