// chain.mjs — the waterfall adapter. Tries adapters in order and returns the
// first one that answers.
//
// The spec ("on a quota/usage-limit class error, falls to the next") names
// WallError specifically, but this implementation falls through on ANY
// error from a lane — a missing CLI, a spawn failure, a network timeout, a
// malformed response — not only a WallError. Rationale: the whole point of
// this engine landing in a "the chat never dies" bridge (see
// bridge/lib/runners/index.js's own FAILOVER_ORDER, which does the same
// broad-catch waterfall across Claude/Grok/Antigravity/opencode/local) is
// that a single misbehaving lane must never surface as a dead turn when a
// later lane could have answered. Narrowing the catch to WallError only
// would reintroduce exactly the failure mode this engine exists to avoid.
// This is a deliberate widening of the literal spec wording — flagged here
// and in the landing report so it can be tightened later if Lenny wants
// stricter isolation (e.g. only WallError falls through, everything else
// bubbles immediately).
export function makeChainAdapter(adapters, { name = 'forever-chain' } = {}) {
  const list = adapters.filter(Boolean);
  return {
    name,
    /**
     * @param {Array<{role:string,text:string}>} messages
     * @param {{role?: 'assistant'|'compactor'|'digest'}} opts
     * @returns {Promise<{text:string, usage?:object, lane:string, attempts:Array}>}
     */
    async chat(messages, opts = {}) {
      const attempts = [];
      for (const a of list) {
        if (typeof a.available === 'function') {
          let ok = false;
          try { ok = !!a.available(); } catch { ok = false; }
          if (!ok) { attempts.push({ lane: a.name, skipped: 'unavailable' }); continue; }
        }
        try {
          const result = await a.chat(messages, opts);
          if (!result || !String(result.text || '').trim()) {
            attempts.push({ lane: a.name, error: 'empty reply' });
            continue;
          }
          return { ...result, lane: a.name, attempts };
        } catch (err) {
          attempts.push({ lane: a.name, error: String((err && err.message) || err), wall: !!(err && err.wall) });
        }
      }
      const detail = attempts.map((x) => `${x.lane}: ${x.skipped || x.error}`).join(' | ') || 'no lanes configured';
      const err = new Error(`${name}: every lane failed — ${detail}`);
      err.attempts = attempts;
      throw err;
    },
  };
}
