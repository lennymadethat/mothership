'use strict';
// Bridge-owned cards are readable on every helm, independently of Claude's
// registry. Stable card ids never become native process identities.
const LABEL = 'bridge card transcript';
const MAX_LINES = 200;
const CARD_PREFIX = 'card:';
const stamp = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : Date.parse(value) || null;

const safeOwned = (fn, key) => { try { return fn(key); } catch { return false; } };

function createCardReader({ sessions, busy, readTranscript, machineId, now = Date.now, carlOwned = null }) {
  function history(key, limit) {
    const rows = readTranscript(key, limit + 1);
    if (!Array.isArray(rows)) throw new Error('card transcript unread');
    return rows.map(r => ({ role: r.role || 'system', text: typeof r.text === 'string' ? r.text : '', ts: stamp(r.ts),
      ...(r.provider ? { provider: r.provider } : {}), ...(r.model ? { model: r.model } : {}),
      ...(r.ok === false ? { ok: false, error: typeof r.error === 'string' ? r.error : 'no reason given' } : {}) }));
  }
  function row(s, light = false) {
    let lastMessage = null, lastMessageError = null, lastTurnRole = null;
    if (!light) {
      try {
        const turns = history(s.key, 20).filter(r => ['user', 'assistant'].includes(r.role));
        lastTurnRole = turns.at(-1)?.role || null;
        const last = turns.filter(r => r.role === 'assistant').at(-1);
        if (last) lastMessage = { ...last, text: last.text.length > 600 ? last.text.slice(0, 600) + '…' : last.text, truncated: last.text.length > 600, source: 'card-transcript' };
        if (turns.at(-1)?.ok === false) {
          lastMessage = null;
          lastMessageError = `Last run failed: ${turns.at(-1).error}`;
          lastTurnRole = 'error';
        }
      } catch (e) { lastMessageError = e.message; }
    }
    const isBusy = !!busy(s.key), at = isBusy ? stamp(s.lastUsed) : lastMessage?.ts || stamp(s.lastUsed);
    return { key: s.key, sessionId: CARD_PREFIX + s.key, nativeSessionId: s.claudeSessionId || null,
      short: s.key, name: s.name || s.key, kind: 'card', owner: 'bridge', ownerBasis: 'bridge-owned card', machineId,
      ...(s.badge ? { badge: String(s.badge).slice(0, 8), agent: s.agent || null } : {}),
      provider: s.provider || null, model: s.model || null, effort: s.effort || null, cwd: s.repo || null, pid: null,
      ...(typeof carlOwned === 'function' ? { spawnedByCarl: !!safeOwned(carlOwned, s.key) } : {}),
      busy: isBusy, status: isBusy ? 'busy' : 'idle', statusAgeS: at ? Math.max(0, (now() - at) / 1000) : null,
      lastUsed: s.lastUsed || null, lastMessage, lastMessageError, lastTurnRole };
  }
  function list({ light = false } = {}) {
    return sessions().filter(s => s && s.key && !s.archived).map(s => row(s, light));
  }
  function peek({ key, lines = 40 } = {}) {
    const s = sessions().find(s => s && s.key === key && !s.archived);
    if (!s) return { ok: false, status: 'refused', reason: `unknown card ${key}` };
    const limit = Math.max(1, Math.min(MAX_LINES, Math.floor(Number(lines) || 40)));
    const { status: sessionStatus, ...head } = row(s, true);
    try {
      const turns = history(key, limit), shown = turns.slice(-limit);
      const latest = shown.filter(r => ['user', 'assistant'].includes(r.role)).at(-1);
      const failed = latest?.ok === false;
      return { ok: true, status: 'done', reason: null, ...head, sessionStatus, asOf: now(),
        tail: { label: LABEL, lines: shown, parsed: turns.length, total: null, hasMore: turns.length > limit },
        lastMessage: failed ? null : shown.filter(r => r.role === 'assistant').at(-1) || null,
        lastMessageError: failed ? `Last run failed: ${latest.error}` : null,
        lastTurnRole: failed ? 'error' : latest?.role || null,
        events: [], eventsNote: 'Bridge-owned card: status and replies come from its runner and transcript.' };
    } catch (e) { return { ok: false, status: 'error', reason: `card transcript unread: ${e.message}`, ...head, sessionStatus, asOf: now() }; }
  }
  return { list, peek };
}
module.exports = { createCardReader, LABEL, CARD_PREFIX, MAX_LINES };
