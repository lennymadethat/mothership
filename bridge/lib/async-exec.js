// H2 (slice 6): the bridge's blocking child-process calls, off the main thread.
//
// Before this module, bridge.js ran `execSync('git diff …')` three times after
// EVERY ok agentic turn (the change-review strip), `execSync('git -C … diff')`
// for the repo.diff peek, and a `powershell Get-CimInstance …` scan (up to 20 s)
// plus one `taskkill` per pid on the phone's "Session stuck" button. Each one
// froze the whole bridge — every socket frame, every other session's stream,
// the heartbeat — for as long as the child took. A repo on a Google Drive
// mount (G:) made git take seconds to minutes.
//
// Everything here is async (child_process.execFile with a timeout), never
// throws, never rejects, and takes an injectable `execFile` so a test can spy
// on exactly what runs. The git helpers are SKIPPED outright when the repo
// lives on a drive other than the system drive (Google Drive / network mounts
// are where git hangs); they return the same "nothing" value the old code
// returned on any failure.
const path = require('path');
const cp = require('child_process');

const GIT_TIMEOUT_MS = 4000;     // H2: git ≤ 4 s
const PS_TIMEOUT_MS = 20_000;    // H2: PowerShell ≤ 20 s
const KILL_TIMEOUT_MS = 10_000;

// Promise wrapper over execFile. Resolves { ok, stdout, error } — never rejects.
function execFileAsync(file, args, opts = {}, deps = {}) {
  const execFile = deps.execFile || cp.execFile;
  return new Promise((resolve) => {
    try {
      execFile(file, args, { encoding: 'utf8', windowsHide: true, ...opts }, (err, stdout) => {
        if (err) resolve({ ok: false, stdout: String(stdout || ''), error: err });
        else resolve({ ok: true, stdout: String(stdout || ''), error: null });
      });
    } catch (e) {
      resolve({ ok: false, stdout: '', error: e });
    }
  });
}

// True when `p` sits on the Windows system drive (or on any non-Windows host).
// A UNC path (\\server\share) or any other drive letter (G:, D:) is not.
function isSystemDrive(p, { platform = process.platform, systemDrive = process.env.SystemDrive || 'C:' } = {}) {
  if (!p) return false;
  if (platform !== 'win32') return true;
  const abs = path.win32.resolve(String(p));
  if (abs.startsWith('\\\\')) return false;
  const m = /^([a-zA-Z]):/.exec(abs);
  const sys = /^([a-zA-Z]):?/.exec(String(systemDrive || 'C:'));
  if (!m || !sys) return false;
  return m[1].toUpperCase() === sys[1].toUpperCase();
}

function gitOpts(cwd, timeoutMs) {
  return { cwd, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] };
}

// Same output shape as the old repoDiffStat (name-status + --stat, each capped
// at 500, joined and capped at 900; else `git status -sb --porcelain` capped at
// 900; else null) and repoChangedFiles (≤24 paths from --name-only). All three
// diff reads run in parallel, each under the git timeout; the status fallback
// only runs when both diff reads came back empty. Any failure → the old
// "silent" value (null / []).
async function repoPostTurnStrip(cwd, deps = {}) {
  const empty = { diffStat: null, changedFiles: [], skipped: null };
  if (!cwd) return empty;
  if (!isSystemDrive(cwd, deps)) return { ...empty, skipped: 'non-system-drive' };
  const t = deps.timeoutMs || GIT_TIMEOUT_MS;
  const git = (args) => execFileAsync('git', args, gitOpts(cwd, t), deps);
  const [ns, st, names] = await Promise.all([
    git(['diff', '--name-status', 'HEAD']),
    git(['diff', '--stat', 'HEAD']),
    git(['diff', '--name-only', 'HEAD']),
  ]);
  let diffStat = null;
  if (ns.ok && st.ok) {
    const nameStatus = ns.stdout.trim();
    const stat = st.stdout.trim();
    const bits = [];
    if (nameStatus) bits.push(nameStatus.slice(0, 500));
    if (stat) bits.push(stat.slice(0, 500));
    if (bits.length) diffStat = bits.join('\n').slice(0, 900);
    else {
      const status = await git(['status', '-sb', '--porcelain']);
      if (status.ok) {
        const s = status.stdout.trim();
        diffStat = s ? s.slice(0, 900) : null;
      }
    }
  }
  let changedFiles = [];
  if (names.ok) {
    const out = names.stdout.trim();
    if (out) changedFiles = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 24);
  }
  return { diffStat, changedFiles, skipped: null };
}

// repo.diff peek: `git -C <root> diff HEAD -- <rel>` capped at 4000 chars, else
// the file's own text (2000 chars, '(binary file)' for binaries), else null.
// Same containment rule as before (file must resolve inside the repo root).
// Now argv, not a shell string, and under the 4 s git timeout.
async function repoFileDiff(cwd, file, deps = {}) {
  if (!cwd || !file) return null;
  const fs = deps.fs || require('fs');
  const root = path.resolve(cwd);
  const abs = path.isAbsolute(file) ? path.resolve(file) : path.resolve(cwd, file);
  if (!abs.toLowerCase().startsWith(root.toLowerCase() + path.sep)
    && abs.toLowerCase() !== root.toLowerCase()) return null;
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  if (isSystemDrive(root, deps)) {
    const r = await execFileAsync('git', ['-C', root, 'diff', 'HEAD', '--', rel], {
      timeout: deps.timeoutMs || GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024,
    }, deps);
    const t = r.ok ? r.stdout.trim() : '';
    if (t) return t.slice(0, 4000);
  }
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) return '(binary file)';
    return buf.toString('utf8').slice(0, 2000);
  } catch { return null; }
}

// The PowerShell orphan scan: PIDs of grok/claude/agy/node.exe whose command
// line embeds the (sanitised) native session id. [] on any failure/timeout.
function orphanScanScript(sid) {
  return `Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(grok|claude|agy|node)\\.exe$' -and $_.CommandLine -like '*${sid}*' } | ForEach-Object { $_.ProcessId }`;
}

function sanitizeSid(nativeId) {
  if (!nativeId) return null;
  const sid = String(nativeId).replace(/[^a-zA-Z0-9_-]/g, '');
  return sid.length < 8 ? null : sid;
}

async function findOrphanPids(nativeId, deps = {}) {
  const sid = sanitizeSid(nativeId);
  if (!sid) return { sid: null, pids: [], error: null };
  const r = await execFileAsync('powershell', ['-NoProfile', '-Command', orphanScanScript(sid)], {
    timeout: deps.timeoutMs || PS_TIMEOUT_MS,
  }, deps);
  if (!r.ok) return { sid, pids: [], error: r.error };
  const pids = r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s) && +s > 4)
    .map(Number);
  return { sid, pids, error: null };
}

// Scan + taskkill /t /f each hit. Resolves the PIDs actually killed.
async function killOrphanCliForSession(nativeId, deps = {}) {
  const log = deps.log || console.log;
  const { sid, pids, error } = await findOrphanPids(nativeId, deps);
  if (!sid) return [];
  if (error) { log('[unstuck] orphan scan failed:', error.message || String(error)); return []; }
  const killed = [];
  for (const pid of pids) {
    const r = await execFileAsync('taskkill', ['/pid', String(pid), '/t', '/f'], {
      timeout: KILL_TIMEOUT_MS, stdio: 'ignore',
    }, deps);
    if (r.ok) {
      killed.push(pid);
      log(`[unstuck] killed orphan pid ${pid} (sid ${sid.slice(0, 12)}…)`);
    } else {
      log(`[unstuck] kill failed pid ${pid}:`, (r.error && r.error.message) || 'failed');
    }
  }
  return killed;
}

module.exports = {
  GIT_TIMEOUT_MS, PS_TIMEOUT_MS,
  execFileAsync, isSystemDrive, repoPostTurnStrip, repoFileDiff,
  orphanScanScript, sanitizeSid, findOrphanPids, killOrphanCliForSession,
};
