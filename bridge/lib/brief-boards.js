// Morning Brief boards (bridge 1.9.93, 2026-10-21) — the /status-board skill
// applied to every brief card.
//
// Lenny: an option to show an infographic instead of the voice effect, made
// every night from the summary about to be spoken, in each brand's own colours;
// the long cards swipe through several, like AgentHub's player. His calls:
// one board per card, up to three for the four long cards, each tied to the
// paragraph it illustrates; redrawn ONLY when the card's news changed; never
// sent to the Shelf.
//
// "News changed" = the card's contentHash (status page + the evidence's stable
// key — see brief-evidence.js), not the brief's wording, which is rewritten
// every morning even on a quiet day. A quiet card keeps yesterday's boards.
'use strict';

const fs = require('fs');
const path = require('path');
const sb = require('./status-board');

const REUPLOAD_DAYS = 20; // hub keeps a board 30 days; refresh well before that
// A busy card (Ops Platform, AgentHub Business) changes its news every hour
// or so; on 10-21 that redrew 42 cards (~100 Grok images) in one day, from the
// weekly limit ContentAgent's art shares. So a card is redrawn at most every 4 hours,
// and until then it keeps showing its newest boards (up to a day old).
const REDRAW_COOLDOWN_MS = 4 * 3600_000;
const SHOW_STALE_MS = 24 * 3600_000;

function paraStarts(text) {
  const t = String(text || '');
  const starts = [0];
  const re = /\n\s*\n/g;
  let m;
  while ((m = re.exec(t))) starts.push(m.index + m[0].length);
  return { starts, len: t.length || 1 };
}

/**
 * deps: { dataDir, oneShot, putImage(name, key, n, buf) → Promise, log, now,
 *         generate, verify, plan } (the last three default to status-board).
 */
function createBoardMaker(deps) {
  const dir = path.join(deps.dataDir, 'brief-boards');
  const indexPath = path.join(dir, 'index.json');
  const log = deps.log || ((...a) => console.log('[boards]', ...a));
  const now = deps.now || Date.now;
  const generate = deps.generate || sb.generate;
  const verify = deps.verify || sb.verify;
  const plan = deps.plan || ((name, text, count) => sb.planSpecs(deps.oneShot, name, text, count));
  let running = null;

  const readIndex = () => { try { return JSON.parse(fs.readFileSync(indexPath, 'utf8')); } catch { return {}; } };
  const writeIndex = (ix) => { fs.mkdirSync(dir, { recursive: true }); const tmp = `${indexPath}.tmp`; fs.writeFileSync(tmp, JSON.stringify(ix, null, 2)); fs.renameSync(tmp, indexPath); };
  const safe = (s) => String(s).replace(/[^a-z0-9_-]/gi, '_').slice(0, 60);
  const fileFor = (name, key, n) => path.join(dir, `${safe(name)}__${key}__${n}.png`);
  const meta = (entry) => entry.boards.map((b) => ({ n: b.n, at: b.at, k: entry.key }));

  const showable = (e, p) => !!(e && e.boards.length && (e.key === p.contentHash || now() - (e.madeAt || 0) < SHOW_STALE_MS));
  // Redraw only when the news changed AND the last drawing is old enough.
  const needsDraw = (e, p) => {
    if (!p.brief || !p.contentHash) return false;
    if (!e || !e.boards.length) return true;
    if (!e.boards.every((b) => fs.existsSync(b.file))) return true;
    return e.key !== p.contentHash && now() - (e.madeAt || 0) >= REDRAW_COOLDOWN_MS;
  };

  /** Attach the boards already made to the digest (no generation). */
  function attach(digest) {
    const ix = readIndex();
    for (const p of digest.projects || []) {
      const e = ix[p.name];
      p.boards = showable(e, p) ? meta(e) : [];
    }
  }

  /** How many cards a run would draw now (cheap; for the 15-minute tick). */
  function due(digest) {
    const ix = readIndex();
    return (digest.projects || []).filter((p) => {
      const e = ix[p.name];
      return needsDraw(e, p) || !!(e && e.boards.length && !e.uploadedAt); // a failed upload retries too
    }).length;
  }

  async function makeFor(p, ix, skip) {
    const key = p.contentHash;
    const { starts, len } = paraStarts(p.brief);
    const count = p.depth === 'long' ? Math.max(1, Math.min(3, starts.length)) : 1;
    let plans = await plan(p.name, p.brief, count);
    if (!plans.length) plans = await plan(p.name, p.brief, count); // the planner drops ~1 in 10; one more try is cheap
    if (!plans.length) { log(`${p.name}: no plan`); return null; }
    const boards = [];
    const used = new Set();
    for (const [i, pl] of plans.entries()) {
      const prompt = sb.buildPrompt(pl.spec, { brand: p.name, aspect: '1:1' });
      const out = fileFor(p.name, key, i);
      let made = null, check = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        made = await generate(prompt, { out, aspect: '1:1', skip });
        if (!made.file) break;
        check = await verify(made.file, pl.spec);
        if (check.ok !== false) break;
        log(`${p.name} #${i}: wrong words ${check.bad.join(', ')} — redrawing`);
      }
      if (made && made.quota) for (const lane of Object.keys(made.quota)) skip.add(lane);
      if (!made || !made.file) { log(`${p.name} #${i}: ${made && made.error}`); if (skip.has('grok') && skip.has('agy')) return { quotaOut: true, boards }; continue; }
      if (check && check.ok === false) { log(`${p.name} #${i}: still wrong after a redraw — not shown`); try { fs.unlinkSync(made.file); } catch {} continue; }
      const para = Math.min(Math.max(0, pl.para | 0), starts.length - 1);
      let at = starts[para] / len;
      while (used.has(at.toFixed(3))) at += 0.01; // two boards on one paragraph still take turns
      used.add(at.toFixed(3));
      boards.push({ n: boards.length, at: i === 0 ? 0 : Math.min(0.95, at), file: made.file, lane: made.lane, verified: check ? check.ok : null });
    }
    boards.sort((a, b) => a.at - b.at).forEach((b, k) => { b.n = k; });
    // files are named by plan index; rename to their final slot so n is the truth
    for (const b of boards) {
      const want = fileFor(p.name, key, b.n);
      if (b.file !== want) { try { fs.renameSync(b.file, `${want}.tmp`); b.file = `${want}.tmp`; } catch {} }
    }
    for (const b of boards) { if (b.file.endsWith('.tmp')) { const want = b.file.slice(0, -4); try { fs.renameSync(b.file, want); b.file = want; } catch {} } }
    return { boards };
  }

  async function upload(name, entry) {
    for (const b of entry.boards) await deps.putImage(name, entry.key, b.n, fs.readFileSync(b.file));
    entry.uploadedAt = now();
  }

  function prune(ix, keepNames) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.png')); } catch { return; }
    const keep = new Set();
    for (const [name, e] of Object.entries(ix)) {
      if (!keepNames.has(name)) { delete ix[name]; continue; }
      for (const b of e.boards) keep.add(path.basename(b.file));
    }
    for (const f of files) if (!keep.has(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
  }

  /** Make boards for every card whose news changed. Resolves to the number of cards (re)drawn. */
  async function run(digest) {
    if (running) return running;
    running = (async () => {
      const ix = readIndex();
      const skip = new Set();
      let drawn = 0;
      const names = new Set();
      for (const p of digest.projects || []) {
        names.add(p.name);
        if (!p.brief || !p.contentHash) continue;
        const e = ix[p.name];
        if (!needsDraw(e, p)) {
          if (e && e.boards.length && now() - (e.uploadedAt || 0) > REUPLOAD_DAYS * 86_400_000) { try { await upload(p.name, e); writeIndex(ix); } catch (err) { log(`${p.name}: re-upload ${err.message}`); } }
          continue;
        }
        if (skip.has('grok') && skip.has('agy')) continue;
        const r = await makeFor(p, ix, skip);
        if (!r) continue;
        if (r.boards.length) {
          const entry = { key: p.contentHash, boards: r.boards, madeAt: now(), uploadedAt: 0 };
          try { await upload(p.name, entry); } catch (err) { log(`${p.name}: upload ${err.message}`); }
          ix[p.name] = entry;
          drawn++;
          writeIndex(ix);
        }
        if (r.quotaOut) { log('both image lanes are out of quota — the rest wait for the next run'); break; }
      }
      prune(ix, names);
      writeIndex(ix);
      attach(digest);
      if (drawn) log(`${drawn} card(s) drawn`);
      return drawn;
    })().finally(() => { running = null; });
    return running;
  }

  return { run, attach, due, readIndex, isRunning: () => !!running };
}

module.exports = { createBoardMaker, paraStarts };
