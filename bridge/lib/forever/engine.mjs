// engine.mjs — ForeverSession. A session is a database, not a transcript:
// every turn assembles a fresh working context under a hard token ceiling
// from four layers (FRAME/HOT/WARM/RECALL). The transcript is never replayed.
//
// Ported byte-for-byte from the forever-sessions prototype into the
// Mothership bridge. See bridge/lib/runners/forever.js for the runner that
// wires this to bridge.js's run/stop/isBusy contract, and
// bridge/lib/forever/adapters/ for the production LLM adapters.
import { estimate, makeReceipt, writeReceipt, truncateToTokens } from './budget.mjs';
import { Compactor, promoteToCharter } from './compactor.mjs';
import { Recall } from './recall.mjs';

const DEFAULTS = {
  ceiling: 12000,
  frameBudget: 1000,
  hotBudget: 6000,
  warmBudget: 3000,
  recallBudget: 2000,
  hotWindowCap: 60, // constant cap on events fetched for HOT trimming (bounds disk reads)
  segmentSize: 12, // turns per segment
  promoteEvery: 10, // level-1 summaries per level-2 meta-summary
  summaryBudget: 250,
  charterCap: 800,
  systemPrompt: 'You are a helpful assistant inside a persistent, never-ending session.',
};

export class ForeverSession {
  constructor({ id, dir, adapter, store, config = {} }) {
    this.id = id;
    this.dir = dir;
    this.adapter = adapter;
    this.config = { ...DEFAULTS, ...config };
    this.store = store; // caller-supplied Store instance (keeps demo in control of the dir)
    this.recall = new Recall();
    this.compactor = new Compactor({ store: this.store, adapter, recall: this.recall, config: this.config });
    this.turnCount = Math.floor(this.store.length / 2);
    this._pendingCompaction = Promise.resolve();
    this.debug = { lastBuildReads: 0 }; // telemetry only, not part of the Receipt contract
    this._reindexExisting();
  }

  _reindexExisting() {
    const events = this.store.readRange(1, Infinity);
    for (const e of events) this.recall.index(e.seq, e.text, e.ts, `turn ${e.seq}`);
    const summaries = this.store.getSummaries();
    for (const s of summaries.entries) {
      const label = s.level === 1 ? `turns ${s.coversSeq[0]}-${s.coversSeq[1]}, summarized` : `turns ${s.coversSeq[0]}-${s.coversSeq[1]}, L${s.level} summarized`;
      this.recall.index(`L${s.level}:${s.coversSeq[0]}-${s.coversSeq[1]}`, s.text, '', label);
    }
  }

  /** Explicit user-driven durable fact ("remember this forever"). */
  pin(text) {
    promoteToCharter(this.store, text, { pinnedByUser: true, cap: this.config.charterCap });
  }

  buildContext(currentUserText) {
    const readsBefore = this.store.stats.logEventsRead;

    const charter = this.store.getCharter();
    let frameText = this.config.systemPrompt;
    if (charter.entries.length) {
      frameText += '\n' + charter.entries.map((e) => `- ${e.text}`).join('\n');
    }
    frameText = truncateToTokens(frameText, this.config.frameBudget);
    const frame = estimate(frameText);

    const hot = this._buildHot();
    const warm = this._buildWarm();

    const excluded = new Set(hot.usedSeqs);
    const recallHits = this.recall.search(currentUserText, this.config.recallBudget, excluded);
    const recallText = recallHits.map((r) => r.text).join('\n');
    const recallTok = estimate(recallText);

    const messages = [
      { role: 'system', text: `Standing facts\n${frameText}` },
      { role: 'system', text: `Recent conversation\n${hot.text}` },
      { role: 'system', text: `Earlier in this session (summarized)\n${warm.text}` },
      { role: 'system', text: `Recalled from earlier\n${recallText}` },
      { role: 'user', text: currentUserText },
    ];

    this.debug.lastBuildReads = this.store.stats.logEventsRead - readsBefore;

    return {
      messages,
      frame,
      hot: hot.tokens,
      warm: warm.tokens,
      recall: recallTok,
      recallHits,
    };
  }

  _buildHot() {
    // Constant-size fetch (hotWindowCap), independent of session age -> bounded disk reads.
    const candidates = this.store.lastN(this.config.hotWindowCap);
    let used = 0;
    const picked = [];
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const e = candidates[i];
      const t = e.tokens ?? estimate(e.text);
      if (used + t > this.config.hotBudget) break;
      picked.unshift(e);
      used += t;
    }
    const text = picked.map((e) => `${e.role}: ${e.text}`).join('\n');
    return { text, tokens: used, usedSeqs: picked.map((e) => e.seq) };
  }

  _buildWarm() {
    const summaries = this.store.getSummaries();
    const all = summaries.entries
      .filter((s) => !s.superseded && s.coversSeq[0] >= 0) // superseded -> compressed into a higher level, drop
      .sort((a, b) => b.coversSeq[1] - a.coversSeq[1]); // newest first
    let used = 0;
    const picked = [];
    for (const s of all) {
      const line = `[turns ${s.coversSeq[0]}-${s.coversSeq[1]}, L${s.level}] ${s.text}`;
      const t = estimate(line);
      if (used + t > this.config.warmBudget) continue; // greedy: skip, try smaller/older next
      picked.push(line);
      used += t;
    }
    return { text: picked.join('\n'), tokens: used };
  }

  async turn(userText) {
    await this._pendingCompaction; // bounded (<=1 segment) catch-up, never the full log

    const userEvent = this.store.append({ role: 'user', text: userText, tokens: estimate(userText) });
    this.recall.index(userEvent.seq, userText, userEvent.ts, `turn ${userEvent.seq}`);

    const ctx = this.buildContext(userText);
    const { text: replyText } = await this.adapter.chat(ctx.messages, { role: 'assistant' });

    const assistantEvent = this.store.append({ role: 'assistant', text: replyText, tokens: estimate(replyText) });
    this.recall.index(assistantEvent.seq, replyText, assistantEvent.ts, `turn ${assistantEvent.seq}`);
    this.store.fsync();

    this.turnCount += 1;
    const receipt = makeReceipt({
      seq: assistantEvent.seq,
      frame: ctx.frame,
      hot: ctx.hot,
      warm: ctx.warm,
      recall: ctx.recall,
      ceiling: this.config.ceiling,
      model: this.adapter.name,
    });
    writeReceipt(this.dir, receipt);

    // Kick compaction, do NOT await — never blocks this reply. The next turn()
    // awaits it first thing, so it lags by at most one turn.
    this._pendingCompaction = this.compactor.maybeCompact(this.turnCount, assistantEvent.seq).catch((err) => {
      // eslint-disable-next-line no-console
      console.error('compaction failed:', err);
    });

    return { reply: replyText, receipt, recallHits: ctx.recallHits, frameText: ctx.messages[0].text };
  }

  /** Optional curation: force-compact any trailing partial segment + a digest. Never required. */
  async wrapUp() {
    await this._pendingCompaction;
    const segTurns = this.turnCount % this.config.segmentSize;
    if (segTurns !== 0) {
      const toSeq = this.turnCount * 2;
      const fromSeq = toSeq - segTurns * 2 + 1;
      await this.compactor.compactPartial(fromSeq, toSeq);
    }
    const summaries = this.store.getSummaries();
    const recent = [...summaries.entries]
      .sort((a, b) => b.coversSeq[1] - a.coversSeq[1])
      .slice(0, 5)
      .map((s) => ({ role: 'compactor', text: s.text }));
    const { text: digest } = await this.adapter.chat(recent, { role: 'digest' });
    return { digest };
  }
}
