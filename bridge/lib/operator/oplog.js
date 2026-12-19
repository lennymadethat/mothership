'use strict';
// Slice 4.1 — the append-only action log, data/operator/actions.jsonl
// (tech-design §2.8, contract §1.9). Pure library: nothing booted or wired.
//
// Rows (one JSON object per line, never rewritten):
//   {kind:'op', opId, ts, caller, helm, model, verb, machineId, sessionId, targetStamp, nonce?, args, result, read?}
//   {kind:'finding', type, ts, opId?, verb?, caller?, reason, ...facts}
//   {kind:'tool', toolUseId, name, preview, digest, helm?, parentToolUseId?, saidId?, ts}
//   {kind:'tool-result', toolUseId, isError, ms, helm?, ts}
//
// opId = hash(verb, machineId, sessionId, the target's stamp — its last
// transcript uuid or byte size — the caller's nonce, and args). A repeat
// returns the FIRST receipt and runs nothing. A receipt is a result that
// happened or whose outcome is unknown (done, partial, stopped, error). A
// refusal (or busy, locked, held) did nothing, so it is not a receipt: it is
// logged as a FINDING and the same call may run once the reason clears.
//
// The rule 4.3 wires to (a repeat must never swallow a NEW call):
//   - a state-changing verb carries a non-null targetStamp or a nonce (the
//     hub request id / clientMsgId of THIS call). With neither, act() refuses
//     it: an op.start after an op.stop would otherwise hash like the first
//     op.start and get its receipt back forever, across restarts too.
//   - a read verb (op.status, op.desk, op.log, …) passes {read:true}: it runs
//     every time, is logged, and is never deduplicated — a status read must
//     never hand back an earlier status.
//
// Every native tool call held.js parses becomes a 'tool' row (v3 check,
// finding 3): name, a ~200-char preview with anything that looks like a key or
// token masked BEFORE it is written, and a digest of the full input. Its
// tool_result appends a 'tool-result' row (append-only: a close is a new row).
//
// Honest limits: the bridge writes this from the stream it holds, so the agent
// cannot skip it by choice, but the file is lenny-owned and a same-user process
// can edit it afterwards — a record for review, not tamper-proof evidence.
// Work inside a process the agent starts is logged only as the outer call.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appendRotating } = require('../rotate');

const PREVIEW_MAX = 200;
const ARG_STR_MAX = 200;
const RESULT_MAX = 4000;
const MAX_RECEIPTS = 2000;
const RECEIPT_STATUSES = new Set(['done', 'partial', 'stopped', 'error']);
const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

// Stable JSON: object keys sorted at every depth, undefined dropped, so the
// same call always hashes the same.
function canonical(v) {
  if (v === undefined) return undefined;
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}

function opIdOf({ verb, machineId, sessionId, targetStamp, nonce, args } = {}) {
  const parts = [verb == null ? null : String(verb), machineId == null ? null : String(machineId),
    sessionId == null ? null : String(sessionId), targetStamp == null ? null : targetStamp, args == null ? null : args];
  if (nonce != null) parts.push({ nonce: String(nonce) });   // no nonce: the key is what it always was
  return `op-${sha256(canonical(parts)).slice(0, 24)}`;
}

/* --------------------------------------------------------------- masking --- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MASKS = [
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-***'],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '$1-***'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_***'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh*_***'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, 'xox*-***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, 'jwt***'],
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***'],
  // URL userinfo (scheme://user:password@host) and curl -u / --user user:password.
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@"']+):([^\s/@"']+)@/gi, '$1$2:***@'],
  [/((?:^|\s)(?:-u|--user)(?:\s+|=)["']?)([^\s:"']+):([^\s"']+)/g, '$1$2:***'],
  // NAME=value / "name": "value" where the name says key, token, secret, password…
  [/([A-Za-z0-9_-]*(?:key|token|secret|passw(?:or)?d|pwd|auth|cookie|credential)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)([^\s"',;&]{4,})/gi, '$1***'],
];

// Mask anything that looks like a key or token. Long opaque runs (≥ 32 chars,
// letters and digits mixed) are masked too; a plain UUID is kept.
function mask(s) {
  let out = String(s == null ? '' : s);
  for (const [re, rep] of MASKS) out = out.replace(re, rep);
  out = out.replace(/[A-Za-z0-9_+=-]{32,}/g, (m) => (UUID_RE.test(m) || !/[0-9]/.test(m) || !/[A-Za-z]/.test(m) ? m : '***'));
  return out;
}

const cap = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// The preview names what the call touched: a command, a path, a pattern, a URL;
// else the input itself. Masked on the WHOLE string first, then capped, so a
// cut can never leave half a key unmasked.
function previewOf(input) {
  const i = input && typeof input === 'object' ? input : {};
  const lead = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'skill', 'description', 'prompt']
    .find((k) => typeof i[k] === 'string' && i[k]);
  let raw;
  if (lead) raw = `${lead}: ${i[lead]}`;
  else {
    try { raw = typeof input === 'string' ? input : JSON.stringify(input); } catch { raw = '[unserialisable input]'; }
  }
  return cap(mask(raw == null ? '' : raw), PREVIEW_MAX);
}

const digestOf = (input) => {
  let c;
  try { c = canonical(input === undefined ? null : input); } catch { c = '[unserialisable]'; }
  return `sha256:${sha256(c).slice(0, 32)}`;
};

// Args as logged: strings masked and capped, depth-bounded. The opId is
// computed on the real args; only the copy written to disk is trimmed.
function safeArgs(v, depth = 0) {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return cap(mask(v), ARG_STR_MAX);
  if (depth >= 4) return '[…]';
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => safeArgs(x, depth + 1));
  if (typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).slice(0, 50)) o[k] = safeArgs(v[k], depth + 1);
    return o;
  }
  return String(v);
}

function safeResult(r) {
  if (!r || typeof r !== 'object') return { ok: false, status: 'error', reason: 'no result object' };
  let s;
  try { s = JSON.stringify(safeArgs(r)); } catch { s = null; }
  if (s && s.length <= RESULT_MAX) return JSON.parse(s);
  return { ok: r.ok, status: r.status, reason: r.reason == null ? null : cap(mask(r.reason), ARG_STR_MAX), truncated: true };
}

/* ----------------------------------------------------------------- log --- */

function readRows(file) {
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

function createOplog({ dataDir, file, now = Date.now, maxBytes } = {}) {
  const logFile = file || path.join(dataDir || '.', 'actions.jsonl');
  const rotateOpts = maxBytes ? { maxBytes } : undefined;
  const receipts = new Map();   // opId -> receipt (or the in-flight promise)
  let findingSeq = 0;           // every finding row carries seq; seq > foldedSeq = not yet folded
  let foldedSeq = 0;

  const remember = (opId, r) => {
    receipts.set(opId, r);
    while (receipts.size > MAX_RECEIPTS) receipts.delete(receipts.keys().next().value);
  };
  for (const row of readRows(logFile)) {
    if (row.kind === 'op' && row.opId && row.result && RECEIPT_STATUSES.has(row.result.status)) remember(row.opId, row.result);
    if (row.kind === 'finding' && Number(row.seq) > findingSeq) findingSeq = Number(row.seq);
  }

  function write(row) {
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); } catch { /* append reports it */ }
    return appendRotating(logFile, `${JSON.stringify(row)}\n`, rotateOpts);
  }

  function finding(f = {}) {
    const row = { kind: 'finding', type: String(f.type || 'note').slice(0, 40), seq: findingSeq + 1, ts: now() };
    for (const [k, v] of Object.entries(f)) if (!['type', 'kind', 'ts', 'seq'].includes(k)) row[k] = safeArgs(v);
    if (!write(row)) return null;
    findingSeq = row.seq;
    return row;
  }

  function opRow(e, opId, result) {
    return {
      kind: 'op', opId, ts: now(),
      caller: e.caller == null ? null : String(e.caller), helm: e.helm == null ? null : String(e.helm),
      model: e.model == null ? null : String(e.model), verb: String(e.verb),
      machineId: e.machineId == null ? null : String(e.machineId), sessionId: e.sessionId == null ? null : String(e.sessionId),
      targetStamp: e.targetStamp == null ? null : e.targetStamp, ...(e.nonce == null ? {} : { nonce: String(e.nonce) }),
      args: safeArgs(e.args == null ? null : e.args),
      result: safeResult(result),
    };
  }

  // Log one finished call and return what the caller should hand back.
  function settle(e, opId, result) {
    const r = result && typeof result === 'object' ? result : { ok: false, status: 'error', reason: 'verb returned no result' };
    const wrote = write(opRow(e, opId, r));
    if (RECEIPT_STATUSES.has(r.status)) remember(opId, r);
    if (r.status === 'refused') finding({ type: 'refusal', opId, verb: e.verb, caller: e.caller, reason: r.reason });
    return { ...r, opId, ...(wrote ? {} : { logged: false }) };
  }

  // Run one verb under the log. A repeat (same opId) returns the first receipt
  // and runs nothing; a concurrent repeat waits for the first run. A read verb
  // ({read:true}) runs every time and is never deduplicated. A state-changing
  // verb with neither a targetStamp nor a nonce is refused (see the header).
  async function act(e, run) {
    if (!e || !e.verb) return { ok: false, status: 'refused', reason: 'verb required', opId: null };
    const opId = opIdOf(e);
    if (e.read === true) {
      let r;
      try { r = await run(); } catch (err) { r = { ok: false, status: 'error', reason: `verb threw: ${err && err.message ? err.message : String(err)}` }; }
      const res = r && typeof r === 'object' ? r : { ok: false, status: 'error', reason: 'verb returned no result' };
      const wrote = write({ ...opRow(e, opId, res), read: true });
      return { ...res, opId, ...(wrote ? {} : { logged: false }) };
    }
    if (e.targetStamp == null && e.nonce == null) {
      return settle(e, opId, { ok: false, status: 'refused', reason: 'a state-changing verb needs a targetStamp or a nonce: without one a repeat could swallow a new call' });
    }
    if (receipts.has(opId)) {
      const prior = await receipts.get(opId);
      return { ...prior, opId, repeat: true, note: `opId ${opId} already ran: the earlier receipt, nothing re-run` };
    }
    const p = (async () => {
      let r;
      try { r = await run(); } catch (err) { r = { ok: false, status: 'error', reason: `verb threw: ${err && err.message ? err.message : String(err)}` }; }
      return r;
    })();
    receipts.set(opId, p.then((r) => ({ ...r, opId })));
    const r = await p;
    receipts.delete(opId);
    return settle(e, opId, r);
  }

  // Slice 8a: one op row for a call decided OUTSIDE act() — the Telegram
  // lane's inbound message (its text masked + capped like every arg) and each
  // message it sends (message id + byte count, never the text). Written as it
  // happened: never deduplicated, no receipt kept, no finding — the verb it led
  // to (brain's own op.say) logs its own row and its own refusal.
  function record(e, result) {
    if (!e || !e.verb) return null;
    const r = result && typeof result === 'object' ? result : { ok: false, status: 'error', reason: 'no result' };
    const row = opRow(e, opIdOf(e), r);
    return write(row) ? row : null;
  }

  // A native tool call parsed from the stream (held.js 'tooluse'). Slice 9.0:
  // `helm` names the brain that made the call (claude | codex | …) — the same
  // column the op rows carry, so a tool row is never read as Claude's by default.
  function toolUse({ toolUseId, name, input, parentToolUseId, saidId, helm } = {}) {
    const row = { kind: 'tool', toolUseId: toolUseId == null ? null : String(toolUseId), name: String(name || 'unknown').slice(0, 80), preview: previewOf(input), digest: digestOf(input), ts: now() };
    if (helm) row.helm = String(helm).slice(0, 40);
    if (parentToolUseId) row.parentToolUseId = String(parentToolUseId);
    if (saidId) row.saidId = String(saidId);
    return write(row) ? row : null;
  }

  // Its tool_result closes the row (held.js 'toolresult').
  function toolResult({ toolUseId, isError, ms, helm } = {}) {
    const row = { kind: 'tool-result', toolUseId: toolUseId == null ? null : String(toolUseId), isError: !!isError, ms: typeof ms === 'number' && Number.isFinite(ms) ? ms : null, ts: now() };
    if (helm) row.helm = String(helm).slice(0, 40);
    return write(row) ? row : null;
  }

  // op.log: rows, newest last. An empty list is a real empty.
  function read({ since, verb, caller, kind, limit } = {}) {
    let rows = readRows(logFile);
    if (since != null && Number.isFinite(Number(since))) rows = rows.filter((r) => Number(r.ts) >= Number(since));
    if (verb) rows = rows.filter((r) => r.verb === verb);
    if (caller) rows = rows.filter((r) => r.caller === caller);
    if (kind) rows = rows.filter((r) => r.kind === kind);
    const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
    return { ok: true, status: 'done', reason: null, rows: rows.slice(-lim) };
  }

  // Findings since the last fold, counted by type, for the brief's
  // "FINDINGS folded: n" (and op.findings). Call commitFold(result) once that
  // brief is delivered. The cursor is in memory: after a restart every finding
  // still in the file counts once more, which over-reports, never hides.
  function fold() {
    const rows = readRows(logFile).filter((r) => r.kind === 'finding' && Number(r.seq) > foldedSeq);
    const byKind = {};
    let upTo = foldedSeq;
    for (const r of rows) {
      byKind[r.type] = (byKind[r.type] || 0) + 1;
      if (Number(r.seq) > upTo) upTo = Number(r.seq);
    }
    return { count: rows.length, byKind, upTo, findings: rows };
  }
  const commitFold = (f) => { if (f && Number(f.upTo) > foldedSeq) foldedSeq = Number(f.upTo); };

  return { act, record, finding, toolUse, toolResult, read, fold, commitFold, opIdOf };
}

module.exports = { createOplog, opIdOf, mask, previewOf, digestOf, canonical };
