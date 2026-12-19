/* ---- timeout-guarded fs for paths that can live on a SYNC MOUNT ----
   (Google Drive's G:\, OneDrive, any network share.)

   Why this exists — workstation went dark 2026-08-08 21:23–21:40 PDT. Google Drive
   File Stream wedged, and every call into `G:\` blocked FOREVER: `fs.existsSync`
   on `C:\MothershipDrive` did not return in 120s. The bridge made three of those on its
   MAIN THREAD (Files tab listing, Library media scan, harvest vault check), so
   one wedged mount froze the whole event loop — the 30s ping stopped, the hub's
   75s staleness rule flipped workstation offline, and the phone showed the machine
   dark for 17 minutes while it was awake, healthy, and still holding its live
   WebSocket. Nothing reconnected because nothing had disconnected; the log had
   no line to show for it because a freeze writes nothing.

   Going async is NOT sufficient on its own. A hung libuv fs call parks a
   THREADPOOL thread, and the pool is 4 threads by default — a handful of hung
   calls starve every other async fs op *and* DNS. So this module does three
   things together:
     1. async, so a slow call never blocks the event loop (pings keep flowing),
     2. a hard per-call deadline, so a caller always gets an answer,
     3. a stall cache keyed by VOLUME, so once `G:\` misses its deadline every
        later call to that volume fails fast instead of parking another thread.

   A stalled volume is re-probed after STALL_TTL, so recovery is automatic — the
   Library tab comes back on its own once Drive is healthy again. */
const fs = require('fs');
const path = require('path');

const fsp = fs.promises;

const STALL_TTL_MS = 60_000;
/** volume root (e.g. `g:\`) → epoch ms after which we retry it */
const stalled = new Map();

/** `C:\MothershipVault\output` → `g:\`; a UNC path → `\\server\share\`. */
function volumeOf(p) {
  try { return (path.parse(path.resolve(p)).root || '').toLowerCase(); } catch { return ''; }
}

/* The volume the bridge itself runs from — a local disk, not a sync mount.
   It gets treated differently on purpose. Observed 2026-08-09: while the bridge
   was in a crash loop the machine thrashed enough that `c:\` missed a 3s
   deadline, went on the skip list, and every Files/Library read returned EMPTY
   for the next 60 seconds — the guard against a wedged Drive had started
   blinding the tabs against the local disk. A busy local volume is a hiccup,
   not a wedge: give it a much longer deadline and never blacklist it. The
   per-call timeout still applies, so it can never freeze the event loop. */
const LOCAL_VOL = volumeOf(__dirname);
const isLocal = (p) => !!LOCAL_VOL && volumeOf(p) === LOCAL_VOL;
const LOCAL_GRACE = 4;

function isStalled(p) {
  const vol = volumeOf(p);
  if (!vol) return false;
  const until = stalled.get(vol);
  if (!until) return false;
  if (Date.now() >= until) { stalled.delete(vol); return false; }
  return true;
}

function markStalled(p) {
  const vol = volumeOf(p);
  if (!vol) return;
  if (isLocal(p)) {
    // Say it out loud — a slow system disk is worth knowing about — but do not
    // put it on the skip list. Blanking the local half of the album for a
    // minute is a worse outcome than one slow read.
    console.warn(`[safe-fs] ${vol} was slow (local volume — reporting, not skipping)`);
    return;
  }
  if (!stalled.has(vol)) console.warn(`[safe-fs] ${vol} stopped answering — skipping it for ${STALL_TTL_MS / 1000}s`);
  stalled.set(vol, Date.now() + STALL_TTL_MS);
}

/** Which volumes are currently being skipped (for status/debug replies). */
function stalledVolumes() {
  const now = Date.now();
  return [...stalled.entries()].filter(([, until]) => until > now).map(([vol]) => vol);
}

const TIMED_OUT = Symbol('timed-out');

/* The losing promise is deliberately left to settle on its own — we cannot
   cancel a libuv fs call. It gets an empty .catch so a late rejection can never
   surface as an unhandled rejection and take the bridge down. */
async function race(p, ms) {
  let timer;
  const guard = new Promise((res) => { timer = setTimeout(() => res(TIMED_OUT), ms); });
  if (timer.unref) timer.unref();
  try {
    return await Promise.race([p.catch((e) => { throw e; }), guard]);
  } finally { clearTimeout(timer); }
}

/**
 * Run an fs op against `p` with a deadline. Returns `fallback` if the volume is
 * already known-stalled, if the deadline passes, or if the op simply errors —
 * callers of this module always want a degraded answer, never an exception.
 */
async function guarded(p, ms, op, fallback) {
  if (isStalled(p)) return fallback;
  // The deadline exists to catch a mount that has stopped answering, not to
  // punish a busy disk. The local volume gets a generous multiple of it.
  const deadline = isLocal(p) ? ms * LOCAL_GRACE : ms;
  let out;
  try { out = await race(op(), deadline); } catch { return fallback; }
  if (out === TIMED_OUT) { markStalled(p); return fallback; }
  return out;
}

const sfExists = (p, ms = 3000) =>
  guarded(p, ms, () => fsp.access(p).then(() => true, () => false), false);

const sfReaddir = (p, ms = 8000) =>
  guarded(p, ms, () => fsp.readdir(p, { withFileTypes: true }), null);

const sfStat = (p, ms = 3000) =>
  guarded(p, ms, () => fsp.stat(p), null);

const sfRealpath = (p, ms = 3000) =>
  guarded(p, ms, () => fsp.realpath(p), null);

// Vault pages are small but there are thousands of them, and a wedged mount
// blocks a read exactly as hard as a stat. Same deadline, same stall cache.
const sfReadFile = (p, ms = 5000) =>
  guarded(p, ms, () => fsp.readFile(p, 'utf8'), null);

module.exports = { sfExists, sfReaddir, sfStat, sfRealpath, sfReadFile, isStalled, stalledVolumes, volumeOf, STALL_TTL_MS };
