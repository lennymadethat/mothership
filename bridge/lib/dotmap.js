// Dot map — every session, everywhere, in one glance.
//
// WHY THIS EXISTS, AND WHY IT SWEEPS PROCESSES INSTEAD OF READING THE REGISTRY:
// the session registry only knows about sessions that registered with it. A
// `claude` started by hand in a terminal, or a child left behind when the bridge
// itself froze (it has wedged at 0% CPU with TCP still alive — a frozen process
// looks exactly like a healthy idle one), is INVISIBLE to `sessions{}`. A map fed
// only by the registry would render reassuring and be lying, which is worse than
// no map at all.
//
// So we cross two INDEPENDENT feeds and the mismatch is the whole product:
//   green — registered AND a live process. Working right now.
//   grey  — registered, no process. Normal idle (a session is a saved record +
//           a resume id; `claude -p` is one-shot, so idle really means nothing
//           is running).
//   red   — a live harness process the registry does not know about. ORPHAN.
//   amber — registry says busy, no process found. The turn died; the card lies.
//
// Display only. No alerting from here — a permanently-red guard becomes
// furniture (~48/day taught us that), so counts live in a badge and nothing pages.

const { execFile } = require('child_process');

const IS_WIN = process.platform === 'win32';

// MATCH THE EXECUTABLE, NOT THE COMMAND LINE. Measured on Workstation 2026-08-15: a
// substring match on the whole command line found 24 "sessions" of which only ~6
// were real. The other 18 were Notepad editing a file whose NAME contained
// "claude", the Claude Desktop app's nine Electron children, ripgrep living under
// `.grok\vendor\`, the Chrome extension's native host, and Git-bash processes
// spawned for Bash tool calls (matched via the `.claude\shell-snapshots\` path).
// A red dot that fires on all of that is furniture within a day — precision here
// IS the feature.
const HARNESS_BIN = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  grok: 'Grok CLI',
  opencode: 'OpenCode',
  agy: 'Agy CLI',
};

// A node process hosting one of the CLIs rather than the shim binary.
const NODE_HOSTED = /[\\/](claude|codex|gemini|grok|opencode|agy)[\\/](bin|dist|cli|build)[\\/]/i;

// Denied even when the executable name matches. `--type=` is how Chromium marks
// every renderer/gpu/utility child, so it excludes the desktop app's whole tree
// in one rule; the rest are GUI/host binaries that merely share a name.
const DENY = [
  /--type=/i,                       // Electron/Chromium child process
  /[\\/]WindowsApps[\\/]Claude_/i,  // Claude Desktop app (a GUI, not a session)
  /ChromeNativeHost/i,              // Claude in Chrome bridge
  /Get-CimInstance|Win32_Process|ConvertTo-Json|taskkill\b/i, // our own scan
];

/** First token of a command line, honouring a quoted path with spaces. */
function exeOf(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return '';
  if (s[0] === '"') { const e = s.indexOf('"', 1); return e > 0 ? s.slice(1, e) : s.slice(1); }
  return s.split(/\s+/)[0];
}

/** `C:\...\claude.exe` -> `claude`; `/usr/bin/gemini` -> `gemini`. */
function binName(exePath) {
  const base = String(exePath || '').split(/[\\/]/).pop() || '';
  return base.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

function classifyHarness(cmd) {
  if (!cmd) return null;
  for (const d of DENY) if (d.test(cmd)) return null;
  const bin = binName(exeOf(cmd));
  if (HARNESS_BIN[bin]) return { id: bin, label: HARNESS_BIN[bin] };
  // node/bun running a CLI's entrypoint directly.
  if (/^(node|bun|deno)$/.test(bin)) {
    const m = cmd.match(NODE_HOSTED);
    if (m) { const id = m[1].toLowerCase(); return { id, label: HARNESS_BIN[id] }; }
  }
  return null;
}

/* ── process sweep ────────────────────────────────────────────────────────
   Returns [{ pid, ppid, name, cmd, ageSec }] for EVERY process, with `cmd`
   populated only for harness candidates. We need the full pid/ppid set even for
   uninteresting processes: ownership is decided by walking the ancestor chain,
   and a chain that passes through a process we filtered out would break and
   mis-report an owned child as an orphan. */

// PowerShell rather than the deprecated `wmic` (absent on some Win11 builds).
// -NoProfile because a slow profile would add seconds to every scan.
const PS_SCRIPT = `
$ErrorActionPreference='SilentlyContinue'
$now = Get-Date
$rx = 'claude|codex|gemini|grok|opencode|agy|bridge\\.js'
Get-CimInstance Win32_Process | ForEach-Object {
  $c = $_.CommandLine
  $keep = ($c -and ($c -match $rx))
  [pscustomobject]@{
    pid    = [int]$_.ProcessId
    ppid   = [int]$_.ParentProcessId
    name   = [string]$_.Name
    cmd    = $(if ($keep) { $c.Substring(0, [Math]::Min(400, $c.Length)) } else { '' })
    ageSec = $(if ($_.CreationDate) { [int](($now - $_.CreationDate).TotalSeconds) } else { -1 })
  }
} | ConvertTo-Json -Compress -Depth 2
`;

function sweepWindows() {
  return new Promise((resolve) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT],
      { timeout: 20_000, maxBuffer: 24 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err && !stdout) return resolve({ procs: [], error: `sweep failed: ${err.message}` });
        try {
          const parsed = JSON.parse(stdout || '[]');
          // ConvertTo-Json emits a bare object (not an array) for a single row.
          resolve({ procs: Array.isArray(parsed) ? parsed : [parsed] });
        } catch (e) {
          resolve({ procs: [], error: `sweep parse: ${e.message}` });
        }
      });
  });
}

function sweepPosix() {
  return new Promise((resolve) => {
    execFile('ps', ['-eo', 'pid=,ppid=,etimes=,comm=,args='],
      { timeout: 20_000, maxBuffer: 24 * 1024 * 1024 },
      (err, stdout) => {
        if (err && !stdout) return resolve({ procs: [], error: `sweep failed: ${err.message}` });
        const procs = [];
        for (const line of String(stdout || '').split('\n')) {
          const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
          if (!m) continue;
          const args = m[5] || '';
          procs.push({
            pid: +m[1], ppid: +m[2], name: m[4], ageSec: +m[3],
            cmd: /claude|codex|gemini|grok|opencode|agy|bridge\.js/i.test(args) ? args.slice(0, 400) : '',
          });
        }
        resolve({ procs });
      });
  });
}

const sweep = () => (IS_WIN ? sweepWindows() : sweepPosix());

/* ── ownership ────────────────────────────────────────────────────────────
   The bridge spawns with `shell: true`, so the pid it holds is the cmd.exe
   wrapper and the real harness is a GRANDCHILD. Matching tracked pids directly
   would therefore classify every genuinely-owned run as an orphan. Walk the
   ancestor chain instead: hitting a tracked pid attributes the process to that
   session key; hitting the bridge's own pid means we own it but can't say which
   session (a recap/probe helper); neither means nobody claims it. */
// Where an unregistered process actually lives, so a red dot is a place you can
// go rather than just a pid. Measured on Workstation: six unowned Claude Code runs
// all resolved to one Windows Terminal — i.e. six tabs left open, three of them
// for 3.7 days. "in Windows Terminal" is actionable; "orphan" is not.
const HOSTS = [
  [/WindowsTerminal\.exe$/i, 'Windows Terminal'],
  [/[\\/]Code\.exe$/i, 'VS Code'],
  [/cursor\.exe$/i, 'Cursor'],
  [/powershell\.exe$|pwsh\.exe$/i, 'PowerShell'],
  [/cmd\.exe$/i, 'Command Prompt'],
  [/explorer\.exe$/i, 'Desktop'],
  [/services\.exe$/i, 'a Windows service'],
];
function hostOf(proc, byPid) {
  let cur = byPid.get(proc.ppid);
  let hops = 0;
  const seen = new Set([proc.pid]);
  let best = null;
  while (cur && hops++ < 12 && !seen.has(cur.pid)) {
    seen.add(cur.pid);
    for (const [re, label] of HOSTS) {
      if (re.test(cur.name || '')) {
        // Keep walking past a mere shell — the window that owns it is the useful
        // answer ("Windows Terminal" beats "PowerShell").
        if (!best || label === 'Windows Terminal' || label === 'VS Code' || label === 'Cursor') best = label;
        break;
      }
    }
    if (best === 'Windows Terminal' || best === 'VS Code' || best === 'Cursor') break;
    cur = byPid.get(cur.ppid);
  }
  return best;
}

function ownerOf(proc, byPid, tracked, bridgePid) {
  const seen = new Set();
  let cur = proc;
  let hops = 0;
  while (cur && hops++ < 24) {
    if (seen.has(cur.pid)) break; // pid reuse can produce a cycle; never spin
    seen.add(cur.pid);
    const key = tracked.get(cur.pid);
    if (key) return { owner: 'session', key };
    if (cur.pid === bridgePid) return { owner: 'bridge', key: null };
    cur = byPid.get(cur.ppid);
  }
  return { owner: null, key: null };
}

/**
 * Build the dot map.
 *
 * @param {object} o
 * @param {object} o.sessions   the bridge's live `sessions` object (key -> session)
 * @param {Map}    o.tracked    pid -> session key, for children this bridge spawned
 * @param {Function} o.isBusy   (key) => bool — registry's own view of "running"
 * @param {string} o.machine    machine name, so dots survive being merged client-side
 */
async function build({ sessions = {}, tracked = new Map(), isBusy = () => false, machine = '' } = {}) {
  const t0 = Date.now();
  const { procs, error } = await sweep();
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const bridgePid = process.pid;

  // Live harness processes, with ownership resolved.
  const live = [];
  for (const p of procs) {
    const h = classifyHarness(p.cmd);
    if (!h) continue;
    const { owner, key } = ownerOf(p, byPid, tracked, bridgePid);
    live.push({
      pid: p.pid, ppid: p.ppid, harness: h.id, harnessLabel: h.label,
      ageSec: p.ageSec, owner, key, cmd: p.cmd,
      host: owner ? null : hostOf(p, byPid),
    });
  }

  // A session can legitimately own several processes at once (shell wrapper +
  // the CLI itself), so count rather than assume one.
  const liveByKey = new Map();
  for (const p of live) {
    if (!p.key) continue;
    if (!liveByKey.has(p.key)) liveByKey.set(p.key, []);
    liveByKey.get(p.key).push(p);
  }

  const dots = [];

  // 1) Registered sessions → green / amber / grey.
  for (const [key, s] of Object.entries(sessions)) {
    if (s && s.archived) continue;
    const mine = liveByKey.get(key) || [];
    const busy = (() => { try { return !!isBusy(key); } catch { return false; } })();
    let state;
    if (mine.length) state = 'green';
    else if (busy) state = 'amber'; // registry insists it's working; nothing is
    else state = 'grey';
    dots.push({
      id: `${machine}:${key}`,
      machine,
      state,
      key,
      label: (s && (s.name || s.title)) || key,
      harness: mine[0]?.harnessLabel || (s && (s._activeProvider || s.provider)) || null,
      pids: mine.map((p) => p.pid),
      ageSec: mine.length ? Math.max(...mine.map((p) => p.ageSec)) : null,
      lastUsed: (s && s.lastUsed) || null,
      registered: true,
      hangFlag: !!(s && s.hangFlag),
    });
  }

  // 2) Live processes nobody claims → red. This is the entire reason the map
  //    exists; everything above it can be derived from the registry alone.
  for (const p of live) {
    if (p.owner === 'session') continue;
    dots.push({
      id: `${machine}:pid${p.pid}`,
      machine,
      state: 'red',
      key: null,
      label: p.harnessLabel,
      harness: p.harnessLabel,
      pids: [p.pid],
      ageSec: p.ageSec,
      lastUsed: null,
      registered: false,
      // Bridge-owned but unattributed (a recap/probe helper) is far less alarming
      // than a process with no relationship to us at all — say which it is.
      note: p.owner === 'bridge'
        ? 'bridge helper (no session)'
        : (p.host ? `open in ${p.host}` : 'started outside Mothership'),
      cmd: p.cmd,
    });
  }

  const counts = { green: 0, grey: 0, red: 0, amber: 0 };
  for (const d of dots) counts[d.state] = (counts[d.state] || 0) + 1;

  return {
    machine,
    scannedAt: Date.now(),
    scanMs: Date.now() - t0,
    procCount: procs.length,
    counts,
    dots,
    ...(error ? { error } : {}),
  };
}

module.exports = { build, sweep, classifyHarness };
