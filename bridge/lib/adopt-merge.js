'use strict';
// D3 (slice 5): session.adopt's merge decision, pulled out of bridge.js.
//
// The bug: adopting a /beam terminal session onto an EXISTING key rebuilt
// `sessions[key]` from scratch, keeping only `model` off the existing card
// (`msg.model || existing?.model || null`) and silently dropping `provider`,
// `preferred`, `preferredManual`, `fallback`, `effort` back to their
// hardcoded/undefined defaults — a re-beam onto a card already hand-set to
// (say) Grok-home-with-Codex-fallback quietly reset it to whatever
// session.create's defaults are.

const CARRIED_FIELDS = ['provider', 'preferred', 'preferredManual', 'fallback', 'model', 'effort'];

// Build the adopted card. `existing` is the current sessions[key] (or
// undefined for a brand-new key); `incoming` is the fresh fields session.adopt
// always sets (key/name/repo/claudeSessionId/created/lastUsed/archived).
// A carried field is kept from `existing` when present; `msg.model` is the
// one field the caller may still explicitly override (unchanged from before).
function mergeAdopt(existing, incoming, msg = {}) {
  const card = { ...incoming };
  if (existing) {
    for (const f of CARRIED_FIELDS) {
      if (existing[f] !== undefined) card[f] = existing[f];
    }
  }
  // model: an explicit msg.model still wins over the carried-over one (same
  // rule session.adopt already applied before this fix — only widened to
  // also carry the OTHER fields instead of just this one).
  if (msg.model) card.model = msg.model;
  else if (card.model === undefined) card.model = (existing && existing.model) || null;
  return card;
}

module.exports = { mergeAdopt, CARRIED_FIELDS };
