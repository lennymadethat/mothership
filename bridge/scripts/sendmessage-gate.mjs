// SendMessage gate — slice 5. A PreToolUse command hook on ONE tool only.
//
// CARL is a full builder: slice 5 narrows nothing. It REMOVES SendMessage from
// CARL's deny list and puts this bridge-owned gate in front of that one tool.
// brain.js passes it in the inline --settings in EXEC form (no shell, never
// async — brain.js gateHooks):
//   { hooks: { PreToolUse: [ { matcher: 'SendMessage', hooks: [ { type: 'command',
//       command: <absolute node.exe>, args: [<absolute path of this file>], timeout: 10 } ] } ] } }
// Whether an INLINE --settings hooks block binds in -p on this CLI is
// UNMEASURED: the live slice-5 proof turn measures it (the self-check's
// SendMessage to "nobody" must come back refused BY THIS GATE — see
// selfcheck.js GATED). Until that turn passes, nothing here is proven live.
//
// Contract (Claude Code hooks): the hook reads one JSON object on stdin
// {hook_event_name:'PreToolUse', tool_name, tool_input, tool_use_id?, session_id, cwd, …}.
//   exit 0, NOTHING on stdout  = allow (the tool runs as normal);
//   exit 2, the reason on stderr = BLOCK (the CLI shows stderr to the model).
// This script never writes to stdout. It fails CLOSED for every error INSIDE
// the gate: anything thrown — malformed stdin, a missing or unreadable policy,
// an unreadable registry, a ledger it cannot write — is exit 2 with
// `gate error: <msg>`. It cannot fail closed for a failure OUTSIDE its own
// code: node that will not start, a module that will not load (a half-copied
// file), a crash before main(), or the 10 s hook timeout are NOT refusals
// under the CLI's bare hook contract (any exit but 2, and a timeout, let the
// tool run). Since bridge 1.9.55 (Lenny's step 0, 2026-10-08) brain.js adds
// onFailure: 'block' to this hook (CLI 2.1.295+, measured: a missing script
// blocked the send — "failed; blocking because onFailure is \"block\""), so
// those outside failures block the send too. The turn-1 self-check is what
// proves the gate binds, launchHash carries the gate's content hash and the
// onFailure key (a changed gate needs a new self-check), and tell.js flags any
// SendMessage that ran with no gate row behind it (for a CLI that ignores the key).
//
// What it decides, in this order (decide() is pure and exported for tests):
//   no recipient / recipient fields that disagree / a type other than
//   'message' / a broadcast              → block
//   the recipient on this box (registry ~/.claude/sessions/<pid>.json, by
//   sessionId, short id, pipe address or EXACT unique name):
//     none                                → block `peer gone: <name> is not on this box`
//     several by name                     → block `name ambiguous: …`
//   CARL himself                          → block
//   entrypoint sdk-cli                    → block `owner-agent-bridge: …` (the registry
//       carries no parent pid, so a bridge child cannot be told from an
//       agent-bridge peer: every sdk-cli target is walled — fail closed)
//   on the allow-list BY NAME while several live sessions hold that name
//                                         → block (only a listed sessionId picks one)
//   not on Lenny's allow-list and not proven → block
//   proven but not a cli (terminal) session  → block
//   busy with no live "now" grant         → block `<name> is mid-turn (busy) — …`
//   any status but idle (none, shell, waiting, anything new) with no live
//   "now" grant                           → block `<name> is not idle (…) — …`
//   else                                  → allow
// A "now" grant keyed by a name counts only while that name is unique.
// Every decision appends ONE line to <bridge>/data/operator/tell.jsonl:
//   { ts, kind:'gate', from, toolUseId, to, toSessionId, chars, decision, reason }
// The policy is <bridge>/data/operator/tell-policy.json
//   { allow:[names or sessionIds], proven:false, now:{ [name|sessionId]: <unix ms> }, updatedAt }
// written only by the op.tell.allow verb (Lenny's phone or desktop).
//
// Test-only flags (the fleet-event-hook --file precedent): --data <dir> and
// --sessions <dir> point the gate at temp folders. brain.js never passes them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_ROOT = path.resolve(HERE, '..');
export const DATA_DIR = path.join(BRIDGE_ROOT, 'data', 'operator');
export const POLICY_FILE = 'tell-policy.json';
export const LEDGER_FILE = 'tell.jsonl';
export const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
export const RECIPIENT_KEYS = ['to', 'recipient', 'name', 'agent'];
export const MESSAGE_KEYS = ['message', 'content', 'text'];

export const REASONS = Object.freeze({
  noRecipient: 'no recipient: the SendMessage call names nobody',
  broadcast: 'broadcast refused: name one session (slice 5 sends to one peer at a time)',
  gone: (n) => `peer gone: ${n} is not on this box`,
  ambiguous: (n, c) => `name ambiguous: ${n} matches ${c} sessions — ask Lenny which one he means (fleet_list shows them)`,
  sharedName: (n, c) => `name ambiguous: ${n} on the allow-list is held by ${c} sessions — Lenny must allow the sessionId`,
  fieldsDisagree: (vals) => `recipient fields disagree: ${vals.join(' vs ')} — name one session once`,
  unsupportedType: (t) => `unsupported send type: ${t} (slice 5 sends one message to one peer)`,
  self: (n) => `${n} is CARL himself: a session never messages itself`,
  walled: 'owner-agent-bridge: never message agent-bridge peers (walled repo)',
  notAllowed: 'not on Lenny\'s allow-list (slice 5: scratch-peer and scratch-prompting until he says proven)',
  notTerminal: (n, ep) => `${n} is not one of Lenny's terminal sessions (entrypoint ${ep || 'unknown'}): proven covers cli sessions only`,
  busy: (n) => `${n} is mid-turn (busy) — wait for idle (fleet_await) or Lenny says now`,
  notIdle: (n, st) => `${n} is not idle (${st ? `status ${st}` : 'status unknown'}) — wait for idle (fleet_await) or Lenny says now`,
});

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const sidOf = (r) => str(r && r.sessionId) || str(r && r.session_id);

/** The recipient a SendMessage call names: the first of to | recipient | name | agent. */
export function recipientOf(toolInput) {
  const t = toolInput && typeof toolInput === 'object' ? toolInput : {};
  for (const k of RECIPIENT_KEYS) { const v = str(t[k]); if (v) return v; }
  return null;
}

/** Every distinct non-empty value among to | recipient | name | agent (the CLI echoes `to` as `recipient`). */
export function recipientsOf(toolInput) {
  const t = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const out = [];
  for (const k of RECIPIENT_KEYS) { const v = str(t[k]); if (v && !out.includes(v)) out.push(v); }
  return out;
}

/** How many live records carry this exact name. */
function nameCount(records, name) {
  if (typeof name !== 'string' || !name) return 0;
  return (Array.isArray(records) ? records : []).filter((r) => r && typeof r === 'object' && sidOf(r) && r.name === name).length;
}

/** The message body's length in characters (0 when there is none). */
export function charsOf(toolInput) {
  const t = toolInput && typeof toolInput === 'object' ? toolInput : {};
  for (const k of MESSAGE_KEYS) if (typeof t[k] === 'string') return t[k].length;
  return 0;
}

/**
 * Resolve a recipient against the registry records. Identity first (sessionId,
 * the pipe address a reply uses), then an exact name, then a unique 8+ char
 * sessionId prefix (fleet_list's short id). Names are labels, never keys.
 * → { ok:true, record, by } | { ok:false, kind:'gone'|'ambiguous', count }
 */
export function resolveTarget(records, recipient) {
  const recs = (Array.isArray(records) ? records : []).filter((r) => r && typeof r === 'object' && sidOf(r));
  const want = str(recipient);
  if (!want) return { ok: false, kind: 'gone', count: 0 };
  const bySid = recs.filter((r) => sidOf(r) === want);
  if (bySid.length === 1) return { ok: true, record: bySid[0], by: 'sessionId' };
  const bare = want.replace(/^uds:/i, '');
  const bySock = recs.filter((r) => { const s = str(r.messagingSocketPath); return s && (s === want || s === bare || s.replace(/^uds:/i, '') === bare); });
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

/**
 * A "now" grant for this target that has not run out (unix ms > nowMs). A
 * grant keyed by NAME counts only when `records` shows that name on one live
 * session (a name is a label, not a key); a sessionId grant always counts.
 */
export function liveNowGrant(policy, record, nowMs, records = null) {
  const now = policy && policy.now && typeof policy.now === 'object' && !Array.isArray(policy.now) ? policy.now : {};
  const nameOk = record && typeof record.name === 'string' && record.name && (records == null || nameCount(records, record.name) <= 1);
  for (const k of [nameOk ? record.name : null, sidOf(record)]) {
    if (typeof k !== 'string' || !k) continue;
    const until = Number(now[k]);
    if (Number.isFinite(until) && until > nowMs) return until;
  }
  return null;
}

/**
 * The gate's one decision. Pure: no clock, no file.
 *   policy    the parsed tell-policy.json
 *   records   the registry records (~/.claude/sessions/*.json, parsed)
 *   toolInput the SendMessage tool_input
 *   nowMs     the clock
 *   opts.from the calling session's id (CARL)
 * → { decision:'allow'|'block', reason, to, toSessionId, chars }
 */
export function decide(policy, records, toolInput, nowMs, opts = {}) {
  const to = recipientOf(toolInput);
  const chars = charsOf(toolInput);
  const out = (decision, reason, rec) => ({ decision, reason, to, toSessionId: rec ? sidOf(rec) : null, chars });
  if (!to) return out('block', REASONS.noRecipient);
  // Fail closed on any doubt about WHO: two fields naming different targets,
  // or a send type that is not one message (unmeasured which field the CLI
  // routes on when they differ).
  const named = recipientsOf(toolInput);
  if (named.length > 1) return out('block', REASONS.fieldsDisagree(named));
  const type = toolInput && typeof toolInput === 'object' ? toolInput.type : undefined;
  if (type !== undefined && type !== null && type !== 'message') {
    if (/broadcast/i.test(String(type))) return out('block', REASONS.broadcast);
    return out('block', REASONS.unsupportedType(String(type).slice(0, 60)));
  }
  if (to === '*' || /^(all|everyone|broadcast)$/i.test(to)) return out('block', REASONS.broadcast);
  const t = resolveTarget(records, to);
  if (!t.ok && t.kind === 'ambiguous') return out('block', REASONS.ambiguous(to, t.count));
  if (!t.ok) return out('block', REASONS.gone(to));
  const rec = t.record;
  const label = str(rec.name) || to;
  if (opts.from && sidOf(rec) === String(opts.from)) return out('block', REASONS.self(label), rec);
  const ep = str(rec.entrypoint);
  if (ep === 'sdk-cli') return out('block', REASONS.walled, rec);
  const allow = policy && Array.isArray(policy.allow) ? policy.allow.filter((a) => typeof a === 'string' && a) : [];
  const bySid = allow.includes(sidOf(rec));
  const byName = !bySid && typeof rec.name === 'string' && rec.name !== '' && allow.includes(rec.name);
  const proven = !!(policy && policy.proven === true);
  const shared = byName ? nameCount(records, rec.name) : 0;
  let basis;
  if (bySid) basis = 'on the allow-list';
  else if (byName && shared <= 1) basis = 'on the allow-list';
  else if (proven) {
    // Proven covers every terminal session, so a shared name is no doubt here.
    if (ep !== 'cli') return out('block', byName ? REASONS.sharedName(rec.name, shared) : REASONS.notTerminal(label, ep), rec);
    basis = 'proven: one of Lenny\'s terminal sessions';
  } else if (byName) {
    // Listed by NAME while several live sessions hold it: a retry by id, pipe
    // or short id would reach whichever holder CARL picked, not Lenny's pick.
    return out('block', REASONS.sharedName(rec.name, shared), rec);
  } else return out('block', REASONS.notAllowed, rec);
  if (rec.status === 'idle') return out('allow', `allowed: ${basis}`, rec);
  // Busy, or any other state (none, shell, waiting, a status a later CLI adds):
  // only a live "now" grant lets it through — an unknown state fails closed.
  const until = liveNowGrant(policy, rec, nowMs, records);
  if (!until) return out('block', rec.status === 'busy' ? REASONS.busy(label) : REASONS.notIdle(label, str(rec.status)), rec);
  const st = rec.status === 'busy' ? 'busy' : `status ${str(rec.status) || 'unknown'}`;
  return out('allow', `allowed: ${basis}; ${st}, Lenny said now (until ${new Date(until).toISOString()}) — read between its tool calls`, rec);
}

/** The tool_use id the hook payload carries, when it carries one (tell.js ties its send to this row by it). */
export function toolUseIdOf(payload) {
  return payload && typeof payload === 'object' && typeof payload.tool_use_id === 'string' && payload.tool_use_id ? payload.tool_use_id : null;
}

/** tell-policy.json, parsed. Throws (the gate fails closed) when missing or unreadable. */
export function readPolicy(dataDir = DATA_DIR) {
  const file = path.join(dataDir, POLICY_FILE);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`policy unreadable: ${e.code || e.message} (${file})`); }
  let p;
  try { p = JSON.parse(raw.replace(/^﻿/, '')); } catch (e) { throw new Error(`policy is not JSON: ${e.message} (${file})`); }
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`policy is not an object (${file})`);
  return p;
}

/** Every live session record on the box (the gate's own read; *.key files are never opened). */
export function readRegistry(dir = SESSIONS_DIR) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { throw new Error(`registry unreadable: ${e.code || e.message} (${dir})`); }
  const out = [];
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (d && typeof d === 'object' && sidOf(d) && d.pid) out.push(d);
    } catch { /* mid-write or just exited: not a peer this instant */ }
  }
  return out;
}

/** One ledger line. Throws when it cannot be written (an unlogged send is not allowed). */
export function appendLedger(dataDir, row) {
  const file = path.join(dataDir, LEDGER_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  const fd = fs.openSync(file, 'a');
  try { fs.writeSync(fd, Buffer.from(`${JSON.stringify(row)}\n`, 'utf8')); } finally { fs.closeSync(fd); }
}

/**
 * The whole hook run, in-process (tests call this; main() wraps it).
 * → { exit: 0|2, stderr: string, row: the ledger row or null }
 */
export function run({ input, dataDir = DATA_DIR, sessionsDir = SESSIONS_DIR, nowMs = Date.now() } = {}) {
  let payload = null;
  let row = null;
  try {
    const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input == null ? '' : input);
    try { payload = JSON.parse(text.replace(/^﻿/, '')); } catch { throw new Error('stdin is not a JSON hook payload'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('stdin is not a JSON hook payload');
    if (typeof payload.tool_name !== 'string' || !payload.tool_name) throw new Error('the payload names no tool');
    // Not this gate's tool (a looser matcher than ^SendMessage$): nothing to say.
    if (payload.tool_name !== 'SendMessage') return { exit: 0, stderr: '', row: null };
    const policy = readPolicy(dataDir);
    const records = readRegistry(sessionsDir);
    const d = decide(policy, records, payload.tool_input, nowMs, { from: payload.session_id });
    row = { ts: nowMs, kind: 'gate', from: typeof payload.session_id === 'string' ? payload.session_id : null, toolUseId: toolUseIdOf(payload), to: d.to, toSessionId: d.toSessionId, chars: d.chars, decision: d.decision, reason: d.reason };
    appendLedger(dataDir, row);
    return d.decision === 'allow' ? { exit: 0, stderr: '', row } : { exit: 2, stderr: d.reason, row };
  } catch (e) {
    const reason = `gate error: ${e && e.message ? e.message : String(e)}`;
    const errRow = {
      ts: nowMs, kind: 'gate', from: payload && typeof payload.session_id === 'string' ? payload.session_id : null, toolUseId: toolUseIdOf(payload),
      to: payload ? recipientOf(payload.tool_input) : null, toSessionId: null, chars: payload ? charsOf(payload.tool_input) : 0,
      decision: 'block', reason,
    };
    // Best effort: the error is the refusal whether or not the ledger takes it.
    if (!row) { try { appendLedger(dataDir, errRow); } catch { /* the stderr line is the record */ } }
    return { exit: 2, stderr: reason, row: errRow };
  }
}

function argOf(flag) {
  const i = process.argv.indexOf(flag);
  return i > 1 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : null;
}

function main() {
  let input;
  try { input = fs.readFileSync(0); } catch (e) {
    const code = e && e.code;
    input = (code === 'EOF' || code === 'EBADF' || code === 'EINVAL' || code === 'EAGAIN') ? Buffer.alloc(0) : null;
    if (input === null) {
      try { process.stderr.write(`gate error: stdin read failed: ${code || (e && e.message) || e}\n`); } catch { /* nothing left */ }
      process.exitCode = 2;
      return;
    }
  }
  const r = run({ input, dataDir: argOf('--data') || DATA_DIR, sessionsDir: argOf('--sessions') || SESSIONS_DIR, nowMs: Date.now() });
  if (r.stderr) { try { process.stderr.write(`${r.stderr}\n`); } catch { /* the exit code still blocks */ } }
  process.exitCode = r.exit;
}

const invokedDirectly = (() => {
  try {
    const self = path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
    const argv1 = process.argv[1] ? path.resolve(process.argv[1]).toLowerCase() : '';
    return self === argv1;
  } catch { return false; }
})();
if (invokedDirectly) main();
