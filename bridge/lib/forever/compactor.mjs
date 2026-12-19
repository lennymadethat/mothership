// compactor.mjs — the summary ladder.
// Segment = 12 turns. On segment completion, the adapter (role:'compactor')
// produces a <=250-token extractive summary + optional PIN: lines. Every 10
// level-N summaries roll up into one level-(N+1) meta-summary, and the rule
// recurses indefinitely (10 level-2s -> one level-3, etc.) -- this is what
// keeps WARM's actual footprint bounded forever: rolled-up entries are marked
// `superseded` and dropped from the WARM candidate pool (they stay indexed in
// RECALL, so specific old detail is still reachable on demand, just not
// carried by default). Without this, a ladder that only ever appends would
// just be a pile that grows until the hard token cap truncates it.
// Charter promotion: PIN: lines (and session.pin()) land in charter.json,
// deduped, capped at 800 tok; when the cap is exceeded the oldest
// NOT-user-pinned entries are evicted back down into the ladder (demoted,
// never discarded).
//
// Ported byte-for-byte from the forever-sessions prototype.
import { estimate, truncateToTokens } from './budget.mjs';

const PIN_RE = /^PIN:\s*(.+)$/;

function extractPins(text) {
  const pins = [];
  const rest = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(PIN_RE);
    if (m) pins.push(m[1].trim());
    else if (line.trim()) rest.push(line.trim());
  }
  return { summary: rest.join(' ').trim() || String(text).trim(), pins };
}

/** Add a durable fact to charter.json, deduped, evicting to stay under cap. */
export function promoteToCharter(store, text, { pinnedByUser, cap }) {
  const charter = store.getCharter();
  if (charter.entries.some((e) => e.text === text)) return;
  charter.entries.push({ text, pinnedByUser, addedAt: new Date().toISOString() });

  let total = charter.entries.reduce((s, e) => s + estimate(e.text), 0);
  const demoted = [];
  let i = 0;
  while (total > cap && i < charter.entries.length) {
    const e = charter.entries[i];
    if (!e.pinnedByUser) {
      charter.entries.splice(i, 1);
      demoted.push(e);
      total -= estimate(e.text);
      continue; // list shrank under us; re-check same index
    }
    i += 1;
  }
  store.putCharter(charter);

  if (demoted.length) {
    const summaries = store.getSummaries();
    for (const e of demoted) {
      summaries.entries.push({ level: 1, coversSeq: [-1, -1], text: `(demoted from charter) ${e.text}`, superseded: false });
    }
    store.putSummaries(summaries);
  }
}

export class Compactor {
  constructor({ store, adapter, recall, config }) {
    this.store = store;
    this.adapter = adapter;
    this.recall = recall;
    this.config = config;
  }

  /** Called after every turn; a no-op unless turnCount lands on a segment boundary. */
  async maybeCompact(turnCount, assistantSeq) {
    const { segmentSize } = this.config;
    if (turnCount % segmentSize !== 0) return null;
    const toSeq = assistantSeq;
    const fromSeq = toSeq - segmentSize * 2 + 1;
    return this._compactRange(fromSeq, toSeq);
  }

  /** Force-compact a trailing partial segment (used by wrapUp()). */
  async compactPartial(fromSeq, toSeq) {
    if (toSeq < fromSeq) return null;
    return this._compactRange(fromSeq, toSeq);
  }

  async _compactRange(fromSeq, toSeq) {
    const events = this.store.readRange(fromSeq, toSeq); // bounded: <= segmentSize*2 events
    if (!events.length) return null;
    const messages = events.map((e) => ({ role: e.role, text: e.text }));
    const { text } = await this.adapter.chat(messages, { role: 'compactor' });
    const { summary, pins } = extractPins(text);
    const capped = truncateToTokens(summary, this.config.summaryBudget);
    const lastTs = events[events.length - 1].ts;

    const summaries = this.store.getSummaries();
    summaries.entries.push({ level: 1, coversSeq: [fromSeq, toSeq], text: capped, superseded: false });
    this.recall.index(`L1:${fromSeq}-${toSeq}`, capped, lastTs, `turns ${fromSeq}-${toSeq}, summarized`);

    await this._maybeRollup(summaries, 1, lastTs);
    this.store.putSummaries(summaries);

    for (const p of pins) {
      promoteToCharter(this.store, p, { pinnedByUser: false, cap: this.config.charterCap });
    }
    return { fromSeq, toSeq, pins: pins.length };
  }

  /** Recursively roll up `promoteEvery` active entries at `level` into one entry at level+1. */
  async _maybeRollup(summaries, level, ts) {
    const active = summaries.entries.filter((e) => e.level === level && !e.superseded);
    if (active.length < this.config.promoteEvery) return;

    const batch = active.slice(0, this.config.promoteEvery); // oldest-first FIFO rollup
    for (const e of batch) e.superseded = true;

    const metaMessages = batch.map((s) => ({ role: 'compactor', text: s.text }));
    const { text: metaText } = await this.adapter.chat(metaMessages, { role: 'compactor' });
    // Rollups only compress; PIN: markers are NOT re-mined here -- charter
    // facts are promoted once, at the raw-turn (level-1) pass, so re-scanning
    // an already-extractive summary can't re-capture the same fact twice.
    // Each level compresses harder than the last (budget halves per level,
    // floor 30 tok) -- a summary-of-summaries should get terser, not just
    // re-hit the same 250-token ceiling every time. This is what keeps the
    // ladder's total footprint from drifting up forever as more high-level
    // entries accumulate (they never get re-compressed again within this
    // demo's 600 turns -- level-3 rollup needs 1200).
    const { summary: metaSummary } = extractPins(metaText);
    const levelBudget = Math.max(20, Math.round(this.config.summaryBudget / 2 ** (level + 2)));
    const metaCapped = truncateToTokens(metaSummary, levelBudget);
    const coversSeq = [batch[0].coversSeq[0], batch[batch.length - 1].coversSeq[1]];
    const metaEntry = { level: level + 1, coversSeq, text: metaCapped, superseded: false };
    summaries.entries.push(metaEntry);
    this.recall.index(`L${level + 1}:${coversSeq[0]}-${coversSeq[1]}`, metaCapped, ts, `turns ${coversSeq[0]}-${coversSeq[1]}, L${level + 1} summarized`);

    await this._maybeRollup(summaries, level + 1, ts); // ladder recurses
  }
}
