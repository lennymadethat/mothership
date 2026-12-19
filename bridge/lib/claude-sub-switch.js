// System-wide "Claude subscription OFF" switch (Lenny 2026-08-21).
//
// Cuts ONLY the Claude-subscription lane — the real Claude Code CLI riding
// Lenny's Max login (`PROVIDERS.anthropic` in lib/runners/index.js). If a
// separate API-credit Claude provider ever exists, it is a DIFFERENT switch —
// this file/flag does not touch it.
//
// State lives in bridge/data/claude-sub-switch.json: { off: bool, ts }.
// off:true = the switch is ON in the UI = Claude-sub is CUT (unavailable).
// Absent file = { off: false } = normal (Claude available). Read once at
// require-time, cached in memory, atomic tmp+rename on every write so a
// crash mid-write can never leave a half-written/corrupt flag file.

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'claude-sub-switch.json');

let cache = null; // { off, ts }

function readFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { off: !!raw.off, ts: Number(raw.ts) || 0 };
  } catch {
    return { off: false, ts: 0 }; // absent/corrupt file = normal
  }
}

function load() {
  if (!cache) cache = readFromDisk();
  return cache;
}

/** True when the Claude-sub lane should behave as unavailable everywhere. */
function isOff() {
  return !!load().off;
}

/** Current { off, ts } — safe to send straight over the wire. */
function state() {
  return { ...load() };
}

/** Flip the switch. Updates the in-memory cache first (so a write hiccup
 * never desyncs live behavior from what was just requested), then persists. */
function set(off) {
  cache = { off: !!off, ts: Date.now() };
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.tmp${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.error('[claude-sub-switch] write failed:', e.message);
  }
  return state();
}

load(); // read at boot

module.exports = { isOff, set, state };
