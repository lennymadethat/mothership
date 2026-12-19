'use strict';
// other-clis-scan.js — READ-ONLY discovery of Lenny's non-Claude CLI sessions
// from each CLI's own on-disk store (Codex, Grok Build, Antigravity/agy,
// opencode, Muse). No model call, no message, no process control, no write.
//
// This file is pure over its injected `ctx` ({home, now, open, fsx}), so a
// test never touches a real store. It is meant to run in a CHILD process
// (tools/scan-other-clis.js): node:sqlite is synchronous and the Codex stores
// are hundreds of MB, so none of this may run on the bridge's event loop (the
// v1.9.1 freeze rule). lib/fleet/other-clis.js is the async parent side.
//
// A "row" here is one conversation:
//   { cli, sessionId, cwd, title, model, lastActiveMs, storeBusy, source }
// storeBusy = the CLI's own store says a turn is in progress (true/false/null).
// It is EVIDENCE, never proof: a crashed session keeps "in progress" forever,
// so liveness is decided in other-clis.js by joining it with the process table.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DAY = 86_400_000;
const CLIS = Object.freeze(['codex', 'grok', 'antigravity', 'opencode', 'muse']);
const CLI_ALIAS = Object.freeze({
  agy: 'antigravity', 'antigravity-cli': 'antigravity', gemini: 'antigravity',
  'grok-cli': 'grok', 'grok-build': 'grok', 'codex-cli': 'codex', 'muse-code': 'muse', 'opencode-cli': 'opencode',
});
const LABEL = Object.freeze({ codex: 'Codex', grok: 'Grok Build', antigravity: 'Antigravity', opencode: 'opencode', muse: 'Muse' });
function normCli(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (CLIS.includes(s)) return s;
  return CLI_ALIAS[s] || null;
}

const DEFAULTS = Object.freeze({ sinceMs: 7 * DAY, perCli: 8, tailBytes: 65_536, peekTailBytes: 524_288, textCap: 3000, maxTurns: 60 });
const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OC_ID_G = /\bses_[A-Za-z0-9]{10,40}\b/g;
const SAFE_ID = /^[A-Za-z0-9_-]{6,80}$/;

const cap = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const oneLine = (s, n) => cap(String(s == null ? '' : s).replace(/\s+/g, ' ').trim(), n);
const cleanCwd = (p) => (p ? String(p).replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '') : null);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const parseTs = (v) => {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v > 1e14 ? Math.round(v / 1000) : (v > 1e11 ? v : v * 1000);
  // "2026-10-20 23:30:15.8817994+00:00": trim the fraction to ms, make it ISO.
  const s = String(v).trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
};
const sqlTs = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

function readTail(fsx, file, bytes) {
  let fd;
  try {
    fd = fsx.openSync(file, 'r');
    const size = fsx.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.allocUnsafe(len);
    fsx.readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (len < size) text = text.slice(text.indexOf('\n') + 1);   // a tail slice can start mid-line
    return { text, size };
  } catch { return null; } finally { try { if (fd != null) fsx.closeSync(fd); } catch { /* closed */ } }
}
function readHead(fsx, file, bytes) {
  let fd;
  try {
    fd = fsx.openSync(file, 'r');
    const size = fsx.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.allocUnsafe(len);
    fsx.readSync(fd, buf, 0, len, 0);
    let text = buf.toString('utf8');
    if (len < size) text = text.slice(0, Math.max(0, text.lastIndexOf('\n') + 1));   // never a half line at the end
    return { text, size };
  } catch { return null; } finally { try { if (fd != null) fsx.closeSync(fd); } catch { /* closed */ } }
}
function jsonLines(text) {
  const out = [];
  for (const l of String(text || '').split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* a partial or foreign line */ }
  }
  return out;
}
// Message text from the shapes the five CLIs use: a string, {text}, or an array of blocks.
function textOf(v, depth = 0) {
  if (v == null || depth > 3) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((b) => textOf(b, depth + 1)).filter(Boolean).join('\n');
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (v.content != null) return textOf(v.content, depth + 1);
  }
  return '';
}

function openDb(ctx, file) {
  try { return ctx.open(file); } catch { return null; }
}
const closeDb = (db) => { try { db.close(); } catch { /* closed */ } };

/* ---------------------------------------------------------------- codex --- */

function scanCodex(ctx, { id } = {}) {
  const file = path.join(ctx.home, '.codex', 'state_5.sqlite');
  const db = openDb(ctx, file);
  if (!db) return { rows: [], error: 'Codex state database not readable' };
  try {
    const recs = id
      ? db.prepare('select * from threads where id = ?').all(String(id))
      : db.prepare('select * from threads where archived = 0 and updated_at >= ? order by updated_at desc limit ?')
        .all(Math.floor((ctx.now - ctx.sinceMs) / 1000), ctx.pool * 2);
    const rows = [];
    let skipped = 0;
    for (const r of recs) {
      // Guardian / sub-agent threads are the app's own workers, not Lenny's conversations.
      if (!id && (r.agent_role || r.agent_nickname || /subagent|guardian/i.test(String(r.source || '')))) { skipped++; continue; }
      if (rows.length >= ctx.pool && !id) { skipped++; continue; }
      rows.push({
        cli: 'codex', sessionId: String(r.id), cwd: cleanCwd(r.cwd), title: oneLine(r.name || r.title || '', 80) || null,
        model: r.model || null, lastActiveMs: num(r.updated_at_ms) || num(r.updated_at) * 1000,
        storeBusy: null, origin: [r.originator, r.source].filter(Boolean).join('/') || null, source: 'codex threads db',
      });
    }
    // The newest turn's status, from the history store: inProgress is evidence of a running turn.
    const hdb = rows.length ? openDb(ctx, path.join(ctx.home, '.codex', 'thread_history_1.sqlite')) : null;
    if (hdb) {
      try {
        const st = hdb.prepare('select status from thread_turns where thread_id = ? order by rollout_ordinal desc limit 1');
        for (const row of rows) {
          try { const t = st.get(row.sessionId); row.storeBusy = t ? String(t.status) === 'inProgress' : null; } catch { /* schema drift */ }
        }
      } finally { closeDb(hdb); }
    }
    return { rows, skipped };
  } catch (e) { return { rows: [], error: `Codex threads unreadable: ${cap(e && e.message, 80)}` }; } finally { closeDb(db); }
}

function peekCodex(ctx, id, lines) {
  const db = openDb(ctx, path.join(ctx.home, '.codex', 'thread_history_1.sqlite'));
  if (!db) return { error: 'Codex history database not readable' };
  try {
    const recs = db.prepare("select item_json, created_at_ms, item_type from thread_items where thread_id = ? and item_type in ('userMessage','agentMessage') order by rollout_ordinal desc limit ?").all(String(id), lines);
    const turns = [];
    for (const r of recs.reverse()) {
      let j; try { j = JSON.parse(r.item_json); } catch { continue; }
      const text = textOf(j.type === 'userMessage' ? (j.content != null ? j.content : j.text) : j.text);
      if (text.trim()) turns.push({ role: r.item_type === 'userMessage' ? 'user' : 'assistant', text, ts: num(r.created_at_ms) || null });
    }
    return { turns, source: 'codex thread_items' };
  } catch (e) { return { error: `Codex history unreadable: ${cap(e && e.message, 80)}` }; } finally { closeDb(db); }
}

/* ------------------------------------------------------------- opencode --- */

function scanOpencode(ctx, { id } = {}) {
  const file = path.join(ctx.home, '.local', 'share', 'opencode', 'opencode.db');
  const db = openDb(ctx, file);
  if (!db) return { rows: [], error: 'opencode database not readable' };
  try {
    const recs = id
      ? db.prepare('select id, directory, title, time_updated, parent_id from session where id = ?').all(String(id))
      : db.prepare('select id, directory, title, time_updated, parent_id from session where parent_id is null and time_updated >= ? order by time_updated desc limit ?').all(ctx.now - ctx.sinceMs, ctx.pool);
    const msgs = db.prepare('select data from message where session_id = ? order by time_created desc limit 4');
    const rows = recs.map((r) => {
      let busy = null; let model = null;
      try {
        for (const m of msgs.all(String(r.id))) {
          let d; try { d = JSON.parse(m.data); } catch { continue; }
          if (!model) model = d.modelID ? `${d.providerID || 'opencode'}/${d.modelID}` : (d.model && d.model.modelID ? `${d.model.providerID || 'opencode'}/${d.model.modelID}` : null);
          if (busy == null && d.role === 'assistant') busy = !!(d.time && d.time.created && !d.time.completed && !d.finish);
        }
      } catch { /* schema drift: busy stays unknown */ }
      return {
        cli: 'opencode', sessionId: String(r.id), cwd: cleanCwd(r.directory), title: oneLine(r.title || '', 80) || null,
        model, lastActiveMs: num(r.time_updated), storeBusy: busy, source: 'opencode session table',
      };
    });
    return { rows };
  } catch (e) { return { rows: [], error: `opencode sessions unreadable: ${cap(e && e.message, 80)}` }; } finally { closeDb(db); }
}

function peekOpencode(ctx, id, lines) {
  const db = openDb(ctx, path.join(ctx.home, '.local', 'share', 'opencode', 'opencode.db'));
  if (!db) return { error: 'opencode database not readable' };
  try {
    const ms = db.prepare('select id, data, time_created from message where session_id = ? order by time_created desc limit ?').all(String(id), lines);
    const parts = db.prepare('select data from part where message_id = ? order by time_created asc');
    const turns = [];
    for (const m of ms.reverse()) {
      let d; try { d = JSON.parse(m.data); } catch { continue; }
      if (d.role !== 'user' && d.role !== 'assistant') continue;
      const text = parts.all(String(m.id)).map((p) => { try { const j = JSON.parse(p.data); return j.type === 'text' ? String(j.text || '') : ''; } catch { return ''; } }).filter(Boolean).join('\n');
      if (text.trim()) turns.push({ role: d.role, text, ts: num(m.time_created) || null });
    }
    return { turns, source: 'opencode message+part tables' };
  } catch (e) { return { error: `opencode messages unreadable: ${cap(e && e.message, 80)}` }; } finally { closeDb(db); }
}

/* ------------------------------------------------------------------ agy --- */

const fileUriToPath = (u) => {
  const s = String(u || '');
  if (!/^file:/i.test(s)) return null;
  let p = s.replace(/^file:\/\/+/i, '');
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  if (/^[A-Za-z]:/.test(p)) return cleanCwd(p);
  return cleanCwd(`/${p}`);
};

function scanAgy(ctx, { id } = {}) {
  const file = path.join(ctx.home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
  const db = openDb(ctx, file);
  if (!db) return { rows: [], error: 'Antigravity summaries database not readable' };
  try {
    const cols = 'conversation_id, title, step_count, last_modified_time, workspace_uris, status, killed, not_fully_idle, parent_conversation_id';
    const recs = id
      ? db.prepare(`select ${cols} from conversation_summaries where conversation_id = ?`).all(String(id))
      : db.prepare(`select ${cols} from conversation_summaries where (parent_conversation_id is null or parent_conversation_id = '') and last_modified_time >= ? order by last_modified_time desc limit ?`).all(sqlTs(ctx.now - ctx.sinceMs), ctx.pool);
    const rows = recs.map((r) => {
      let cwd = null;
      try { const a = JSON.parse(r.workspace_uris || '[]'); cwd = fileUriToPath(Array.isArray(a) ? a[0] : null); } catch { /* none */ }
      return {
        cli: 'antigravity', sessionId: String(r.conversation_id), cwd, title: oneLine(r.title || '', 80) || null,
        model: null, lastActiveMs: parseTs(r.last_modified_time),
        storeBusy: !num(r.killed) && /RUNNING/i.test(String(r.status || '')), steps: num(r.step_count) || null, source: 'agy conversation summaries',
      };
    });
    return { rows };
  } catch (e) { return { rows: [], error: `Antigravity summaries unreadable: ${cap(e && e.message, 80)}` }; } finally { closeDb(db); }
}

function peekAgy(ctx, id, lines) {
  const file = path.join(ctx.home, '.gemini', 'antigravity-cli', 'brain', String(id), '.system_generated', 'logs', 'transcript.jsonl');
  const t = readTail(ctx.fsx, file, DEFAULTS.peekTailBytes);
  if (!t) return { error: 'Antigravity transcript not found for that conversation' };
  const turns = [];
  for (const e of jsonLines(t.text)) {
    if (e.type !== 'USER_INPUT' && e.type !== 'PLANNER_RESPONSE') continue;
    let text = textOf(e.content);
    if (e.type === 'USER_INPUT') { const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(text); if (m) text = m[1]; }
    if (text.trim()) turns.push({ role: e.type === 'USER_INPUT' ? 'user' : 'assistant', text, ts: parseTs(e.created_at) || null });
  }
  return { turns: turns.slice(-lines), source: 'agy brain transcript.jsonl' };
}

/* ----------------------------------------------------------------- grok --- */

const GROK_BUCKETS = 25;
const GROK_IDS_PER_BUCKET = 30;

function grokRecord(ctx, bucketDir, id) {
  const dir = path.join(bucketDir, id);
  let sum;
  try { sum = JSON.parse(ctx.fsx.readFileSync(path.join(dir, 'summary.json'), 'utf8')); } catch { return null; }
  const info = (sum && sum.info) || {};
  let eventsM = 0;
  try { eventsM = ctx.fsx.statSync(path.join(dir, 'events.jsonl')).mtimeMs; } catch { /* none yet */ }
  const tail = readTail(ctx.fsx, path.join(dir, 'events.jsonl'), DEFAULTS.tailBytes);
  let busy = null;
  if (tail) {
    for (const e of jsonLines(tail.text)) { if (e.type === 'turn_started') busy = true; else if (e.type === 'turn_ended') busy = false; }
  }
  const upd = Math.max(parseTs(sum.updated_at), parseTs(sum.last_active), eventsM);
  return {
    cli: 'grok', sessionId: String(info.id || id), cwd: cleanCwd(info.cwd), title: oneLine(sum.generated_title || sum.session_summary || '', 80) || null,
    model: sum.current_model_id || null, lastActiveMs: upd, storeBusy: busy, source: 'grok sessions dir',
  };
}

function grokBuckets(ctx) {
  const root = path.join(ctx.home, '.grok', 'sessions');
  let names;
  try { names = ctx.fsx.readdirSync(root); } catch { return { root, error: 'Grok sessions folder not readable', buckets: [] }; }
  const buckets = [];
  for (const n of names) {
    const dir = path.join(root, n);
    try { const st = ctx.fsx.statSync(dir); if (st.isDirectory()) buckets.push({ dir, mtimeMs: st.mtimeMs }); } catch { /* skip */ }
  }
  buckets.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { root, buckets };
}

function scanGrok(ctx, { id } = {}) {
  const { buckets, error } = grokBuckets(ctx);
  if (error) return { rows: [], error };
  if (id) {
    for (const b of buckets) {
      let ok = false; try { ok = ctx.fsx.statSync(path.join(b.dir, String(id))).isDirectory(); } catch { /* not here */ }
      if (ok) { const r = grokRecord(ctx, b.dir, String(id)); return { rows: r ? [r] : [] }; }
    }
    return { rows: [] };
  }
  const cands = [];
  for (const b of buckets.slice(0, GROK_BUCKETS)) {
    let ids;
    try { ids = ctx.fsx.readdirSync(b.dir).filter((n) => UUID_RE.test(n)); } catch { continue; }
    // uuidv7 names sort by creation time: the newest few are the only ones worth a stat.
    ids.sort().reverse();
    for (const sid of ids.slice(0, GROK_IDS_PER_BUCKET)) {
      let m = 0; try { m = ctx.fsx.statSync(path.join(b.dir, sid, 'summary.json')).mtimeMs; } catch { continue; }
      if (m >= ctx.now - ctx.sinceMs) cands.push({ dir: b.dir, id: sid, m });
    }
  }
  cands.sort((a, b) => b.m - a.m);
  const rows = [];
  for (const c of cands.slice(0, ctx.pool)) {
    const r = grokRecord(ctx, c.dir, c.id);
    if (r) rows.push(r);
  }
  rows.sort((a, b) => b.lastActiveMs - a.lastActiveMs);
  return { rows, skipped: Math.max(0, cands.length - rows.length) };
}

function peekGrok(ctx, id, lines) {
  const { buckets, error } = grokBuckets(ctx);
  if (error) return { error };
  for (const b of buckets) {
    const file = path.join(b.dir, String(id), 'chat_history.jsonl');
    const t = readTail(ctx.fsx, file, DEFAULTS.peekTailBytes);
    if (!t) continue;
    const turns = [];
    for (const e of jsonLines(t.text)) {
      if (e.type !== 'user' && e.type !== 'assistant') continue;
      const text = textOf(e.content);
      if (text.trim()) turns.push({ role: e.type, text, ts: parseTs(e.ts || e.timestamp) || null });
    }
    return { turns: turns.slice(-lines), source: 'grok chat_history.jsonl' };
  }
  return { error: 'Grok chat history not found for that session' };
}

/* ----------------------------------------------------------------- muse --- */

const MUSE_DAYS = 14;

function museDirs(ctx) {
  const root = path.join(ctx.home, '.local', 'share', 'muse', 'sessions');
  const sorted = (d) => { try { return ctx.fsx.readdirSync(d).filter((n) => /^\d+$/.test(n)).sort().reverse(); } catch { return null; } };
  const years = sorted(root);
  if (!years) return { root, error: 'Muse sessions folder not readable', days: [] };
  const days = [];
  for (const y of years) for (const m of sorted(path.join(root, y)) || []) for (const d of sorted(path.join(root, y, m)) || []) {
    days.push(path.join(root, y, m, d));
    if (days.length >= MUSE_DAYS) return { root, days };
  }
  return { root, days };
}

function museRecord(ctx, dir, id) {
  const file = path.join(dir, id, 'session.jsonl');
  let st; try { st = ctx.fsx.statSync(file); } catch { return null; }
  const head = readHead(ctx.fsx, file, DEFAULTS.tailBytes);
  let cwd = null; let model = null;
  if (head) {
    for (const e of jsonLines(head.text)) {
      if (e.payload_type === 'runtime.session.metadata' && e.payload && e.payload.record) { cwd = cleanCwd(e.payload.record.workspace_root); model = e.payload.record.model_id || null; break; }
    }
  }
  const tail = readTail(ctx.fsx, file, DEFAULTS.tailBytes);
  let ended = false; let busy = null;
  if (tail) {
    for (const e of jsonLines(tail.text)) {
      if (e.payload_type === 'session.end') ended = true;
      const ev = e.payload && e.payload.event;
      if (ev && e.payload.kind === 'run') { if (ev.kind === 'started') busy = true; else if (ev.kind === 'terminal') busy = false; }
    }
  }
  return {
    cli: 'muse', sessionId: String(id), cwd, title: null, model, lastActiveMs: st.mtimeMs,
    storeBusy: ended ? false : busy, ended, source: 'muse session.jsonl',
  };
}

function scanMuse(ctx, { id } = {}) {
  const { days, error } = museDirs(ctx);
  if (error) return { rows: [], error };
  if (id) {
    for (const d of days) { try { if (ctx.fsx.statSync(path.join(d, String(id))).isDirectory()) { const r = museRecord(ctx, d, String(id)); return { rows: r ? [r] : [] }; } } catch { /* not this day */ } }
    return { rows: [] };
  }
  const cands = [];
  for (const d of days) {
    let ids; try { ids = ctx.fsx.readdirSync(d).filter((n) => UUID_RE.test(n)); } catch { continue; }
    for (const sid of ids) {
      let m = 0; try { m = ctx.fsx.statSync(path.join(d, sid, 'session.jsonl')).mtimeMs; } catch { continue; }
      if (m >= ctx.now - ctx.sinceMs) cands.push({ d, sid, m });
    }
  }
  cands.sort((a, b) => b.m - a.m);
  const rows = [];
  for (const c of cands.slice(0, ctx.pool)) { const r = museRecord(ctx, c.d, c.sid); if (r) rows.push(r); }
  return { rows, skipped: Math.max(0, cands.length - rows.length) };
}

function peekMuse(ctx, id, lines) {
  const { days, error } = museDirs(ctx);
  if (error) return { error };
  for (const d of days) {
    const file = path.join(d, String(id), 'session.jsonl');
    const t = readTail(ctx.fsx, file, DEFAULTS.peekTailBytes);
    if (!t) continue;
    const turns = [];
    for (const e of jsonLines(t.text)) {
      const ev = e.payload && e.payload.event;
      if (!ev || e.payload.kind !== 'run') continue;
      const ts = num(e.recorded_at) ? Math.round(num(e.recorded_at) / 1000) : null;
      if (ev.kind === 'started' && typeof ev.prompt === 'string' && ev.prompt.trim()) turns.push({ role: 'user', text: ev.prompt, ts });
      else if (ev.kind === 'assistant_message_committed' && typeof ev.text === 'string' && ev.text.trim()) turns.push({ role: 'assistant', text: ev.text, ts });
    }
    return { turns: turns.slice(-lines), source: 'muse session.jsonl' };
  }
  return { error: 'Muse session record not found' };
}

/* ------------------------------------------------------------- processes --- */

const NAME_TO_CLI = [
  [/^codex\.exe$/i, 'codex'], [/^grok\.exe$/i, 'grok'], [/^agy\.exe$/i, 'antigravity'],
  [/^opencode\.exe$/i, 'opencode'], [/^muse(-bin-[^\\/]*)?\.exe$/i, 'muse'],
];
// A process that is a helper or a one-shot run, not a terminal a person is typing in.
const HEADLESS = Object.freeze({
  codex: /\b(exec|app-server|mcp-server|proxy|queue)\b|--listen/i,
  grok: /--prompt-file|\s-p\s|--output-format|\bstdio\b|\bleader\b/i,
  antigravity: /\s-p\s|--print-timeout|--output-format|--input-format|remote-control/i,
  opencode: /\brun\b|\bserve\b|\bacp\b|--format/i,
  muse: /\bexec\b/i,
});
/** The CLI a process belongs to, or null. agent.exe counts only inside ~/.grok. */
function cliOfProc(name, exePath) {
  const n = String(name || '');
  if (/^agent\.exe$/i.test(n)) return /[\\/]\.grok[\\/]/i.test(String(exePath || '')) ? 'grok' : null;
  for (const [re, cli] of NAME_TO_CLI) if (re.test(n)) return cli;
  return null;
}
/** Condense raw process rows ({pid, ppid, name, exe, cmd, startedAt}) to what liveness needs. Pure. */
function condenseProcs(raw) {
  const out = [];
  for (const p of Array.isArray(raw) ? raw : []) {
    const cli = cliOfProc(p.name, p.exe);
    if (!cli) continue;
    const cmd = String(p.cmd || '');
    const ids = new Set([...(cmd.match(UUID_G) || []), ...(cmd.match(OC_ID_G) || [])].map((s) => s.toLowerCase()));
    const helper = /^agent\.exe$/i.test(String(p.name || ''));
    out.push({
      pid: num(p.pid), ppid: num(p.ppid), cli, name: String(p.name || ''), startedAt: p.startedAt || null,
      headless: helper || HEADLESS[cli].test(` ${cmd} `), ids: [...ids],
    });
  }
  return out;
}

/* ------------------------------------------------------------------ API --- */

const SCANNERS = { codex: scanCodex, grok: scanGrok, antigravity: scanAgy, opencode: scanOpencode, muse: scanMuse };
const PEEKERS = { codex: peekCodex, grok: peekGrok, antigravity: peekAgy, opencode: peekOpencode, muse: peekMuse };

function makeCtx(o = {}) {
  let sqlite;
  const open = o.open || ((file) => {
    if (sqlite === undefined) { try { sqlite = require('node:sqlite'); } catch { sqlite = null; } }
    if (!sqlite || !fs.existsSync(file)) return null;
    return new sqlite.DatabaseSync(file, { readOnly: true });
  });
  return {
    home: o.home || os.homedir(), now: o.now || Date.now(), open, fsx: o.fsx || fs,
    sinceMs: o.sinceMs || DEFAULTS.sinceMs, perCli: o.perCli || DEFAULTS.perCli,
    // Each store hands back a wider pool; scan() then keeps the newest few per folder, so a
    // burst of one-shot runs from one folder cannot push every other project off the board.
    pool: (o.perCli || DEFAULTS.perCli) * 3,
  };
}
// Work the bridge or another tool runs by itself (a temp folder, Shelf's picture namer).
const AUTOMATED_CWD = /[\\/]AppData[\\/]Local[\\/]Temp([\\/]|$)|[\\/]shelf[\\/]data[\\/]name-cache([\\/]|$)/i;
const PER_FOLDER = 2;
/** Newest-first rows -> at most `n`, at most PER_FOLDER per folder, automated folders dropped (counted). Pure. */
function diversify(rows, n) {
  const seen = new Map(); const out = []; let automated = 0; let crowded = 0;
  for (const r of rows) {
    if (r.cwd && AUTOMATED_CWD.test(r.cwd)) { automated++; continue; }
    const k = String(r.cwd || '').toLowerCase();
    const c = seen.get(k) || 0;
    if (c >= PER_FOLDER || out.length >= n) { crowded++; continue; }
    seen.set(k, c + 1); out.push(r);
  }
  return { rows: out, automated, crowded };
}

// The one path whose absence means "this CLI was never used on this machine" (not a fault).
const STORE_PATH = {
  codex: ['.codex', 'state_5.sqlite'], grok: ['.grok', 'sessions'], antigravity: ['.gemini', 'antigravity-cli', 'conversation_summaries.db'],
  opencode: ['.local', 'share', 'opencode', 'opencode.db'], muse: ['.local', 'share', 'muse', 'sessions'],
};
function storeExists(ctx, cli) { try { return !!ctx.fsx.existsSync(path.join(ctx.home, ...STORE_PATH[cli])); } catch { return true; } }

/** Every CLI's recent conversations. A store that fails costs only itself, named. */
function scan(o = {}) {
  const ctx = makeCtx(o);
  const want = Array.isArray(o.clis) && o.clis.length ? o.clis.map(normCli).filter(Boolean) : CLIS;
  const rows = []; const errors = {}; const skipped = {}; const absent = [];
  for (const cli of want) {
    let r;
    try { r = SCANNERS[cli](ctx, {}); } catch (e) { r = { rows: [], error: `${LABEL[cli]} scan threw: ${cap(e && e.message, 80)}` }; }
    const d = diversify((r.rows || []).slice().sort((a, b) => b.lastActiveMs - a.lastActiveMs), ctx.perCli);
    for (const x of d.rows) rows.push(x);
    if (r.error) { if (storeExists(ctx, cli)) errors[cli] = r.error; else absent.push(cli); }
    const hidden = (r.skipped || 0) + d.automated + d.crowded;
    if (hidden) skipped[cli] = hidden;
  }
  rows.sort((a, b) => b.lastActiveMs - a.lastActiveMs);
  return { rows, errors, skipped, absent, asOf: ctx.now, procs: condenseProcs(o.procs) };
}

/** One exact session, any age: {row|null, error?}. */
function lookup({ cli, sessionId, ...o } = {}) {
  const c = normCli(cli);
  if (!c) return { row: null, error: `unknown CLI ${cap(cli, 30)}` };
  if (!SAFE_ID.test(String(sessionId || ''))) return { row: null, error: 'not a session id' };
  const ctx = makeCtx(o);
  let r;
  try { r = SCANNERS[c](ctx, { id: String(sessionId) }); } catch (e) { r = { rows: [], error: `${LABEL[c]} lookup threw: ${cap(e && e.message, 80)}` }; }
  return { row: (r.rows && r.rows[0]) ? r.rows[0] : null, error: r.error || null, asOf: ctx.now, procs: condenseProcs(o.procs) };
}

/** One session's recent turns (user and assistant text only), oldest first. */
function peek({ cli, sessionId, lines, ...o } = {}) {
  const c = normCli(cli);
  if (!c) return { ok: false, reason: `unknown CLI ${cap(cli, 30)}` };
  if (!SAFE_ID.test(String(sessionId || ''))) return { ok: false, reason: 'not a session id' };
  const ctx = makeCtx(o);
  const n = Math.max(1, Math.min(DEFAULTS.maxTurns, Number(lines) || 12));
  let r;
  try { r = PEEKERS[c](ctx, String(sessionId), n); } catch (e) { r = { error: `${LABEL[c]} peek threw: ${cap(e && e.message, 80)}` }; }
  if (r.error) return { ok: false, reason: r.error };
  const turns = (r.turns || []).slice(-n).map((t) => ({ role: t.role, text: cap(t.text, DEFAULTS.textCap), ts: t.ts ? new Date(t.ts).toISOString() : null, ...(String(t.text).length > DEFAULTS.textCap ? { truncated: true } : {}) }));
  const last = [...turns].reverse().find((t) => t.role === 'assistant') || null;
  return { ok: true, turns, lastMessage: last, source: r.source, asOf: ctx.now };
}

module.exports = {
  CLIS, CLI_ALIAS, LABEL, DEFAULTS, normCli, scan, lookup, peek, condenseProcs, cliOfProc,
  // exported for tests
  scanCodex, scanOpencode, scanAgy, scanGrok, scanMuse, diversify, AUTOMATED_CWD, parseTs, sqlTs, fileUriToPath, textOf, makeCtx,
};
