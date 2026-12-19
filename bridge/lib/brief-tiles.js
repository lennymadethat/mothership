// Morning Brief tiles (bridge 1.9.102, 2026-10-23) — what the stage shows
// behind the voice when the Infographic switch is on.
//
// They replace the image boards of lib/brief-boards.js (1.9.93). Lenny on those:
// "much bigger … no borders … each one doesn't have to be a whole infographic,
// it can just be a single thing … they're supposed to give you the gist with a
// glance." A drawn 1:1 picture of six tiles left each word a few pixels high on
// a phone. Now a free one-shot writes the facts (one per tile) and the app draws
// them full width in its own type — no image model, no misspelling to verify,
// nothing out of the Grok image quota.
//
// Same rhythm as the boards: planned only when the card's NEWS changed
// (contentHash), at most every 30 minutes for a busy card, and a quiet card
// keeps its tiles. Long cards get up to three sets, one per paragraph group,
// each tagged with where in the brief it starts (at = share of the text).
'use strict';

const fs = require('fs');
const path = require('path');
const sb = require('./status-board');
const { paraStarts } = require('./brief-boards');

const REPLAN_COOLDOWN_MS = 30 * 60_000;
const SHOW_STALE_MS = 24 * 3600_000;

/** deps: { dataDir, oneShot, log, now, plan } */
function createTileMaker(deps) {
  const dir = path.join(deps.dataDir, 'brief-tiles');
  const indexPath = path.join(dir, 'index.json');
  const log = deps.log || ((...a) => console.log('[tiles]', ...a));
  const now = deps.now || Date.now;
  const plan = deps.plan || ((name, text, count) => sb.planTiles(deps.oneShot, name, text, count));
  let running = null;

  const readIndex = () => { try { return JSON.parse(fs.readFileSync(indexPath, 'utf8')); } catch { return {}; } };
  const writeIndex = (ix) => { fs.mkdirSync(dir, { recursive: true }); const tmp = `${indexPath}.tmp`; fs.writeFileSync(tmp, JSON.stringify(ix, null, 2)); fs.renameSync(tmp, indexPath); };

  const showable = (e, p) => !!(e && e.sets && e.sets.length && (e.key === p.contentHash || now() - (e.madeAt || 0) < SHOW_STALE_MS));
  const needsPlan = (e, p) => {
    if (!p.brief || !p.contentHash) return false;
    if (e && e.failedAt && now() - e.failedAt < REPLAN_COOLDOWN_MS) return false; // the planner just failed; wait
    if (!e || !e.sets || !e.sets.length) return true;
    return e.key !== p.contentHash && now() - (e.madeAt || 0) >= REPLAN_COOLDOWN_MS;
  };

  /** Attach the tiles already planned to the digest (no model call). */
  function attach(digest) {
    const ix = readIndex();
    for (const p of digest.projects || []) {
      const e = ix[p.name];
      p.tiles = showable(e, p) ? e.sets.map((s) => ({ at: s.at, title: s.title, tiles: s.tiles })) : [];
    }
  }

  function due(digest) {
    const ix = readIndex();
    return (digest.projects || []).filter((p) => needsPlan(ix[p.name], p)).length;
  }

  async function planFor(p) {
    const { starts, len } = paraStarts(p.brief);
    const count = p.depth === 'long' ? Math.max(1, Math.min(3, starts.length)) : 1;
    let plans = await plan(p.name, p.brief, count);
    if (!plans.length) plans = await plan(p.name, p.brief, count); // the planner drops ~1 in 10
    const used = new Set();
    const sets = plans.map((pl, i) => {
      const para = Math.min(Math.max(0, pl.para | 0), starts.length - 1);
      let at = i === 0 ? 0 : starts[para] / len;
      while (used.has(at.toFixed(3))) at += 0.01; // two sets on one paragraph still take turns
      used.add(at.toFixed(3));
      return { at: Math.min(0.95, at), ...pl.set };
    });
    return sets.sort((a, b) => a.at - b.at);
  }

  /** Plan tiles for every card whose news changed. Resolves to the number of cards planned. */
  async function run(digest) {
    if (running) return running;
    running = (async () => {
      const ix = readIndex();
      let made = 0;
      const names = new Set((digest.projects || []).map((p) => p.name));
      for (const p of digest.projects || []) {
        if (!needsPlan(ix[p.name], p)) continue;
        let sets = [];
        try { sets = await planFor(p); } catch (e) { log(`${p.name}: ${e.message}`); }
        if (sets.length) { ix[p.name] = { key: p.contentHash, sets, madeAt: now() }; made++; }
        else { log(`${p.name}: no plan`); ix[p.name] = { key: null, sets: [], ...(ix[p.name] || {}), failedAt: now() }; } // a failure keeps the last tiles
        writeIndex(ix);
      }
      for (const name of Object.keys(ix)) if (!names.has(name)) delete ix[name];
      writeIndex(ix);
      attach(digest);
      if (made) log(`${made} card(s) planned`);
      return made;
    })().finally(() => { running = null; });
    return running;
  }

  return { run, attach, due, readIndex, isRunning: () => !!running };
}

module.exports = { createTileMaker, REPLAN_COOLDOWN_MS };
