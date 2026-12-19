'use strict';
// other-clis.js — CARL's eyes on Lenny's NON-Claude CLI sessions (Codex, Grok
// Build, Antigravity, opencode, Muse), read from each CLI's own store.
//
// Async parent of tools/scan-other-clis.js (the child does the synchronous
// sqlite/file reads, so the bridge's event loop never waits on a 400 MB store or
// a wedged mount). This file adds what needs the bridge's own knowledge:
//   - LIVENESS: is this conversation open in a terminal, mid-turn, or just used?
//     Joined from the process table, the CLI's own busy evidence and (Codex) the
//     OS-held writer locks the existing native reader finds. Conservative: any
//     doubt reads as "live", and a live session is never resumed headless.
//   - OWNERSHIP: a conversation a Mothership card holds is that card's (use
//     card_send); the Hub agents, agent-bridge and CARL's own helm threads are
//     other systems' conversations and are not Carl's to resume.
// No model call, no message, no write here. fleet.tellAny (tell-any.js) is the
// only thing that sends, and it re-checks all of this fresh before it does.
const { execFile } = require('child_process');
const path = require('path');
const scanLib = require('./other-clis-scan');

const { LABEL } = scanLib;
const ACTIVE_WINDOW_MS = 3 * 60_000;      // used this recently -> treat as live
const OPEN_WINDOW_MS = 30 * 60_000;       // a terminal of this CLI is open and it was used within this -> cannot tell which window
const STORE_BUSY_WINDOW_MS = 15 * 60_000; // a store's "turn in progress" older than this with no process is a crashed run
const OWN_GRACE_MS = 5_000;
// Conversations that belong to another system: resuming one would hijack it.
const PROTECTED = Object.freeze([
  [/mothership-agents/i, "a Agent Hub agent's conversation (ask it with hub_ask)"],
  [/[\\/]agent-bridge([\\/]|$)/i, "agent-bridge's folder (walled off from CARL)"],
  [/[\\/]mothership-operator([\\/]|$)/i, "CARL's own helm conversation"],
]);

const ageS = (ms, now) => (ms ? Math.max(0, Math.round((now - ms) / 1000)) : null);
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const compact = (cli, id) => `${cli}:${id}`;

/**
 * Join one scanned row with liveness + ownership. Pure.
 * ctx = { procs, procsOk, now, bridgePid, codexLive (Set|null), cards [], ownDone (Map "cli:id" -> ms) }
 */
function decorate(row, ctx) {
  const now = ctx.now;
  const id = String(row.sessionId);
  const idl = id.toLowerCase();
  const age = row.lastActiveMs ? now - row.lastActiveMs : null;
  const procs = (ctx.procs || []).filter((p) => p.cli === row.cli);
  const owns = ctx.ownDone && ctx.ownDone.get(compact(row.cli, id));
  const ownRecently = owns && now - owns < ACTIVE_WINDOW_MS + OWN_GRACE_MS && row.lastActiveMs <= owns + OWN_GRACE_MS;

  let live = { state: 'idle', basis: 'no process names it, no lock, and it has been quiet' };
  const named = procs.find((p) => p.ids.includes(idl));
  if (named) {
    live = {
      state: 'live',
      basis: named.ppid === ctx.bridgePid ? `a Mothership run holds it (pid ${named.pid})`
        : named.headless ? `a headless ${LABEL[row.cli]} run is in flight (pid ${named.pid})`
          : `a ${LABEL[row.cli]} terminal has it open (pid ${named.pid})`,
    };
  } else if (row.cli === 'codex' && ctx.codexLive && ctx.codexLive.has(idl)) {
    live = { state: 'live', basis: 'Codex holds its writer lock (the desktop app or a terminal has the thread open)' };
  } else if (row.storeBusy === true && age != null && age < STORE_BUSY_WINDOW_MS && (procs.length > 0 || !ctx.procsOk)) {
    live = { state: 'live', basis: `its own store shows a turn in progress (${Math.round(age / 1000)} s ago)` };
  } else if (age != null && age < ACTIVE_WINDOW_MS && !ownRecently) {
    live = { state: 'recent', basis: `used ${Math.round(age / 1000)} s ago` };
  } else if (row.ended !== true && age != null && age < OPEN_WINDOW_MS && procs.some((p) => !p.headless && p.ppid !== ctx.bridgePid)
    && !(row.cli === 'codex' && ctx.codexLive)) {
    live = { state: 'recent', basis: `a ${LABEL[row.cli]} terminal is open and this session was used ${Math.round(age / 60000)} min ago (cannot tell which window)` };
  } else if (!ctx.procsOk && age != null && age < OPEN_WINDOW_MS) {
    live = { state: 'unknown', basis: 'the process table could not be read, so an open terminal cannot be ruled out' };
  }

  const card = (ctx.cards || []).find((c) => c && c.nativeSessionId && String(c.nativeSessionId).toLowerCase() === idl);
  const prot = PROTECTED.find(([re]) => re.test(String(row.cwd || '')));
  let tellable;
  if (card) tellable = { ok: false, reason: `a Mothership card holds this conversation (key ${card.key}): use card_send, never a second run beside it` };
  else if (prot) tellable = { ok: false, reason: `this is ${prot[1]}; it is not Lenny's own session to resume` };
  else if (live.state !== 'idle') tellable = { ok: false, reason: `looks live: ${live.basis}` };
  else tellable = { ok: true, reason: null };

  return {
    sessionId: compact(row.cli, id), nativeSessionId: id, cli: row.cli, label: LABEL[row.cli], kind: 'other-cli',
    title: row.title || null, cwd: row.cwd || null, model: row.model || null,
    lastActiveAt: iso(row.lastActiveMs), lastActiveAgeS: ageS(row.lastActiveMs, now),
    live: live.state !== 'idle', liveState: live.state, liveBasis: live.basis,
    storeBusy: row.storeBusy == null ? null : !!row.storeBusy,
    owner: card ? `mothership-card:${card.key}` : prot ? 'other-system' : 'lenny',
    tellable: tellable.ok, tellableWhy: tellable.reason, source: row.source,
    // The raw ms is what the tell path compares; it never reaches the wire (see wire()).
    _lastActiveMs: row.lastActiveMs || 0,
  };
}

const wire = (r) => { const { _lastActiveMs, ...rest } = r; return rest; };

function createOtherClis({
  run = execFile, now = Date.now, platform = process.platform, nodePath = process.execPath,
  script = path.join(__dirname, '..', '..', 'tools', 'scan-other-clis.js'),
  bridgePid = process.pid, codexLive = null, cards = () => [], ttlMs = 5_000, timeoutMs = 25_000,
} = {}) {
  let cached = null;
  let cachedAt = 0;
  let pending = null;
  const ownDone = new Map();   // "cli:id" -> ms this bridge's own tellAny run finished

  function child(req, ms = timeoutMs) {
    return new Promise((resolve) => {
      let args = [script, JSON.stringify(req)];
      try {
        run(nodePath, args, { windowsHide: true, timeout: ms, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, out) => {
          if (err) return resolve({ ok: false, reason: err.killed ? `the session scan timed out after ${Math.round(ms / 1000)} s` : `the session scan failed: ${String(err.message || err).slice(0, 80)}` });
          try { resolve(JSON.parse(String(out || '').trim().split('\n').pop())); } catch { resolve({ ok: false, reason: 'the session scan returned nothing readable' }); }
        });
      } catch (e) { resolve({ ok: false, reason: `the session scan could not start: ${String(e && e.message || e).slice(0, 80)}` }); }
    });
  }

  async function liveCodex() {
    if (typeof codexLive !== 'function') return null;
    try {
      const r = await codexLive();
      if (!r) return null;
      // Only a read that says it worked counts as "no other lock": an unreadable lock table is "unknown".
      if (r.ok === false) return null;
      const ids = (r.rows || []).map((x) => String(x.nativeSessionId || '').toLowerCase()).filter(Boolean);
      return new Set(ids);
    } catch { return null; }
  }

  function ctxFor(base, codexSet, cardList) {
    return { procs: base.procs || [], procsOk: base.procsOk !== false, now: base.asOf || now(), bridgePid, codexLive: codexSet, cards: cardList, ownDone };
  }
  function cardRows() { try { return (cards() || []).filter((c) => c && c.nativeSessionId); } catch { return []; } }

  async function readList() {
    if (platform !== 'win32') return { ok: true, supported: false, rows: [], asOf: new Date(now()).toISOString() };
    const [base, codexSet] = await Promise.all([child({ op: 'scan' }), liveCodex()]);
    if (base.ok === false || !Array.isArray(base.rows)) return { ok: false, rows: [], error: base.reason || 'the session scan failed' };
    const ctx = ctxFor(base, codexSet, cardRows());
    const rows = base.rows.map((r) => wire(decorate(r, ctx)));
    const errs = Object.entries(base.errors || {}).map(([k, v]) => `${k}: ${v}`);
    if (base.procsOk === false) errs.push(base.procsError || 'process table unreadable');
    return {
      ok: errs.length === 0, rows, supported: true, asOf: new Date(base.asOf || now()).toISOString(),
      errors: errs, skipped: base.skipped || {}, absent: base.absent || [], processes: { ok: base.procsOk !== false, count: (base.procs || []).length },
      codexLocks: codexSet ? 'read' : 'unread',
    };
  }

  /** The board rows for fleet.list. Cached a few seconds; concurrent callers share one scan. */
  function list({ fresh = false } = {}) {
    if (!fresh && cached && now() - cachedAt < ttlMs) return Promise.resolve({ ...cached, cached: true });
    if (pending) return pending;
    pending = readList().then((r) => { cached = r; cachedAt = now(); return r; }).finally(() => { pending = null; });
    return pending;
  }

  /** One exact session, read fresh (never the cache): {ok, row|null, reason}. */
  async function lookup({ cli, sessionId }) {
    const c = scanLib.normCli(cli);
    if (!c) return { ok: false, row: null, reason: `unknown CLI "${String(cli || '').slice(0, 30)}" (codex, grok, antigravity, opencode or muse)` };
    const [base, codexSet] = await Promise.all([child({ op: 'lookup', cli: c, sessionId }), c === 'codex' ? liveCodex() : null]);
    if (base.ok === false) return { ok: false, row: null, reason: base.reason };
    if (!base.row) return { ok: true, row: null, reason: base.error || `no ${LABEL[c]} session ${String(sessionId).slice(0, 12)} on this machine` };
    return { ok: true, row: decorate(base.row, ctxFor(base, codexSet, cardRows())), error: base.error || null };
  }

  /** Recent turns of one session, read fresh from its own store. */
  async function peek({ cli, sessionId, lines }) {
    const c = scanLib.normCli(cli);
    if (!c) return { ok: false, reason: `unknown CLI "${String(cli || '').slice(0, 30)}"` };
    const r = await child({ op: 'peek', cli: c, sessionId, lines });
    return r && typeof r === 'object' ? r : { ok: false, reason: 'the session scan returned nothing' };
  }

  /** A run this bridge just finished on that conversation: its own write is not "someone else is using it". */
  function markOwn(cli, sessionId) { ownDone.set(compact(cli, sessionId), now()); if (ownDone.size > 200) ownDone.delete(ownDone.keys().next().value); }
  function invalidate() { cached = null; cachedAt = 0; }

  /** A row by `cli:id`, a bare native id, or an 8-character short id, from the (cached) list. */
  async function find(q) {
    const l = await list({});
    const s = String(q == null ? '' : q).trim().toLowerCase();
    if (!s) return { ok: false, reason: 'sessionId required' };
    const hits = (l.rows || []).filter((r) => r.sessionId.toLowerCase() === s || r.nativeSessionId.toLowerCase() === s
      || (s.length >= 8 && !s.includes(':') && r.nativeSessionId.toLowerCase().startsWith(s)));
    if (hits.length === 1) return { ok: true, row: hits[0], list: l };
    if (hits.length > 1) return { ok: false, reason: `sessionId ambiguous: ${hits.length} sessions match ${s.slice(0, 20)} — use cli:fullId` };
    // An older conversation than the board lists: an exact cli:id is read straight from its store.
    const m = /^([a-z-]+):([A-Za-z0-9_-]{6,80})$/.exec(s);
    if (m && scanLib.normCli(m[1])) {
      const one = await lookup({ cli: m[1], sessionId: String(q).trim().slice(String(q).trim().indexOf(':') + 1) });
      if (one.ok && one.row) return { ok: true, row: wire(one.row), list: l };
    }
    return { ok: false, reason: `unknown other-CLI session ${s.slice(0, 24)}`, list: l };
  }

  return { list, lookup, peek, find, markOwn, invalidate, wire };
}

module.exports = { createOtherClis, decorate, wire, PROTECTED, ACTIVE_WINDOW_MS, OPEN_WINDOW_MS, STORE_BUSY_WINDOW_MS };
