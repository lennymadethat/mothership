'use strict';
// Slice 4.1 — the desk record and the ONLY consent source (tech-design §2.7,
// contract §1.8 + §7 rule 1, gate G5). Pure library: nothing booted or wired.
//
// data/operator/desk.jsonl holds both sides of the desk conversation:
//   {kind:'said',  saidId, clientMsgId, client, ts, text, state:'minted'}
//   {kind:'state', saidId, state, ts, echoUuid?, resultId?, merged?, reason?}
//   {kind:'reply', saidId, saidIds, text, footer, resultId, ts, startedBy?}
//   {kind:'turn',  startedBy, name, resultId, ts, saidId:null}   (peer/notice-started; facts only)
//
// A saidId is minted ONLY when the bridge forwards Lenny's own phone/desktop
// message toward stdin. That mint lives in a closure reachable through ONE
// door object, claimed once PER DESK FILE in this process (by the bridge's
// hub-message handler at boot): a second createDesk() on the same file cannot
// claim a second door until the first desk is close()d. The desk object itself
// has no mint method, and the door refuses anything shaped like a stream
// event, a hook row or a batch. The caller is an ALLOW-list: only "phone",
// "desktop" or "telegram" (trimmed, any case; absent = "phone"), in `caller`
// and in `client` alike. So an event batch, a peer message, a notice, a
// schedule, the MCP door or the brain cannot mint one (G5). A peer- or
// notice-started turn is recorded with saidId:null.
// Slice 8a (bridge 1.9.56): "telegram" is Lenny's own Telegram chat, through
// the SAME door (one per desk file — no second door for it). lib/operator/
// telegram.js checks the chat id against TG_CHAT_ID_LENNY before anything
// reaches brain.say; the row records client:'telegram' and never the chat id.
//
// Receipts follow D6 and fail closed: done needs an echo first (has-it, keyed
// on the replay echo's uuid) and a resultId; an ambiguous merge is
// pending-hold, which is never done until a later result provably closes it
// (held.js: a later turn whose command_lifecycle carries that echo's uuid).
// noack ("brain did not acknowledge") is NOT final: a late echo revives it to
// has-it. held.js `saidMarks()` maps its frames onto these states one to one.
// A reply row attaches only to sends already done — a pending-hold send never
// inherits someone else's answer.
//
// Honest limit (D10): this is a correctness guard, not a wall. A process
// running as lenny can append a row to desk.jsonl itself; slice 4 exposes no
// consent-gated verb that would act on a forged row. The passkey verifier for
// the first write verb is slice 5/6.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appendRotating } = require('../rotate');

const STATES = ['minted', 'queued', 'sent', 'has-it', 'started', 'replying', 'done', 'pending-hold', 'stopped', 'failed', 'noack'];
// The native start receipts a process helm can record instead of Claude's echo (one per helm).
const NATIVE_STARTS = ['codex-turn.started', 'grok-agent-activity', 'antigravity-agent-activity', 'opencode-agent-activity', 'muse-run.lifecycle.started'];
const FINAL = new Set(['done', 'stopped', 'failed']);
// A done is a receipt only after the brain demonstrably had the message.
const DONE_FROM = new Set(['has-it', 'started', 'replying', 'pending-hold']);
// The only callers that are Lenny's client. Everything else (operator, mcp:*,
// peer, notice, schedule, brain, claude, …) is refused. Absent = 'phone'.
// 'telegram' (slice 8a): his own chat, the chat id checked at the lane's door.
const CLIENTS = new Set(['phone', 'desktop', 'telegram']);
// Desk files whose client door is claimed in this process (resolved path).
const CLAIMED = new Set();
const fileKey = (f) => { const r = path.resolve(f); return process.platform === 'win32' ? r.toLowerCase() : r; };
// Keys that mark a stream-json event, a hook-bus row or a fixture row — never a client frame.
const EVENT_KEYS = ['type', 'subtype', 'event', 'origin', 'isReplay', 'isSynthetic', 'uuid', 'session_id', 'message', 'hook_event_name', 'seq', 'dir', 'ev', 'frame'];
const CLIENT_KEYS = new Set(['text', 'clientMsgId', 'client', 'caller', 'mode', 'singleAttempt']);
const STARTED_BY = new Set(['peer', 'notice', 'self-check', 'wake', 'auto-wrap', 'unknown']);

const MAX_TEXT = 64 * 1024;
const MAX_INDEX = 5000;

const ok = (extra) => ({ ok: true, status: 'done', reason: null, ...extra });
const refused = (reason, extra) => ({ ok: false, status: 'refused', reason, ...extra });
const errored = (reason, extra) => ({ ok: false, status: 'error', reason, ...extra });
const label = (v, max = 40) => String(v == null ? '' : v).replace(/[^A-Za-z0-9 _.@#:-]/g, '').slice(0, max);

function readRows(file) {
  const rows = [];
  for (const f of [`${file}.1`, file]) {
    let raw;
    try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* a torn last line is skipped, never fatal */ }
    }
  }
  return rows;
}

// Why a frame is not Lenny's client message, or null when it is one.
function notClientReason(m) {
  if (Array.isArray(m)) return 'an event batch is not a client message';
  if (!m || typeof m !== 'object') return 'not a client message';
  const proto = Object.getPrototypeOf(m);
  if (proto !== Object.prototype && proto !== null) return 'not a plain client frame';
  const ev = EVENT_KEYS.find((k) => Object.prototype.hasOwnProperty.call(m, k));
  if (ev) return `not a client message: carries "${ev}" (a stream, hook or peer event)`;
  const extra = Object.keys(m).find((k) => !CLIENT_KEYS.has(k));
  if (extra) return `not a client message: unexpected field "${label(extra, 24)}"`;
  for (const k of ['caller', 'client']) {
    if (m[k] == null) continue;
    if (typeof m[k] !== 'string' || !CLIENTS.has(m[k].trim().toLowerCase())) return `${k} "${label(m[k], 24)}" cannot speak for Lenny (only phone, desktop or telegram)`;
  }
  if (m.caller != null && m.client != null && m.caller.trim().toLowerCase() !== m.client.trim().toLowerCase()) return 'caller and client disagree';
  if (typeof m.text !== 'string' || !m.text.trim()) return 'text required';
  if (m.singleAttempt !== undefined && typeof m.singleAttempt !== 'boolean') return 'singleAttempt must be a boolean';
  if (m.text.length > MAX_TEXT) return `text over ${MAX_TEXT} chars`;
  if (typeof m.clientMsgId !== 'string' || !m.clientMsgId.trim()) return 'clientMsgId required';
  return null;
}

function createDesk({ dataDir, file, now = Date.now, newId, maxBytes } = {}) {
  const deskFile = file || path.join(dataDir || '.', 'desk.jsonl');
  const mintId = typeof newId === 'function' ? newId : () => `said-${crypto.randomUUID()}`;
  const rotateOpts = maxBytes ? { maxBytes } : undefined;

  const byClientMsg = new Map();   // clientMsgId -> saidId
  const said = new Map();          // saidId -> { state, echoUuid, resultId }
  let doorClaimed = false;
  let closed = false;
  const key = fileKey(deskFile);

  const index = (row) => {
    if (row.kind === 'said' && row.saidId) {
      said.set(row.saidId, { state: row.state || 'minted', echoUuid: null, resultId: null, singleAttempt: row.singleAttempt === true });
      if (row.clientMsgId) byClientMsg.set(row.clientMsgId, row.saidId);
      while (said.size > MAX_INDEX) {
        const evict = [...said].find(([, value]) => value.state !== 'queued');
        if (!evict) break;
        said.delete(evict[0]);
      }
      while (byClientMsg.size > MAX_INDEX) byClientMsg.delete(byClientMsg.keys().next().value);
    } else if (row.kind === 'state' && said.has(row.saidId)) {
      const s = said.get(row.saidId);
      s.state = row.state;
      if (row.echoUuid) s.echoUuid = row.echoUuid;
      if (NATIVE_STARTS.includes(row.receiptBasis)) { s.receiptBasis = row.receiptBasis; s.threadId = row.threadId; s.sendId = row.sendId; }
      if (row.resultId) s.resultId = row.resultId;
    }
  };
  for (const row of readRows(deskFile)) index(row);

  function write(row) {
    try { fs.mkdirSync(path.dirname(deskFile), { recursive: true }); } catch { /* append reports it */ }
    // Pending work must outlive journal rotation. Resume normal bounded history
    // once every queued message has been claimed or cancelled.
    const hasQueued = [...said.values()].some(s => s.state === 'queued');
    if (!appendRotating(deskFile, `${JSON.stringify(row)}\n`, hasQueued ? { maxBytes: Infinity } : rotateOpts)) return false;
    index(row);
    return true;
  }

  // The mint. Reachable only through the door below.
  function mint(m) {
    if (closed) return refused('this desk is closed: its client door no longer mints', { saidId: null });
    const why = notClientReason(m);
    if (why) return refused(why, { saidId: null });
    const prior = byClientMsg.get(m.clientMsgId);
    if (prior) return ok({ saidId: prior, repeat: true });
    const saidId = mintId();
    const row = { kind: 'said', saidId, clientMsgId: m.clientMsgId, client: String(m.caller || m.client || 'phone').trim().toLowerCase(), ts: now(), text: m.text, state: 'minted' };
    if (m.singleAttempt === true) row.singleAttempt = true;
    if (!write(row)) return errored('desk.jsonl write failed: no saidId minted', { saidId: null });
    return ok({ saidId, repeat: false });
  }

  // One door per desk FILE, claimed once by the bridge's client-message handler.
  function claimClientDoor() {
    if (closed) throw new Error('said: this desk is closed');
    if (doorClaimed || CLAIMED.has(key)) throw new Error('said: the client door is already claimed for this desk file');
    doorClaimed = true;
    CLAIMED.add(key);
    return Object.freeze({ say: (m) => mint(m) });
  }

  // Shutdown: this desk's door stops minting and the file's claim is released,
  // so the next desk on the same file (a restart in tests, a re-init) may claim.
  function close() {
    if (closed) return;
    closed = true;
    if (doorClaimed) CLAIMED.delete(key);
  }

  // Receipt states (D6). Fail closed: a refused transition writes nothing.
  function mark(saidId, state, extra = {}) {
    const s = said.get(saidId);
    if (!s) return refused(`unknown saidId ${label(saidId, 64)}`);
    if (!STATES.includes(state) || state === 'minted') return refused(`unknown state ${label(state, 24)}`);
    if (FINAL.has(s.state)) return refused(`saidId already ${s.state}`);
    const row = { kind: 'state', saidId, state, ts: now() };
    if (state === 'queued' && s.state !== 'minted') return refused('only a new message can be queued');
    if (state === 'has-it') {
      if (typeof extra.echoUuid !== 'string' || !extra.echoUuid) return refused('has-it needs the replay echo uuid');
      row.echoUuid = extra.echoUuid;
    }
    if (state === 'started') {
      const basis = extra.receiptBasis || 'codex-turn.started';
      if (!NATIVE_STARTS.includes(basis) || !['sent', 'noack', 'pending-hold', 'queued'].includes(s.state) || typeof extra.threadId !== 'string' || !extra.threadId || typeof extra.sendId !== 'string' || !extra.sendId) return refused('started needs a sent message and its native conversation/start receipt');
      row.receiptBasis = basis; row.threadId = extra.threadId; row.sendId = extra.sendId;
    }
    if (state === 'replying' && extra.sendId) {
      if (!NATIVE_STARTS.includes(s.receiptBasis) || (extra.receiptBasis && s.receiptBasis !== extra.receiptBasis) || s.sendId !== extra.sendId || s.threadId !== extra.threadId) return refused('replying does not match the recorded native turn start');
    }
    if (state === 'done') {
      if (!DONE_FROM.has(s.state)) return refused(`no echo recorded (state ${s.state}): a done now would be a false receipt`);
      if (typeof extra.resultId !== 'string' || !extra.resultId) return refused('done needs the result id');
      row.resultId = extra.resultId;
      if (extra.merged) row.merged = true;
    }
    if (state === 'pending-hold' && extra.resultId) row.resultId = String(extra.resultId);
    if (extra.reason) row.reason = String(extra.reason).slice(0, 200);
    if (!write(row)) return errored('desk.jsonl write failed');
    return ok({ saidId, state });
  }

  // The reply record on done (failure F9). For Lenny's sends every saidId must
  // already be done. A peer/notice-started turn passes startedBy and no saidIds.
  function reply({ saidIds = [], text, footer = null, resultId, startedBy, outcome = 'done' } = {}) {
    if (!['done', 'failed', 'stopped'].includes(outcome)) return refused('invalid reply outcome');
    if (typeof resultId !== 'string' || !resultId) return refused('resultId required');
    const ids = Array.isArray(saidIds) ? saidIds : [saidIds];
    if (!ids.length && !STARTED_BY.has(String(startedBy))) return refused('a reply closes saidIds, or names who started the turn');
    for (const id of ids) {
      const s = said.get(id);
      if (!s) return refused(`unknown saidId ${label(id, 64)}`);
      if (s.state !== outcome) return refused(`saidId ${label(id, 64)} is ${s.state}, not ${outcome}: its reply is not attached`);
    }
    const row = { kind: 'reply', saidId: ids.length ? ids[ids.length - 1] : null, saidIds: ids, text: String(text == null ? '' : text), footer, resultId, ts: now() };
    if (outcome !== 'done') row.outcome = outcome;
    if (!ids.length) row.startedBy = String(startedBy);
    if (!write(row)) return errored('desk.jsonl write failed');
    return ok({ saidIds: ids });
  }

  // A turn Lenny did not start (a peer message, a notice). Facts only; no saidId, ever.
  function noteTurn({ startedBy, name, resultId } = {}) {
    const row = { kind: 'turn', startedBy: STARTED_BY.has(String(startedBy)) ? String(startedBy) : 'unknown', name: label(name, 40) || null, resultId: resultId ? label(resultId, 80) : null, ts: now(), saidId: null };
    if (!write(row)) return errored('desk.jsonl write failed');
    return ok({ saidId: null });
  }

  // A line in the conversation that is nobody's words: a fresh conversation began (1.9.91).
  function note({ note: kind, text } = {}) {
    const row = { kind: 'note', note: label(kind, 20) || 'note', text: String(text == null ? '' : text).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300), ts: now(), saidId: null };
    if (!write(row)) return errored('desk.jsonl write failed');
    return ok({ saidId: null });
  }

  // op.desk: the record verbatim (both sides), plus each saidId's current state.
  function read({ sinceTs, tail } = {}) {
    let rows = readRows(deskFile);
    if (sinceTs != null && Number.isFinite(Number(sinceTs))) rows = rows.filter((r) => Number(r.ts) >= Number(sinceTs));
    if (tail != null && Number(tail) > 0) rows = rows.slice(-Math.floor(Number(tail)));
    const states = {};
    for (const [id, s] of said) states[id] = s.state;
    return ok({ turns: rows, states });
  }

  const stateOf = (saidId) => (said.get(saidId) || {}).state || null;
  const isSaid = (saidId) => said.has(saidId);
  const isSingleAttempt = (saidId) => said.get(saidId)?.singleAttempt === true;
  const saidIdFor = (clientMsgId) => byClientMsg.get(clientMsgId) || null;
  // Read the journal, not a UI tail: pending messages can precede many activity rows.
  const queued = () => readRows(deskFile).filter(r => r.kind === 'said' && said.get(r.saidId)?.state === 'queued');

  return { claimClientDoor, close, mark, reply, noteTurn, note, read, stateOf, isSaid, isSingleAttempt, saidIdFor, queued };
}

module.exports = { createDesk, STATES };
