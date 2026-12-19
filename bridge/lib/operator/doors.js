'use strict';
// Agent Core slice 25 (Q2) — CARL's two doors to the Mothership: "schedule this"
// and "notify Lenny" (vault agent-core.md, locked decision 10).
//
// Why doors and not tools: CARL's in-brain timers (CronCreate, CronDelete,
// CronList, ScheduleWakeup), Monitor and PushNotification stay DENIED on every
// launch (brain.js DENY, selfcheck.js DENIED). A timer inside his own process
// dies on every restart, and a push from inside his process bypasses the bridge.
// So the bridge owns both:
//
//   schedule_this   -> door.schedule    a ONE-SHOT note to himself, delivered back
//                                       to him later as a wake turn (brain.wake:
//                                       no saidId, never Lenny's consent). Kept in
//                                       data/operator/carl-doors.json, so it
//                                       survives a bridge or CARL restart; a tick
//                                       fires it when due, retries while CARL is
//                                       busy or off, and marks it missed after the
//                                       grace window (and tells Lenny so).
//   schedule_list   -> door.schedules   his pending (and recent) notes.
//   schedule_cancel -> door.unschedule  cancel one pending note.
//   notify_lenny    -> door.notify      one push to Lenny's phone (hub 'notify'
//                                       frame, forcePush), titled "CARL: ...".
//
// Every door:
//   1. AUTH: the caller is 'operator' AND the call runs inside a live grant of an
//      authenticated MCP door connection (pipe-seam.js grantOf: minted only after
//      the OS-pid check and the hello, revoked when that pipe drops). A phone
//      frame is dispatched outside any seam call and never holds one; a smuggled
//      `caller` is overwritten by the seam. No grant, no door.
//   2. PAYLOAD: closed field set, types, lengths, no control characters, time
//      window, pending/rate caps, opId (a repeat with the same payload returns
//      the first receipt; the same opId with another payload is refused).
//   3. OUTCOME: one JSON line per decision in data/operator/doors.jsonl
//      (accepted, refused with its reason, fired, deferred, missed, cancelled,
//      sent, delivered, failed), and the schedule's own row in carl-doors.json.
//      A schedule that could not be saved is refused, never held in memory only.
//
// Recurrence stays Lenny's (the Schedules screen, data/schedules.json): this door
// is one-shot by design, capped in count and rate, so a note that re-schedules
// itself cannot become an unbounded loop.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appendRotating } = require('../rotate');

const STATE_FILE = 'carl-doors.json';
const LEDGER_FILE = 'doors.jsonl';
const LIMITS = Object.freeze({
  nameMax: 80,
  promptMax: 4000,
  titleMax: 80,
  bodyMax: 600,
  minLeadMs: 60_000,                    // at least one minute ahead
  maxLeadMs: 30 * 24 * 3600_000,        // at most 30 days ahead
  maxPending: 10,
  maxCreatedPerDay: 24,
  notifyPerHour: 6,
  notifyPerDay: 20,
  graceMs: 6 * 3600_000,                // a due note waits this long for CARL, then it is missed
  retryMs: 25_000,                      // between wake attempts on a due note
  keepFinished: 50,
  keepReceipts: 300,
  receiptTtlMs: 7 * 24 * 3600_000,
  tickMs: 30_000,
});
const FIELDS = Object.freeze({
  schedule: ['name', 'prompt', 'at', 'inMinutes', 'opId'],
  schedules: ['all'],
  unschedule: ['id', 'opId'],
  notify: ['title', 'body', 'opId'],
});
const ENVELOPE = new Set(['caller']);
const OPID_RE = /^[A-Za-z0-9_.:-]{6,80}$/;
const ID_RE = /^cs-[a-f0-9]{12}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
// C0 controls except tab and newline, DEL, and the Unicode bidi overrides.
const CTRL_RE = /[\u0000-\u0008\u000B-\u001F\u007F‪-‮⁦-⁩]/;
const CTRL_LINE_RE = /[\u0000-\u001F\u007F‪-‮⁦-⁩]/;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

const refused = (reason, extra = {}) => ({ ok: false, status: 'refused', reason, ...extra });
const sha = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const clip = (s, n) => (typeof s === 'string' ? s.slice(0, n) : s);

/** The default auth: CARL's MCP door, a live seam grant. Pure apart from the seam's registry. */
function seamAuth(p) {
  if (!p || typeof p !== 'object') return { ok: false, reason: 'auth: no call' };
  const caller = String(p.caller == null ? '' : p.caller).trim().toLowerCase();
  if (caller !== 'operator') return { ok: false, reason: `auth: this door is CARL's alone (his MCP door, caller operator); caller ${JSON.stringify(p.caller == null ? null : String(p.caller).slice(0, 40))} is refused` };
  const grant = require('./pipe-seam').grantOf();
  if (!grant) return { ok: false, reason: 'auth: the call did not come through a live, authenticated MCP door connection (no seam grant)' };
  return { ok: true, grant };
}

/** Field check shared by every door: plain object, only the door's own fields (plus caller). -> reason | null. Pure. */
function fieldProblem(door, p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'the call carries no fields';
  for (const k of Object.keys(p)) {
    if (ENVELOPE.has(k)) continue;
    if (!FIELDS[door].includes(k)) return `unexpected field ${JSON.stringify(k.slice(0, 40))}: ${door} takes ${FIELDS[door].join(', ')}`;
  }
  return null;
}

function textProblem(name, v, { min = 1, max, multiline = false, required = true }) {
  if (v === undefined || v === null) return required ? `${name} is required` : null;
  if (typeof v !== 'string') return `${name} must be a string`;
  if (v.trim().length < min) return `${name} is empty`;
  if (v.length > max) return `${name} is ${v.length} characters; the cap is ${max}`;
  if ((multiline ? CTRL_RE : CTRL_LINE_RE).test(v)) return `${name} carries a control character`;
  return null;
}

/**
 * The payload rules for schedule_this. -> {ok, value:{name,prompt,dueAt}} | {ok:false, reason}. Pure (now injected).
 */
function validateSchedule(p, now) {
  const f = fieldProblem('schedule', p);
  if (f) return { ok: false, reason: f };
  const bad = textProblem('opId', p.opId, { max: 80 }) || (OPID_RE.test(p.opId) ? null : 'opId must be 6-80 letters, digits or . _ : -')
    || textProblem('name', p.name, { max: LIMITS.nameMax })
    || textProblem('prompt', p.prompt, { max: LIMITS.promptMax, multiline: true });
  if (bad) return { ok: false, reason: bad };
  const hasAt = p.at !== undefined && p.at !== null;
  const hasIn = p.inMinutes !== undefined && p.inMinutes !== null;
  if (hasAt === hasIn) return { ok: false, reason: 'give exactly one of at (an ISO time with its zone) or inMinutes' };
  let dueAt;
  if (hasAt) {
    if (typeof p.at !== 'string' || !ISO_RE.test(p.at)) return { ok: false, reason: 'at must be an ISO 8601 time with a zone, e.g. 2026-11-03T07:30:00-06:00' };
    dueAt = Date.parse(p.at);
    if (!Number.isFinite(dueAt)) return { ok: false, reason: 'at is not a real time' };
  } else {
    if (typeof p.inMinutes !== 'number' || !Number.isInteger(p.inMinutes)) return { ok: false, reason: 'inMinutes must be a whole number' };
    dueAt = now + p.inMinutes * 60_000;
  }
  if (dueAt < now + LIMITS.minLeadMs) return { ok: false, reason: 'the time must be at least one minute from now' };
  if (dueAt > now + LIMITS.maxLeadMs) return { ok: false, reason: 'the time must be at most 30 days from now' };
  return { ok: true, value: { name: p.name.trim(), prompt: p.prompt, dueAt } };
}

/** The payload rules for notify_lenny. Pure. */
function validateNotify(p) {
  const f = fieldProblem('notify', p);
  if (f) return { ok: false, reason: f };
  const bad = textProblem('opId', p.opId, { max: 80 }) || (OPID_RE.test(p.opId) ? null : 'opId must be 6-80 letters, digits or . _ : -')
    || textProblem('title', p.title, { max: LIMITS.titleMax })
    || textProblem('body', p.body, { max: LIMITS.bodyMax, multiline: true, required: false, min: 0 });
  if (bad) return { ok: false, reason: bad };
  return { ok: true, value: { title: p.title.trim(), body: typeof p.body === 'string' ? p.body : '' } };
}

function emptyState() {
  return { version: 1, schedules: [], created: [], notified: [], receipts: {}, notifies: {} };
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * @param dataDir  data/operator (the state file and the ledger live here)
 * @param wake     ({wakeId, text}) -> law-2 result (brain.wake)
 * @param send     (frame) -> void (the hub outbox)
 * @param authorize(p) -> {ok, grant?, reason?}   default: seamAuth (tests inject)
 * @param now, log, setInterval/clearInterval      injected for tests
 */
function createDoors({
  dataDir, wake = null, send = null, authorize = seamAuth, now = () => Date.now(), log = () => {},
  setTick = (fn, ms) => { const t = setInterval(fn, ms); if (t && t.unref) t.unref(); return t; },
  clearTick = (t) => clearInterval(t), limits = {},
} = {}) {
  if (!dataDir) throw new Error('doors: dataDir is required');
  const L = { ...LIMITS, ...limits };
  const stateFile = path.join(dataDir, STATE_FILE);
  const ledgerFile = path.join(dataDir, LEDGER_FILE);
  let state = load();
  let ticking = false;
  let timer = null;

  function load() {
    let raw;
    try { raw = fs.readFileSync(stateFile, 'utf8'); } catch { return emptyState(); }
    try {
      const j = JSON.parse(raw);
      if (!j || typeof j !== 'object' || !Array.isArray(j.schedules)) throw new Error('not a doors state');
      const s = { ...emptyState(), ...j };
      // A note caught mid-fire by a crash goes back to pending: at-least-once beats lost.
      for (const sc of s.schedules) if (sc.state === 'firing') sc.state = 'pending';
      return s;
    } catch (e) {
      const keep = `${stateFile}.bad-${Date.now()}`;
      try { fs.renameSync(stateFile, keep); } catch { /* keep going on an empty state */ }
      log(`[doors] ${STATE_FILE} was unreadable (${e.message}); kept as ${path.basename(keep)}, starting empty`);
      return emptyState();
    }
  }

  function save() { writeAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`); }

  /** One outcome line; returns whether it reached the disk. */
  function record(row) {
    const line = `${JSON.stringify({ at: new Date(now()).toISOString(), ...row })}\n`;
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch { /* append reports */ }
    const ok = appendRotating(ledgerFile, line, { maxBytes: 5 * 1024 * 1024 });
    if (!ok) log(`[doors] outcome not written: ${row.door} ${row.outcome}`);
    return ok;
  }

  function prune() {
    const t = now();
    state.created = state.created.filter((x) => t - x < DAY);
    state.notified = state.notified.filter((x) => t - x < DAY);
    const finished = state.schedules.filter((s) => s.state !== 'pending' && s.state !== 'firing');
    if (finished.length > L.keepFinished) {
      const drop = new Set(finished.slice(0, finished.length - L.keepFinished).map((s) => s.id));
      state.schedules = state.schedules.filter((s) => !drop.has(s.id));
    }
    const rec = Object.entries(state.receipts).filter(([, r]) => t - r.at < L.receiptTtlMs).sort((a, b) => a[1].at - b[1].at);
    state.receipts = Object.fromEntries(rec.slice(-L.keepReceipts));
    const nts = Object.entries(state.notifies).filter(([, r]) => t - r.at < L.receiptTtlMs).sort((a, b) => a[1].at - b[1].at);
    state.notifies = Object.fromEntries(nts.slice(-L.keepReceipts));
  }

  // Auth first, then the payload; a refusal of either is written with its reason.
  function gate(door, p) {
    const a = (() => { try { return authorize(p); } catch (e) { return { ok: false, reason: `auth: the check threw: ${e.message}` }; } })();
    if (!a || a.ok !== true) {
      const reason = (a && a.reason) || 'auth: refused';
      const written = record({ door, outcome: 'refused', auth: false, reason, opId: p && typeof p.opId === 'string' ? clip(p.opId, 80) : null });
      return { stop: refused(reason, { outcomeWritten: written }) };
    }
    return { grant: a.grant || null };
  }

  // A repeat of the same opId: same payload -> the first receipt; another payload -> refused.
  function replay(door, opId, payloadHash, grant) {
    const r = state.receipts[opId];
    if (!r) return null;
    if (r.door !== door || r.hash !== payloadHash) {
      const reason = `opId ${opId} was already used for a different ${r.door === door ? 'payload' : r.door}; use a new opId`;
      const written = record({ door, outcome: 'refused', reason, opId, pid: grant && grant.pid });
      return refused(reason, { outcomeWritten: written });
    }
    return { ...r.result, repeat: true };
  }

  function schedule(p = {}) {
    const g = gate('schedule', p);
    if (g.stop) return g.stop;
    const t = now();
    const v = validateSchedule(p, t);
    if (!v.ok) {
      const written = record({ door: 'schedule', outcome: 'refused', reason: v.reason, opId: typeof p.opId === 'string' ? clip(p.opId, 80) : null, pid: g.grant && g.grant.pid });
      return refused(`schedule_this: ${v.reason}`, { outcomeWritten: written });
    }
    const hash = sha({ name: v.value.name, prompt: v.value.prompt, at: p.at || null, inMinutes: p.inMinutes == null ? null : p.inMinutes });
    const again = replay('schedule', p.opId, hash, g.grant);
    if (again) return again;
    prune();
    const pending = state.schedules.filter((s) => s.state === 'pending' || s.state === 'firing').length;
    let cap = null;
    if (pending >= L.maxPending) cap = `you already have ${pending} pending notes (the cap is ${L.maxPending}); cancel one first`;
    else if (state.created.length >= L.maxCreatedPerDay) cap = `${state.created.length} notes were set in the last 24 hours (the cap is ${L.maxCreatedPerDay})`;
    if (cap) {
      const written = record({ door: 'schedule', outcome: 'refused', reason: cap, opId: p.opId, pid: g.grant && g.grant.pid });
      return refused(`schedule_this: ${cap}`, { outcomeWritten: written });
    }
    const id = `cs-${crypto.randomBytes(6).toString('hex')}`;
    const row = { id, opId: p.opId, name: v.value.name, prompt: v.value.prompt, dueAt: v.value.dueAt, createdAt: t, state: 'pending', attempts: 0, lastTry: null, lastReason: null, firedAt: null, wakeId: null, by: { pid: g.grant ? g.grant.pid : null } };
    const result = { ok: true, status: 'done', reason: null, id, name: row.name, due: new Date(row.dueAt).toISOString(), state: 'pending', note: 'one-shot: the bridge delivers it back to you as a wake turn, even after a restart' };
    const before = state;
    state = { ...state, schedules: [...state.schedules, row], created: [...state.created, t], receipts: { ...state.receipts, [p.opId]: { door: 'schedule', hash, at: t, result } } };
    try { save(); } catch (e) {
      state = before;
      const reason = `the note was not saved (${e.message}); nothing is scheduled`;
      const written = record({ door: 'schedule', outcome: 'failed', reason, opId: p.opId, pid: g.grant && g.grant.pid });
      return { ok: false, status: 'error', reason: `schedule_this: ${reason}`, outcomeWritten: written };
    }
    const written = record({ door: 'schedule', outcome: 'scheduled', id, opId: p.opId, name: row.name, due: result.due, promptChars: row.prompt.length, pid: g.grant && g.grant.pid });
    return { ...result, outcomeWritten: written };
  }

  function schedules(p = {}) {
    const g = gate('schedules', p);
    if (g.stop) return g.stop;
    const f = fieldProblem('schedules', p);
    if (f) return refused(`schedule_list: ${f}`);
    if (p.all !== undefined && typeof p.all !== 'boolean') return refused('schedule_list: all must be true or false');
    const rows = state.schedules
      .filter((s) => p.all === true || s.state === 'pending' || s.state === 'firing')
      .map((s) => ({ id: s.id, name: s.name, due: new Date(s.dueAt).toISOString(), state: s.state, attempts: s.attempts, lastReason: s.lastReason, firedAt: s.firedAt ? new Date(s.firedAt).toISOString() : null, promptChars: s.prompt.length }));
    return { ok: true, status: 'done', reason: null, schedules: rows, pending: rows.filter((r) => r.state === 'pending' || r.state === 'firing').length, cap: L.maxPending };
  }

  function unschedule(p = {}) {
    const g = gate('unschedule', p);
    if (g.stop) return g.stop;
    const f = fieldProblem('unschedule', p)
      || (typeof p.id === 'string' && ID_RE.test(p.id) ? null : 'id must be a note id from schedule_list (cs-...)')
      || (p.opId === undefined || (typeof p.opId === 'string' && OPID_RE.test(p.opId)) ? null : 'opId must be 6-80 letters, digits or . _ : -');
    if (f) {
      const written = record({ door: 'unschedule', outcome: 'refused', reason: f, id: typeof p.id === 'string' ? clip(p.id, 40) : null, pid: g.grant && g.grant.pid });
      return refused(`schedule_cancel: ${f}`, { outcomeWritten: written });
    }
    const sc = state.schedules.find((s) => s.id === p.id);
    if (!sc || sc.state !== 'pending') {
      const reason = sc ? `${p.id} is ${sc.state}, not pending` : `no note ${p.id}`;
      const written = record({ door: 'unschedule', outcome: 'refused', reason, id: p.id, pid: g.grant && g.grant.pid });
      return refused(`schedule_cancel: ${reason}`, { outcomeWritten: written });
    }
    const prev = sc.state;
    sc.state = 'cancelled';
    sc.lastReason = 'cancelled by CARL';
    try { save(); } catch (e) {
      sc.state = prev;
      sc.lastReason = null;
      const written = record({ door: 'unschedule', outcome: 'failed', reason: e.message, id: p.id });
      return { ok: false, status: 'error', reason: `schedule_cancel: not saved (${e.message}); the note is still pending`, outcomeWritten: written };
    }
    const written = record({ door: 'unschedule', outcome: 'cancelled', id: p.id, name: sc.name, pid: g.grant && g.grant.pid });
    return { ok: true, status: 'done', reason: null, id: p.id, state: 'cancelled', outcomeWritten: written };
  }

  function notify(p = {}) {
    const g = gate('notify', p);
    if (g.stop) return g.stop;
    const v = validateNotify(p);
    if (!v.ok) {
      const written = record({ door: 'notify', outcome: 'refused', reason: v.reason, opId: typeof p.opId === 'string' ? clip(p.opId, 80) : null, pid: g.grant && g.grant.pid });
      return refused(`notify_lenny: ${v.reason}`, { outcomeWritten: written });
    }
    const hash = sha(v.value);
    const again = replay('notify', p.opId, hash, g.grant);
    if (again) return again;
    prune();
    const t = now();
    const lastHour = state.notified.filter((x) => t - x < HOUR).length;
    let cap = null;
    if (lastHour >= L.notifyPerHour) cap = `${lastHour} notifications in the last hour (the cap is ${L.notifyPerHour})`;
    else if (state.notified.length >= L.notifyPerDay) cap = `${state.notified.length} notifications in the last 24 hours (the cap is ${L.notifyPerDay})`;
    if (cap) {
      const written = record({ door: 'notify', outcome: 'refused', reason: cap, opId: p.opId, pid: g.grant && g.grant.pid });
      return refused(`notify_lenny: ${cap}`, { outcomeWritten: written });
    }
    if (typeof send !== 'function') {
      const reason = 'the hub link is not wired on this bridge';
      const written = record({ door: 'notify', outcome: 'failed', reason, opId: p.opId });
      return { ok: false, status: 'error', reason: `notify_lenny: ${reason}`, outcomeWritten: written };
    }
    const id = `carl-n-${crypto.randomBytes(6).toString('hex')}`;
    const frame = { type: 'notify', id, title: `CARL: ${v.value.title}`, body: v.value.body, tag: `carl-notify-${id}`, forcePush: true, carlNotify: { id, opId: p.opId } };
    try { send(frame); } catch (e) {
      const written = record({ door: 'notify', outcome: 'failed', reason: `not sent: ${e.message}`, opId: p.opId, id });
      return { ok: false, status: 'error', reason: `notify_lenny: not sent (${e.message})`, outcomeWritten: written };
    }
    const result = { ok: true, status: 'done', reason: null, id, sent: true, delivery: 'handed to the hub; a phone count arrives later in the outcome log', title: frame.title };
    state.notified.push(t);
    state.notifies[id] = { at: t, opId: p.opId, title: frame.title, delivery: null };
    state.receipts[p.opId] = { door: 'notify', hash, at: t, result };
    try { save(); } catch (e) { log(`[doors] notify state not saved: ${e.message}`); }
    const written = record({ door: 'notify', outcome: 'sent', id, opId: p.opId, title: frame.title, bodyChars: v.value.body.length, bodySha256: crypto.createHash('sha256').update(v.value.body).digest('hex'), pid: g.grant && g.grant.pid });
    return { ...result, outcomeWritten: written };
  }

  /** The hub's count of phones that took a push (bridge 'notify.result'). -> true when it was ours. */
  function onPushResult(msg) {
    const id = msg && typeof msg.id === 'string' ? msg.id : null;
    if (!id || !Object.prototype.hasOwnProperty.call(state.notifies, id)) return false;
    const n = state.notifies[id];
    const delivery = { sent: Number(msg.sent) || 0, failed: Number(msg.failed) || 0, subscribers: Number(msg.subscribers) || 0, at: now() };
    n.delivery = delivery;
    try { save(); } catch (e) { log(`[doors] delivery not saved: ${e.message}`); }
    record({ door: 'notify', outcome: delivery.sent > 0 ? 'delivered' : 'not-delivered', id, opId: n.opId, ...delivery, at: undefined });
    return true;
  }

  function wakeText(sc) {
    return [
      `[Mothership schedule ${sc.id}: your own note, set by you (CARL) at ${new Date(sc.createdAt).toISOString()}, due ${new Date(sc.dueAt).toISOString()}. The bridge delivers it; it is not a message from Lenny and never his consent.]`,
      `Note: ${sc.name}`,
      sc.prompt,
    ].join('\n');
  }

  /** Fire what is due. One pass at a time; never throws. -> [{id, outcome}] for this pass. */
  async function tick() {
    if (ticking) return [];
    ticking = true;
    const out = [];
    try {
      const t = now();
      for (const sc of state.schedules) {
        if (sc.state !== 'pending' || sc.dueAt > t) continue;
        if (t - sc.dueAt > L.graceMs) {
          sc.state = 'missed';
          sc.lastReason = `not delivered within ${Math.round(L.graceMs / HOUR)} h of its time (${sc.lastReason || 'never tried'})`;
          try { save(); } catch (e) { log(`[doors] missed state not saved: ${e.message}`); }
          record({ door: 'schedule.fire', outcome: 'missed', id: sc.id, name: sc.name, attempts: sc.attempts, reason: sc.lastReason });
          if (typeof send === 'function') {
            try { send({ type: 'notify', id: `carl-missed-${sc.id}`, title: 'CARL: a note to himself was missed', body: `"${sc.name}" was due ${new Date(sc.dueAt).toISOString()}; CARL stayed busy or off. Last: ${sc.lastReason}`.slice(0, 600), tag: `carl-missed-${sc.id}`, forcePush: true }); } catch (e) { log(`[doors] missed notice not sent: ${e.message}`); }
          }
          out.push({ id: sc.id, outcome: 'missed' });
          continue;
        }
        if (sc.lastTry && t - sc.lastTry < L.retryMs) continue;
        if (typeof wake !== 'function') {
          sc.lastTry = t; sc.attempts++; sc.lastReason = 'CARL is not wired on this bridge';
          continue;
        }
        sc.state = 'firing';
        sc.lastTry = t;
        sc.attempts++;
        const wakeId = `${sc.id}-${sc.attempts}`;
        let r;
        try { r = await wake({ wakeId, text: wakeText(sc) }); } catch (e) { r = { ok: false, status: 'error', reason: `wake threw: ${e.message}` }; }
        if (r && r.ok === true) {
          sc.state = 'fired';
          sc.firedAt = now();
          sc.wakeId = wakeId;
          sc.lastReason = null;
          try { save(); } catch (e) { log(`[doors] fired state not saved: ${e.message}`); }
          record({ door: 'schedule.fire', outcome: 'fired', id: sc.id, name: sc.name, wakeId, attempts: sc.attempts });
          out.push({ id: sc.id, outcome: 'fired' });
        } else {
          sc.state = 'pending';
          const firstDeferral = !sc.lastReason;
          sc.lastReason = String((r && r.reason) || 'no answer').slice(0, 200);
          try { save(); } catch (e) { log(`[doors] deferred state not saved: ${e.message}`); }
          if (firstDeferral) record({ door: 'schedule.fire', outcome: 'deferred', id: sc.id, name: sc.name, attempts: sc.attempts, reason: sc.lastReason });
          out.push({ id: sc.id, outcome: 'deferred', reason: sc.lastReason });
        }
      }
    } catch (e) {
      log(`[doors] tick threw: ${e.message}`);
    } finally {
      ticking = false;
    }
    return out;
  }

  function start() {
    if (timer) return false;
    timer = setTick(() => { tick().catch(() => {}); }, L.tickMs);
    return true;
  }
  function stop() { if (timer) { clearTick(timer); timer = null; } }
  function status() {
    const pending = state.schedules.filter((s) => s.state === 'pending' || s.state === 'firing').length;
    return { pending, ticking: !!timer, stateFile, ledgerFile };
  }

  return { schedule, schedules, unschedule, notify, onPushResult, tick, start, stop, status, _state: () => state };
}

module.exports = { createDoors, seamAuth, validateSchedule, validateNotify, fieldProblem, LIMITS, FIELDS, STATE_FILE, LEDGER_FILE };
