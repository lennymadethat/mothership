// The operator's verb table — ONE contract any helm or button calls.
//
// Slice 1 holds the two READ verbs: fleet.list and fleet.peek. They write,
// spawn, signal, message and close nothing. Slice 2 adds the GUI hand's verbs
// (hand.*); lib/hand.js owns the process, the holder and every rule, and these
// rows only pass the call through. Slice 3 adds a third read, fleet.events
// (what the hook bus heard; lib/fleet/events.js). The table shape {name, params,
// irreversible, needsSaid, run} is the one every later verb uses, so the
// phone, the MCP server (slice 4) and any helm get identical behaviour and
// identical refusals from day one.
//
// Every result has the law-2 shape: { ok, status: done|partial|error|refused|
// busy|held|stopped|locked, reason }. A refusal names its reason; a partial
// names what was missing; nothing returns an empty success.
const fleet = require('../fleet/agents');
const tailer = require('../fleet/transcript-tail');
const hand = require('../hand');
// Slice 4.0: the de-elevation launch probe. lib/operator/launch.js owns
// operator-launch.exe's lifecycle; this row only passes op.probe through.
// Read-only (writes just the exe stamp + data/operator/launch-probe.json),
// High-only, Lenny-driven; it spawns cmd/whoami, never claude.
const launch = require('./launch');
// Slice 3: the zero-token event bus. Read-only here — fleet.events lists what
// the hook heard, fleet.peek carries one session's ring. bridge.js configures
// and starts it; requiring it starts nothing. Required inside a net, like
// bridge.js does: a broken events.js costs the bus, never the verb table (an
// unguarded require here would take the whole bridge down at boot).
let events = null;
let eventsLoadError = null;
try { events = require('../fleet/events'); } catch (e) { eventsLoadError = e.message; }
const busNotLoaded = () => `event bus OFF: events.js did not load: ${eventsLoadError}`;
// Slice 4.3: CARL's helm glue. Same net: a broken brain.js costs only CARL's
// op.* verbs (refused by name), never the rest of the table.
let brain = null;
let brainLoadError = null;
try { brain = require('./brain'); } catch (e) { brainLoadError = e.message; }
const brainNotLoaded = (name) => ({ ok: false, status: 'refused', reason: `${name}: CARL OFF: brain.js did not load: ${brainLoadError}` });
// Slice 5: the tell ledger (lib/operator/tell.js) — fleet.await reads it, and
// op.tell.policy / op.tell.allow read and write the SendMessage gate's policy
// (scripts/sendmessage-gate.mjs). Same net: a broken tell.js costs these
// rows (refused by name), never the table.
let tell = null;
let tellLoadError = null;
try { tell = require('./tell'); } catch (e) { tellLoadError = e.message; }
const tellNotLoaded = (name) => ({ ok: false, status: 'refused', reason: `${name}: the tell ledger is OFF: tell.js did not load: ${tellLoadError}` });

// The MCP door (D3): a call arriving through it carries caller 'operator'.
// op.start / op.say / op.stop / op.desk / op.orders.set / op.interrupt are
// Lenny's (phone or desktop), never CARL's own. Slice 6 opens the door to the
// hands (fleet.spawn / fleet.wrap / fleet.stop / card.send / card.stop); an
// IRREVERSIBLE verb is never reachable through it — dispatch refuses it for
// the operator caller before any verifier runs — UNLESS its row carries its
// own operator path (`operatorRun`). Since 2026-10-22 fleet.close does: CARL
// closes through lib/fleet/operator-close.js (his own idle workers, or what
// Lenny's newest desk message names; wrap first; never busy, never a session
// Lenny is in), never through the phone's needsSaid path.
const isOperator = (p) => String((p && p.caller) || '').trim().toLowerCase() === 'operator';
const notThroughDoor = (name) => ({ ok: false, status: 'refused', reason: `${name} is not reachable through the MCP door (caller operator): the door is read-only` });

// Slice 6: spawn, wrap, close. bridge.js seats the live pieces through
// setFleetOps() in the operator boot block (cfg.operator.enabled): the spawner
// (lib/fleet/spawn.js), the headroom verdict (lib/fleet/headroom.js), the
// closer (lib/fleet/close.js), the consent reader over desk.jsonl (read-only)
// and the card hands (session.create / runPrompt with noQueue / claude.stop).
// Each one is optional: a piece that did not load or is not seated costs only
// its own verbs, refused by name — never "unknown verb", never the table.
let ops = {};
const opsOff = (name, piece) => {
  const why = ops.loadErrors && ops.loadErrors[piece];
  return { ok: false, status: 'refused', reason: why ? `${name}: ${piece} did not load: ${why}` : `${name}: ${piece} is not running (CARL is OFF: the slice-6 hands are seated only when cfg.operator.enabled is true)` };
};
function setFleetOps(o) { ops = o && typeof o === 'object' ? { ...o } : {}; }

// Slice 8b: the Agent Hub door (lib/operator/hub.js). bridge.js seats it
// in the operator boot block — ON with CARL's bearer, or OFF with the reason
// (an OFF door still answers every call, refusing by name and logging it).
// Unseated (CARL is OFF), every hub.* row refuses by name, never "unknown verb".
let hubDoor = null;
let hubUnseated = 'the Hub door is not seated (CARL is OFF: it is built only when cfg.operator.enabled is true)';
// Slice 25: CARL's schedule and notify doors (lib/operator/doors.js), seated by bridge.js in the operator boot block.
let doors = null;
let doorsUnseated = 'the schedule and notify doors are not seated (CARL is OFF: they are built only when cfg.operator.enabled is true)';
function setDoors(d, reason = null) {
  doors = d && typeof d === 'object' ? d : null;
  if (!doors) doorsUnseated = reason ? `the schedule and notify doors are OFF: ${reason}` : 'the schedule and notify doors are not seated (CARL is OFF: they are built only when cfg.operator.enabled is true)';
}

function setHubDoor(door, reason = null) {
  hubDoor = door && typeof door.ask === 'function' ? door : null;
  if (!hubDoor) hubUnseated = reason || 'the Hub door is not seated';
}
const hubOff = (name) => ({ ok: false, status: 'refused', reason: `${name}: ${hubUnseated}` });

// The consent rule for each needsSaid verb: which words in Lenny's own desk
// message count as "do it". A verb with no rule here is never verified.
// 'end' is too common a word to count alone ("near the end of its task"): it
// counts only right before the target's name ("end scratch-peer").
const CONSENT_WORDS = Object.freeze({
  'fleet.close': { re: /\b(close|closes|closing|kill|shut|shutdown)\b/i, endBeforeName: true, says: 'to close' },
});
// A clause that names the target and says the verb still does not count when
// it also says not to: "do NOT close rir", "keep rir, don't close it".
const NEGATION_RE = /\b(don['’]?t|do not|never|not|no|keep|leave|hold off|wait)\b/i;
const RECEIPT_WINDOW_MS = 10 * 60_000;
// Slice 8a: a 'telegram' row is Lenny's own desk message too — the lane
// (lib/operator/telegram.js) accepted it only from TG_CHAT_ID_LENNY, and the
// mint went through the same client door (said.js), so it is judged exactly
// like a phone row: "close fleet-line-count" from Telegram is a receipt.
const RECEIPT_CLIENTS = new Set(['phone', 'desktop', 'telegram']);

/**
 * The needsSaid verifier (D10, slice 6): consent = Lenny's OWN desk message.
 * A row of kind 'said' in data/operator/desk.jsonl, from a phone, desktop or
 * (slice 8a) telegram client, at most 10 minutes old, with ONE clause that names the target as a
 * whole word (its name, so 'rir' is never 'rir-dev', or a 6+ character
 * sessionId prefix), says to do the verb, and does not say not to. One
 * message closes a target once: markUsed() records the use after a close ran,
 * and a second close of that target on the same saidId is refused. The
 * operator caller never passes (dispatch refuses it before any verifier runs).
 *
 * Honest note: this is a correctness guard against the model inventing
 * consent — an event batch, a peer message or CARL's own words cannot mint a
 * 'said' row (said.js G5). It is not a wall: a process running as lenny can
 * append a row to desk.jsonl itself.
 *
 * readDesk({sinceTs}) → {ok, turns:[rows]}; resolve({sessionId|name}) →
 * {ok, row} (fleet.resolveTarget); now() → ms; oplog (optional) — each use
 * is written as a 'receipt-used' finding and read back, so a restart inside
 * the window does not make a used message new again.
 */
function createDeskVerifier({ readDesk, resolve, now = Date.now, windowMs = RECEIPT_WINDOW_MS, oplog = null } = {}) {
  const lower = (v) => String(v == null ? '' : v).toLowerCase();
  const used = new Map();   // `${saidId}|id:<sessionId>` / `${saidId}|name:<name>` -> ts of the close
  async function targetOf(params) {
    const raw = params.sessionId || params.name || params.target || null;
    const t = { raw, name: params.name || null, sessionId: params.sessionId || null };
    if (typeof resolve === 'function' && raw) {
      try {
        const q = params.sessionId ? { sessionId: params.sessionId } : params.name ? { name: params.name } : { sessionId: params.target };
        let r = await resolve(q);
        // desk_receipt's target may be a name as easily as an id.
        if ((!r || !r.ok) && !params.sessionId && !params.name && params.target) r = await resolve({ name: params.target });
        if (r && r.ok && r.row) { t.name = r.row.name || t.name; t.sessionId = r.row.sessionId || t.sessionId; }
      } catch { /* the raw words are still matched */ }
    }
    return t;
  }
  // Clauses: split at sentence ends, ';', ',' and but/then — never at a '.'
  // inside a word like a.b. Words: surrounding punctuation stripped; inner
  // . _ - : stay, so 'rir-dev' is one word and never names 'rir'.
  const clausesOf = (text) => lower(text).split(/[;!?\n]+|\.(?=\s|$)|,|\bbut\b|\bthen\b/).map((c) => c.trim()).filter(Boolean);
  const wordsOf = (s) => lower(s).split(/\s+/).map((w) => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')).filter(Boolean);
  // Where in `words` the target is named (the index of its first word).
  function namedAt(t, words) {
    const at = [];
    const seqs = [];
    if (t.name) seqs.push(wordsOf(t.name));
    else if (!t.sessionId && t.raw) seqs.push(wordsOf(t.raw));
    for (const seq of seqs) {
      if (!seq.length) continue;
      for (let i = 0; i + seq.length <= words.length; i++) if (seq.every((w, j) => words[i + j] === w)) at.push(i);
    }
    const id = lower(t.sessionId || '');
    if (id) words.forEach((w, i) => { if (/^[0-9a-f-]{6,}$/.test(w) && id.startsWith(w)) at.push(i); });
    return at;
  }
  // -> {ok:true} | {ok:false, why:'name'|'word'|'negated'}: the first clause
  // that names the target, says the verb and carries no negation counts.
  function judge(rule, t, text) {
    let named = false;
    let said = false;
    for (const clause of clausesOf(text)) {
      const words = wordsOf(clause);
      const at = namedAt(t, words);
      if (!at.length) continue;
      named = true;
      if (!rule.re.test(clause) && !(rule.endBeforeName && at.some((i) => words[i - 1] === 'end'))) continue;
      said = true;
      if (NEGATION_RE.test(clause)) continue;
      return { ok: true, clause };
    }
    return { ok: false, why: !named ? 'name' : !said ? 'word' : 'negated' };
  }
  const label = (t) => t.name || (t.sessionId ? String(t.sessionId).slice(0, 8) : String(t.raw || 'the target'));
  const whyWords = (rule, t, why) => (why === 'name' ? `receipt does not name ${label(t)}`
    : why === 'word' ? `receipt does not say ${rule.says}`
      : `receipt says not ${rule.says} ${label(t)} (a not/don't/never/keep/leave/wait in the same clause)`);
  const useKeys = (saidId, t) => [
    t.sessionId ? `${saidId}|id:${lower(t.sessionId)}` : null,
    t.name ? `${saidId}|name:${lower(t.name).trim()}` : null,
    !t.sessionId && !t.name && t.raw ? `${saidId}|name:${lower(t.raw).trim()}` : null,
  ].filter(Boolean);
  // When this saidId already closed this target, the ts it did; else null.
  function usedAt(saidId, t) {
    const keys = useKeys(saidId, t);
    for (const k of keys) if (used.has(k)) return used.get(k);
    if (oplog && typeof oplog.read === 'function') {
      try {
        const r = oplog.read({ kind: 'finding', since: now() - windowMs - 60_000, limit: 1000 });
        for (const row of (r && r.rows) || []) {
          if (row && row.type === 'receipt-used' && Array.isArray(row.keys) && row.keys.some((k) => keys.includes(k))) return Number(row.ts) || 0;
        }
      } catch { /* the in-memory record still holds */ }
    }
    return null;
  }
  function rows(sinceTs) {
    let r = null;
    try { r = typeof readDesk === 'function' ? readDesk({ sinceTs }) : null; } catch { r = null; }
    return r && r.ok && Array.isArray(r.turns) ? r.turns : [];
  }
  const isLenny = (row) => !!row && row.kind === 'said' && !!row.saidId && RECEIPT_CLIENTS.has(lower(row.client || 'phone').trim());

  async function verify({ verb, params = {} } = {}) {
    const rule = CONSENT_WORDS[verb];
    if (!rule) return { ok: false, reason: `no consent rule for ${verb}` };
    // Lenny's words name a session, never a pid: a bare pid cannot be matched.
    if (params.pid != null && !params.sessionId && !params.name && !params.target) {
      return { ok: false, reason: "a pid-only close cannot be matched to Lenny's message — pass the sessionId or name" };
    }
    const saidId = params.saidId;
    if (typeof saidId !== 'string' || !saidId.trim()) return { ok: false, reason: 'no Lenny receipt (no saidId: desk_receipt finds his message)' };
    const all = rows(null);
    const row = all.find((x) => x && x.saidId === saidId && x.kind === 'said');
    if (!isLenny(row)) return { ok: false, reason: `no Lenny receipt (${row ? 'that saidId is not his phone, desktop or Telegram message' : 'no desk message has that saidId'})` };
    // The operator path (CARL's close) counts only Lenny's NEWEST message: the
    // one this turn answers, never an older one still inside the window.
    if (params.latestOnly === true) {
      const newer = all.find((x) => isLenny(x) && x.saidId !== saidId && Number(x.ts) > Number(row.ts));
      if (newer) return { ok: false, reason: "that is not Lenny's newest message: he has written since, so it no longer counts as this turn's word" };
    }
    const ageMs = now() - Number(row.ts);
    if (!Number.isFinite(ageMs) || ageMs > windowMs) {
      return { ok: false, reason: `receipt is ${Number.isFinite(ageMs) ? Math.floor(ageMs / 60_000) : '?'} min old (limit ${Math.round(windowMs / 60_000)})` };
    }
    const t = await targetOf(params);
    const j = judge(rule, t, row.text);
    if (!j.ok) return { ok: false, reason: whyWords(rule, t, j.why) };
    const was = usedAt(saidId, t);
    if (was != null) {
      return { ok: false, reason: `receipt already used: that message closed ${label(t)}${was ? ` at ${new Date(was).toISOString()}` : ''} — a new close needs a new message` };
    }
    // clause: the one clause that named the target and said the verb — a
    // modifier (CARL's skipWrap) must be read from it, never from the rest.
    return { ok: true, saidId, ts: row.ts, text: String(row.text || ''), clause: j.clause || '' };
  }

  // After a consent-gated verb ran (a kill happened, or it says done): this
  // saidId has closed this target and cannot close it again.
  async function markUsed({ verb, params = {}, result = {} } = {}) {
    const saidId = params.saidId;
    if (typeof saidId !== 'string' || !saidId.trim()) return;
    const t = await targetOf(params);
    if (result && result.sessionId) t.sessionId = result.sessionId;
    if (result && result.name) t.name = t.name || result.name;
    const keys = useKeys(saidId, t);
    const ts = now();
    for (const k of keys) used.set(k, ts);
    if (oplog && typeof oplog.finding === 'function') {
      try { oplog.finding({ type: 'receipt-used', verb, saidId, keys, sessionId: t.sessionId || null, name: t.name || null }); } catch { /* the in-memory record still holds */ }
    }
  }

  // desk_receipt: the newest of Lenny's messages in the window that names the
  // target and says to close it — so CARL learns a saidId honestly. The verb
  // re-checks it anyway when the close is called.
  async function receipt({ target, verb = 'fleet.close' } = {}) {
    const rule = CONSENT_WORDS[verb];
    if (!rule) return { ok: false, status: 'refused', reason: `no consent rule for ${verb}` };
    if (!target || typeof target !== 'string') return { ok: false, status: 'refused', reason: 'target required (a sessionId or a session name)' };
    const t = await targetOf({ target });
    const since = now() - windowMs;
    const hits = rows(since).filter((x) => isLenny(x) && Number(x.ts) >= since && judge(rule, t, x.text).ok && usedAt(x.saidId, t) == null);
    const row = hits[hits.length - 1];
    if (!row) return { ok: false, status: 'refused', reason: `no receipt: no message from Lenny in the last ${Math.round(windowMs / 60_000)} min names ${label(t)} and says ${rule.says}` };
    return { ok: true, status: 'done', reason: null, saidId: row.saidId, ts: row.ts, ageS: Math.round((now() - Number(row.ts)) / 1000), client: row.client, text: row.text, target: { name: t.name, sessionId: t.sessionId } };
  }

  return { verify, receipt, markUsed };
}

const MAX_CARD_WAIT_MS = 25_000;
const STOP_INTERACTIVE = 'interactive session: no documented interrupt — close or your Esc';

const MAX_PEEK_LINES = 200;
const PEEK_EVENTS = 50;

// One session's hook events for fleet.peek (its ring, ≤ 50, newest last),
// with a note only where the list alone would mislead: the bus is OFF, or it
// is on and has never heard this session (the coverage basis says why).
function peekEvents(row) {
  if (!events) return { events: [], eventsNote: busNotLoaded() };
  try {
    if (!events.active()) {
      const bus = (events.list({ limit: 1 }) || {}).bus || {};
      return { events: [], eventsNote: `event bus OFF: ${bus.reason || 'off'}` };
    }
    const ov = events.overlayFor(row.sessionId);
    // `lastStop` is the Stop's text verbatim (fleet.list carries a capped
    // quote); it goes here, once per peek.
    if (ov) return { events: (ov.events || []).slice(-PEEK_EVENTS), lastStop: ov.lastStop || null };
    const cov = events.coverageFor(row) || {};
    return { events: [], eventsNote: `${cov.state || 'none-yet'}: ${cov.basis || 'nothing heard from this session'}` };
  } catch (e) {
    return { events: [], eventsNote: `event bus OFF: events threw: ${e && e.message ? e.message : String(e)}` };
  }
}

// Reach: a Codex / Grok / Antigravity / opencode / Muse conversation, read from that CLI's own
// store (lib/fleet/other-clis.js). Read-only and costs no turn; its words are quoted data.
const OTHER_CLI_ID = /^(codex|grok|antigravity|agy|opencode|muse):[A-Za-z0-9_-]{6,80}$/i;
async function peekOther(query, lines) {
  if (!ops.otherClis || typeof ops.otherClis.find !== 'function') return opsOff('fleet.peek', 'other-CLI reader');
  const f = await ops.otherClis.find(query);
  if (!f.ok) return { ok: false, status: 'refused', reason: f.reason };
  const row = f.row;
  const t = await ops.otherClis.peek({ cli: row.cli, sessionId: row.nativeSessionId, lines: Math.min(lines, 60) });
  const head = {
    sessionId: row.sessionId, nativeSessionId: row.nativeSessionId, short: String(row.nativeSessionId).slice(0, 8), name: row.title || null,
    kind: 'other-cli', cli: row.cli, label: row.label, owner: row.owner, sessionStatus: row.liveState, live: row.live, liveBasis: row.liveBasis,
    cwd: row.cwd, lastActiveAt: row.lastActiveAt, tellable: row.tellable, tellableWhy: row.tellableWhy, asOf: new Date().toISOString(),
  };
  const label = `${row.label}'s own store: internal format, read as a fallback`;
  if (!t || t.ok === false) return { ok: false, status: 'error', reason: (t && t.reason) || 'the store gave nothing', ...head, tail: { label, lines: [], parsed: 0 } };
  return { ok: true, status: 'done', reason: null, ...head, lastMessage: t.lastMessage || null, turns: t.turns || [], tail: { label, source: t.source, parsed: (t.turns || []).length } };
}

const TABLE = {
  'fleet.list': {
    name: 'fleet.list',
    params: { fresh: 'boolean?', light: 'boolean? (skip transcript tails)' },
    irreversible: false,
    needsSaid: false,
    async run(p = {}) {
      const r = await fleet.list({ fresh: !!p.fresh, light: !!p.light });
      return r;   // already law-2 shaped by agents.js (done | partial | error)
    },
  },
  'fleet.peek': {
    name: 'fleet.peek',
    params: { sessionId: 'string (native id, card:<key>, or card key; or `name` when unique)', name: 'string?', lines: `number? ≤ ${MAX_PEEK_LINES}` },
    irreversible: false,
    needsSaid: false,
    async run(p = {}) {
      const lines = Math.max(1, Math.min(MAX_PEEK_LINES, Number(p.lines) || 40));
      // Reach: `codex:<id>` / `grok:<id>` / ... is a Codex, Grok, agy, opencode or Muse conversation.
      if (OTHER_CLI_ID.test(String(p.sessionId || ''))) return peekOther(p.sessionId, lines);
      const target = await fleet.resolveTarget({ sessionId: p.sessionId, name: p.name }, { includeCards: true });
      if (!target.ok) {
        // A bare other-CLI id (or its 8-character short id) from the board's otherCliSessions.
        if (p.sessionId && ops.otherClis && typeof ops.otherClis.find === 'function') {
          const f = await ops.otherClis.find(p.sessionId);
          if (f.ok) return peekOther(f.row.sessionId, lines);
        }
        return { ok: false, status: 'refused', reason: target.reason };
      }
      const row = target.row;
      if (row.kind === 'card') {
        if (typeof ops.peekCard !== 'function') return opsOff('fleet.peek', 'card reader');
        return ops.peekCard({ key: row.key, lines });
      }
      const t = await tailer.peek(row.sessionId, { cwd: row.cwd, lines, projectsDir: fleet.settings().projectsDir });
      // `status` is the law-2 verdict of THIS call; the session's own state is
      // `sessionStatus`, so the two can never be confused on the wire.
      const head = {
        machineId: row.machineId, sessionId: row.sessionId, short: row.short,
        name: row.name, nameAmbiguous: row.nameAmbiguous, owner: row.owner,
        sessionStatus: row.status, statusAgeS: row.statusAgeS, cwd: row.cwd, pid: row.pid,
        asOf: target.list.asOf,
      };
      // The hook's events do not depend on the transcript: a failed tail still
      // carries them. An empty list is a real empty, and the note says why.
      const ev = peekEvents(row);
      if (!t.ok) return { ok: false, status: 'error', reason: t.reason, ...head, tail: { label: tailer.LABEL, lines: [], parsed: 0 }, ...ev };
      return {
        ok: true, status: 'done', reason: null, ...head,
        lastMessage: t.lastMessage,
        tail: { label: t.label, file: t.file, lines: t.lines, parsed: t.parsed, total: t.total, bytesRead: t.bytesRead, size: t.size },
        ...ev,
      };
    },
  },
  // Slice 3: what the hook heard, read-only. `since` = a seq from an earlier
  // answer (oldest first after it); a seq older than the kept ring is refused
  // as `cursor expired`. events.list answers law-2 itself. A bus that is not
  // listening is a refusal with its reason, never an empty success.
  'fleet.events': {
    name: 'fleet.events',
    params: { since: 'number? (a seq from an earlier answer)', sessionId: 'string? (id or 8-char short)', kinds: 'string[]|string? (event names, comma-separated)', limit: 'number? ≤ 500', epoch: 'number? (the bus epoch that seq came from)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (!events) return { ok: false, status: 'refused', reason: busNotLoaded() };
      if (!events.active()) {
        const l = events.list({ limit: 1 }) || {};
        return { ok: false, status: 'refused', reason: `event bus OFF: ${(l.bus && l.bus.reason) || 'off'}`, bus: l.bus, files: l.files };
      }
      return events.list({ since: p.since, sessionId: p.sessionId, kinds: p.kinds, limit: p.limit, epoch: p.epoch });
    },
  },
  // The GUI hand (slice 2, hand/PROTOCOL.md). irreversible:false on all: slice 2
  // acts only on a file the hand created (hand.closeLeftover closes only a tab
  // the ledger proves the Watcher opened, unmodified, its file unchanged). The holder is the origin + `caller`
  // pair (a hub frame carries the hub's own clientId and defaults to 'phone'; an
  // in-process caller names itself and may not claim 'phone'); every act-class
  // verb is holder-only, hand.release never is.
  'hand.status': {
    name: 'hand.status',
    params: {},
    irreversible: false,
    needsSaid: false,
    run: () => hand.status(),
  },
  'hand.arm': {
    name: 'hand.arm',
    params: { caller: 'string? (holder name; hub clients default to phone, in-process callers name themselves and may not claim phone)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => hand.arm(p),
  },
  'hand.disarm': {
    name: 'hand.disarm',
    params: { caller: 'string? (holder only)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => hand.disarm(p),
  },
  'hand.release': {
    name: 'hand.release',
    params: {},
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => hand.release(p),   // always allowed, from any caller, never queued
  },
  'hand.screenshot': {
    name: 'hand.screenshot',
    params: { monitor: 'number? 1|2', caller: 'string? (holder only)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => hand.screenshot(p),
  },
  'hand.tree': {
    name: 'hand.tree',
    params: { target: '{hwnd} | {pid} | {pid, any:true} (first visible titled top-level window of that pid) | {title}', depth: 'number? ≤ 6', caller: 'string? (holder only)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => hand.tree(p),
  },
  'hand.act': {
    name: 'hand.act',
    params: { opId: 'string (a repeat returns the earlier receipt)', action: 'invoke|toggle|expand|collapse|select|setvalue|wm_settext|click|type|keys|scroll', target: '{hwnd, nodeId? | automationId? | name?}', text: 'string?', keys: 'string?', caller: 'string? (holder only)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => hand.act(p),
  },
  'hand.proof': {
    name: 'hand.proof',
    params: { run: 'full|stop|terminal|locked (default full)', caller: 'string? (holder only)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => hand.proof(p),
  },
  // Meant for Lenny's tap: never queued, never retried, never called by a
  // script. The gate is the holder check, not proof of a tap; hand.exe's five
  // checks bound what it can close.
  'hand.closeLeftover': {
    name: 'hand.closeLeftover',
    params: { tab: 'string hand-proof-<ts>.txt (from hand.status leftovers)', caller: 'string? (holder only)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => hand.closeLeftover(p),
  },
  // Slice 4.0: the de-elevation launch probe. Read-only — it runs
  // operator-launch.exe --probe, which measures which token route de-elevates a
  // child (cmd/whoami, never claude). launch.probe refuses a non-High bridge
  // (a Medium bridge cannot fetch the tokens the ladder needs) and a concurrent
  // run; the reply is the probe JSON + the gate-chosen `winner`.
  'op.probe': {
    name: 'op.probe',
    params: {},
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => launch.probe(p),
  },
  // Slice 4.3: CARL, the held operator (lib/operator/brain.js). Lenny-driven:
  // nothing starts CARL but op.start, and cfg.operator.enabled must be true
  // (brain refuses by name otherwise). op.start {probe:true} launches cmd.exe
  // through the same de-elevated path and spends no model turn. op.say
  // {selfCheck:true} sends the bridge-authored turn-1 self-check; until it
  // passes, op.say refuses Lenny's words. op.status is the one row the MCP
  // door's helm_status reaches.
  // Slice 9.1: `helm` — 'claude' (the default, everything above) or 'codex',
  // which in 9.1 is ONLY the zero-turn probe (op.start {helm:'codex',
  // probe:true}: codex --version / login status / mcp list / features list /
  // debug prompt-input through operator-launch.exe, the receipt in
  // data/operator/codex-probe.json). Lenny's phone or desktop only: the door is
  // refused here, the Telegram lane by the brain. Slice 9.2 adds the logical
  // Codex start; op.say selfCheck launches its first real turn on Lenny's word.
  'op.start': {
    name: 'op.start',
    params: { model: 'string? (alias or id; default sonnet, gpt-6-astra on Codex, grok-4.7 on Grok)', resume: 'boolean? (resume the selected helm’s last conversation)', probe: 'boolean? (zero-turn launch/configuration probe for the selected helm)', helm: "string? ('claude' default | 'codex' | 'grok'; Codex and Grok need matching saved probes)" },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (isOperator(p)) return notThroughDoor('op.start');
      if (!brain) return brainNotLoaded('op.start');
      return brain.start({ model: p.model, resume: !!p.resume, probe: !!p.probe, helm: p.helm, caller: p.caller });
    },
  },
  'op.say': {
    name: 'op.say',
    params: { text: 'string', clientMsgId: 'string (the desk message id; mints the saidId)', saidId: 'string? (an already-minted saidId)', selfCheck: 'boolean? (send the turn-1 self-check instead of text)', singleAttempt: 'boolean? (ordinary request: no automatic helm change or replay)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (isOperator(p)) return notThroughDoor('op.say');
      if (!brain) return brainNotLoaded('op.say');
      return brain.say({ text: p.text, clientMsgId: p.clientMsgId, saidId: p.saidId, selfCheck: !!p.selfCheck, singleAttempt: p.singleAttempt, caller: p.caller });
    },
  },
  'op.stop': {
    name: 'op.stop',
    params: { off: 'boolean? (default true: stay off; false = dead, resumable)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (isOperator(p)) return notThroughDoor('op.stop');
      if (!brain) return brainNotLoaded('op.stop');
      return brain.stop({ off: p.off !== false });
    },
  },
  // Read-only. Keeps pipe-seam's helmStatusStub keys (ok, status, reason,
  // state) and adds CARL's facts; through the door it is the same answer.
  'op.status': {
    name: 'op.status',
    params: {},
    irreversible: false,
    needsSaid: false,
    run: async () => {
      if (!brain) return { ...brainNotLoaded('op.status'), state: 'not loaded' };
      await brain.refreshMeters?.();
      const s = brain.status();
      return { ok: true, status: 'done', reason: s.enabled ? null : 'CARL is OFF (cfg.operator.enabled is not true)', ...s };
    },
  },
  // Slice 4.4: the desk record, the standing orders, the interrupt. op.desk and
  // op.orders.get read; op.orders.set writes the canonical orders + the cwd
  // mirror and bumps the rev only when baseRev is still current; op.interrupt
  // sends held's interrupt control frame to the turn in flight. All four refuse
  // while CARL is OFF (brain, by name); all but op.orders.get refuse caller operator.
  'op.desk': {
    name: 'op.desk',
    params: { sinceTs: 'number? (ms; rows at or after it)', tail: 'number? (the last N rows)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (isOperator(p)) return { ok: false, status: 'refused', reason: 'op.desk is Lenny\'s (phone or desktop): it is not reachable through the MCP door (caller operator)' };
      if (!brain) return brainNotLoaded('op.desk');
      return brain.desk({ sinceTs: p.sinceTs, tail: p.tail, caller: p.caller });
    },
  },
  'op.orders.get': {
    name: 'op.orders.get',
    params: {},
    irreversible: false,
    needsSaid: false,
    run: () => {
      if (!brain) return brainNotLoaded('op.orders.get');
      return brain.ordersGet();
    },
  },
  'op.orders.set': {
    name: 'op.orders.set',
    params: { text: 'string (≤ 32 KB, no NUL)', baseRev: 'string (the rev op.orders.get returned)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (isOperator(p)) return notThroughDoor('op.orders.set');
      if (!brain) return brainNotLoaded('op.orders.set');
      return brain.ordersSet({ text: p.text, baseRev: p.baseRev, caller: p.caller });
    },
  },
  'op.interrupt': {
    name: 'op.interrupt',
    params: {},
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (isOperator(p)) return notThroughDoor('op.interrupt');
      if (!brain) return brainNotLoaded('op.interrupt');
      return brain.interrupt({ caller: p.caller });
    },
  },
  // 1.9.91: a fresh conversation (Lenny's /new, desk or Telegram). Not through the door:
  // CARL cannot reset his own conversation. The size rollover calls brain.renew itself.
  'op.renew': {
    name: 'op.renew',
    params: { reason: "'new' (the only value a caller sends; 'roll' is the bridge's own)" },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (isOperator(p)) return notThroughDoor('op.renew');
      if (!brain) return brainNotLoaded('op.renew');
      if (typeof brain.renew !== 'function') return brainNotLoaded('op.renew');
      return brain.renew({ reason: 'new', caller: p.caller });
    },
  },
  // Slice 5: arms into live sessions, supervised. CARL sends with the CLI's
  // native SendMessage, behind the bridge's PreToolUse gate; these rows read
  // what came of it and hold Lenny's allow-list.
  // fleet.await: read-only, reachable through the door (fleet_await). The
  // answer is the target's own Stop, verbatim — never CARL's words.
  'fleet.await': {
    name: 'fleet.await',
    params: { opId: 'string? (from the send)', toolUseId: 'string? (the SendMessage tool_use id)', to: 'string? (the latest send to this name or sessionId)', waitMs: 'number? ≤ 60000 (default 30000)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (!tell) return tellNotLoaded('fleet.await');
      const t = tell.instance();
      if (!t) return { ok: false, status: 'refused', reason: 'fleet.await: the tell ledger is not running (CARL is OFF, so no send was made)' };
      return t.await({ opId: p.opId, toolUseId: p.toolUseId, to: p.to, waitMs: p.waitMs });
    },
  },
  // Not a verb: a Claude session is messaged with the CLI's native SendMessage (behind the gate);
  // a Codex / Grok / Antigravity / opencode / Muse conversation with fleet.tellAny. Refused by
  // name, never "unknown verb".
  'fleet.tell': {
    name: 'fleet.tell',
    params: {},
    irreversible: false,
    needsSaid: false,
    run: () => ({ ok: false, status: 'refused', reason: 'fleet.tell is not a verb: Claude sessions use the native SendMessage, other CLIs use fleet.tellAny (session_tell)' }),
  },
  // Reach: ONE turn into a non-Claude CLI conversation by resuming it headless with that CLI's own
  // resume flag, through the bridge's runners (lib/fleet/tell-any.js). Refused for a session that
  // looks live (a terminal may have it open), a Mothership card's conversation, and another system's;
  // labelled as Carl's; one run per conversation; the answer comes back as data; one oplog row per
  // call. Reachable through the door (the operator caller) and from the phone: it is not irreversible.
  'fleet.tellAny': {
    name: 'fleet.tellAny',
    params: { cli: "'codex'|'grok'|'antigravity'|'opencode'|'muse'", sessionId: 'string (the conversation id, or cli:id)', text: 'string (≤ 12000)', waitMs: 'number? ≤ 90000 (default 60000; 0 = send without waiting)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (!ops.tellAny || typeof ops.tellAny.tell !== 'function') return opsOff('fleet.tellAny', 'other-CLI relay');
      return ops.tellAny.tell({ cli: p.cli, sessionId: p.sessionId, text: p.text, waitMs: p.waitMs, caller: p.caller || 'phone' });
    },
  },
  // The gate's policy, read-only (the door may read it: CARL can see his own list).
  'op.tell.policy': {
    name: 'op.tell.policy',
    params: {},
    irreversible: false,
    needsSaid: false,
    run: () => {
      if (!tell) return tellNotLoaded('op.tell.policy');
      return tell.policyGet();
    },
  },
  // Lenny's (phone or desktop), never the door: allow REPLACES the list,
  // proven sets the flag, now:{name:seconds} grants a mid-turn send (0 revokes).
  // Atomic write (tmp + rename) + one op row in actions.jsonl.
  // ---- Slice 6: spawn, wrap, close (plan §4; the verb table rows) ----
  // Read-only, reachable through the door: which limit binds, as a verdict.
  'fleet.headroom': {
    name: 'fleet.headroom',
    params: { provider: "string? (whose usage window: 'anthropic' default, 'codex', …)" },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (!ops.headroom || typeof ops.headroom.verdict !== 'function') return opsOff('fleet.headroom', 'headroom');
      const provider = p.provider ? String(p.provider).trim().toLowerCase() : 'anthropic';
      return ops.headroom.verdict({ provider: provider || 'anthropic' });
    },
  },
  // A worker in a repo. card = a bridge card (drivable through card.send); bg
  // = `claude --bg` (drivable:false), off until its probe passed. The spawner
  // refuses by name (repo not absolute / missing, name taken, headroom stop,
  // subswitch off, bg lane not proven) and keeps the opId receipt.
  'fleet.spawn': {
    name: 'fleet.spawn',
    params: { repo: 'string (absolute folder)', name: 'string', task: 'string (the full brief)', lane: "'card'|'bg'? (default card)", provider: 'string? (card lane; default anthropic)', model: 'string?', opId: 'string (a repeat returns the first receipt)', saidId: 'string?' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (!ops.spawner || typeof ops.spawner.spawn !== 'function') return opsOff('fleet.spawn', 'spawner');
      return ops.spawner.spawn({ repo: p.repo, name: p.name, task: p.task, lane: p.lane || 'card', provider: p.provider, model: p.model, opId: p.opId, saidId: p.saidId, caller: p.caller || 'phone' });
    },
  },
  // Harvest one session to the vault (lib/wrap.js), never a kill.
  'fleet.wrap': {
    name: 'fleet.wrap',
    params: { sessionId: 'string (or `name` when unique)', name: 'string?', opId: 'string', force: 'boolean? (save again though nothing was said since)', waitMs: 'number? ≤ 25000' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (!ops.closer || typeof ops.closer.wrap !== 'function') return opsOff('fleet.wrap', 'closer');
      return ops.closer.wrap({ sessionId: p.sessionId, name: p.name, opId: p.opId, force: !!p.force, waitMs: p.waitMs, caller: p.caller || 'phone' });
    },
  },
  // End a session: harvest first, (pid, procStart) proven exactly, then the
  // kill, then gone-checked. Irreversible: needs Lenny's own desk message
  // (the seated verifier) and is never reachable by the operator caller (D3).
  'fleet.close': {
    name: 'fleet.close',
    params: { sessionId: 'string (or `name` when unique, or `pid`)', name: 'string?', pid: 'number? (phone only)', key: 'string? (a card; operator path)', saidId: "string (Lenny's desk message that says to close it; the operator path needs it only for a session CARL did not spawn)", opId: 'string', reason: 'string (operator path: why, for the log)', skipWrap: "boolean? (operator path: only when Lenny's message says not to wrap)" },
    irreversible: true,
    needsSaid: true,
    run: (p = {}) => {
      if (!ops.closer || typeof ops.closer.close !== 'function') return opsOff('fleet.close', 'closer');
      return ops.closer.close({ sessionId: p.sessionId, name: p.name, pid: p.pid, saidId: p.saidId, opId: p.opId, caller: p.caller || 'phone' });
    },
    // CARL's own path (caller operator): his rules live in operator-close.js,
    // which checks Lenny's words itself where they are needed.
    operatorRun: (p = {}) => {
      if (!ops.operatorCloser || typeof ops.operatorCloser.close !== 'function') return refuseLogged('fleet.close', p, opsOff('fleet.close', 'operator closer').reason);
      return ops.operatorCloser.close({ key: p.key, sessionId: p.sessionId, name: p.name, saidId: p.saidId, opId: p.opId, reason: p.reason, skipWrap: p.skipWrap === true });
    },
  },
  // Stop a run the bridge or CARL owns: a card (by key) or the card a
  // headless session belongs to. An interactive session of Lenny's has no
  // documented interrupt: refused by name.
  'fleet.stop': {
    name: 'fleet.stop',
    params: { sessionId: 'string? (a bridge-owned run)', key: 'string? (a card key)' },
    irreversible: false,
    needsSaid: false,
    async run(p = {}) {
      if (p.key) {
        if (typeof ops.stopCard !== 'function') return opsOff('fleet.stop', 'card hands');
        return ops.stopCard({ key: String(p.key) });
      }
      if (!p.sessionId) return { ok: false, status: 'refused', reason: 'fleet.stop needs a sessionId or a card key' };
      const t = await fleet.resolveTarget({ sessionId: p.sessionId });
      if (!t.ok) return { ok: false, status: 'refused', reason: t.reason };
      const row = t.row;
      if (row.owner === 'agent-bridge') return { ok: false, status: 'refused', reason: `owner-agent-bridge: ${row.name || row.short} belongs to agent-bridge, not stopped from here` };
      if (row.role === 'operator') return { ok: false, status: 'refused', reason: 'that is CARL himself: op.interrupt stops his turn, op.stop ends him' };
      if (row.owner === 'lenny' || row.interactive === true) return { ok: false, status: 'refused', reason: STOP_INTERACTIVE };
      const key = typeof ops.cardForSession === 'function' ? ops.cardForSession(row.sessionId) : null;
      if (key && typeof ops.stopCard === 'function') return ops.stopCard({ key });
      return { ok: false, status: 'refused', reason: `${row.name || row.short} is ${row.owner || 'unknown'}-owned and no bridge card holds it: nothing here can stop it (a bg worker stops through \`claude stop\`, the bg lane's own hand)` };
    },
  },
  // The bg lane's probe gate. It costs a model turn, so it is Lenny's word
  // only (phone or desktop), never CARL's, never automatic.
  // A double tap or a retried frame must not run two probes (two turns): the
  // opId makes a repeat return the first receipt, and the spawner runs one
  // probe at a time.
  'fleet.bgprobe': {
    name: 'fleet.bgprobe',
    params: { opId: 'string (a repeat returns the first receipt)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (isOperator(p)) return { ok: false, status: 'refused', reason: 'fleet.bgprobe is Lenny\'s (phone or desktop): it costs a turn, so it is not reachable through the MCP door (caller operator)' };
      if (!ops.spawner || typeof ops.spawner.probeBg !== 'function') return opsOff('fleet.bgprobe', 'spawner');
      if (typeof p.opId !== 'string' || !p.opId.trim()) return { ok: false, status: 'refused', reason: 'fleet.bgprobe needs an opId: without one a double tap runs two probes (two model turns)' };
      return ops.spawner.probeBg({ caller: p.caller || 'phone', opId: p.opId });
    },
  },
  // A turn on a bridge card (a spawned worker, or any card). noQueue (the
  // default here) refuses a busy card by name instead of queueing behind it.
  // waitMs (at most 25 s) waits for the card's answer and returns it.
  'card.send': {
    name: 'card.send',
    params: { key: 'string (the card key)', text: 'string', noQueue: 'boolean? (default true: a busy card is refused, never queued)', waitMs: `number? ≤ ${MAX_CARD_WAIT_MS}` },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (typeof ops.sendCard !== 'function') return opsOff('card.send', 'card hands');
      if (!p.key || typeof p.text !== 'string' || !p.text.trim()) return { ok: false, status: 'refused', reason: 'card.send needs a key and text' };
      const waitMs = Math.max(0, Math.min(MAX_CARD_WAIT_MS, Number(p.waitMs) || 0));
      return ops.sendCard({ key: String(p.key), text: p.text, noQueue: p.noQueue !== false, waitMs, caller: p.caller || 'phone' });
    },
  },
  // Change a card's brain mid-life, the same call the phone's model picker
  // makes (session.setprovider). Through the door (caller operator) only on a
  // card CARL spawned himself (lib/fleet/carl-workers.js), and never mid-turn.
  // effort: Claude low|medium|high; Codex / GPT their own reasoning levels
  // (checked by the bridge); any other brain has no effort setting.
  'card.model': {
    name: 'card.model',
    params: { key: 'string (the card key)', model: "string? (a model id from that brain's menu)", provider: "string? (default: the card's current brain)", effort: 'string? (low|medium|high for Claude; Codex/GPT levels; "" clears)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (typeof ops.setCardModel !== 'function') return opsOff('card.model', 'card hands');
      if (!p.key) return { ok: false, status: 'refused', reason: 'card.model needs a key' };
      if (p.model === undefined && p.provider === undefined && p.effort === undefined) return { ok: false, status: 'refused', reason: 'card.model needs a model, a provider or an effort' };
      if (isOperator(p) && !(ops.carlWorkers && typeof ops.carlWorkers.owns === 'function' && ops.carlWorkers.owns({ lane: 'card', key: String(p.key) }))) {
        return { ok: false, status: 'refused', reason: `card ${p.key} is not a worker you spawned: change its model only on Lenny's phone` };
      }
      return ops.setCardModel({ key: String(p.key), model: p.model, provider: p.provider, effort: p.effort, caller: p.caller || 'phone' });
    },
  },
  'card.stop': {
    name: 'card.stop',
    params: { key: 'string (the card key)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (typeof ops.stopCard !== 'function') return opsOff('card.stop', 'card hands');
      if (!p.key) return { ok: false, status: 'refused', reason: 'card.stop needs a key' };
      return ops.stopCard({ key: String(p.key) });
    },
  },
  // Read-only: the newest of Lenny's own desk messages (10 min window) that
  // names the target and says to close it, or 'no receipt'. fleet.close
  // re-checks it through the verifier.
  'desk.receipt': {
    name: 'desk.receipt',
    params: { target: 'string (a sessionId or a session name)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (!ops.consent || typeof ops.consent.receipt !== 'function') return opsOff('desk.receipt', 'desk reader');
      return ops.consent.receipt({ target: p.target });
    },
  },
  'op.tell.allow': {
    name: 'op.tell.allow',
    params: { allow: 'string[]? (session names or sessionIds; replaces the list)', proven: 'boolean? (true: any of Lenny\'s cli sessions)', now: '{name: seconds}? (≤ 3600; 0 revokes)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => {
      if (isOperator(p)) return { ok: false, status: 'refused', reason: 'op.tell.allow is Lenny\'s (phone or desktop): it is not reachable through the MCP door (caller operator)' };
      if (!tell) return tellNotLoaded('op.tell.allow');
      // p.id (the request id) is a label in the log row, never the dedup key:
      // every call runs (tell.js policySet, the 2026-10-08 recycled-id replay).
      return tell.policySet({ allow: p.allow, proven: p.proven, now: p.now }, { caller: p.caller || 'phone', nonce: p.id || null });
    },
  },
  // ---- Slice 8b: the Agent Hub's eight agents (lib/operator/hub.js) ----
  // CARL asks them through the Hub's own door (agenthub-hub carl.mjs) with
  // his own bearer; their replies are facts to quote, never orders. hub.ask is
  // CARL's only (the Hub labels every question it carries as his): the door
  // refuses any other caller by name. The two reads are open to any caller.
  // Every call is one oplog row, written by the door.
  'hub.agents': {
    name: 'hub.agents',
    params: {},
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => (hubDoor ? hubDoor.agents({ caller: p.caller || 'phone' }) : hubOff('hub.agents')),
  },
  'hub.ask': {
    name: 'hub.ask',
    params: { agent: 'string (intake|engine|listeners|library|authors|content (ContentAgent)|finance|chief)', text: 'string (≤ 7500)', waitMs: 'number? ≤ 240000 (default 150000)', thread_id: 'string? (continue a thread CARL opened)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => (hubDoor
      ? hubDoor.ask({ agent: p.agent, text: p.text, waitMs: p.waitMs, thread_id: p.thread_id, caller: p.caller || 'phone' })
      : hubOff('hub.ask')),
  },
  'hub.thread': {
    name: 'hub.thread',
    params: { thread_id: 'string (from hub.ask or hub.agents)' },
    irreversible: false,
    needsSaid: false,
    run: (p = {}) => (hubDoor ? hubDoor.thread({ thread_id: p.thread_id, caller: p.caller || 'phone' }) : hubOff('hub.thread')),
  },
};

// ---- Agent Core slice 25 (Q2): CARL's schedule and notify doors (lib/operator/doors.js) ----
// The door object checks the caller AND the live seam grant itself (pipe-seam
// grantOf), validates the payload and writes every outcome; these rows only
// pass the call through. Unseated (CARL is OFF or doors.js did not load),
// every door.* row refuses by name, never "unknown verb".
const doorOff = (name) => ({ ok: false, status: 'refused', reason: `${name}: ${doorsUnseated}` });
const doorRow = (name, method, params) => ({
  name, params, irreversible: false, needsSaid: false,
  run: (p = {}) => (doors && typeof doors[method] === 'function' ? doors[method](p) : doorOff(name)),
});
TABLE['door.schedule'] = doorRow('door.schedule', 'schedule', { name: 'string (≤ 80)', prompt: 'string (≤ 4000)', at: 'ISO time with zone?', inMinutes: 'integer? (1..43200)', opId: 'string' });
TABLE['door.schedules'] = doorRow('door.schedules', 'schedules', { all: 'boolean?' });
TABLE['door.unschedule'] = doorRow('door.unschedule', 'unschedule', { id: 'string (cs-…)', opId: 'string?' });
TABLE['door.notify'] = doorRow('door.notify', 'notify', { title: 'string (≤ 80)', body: 'string? (≤ 600)', opId: 'string' });

// D10: the needsSaid seam. A verb with needsSaid:true runs only when a
// verifier is seated AND it says ok — so no consent-gated verb can ship
// without one. No slice-4 verb sets needsSaid; slice 5/6 seats the real
// verifier (consent from something the PC cannot produce, e.g. a passkey tap
// checked by the hub). The operator caller never passes it (D3).
let saidVerifier = null;
let saidUsed = null;
// onUsed({verb, params, result}): called once a consent-gated verb ran (a kill
// happened, or it says done), so the verifier can make that receipt single-use.
function setSaidVerifier(fn, onUsed = null) {
  saidVerifier = typeof fn === 'function' ? fn : null;
  saidUsed = saidVerifier && typeof onUsed === 'function' ? onUsed : null;
}

function has(name) { return Object.prototype.hasOwnProperty.call(TABLE, name); }

// An irreversible or consent-gated verb refused before it ran still leaves a
// row in actions.jsonl: an attempt to close without consent is audit-critical.
function refuseLogged(name, params, reason) {
  const out = { ok: false, status: 'refused', reason };
  const o = ops.oplog;
  if (o && typeof o.finding === 'function') {
    const p = params || {};
    try {
      o.finding({
        type: 'refusal', verb: name, caller: String(p.caller || 'phone'), reason,
        args: { sessionId: p.sessionId || null, name: p.name || null, pid: p.pid == null ? null : Number(p.pid), saidId: p.saidId || null },
      });
    } catch { /* the refusal still stands */ }
  }
  return out;
}

/** Run one verb; unknown verbs and thrown errors come back as law-2 rows. */
async function dispatch(name, params = {}) {
  if (!has(name)) return { ok: false, status: 'refused', reason: `unknown verb ${name}` };
  const v = TABLE[name];
  // D3, a standing rule: an irreversible verb is never reachable through the
  // MCP door, whatever its needsSaid says.
  if (v.irreversible && isOperator(params)) {
    if (typeof v.operatorRun !== 'function') return refuseLogged(name, params, `${name} is irreversible and needs Lenny's consent: the operator caller can never give it (D3)`);
    try {
      const r = await v.operatorRun(params);
      if (!r || typeof r !== 'object' || typeof r.ok !== 'boolean') return { ok: false, status: 'error', reason: `${name} returned an unshaped result` };
      return r;
    } catch (e) {
      return { ok: false, status: 'error', reason: `${name} threw: ${e && e.message ? e.message : String(e)}` };
    }
  }
  if (v.needsSaid) {
    if (isOperator(params)) return refuseLogged(name, params, `${name} needs Lenny's consent and the operator caller can never give it`);
    if (!saidVerifier) return refuseLogged(name, params, `${name} needs Lenny's consent (saidId) and no consent verifier is seated`);
    let ver;
    try { ver = await saidVerifier({ verb: name, params }); } catch (e) { ver = { ok: false, reason: `the verifier threw: ${e && e.message ? e.message : String(e)}` }; }
    if (!ver || ver.ok !== true) return refuseLogged(name, params, `${name}: consent not verified: ${(ver && ver.reason) || 'no reason given'}`);
  }
  try {
    const r = await v.run(params);
    if (!r || typeof r !== 'object') return { ok: false, status: 'error', reason: `${name} returned nothing` };
    if (typeof r.ok !== 'boolean') return { ok: false, status: 'error', reason: `${name} returned an unshaped result` };
    if (v.needsSaid && saidUsed && (r.killed || r.status === 'done')) {
      try { await saidUsed({ verb: name, params, result: r }); } catch { /* the verb already ran; its answer stands */ }
    }
    return r;
  } catch (e) {
    return { ok: false, status: 'error', reason: `${name} threw: ${e && e.message ? e.message : String(e)}` };
  }
}

function describe() {
  return Object.values(TABLE).map((v) => ({ name: v.name, params: v.params, irreversible: v.irreversible, needsSaid: v.needsSaid }));
}

module.exports = {
  TABLE, has, dispatch, describe, setSaidVerifier, setFleetOps, setHubDoor, setDoors, createDeskVerifier,
  CONSENT_WORDS, NEGATION_RE, RECEIPT_WINDOW_MS, STOP_INTERACTIVE, MAX_PEEK_LINES, MAX_CARD_WAIT_MS,
};
