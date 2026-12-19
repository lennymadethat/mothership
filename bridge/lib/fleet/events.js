// Fleet events — the zero-token event bus. Tails the hook's JSONL folder.
//
// scripts/fleet-event-hook.mjs (one global async hook, installed only on
// Lenny's word — Q3) appends ONE line per hook firing to
// %USERPROFILE%\.mothership\fleet-events\<YYYY-MM-DD>.jsonl:
//   {v:1, at, ms, ppid, pid, event, sessionId, payload}
// This module reads those lines and keeps one small record per session: the
// last Stop's text verbatim, whether it is waiting on a person, whether it
// ended. No LLM, no network, no write anywhere but its own cursor file. It
// never opens a transcript and never signals a session.
//
// Facts it is built on (CLI 2.1.288, measured 2026-10-02):
//   - Stop does NOT fire on an interrupt (Esc) or a kill, so a session that
//     leaves `fleet.list` without a SessionEnd is the NORMAL case. poke() is
//     the liveness backstop and names it `ended-without-event`.
//   - fs.watch on Windows misses appends sometimes → a 2 s stat poll beside it.
//   - The cursor is stamped on READ, before the record is applied (the
//     2026-09-30 intake lesson: a record that throws must not replay forever).
//   - The hook writes each record with one writeSync, but a read can still
//     land mid-write: a trailing line with no '\n' waits for the rest.
//   - A PARTIAL fleet read (agents --json failed → registry fallback, or no
//     process table) leaves live sessions out of its rows, so the backstop
//     treats it as a failed read: only a complete read marks anything.
//   - A session can be heard and gone before any poke sees it listed (a -p
//     child, a kill within seconds). After graceMs of silence it is marked,
//     so the self-poke goes quiet instead of reading the fleet forever.
//
// Nothing runs at require() time; configure() then start().
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const EVENTS_DIR = path.join(os.homedir(), '.mothership', 'fleet-events');
const CURSOR_PATH = path.join(__dirname, '..', '..', 'data', 'fleet-events-cursor.json');
const SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json');

const SESSION_RING = 50;          // per-session events kept (fleet.peek)
const READ_CAP = 4 * 1024 * 1024; // bytes read per file per pass; the rest next pass
const PARTIAL_CAP = 1024 * 1024;  // a "line" this long with no '\n' is corrupt, not partial
const DAY_MS = 24 * 3600_000;
const RECENT_MS = DAY_MS;         // a file touched in the last day that the cursor never saw is drained whole
const REPLAY_DAYS = 7;            // day-files NAMED in the last week are replayed for state on start
const REPLAY_BYTES_CAP = 64 * 1024 * 1024; // above this the oldest files are left out of the rebuild (logged)
const HOT_DAYS = 2;               // today + yesterday (midnight) are stat'ed every pass; older ones once a minute
const COLD_STAT_MS = 60_000;
const CURSOR_KEEP_DAYS = REPLAY_DAYS + 1; // cursor entries for older day-files are dropped on save
const MAX_SESSIONS = 1000;
const LIST_MAX = 500;

const WAITING_TYPES = /^(permission_prompt|idle_prompt|agent_needs_input|elicitation_.*)$/;
const PEER_PROMPTS_KEPT = 10;     // the last cross-session pickups per session (slice 5: tell.js reads them)
// A message another session sent: the receiver's UserPromptSubmit prompt is the
// CLI's wrapper (2,657 live UserPromptSubmit records carry no `source` key; the
// cross-session ones start with this tag — 16 seen on 2026-10-07).
const PEER_HEAD_RE = /^\s*(?:Another Claude session sent a message:\s*)?<cross-session-message\b/;
const PEER_MSG_RE = /<cross-session-message\b([^>]*)>([\s\S]*?)(<\/cross-session-message>|$)/g;

const bodySha = (s) => crypto.createHash('sha256').update(String(s).trim(), 'utf8').digest('hex').slice(0, 24);

/**
 * The cross-session messages one prompt carries, or null when it is not one.
 * Facts only, never the text: {from, fromName, bodySha, bodyChars}; bodySha is
 * null when the hook's 4 K cap cut the closing tag off. Pure.
 */
function peerMessagesOf(prompt) {
  if (typeof prompt !== 'string' || !PEER_HEAD_RE.test(prompt)) return null;
  const out = [];
  PEER_MSG_RE.lastIndex = 0;
  let m;
  while ((m = PEER_MSG_RE.exec(prompt)) && out.length < PEER_PROMPTS_KEPT) {
    const attrs = m[1] || '';
    const from = /\bfrom="([^"]*)"/.exec(attrs);
    const name = /\bfrom-name="([^"]*)"/.exec(attrs);
    const closed = !!m[3];
    const body = m[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '');
    out.push({ from: from ? from[1] : null, fromName: name ? name[1] : null, bodySha: closed ? bodySha(body) : null, bodyChars: body.length });
    if (!closed) break;
  }
  return out.length ? out : null;
}

const BASIS_SETTING_SOURCES = 'bridge child started with --setting-sources ""';
const BASIS_DISABLED = 'disableAllHooks in settings';
const BASIS_NONE_YET = 'no event from this session yet — started before the hook was installed, or no turn finished since';

let deps = defaults();
function defaults() {
  return {
    dir: EVENTS_DIR,
    cursorPath: CURSOR_PATH,
    settingsPath: SETTINGS_PATH,
    agentsList: async () => ({ ok: false, reason: 'agentsList not wired' }),
    pendingSend: () => false,        // slice 5: bridge.js wires lib/operator/tell.js pendingSend(sessionId)
    selfSessionIds: () => [],        // OPERATOR's own ids, slice 4
    now: () => Date.now(),
    log: () => {},
    emit: () => {},
    pollMs: 2000,
    pokeMs: 30_000,                  // self-poke ceiling — each poke is one fleet read; 0 = only bridge.js pokes
    graceMs: 120_000,                // a heard, never-listed session is marked after this much silence
    cursorSaveMs: 1000,
    globalRing: 2000,
    maxSessions: MAX_SESSIONS,       // the session map ceiling; prune spares the newborn (1.9.43)
    watchDebounceMs: 40,
  };
}
function configure(d = {}) { deps = { ...deps, ...d }; }

/* ----------------------------------------------------------------- state -- */

let st = fresh();
function fresh() {
  return {
    running: false, reason: 'not started', epoch: null, startedMs: null,
    watcher: null, pollTimer: null, passTimer: null, saveTimer: null, lastSaveMs: 0, dirty: false,
    files: new Map(),           // name -> { offset, statMs }
    sessions: new Map(),        // sessionId -> record
    listed: new Set(),          // sessionIds seen in a fleet.list read by this bus
    ring: [],                   // global: { seq, at, sessionId, event, ... }
    seq: 0,
    badLines: 0, replayBadLines: 0, unattributed: 0, ignoredSelf: 0, resets: 0,
    drained: 0, replayed: 0, replaySkippedFiles: 0, cursorState: null,
    lastRows: null, lastRowsAt: null,
    lastPokeMs: 0, pokeInflight: null,
    settingsCache: { at: 0, disabled: false },
  };
}

const log = (m) => { try { deps.log(m); } catch { /* a logger's throw is not ours */ } };

// The hook names each file by its LOCAL date: YYYY-MM-DD.jsonl → that day's
// local midnight in ms; null for any other name.
function nameDayMs(name) {
  const m = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/i.exec(name);
  if (!m) return null;
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return Number.isFinite(t) ? t : null;
}

/* ---------------------------------------------------------------- cursor -- */

function readCursor() {
  try {
    const j = JSON.parse(fs.readFileSync(deps.cursorPath, 'utf8'));
    if (!j || typeof j.files !== 'object') return { ok: false, reason: 'cursor has no files map' };
    return { ok: true, cursor: j };
  } catch (e) {
    return { ok: false, reason: e.code === 'ENOENT' ? 'no cursor yet' : `cursor unreadable: ${e.message}` };
  }
}

function saveCursor() {
  if (st.saveTimer) { clearTimeout(st.saveTimer); st.saveTimer = null; }
  if (!st.dirty) return { ok: true, skipped: true };
  // A day-file older than the replay window needs no cursor entry: after a
  // restart it starts at its end anyway. Without this the cursor gains one
  // entry a day, forever.
  const keepFrom = deps.now() - CURSOR_KEEP_DAYS * DAY_MS;
  const files = {};
  for (const [name, f] of st.files) {
    const day = nameDayMs(name);
    if (day !== null && day < keepFrom) continue;
    files[name] = { offset: f.offset };
  }
  const body = JSON.stringify({ v: 1, savedAt: new Date(deps.now()).toISOString(), dir: deps.dir, files }, null, 2);
  const tmp = `${deps.cursorPath}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(deps.cursorPath), { recursive: true });
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, deps.cursorPath);
    st.dirty = false;
    st.lastSaveMs = deps.now();
    return { ok: true };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    log(`[fleet] events: cursor save failed: ${e.message}`);
    return { ok: false, reason: `cursor save failed: ${e.message}` };
  }
}

// At most one cursor write a second; stop() flushes whatever is left.
function markDirty() {
  st.dirty = true;
  if (st.saveTimer || !st.running) return;
  const wait = Math.max(0, deps.cursorSaveMs - (deps.now() - st.lastSaveMs));
  st.saveTimer = setTimeout(() => { st.saveTimer = null; saveCursor(); }, wait);
  if (st.saveTimer.unref) st.saveTimer.unref();
}

/* ---------------------------------------------------------------- apply --- */

function sessionFor(sessionId, rec) {
  let s = st.sessions.get(sessionId);
  if (!s) {
    s = {
      sessionId, ppid: rec.ppid || null, firstAt: rec.at, lastAt: rec.at,
      lastEvent: null, events: [], lastStop: null, lastFailure: null, lastPrompt: null,
      promptsSinceLastStop: 0, waiting: null, mixed: false, coverage: 'reported', ended: null,
      peerPrompts: [],
      _humanDuringPending: false,
    };
    st.sessions.set(sessionId, s);
    if (st.sessions.size > deps.maxSessions) pruneSessions(sessionId);
  }
  return s;
}

// The map ceiling. Ended sessions go first (a SessionEnd, or the backstop
// ended-without-event), then the quietest — and the session being created
// NEVER goes. 1.9.41–1.9.42 sorted by lastEvent.ms alone, and a newborn has no
// lastEvent yet, so once 1,000 sessions had been replayed (2026-10-05: 977
// rate-limited `claude -p` sessions in two hours) every new session was
// evicted on its own first record: the ring still listed it, but every
// Operator row read "nothing heard yet" (seen 2026-10-07; 949 of the 1,000
// held sessions were dead).
function pruneSessions(keepId) {
  const lastMs = (s) => (s.lastEvent ? s.lastEvent.ms : (Date.parse(s.lastAt || s.firstAt || "") || 0));
  const byAge = [...st.sessions.values()]
    .filter((s) => s.sessionId !== keepId)
    .sort((a, b) => ((a.ended ? 0 : 1) - (b.ended ? 0 : 1)) || (lastMs(a) - lastMs(b)));
  while (st.sessions.size > deps.maxSessions && byAge.length) {
    const id = byAge.shift().sessionId;
    st.sessions.delete(id);
    st.listed.delete(id);
  }
}

function pendingSend(sessionId) {
  try { return !!deps.pendingSend(sessionId); } catch { return false; }
}
function selfIds() {
  try { return new Set(deps.selfSessionIds() || []); } catch { return new Set(); }
}

// One ring entry: the summary every surface shows. Text never goes in here —
// the Stop text lives on the session record only.
function pushEvent(s, entry, { silent }) {
  const e = { seq: ++st.seq, at: entry.at, sessionId: s.sessionId, event: entry.event };
  for (const k of ['type', 'reason', 'source', 'synthetic', 'basis']) if (entry[k] !== undefined && entry[k] !== null) e[k] = entry[k];
  if (silent) e.replayed = true;
  s.events.push(e);
  if (s.events.length > SESSION_RING) s.events.splice(0, s.events.length - SESSION_RING);
  st.ring.push(e);
  if (st.ring.length > deps.globalRing) st.ring.splice(0, st.ring.length - deps.globalRing);
  s.lastEvent = { event: entry.event, at: entry.at, ms: entry.ms };
  s.lastAt = entry.at;
  if (!silent) {
    const { replayed, ...out } = e;
    try { deps.emit(out); } catch (err) { log(`[fleet] events: emit threw: ${err.message}`); }
  }
  return e;
}

/** Apply one parsed hook record. Returns 'applied' | 'unattributed' | 'self'. */
function applyRecord(rec, { silent = false, self = selfIds() } = {}) {
  const sessionId = rec && typeof rec.sessionId === 'string' && rec.sessionId ? rec.sessionId : null;
  if (!sessionId) { st.unattributed++; return 'unattributed'; }
  if (self.has(sessionId)) { st.ignoredSelf++; return 'self'; }
  const p = rec.payload && typeof rec.payload === 'object' ? rec.payload : {};
  const event = rec.event || p.hook_event_name || 'unknown';
  const at = rec.at || new Date(Number(rec.ms) || deps.now()).toISOString();
  const ms = Number(rec.ms) || Date.parse(at) || deps.now();
  const s = sessionFor(sessionId, rec);
  if (rec.ppid) s.ppid = rec.ppid;
  // A real event after a synthetic end means the backstop was wrong (or the
  // session was resumed); the session is plainly alive.
  if (s.ended && s.ended.reason === 'ended-without-event' && event !== 'SessionEnd') s.ended = null;
  const entry = { event, at, ms };

  switch (event) {
    case 'Stop': {
      const text = typeof p.last_assistant_message === 'string' ? p.last_assistant_message : null;
      s.lastStop = { at, text, truncated: !!p.last_assistant_message_truncated, stopHookActive: !!p.stop_hook_active };
      s.waiting = null;
      s.mixed = s._humanDuringPending;
      s._humanDuringPending = false;
      s.promptsSinceLastStop = 0;
      break;
    }
    case 'StopFailure':
      s.lastFailure = { at, error: p.error || null };
      if (p.error_details !== undefined) s.lastFailure.errorDetails = p.error_details;
      if (typeof p.last_assistant_message === 'string') s.lastFailure.text = p.last_assistant_message;
      s.waiting = null;
      // A failed turn ends the turn: its human-during-send flag must not leak
      // onto the next clean reply. (`mixed` stays on the Stop it describes.)
      s._humanDuringPending = false;
      entry.reason = p.error || null;
      break;
    case 'Notification': {
      const type = p.notification_type || null;
      entry.type = type;
      if (type && WAITING_TYPES.test(type)) {
        s.waiting = { type, message: p.message || null, at };
        if (p.title) s.waiting.title = p.title;
      }
      // agent_completed | auth_success | quota_* and anything new: event only.
      break;
    }
    case 'UserPromptSubmit': {
      const source = p.source || null;
      const peer = peerMessagesOf(p.prompt);
      entry.source = source;
      s.lastPrompt = { at, source, ...(peer ? { peer: true } : {}) };
      s.promptsSinceLastStop++;
      s.waiting = null;
      // A message from another session (CARL's included) is a pickup, never a
      // person typing: its facts are kept for tell.js (who sent it, a hash of
      // the body), never its text.
      if (peer) {
        if (!Array.isArray(s.peerPrompts)) s.peerPrompts = [];
        for (const m of peer) s.peerPrompts.push({ at, ms, ...m });
        if (s.peerPrompts.length > PEER_PROMPTS_KEPT) s.peerPrompts.splice(0, s.peerPrompts.length - PEER_PROMPTS_KEPT);
      }
      // `mixed`: a person typed into a session while OPERATOR had a send in
      // flight. Judged when the prompt lands, read off at the next Stop. Only
      // a LIVE record is judged: a replayed or downtime-drained prompt was
      // typed before now, so what is pending now says nothing about it. No
      // real payload has carried `source` (measured); an explicit non-user
      // source is still not a person.
      if (!silent && !(ms < st.startedMs) && !peer && (!source || source === 'user') && pendingSend(sessionId)) s._humanDuringPending = true;
      break;
    }
    case 'SessionStart':
      entry.source = p.source || null;
      s.ended = null;
      s._humanDuringPending = false;   // a new boundary
      break;
    case 'SessionEnd':
      entry.reason = p.reason || 'other';
      s.ended = { at, reason: entry.reason };
      s.waiting = null;
      break;
    default:
      break;
  }
  pushEvent(s, entry, { silent });
  return 'applied';
}

/* ------------------------------------------------------------------ read -- */

function listFiles() {
  try {
    return fs.readdirSync(deps.dir).filter((n) => /\.jsonl$/i.test(n)).sort();
  } catch (e) {
    return null;
  }
}

// Read [from, upto) of a file, split into whole lines on the '\n' BYTE (so a
// multi-byte character is never cut), and return the offset just past the
// last whole line. A trailing fragment is left for the next pass.
function readLines(file, from, upto) {
  const len = Math.min(upto - from, READ_CAP);
  if (len <= 0) return { lines: [], next: from, more: false };
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  let got;
  try { got = fs.readSync(fd, buf, 0, len, from); } finally { fs.closeSync(fd); }
  const lines = [];
  let start = 0;
  for (let i = 0; i < got; i++) {
    if (buf[i] !== 0x0a) continue;
    lines.push(buf.subarray(start, i).toString('utf8'));
    start = i + 1;
  }
  let next = from + start;
  // No newline in a megabyte: that is not a record mid-write, it is junk.
  if (start === 0 && got >= PARTIAL_CAP) { st.badLines++; next = from + got; }
  return { lines, next, more: from + got < upto };
}

function parseLine(line) {
  const t = line.replace(/\r$/, '');
  if (!t.trim()) return null;
  try {
    const o = JSON.parse(t);
    if (o && typeof o === 'object' && !Array.isArray(o)) return o;
  } catch { /* fall through */ }
  st.badLines++;
  return null;
}

/**
 * One live pass over the folder: read each file's new bytes from its offset,
 * apply and emit every whole record. Returns the number of records applied.
 * (replay() below is the silent rebuild up to a stored cursor.)
 */
function pass() {
  const names = listFiles();
  if (!names) return 0;
  const self = selfIds();
  const nowMs = deps.now();
  const hotFrom = nowMs - HOT_DAYS * DAY_MS;
  let applied = 0;
  let more = false;
  const present = new Set(names);
  for (const name of [...st.files.keys()]) if (!present.has(name)) { st.files.delete(name); st.dirty = true; }
  for (const name of names) {
    let f = st.files.get(name);
    if (!f) { f = { offset: 0, statMs: 0 }; st.files.set(name, f); st.dirty = true; }   // a file born after start: all new
    // The hook appends only to today's file, so an older day-file is stat'ed
    // once a minute, not every pass (a year of files = 365 stats every 2 s).
    const day = nameDayMs(name);
    if (day !== null && day < hotFrom && nowMs - f.statMs < COLD_STAT_MS) continue;
    const file = path.join(deps.dir, name);
    let size;
    try { size = fs.statSync(file).size; } catch { continue; }
    f.statMs = nowMs;
    if (size < f.offset) {
      log(`[fleet] events: ${name} shrank (${size} < ${f.offset}) — re-reading from 0`);
      st.resets++;
      f.offset = 0;
    }
    if (size === f.offset) continue;
    let r;
    try { r = readLines(file, f.offset, size); } catch (e) { log(`[fleet] events: read ${name} failed: ${e.code || e.message}`); continue; }
    // Stamp on read: the offset moves before any record is applied.
    if (r.next !== f.offset) { f.offset = r.next; markDirty(); }
    if (r.more) more = true;
    for (const line of r.lines) {
      const rec = parseLine(line);
      if (!rec) continue;
      try { if (applyRecord(rec, { self }) === 'applied') applied++; } catch (e) { st.badLines++; log(`[fleet] events: record threw: ${e.message}`); }
    }
  }
  if (more) schedulePass(0);
  maybeSelfPoke();
  return applied;
}

// Rebuild state from what was already read before the bridge went down, so a
// restart does not forget which sessions have been heard. Silent: no emit.
// Corrupt lines met here were counted when they were first read live, so they
// go to replayBadLines — badLines must not grow with every restart.
function replay(file, upto) {
  const bad = st.badLines;
  try { replayLines(file, upto); } finally {
    st.replayBadLines += st.badLines - bad;
    st.badLines = bad;
  }
}
function replayLines(file, upto) {
  let from = 0;
  const self = selfIds();
  while (from < upto) {
    const r = readLines(file, from, upto);
    if (r.next === from) break;
    for (const line of r.lines) {
      const rec = parseLine(line);
      if (!rec) continue;
      try { if (applyRecord(rec, { silent: true, self }) === 'applied') st.replayed++; } catch { st.badLines++; }
    }
    from = r.next;
  }
}

function schedulePass(ms = deps.watchDebounceMs) {
  if (!st.running || st.passTimer) return;
  st.passTimer = setTimeout(() => { st.passTimer = null; if (st.running) pass(); }, ms);
}

/* ------------------------------------------------------------ lifecycle -- */

/**
 * start() → { ok, dir, drained, replayed, cursor, watching } | { ok:false, reason }.
 * Drains everything appended since the stored cursor (bridge downtime is not
 * lost), then watches. With no usable cursor nothing is drained: the last
 * week is rebuilt silently. A missing folder is created — the hook does too.
 */
function start() {
  stop();
  st = fresh();
  st.epoch = deps.now();
  st.startedMs = st.epoch;
  try { fs.mkdirSync(deps.dir, { recursive: true }); } catch (e) {
    st.reason = `event folder unusable: ${e.code || e.message}`;
    return { ok: false, reason: st.reason };
  }
  const names = listFiles();
  if (!names) { st.reason = `event folder unreadable: ${deps.dir}`; return { ok: false, reason: st.reason }; }

  const c = readCursor();
  const stored = c.ok ? c.cursor.files : null;
  st.cursorState = c.ok ? 'stored' : c.reason;
  const nowMs = deps.now();
  const recentFrom = nowMs - RECENT_MS;
  const replayFrom = nowMs - REPLAY_DAYS * DAY_MS;
  const plan = [];
  for (const name of names) {
    const file = path.join(deps.dir, name);
    let fst;
    try { fst = fs.statSync(file); } catch { continue; }
    const recent = fst.mtimeMs >= recentFrom;
    const day = nameDayMs(name);
    // The replay window keys on the file's NAME date as well as its mtime: a
    // session idle for a day+ in an open terminal must still be known after
    // a restart, not fall back to none-yet with a false basis.
    const inWindow = recent || (day !== null && day >= replayFrom);
    const had = stored && stored[name] && Number.isFinite(stored[name].offset) ? Math.max(0, Math.min(stored[name].offset, fst.size)) : null;
    let offset;
    let upto = 0;
    if (had !== null) {
      offset = had;                     // read before the restart: rebuilt silently; the rest drains live
      if (inWindow) upto = had;
    } else if (!stored) {
      // No usable cursor (first boot, or a corrupt one): what is on disk was
      // never promised, or the phones already saw it. Rebuild it silently and
      // start at the end — never a day of live frames in one burst.
      offset = fst.size;
      if (inWindow) upto = fst.size;
    } else {
      // The cursor is good but never saw this file: one born during downtime
      // is drained whole; an old one is history the bus never promised.
      offset = recent ? 0 : fst.size;
    }
    st.files.set(name, { offset, statMs: 0 });   // statMs 0: the first pass stats every file
    if (upto > 0) plan.push({ name, file, upto });
    st.dirty = true;
  }
  let planBytes = plan.reduce((n, p) => n + p.upto, 0);
  while (planBytes > REPLAY_BYTES_CAP && plan.length > 1) { planBytes -= plan.shift().upto; st.replaySkippedFiles++; }
  if (st.replaySkippedFiles) log(`[fleet] events: rebuild capped at ${REPLAY_BYTES_CAP} bytes — the ${st.replaySkippedFiles} oldest file(s) left out`);
  for (const p of plan) {
    try { replay(p.file, p.upto); } catch (e) { log(`[fleet] events: replay ${p.name} failed: ${e.message}`); }
  }
  if (!c.ok) log(`[fleet] events: no usable cursor (${c.reason}) — rebuilt ${st.replayed} records silently`);

  st.running = true;
  st.reason = null;
  st.drained = pass();

  try {
    st.watcher = fs.watch(deps.dir, { persistent: false }, (_ev, name) => {
      if (name && !/\.jsonl$/i.test(String(name))) return;
      schedulePass();
    });
    st.watcher.on('error', (e) => {
      log(`[fleet] events: watch lost (${e.message}) — polling every ${deps.pollMs} ms`);
      try { st.watcher.close(); } catch { /* ignore */ }
      st.watcher = null;
    });
  } catch (e) {
    st.watcher = null;
    log(`[fleet] events: fs.watch failed (${e.message}) — polling every ${deps.pollMs} ms`);
  }
  if (deps.pollMs > 0) {
    st.pollTimer = setInterval(() => { if (st.running) pass(); }, deps.pollMs);
    if (st.pollTimer.unref) st.pollTimer.unref();
  }
  // Always leave a cursor behind, even for an empty folder: without one the
  // next boot would take a file born during downtime as "no usable cursor"
  // and rebuild it silently instead of draining it.
  st.dirty = true;
  saveCursor();
  return { ok: true, dir: deps.dir, drained: st.drained, replayed: st.replayed, cursor: st.cursorState, watching: st.watcher ? 'fs.watch + poll' : 'poll only' };
}

/** Stop watching and flush the cursor. Records stay readable until start(). */
function stop() {
  const was = st.running;
  st.running = false;
  if (st.watcher) { try { st.watcher.close(); } catch { /* ignore */ } st.watcher = null; }
  if (st.pollTimer) { clearInterval(st.pollTimer); st.pollTimer = null; }
  if (st.passTimer) { clearTimeout(st.passTimer); st.passTimer = null; }
  if (was) saveCursor();
  else if (st.saveTimer) { clearTimeout(st.saveTimer); st.saveTimer = null; }
  if (was) st.reason = 'stopped';
}

function active() { return st.running; }

/* ------------------------------------------------------- liveness poke --- */

// A fleet read the backstop may act on: complete rows only. agents.js answers
// ok:true + status:'partial' when `claude agents --json` failed (registry
// fallback) or the process table did — its rows then MISS live sessions, so
// for marking ends it counts as a failed read. A plain array (tests) is whole.
function rowsOf(r) {
  if (Array.isArray(r)) return { rows: r };
  if (r && r.ok === true && Array.isArray(r.peers)) {
    if (r.status === undefined || r.status === null || r.status === 'done') return { rows: r.peers };
    return { partial: r.reason || `status ${r.status}` };
  }
  return { failed: (r && r.reason) || 'no rows' };   // a failed or unknown read is NOT an empty fleet
}

const ENDED = 'ended-without-event';

/**
 * Liveness backstop. Reads fleet.list rows and marks every session that had
 * events, is not listed now, and has no SessionEnd → ended-without-event,
 * with its basis named:
 *   - listed earlier in this run, gone now → live emit, at = now;
 *   - last heard before this bridge run → SILENT, at = its last event's time
 *     (synthetic ends are not persisted, so every restart re-marks the dead;
 *     the phones must not get N stale frames per Update tap);
 *   - heard this run, never listed, silent for graceMs → live emit. A -p
 *     child or a fast kill can come and go between two polls; without this
 *     the self-poke would read the fleet forever.
 * A brand-new session racing its registry file (heard < graceMs ago, never
 * listed) is left alone. A failed or partial read marks nothing, and neither
 * does a bus that is not running.
 */
function poke() {
  if (!st.running) return Promise.resolve({ ok: false, status: 'refused', reason: `event bus off: ${st.reason}`, marked: 0 });
  if (st.pokeInflight) return st.pokeInflight;
  st.lastPokeMs = deps.now();
  const p = (async () => {
    let r;
    try { r = await deps.agentsList(); } catch (e) { return { ok: false, status: 'error', reason: `agentsList threw: ${e.message}`, marked: 0 }; }
    const read = rowsOf(r);
    if (read.failed) return { ok: false, status: 'error', reason: `fleet read failed: ${read.failed} — nothing marked`, marked: 0 };
    if (read.partial) return { ok: false, status: 'refused', reason: `fleet read partial: ${read.partial} — nothing marked`, marked: 0 };
    if (!st.running) return { ok: false, status: 'refused', reason: `event bus off: ${st.reason}`, marked: 0 };
    const rows = read.rows;
    st.lastRows = rows;
    st.lastRowsAt = deps.now();
    const live = new Set(rows.map((x) => x && x.sessionId).filter(Boolean));
    for (const id of live) if (st.sessions.has(id)) st.listed.add(id);
    let marked = 0;
    let silentMarked = 0;
    const nowMs = deps.now();
    const nowAt = new Date(nowMs).toISOString();
    for (const s of st.sessions.values()) {
      if (s.ended || live.has(s.sessionId)) continue;
      const lastMs = s.lastEvent ? s.lastEvent.ms : 0;
      const wasListed = st.listed.has(s.sessionId);
      const preBoot = !!st.startedMs && lastMs < st.startedMs;
      const quiet = lastMs < nowMs - deps.graceMs;
      if (!wasListed && !preBoot && !quiet) continue;
      let at = nowAt;
      let ms = nowMs;
      let basis;
      let silent = false;
      if (wasListed) {
        basis = 'listed earlier in this bridge run, not listed now';
      } else if (preBoot) {
        basis = 'not listed after bridge restart';
        if (s.lastEvent) { at = s.lastEvent.at; ms = s.lastEvent.ms; }
        silent = true;
      } else {
        basis = `never listed; nothing heard for ${Math.round(deps.graceMs / 1000)} s`;
      }
      s.ended = { at, reason: ENDED, basis };
      s.waiting = null;
      pushEvent(s, { event: ENDED, at, ms, synthetic: true, basis }, { silent });
      st.listed.delete(s.sessionId);
      marked++;
      if (silent) silentMarked++;
    }
    return { ok: true, status: 'done', reason: null, marked, silent: silentMarked };
  })().finally(() => { st.pokeInflight = null; });
  st.pokeInflight = p;
  return p;
}

// The bus pokes itself at most once per pokeMs, and only while some session
// it heard from is not yet ended (otherwise there is nothing to mark).
function maybeSelfPoke() {
  if (!st.running || !(deps.pokeMs > 0)) return;
  if (deps.now() - st.lastPokeMs < deps.pokeMs) return;
  let open = false;
  for (const s of st.sessions.values()) if (!s.ended) { open = true; break; }
  if (open) poke().catch(() => {});
}

/* ------------------------------------------------------------- answers --- */

function copyRecord(s) {
  const { _humanDuringPending, ...out } = s;
  return { ...out, events: s.events.map((e) => ({ ...e })), peerPrompts: (s.peerPrompts || []).map((x) => ({ ...x })) };
}

/** The session's record, or null when it has never been heard. */
function overlayFor(sessionId) {
  const s = st.sessions.get(sessionId);
  return s ? copyRecord(s) : null;
}

function hooksDisabled() {
  const now = deps.now();
  if (now - st.settingsCache.at < 30_000) return st.settingsCache.disabled;
  let disabled = false;
  try { disabled = JSON.parse(fs.readFileSync(deps.settingsPath, 'utf8')).disableAllHooks === true; } catch { disabled = false; }
  st.settingsCache = { at: now, disabled };
  return disabled;
}

/**
 * Coverage of one fleet.list row, with its basis in exact words:
 *   reported         — at least one event heard from this session
 *   no-hook-coverage — this session cannot run user hooks (why, by name)
 *   none-yet         — could, has not yet
 * `row.settingSourcesEmpty` is the tag the bridge sets on its own
 * `--setting-sources ""` children (lib/claude.js recap, forever claude-sub).
 */
function coverageFor(row) {
  const s = row && st.sessions.get(row.sessionId);
  if (s) return { state: 'reported', lastAt: s.lastAt, lastEvent: s.lastEvent ? s.lastEvent.event : null };
  const ep = row && row.entrypoint;
  if (ep && ep !== 'cli' && ep !== 'sdk-cli') return { state: 'no-hook-coverage', basis: `entrypoint ${ep} (not cli/sdk-cli)` };
  if (row && row.settingSourcesEmpty === true) return { state: 'no-hook-coverage', basis: BASIS_SETTING_SOURCES };
  if (hooksDisabled()) return { state: 'no-hook-coverage', basis: BASIS_DISABLED };
  return { state: 'none-yet', basis: BASIS_NONE_YET };
}

function coverageCounts() {
  if (!st.lastRows) return { reported: st.sessions.size, noneYet: null, noHook: null, basis: 'no fleet read yet — reported counts every session heard' };
  const c = { reported: 0, noneYet: 0, noHook: 0, basis: `fleet.list rows at ${new Date(st.lastRowsAt).toISOString()}` };
  for (const row of st.lastRows) {
    const v = coverageFor(row).state;
    if (v === 'reported') c.reported++; else if (v === 'none-yet') c.noneYet++; else c.noHook++;
  }
  return c;
}

/**
 * fleet.events. `since` = a seq from an earlier answer (events after it,
 * oldest first, paged by `limit`); without it, the newest `limit`.
 * `epoch` (optional) = the bus epoch that seq came from; a different one is
 * refused, because seqs restart with the bridge.
 */
function list({ since, sessionId, kinds, limit, epoch } = {}) {
  const lim = Math.max(1, Math.min(LIST_MAX, Number(limit) || 100));
  const bus = { active: st.running, reason: st.running ? null : st.reason, epoch: st.epoch };
  const base = {
    files: {
      dir: deps.dir, count: st.files.size, badLines: st.badLines, replayBadLines: st.replayBadLines,
      unattributed: st.unattributed, ignoredSelf: st.ignoredSelf, drained: st.drained, replayed: st.replayed,
      replaySkippedFiles: st.replaySkippedFiles, cursor: st.cursorState,
    },
    bus,
  };
  if (epoch !== undefined && epoch !== null && Number(epoch) !== st.epoch) {
    return { ok: false, status: 'refused', reason: `cursor from an earlier bridge run (epoch ${epoch}, now ${st.epoch})`, cursor: st.seq, ...base };
  }
  let sinceN = null;
  if (since !== undefined && since !== null && since !== '') {
    sinceN = Number(since);
    if (!Number.isInteger(sinceN) || sinceN < 0) return { ok: false, status: 'refused', reason: `since must be a seq number, got ${String(since).slice(0, 40)}`, cursor: st.seq, ...base };
    if (sinceN > st.seq) return { ok: false, status: 'refused', reason: `cursor ahead of the bus (since ${sinceN}; newest is ${st.seq})`, cursor: st.seq, ...base };
    const oldest = st.ring.length ? st.ring[0].seq : st.seq + 1;
    if (sinceN < oldest - 1) return { ok: false, status: 'refused', reason: `cursor expired (since ${sinceN}; oldest kept is ${oldest})`, cursor: st.seq, ...base };
  }
  const kindSet = kinds ? new Set((Array.isArray(kinds) ? kinds : String(kinds).split(',')).map((k) => String(k).trim()).filter(Boolean)) : null;
  const sid = sessionId ? String(sessionId) : null;
  const match = st.ring.filter((e) => (sinceN === null || e.seq > sinceN)
    && (!sid || e.sessionId === sid || (sid.length >= 8 && e.sessionId.startsWith(sid)))
    && (!kindSet || kindSet.has(e.event)));
  let events;
  let cursor = st.seq;
  if (sinceN !== null) {
    events = match.slice(0, lim);
    if (match.length > lim) cursor = events[events.length - 1].seq;
  } else {
    events = match.slice(-lim);
  }
  return {
    ok: true, status: 'done', reason: null,
    cursor, events: events.map((e) => ({ ...e })),
    folded: 0, truncated: match.length - events.length,
    coverage: coverageCounts(),
    ...base,
  };
}

module.exports = {
  configure, start, stop, active, poke, overlayFor, coverageFor, list,
  EVENTS_DIR, CURSOR_PATH, BASIS_SETTING_SOURCES, BASIS_DISABLED, BASIS_NONE_YET,
  peerMessagesOf, bodySha,
  _internals: {
    applyRecord, pass, readCursor, saveCursor, readLines, nameDayMs, state: () => st,
    reset: () => { stop(); st = fresh(); deps = defaults(); },
  },
};
