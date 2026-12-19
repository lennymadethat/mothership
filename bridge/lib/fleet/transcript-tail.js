// Transcript tail — the FALLBACK read of what a Claude Code session said last.
//
// The transcript at ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl is an
// internal format ("the entry format is internal to Claude Code and changes
// between versions" — docs). So every result here is labelled
// `internal format, fallback`, and when a file has lines but none of them
// parse the answer is "format changed", by name — never an empty success
// (law 2). The supported reads are `claude agents --json` and the registry;
// this module only fills the "what did it last say" column.
//
// Read-only. It opens the file, reads the last 64 KB, and closes it. It never
// writes, never signals the session, and never holds the file open.
const fs = require('fs');
const os = require('os');
const path = require('path');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const LABEL = 'internal format, fallback';
const TAIL_BYTES = 64 * 1024;
const MAX_LINES = 200;
const TEXT_CAP = 600;

// A sessionId is a uuid. Refuse anything else before it becomes a path.
const SAFE_ID = /^[A-Za-z0-9._-]{6,120}$/;
// "[tool: Bash] [thinking]" and nothing else — activity markers, not a message.
const MARKERS_ONLY = /^(\[(tool[^\]]*|tool result|thinking)\]\s*)+$/;

// Claude Code names the project folder after the cwd with every run of
// non-alphanumerics folded to '-': C:\Users\<you> → C--Users-<you>.
// Observed on this box (2026-10-02): the home folder and
// <home>\mothership-agents\intake both follow that rule.
function cwdSlug(cwd) {
  return String(cwd || '').replace(/[^A-Za-z0-9]/g, '-');
}

async function findTranscript(sessionId, cwd, { projectsDir } = {}) {
  const root = projectsDir || PROJECTS_DIR;
  if (!SAFE_ID.test(String(sessionId || ''))) return null;
  const fsp = fs.promises;
  if (cwd) {
    const guess = path.join(root, cwdSlug(cwd), `${sessionId}.jsonl`);
    try { await fsp.access(guess); return guess; } catch { /* scan below */ }
  }
  let dirs = [];
  try { dirs = await fsp.readdir(root); } catch { return null; }
  for (const d of dirs) {
    const f = path.join(root, d, `${sessionId}.jsonl`);
    try { await fsp.access(f); return f; } catch { /* next */ }
  }
  return null;
}

// Pull a one-line text out of a transcript row, whatever its shape. Unknown
// shapes yield '' and still count as parsed JSON — "parsed" means the line was
// JSON with a `type`, not that we understood it.
function rowText(o) {
  const m = o.message;
  if (typeof o.content === 'string') return o.content;          // system rows
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content)) return '';
  const parts = [];
  for (const c of m.content) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    else if (c.type === 'tool_use') parts.push(`[tool: ${c.name || '?'}]`);
    else if (c.type === 'tool_result') parts.push('[tool result]');
    else if (c.type === 'thinking') parts.push('[thinking]');
  }
  return parts.join(' ');
}

function simplify(o) {
  const text = rowText(o).replace(/\s+/g, ' ').trim();
  return {
    ts: o.timestamp || null,
    type: o.type || null,
    subtype: o.subtype || null,
    role: (o.message && o.message.role) || null,
    text: text.length > TEXT_CAP ? `${text.slice(0, TEXT_CAP)}…` : text,
  };
}

// Read the last `bytes` of a file and split it into complete lines. When the
// read starts mid-file the first fragment is a partial line and is dropped.
async function readTailBytes(file, bytes) {
  const fsp = fs.promises;
  const st = await fsp.stat(file);
  const start = Math.max(0, st.size - bytes);
  const len = st.size - start;
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return { lines: text.split(/\r?\n/).filter((l) => l.trim()), size: st.size, mtimeMs: st.mtimeMs, bytesRead: len };
  } finally {
    await fh.close();
  }
}

/**
 * The last N parsed rows of a transcript, newest last.
 * Returns { ok, label, lines, parsed, total, bytesRead, size, mtimeMs, file }
 * or { ok:false, reason } by name.
 */
async function tail(file, { lines = 40 } = {}) {
  const want = Math.max(1, Math.min(MAX_LINES, Number(lines) || 40));
  let raw;
  try { raw = await readTailBytes(file, TAIL_BYTES); } catch (e) {
    return { ok: false, reason: `transcript unreadable: ${e.code || e.message}` };
  }
  const rows = [];
  for (const l of raw.lines) {
    try {
      const o = JSON.parse(l);
      if (o && typeof o === 'object' && o.type) rows.push(simplify(o));
    } catch { /* not JSON — counted in total, not in parsed */ }
  }
  if (raw.lines.length && !rows.length) {
    return { ok: false, reason: `format changed: 0 lines parsed (${raw.lines.length} read)`, label: LABEL, file };
  }
  return {
    ok: true, label: LABEL, file,
    lines: rows.slice(-want), parsed: rows.length, total: raw.lines.length,
    bytesRead: raw.bytesRead, size: raw.size, mtimeMs: raw.mtimeMs,
  };
}

/**
 * The session's own last words: its most recent `away_summary` if it wrote
 * one, otherwise its last assistant text. Quoted verbatim with the row's own
 * timestamp (never a borrowed date). null when neither is in the tail.
 */
function lastMessageFrom(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.type === 'system' && r.subtype === 'away_summary' && r.text) {
      return { text: r.text, ts: r.ts, source: 'away_summary' };
    }
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    // A row that is only tool/thinking markers is activity, not words.
    if (r.type === 'assistant' && r.text && !MARKERS_ONLY.test(r.text)) {
      return { text: r.text, ts: r.ts, source: 'assistant' };
    }
  }
  return null;
}

/** A terminal chat's own title/summary, then its first real user message. */
async function titleFor(file) {
  let head = '';
  try {
    const fh = await fs.promises.open(file, 'r');
    try {
      const st = await fh.stat();
      const buf = Buffer.alloc(Math.min(st.size, 512 * 1024));
      await fh.read(buf, 0, buf.length, 0);
      head = buf.toString('utf8');
    } finally { await fh.close(); }
  } catch { return null; }
  let first = '';
  let own = '';
  let renamed = '';
  for (const line of head.split(/\r?\n/)) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'custom-title' && typeof o.title === 'string') renamed = o.title;
    if (o.type === 'summary' && typeof o.summary === 'string') own = o.summary;
    if (!first && o.type === 'user' && !o.isMeta && !o.isSidechain) {
      const t = rowText(o).trim();
      if (t && !MARKERS_ONLY.test(t)) first = t;
    }
  }
  // A title can be written after the first prompt. The tail catches that without reading the whole file.
  try { const t = await readTailBytes(file, TAIL_BYTES); for (const line of t.lines) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'custom-title' && typeof o.title === 'string') renamed = o.title;
    if (o.type === 'summary' && typeof o.summary === 'string') own = o.summary;
  } } catch { /* first prompt remains usable */ }
  const clean = (v) => String(v || '').replace(/<[^>]*>/g, ' ').replace(/[`*_#]/g, '').replace(/\s+/g, ' ').trim().slice(0, 76);
  return clean(renamed) || clean(own) || clean(first) || null;
}

/** Convenience: locate + tail + last message in one call. */
async function peek(sessionId, { cwd, lines, projectsDir } = {}) {
  const file = await findTranscript(sessionId, cwd, { projectsDir });
  if (!file) return { ok: false, reason: 'transcript not found' };
  const t = await tail(file, { lines });
  if (!t.ok) return t;
  return { ...t, lastMessage: lastMessageFrom(t.lines) };
}

module.exports = {
  LABEL, TAIL_BYTES, MAX_LINES, PROJECTS_DIR,
  cwdSlug, findTranscript, tail, peek, lastMessageFrom, titleFor,
  // exported for tests
  rowText, simplify,
};
