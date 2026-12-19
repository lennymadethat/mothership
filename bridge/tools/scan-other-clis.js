'use strict';
// One-shot child for lib/fleet/other-clis.js. READ-ONLY: reads the five non-Claude
// CLIs' own session stores and (for scan/lookup) one process-table listing, prints
// ONE JSON object, exits. No network, no model call, no write, no process control.
// It runs in a child because node:sqlite is synchronous and the Codex stores are
// hundreds of MB: on the bridge's own event loop that is the v1.9.1 freeze.
//
//   node scan-other-clis.js '{"op":"scan","perCli":8}'
//   node scan-other-clis.js '{"op":"lookup","cli":"codex","sessionId":"<id>"}'
//   node scan-other-clis.js '{"op":"peek","cli":"grok","sessionId":"<id>","lines":12}'
const { execFileSync } = require('child_process');
const scanLib = require('../lib/fleet/other-clis-scan');

const PS = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(codex|grok|agent|agy|opencode|muse)(-bin-.*)?\\.exe$' } | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; name=$_.Name; exe=$_.ExecutablePath; cmd=$_.CommandLine; startedAt=$(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }) } } | ConvertTo-Json -Compress";

function readProcs() {
  if (process.platform !== 'win32') return { ok: true, raw: [] };
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], { windowsHide: true, encoding: 'utf8', timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
    const t = out.trim();
    const j = t ? JSON.parse(t) : [];
    return { ok: true, raw: Array.isArray(j) ? j : [j] };
  } catch (e) {
    return { ok: false, raw: [], error: `process table unreadable: ${String((e && e.message) || e).slice(0, 80)}` };
  }
}

function main() {
  let req;
  try { req = JSON.parse(process.argv[2] || '{}'); } catch { req = {}; }
  let out;
  if (req.op === 'peek') {
    out = scanLib.peek({ cli: req.cli, sessionId: req.sessionId, lines: req.lines });
  } else if (req.op === 'lookup') {
    const p = readProcs();
    out = { ...scanLib.lookup({ cli: req.cli, sessionId: req.sessionId, procs: p.raw }), procsOk: p.ok, procsError: p.error || null };
  } else {
    const p = readProcs();
    out = { ...scanLib.scan({ procs: p.raw, perCli: Number(req.perCli) || undefined, sinceMs: Number(req.sinceMs) || undefined }), procsOk: p.ok, procsError: p.error || null };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

try { main(); } catch (e) {
  process.stdout.write(`${JSON.stringify({ ok: false, reason: `scan failed: ${String((e && e.message) || e).slice(0, 120)}` })}\n`);
}
