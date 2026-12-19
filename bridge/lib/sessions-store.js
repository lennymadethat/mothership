'use strict';
/* ---- sessions.json: atomic save + a boot that never silently empties the fleet ----

   Before (assessment 2026-09-23, S1/S2): saveSessions() was a bare
   fs.writeFileSync(SESSIONS_PATH, …). A kill or power cut mid-write left a
   truncated file, and the boot read (`readJsonFile(…, {})`) turned ANY parse
   error into `{}` — the bridge came up with an empty fleet, and the very next
   save wrote that `{}` over whatever was left. Every card gone, no log line.

   Now:
     save  — write `<file>.tmp`, copy the current (last good) file to
             `<file>.bak`, then rename the tmp over the real file. A rename is
             all-or-nothing, so a crash leaves either the old file or the new
             one, never half of each. A failed rename leaves the original intact.
     load  — a missing file is a fresh install (`{}`), or `.bak` if one exists.
             An unreadable/garbage file is MOVED ASIDE as
             `<file>.corrupt-<ts>` (never deleted, never written again), then
             `.bak` is loaded when it parses, else `{}`. Either way the result
             carries an `alert` the caller must log loudly and push as a notify.

   `fs` and `now` are injectable so the tests can stub a throwing rename. */

const realFs = require('fs');

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// Strip UTF-8 BOM — PowerShell Set-Content -Encoding UTF8 writes one; Node
// JSON.parse then fails (empty fleet, 2026-07-28).
function parseSessions(raw) {
  const v = JSON.parse(String(raw).replace(/^﻿/, ''));
  if (!isPlainObject(v)) throw new Error('not a JSON object');
  return v;
}

function tryReadBak(fs, bakPath) {
  try {
    if (!fs.existsSync(bakPath)) return { ok: false, why: 'no .bak' };
    return { ok: true, value: parseSessions(fs.readFileSync(bakPath, 'utf8')) };
  } catch (e) {
    return { ok: false, why: `.bak unreadable (${e.message})` };
  }
}

function stamp(now) {
  return new Date(now()).toISOString().replace(/[:.]/g, '-');
}

/**
 * Load sessions.json.
 * @returns {{ sessions: object, source: 'file'|'bak'|'empty'|'missing', corruptPath?: string, alert?: string }}
 */
function loadSessions(file, { fs = realFs, now = Date.now } = {}) {
  const bakPath = file + '.bak';
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      const bak = tryReadBak(fs, bakPath);
      if (bak.ok) {
        return {
          sessions: bak.value, source: 'bak',
          alert: `sessions.json was missing — restored ${Object.keys(bak.value).length} session(s) from sessions.json.bak`,
        };
      }
      return { sessions: {}, source: 'missing' };
    }
    raw = null; // unreadable for another reason — treat as corrupt below
  }

  if (raw != null) {
    try { return { sessions: parseSessions(raw), source: 'file' }; } catch { /* corrupt */ }
  }

  // Corrupt: move it aside so nothing ever writes over it, then fall back.
  let corruptPath = `${file}.corrupt-${stamp(now)}`;
  try {
    if (fs.existsSync(corruptPath)) corruptPath += `-${Math.random().toString(36).slice(2, 7)}`;
    fs.renameSync(file, corruptPath);
  } catch (e) {
    // Could not move it: copy instead so the evidence survives the next save.
    try { fs.copyFileSync(file, corruptPath); } catch { corruptPath = null; }
  }
  const kept = corruptPath ? `kept as ${corruptPath.split(/[\\/]/).pop()}` : 'could NOT be moved aside';
  const bak = tryReadBak(fs, bakPath);
  if (bak.ok) {
    return {
      sessions: bak.value, source: 'bak', corruptPath,
      alert: `sessions.json was corrupt (${kept}) — restored ${Object.keys(bak.value).length} session(s) from sessions.json.bak`,
    };
  }
  return {
    sessions: {}, source: 'empty', corruptPath,
    alert: `sessions.json was corrupt (${kept}) and ${bak.why} — booted with NO sessions`,
  };
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Atomic save: tmp write -> copy current file to .bak -> rename tmp over file.
 * Throws (like the old writeFileSync did) when the save could not land; the
 * original file is untouched in that case and the tmp is removed.
 */
function saveSessionsFile(file, data, { fs = realFs } = {}) {
  const tmp = file + '.tmp';
  const bakPath = file + '.bak';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, bakPath);
  } catch (e) {
    console.error(`[sessions-store] could not refresh ${bakPath}: ${e.message}`);
  }
  let lastErr = null;
  // Windows: a scanner/indexer briefly holding the target makes rename fail
  // with EPERM/EBUSY. Retry a couple of times before giving up.
  for (let i = 0; i < 3; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      lastErr = e;
      if (!RENAME_RETRY_CODES.has(e && e.code)) break;
    }
  }
  try { fs.unlinkSync(tmp); } catch {}
  throw lastErr;
}

module.exports = { loadSessions, saveSessionsFile, parseSessions };
