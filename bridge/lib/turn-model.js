'use strict';
// Which model a turn actually runs on (v1.9.28, 2026-09-23).
//
// The ledger showed "opus-5" stamped on 56 Grok and Antigravity turns: every
// phone send carried localStorage ms_model (the Settings "default Claude
// model") and startRun ran `model || s.model`, so Settings overrode the card
// on every message. A Claude id on a Codex card also threw "model unavailable
// in current catalog" before the run began.
//
// Rule: the CARD's model is the truth. A per-turn request is honoured only
// when the caller says it is explicit (a schedule, a template) AND it fits
// the helm. A model that belongs to another brain is ignored, never sent.
const { canonicalClaudeModel } = require('./turn-errors');

function modelFamily(model) {
  const m = String(model || '').trim();
  if (!m) return null;
  // Antigravity uses DISPLAY names with a space and a bracketed level:
  // "Gemini 3.7 Flash (High)", "Claude Opus 4.6 (Thinking)", "GPT-OSS 120B (Medium)".
  // Checked first so "GPT-OSS …" does not read as a Codex slug.
  if (/\s/.test(m) && /\((high|medium|low|thinking)\)$/i.test(m)) return 'antigravity';
  if (/^gemini-.*-(high|medium|low|thinking)$/i.test(m)) return 'antigravity';
  // Antigravity's own Claude / GPT-OSS ids (`agy models`): claude-sonnet-5-5-medium, gpt-oss-120b-medium.
  // Native Claude ids never end in an effort level, so they stay 'anthropic'.
  if (/^(claude-(opus|sonnet|haiku)-[0-9-]+|gpt-oss-[0-9a-z]+)-(high|medium|low)$/i.test(m)) return 'antigravity';
  if (/^opencode\//i.test(m)) return 'opencode';
  if (/^muse-[a-z0-9._-]+$/i.test(m)) return 'muse';
  if (/^grok/i.test(m)) return 'grok';
  if (/^(gpt-|o[0-9]|codex)/i.test(m)) return 'gpt';
  if (/^claude-/i.test(m) || /^(opus|sonnet|haiku|fable)(-[0-9.]+)?(\[1m\])?$/i.test(m)) return 'anthropic';
  if (/^gemini-/i.test(m)) return 'gemini';
  return null;
}

const FAMILY_FOR_PROVIDER = {
  anthropic: 'anthropic',
  anthropiccredits: 'anthropic',
  codex: 'gpt',
  openai: 'gpt',
  grok: 'grok',
  muse: 'muse',
  antigravity: 'antigravity',
  opencode: 'opencode',
  gemini: 'gemini',
};

function fitsProvider(model, provider) {
  if (!model) return false;
  const want = FAMILY_FOR_PROVIDER[provider];
  if (!want) return false;
  return modelFamily(model) === want;
}

function normalize(model, provider) {
  if (!model) return null;
  const m = String(model).trim();
  if (!m) return null;
  return (provider === 'anthropic' || provider === 'anthropiccredits') ? canonicalClaudeModel(m) : m;
}

// { provider, cardModel, requestedModel, explicit } →
//   { model, source: 'card' | 'request' | 'default', ignored?: string }
function resolveTurnModel({ provider, cardModel, requestedModel, explicit } = {}) {
  const card = normalize(cardModel, provider);
  if (card && fitsProvider(card, provider)) {
    return { model: card, source: 'card' };
  }
  const req = normalize(requestedModel, provider);
  if (explicit && req && fitsProvider(req, provider)) {
    return { model: req, source: 'request', ignored: card || undefined };
  }
  const ignored = card || (req && !explicit ? req : null) || (req && !fitsProvider(req, provider) ? req : null);
  return { model: null, source: 'default', ignored: ignored || undefined };
}

module.exports = { modelFamily, fitsProvider, resolveTurnModel, FAMILY_FOR_PROVIDER };
