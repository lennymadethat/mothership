// System surface: stats, processes, power, file browsing, one-shot exec.
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
// Anything below that touches a path Lenny can point at G:\ (Drive), a network
// share, or any other mount that can wedge goes through these — a sync fs call
// on a wedged mount freezes the whole bridge. See lib/safe-fs.js.
const { sfExists, sfReaddir, sfStat, isStalled, stalledVolumes } = require('./safe-fs');
const paths = require('./paths');

/* ---- CPU usage via os.cpus() sampling (no shell spawns) ---- */
let lastCpus = os.cpus();
function cpuPercent() {
  const cur = os.cpus();
  let idle = 0, total = 0;
  for (let i = 0; i < cur.length; i++) {
    const a = cur[i].times, b = lastCpus[i]?.times || a;
    const dIdle = a.idle - b.idle;
    const dTotal = Object.keys(a).reduce((s, k) => s + (a[k] - (b[k] || 0)), 0);
    idle += dIdle; total += dTotal;
  }
  lastCpus = cur;
  if (total <= 0) return 0;
  return Math.round((1 - idle / total) * 100);
}

/* ---- disk (cached, powershell) ---- */
let diskCache = { ts: 0, disks: [] };
// 2026-09-25 04:00Z: Get-PSDrive touches every mounted drive, and when Google Drive
// (G:) wedges the probe never returns. Without a timeout and an in-flight guard the
// bridge stacked nine live powershell.exe children in three minutes (one per stats()
// call) while the phone's Machine tab waited on each. Now: one probe at a time, a
// hard 20 s cap, and a stale cache served while the probe is out.
const PROBE_TIMEOUT_MS = 20_000;
let diskProbe = null;
function refreshDisk(cb) {
  if (Date.now() - diskCache.ts < 5 * 60_000) return cb(diskCache.disks);
  if (diskProbe) return cb(diskCache.disks);   // a probe is already running — serve what we have
  diskProbe = execFile('powershell.exe', ['-NoProfile', '-Command',
    'Get-PSDrive -PSProvider FileSystem | Where-Object {$_.Used -ne $null} | Select-Object Name,Used,Free | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: PROBE_TIMEOUT_MS }, (err, out) => {
      diskProbe = null;
      if (err && err.killed) console.log(`[system] disk probe killed after ${PROBE_TIMEOUT_MS / 1000}s (a mounted drive is not answering) — serving the cached numbers`);
      if (!err && out) {
        try {
          let rows = JSON.parse(out);
          if (!Array.isArray(rows)) rows = [rows];
          diskCache = { ts: Date.now(), disks: rows.map((r) => ({ name: r.Name, used: r.Used, free: r.Free })) };
        } catch { /* keep old cache */ }
      }
      cb(diskCache.disks);
    });
}

// stats() feeds the bridge's 30 s `ping` — the ONLY thing that keeps the hub's
// `lastSeen` fresh, i.e. what /api/status, /api/machines, the phone's Machine
// tab and rir-sentinel all call "online". It must therefore never wait on a
// child process: a powershell.exe blocked in a wedged filesystem (Google Drive,
// 2026-09-25 02:00-04:00Z and 11:30-14:12Z) cannot be killed either, so even a
// timeout does not bring its callback back, and the whole night the bridge
// answered every real RPC while the hub called it offline. Now the numbers come
// from the cache immediately and the disk refresh runs behind, guarded and capped.
function stats(cb) {
  refreshDisk(() => {});   // background; refreshDisk serves the cache while a probe is out
  cb({
    cpu: cpuPercent(),
    memUsed: os.totalmem() - os.freemem(),
    memTotal: os.totalmem(),
    uptime: os.uptime(),
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
    disks: diskCache.disks,
    ts: Date.now(),
  });
}

function processes(cb) {
  execFile('powershell.exe', ['-NoProfile', '-Command',
    'Get-Process | Sort-Object -Descending WorkingSet64 | Select-Object -First 30 Id,ProcessName,CPU,WorkingSet64 | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: PROBE_TIMEOUT_MS }, (err, out) => {
      if (err) return cb({ error: err.message, processes: [] });
      try {
        let rows = JSON.parse(out);
        if (!Array.isArray(rows)) rows = [rows];
        cb({ processes: rows.map((r) => ({ pid: r.Id, name: r.ProcessName, cpu: Math.round((r.CPU || 0) * 10) / 10, mem: r.WorkingSet64 })) });
      } catch (e) { cb({ error: e.message, processes: [] }); }
    });
}

// Claude Code writes a record per live session at ~/.claude/sessions/<pid>.json:
//   { pid, sessionId, cwd, startedAt, updatedAt, name, status, kind, entrypoint }
// That is the whole reason this panel can show "2+3 agenthub opt — idle 27m"
// instead of "pid 25572". Without it a process list is unactionable: you cannot
// decide whether to close something you cannot name.
//
// Read defensively — the file is written by another process and may be mid-write
// or already gone if the session just exited.
const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');

function sessionRecord(pid) {
  try {
    const f = path.join(SESSIONS_DIR, `${pid}.json`);
    if (!fs.existsSync(f)) return null;
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!d || d.pid !== pid) return null;
    const now = Date.now();
    return {
      id: d.sessionId || null,
      name: d.name || null,
      // user = named with -n or /rename; derived = the CLI's own label. Names
      // collide either way (two `lenny-8a` on 2026-10-01 and 10-02), so this
      // is display information, never a key.
      nameSource: d.nameSource || null,
      cwd: d.cwd || null,
      status: d.status || null,
      statusUpdatedAt: d.statusUpdatedAt || null,
      entrypoint: d.entrypoint || null,
      interactive: d.kind === 'interactive',
      bridgeSessionId: d.bridgeSessionId || null,
      startedAt: d.startedAt || null,
      updatedAt: d.updatedAt || null,
      // The process start time the session recorded for ITSELF, as a 100-ns
      // FILETIME string (too wide for a JSON number). This is what ties a pid
      // to a session: Windows reuses pids within hours, a record can outlive
      // its process, and the next claude.exe to get that pid would otherwise
      // inherit the dead session's identity. See classifyClaudeProc.
      procStart: d.procStart ? String(d.procStart) : null,
      // Minutes since the session last did anything. This is the number that
      // decides whether it is working or just holding memory.
      idleMin: d.updatedAt ? Math.round((now - d.updatedAt) / 60000) : null,
    };
  } catch { return null; }
}

/* ---- which claude.exe is which ------------------------------------------
 *
 * `claude.exe` is TWO different products and closing the wrong one shuts
 * Lenny's desktop app. The Electron desktop app lives under
 * AppData\Local\AnthropicClaude and spawns ~10 helper children (gpu-process,
 * utility, crashpad). The CLI is `~\.local\bin\claude.exe` today and a stale
 * WinGet copy is second on PATH.
 *
 * The old rule keyed on the string "ClaudeCode" in the command line. Observed
 * 2026-10-01 17:04 and again 2026-10-02 08:45: 0 of 23 live CLI command lines
 * contain it, so every session classified `other`, the Machine tab said
 * "0 Claude Code sessions" and SAVE AND CLOSE found nothing to close.
 *
 * The new rule never keys on one install path. A claude.exe is a `cli`
 * SESSION only when the session's own record (~/.claude/sessions/<pid>.json)
 * exists for that pid AND the process start time it recorded matches the
 * live process — exact at GetProcessTimes precision when Get-Process can
 * read it, else at CIM's microsecond precision (floor /10). Measured
 * 2026-10-02 08:45: Get-Process StartTime.ToFileTimeUtc() equals the
 * registry's procStart on 3/3 pids; CIM CreationDate is truncated to
 * microseconds. Anything else that is claude.exe but not the desktop app is
 * `cli-unregistered`: shown, never closeable, with the reason.
 */
const INSTALL_LOCAL_BIN = /[\\/]\.local[\\/]bin[\\/]claude\.exe$/i;
const INSTALL_WINGET = /[\\/]Anthropic\.ClaudeCode_[^\\/]*[\\/]claude\.exe$/i;

function installPathOf(exe) {
  if (INSTALL_LOCAL_BIN.test(exe || '')) return 'local-bin';
  if (INSTALL_WINGET.test(exe || '')) return 'winget';
  return 'other';
}

// exact: both FILETIME strings equal. micro: equal once the 100-ns digit is
// dropped (CIM CreationDate carries microseconds only). Strings throughout —
// 134352505038638558 does not survive a JSON number.
function procStartMatch(recorded, startFt, creationFt) {
  if (!recorded) return { match: false, precision: null, why: 'no procStart in record' };
  if (startFt) {
    if (String(startFt) === String(recorded)) return { match: true, precision: 'exact', why: null };
    return { match: false, precision: 'exact', why: 'procStart mismatch (pid reused by a newer claude.exe?)' };
  }
  if (creationFt) {
    try {
      if (BigInt(String(recorded)) / 10n === BigInt(String(creationFt)) / 10n) return { match: true, precision: 'micro', why: null };
      return { match: false, precision: 'micro', why: 'procStart mismatch at microsecond precision (pid reused?)' };
    } catch { return { match: false, precision: 'micro', why: 'unparseable start time' }; }
  }
  return { match: false, precision: null, why: 'no live start time to compare' };
}

/**
 * Pure classifier, exported for tests.
 * @param {{exe?:string, cmd?:string, record?:object|null, startFt?:string|null, creationFt?:string|null}} p
 * @returns {{kind:'desktop'|'cli'|'cli-unregistered'|'other', why:string|null, precision:string|null, installPath:string, helper:boolean, headless:boolean}}
 */
function classifyClaudeProc({ exe = '', cmd = '', record = null, startFt = null, creationFt = null }) {
  const base = String(exe || '').split(/[\\/]/).pop() || '';
  const helper = /--type=/.test(cmd);
  const headless = / -p | --print/.test(cmd);
  const installPath = installPathOf(exe);
  if (/[\\/]AnthropicClaude[\\/]/i.test(exe) || /[\\/]AnthropicClaude[\\/]/i.test(cmd)) {
    return { kind: 'desktop', why: null, precision: null, installPath, helper, headless };
  }
  const isClaudeExe = /^claude\.exe$/i.test(base) || (!exe && /claude\.exe/i.test(cmd));
  if (!isClaudeExe) return { kind: 'other', why: null, precision: null, installPath, helper, headless };
  if (!record || !record.id) {
    return { kind: 'cli-unregistered', why: 'no session record for this pid', precision: null, installPath, helper, headless };
  }
  const m = procStartMatch(record.procStart, startFt, creationFt);
  if (!m.match) return { kind: 'cli-unregistered', why: m.why, precision: m.precision, installPath, helper, headless };
  return { kind: 'cli', why: null, precision: m.precision, installPath, helper, headless };
}

// Every Claude Code process on this machine — interactive terminals, headless
// Mothership runs, stray orphans — with enough context to triage and close.
// ExecutablePath is read (the old select did not have it); StartFt is the
// process's own start time at GetProcessTimes precision (null when the
// reader cannot open the process — a Medium-integrity reader cannot open an
// elevated one); CreationFt is CIM's microsecond copy for the fallback.
const CLAUDE_PROCS_PS = "Get-CimInstance Win32_Process -Filter \"Name='claude.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath,WorkingSetSize,"
  + "@{N='Started';E={ try { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } catch { 0 } }},"
  + "@{N='CreationFt';E={ try { $_.CreationDate.ToFileTimeUtc().ToString() } catch { $null } }},"
  + "@{N='StartFt';E={ try { (Get-Process -Id $_.ProcessId -ErrorAction Stop).StartTime.ToFileTimeUtc().ToString() } catch { $null } }}"
  + ' | ConvertTo-Json -Compress';

function claudeProcs(cb) {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', CLAUDE_PROCS_PS],
    { windowsHide: true, timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      if (err) return cb({ error: err.message, procs: [] });
      try {
        let rows = out.trim() ? JSON.parse(out) : [];
        if (!Array.isArray(rows)) rows = [rows];
        cb({
          readAt: Date.now(),
          procs: rows.map((r) => {
            const cl = r.CommandLine || '';
            const s = sessionRecord(r.ProcessId);
            const c = classifyClaudeProc({ exe: r.ExecutablePath || '', cmd: cl, record: s, startFt: r.StartFt || null, creationFt: r.CreationFt || null });
            return {
              pid: r.ProcessId,
              ppid: r.ParentProcessId,
              mem: r.WorkingSetSize,
              exe: r.ExecutablePath || null,
              started: Math.round(r.Started || 0),
              headless: c.headless,
              kind: c.kind,
              why: c.why,
              precision: c.precision,
              installPath: c.installPath,
              helper: c.helper,
              cmd: cl.slice(0, 200),
              // The session's own procStart, carried only when it matched the
              // live process — the close path re-checks it before any kill.
              procStart: c.kind === 'cli' && s ? s.procStart : null,
              // From ~/.claude/sessions/<pid>.json — the session's own record.
              // A record that did NOT match the live process is still shown
              // (under `record`) so the mismatch can be seen, but `session`
              // is null: that record is not this process's identity.
              session: c.kind === 'cli' ? s : null,
              record: c.kind === 'cli' ? undefined : (s || undefined),
              // Keyed by sessionId, never by pid: Windows reuses pids within
              // hours, and an inherited “saved” tick is worse than none.
              wrap: c.kind === 'cli' && s && s.id ? wrap.wrapStatus(s.id) : { state: 'none' },
            };
          }).sort((a, b) => a.started - b.started),
        });
      } catch (e) { cb({ error: e.message, procs: [] }); }
    });
}

/* ---- the bridge's own integrity level ------------------------------------
 * Reads from an elevated bridge see every session (the registry, CIM command
 * lines, Get-Process start times); a Medium-integrity reader does not see
 * elevated ones (slice 0, probe i). So every fleet answer says which reader
 * produced it. Integrity cannot change for a running process, so this is
 * read once. */
let tokenCache = null;
let tokenWaiters = null;
// The absolute path, because a shell with Git's usr\bin ahead on PATH resolves
// a bare `whoami` to GNU whoami, which rejects `/groups` (seen 2026-10-02).
const WHOAMI = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
// Only a read that found the level is cached, and concurrent callers share one
// read: on 2026-10-24 a slow boot let a timed-out second read overwrite the
// good one with 'unknown', and op.start refused CARL until the next restart.
function bridgeToken(cb) {
  if (tokenCache) return cb(tokenCache);
  if (tokenWaiters) return void tokenWaiters.push(cb);
  tokenWaiters = [cb];
  execFile(WHOAMI, ['/groups'], { windowsHide: true, timeout: 10_000, encoding: 'utf8' }, (err, out) => {
    const m = /(Untrusted|Low|Medium Plus|Medium|High|System|Protected Process)\s+Mandatory Level/i.exec(out || '');
    const il = m ? m[1].replace(/\s+Plus$/i, ' Plus') : 'unknown';
    const t = {
      il,
      elevated: m ? /^(High|System|Protected)/i.test(il) : null,
      pid: process.pid,
      basis: err ? `whoami /groups failed: ${err.message}` : 'whoami /groups',
      readAt: Date.now(),
    };
    if (m) tokenCache = t;
    const waiters = tokenWaiters; tokenWaiters = null;
    for (const w of waiters) { try { w(t); } catch (e) { console.warn(`[bridge] token reader threw: ${e.message}`); } }
  });
}

function killPid(pid, cb) {
  if (!Number.isInteger(pid) || pid <= 4) return cb({ error: 'bad pid' });
  execFile('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, (err, out, serr) =>
    cb(err ? { error: (serr || err.message).trim() } : { ok: true }));
}

const POWER = {
  shutdown: ['shutdown', ['/s', '/t', '10']],
  restart: ['shutdown', ['/r', '/t', '10']],
  cancel: ['shutdown', ['/a']],
  lock: ['rundll32.exe', ['user32.dll,LockWorkStation']],
};
function power(action, cb) {
  const p = POWER[action];
  if (!p) return cb({ error: 'unknown action' });
  execFile(p[0], p[1], { windowsHide: true }, (err) => cb(err ? { error: err.message } : { ok: true, action }));
}

// Browsing INTO a wedged Drive/network folder used to hang the bridge, not the
// tab. Now the listing just comes back empty with `stalled`, and the volume is
// skipped for a minute — the phone stays alive either way.
function fsList(dirPath, cb) {
  const abs = path.resolve(dirPath || os.homedir());
  const parent = path.dirname(abs) !== abs ? path.dirname(abs) : null;
  (async () => {
    const ents = await sfReaddir(abs, 6000);
    if (!ents) return cb({ path: abs, parent, items: [], stalled: true, error: `${abs} did not respond` });
    const picked = ents.filter((d) => !d.name.startsWith('$')).slice(0, 400);
    const items = [];
    for (const d of picked) {
      // A stat can hang on its own even when the readdir came back; sfStat is
      // fail-fast once the volume is flagged, so this stays bounded.
      const st = await sfStat(path.join(abs, d.name), 2000);
      items.push({ name: d.name, dir: d.isDirectory(), size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 });
    }
    items.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
    cb({ path: abs, parent, items });
  })().catch((e) => cb({ error: e.message, items: [] }));
}

/* ---- media scan: the Library tab's local half ----
   Walks a small set of "things we made" folders and returns every image/video
   found, newest first. Bounded on every axis (depth, files per root, total) so a
   stray folder full of node_modules can never turn this into a disk crawl. */
const MEDIA_RE = /\.(png|jpe?g|webp|gif|avif|bmp|mp4|m4v|webm|mov)$/i;
const VIDEO_RE = /\.(mp4|m4v|webm|mov)$/i;
const SKIP_DIR = new Set(['node_modules', '.git', '.wrangler', 'dist', 'build', '.next', '.cache', 'venv', '__pycache__']);
// Scroll-scrub frame sequences (`frames/`, `frames-16x9/`, …) are hundreds of
// near-identical stills exported FROM a video — they're render intermediates,
// not gallery pieces, and 217 of them would bury the film they came from.
const SKIP_DIR_RE = /^frames(?:[-_].*)?$/i;

const MEDIA_ROOTS = [
  // Every image tools/agy-image.mjs makes is mirrored here, so anything the
  // stack generates lands in the Library whether or not it was --publish'd to
  // an R2 bucket. Without this, a `--out ./somewhere/in/a/repo.png` generation
  // is invisible to the album.
  { path: path.join(os.homedir(), 'Documents', 'generated-images'), label: 'Generated' },
  // Harvester Agent landing art pack (H01–H15). Working originals live here;
  // re-rolls appear in Library without a manual copy step. Mirrors also land in
  // generated-images as harvester-agent-H*.png for the flat Generated album.
  { path: path.join(os.homedir(), 'Documents', 'harvester-agent', 'assets', 'img-src'), label: 'Harvester Agent art' },
  { path: path.join(paths.vaultRoot, 'output'), label: 'Vault output' },
  { path: path.join(paths.vaultRoot, 'assets'), label: 'Vault assets' },
  { path: path.join(paths.vaultRoot, 'raw', 'harvested'), label: 'Harvested' },
  { path: path.join(os.homedir(), 'Documents', 'rir-character'), label: 'Ops character' },
  { path: path.join(os.homedir(), 'Documents', 'work-gas-renders'), label: 'WORK renders' },
  { path: path.join(os.homedir(), 'Documents', '3d-assets'), label: '3D assets' },
  // Veo film work lives OUTSIDE Documents, in its own working dir — the Yield
  // Agents clips (hero/savings/staking/lending/market/blend, both aspect
  // ratios, the dashboard loops and the stitched reels) were invisible to this
  // album until 2026-07-31 purely because nothing pointed here. The Drive copy
  // is the backup mirror of the same films; identical name+size pairs are
  // deduped below so it doesn't double every tile.
  { path: 'C:\\ya-film', label: 'Yield Agents film' },
  { path: path.join(paths.driveRoot, 'yieldagents-ads'), label: 'Yield Agents ads' },
  { path: path.join(os.homedir(), 'Documents', 'video-dropbox'), label: 'Video dropbox' },
  // Files Lenny ATTACHED to a Mothership chat land here. Nothing reaches into a
  // phone and no camera roll is synced — the only way a photo arrives is him
  // tapping attach. Labelled for what it is; the old 'Phone uploads' label read
  // like a gallery sync and wasn't true. Still capped at 150 newest via
  // source:'uploaded' so sent screenshots can't swamp work the stack generated.
  //
  // A `~/Pictures` root used to sit below this. REMOVED 2026-08-01 (Lenny): it
  // contributed nothing because the folder doesn't exist on Workstation — but that
  // made it a trap, not a no-op. If Drive/OneDrive/a Samsung app ever created
  // it and pointed a phone backup at it, real camera-roll photos would start
  // appearing in the album with nobody having chosen that. Do not re-add a root
  // that a sync client can create behind your back.
  { path: path.join(os.homedir(), 'Documents', 'mothership-access-hub', 'bridge', 'data', 'uploads'), label: 'Sent to Mothership', source: 'uploaded' },
];

// Four of the roots below live on G:\ (Drive). `deadline` is an absolute epoch
// ms for the WHOLE root — a folder that answers slowly rather than not at all
// must not be able to stretch one Library open into minutes.
async function walkMedia(dir, out, budget, depth, deadline) {
  if (depth > 4 || out.length >= budget || Date.now() > deadline) return;
  const ents = await sfReaddir(dir, Math.max(1000, Math.min(8000, deadline - Date.now())));
  if (!ents) return;
  for (const e of ents) {
    if (out.length >= budget || Date.now() > deadline) return;
    if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIR.has(e.name.toLowerCase()) || SKIP_DIR_RE.test(e.name)) continue;
      await walkMedia(full, out, budget, depth + 1, deadline);
      continue;
    }
    if (!MEDIA_RE.test(e.name)) continue;
    const st = await sfStat(full, 2000);
    if (!st) continue;
    out.push({ path: full, name: e.name, size: st.size, when: st.mtimeMs, kind: VIDEO_RE.test(e.name) ? 'vid' : 'img' });
  }
}

// Per-root wall clock. A root that blows through this contributes whatever it
// had found so far and its volume goes on the skip list; the tab renders the
// rest of the album instead of the machine going dark. (Before this, one wedged
// G:\ root took the ENTIRE bridge offline — see lib/safe-fs.js.)
const ROOT_BUDGET_MS = 10_000;

function mediaScan(opts, cb) {
  const extra = Array.isArray(opts && opts.roots) ? opts.roots : [];
  const roots = MEDIA_ROOTS.concat(extra.map((p) => ({ path: String(p), label: path.basename(String(p)) || String(p) })));
  const limit = Math.min(Math.max(parseInt(opts && opts.limit, 10) || 600, 50), 1500);
  const items = [];
  const seen = new Set();
  const scanned = [];
  (async () => {
  for (const r of roots) {
    if (!r.path || seen.has(r.path.toLowerCase())) continue;
    seen.add(r.path.toLowerCase());
    if (!(await sfExists(r.path, 3000))) {
      // "Didn't answer" and "isn't there" are different facts and the tab shows
      // them differently — a stalled root is coming back, a missing one is not.
      if (isStalled(r.path)) scanned.push({ path: r.path, label: r.label, count: 0, found: 0, stalled: true });
      continue;
    }
    const found = [];
    await walkMedia(r.path, found, 4000, 0, Date.now() + ROOT_BUDGET_MS); // hard safety cap on files touched per root
    // newest-first per root, THEN trim: uploads/pictures are things Lenny sent
    // rather than things the stack made, so they get a small slice and can't
    // swamp the generated work. Trimming after the sort keeps the RECENT ones.
    found.sort((a, b) => b.when - a.when);
    const keep = found.slice(0, r.source === 'uploaded' ? 150 : Math.ceil(limit / 2));
    scanned.push({ path: r.path, label: r.label, count: keep.length, found: found.length });
    for (const f of keep) items.push({ ...f, label: r.label, source: r.source || 'generated' });
  }
  // Same filename AND same byte count = the same artefact backed up to a second
  // root (working dir → Drive mirror). Roots are walked in declaration order and
  // the FIRST copy wins, so the local working file is the one that gets served.
  const dupe = new Set();
  const unique = items.filter((it) => {
    const k = `${it.name.toLowerCase()}:${it.size}`;
    if (dupe.has(k)) return false;
    dupe.add(k);
    return true;
  });
  unique.sort((a, b) => b.when - a.when);
  cb({ ok: true, roots: scanned, items: unique.slice(0, limit), stalledVolumes: stalledVolumes() });
  })().catch((e) => cb({ ok: false, error: e.message, roots: scanned, items: [] }));
}

// One-shot PowerShell command, streamed. Arbitrary exec is the point of this
// product (authenticated owner controlling their own machine).
const execs = new Map();
function execStream(id, command, cwd, onData, onDone) {
  const child = spawn('powershell.exe', ['-NoProfile', '-Command', command],
    { cwd: cwd || os.homedir(), windowsHide: true });
  execs.set(id, child);
  child.stdout.on('data', (c) => onData(c.toString('utf8')));
  child.stderr.on('data', (c) => onData(c.toString('utf8')));
  child.on('close', (code) => { execs.delete(id); onDone(code); });
  child.on('error', (e) => { execs.delete(id); onData(`spawn error: ${e.message}\n`); onDone(-1); });
}
function execKill(id) {
  const c = execs.get(id);
  if (c) { try { execFile('taskkill', ['/pid', String(c.pid), '/t', '/f'], { windowsHide: true }, () => {}); } catch {} }
}

/* ---- wrap: save a session into the vault, from outside -------------------
 *
 * The whole lifecycle — the durable record, the queue, the proof that files
 * landed, and the save-then-close sweep — lives in lib/wrap.js. It is kept
 * separate because it is the only part of this file that can lose work, and
 * because it needs its own tests.
 *
 * The obvious design — tell the running session to wrap itself — is impossible.
 * The bridge can only write to stdin of children IT spawned
 * (lib/write-stdin.js), and these sessions were started by Lenny in his own
 * terminals. There is no control channel into a live interactive session.
 *
 * So the harvest runs BESIDE it: a separate headless `claude -p` pointed at
 * that session's transcript on disk. The transcript is the complete record —
 * nothing is lost by reading it from outside — and the live session is never
 * signalled, interrupted or modified.
 */
const wrap = require('./wrap');

// Runtime wiring rather than a require, so system.js and wrap.js do not have to
// require each other.
wrap.configure({ sessionRecord, claudeProcs, killPid });

module.exports = {
  stats, processes, claudeProcs, killPid, power, fsList, mediaScan, execStream, execKill,
  sessionRecord, bridgeToken,
  // exported for tests
  classifyClaudeProc, procStartMatch, installPathOf,
  wrapSession: wrap.wrapSession,
  wrapStatus: wrap.wrapStatus,
  buildWrapPrompt: wrap.buildWrapPrompt,
  startSweep: wrap.startSweep,
  sweepStatus: wrap.sweepStatus,
};
