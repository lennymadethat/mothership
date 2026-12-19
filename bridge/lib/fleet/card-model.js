'use strict';
// card.model (2026-10-22): change a bridge card's brain, model and effort
// mid-life — the same call the phone's model picker makes
// (session.setprovider), so the Board and CARL change a card the same way.
// The verb row (lib/operator/verbs.js) decides WHO may (CARL: only a card he
// spawned); this module decides WHAT is allowed:
//   - never mid-turn (a busy card is refused; the change applies from its
//     next turn);
//   - effort: Claude takes low | medium | high; Codex and GPT take their own
//     reasoning levels (the bridge's setprovider checks those); every other
//     brain has no effort setting and is refused by name;
//   - a model the brain does not offer is dropped by setprovider: answered
//     partial, never as a success;
//   - leaving effort out keeps the card's effort on the same brain (setprovider
//     would otherwise clear it), and a brain switch without a model takes that
//     brain's default model.
// Every call is one row in the action log.

const CLAUDE_EFFORTS = /^(low|medium|high)$/;
const EFFORT_BRAINS = new Set(['anthropic', 'codex', 'openai']);

function createCardModel({ getCard, isBusy, providers, setProvider, defaultProvider, oplog = null, machineId = null } = {}) {
  return async function setCardModel({ key, model, provider, effort, caller } = {}) {
    const s = typeof getCard === 'function' ? getCard(key) : null;
    if (!s || s.archived) return { ok: false, status: 'refused', reason: `unknown card ${key}`, key };
    if (isBusy(key)) return { ok: false, status: 'busy', reason: `card ${key} is mid-turn — change its model when the turn ends`, key };
    const cur = s.provider || defaultProvider;
    const p = provider ? String(provider).trim().toLowerCase() : cur;
    if (!providers || !providers[p]) return { ok: false, status: 'refused', reason: `unknown provider ${p}`, key };
    const eff = effort === undefined ? (p === cur ? s.effort || null : null) : (effort ? String(effort).trim().toLowerCase() : null);
    if (eff && p === 'anthropic' && !CLAUDE_EFFORTS.test(eff)) return { ok: false, status: 'refused', reason: `effort ${eff}: Claude takes low, medium or high`, key };
    if (eff && !EFFORT_BRAINS.has(p)) return { ok: false, status: 'refused', reason: `${p} has no effort setting (only Claude, Codex and GPT do)`, key };
    const m = model === undefined ? (p === cur ? undefined : null) : (model ? String(model).trim() : null);
    let r;
    try { r = await setProvider({ key, provider: p, ...(m !== undefined ? { model: m } : {}), effort: eff }); } catch (e) { r = { error: e && e.message ? e.message : String(e) }; }
    r = r && typeof r === 'object' ? r : { error: 'no answer' };
    const out = r.error
      ? { ok: false, status: 'refused', reason: `card.model: ${r.error}`, key }
      : (m && !r.model)
        ? { ok: false, status: 'partial', reason: `${m} is not on ${p}'s menu, so the card kept ${p}'s default model`, key, provider: r.provider || p, model: null, effort: r.effort || null }
        : { ok: true, status: 'done', reason: null, key, provider: r.provider || p, model: r.model || null, effort: r.effort || null, appliesFrom: 'its next turn' };
    if (oplog && typeof oplog.record === 'function') {
      try { oplog.record({ verb: 'card.model', caller: caller || 'phone', machineId, args: { key, provider: p, model: m === undefined ? null : m, effort: eff } }, out); } catch { /* the change stands */ }
    }
    return out;
  };
}

module.exports = { createCardModel };
