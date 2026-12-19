'use strict';
// Slice 5 — the tell ledger and fleet.await (plan §4 slice 5, verb table
// fleet.tell / fleet.await; slice-0 sheet rows (a) (b) and A-low 3–4, 12).
//
// CARL messages a live session with the CLI's own SendMessage. Two pieces of
// the bridge watch that one tool:
//   - scripts/sendmessage-gate.mjs, a PreToolUse hook, decides BEFORE the
//     tool runs (allow-list, busy, walled peers) and writes a `gate` row;
//   - this file follows the send AFTER it: brain.js hands it the tool_use row
//     (recordSend), the tool_result (recordResult) and the CLI's own
//     cross-session notices (recordNotice), and fleet.await reads it back.
// Both write <bridge>/data/operator/tell.jsonl, one JSON object per line.
//
// What the CLI says, measured in slice 0 (fixtures/hold-notice.jsonl):
//   - the tool_result is {"success":true,"message":"… queued there — a
//     [Cross-session delivery notice] follows if that session holds it …"} —
//     QUEUED, not delivered and certainly not a reply;
//   - a receiver in another permission mode HOLDS it: ~0.5 s later the sender's
//     stream carries system/informational "Cross-session message held for
//     approval (recipient: <pipe>)…", and 5:00 later (dialogExpiry, in -p)
//     "Cross-session message expired without approval (recipient: <pipe>)…";
//   - CLI 2.1.295 (slice-5 proof, 2026-10-08) names the recipient by its
//     handle, never a msg_id, in that stream line: "Cross-session message held
//     by the receiving session (recipient: @scratch-prompting). …", and a
//     receiver can DROP a message at its inbox (a repeat, a rate limit, a full
//     queue): "Cross-session message was dropped at the recipient session's
//     inbox (recipient: @scratch-peer) and not delivered — it repeated your
//     previous message. …". The model-facing twin "[Cross-session delivery
//     notice] … (recipient: uds:<pipe>; msg_id: <id>) …" carries the pipe and
//     the msg_id the tool_result returned. parseNotice reads every shape; a
//     notice is matched msg_id → handle → pipe → the one open send, and one it
//     cannot place is logged with what it parsed and tried again on later reads;
//   - a send to an idle session starts its turn within ~1.5 s; to a busy one
//     it is read between its tool calls; the session's answer is its Stop.
// So fleet.await reads the target's own hooks off the bus (lib/fleet/events.js
// overlayFor), never CARL's words, and never calls a queue a reply. The
// PICKUP is the proof of delivery: the target's UserPromptSubmit whose prompt
// is the CLI's <cross-session-message> wrapper from CARL's pipe, carrying this
// message's body (events.js keeps the sender pipe and a hash of the body,
// never the text). Every state below is read from evidence, never inferred:
//   replied            a Stop AFTER the pickup, and the target is idle now
//   still-working      the target is busy (picked up or not yet)
//   delivered-no-reply picked up, the target is idle, no Stop since the pickup
//   queued             the CLI queued it and no pickup is seen yet — NOT delivered
//                      (a Stop with no pickup before it answers some other turn)
//   held               the CLI said held for approval (Lenny approves in that
//                      terminal); a later pickup or the CLI's "released after
//                      approval" moves it on to the rows above
//   expired            the CLI's own expiry notice — never inferred from a clock
//   dropped            the CLI's own drop notice: the receiver's inbox refused
//                      it (a repeat, a rate limit, a full queue) — closed, not
//                      delivered, never retried by this file
// Delivery is never shown as a reply; held is never shown as delivery.
// An await returns the moment the deciding event lands (events.js frames,
// the tool_result, a notice wake its waiters) or at waitMs (≤ 60 s) — never a
// polling loop.
//
// The policy file (tell-policy.json) is the gate's input; op.tell.allow
// (Lenny's phone or desktop, never the MCP door) is its only writer.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createOplog, mask } = require('./oplog');
const { appendRotating } = require('../rotate');
const { bodySha } = require('../fleet/events');   // the same hash events.js keeps for a pickup's body

const DEFAULT_DATA_DIR = path.join(__dirname, '..', '..', 'data', 'operator');
const DEFAULT_SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
const POLICY_FILE = 'tell-policy.json';
const LEDGER_FILE = 'tell.jsonl';
const WAIT_MAX_MS = 60_000;
const WAIT_DEFAULT_MS = 30_000;
const HOLD_EXPIRY_MS = 5 * 60_000;     // dialogExpiry: slice 0 (b) expired at 5:00 (a note on a held row only — expiry is the CLI's to say)
const NOTICE_GRACE_MS = 3_000;         // a hold notice followed the tool_result by ~0.5 s in (b)
const GATE_SKEW_MS = 5_000;            // a gate row may land this far before the bridge sees the tool_use
const PENDING_MAX_MS = 30 * 60_000;    // a send older than this no longer marks a human prompt `mixed`
const NOTICE_SKEW_MS = 2_000;          // a notice speaks only for a send made before it (this much clock slack)
const UNMATCHED_MAX = 50;              // notices kept for a later match (each also lives PENDING_MAX_MS at most)
const MAX_SENDS = 200;
const RESULT_TEXT_CAP = 4000;
const PREVIEW_CAP = 200;
const ALLOW_MAX = 50;
const NAME_MAX = 200;
const NOW_MAX_S = 3600;

const STATES = Object.freeze(['replied', 'still-working', 'delivered-no-reply', 'queued', 'held', 'expired', 'dropped']);

// The gate's own refusal sentences (scripts/sendmessage-gate.mjs REASONS; its
// test proves every one matches). An errored SendMessage result counts as the
// GATE's refusal only in these words — a bare "PreToolUse"/"hook" error (another
// hook, a CLI error) is not the gate speaking. brain.js uses this same regex.
const GATE_WORDS_RE = /peer gone: |name ambiguous: |owner-agent-bridge: |not on Lenny.s allow-list|is mid-turn \(busy\)|is not idle \(status |gate error: |no recipient: the SendMessage call names nobody|broadcast refused: |is CARL himself: |proven covers cli sessions only|recipient fields disagree: |unsupported send type: /;

// The CLI's cross-session notices. Every event comes in two shapes (CLI
// 2.1.295; slice 0's 2.1.287 wording still parses): the system/informational
// line in CARL's stream — the one brain.js forwards — names the recipient
// ("@handle", "@handle at <pipe>" when two sessions share it, or a bare pipe)
// and never a msg_id; the model-facing "[Cross-session delivery notice]" names
// the pipe and the msg_id. One notice can cover several messages:
// "Cross-session messages (2) …" / "2 of your messages …".
const NOTICE_HEAD_RE = /Cross-session (?:messages?\b|delivery notice)/i;
// Read off the notice's own head (before its "(recipient…" part), in this
// order: the held notice's explanation mentions expiry, the expiry notice's a
// later hold. A head none of these name is 'unknown': matched and logged, the
// send's state left to the evidence.
const NOTICE_KINDS = [
  ['dropped', /\bdropped\b/i],
  ['delivered', /released after approval|approved and released/i],
  ['expired', /expired without approval|not approved before expiry|\bexpired\b/i],
  ['denied', /\bdenied\b/i],
  ['held', /\bheld\b/i],
  ['refused', /\brefused\b/i],
];
const RESOLVES_HOLD = new Set(['expired', 'denied', 'delivered']);

/**
 * One cross-session notice → { kind, count, recipients:[{handle, pipe}],
 * msgIds, raw } — or null when the text is not one. Pure; exported for tests.
 */
function parseNotice(text) {
  const body = textOf(text);
  const h = NOTICE_HEAD_RE.exec(body);
  if (!h) return null;
  const rest = body.slice(h.index);
  const paren = /\(\s*((?:recipients?|msg_id)\s*:[^)]*)\)/i.exec(rest);
  const head = paren ? rest.slice(0, paren.index) : rest.split(/\.(?:\s|$)/)[0];
  const kind = (NOTICE_KINDS.find(([, re]) => re.test(head)) || ['unknown'])[0];
  const cm = /Cross-session messages \((\d+)\)/i.exec(rest) || /\b(\d+) of your messages\b/i.exec(rest);
  const count = cm ? Math.max(1, Math.min(MAX_SENDS, Number(cm[1]))) : 1;
  const recipients = [];
  const msgIds = [];
  let raw = null;
  if (paren) {
    for (const part of paren[1].split(/;\s*/)) {
      const m = /^(recipients?|msg_id)\s*:\s*(.*)$/i.exec(part.trim());
      if (!m) continue;
      const items = m[2].split(/,\s*/).map((x) => x.trim()).filter((x) => x && x !== '…' && x !== '...');
      if (/^msg_id$/i.test(m[1])) { for (const x of items) if (/^[\w-]{6,}$/.test(x)) msgIds.push(x); continue; }
      raw = m[2].trim();
      for (const x of items) {
        if (!x.startsWith('@')) { recipients.push({ handle: null, pipe: x }); continue; }
        const at = x.lastIndexOf(' at ');
        recipients.push(at > 1 ? { handle: x.slice(1, at).trim(), pipe: x.slice(at + 4).trim() } : { handle: x.slice(1).trim(), pipe: null });
      }
    }
  }
  return { kind, count, recipients, msgIds, raw };
}

const sha = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const textOf = (v) => {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((c) => (c && typeof c === 'object' && typeof c.text === 'string' ? c.text : (typeof c === 'string' ? c : ''))).join('');
  if (v && typeof v === 'object') { try { return JSON.stringify(v); } catch { return String(v); } }
  return v == null ? '' : String(v);
};
/** The msg_id the CLI's SendMessage result carries ({"success":true,…,"msg_id":"…"}), or null. */
function msgIdOf(text) {
  const t = typeof text === 'string' ? text : '';
  try { const j = JSON.parse(t); if (j && typeof j === 'object' && typeof j.msg_id === 'string' && j.msg_id.trim()) return j.msg_id.trim(); } catch { /* not JSON: read the words */ }
  const m = /"msg_id"\s*:\s*"([^"]+)"/.exec(t) || /\bmsg_id:\s*([\w-]{6,})/i.exec(t);
  return m ? m[1] : null;
}
const msOf = (at) => { const n = typeof at === 'number' ? at : Date.parse(at || ''); return Number.isFinite(n) ? n : null; };
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const sidOf = (r) => str(r && r.sessionId) || str(r && r.session_id);
const barePipe = (v) => String(v || '').replace(/^uds:/i, '');

/**
 * TWIN of scripts/sendmessage-gate.mjs resolveTarget (same order, same rules —
 * tell.test.js runs both on one table): identity first (sessionId, the pipe
 * address), then an exact unique name, then a unique 8+ char sessionId prefix
 * (fleet_list's short id). The gate allows what this resolves, so the two must
 * never disagree. → { ok:true, record, by } | { ok:false, kind:'gone'|'ambiguous', count }
 */
function resolveTarget(records, recipient) {
  const recs = (Array.isArray(records) ? records : []).filter((r) => r && typeof r === 'object' && sidOf(r));
  const want = str(recipient);
  if (!want) return { ok: false, kind: 'gone', count: 0 };
  const bySid = recs.filter((r) => sidOf(r) === want);
  if (bySid.length === 1) return { ok: true, record: bySid[0], by: 'sessionId' };
  const bare = barePipe(want);
  const bySock = recs.filter((r) => { const s = str(r.messagingSocketPath); return s && (s === want || s === bare || barePipe(s) === bare); });
  if (bySock.length === 1) return { ok: true, record: bySock[0], by: 'socket' };
  const byName = recs.filter((r) => typeof r.name === 'string' && r.name === want);
  if (byName.length === 1) return { ok: true, record: byName[0], by: 'name' };
  if (byName.length > 1) return { ok: false, kind: 'ambiguous', count: byName.length };
  if (want.length >= 8 && /^[0-9a-f-]+$/i.test(want)) {
    const byShort = recs.filter((r) => sidOf(r).startsWith(want));
    if (byShort.length === 1) return { ok: true, record: byShort[0], by: 'short' };
    if (byShort.length > 1) return { ok: false, kind: 'ambiguous', count: byShort.length };
  }
  return { ok: false, kind: 'gone', count: 0 };
}

/* ---------------------------------------------------------------- policy -- */

function policyPath(dataDir = DEFAULT_DATA_DIR) { return path.join(dataDir, POLICY_FILE); }

/** → { ok:true, policy, file } | { ok:false, missing?, reason, file } */
function readPolicy(dataDir = DEFAULT_DATA_DIR) {
  const file = policyPath(dataDir);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    return { ok: false, missing: e.code === 'ENOENT', reason: e.code === 'ENOENT' ? 'no policy file: the gate refuses every SendMessage until Lenny sets one (op.tell.allow)' : `policy unreadable: ${e.code || e.message}`, file };
  }
  try {
    const p = JSON.parse(raw.replace(/^﻿/, ''));
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, reason: 'policy is not an object', file };
    return { ok: true, policy: p, file };
  } catch (e) { return { ok: false, reason: `policy is not JSON: ${e.message}`, file }; }
}

function cleanName(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > NAME_MAX || /[\u0000-\u001f]/.test(s) || s === '*') return null;
  return s;
}

/**
 * Validate + merge one op.tell.allow patch and write it atomically (tmp +
 * rename). `allow` REPLACES the list; `proven` sets the flag; `now` merges
 * grants of N seconds (0 revokes one); expired grants are dropped.
 */
function writePolicy(dataDir, patch = {}, nowMs = Date.now(), by = null) {
  const { allow, proven, now } = patch || {};
  if (allow === undefined && proven === undefined && now === undefined) return { ok: false, status: 'refused', reason: 'nothing to set: give allow, proven or now' };
  let nextAllow;
  if (allow !== undefined) {
    if (!Array.isArray(allow)) return { ok: false, status: 'refused', reason: 'allow must be a list of session names or sessionIds' };
    if (allow.length > ALLOW_MAX) return { ok: false, status: 'refused', reason: `allow holds ${allow.length} entries; the cap is ${ALLOW_MAX}` };
    nextAllow = [];
    for (const a of allow) {
      const n = cleanName(a);
      if (!n) return { ok: false, status: 'refused', reason: `allow entry ${JSON.stringify(String(a)).slice(0, 60)} is not a session name or id (1–${NAME_MAX} chars, no "*")` };
      if (!nextAllow.includes(n)) nextAllow.push(n);
    }
  }
  if (proven !== undefined && typeof proven !== 'boolean') return { ok: false, status: 'refused', reason: 'proven must be true or false' };
  const grants = {};
  if (now !== undefined) {
    if (!now || typeof now !== 'object' || Array.isArray(now)) return { ok: false, status: 'refused', reason: 'now must be {name: seconds}' };
    for (const [k, v] of Object.entries(now)) {
      const n = cleanName(k);
      const s = Number(v);
      if (!n) return { ok: false, status: 'refused', reason: `now key ${JSON.stringify(String(k)).slice(0, 60)} is not a session name or id` };
      if (!Number.isFinite(s) || s < 0 || s > NOW_MAX_S) return { ok: false, status: 'refused', reason: `now.${n} must be 0–${NOW_MAX_S} seconds (0 revokes it)` };
      grants[n] = s;
    }
  }
  const cur = readPolicy(dataDir);
  if (!cur.ok && !cur.missing && nextAllow === undefined) return { ok: false, status: 'refused', reason: `${cur.reason}: give the whole allow list to replace it` };
  const base = cur.ok ? cur.policy : {};
  const keepNow = {};
  const baseNow = base.now && typeof base.now === 'object' && !Array.isArray(base.now) ? base.now : {};
  for (const [k, v] of Object.entries(baseNow)) if (Number(v) > nowMs) keepNow[k] = Number(v);
  for (const [k, s] of Object.entries(grants)) { if (s === 0) delete keepNow[k]; else keepNow[k] = nowMs + Math.round(s * 1000); }
  const policy = {
    allow: nextAllow !== undefined ? nextAllow : (Array.isArray(base.allow) ? base.allow.filter((a) => cleanName(a)) : []),
    proven: proven !== undefined ? proven : base.proven === true,
    now: keepNow,
    updatedAt: new Date(nowMs).toISOString(),
    ...(by ? { updatedBy: String(by).slice(0, 40) } : {}),
  };
  const file = policyPath(dataDir);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(policy, null, 2));
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
    return { ok: false, status: 'error', reason: `policy not written: ${e.code || e.message}` };
  }
  // The reply is the file AS WRITTEN: read back, never the object in hand
  // (2026-10-08: a reply carried an expiry the file did not hold).
  const back = readPolicy(dataDir);
  if (!back.ok) return { ok: false, status: 'error', reason: `policy written but not read back: ${back.reason}`, policy: null, file };
  if (JSON.stringify(back.policy) !== JSON.stringify(policy)) {
    return { ok: false, status: 'partial', reason: 'the policy file changed between this write and its read-back: the reply is the file as it reads now', policy: back.policy, file };
  }
  return { ok: true, status: 'done', reason: null, policy: back.policy, file };
}

/* ---------------------------------------------------------------- ledger -- */

function readLedger(file) {
  const rows = [];
  for (const f of [`${file}.1`, file]) {
    let raw;
    try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* a torn line is skipped */ }
    }
  }
  return rows;
}

/* --------------------------------------------------------------- the ledger instance -- */

function createTell(opts = {}) {
  const deps = {
    dataDir: DEFAULT_DATA_DIR,
    events: null,                    // lib/fleet/events.js (overlayFor)
    agents: null,                    // lib/fleet/agents.js (settings().sessionsDir)
    registry: null,                  // () => registry records; default reads the sessions folder
    now: () => Date.now(),
    log: () => {},
    emit: () => {},                  // a desk 'staff' frame on every state change
    setTimer: (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; },
    clearTimer: (t) => clearTimeout(t),
    ...opts,
  };
  const ledgerFile = path.join(deps.dataDir, LEDGER_FILE);
  const sends = new Map();          // toolUseId -> send
  const waiters = new Set();
  const log = (m) => { try { deps.log(m); } catch { /* not ours */ } };

  function write(row) {
    try { fs.mkdirSync(deps.dataDir, { recursive: true }); } catch { /* append reports it */ }
    const ok = appendRotating(ledgerFile, `${JSON.stringify(row)}\n`);
    if (!ok) log(`[tell] ledger row not written: ${ledgerFile}`);
    return ok;
  }

  function sessionsDir() {
    try { const s = deps.agents && typeof deps.agents.settings === 'function' ? deps.agents.settings() : null; if (s && s.sessionsDir) return s.sessionsDir; } catch { /* default */ }
    return DEFAULT_SESSIONS_DIR;
  }
  function records() {
    if (typeof deps.registry === 'function') { try { return deps.registry() || []; } catch { return null; } }
    const dir = sessionsDir();
    let names;
    try { names = fs.readdirSync(dir); } catch { return null; }
    const out = [];
    for (const n of names) {
      if (!/^\d+\.json$/.test(n)) continue;
      try { const d = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); if (d && (d.sessionId || d.session_id) && d.pid) out.push(d); } catch { /* mid-write */ }
    }
    return out;
  }
  function findRecord(recs, { sessionId, to }) {
    if (!Array.isArray(recs)) return null;
    if (sessionId) return recs.find((r) => sidOf(r) === sessionId) || null;
    if (!to) return null;
    const t = resolveTarget(recs, to);
    return t.ok ? t.record : null;
  }
  function overlay(sessionId) {
    if (!sessionId || !deps.events || typeof deps.events.overlayFor !== 'function') return null;
    try { return deps.events.overlayFor(sessionId); } catch { return null; }
  }

  const pub = (s) => ({ opId: s.opId, toolUseId: s.toolUseId, saidId: s.saidId, to: s.to, toName: s.toName, toSessionId: s.toSessionId, msgId: s.msgId, sentAt: new Date(s.ts).toISOString(), chars: s.chars, state: s.state });

  function staff(s, state, reason) {
    if (s.lastStaff === `${state}|${reason}`) return;
    s.lastStaff = `${state}|${reason}`;
    try { deps.emit({ kind: 'staff', opId: s.opId, toolUseId: s.toolUseId, to: s.toName || s.to, toSessionId: s.toSessionId, state, reason, ts: deps.now() }); } catch (e) { log(`[tell] staff frame threw: ${e.message}`); }
  }

  function prune() {
    if (sends.size <= MAX_SENDS) return;
    const old = [...sends.values()].sort((a, b) => a.ts - b.ts);
    while (sends.size > MAX_SENDS && old.length) sends.delete(old.shift().toolUseId);
  }

  /** The tool_use row of a SendMessage (brain.js). */
  function recordSend({ saidId, toolUseId, to, toSessionId, fromSessionId, text, ts } = {}) {
    const id = toolUseId ? String(toolUseId) : `nouse-${crypto.randomUUID()}`;
    const recs = records();
    const rec = findRecord(recs, { sessionId: toSessionId || null, to: to || null });
    const self = fromSessionId ? findRecord(recs, { sessionId: String(fromSessionId) }) : null;
    const body = typeof text === 'string' ? text : textOf(text);
    const s = {
      opId: `tell-${sha(id).slice(0, 20)}`,
      toolUseId: id, saidId: saidId || null,
      to: to == null ? null : String(to).slice(0, NAME_MAX),
      toName: rec && typeof rec.name === 'string' ? rec.name : (to == null ? null : String(to).slice(0, NAME_MAX)),
      toSessionId: toSessionId || sidOf(rec),
      toSocket: rec && rec.messagingSocketPath ? String(rec.messagingSocketPath) : null,
      resolved: !!rec,                 // the registry named this target (a notice naming another can't be its)
      fromSessionId: fromSessionId ? String(fromSessionId) : null,
      fromSocket: self && self.messagingSocketPath ? String(self.messagingSocketPath) : null,
      // The target's state when CARL sent: a busy target's next Stop ends the
      // turn it was already in, never CARL's (only a pickup starts CARL's).
      statusAtSend: rec && typeof rec.status === 'string' ? rec.status : null,
      bodySha: body.trim() ? bodySha(body) : null,
      chars: body.length,
      ts: Number.isFinite(Number(ts)) && Number(ts) > 0 ? Number(ts) : deps.now(),
      state: 'sending', result: null, resultText: null, resultAt: null, msgId: null,
      heldAt: null, holdText: null, expiredAt: null, expiryText: null, repliedAt: null,
      droppedAt: null, dropText: null, releasedAt: null, releaseText: null, refuseText: null, noticeText: null,
      pickup: null, gate: null, ungated: false,
      lastStaff: null,
    };
    sends.set(id, s);
    prune();
    write({ ts: deps.now(), kind: 'send', opId: s.opId, toolUseId: id, saidId: s.saidId, to: s.to, toName: s.toName, toSessionId: s.toSessionId, chars: s.chars, preview: mask(body).slice(0, PREVIEW_CAP) });
    // brain.js draws the 'sending' staff line itself; tell speaks for what follows.
    wake();
    return { ok: true, opId: s.opId, toolUseId: id, toSessionId: s.toSessionId };
  }

  /** Classify the CLI's answer to the tool call, keeping its words verbatim. */
  function classify(isError, text) {
    if (isError) return GATE_WORDS_RE.test(text) ? 'refused' : 'error';
    let j = null;
    try { j = JSON.parse(text); } catch { j = null; }
    if (j && typeof j === 'object') {
      if (j.success === false) return 'error';
      const m = typeof j.message === 'string' ? j.message : '';
      if (/held for approval/i.test(m)) return 'held';
      if (/expired without approval/i.test(m)) return 'expired';
      if (j.success === true) return 'queued';   // the CLI's own word: "queued there"
    }
    if (/held for approval/i.test(text)) return 'held';
    if (/expired without approval/i.test(text)) return 'expired';
    return 'unknown';
  }

  /** The tool_result of that SendMessage (brain.js). */
  function recordResult({ toolUseId, isError, text } = {}) {
    const s = sends.get(String(toolUseId));
    const body = textOf(text).slice(0, RESULT_TEXT_CAP);
    if (!s) { write({ ts: deps.now(), kind: 'result-orphan', toolUseId: toolUseId == null ? null : String(toolUseId), isError: !!isError, text: body }); return { ok: false, reason: 'unknown toolUseId' }; }
    const cls = classify(!!isError, body);
    s.result = cls;
    s.resultText = body;
    s.resultAt = deps.now();
    // The CLI's own id for this message: a delivery notice that carries it is this send's, whatever else it names.
    if (!isError) s.msgId = msgIdOf(textOf(text)) || s.msgId;
    if (cls === 'held') { s.state = 'held'; s.heldAt = s.resultAt; s.holdText = body; }
    else if (cls === 'expired') { s.state = 'expired'; s.expiredAt = s.resultAt; s.expiryText = body; }
    else s.state = cls;
    write({ ts: s.resultAt, kind: 'result', opId: s.opId, toolUseId: s.toolUseId, isError: !!isError, state: s.state, ...(s.msgId ? { msgId: s.msgId } : {}), text: body });
    // The gate's own row for this call: it names the target the gate judged
    // (the one resolver both share), and its absence on a send that RAN means
    // the hook did not run (a node that would not start, a timeout — the CLI
    // lets the tool through then). That is flagged, never assumed away.
    s.gate = gateRowFor(s);
    if (s.gate && s.gate.toSessionId && !s.toSessionId) {
      s.toSessionId = String(s.gate.toSessionId);
      const rec = findRecord(records(), { sessionId: s.toSessionId });
      if (rec) {
        s.resolved = true;
        if (typeof rec.name === 'string') s.toName = rec.name;
        if (rec.messagingSocketPath) s.toSocket = String(rec.messagingSocketPath);
        if (s.statusAtSend == null && typeof rec.status === 'string') s.statusAtSend = rec.status;
      }
    }
    if (!isError && cls !== 'error') {
      if (!s.gate) s.ungated = 'no gate row for this SendMessage: the PreToolUse gate did not run (hook crash or timeout fails open under the CLI contract)';
      else if (s.gate.decision !== 'allow') s.ungated = `the gate refused this SendMessage (${String(s.gate.reason || '').slice(0, 200)}) but it ran`;
      if (s.ungated) {
        write({ ts: deps.now(), kind: 'ungated-send', opId: s.opId, toolUseId: s.toolUseId, to: s.to, toSessionId: s.toSessionId, reason: s.ungated });
        log(`[tell] FINDING ${s.toolUseId}: ${s.ungated}`);
      }
    }
    // brain.js draws this staff line from the returned state; tell speaks for what follows.
    s.lastStaff = `${s.state}|result`;
    retryUnmatched();                  // a send that just failed may be what kept a notice ambiguous
    wake();
    return { ok: true, state: s.state, ...(s.ungated ? { ungated: s.ungated } : {}) };
  }

  /**
   * The gate's ledger row for one send: by tool_use id when the hook payload
   * carried one, else the earliest unclaimed allow/block row for the same
   * recipient from CARL inside the send's window.
   */
  const claimedGate = new Set();
  function gateRowFor(s) {
    let rows;
    try { rows = readLedger(ledgerFile); } catch { return null; }
    const gates = rows.filter((r) => r && r.kind === 'gate');
    const byId = gates.find((r) => r.toolUseId && r.toolUseId === s.toolUseId);
    if (byId) return byId;
    const lo = s.ts - GATE_SKEW_MS;
    const hi = (s.resultAt || deps.now()) + GATE_SKEW_MS;
    const key = (r) => `${r.ts}|${r.from}|${r.to}`;
    const hit = gates.find((r) => !r.toolUseId && Number(r.ts) >= lo && Number(r.ts) <= hi && r.to === s.to
      && (!s.fromSessionId || !r.from || r.from === s.fromSessionId) && !claimedGate.has(key(r)));
    if (!hit) return null;
    claimedGate.add(key(hit));
    if (claimedGate.size > MAX_SENDS * 2) claimedGate.delete(claimedGate.values().next().value);
    return hit;
  }

  /**
   * The target's pickup of THIS message (events.js peerPrompts): a cross-session
   * prompt after the tool_use whose body hash matches and, when both are known,
   * whose sender pipe is CARL's. A pickup another send already claimed is not
   * this one's.
   */
  function findPickup(s, ov) {
    if (s.pickup) return s.pickup;
    const list = ov && Array.isArray(ov.peerPrompts) ? ov.peerPrompts : [];
    for (const p of list) {
      const ms = Number.isFinite(Number(p.ms)) && Number(p.ms) > 0 ? Number(p.ms) : msOf(p.at);
      if (ms === null || ms <= s.ts) continue;
      if (p.bodySha && s.bodySha && p.bodySha !== s.bodySha) continue;
      if (p.from && s.fromSocket && barePipe(p.from) !== barePipe(s.fromSocket)) continue;
      const claimed = [...sends.values()].some((o) => o !== s && o.pickup && o.toSessionId === s.toSessionId && o.pickup.ms === ms && o.pickup.bodySha === (p.bodySha || null));
      if (claimed) continue;
      const by = p.bodySha && s.bodySha ? 'body' : (p.from && s.fromSocket ? 'pipe' : 'any cross-session prompt');
      return { ms, at: p.at || new Date(ms).toISOString(), bodySha: p.bodySha || null, by };
    }
    return null;
  }

  /* ------------------------------------------------ the CLI's cross-session notices -- */

  const unmatched = [];             // notices that named more open sends than they cover: tried again on later reads
  const samePipe = (a, b) => !!a && !!b && barePipe(a) === barePipe(b);
  const nameIs = (s, handle) => [s.toName, s.to].some((v) => typeof v === 'string' && v.replace(/^@/, '') === handle);

  /**
   * A send a notice made at `at` may still speak for: sent before it, not
   * closed, no reply, and — unless it is held — no pickup of it seen (a
   * message the target already read is not the one held or dropped).
   */
  function openFor(s, at) {
    if (s.state !== 'sending' && s.state !== 'queued' && s.state !== 'held') return false;
    if (s.repliedAt || s.ts > at + NOTICE_SKEW_MS) return false;
    if (s.state === 'held') return true;
    return !(s.pickup || findPickup(s, overlay(s.toSessionId)));
  }

  /**
   * The sends one notice speaks for, in the order the CLI's words allow:
   * its msg_id; else the handle it names when exactly as many open sends go to
   * that name as the notice counts; else the pipe, the same way; else the open
   * sends nothing in the notice contradicts, when exactly that many remain.
   * Anything else is ambiguous — never a guess between two.
   */
  function matchIn(pool, n) {
    const want = n.count;
    if (n.msgIds.length) {
      const hits = pool.filter((s) => s.msgId && n.msgIds.includes(s.msgId));
      if (hits.length) return { hits, by: 'msg_id' };
      if ([...sends.values()].some((s) => s.msgId && n.msgIds.includes(s.msgId))) return { hits: [], cands: [], why: 'its msg_id names a send that is closed already' };
    }
    const handles = n.recipients.filter((r) => r.handle);
    const pipes = n.recipients.map((r) => r.pipe).filter(Boolean);
    let cands = [];
    if (handles.length) {
      const per = handles.map((h) => {
        const hs = pool.filter((s) => nameIs(s, h.handle));
        const hp = h.pipe ? hs.filter((s) => samePipe(s.toSocket, h.pipe)) : [];
        return hp.length ? hp : hs;
      });
      const union = [...new Set(per.flat())];
      if (per.every((hs) => hs.length) && union.length === want) return { hits: union, by: 'name' };
      cands = union;
    }
    if (pipes.length) {
      const hits = pool.filter((s) => pipes.some((p) => samePipe(s.toSocket, p)));
      if (hits.length === want) return { hits, by: 'pipe' };
      cands = [...new Set([...cands, ...hits])];
    }
    // The registry may not have named a target (no pipe, no name): such a send
    // can be the one only when nothing else open could be.
    const free = pool.filter((s) => !((handles.length && s.resolved && !handles.some((h) => nameIs(s, h.handle)))
      || (pipes.length && s.toSocket && !pipes.some((p) => samePipe(s.toSocket, p)))));
    if (free.length === want) return { hits: free, by: 'single' };
    if (!cands.length) cands = free;
    return { hits: [], cands, why: cands.length ? `${cands.length} open sends fit, the notice covers ${want}` : 'no open send fits' };
  }

  function matchNotice(n, at) {
    const open = [...sends.values()].filter((s) => openFor(s, at));
    // expired / denied / released end a hold: a held send first, then any open
    // one (a hold whose own notice never matched is still `queued` here).
    const pools = RESOLVES_HOLD.has(n.kind) ? [open.filter((s) => s.state === 'held'), open]
      : n.kind === 'unknown' ? [open] : [open.filter((s) => s.state !== 'held')];
    let r = null;
    for (const pool of pools) {
      r = matchIn(pool, n);
      if (r.hits.length) return r;
    }
    return r;
  }

  function applyNotice(s, n, body, at) {
    if (n.kind === 'held') { s.state = 'held'; s.heldAt = at; s.holdText = body; }
    else if (n.kind === 'dropped') { s.state = 'dropped'; s.droppedAt = at; s.dropText = body; }
    else if (n.kind === 'expired') { s.state = 'expired'; s.expiredAt = at; s.expiryText = body; }
    else if (n.kind === 'delivered') { if (s.state === 'held') s.state = 'queued'; s.releasedAt = at; s.releaseText = body; }
    else if (n.kind === 'denied' || n.kind === 'refused') { s.state = 'refused-by-receiver'; s.refuseText = body; }
    else s.noticeText = body;          // a wording this file does not know: logged; the state stays the evidence's
  }

  function placeNotice(r, n, body, at, late) {
    for (const s of r.hits.sort((a, b) => a.ts - b.ts)) {
      applyNotice(s, n, body, at);
      write({ ts: late ? deps.now() : at, kind: 'notice', opId: s.opId, toolUseId: s.toolUseId, state: s.state, notice: n.kind, by: r.by, recipient: n.raw,
        ...(n.msgIds.length ? { msgIds: n.msgIds } : {}), ...(late ? { late: true, noticeAt: at } : {}), text: body.slice(0, RESULT_TEXT_CAP) });
      const ev = evaluate(s);
      staff(s, ev.row.state || s.state, ev.row.reason);
    }
    wake();
  }

  /** Notices that could not be placed: once a send closes, one may now fit exactly. */
  function retryUnmatched() {
    if (!unmatched.length) return;
    const nowMs = deps.now();
    for (const u of [...unmatched]) {
      if (nowMs - u.at > PENDING_MAX_MS) { unmatched.splice(unmatched.indexOf(u), 1); continue; }
      const r = matchNotice(u.n, u.at);
      if (!r || !r.hits.length) continue;
      unmatched.splice(unmatched.indexOf(u), 1);
      placeNotice(r, u.n, u.body, u.at, true);
    }
  }

  /** A system/informational the CLI printed in CARL's stream (held / dropped / expired / released / anything new). */
  function recordNotice({ text, content, ts } = {}) {
    const body = textOf(text !== undefined ? text : content);
    const n = parseNotice(body);
    if (!n) return { ok: false, reason: 'not a cross-session notice' };
    const at = Number.isFinite(Number(ts)) && Number(ts) > 0 ? Number(ts) : deps.now();
    retryUnmatched();                  // an older notice gets its turn first
    const r = matchNotice(n, at);
    if (!r || !r.hits.length) {
      const cands = r && r.cands ? r.cands : [];
      write({ ts: at, kind: 'notice-unmatched', recipient: n.raw, notice: n.kind, count: n.count,
        handles: n.recipients.filter((x) => x.handle).map((x) => x.handle), pipes: n.recipients.map((x) => x.pipe).filter(Boolean), msgIds: n.msgIds,
        candidates: cands.map((s) => s.opId), reason: (r && r.why) || 'no open send fits', text: body.slice(0, RESULT_TEXT_CAP) });
      if (cands.length > 1) {          // ambiguous, not foreign: a later read may place it
        unmatched.push({ n, body, at });
        while (unmatched.length > UNMATCHED_MAX) unmatched.shift();
      }
      return { ok: false, reason: `${(r && r.why) || 'no open send fits'} (${n.raw || 'no recipient named'})`, ...(cands.length > 1 ? { pending: true } : {}) };
    }
    placeNotice(r, n, body, at, false);
    const s = r.hits[0];
    return { ok: true, opId: s.opId, state: s.state, by: r.by, ...(r.hits.length > 1 ? { opIds: r.hits.map((x) => x.opId) } : {}) };
  }

  /**
   * One send's law-2 row now, and whether it is final (an await returns at
   * once on a final row). Never reads CARL's words — only the CLI's answers
   * and the target's own hooks (its pickup of this message, then its Stop).
   * Nothing here is inferred from a clock: held stays held until the CLI says
   * expired or the target picks the message up.
   */
  function evaluate(s) {
    const nowMs = deps.now();
    const label = s.toName || s.to || 'the session';
    const base = { reply: null };
    if (s.state === 'sending') return { final: false, row: { ok: false, status: 'partial', state: null, ...base, reason: 'the SendMessage has not come back yet (no tool_result)' } };
    if (s.state === 'refused') return { final: true, row: { ok: false, status: 'refused', state: null, ...base, reason: `the gate refused it: ${s.resultText}` } };
    if (s.state === 'error') return { final: true, row: { ok: false, status: 'error', state: null, ...base, reason: `SendMessage failed: ${s.resultText}` } };
    if (s.state === 'unknown') return { final: true, row: { ok: false, status: 'partial', state: null, ...base, reason: `the CLI's answer was not recognised: ${s.resultText}` } };
    if (s.state === 'refused-by-receiver') return { final: true, row: { ok: false, status: 'refused', state: null, ...base, reason: `refused by receiver: ${s.refuseText || s.resultText}` } };
    if (s.state === 'expired') {
      return { final: true, row: { ok: true, status: 'done', state: 'expired', ...base, reason: `expired: ${s.expiryText || 'the CLI said it expired without approval'}` } };
    }
    // The receiver's inbox refused it (a repeat, a rate limit, a full queue):
    // closed and NOT delivered, in the CLI's own words — no reply can follow.
    if (s.state === 'dropped') return { final: true, row: { ok: true, status: 'done', state: 'dropped', ...base, reason: `dropped: ${s.dropText}` } };
    const ov = overlay(s.toSessionId);
    const pickup = findPickup(s, ov);
    if (pickup && !s.pickup) {
      s.pickup = pickup;
      write({ ts: nowMs, kind: 'pickup', opId: s.opId, toolUseId: s.toolUseId, toSessionId: s.toSessionId, at: pickup.at, by: pickup.by, afterHold: s.state === 'held' });
    }
    const stopMs = ov && ov.lastStop ? msOf(ov.lastStop.at) : null;
    if (s.state === 'held') {
      if (!s.pickup) {
        const since = stopMs !== null && s.heldAt && stopMs > s.heldAt ? ` (${label} has finished a turn since, at ${ov.lastStop.at}; no pickup of this message seen)` : '';
        const late = s.heldAt && nowMs - s.heldAt >= HOLD_EXPIRY_MS ? ` — held ${Math.floor((nowMs - s.heldAt) / 60000)} min; no expiry notice from the CLI yet` : '';
        return { final: true, row: { ok: true, status: 'held', state: 'held', ...base, reason: `held by receiver: ${s.holdText} — not delivered until Lenny approves it in that terminal${since}${late}` } };
      }
      // Lenny approved it in that terminal: the target's own pickup says so.
      s.state = 'queued';
      s.approvedAt = s.pickup.ms;
    }
    // queued: the CLI queued it. What happened next is the target's to say.
    const recs = records();
    const rec = findRecord(recs, { sessionId: s.toSessionId, to: s.toSessionId ? null : s.to });
    const idle = rec ? rec.status !== 'busy' : !!(ov && ov.lastEvent && ov.lastEvent.event === 'Stop');
    if (s.pickup && stopMs !== null && stopMs > s.pickup.ms && idle) {
      if (!s.repliedAt) { s.repliedAt = nowMs; write({ ts: nowMs, kind: 'replied', opId: s.opId, toolUseId: s.toolUseId, pickupAt: s.pickup.at, stopAt: ov.lastStop.at, chars: typeof ov.lastStop.text === 'string' ? ov.lastStop.text.length : 0, mixed: !!ov.mixed }); }
      return { final: true, row: { ok: true, status: 'done', state: 'replied', reason: null,
        reply: { text: ov.lastStop.text == null ? null : ov.lastStop.text, ts: ov.lastStop.at, source: 'stop-hook', mixed: !!ov.mixed, ...(ov.lastStop.truncated ? { truncated: true } : {}) } } };
    }
    const endMs = ov && ov.ended ? msOf(ov.ended.at) : null;
    if (endMs !== null && endMs >= s.ts) {
      const r = ov.ended.reason === 'ended-without-event' ? 'ended without event' : `target died: ${label} ended (${ov.ended.reason})`;
      return { final: true, row: { ok: false, status: 'error', state: null, ...base, reason: r } };
    }
    // A failed turn speaks for CARL's message only once it was picked up; with
    // no pickup it is the turn the target was already in.
    const failMs = ov && ov.lastFailure ? msOf(ov.lastFailure.at) : null;
    if (failMs !== null && (s.pickup ? failMs > s.pickup.ms : failMs > s.ts && s.statusAtSend !== 'busy')) {
      return { final: true, row: { ok: false, status: 'error', state: null, ...base, reason: `stop-failure: ${ov.lastFailure.error || 'no reason given'}` } };
    }
    if (Array.isArray(recs) && !rec) return { final: true, row: { ok: false, status: 'error', state: null, ...base, reason: `target died: ${label} is not on this box any more` } };
    if (rec && rec.status === 'busy') {
      const why = s.pickup
        ? `${label} picked it up at ${s.pickup.at} and is mid-turn (busy) — no reply yet`
        : `${label} is mid-turn (busy); a message is read between its tool calls — no pickup seen yet, no reply yet`;
      return { final: false, row: { ok: true, status: 'done', state: 'still-working', ...base, reason: why } };
    }
    if (s.pickup) {
      return { final: false, row: { ok: true, status: 'done', state: 'delivered-no-reply', ...base, reason: `${label} picked it up at ${s.pickup.at} and has not finished a turn since: delivered, no reply yet` } };
    }
    const grace = s.resultAt ? s.resultAt + NOTICE_GRACE_MS : null;
    const earlier = s.statusAtSend === 'busy' && stopMs !== null && stopMs > s.ts
      ? `; its Stop at ${ov.lastStop.at} ended the turn it was already in, not an answer to CARL` : '';
    const released = s.releaseText ? `; released after a hold: ${s.releaseText}` : '';
    return { final: false, graceUntil: grace && grace > nowMs ? grace : null,
      row: { ok: true, status: 'done', state: 'queued', ...base, reason: `queued to ${label}, not delivered: no pickup of it seen yet${released}${earlier}` } };
  }

  function findSend({ opId, toolUseId, to } = {}) {
    if (toolUseId) return sends.get(String(toolUseId)) || null;
    const all = [...sends.values()].sort((a, b) => b.ts - a.ts);
    if (opId) return all.find((s) => s.opId === String(opId)) || null;
    if (to) return all.find((s) => s.to === String(to) || s.toName === String(to) || s.toSessionId === String(to)) || null;
    return null;
  }

  function finish(s, ev, startMs) {
    const row = { ...ev.row, send: pub(s), waitedMs: deps.now() - startMs };
    staff(s, row.state || s.state, row.reason);
    write({ ts: deps.now(), kind: 'await', opId: s.opId, toolUseId: s.toolUseId, state: row.state, status: row.status, waitedMs: row.waitedMs });
    return row;
  }

  /** fleet.await: the law-2 row the moment the deciding event lands, or at waitMs (≤ 60 s). */
  function awaitSend(p = {}) {
    retryUnmatched();                  // each read gives an ambiguous notice another chance to fit one send
    const s = findSend(p);
    if (!s) {
      const what = p.toolUseId ? `toolUseId ${String(p.toolUseId).slice(0, 40)}` : p.opId ? `opId ${String(p.opId).slice(0, 40)}` : p.to ? `a send to ${String(p.to).slice(0, 60)}` : null;
      return Promise.resolve({ ok: false, status: 'refused', state: null, reply: null, reason: what ? `unknown op: no ${what} in the tell ledger` : 'unknown op: give opId, toolUseId or to' });
    }
    const n = p.waitMs === undefined || p.waitMs === null || p.waitMs === '' ? WAIT_DEFAULT_MS : Number(p.waitMs);
    const waitMs = Number.isFinite(n) ? Math.max(0, Math.min(WAIT_MAX_MS, n)) : WAIT_DEFAULT_MS;
    const startMs = deps.now();
    const first = evaluate(s);
    if (first.final) return Promise.resolve(finish(s, first, startMs));
    return new Promise((resolve) => {
      const w = { s, done: false, timer: null };
      const settle = (ev) => {
        if (w.done) return;
        w.done = true;
        waiters.delete(w);
        if (w.timer) deps.clearTimer(w.timer);
        resolve(finish(s, ev, startMs));
      };
      const hardEnd = startMs + WAIT_MAX_MS;
      const arm = (atMs) => {
        if (w.timer) deps.clearTimer(w.timer);
        w.timer = deps.setTimer(() => {
          const ev = evaluate(s);
          // A hold notice can follow the queued answer by ~0.5 s: never call it
          // delivered inside that grace while the wait still has room.
          if (!ev.final && ev.graceUntil && ev.graceUntil > deps.now() && ev.graceUntil <= hardEnd) { arm(ev.graceUntil); return; }
          settle(ev);
        }, Math.max(0, atMs - deps.now()));
      };
      w.check = () => { const ev = evaluate(s); if (ev.final) settle(ev); };
      waiters.add(w);
      arm(startMs + waitMs);
    });
  }

  function wake() {
    for (const w of [...waiters]) { try { w.check(); } catch (e) { log(`[tell] await check threw: ${e.message}`); } }
  }

  /** A fleet.event frame from the hook bus (bridge.js tees events.js emit here). */
  function onEvent(e) {
    if (unmatched.length) { try { retryUnmatched(); } catch (err) { log(`[tell] notice retry threw: ${err.message}`); } }
    if (!waiters.size) return;
    const sid = e && e.sessionId;
    for (const w of [...waiters]) if (!sid || w.s.toSessionId === sid) { try { w.check(); } catch (err) { log(`[tell] await check threw: ${err.message}`); } }
  }

  /** events.js pendingSend: a send to this session waits on its reply (a human prompt now is `mixed`). */
  function pendingSend(sessionId) {
    if (!sessionId) return false;
    const nowMs = deps.now();
    for (const s of sends.values()) {
      if (s.toSessionId !== sessionId) continue;
      if (s.state !== 'sending' && s.state !== 'queued' && s.state !== 'held') continue;
      if (nowMs - s.ts > PENDING_MAX_MS) continue;
      const ov = overlay(sessionId);
      const pickup = findPickup(s, ov);
      if (s.state === 'held' && !pickup) continue;       // held is not delivered: nothing waits on the target yet
      const stopMs = ov && ov.lastStop ? msOf(ov.lastStop.at) : null;
      if (stopMs !== null && stopMs > (pickup ? pickup.ms : s.ts)) continue;   // its reply is in
      return true;
    }
    return false;
  }

  /** The ledger rows (gate + send + result + notice + await), newest last. */
  function read({ since, limit } = {}) {
    retryUnmatched();
    let rows = readLedger(ledgerFile);
    if (since != null && Number.isFinite(Number(since))) rows = rows.filter((r) => Number(r.ts) >= Number(since));
    const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
    return { ok: true, status: 'done', reason: null, rows: rows.slice(-lim) };
  }

  function list() { return [...sends.values()].sort((a, b) => a.ts - b.ts).map(pub); }
  function close() { for (const w of [...waiters]) { if (w.timer) deps.clearTimer(w.timer); waiters.delete(w); } }

  return { recordSend, recordResult, recordNotice, await: awaitSend, pendingSend, onEvent, read, list, close, dataDir: deps.dataDir, _evaluate: (id) => { const s = sends.get(String(id)); return s ? evaluate(s) : null; } };
}

/* ----------------------------------------- the bridge's one instance (verbs) -- */

let current = null;
let conf = { dataDir: DEFAULT_DATA_DIR };

/** bridge.js boot: build THE instance the verbs read. Returns it. */
function configure(d = {}) {
  if (current) current.close();
  conf = { ...conf, ...d };
  current = createTell(conf);
  return current;
}
function instance() { return current; }
function dataDir() { return (current && current.dataDir) || conf.dataDir || DEFAULT_DATA_DIR; }

/** op.tell.policy (read). */
function policyGet() {
  const r = readPolicy(dataDir());
  if (r.ok) return { ok: true, status: 'done', reason: null, policy: r.policy, file: r.file };
  if (r.missing) return { ok: true, status: 'done', reason: r.reason, policy: null, file: r.file };
  return { ok: false, status: 'error', reason: r.reason, policy: null, file: r.file };
}

/**
 * op.tell.allow (Lenny's): one op row in actions.jsonl, then the atomic write.
 * EVERY call runs: it reads the file fresh, times its grants from its own
 * clock, and replies with the file as written. The client's request id is
 * only a label here, never the dedup key — measured 2026-10-08: a request id
 * is unique per connection only (the phone's `r${n}` restarts at r1 on each
 * load, a script's at its first id), so a later grant with the same args and
 * a recycled id hashed to the first grant's opId, and oplog.act handed back
 * THAT receipt (its old expiry) without writing — after a revoke the file
 * kept `now: {}`. A repeated grant re-times itself, which is what a grant is.
 */
async function policySet(p = {}, { caller = 'phone', nonce = null, now = Date.now } = {}) {
  const dir = dataDir();
  const oplog = createOplog({ dataDir: dir, now });
  const args = { allow: p.allow, proven: p.proven, now: p.now };
  const callNonce = `${nonce != null && String(nonce) ? `${String(nonce).slice(0, 64)}:` : ''}${crypto.randomUUID()}`;
  return oplog.act({ verb: 'op.tell.allow', caller, helm: null, machineId: null, nonce: callNonce, args },
    () => writePolicy(dir, args, now(), caller));
}

function _reset() { if (current) current.close(); current = null; conf = { dataDir: DEFAULT_DATA_DIR }; }

module.exports = {
  createTell, configure, instance, policyGet, policySet, readPolicy, writePolicy, policyPath, readLedger,
  STATES, HOLD_EXPIRY_MS, WAIT_MAX_MS, WAIT_DEFAULT_MS, NOTICE_GRACE_MS, POLICY_FILE, LEDGER_FILE, DEFAULT_DATA_DIR,
  GATE_WORDS_RE, resolveTarget, parseNotice,
  _reset,
};
