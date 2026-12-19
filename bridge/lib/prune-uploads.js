'use strict';
/* ---- uploads/ pruning (P2, slice 7) ----

   `bridge/data/uploads` (files phone users attach to a chat) had a per-file
   200 MB cap but no total/age prune — docs/loop-facts.md measured it at
   849 MB live and growing forever. This module is the pure, testable prune
   logic: age first (default 30 days), then oldest-first by total size
   (default 500 MB), logging every file it removes. Wired into bridge.js on
   a once-a-day timer. Never throws — a failed prune must not take a turn
   or the boot sequence down with it. */

const fs = require('fs');
const path = require('path');

function listEntries(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const p = path.join(dir, name);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (!st.isFile()) continue; // uploads/ holds files only; skip any stray dir
    out.push({ name, path: p, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

// Returns { removed: [{name,size,reason}], keptBytes, keptCount }.
function pruneUploads(dir, {
  maxAgeMs = 30 * 24 * 3600 * 1000,
  maxTotalBytes = 500 * 1024 * 1024,
  now = Date.now(),
  log = () => {},
} = {}) {
  const entries = listEntries(dir);
  const removed = [];

  // 1) age — oldest by modification time, unconditional.
  const survivingAge = [];
  for (const e of entries) {
    if (now - e.mtimeMs > maxAgeMs) {
      if (unlink(e)) removed.push({ name: e.name, size: e.size, reason: 'age' });
    } else {
      survivingAge.push(e);
    }
  }

  // 2) total size — oldest first, until under the cap.
  survivingAge.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let total = survivingAge.reduce((sum, e) => sum + e.size, 0);
  const kept = [];
  for (const e of survivingAge) {
    if (total > maxTotalBytes) {
      if (unlink(e)) { removed.push({ name: e.name, size: e.size, reason: 'size' }); total -= e.size; continue; }
    }
    kept.push(e);
  }

  if (removed.length) {
    log(`[uploads] pruned ${removed.length} file(s): ${removed.map((r) => `${r.name} (${r.reason}, ${Math.round(r.size / 1024)}KB)`).join(', ')}`);
  }
  return { removed, keptBytes: total, keptCount: kept.length };

  function unlink(e) {
    try { fs.unlinkSync(e.path); return true; }
    catch (err) { log(`[uploads] could not remove ${e.name}: ${err.message}`); return false; }
  }
}

module.exports = { pruneUploads };
