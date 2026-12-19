'use strict';
/* ---- size-based file rotation (P1/P3, slice 7) ----

   Three growing append-only files on this box had no rotation except at a
   process boundary: `run-hidden.vbs` rotates `data/bridge.log` at 10 MB but
   only checks BEFORE spawning a fresh node — a long-lived process never
   revisits it (docs/loop-facts.md "log rotation"). `turns.jsonl` and
   `usage.jsonl` (usageStats) only ever got pruned when the Usage VIEW
   happened to be read, which could be days or never.

   This module is the one place that knows how to rotate: keep the newest
   `.1` (never more than one generation — these are append logs for recent
   debugging, not an archive), drop the current file's content into it, and
   leave a fresh empty file at the original path. Pure + synchronous so it is
   cheap to call before every append and trivial to unit-test with stub files
   under the OS temp folder. Never throws — a rotation failure must not take
   a log write, a turn, or a usage row down with it. */

const fs = require('fs');

// Rename `filePath` -> `filePath + '.1'` (replacing any existing `.1`) when
// `filePath` is over `maxBytes`. Returns true if it rotated, false otherwise
// (including "file doesn't exist yet" and "rename failed").
function rotateIfNeeded(filePath, { maxBytes = 10 * 1024 * 1024 } = {}) {
  let size;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return false; // no file yet — nothing to rotate
  }
  if (size <= maxBytes) return false;
  const rotated = `${filePath}.1`;
  try {
    try { fs.unlinkSync(rotated); } catch { /* no previous .1, fine */ }
    fs.renameSync(filePath, rotated);
    return true;
  } catch {
    return false; // e.g. file locked by another process — try again next call
  }
}

// Rotate-then-append: the write-time hook for turns.jsonl / usage.jsonl (P3).
// `text` should already carry its own trailing newline for a jsonl row.
function appendRotating(filePath, text, opts) {
  rotateIfNeeded(filePath, opts);
  try { fs.appendFileSync(filePath, text); return true; } catch { return false; }
}

module.exports = { rotateIfNeeded, appendRotating };
