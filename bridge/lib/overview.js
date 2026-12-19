// Overview — answers "what is actually going on, and can I start a big build?"
//
// The machine page used to report "15 processes, 3.5 GB", which is true and
// useless: it does not say whether that 3.5 GB is Chrome, the AgentHub plant
// serving customers, or five Claude sessions someone forgot to close five days
// ago. This module does the interpreting on the machine, so the phone just
// renders a verdict.
//
// Two rules it must keep:
//   1. Never guess. If nvidia-smi is missing, GPU is null and the card says so
//      — a missing sensor and an idle GPU must not look the same.
//   2. Group by what Lenny calls things, not by process name.

const os = require('os');
const { execFile } = require('child_process');

const MB = 1024 * 1024;

/* ------------------------------------------------------------- collection */

// One PowerShell round trip: full process table (with command lines, which is
// the only way to tell serve_tts.py from any other python) plus nvidia-smi.
const PS = `
$ErrorActionPreference='SilentlyContinue'
$all = @(Get-CimInstance Win32_Process)
$totalMem = ($all | Measure-Object WorkingSetSize -Sum).Sum
$rows = @()
foreach ($p in $all) {
  if ($p.WorkingSetSize -lt 12MB -and $p.Name -notmatch '^(claude|python|cloudflared|node)\\.exe$') { continue }
  # Get-CimInstance already hands back a DateTime here, NOT a DMTF string.
  # Running it through ManagementDateTimeConverter throws, and the catch used to
  # swallow it silently -> every process looked brand new and nothing was ever
  # reported as stale.
  $started = 0
  try { $started = [math]::Round(($p.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds) } catch {}
  $cl = $p.CommandLine
  if ($cl -and $cl.Length -gt 300) { $cl = $cl.Substring(0,300) }
  $rows += [pscustomobject]@{ pid=$p.ProcessId; ppid=$p.ParentProcessId; name=$p.Name; cmd=$cl; mem=$p.WorkingSetSize; started=$started }
}
$gpu = $null
try {
  $g = & nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>$null
  if ($LASTEXITCODE -eq 0 -and $g) {
    $f = @($g)[0] -split ',' | ForEach-Object { $_.Trim() }
    $apps = @()
    foreach ($line in @(& nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits 2>$null)) {
      if ($line -match '^\\s*(\\d+)\\s*,\\s*(\\d+)') { $apps += [pscustomobject]@{ pid=[int]$Matches[1]; mb=[int]$Matches[2] } }
    }
    $gpu = [pscustomobject]@{ name=$f[0]; util=[int]$f[1]; usedMb=[int]$f[2]; totalMb=[int]$f[3]; temp=[int]$f[4]; apps=$apps }
  }
} catch {}
[pscustomobject]@{ procs=$rows; gpu=$gpu; totalProcMem=$totalMem; procCount=$all.Count } | ConvertTo-Json -Depth 6 -Compress
`;

/* ------------------------------------------------------------ classifying */

// Order matters: the first matcher wins. Bridge before Claude before generic
// node; cloudflared and the Kokoro daemon both belong to AgentHub.
const GROUPS = [
  {
    id: 'mothership',
    label: 'Mothership bridge',
    what: 'How your phone talks to this machine',
    essential: true,
    match: (p) => /bridge\.js/i.test(p.cmd),
  },
  {
    id: 'agenthub',
    label: 'Workstation-Voice-Factory',
    what: 'The voice plant on this box: Aloud, Herald, Parrot, The Desk, Ops Narrator, CARL',
    essential: true,
    match: (p) =>
      /serve_tts|serve_align|local-tts|agenthub/i.test(p.cmd) ||
      (/^cloudflared/i.test(p.name) && /tunnel\s+run/i.test(p.cmd)),
  },
  {
    id: 'claude',
    label: 'Claude sessions',
    what: 'Coding sessions — yours at the desk and the Mothership\'s',
    match: (p) => /^claude\.exe$/i.test(p.name) || (/^node\.exe$/i.test(p.name) && /claude/i.test(p.cmd)),
  },
  {
    id: 'devtools',
    label: 'Build tools',
    what: 'Wrangler, esbuild, dev servers — spawned by whatever you are building',
    match: (p) => /^(workerd|esbuild|java|tsserver|vite|webpack)/i.test(p.name) ||
                  /wrangler|esbuild|vite|webpack|next dev/i.test(p.cmd),
  },
  { id: 'chrome',   label: 'Chrome',        what: 'Your browser',                 match: (p) => /^chrome\.exe$/i.test(p.name) },
  { id: 'wispr',    label: 'Wispr Flow',    what: 'Your voice typing',            match: (p) => /^wispr/i.test(p.name) },
  { id: 'discord',  label: 'Discord',       what: 'Chat',                         match: (p) => /^discord/i.test(p.name) },
  { id: 'spotify',  label: 'Spotify',       what: 'Music',                        match: (p) => /^spotify/i.test(p.name) },
  { id: 'parsec',   label: 'Parsec',        what: 'Remote desktop into this box', match: (p) => /^parsec/i.test(p.name) },
  { id: 'drive',    label: 'Google Drive',  what: 'Syncing your vault on G:',     match: (p) => /^googledrivefs/i.test(p.name) },
  { id: 'lights',   label: 'SignalRGB',     what: 'The desk lights',              match: (p) => /^signalrgb/i.test(p.name) },
  {
    id: 'terminals',
    label: 'Terminals & shells',
    what: 'Open command windows',
    match: (p) => /^(WindowsTerminal|cmd|bash|powershell|pwsh|conhost|OpenConsole|git)\.exe$/i.test(p.name),
  },
  {
    id: 'edge',
    label: 'Edge & app windows',
    what: 'Edge plus anything built on its web view',
    match: (p) => /^(msedge|msedgewebview2|WWAHost)/i.test(p.name),
  },
  { id: 'security', label: 'Antivirus',     what: 'Windows Defender',             match: (p) => /^(MsMpEng|NisSrv|SecurityHealth|MpDefender)/i.test(p.name) },
  {
    id: 'windows',
    label: 'Windows itself',
    what: 'The operating system — not yours to close',
    essential: true,
    match: (p) => /^(System|Registry|Memory Compression|Idle|smss|csrss|wininit|winlogon|services|lsass|svchost|dwm|explorer|fontdrvhost|SearchHost|SearchIndexer|StartMenuExperienceHost|ShellExperienceHost|RuntimeBroker|ctfmon|SystemSettings|TextInputHost|Widget|dllhost|conhost|WmiPrvSE|audiodg|spoolsv|taskhostw|sihost|LockApp|ApplicationFrameHost|backgroundTaskHost|SecurityHealthService|WUDFHost|dasHost|OneDrive)/i.test(p.name) },
];

const OTHER = { id: 'other', label: 'Everything else', what: 'Other apps and background bits' };

function classify(p) {
  for (const g of GROUPS) { if (g.match(p)) return g; }
  return OTHER;
}

/* --------------------------------------------------------------- verdict */

const HOUR = 3600e3;

function buildVerdict({ ramPct, cpu, gpu, byId, staleMem, staleCount, plant }) {
  const because = [];
  const pl = byId.agenthub;

  // GPU utilisation is a whole-card number and cannot be attributed to the
  // plant: on a consumer card in WDDM mode nvidia-smi returns no compute-app
  // list at all, so 27% "busy" might be Chrome compositing the desktop. The
  // daemon's own /health is the only authoritative answer about the factory.
  if (pl) {
    pl.state = plant.up
      ? (plant.device === 'cuda' ? 'running, model warm on the GPU' : `running on ${plant.device || 'CPU'}`)
      : 'DOWN';
    pl.gpuMb = plant.vramMb || 0;
  }

  let level = 'clear';
  let headline = 'Clear to build';

  if (ramPct >= 92) {
    level = 'critical';
    headline = 'Out of room — close something first';
    because.push(`Memory is ${Math.round(ramPct)}% full. A big build will crawl or fail.`);
  } else if (pl && !plant.up) {
    level = 'busy';
    headline = 'Workstation-Voice-Factory is DOWN';
    because.push('The voice factory process is running but not answering. Aloud, Herald, Parrot and the other voices will not speak until it does.');
  } else if (cpu >= 80) {
    level = 'busy';
    headline = 'Something heavy is already running';
    because.push(`CPU is at ${Math.round(cpu)}%.`);
  } else if (ramPct >= 82) {
    level = 'tight';
    headline = 'Tight on memory';
    because.push(`Memory is ${Math.round(ramPct)}% full. It will work, but it will not be fast.`);
  } else {
    because.push(`Memory ${Math.round(ramPct)}% used, CPU ${Math.round(cpu)}%.`);
  }

  if (pl && plant.up) because.push('Workstation-Voice-Factory is up and idle — safe to work around.');
  if (!pl) because.push('Workstation-Voice-Factory is not running at all.');
  if (staleCount) {
    because.push(`${staleCount} forgotten Claude session${staleCount > 1 ? 's' : ''} holding ${(staleMem / 1e9).toFixed(1)} GB you could reclaim.`);
  }
  if (!gpu) because.push('GPU: nvidia-smi did not answer, so graphics load is unknown.');
  else if (gpu.usedMb / gpu.totalMb > 0.85) {
    because.push(`Graphics memory is ${Math.round((gpu.usedMb / gpu.totalMb) * 100)}% full — a second GPU job will not fit.`);
  }

  return { level, headline, because };
}

// The factory's own health endpoint. Local callers are ungated by design.
// up:false alone = it refused the connection or said it is not ok (down). A
// timeout, a garbled body or any other socket error also carries
// unread:true + why: the plant may be up and busy, so headroom reads it as '?'
// and never as down (up stays false so this page's own copy is unchanged).
function probePlant(cb) {
  const http = require('http');
  let done = false;
  const finish = (v) => { if (!done) { done = true; cb(v); } };
  const req = http.get({ host: '127.0.0.1', port: 8787, path: '/health', timeout: 2000 }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; if (body.length > 8192) req.destroy(); });
    res.on('end', () => {
      try {
        const j = JSON.parse(body);
        finish({ up: j.ok === true, device: j.device, vramMb: Math.round(j.vram_alloc_mb || 0), voices: j.voices || [], engine: j.engine });
      } catch { finish({ up: false, unread: true, why: 'its /health answer was not JSON' }); }
    });
  });
  req.on('error', (e) => finish(e && e.code === 'ECONNREFUSED' ? { up: false } : { up: false, unread: true, why: `/health failed: ${(e && (e.code || e.message)) || 'socket error'}` }));
  req.on('timeout', () => { finish({ up: false, unread: true, why: '/health did not answer in 2 s' }); req.destroy(); });
}

/* ------------------------------------------------------------------ main */

let cache = { ts: 0, data: null };

function overview(cb, opts = {}) {
  if (!opts.force && cache.data && Date.now() - cache.ts < 8000) return cb(cache.data);

  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS],
    { windowsHide: true, maxBuffer: 12 * 1024 * 1024, timeout: 25000 }, (err, out) => {
      if (err && !out) return cb({ error: `could not read the machine: ${err.message}` });

      let raw;
      try { raw = JSON.parse(out); } catch (e) { return cb({ error: `unreadable process table: ${e.message}` }); }

      let procs = raw.procs || [];
      if (!Array.isArray(procs)) procs = [procs];
      procs = procs.map((p) => ({ ...p, cmd: p.cmd || '' }));

      const gpu = raw.gpu
        ? { ...raw.gpu, apps: Array.isArray(raw.gpu.apps) ? raw.gpu.apps : (raw.gpu.apps ? [raw.gpu.apps] : []) }
        : null;

      // ---- group ----
      const byId = {};
      for (const p of procs) {
        const g = classify(p);
        const b = (byId[g.id] ||= { id: g.id, label: g.label, what: g.what, essential: !!g.essential, mem: 0, procs: [] });
        b.mem += p.mem || 0;
        b.procs.push(p);
      }

      // ---- stale Claude sessions: the reclaimable memory ----
      const now = Date.now();
      const stale = (byId.claude?.procs || [])
        .filter((p) => p.started && now - p.started > 24 * HOUR)
        .map((p) => ({
          pid: p.pid,
          mem: p.mem,
          ageHours: Math.round((now - p.started) / HOUR),
          headless: / -p | --print/.test(p.cmd),
        }))
        .sort((a, b) => b.ageHours - a.ageHours);
      const staleMem = stale.reduce((s, x) => s + x.mem, 0);

      if (byId.claude) {
        byId.claude.state = `${byId.claude.procs.length} open`;
        byId.claude.stale = stale.length;
      }

      const memTotal = os.totalmem();
      const memUsed = memTotal - os.freemem();
      const ramPct = (memUsed / memTotal) * 100;
      const cpu = opts.cpu ?? 0;

      probePlant((plant) => {
      const verdict = buildVerdict({ ramPct, cpu, gpu, byId, staleMem, staleCount: stale.length, plant });

      const groups = Object.values(byId)
        .map((g) => ({
          id: g.id, label: g.label, what: g.what, essential: g.essential,
          mem: g.mem, count: g.procs.length,
          state: g.state || null, gpuMb: g.gpuMb || 0,
          pids: g.procs.map((p) => p.pid),
        }))
        .sort((a, b) => b.mem - a.mem);

      const data = {
        ts: Date.now(),
        verdict,
        ram: { used: memUsed, total: memTotal, pct: Math.round(ramPct) },
        cpu: Math.round(cpu),
        // attributable=false means "this driver will not tell us which app owns
        // which megabyte" — say so rather than implying the GPU is all ours.
        gpu: gpu ? { ...gpu, attributable: gpu.apps.length > 0 } : null,
        plant,
        groups,
        stale,
        staleMem,
        procCount: raw.procCount || procs.length,
      };
      cache = { ts: Date.now(), data };
      cb(data);
      });
    });
}

module.exports = { overview };
