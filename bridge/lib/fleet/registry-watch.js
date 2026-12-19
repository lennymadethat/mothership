// Registry watch — fs.watch on ~/.claude/sessions, debounced, read-only.
//
// Claude Code writes one <pid>.json per live session there and rewrites it on
// every status flip (idle/busy/shell). Watching the folder is the cheapest
// "something in the fleet changed" signal on the box (a full re-read of the
// folder measured 5.6 ms on 2026-10-01). The watcher emits nothing but the
// fact of a change and when it was seen; whoever listens re-reads through
// lib/fleet/agents.js. It never opens the files it is told about.
const fs = require('fs');
const os = require('os');
const path = require('path');

const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');

let watcher = null;
let timer = null;
let pendingNames = new Set();

/**
 * start({ onChange, debounceMs }) → { ok, dir } or { ok:false, reason }.
 * onChange({ at, files }) fires at most once per debounce window.
 */
function start({ onChange, debounceMs = 500, dir = SESSIONS_DIR } = {}) {
  stop();
  if (typeof onChange !== 'function') return { ok: false, reason: 'no onChange callback' };
  try {
    if (!fs.existsSync(dir)) return { ok: false, reason: `registry folder missing: ${dir}` };
    watcher = fs.watch(dir, { persistent: false }, (_event, name) => {
      // Only the JSON records matter; the sibling .key files are the sessions'
      // own business and are never read by the bridge.
      if (name && !/\.json$/i.test(String(name))) return;
      if (name) pendingNames.add(String(name));
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const files = [...pendingNames];
        pendingNames = new Set();
        try { onChange({ at: Date.now(), files }); } catch { /* a listener's throw must not kill the watch */ }
      }, debounceMs);
    });
    watcher.on('error', (e) => {
      // fs.watch can die on Windows when the folder is recreated; say so once
      // and stop rather than spin.
      try { onChange({ at: Date.now(), files: [], error: `watch lost: ${e.message}` }); } catch { /* ignore */ }
      stop();
    });
    return { ok: true, dir };
  } catch (e) {
    watcher = null;
    return { ok: false, reason: `fs.watch failed: ${e.message}` };
  }
}

function stop() {
  if (timer) { clearTimeout(timer); timer = null; }
  pendingNames = new Set();
  if (watcher) { try { watcher.close(); } catch { /* ignore */ } watcher = null; }
}

function active() { return !!watcher; }

module.exports = { start, stop, active, SESSIONS_DIR };
