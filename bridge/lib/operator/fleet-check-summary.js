'use strict';
// agy spools large tool replies to disk. Its self-check deliberately forbids
// file reads, so give that check a bounded inventory from the actual result.
// Ordinary fleet reads and other helms retain their complete existing shape.
const MAX_BYTES = 4500;
const text = (v, max = 96) => {
  if (typeof v !== 'string') return null;
  let out = '';
  for (const c of v) { if (bytes(out + c) > max) break; out += c; }
  return out;
};
const number = v => Number.isFinite(v) ? v : null;
const bytes = v => Buffer.byteLength(JSON.stringify(v).replace(/<\//g, '<\\/'));
function fleetCheckSummary(result) {
  if (!result || typeof result !== 'object' || result.ok !== true) return result;
  let clipped = false;
  const clip = (v, max) => { const s = text(v, max); if (typeof v === 'string' && s !== v) clipped = true; return s; };
  const peers = Array.isArray(result.peers) ? result.peers : [];
  const cards = Array.isArray(result.cards) ? result.cards : [];
  const unknown = Array.isArray(result.unregistered) ? result.unregistered : [];
  const out = {
    ok: true, status: clip(result.status, 24), reason: clip(result.reason, 160),
    asOf: clip(result.asOf, 40), machineId: clip(result.machineId, 64),
    counts: {}, peers: [], cards: [], unregistered: [], sources: {},
    selfCheckSummary: { maxBytes: MAX_BYTES, omittedPeers: peers.length, omittedCards: cards.length,
      omittedUnregistered: unknown.length, clippedText: false,
      note: 'Bounded inventory for this self-check; omitted rows are counted. Full inventory remains available outside the check.' },
  };
  for (const key of ['peers','busy','waiting','idle','shell','unregistered']) {
    if (Number.isFinite(result.counts?.[key])) out.counts[key] = result.counts[key];
  }
  for (const key of ['agentsJson','registry','procs']) {
    const s = result.sources?.[key];
    if (s && typeof s === 'object') out.sources[key] = { ok: typeof s.ok === 'boolean' ? s.ok : null, error: clip(s.error, 160) };
  }
  function add(list, rows, keys, omitted) {
    for (const row of rows) {
      const r = {};
      if (!row || typeof row !== 'object') continue;
      for (const k of keys) {
        const v = row[k];
        if (typeof v === 'string') r[k] = clip(v);
        else if (typeof v === 'boolean' || v === null) r[k] = v;
        else if (Number.isFinite(v)) r[k] = number(v);
      }
      out[list].push(r);
      out.selfCheckSummary[omitted]--;
      // Reserve space for the seam's fixed operatorShape and MCP data header.
      if (bytes(out) > MAX_BYTES - 256) { out[list].pop(); out.selfCheckSummary[omitted]++; break; }
    }
  }
  add('peers', peers, ['sessionId','name','pid','status'], 'omittedPeers');
  add('cards', cards, ['key','name','provider','busy'], 'omittedCards');
  add('unregistered', unknown, ['pid','ppid'], 'omittedUnregistered');
  out.selfCheckSummary.clippedText = clipped;
  return out;
}
module.exports = { fleetCheckSummary, MAX_BYTES };
