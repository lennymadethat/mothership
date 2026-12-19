// Save every Mothership chat into the vault, then archive only the ones whose
// save was proven. The Sessions-tab twin of lib/wrap.js.
//
// It is a SEPARATE module from wrap.js because the two save very differently,
// and that difference is the whole reason this file exists:
//
//   Machine tab   a Claude Code session on this box. The harvest runs BESIDE
//                 it, reading its transcript off disk. Free of the session,
//                 works whatever the session is doing, closes by killing a pid.
//
//   Sessions tab  a Mothership chat. The wrap runs INSIDE it — a real model
//                 turn on that card's own provider — because it also has to
//                 produce the persistent-state ledger that the forever-chat
//                 rollover depends on. It cannot run while the card is busy,
//                 and "closing" means ARCHIVE, which is reversible, never
//                 delete, which is not.
//
// What the two share is the part that matters: a save counts only when the
// pages it claims to have written are on disk, and nothing is put away on the
// strength of a model saying it went well. That logic lives in wrap.js and is
// imported here rather than reimplemented.
const fs = require('fs');
const path = require('path');
const { parseWrapped, verifyArtifacts, verdictFor, CLOSEABLE } = require('./wrap');

// Same two-at-a-time ceiling as the Machine tab, for a sharper reason: each of
// these is a full model turn on a real provider, not a file read.
const MAX_CONCURRENT = 2;

let deps = {
  getSessions: () => ({}),
  saveSessions: () => {},
  broadcast: () => {},
  isSessionBusy: () => false,
  wrapSession: (key, cb) => cb({ error: 'not configured' }),
  archiveSession: (key, cb) => cb({ error: 'not configured' }),
  dataDir: '.',
};
function configure(d) { deps = { ...deps, ...d }; }

const sweepFile = () => path.join(deps.dataDir, 'ms-sweep.json');

/* --------------------------------------------------------- what to sweep -- */

// Active and retired sub-apps (including old Todo/Journal desks) spun up real
// bridge sessions so their chat works, but they are not work desks and must
// never be swept — archiving one takes a feature offline rather than tidying a
// conversation. Mirrors isAppSession() in web/js/app.js; the two lists have to
// be extended together when a new desk lands.
const APP_SESSION_EXACT = new Set(['todo-desk', 'journal-desk', 'gym-coach-desk']);
const APP_SESSION_PREFIXES = ['hv-ask-', 'harvestor-harry'];

function isAppSessionKey(key) {
  const k = String(key || '');
  if (!k) return false;
  if (APP_SESSION_EXACT.has(k)) return true;
  return APP_SESSION_PREFIXES.some((p) => k === p || k.startsWith(p));
}

/**
 * Split the chats into what this sweep will touch and what it will not — with a
 * reason for every exclusion.
 *
 * Nothing is dropped silently. "Saving 6 of 9" that quietly meant 9 of 9 is the
 * failure this shape exists to prevent, and a chat left running with no
 * explanation looks identical to one the sweep forgot.
 */
function planSweep(list, { isBusy = () => false, only = null } = {}) {
  const targets = [];
  const skipped = [];
  const want = only && only.length ? new Set(only) : null;
  for (const s of list) {
    const key = s.key;
    if (want && !want.has(key)) continue;           // a hand-picked selection
    if (s.archived) continue;                       // already put away
    if (isAppSessionKey(key)) continue;             // a feature, not a chat
    if (isBusy(key)) {
      // Includes whichever chat you tapped the button from.
      skipped.push({ key, name: s.name || key, why: 'still working — left running' });
      continue;
    }
    targets.push({ key, name: s.name || key });
  }
  return { targets, skipped };
}

/* -------------------------------------------------- proof, for one chat --- */

/**
 * Turn a finished wrap turn into a verdict, the same way the Machine tab does.
 *
 * `text` is the model's reply. It ends with a WRAPPED line naming what it
 * wrote; every path on it is then confirmed on disk with a fresh mtime. A reply
 * that never says what it wrote is `unverified` and is not archived, however
 * cheerful the rest of it was.
 */
async function verdictForWrap(text, startedAt) {
  const claimed = parseWrapped(text) || [];
  const { artifacts, missing } = await verifyArtifacts(claimed, startedAt);
  const v = verdictFor({ code: 0, out: String(text || ''), artifacts, missing });
  return { ...v, artifacts, missing };
}

/* ------------------------------------------------------------------ sweep -- */

let sweep = null;
const running = new Set();
const queue = [];

function loadSweep() {
  if (sweep) return sweep;
  try { sweep = JSON.parse(fs.readFileSync(sweepFile(), 'utf8')); } catch { sweep = null; }
  // A sweep whose bridge restarted underneath it is not still running. Left
  // saying so, the guard below would refuse every future sweep forever.
  if (sweep && sweep.state === 'running' && !running.size && !queue.length) {
    sweep.state = 'interrupted';
    sweep.endedAt = Date.now();
    for (const it of sweep.items) {
      if (it.state === 'queued' || it.state === 'running') {
        it.state = 'error';
        it.reason = 'the bridge restarted before this one was saved';
      }
    }
    saveSweep();
  }
  return sweep;
}

function saveSweep() {
  if (!sweep) return;
  try { fs.mkdirSync(deps.dataDir, { recursive: true }); } catch { /* best effort */ }
  try { fs.writeFileSync(sweepFile(), JSON.stringify(sweep, null, 2)); } catch { /* best effort */ }
}

function sweepStatus() {
  const s = loadSweep();
  if (!s) return { state: 'none' };
  return s;
}

function pump() {
  while (running.size < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    job();
  }
}

/**
 * Save every idle chat, then archive only the ones whose save was proven.
 *
 * `archive: false` runs the save half alone — which is what the multi-select
 * "Wrap" button is. Routing that through here rather than firing one request
 * per selected chat is the point: it inherits the queue, the verification and
 * the report instead of being a second, unproven way to do the same thing.
 *
 * `keys` limits the sweep to a hand-picked selection.
 */
function startSweep({ archive = true, keys = null } = {}, cb) {
  const cur = loadSweep();
  if (cur && cur.state === 'running') return cb({ ok: true, already: true, ...sweepStatus() });
  sweep = null;   // a finished or interrupted sweep is history; this is a new one

  const all = Object.values(deps.getSessions() || {});
  const { targets, skipped } = planSweep(all, { isBusy: deps.isSessionBusy, only: keys });
  if (!targets.length) {
    return cb({ error: 'nothing to save — every chat is busy, archived, or an app desk', skipped });
  }

  sweep = {
    state: 'running',
    archive,
    picked: !!(keys && keys.length),
    startedAt: Date.now(),
    endedAt: null,
    skipped,
    items: targets.map((t) => ({ ...t, state: 'queued', archived: false, reason: null, artifacts: [] })),
  };
  saveSweep();

  let left = targets.length;
  const settle = (t, verdict) => {
    running.delete(t.key);
    const item = sweep.items.find((i) => i.key === t.key);
    if (item) {
      item.state = verdict.state;
      item.reason = verdict.reason || null;
      item.artifacts = (verdict.artifacts || []).map((a) => a.path);
    }
    const done = () => {
      if (--left === 0) { sweep.state = 'done'; sweep.endedAt = Date.now(); }
      saveSweep();
      pump();
    };
    // The gate. A chat is archived only because its save was proven, never
    // because a sweep was requested.
    if (sweep.archive && CLOSEABLE.has(verdict.state)) {
      return deps.archiveSession(t.key, (r) => {
        if (item) {
          item.archived = !!(r && r.ok);
          if (!item.archived) item.reason = `saved, but could not archive: ${(r && r.error) || 'unknown'}`;
        }
        done();
      });
    }
    done();
  };

  for (const t of targets) {
    queue.push(() => {
      running.add(t.key);
      const item = sweep.items.find((i) => i.key === t.key);
      if (item) { item.state = 'running'; saveSweep(); }
      const startedAt = Date.now();
      deps.wrapSession(t.key, (r) => {
        if (r && r.error) return settle(t, { state: 'error', reason: r.error });
        // wrapSession reports the finished turn's text through onDone.
        verdictForWrap(r && r.text, startedAt)
          .then((v) => settle(t, v))
          .catch((e) => settle(t, { state: 'error', reason: String(e.message || e) }));
      });
    });
  }
  pump();
  cb({ ok: true, started: true, ...sweepStatus() });
}

module.exports = {
  configure, startSweep, sweepStatus,
  // exported for tests
  planSweep, isAppSessionKey, verdictForWrap, MAX_CONCURRENT,
};
