// One-shot: apply the hub's bridge.zip the moment the bridge is idle.
//
// Why: `bridge.update` refuses while any session run is live, and the session
// that asks for the update (a Mothership card) is itself a live run — so the
// tap cannot be made from inside that turn. This script runs OUTSIDE the
// bridge (a one-time Scheduled Task, hidden via run_hidden_cwd.vbs), dials the
// hub as a client exactly like tools/watchdog.mjs, polls `sys.stats` until
// `activeRuns` is 0, then sends `bridge.update` (never `force`). A refusal
// ("sessions busy", "CARL is mid-turn") is retried; the whole thing gives up
// after MAX_WAIT_MS. Every step is a line in data/update-once.log.
//
// After an ok reply it reads GET /api/machines until the hub shows the new
// bridgeVersion (the supervisor respawns the bridge in ~10 s).
//
//   node tools/update-when-idle.mjs [--expect 1.9.119] [--max-min 60]

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const LOG = path.join(ROOT, 'data', 'update-once.log');

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const EXPECT = arg('--expect', null);
const MAX_WAIT_MS = Number(arg('--max-min', '60')) * 60_000;
const POLL_MS = 15_000;
const RPC_TIMEOUT_MS = 20_000;

function log(line) {
  const s = `${new Date().toISOString()} ${line}`;
  try { fs.appendFileSync(LOG, s + '\n'); } catch {}
  console.log(s);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One request/reply over a fresh client socket (same as the watchdog's probe).
function rpc(type, extra = {}, timeoutMs = RPC_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false; let ws;
    const id = `upd-${type}-${Date.now()}`;
    const finish = (r) => { if (done) return; done = true; try { ws && ws.terminate(); } catch {} resolve(r); };
    try {
      const wsUrl = `${cfg.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/api/machine/${cfg.machine}/ws`;
      ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${cfg.token}` } });
    } catch (e) { return finish({ error: `dial: ${e.message}` }); }
    const timer = setTimeout(() => finish({ error: 'timeout' }), timeoutMs);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'client.hello' }));
      ws.send(JSON.stringify({ type, id, ...extra }));
    });
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.id === id) { clearTimeout(timer); finish(m); }
    });
    ws.on('error', (e) => { clearTimeout(timer); finish({ error: `ws: ${e.message}` }); });
    ws.on('close', () => finish({ error: 'closed' }));
  });
}

async function zipVersion() {
  // Windows' own tar.exe reads zip archives; the zip holds bridge/ flattened.
  const os = await import('os'); const { execFileSync } = await import('child_process');
  const tmp = path.join(os.tmpdir(), `bridge-zip-check-${process.pid}.zip`);
  try {
    const r = await fetch(`${cfg.hubUrl.replace(/\/$/, '')}/bridge.zip?t=${Date.now()}`, { cache: 'no-store' });
    fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
    const tar = path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'tar.exe');
    const pkg = execFileSync(tar, ['-xOf', tmp, 'package.json'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    return JSON.parse(pkg).version || null;
  } catch { return null; } finally { try { fs.unlinkSync(tmp); } catch {} }
}

async function hubVersion() {
  try {
    const r = await fetch(`${cfg.hubUrl.replace(/\/$/, '')}/api/machines`, { headers: { Authorization: `Bearer ${cfg.token}` } });
    const j = await r.json();
    const list = Array.isArray(j) ? j : (j.machines || []);
    const m = list.find((x) => x.name === cfg.machine || x.machine === cfg.machine || x.id === cfg.machine) || list[0];
    return m ? { version: (m.info && m.info.bridgeVersion) || m.bridgeVersion || null, online: m.online } : null;
  } catch (e) { return { error: e.message }; }
}

async function main() {
  const t0 = Date.now();
  log(`start: wait for idle, then bridge.update (expect ${EXPECT || 'any'}, max ${MAX_WAIT_MS / 60000} min)`);
  const before = await hubVersion();
  log(`hub shows bridgeVersion ${before && before.version} online=${before && before.online}`);
  let lastRuns = null;
  while (Date.now() - t0 < MAX_WAIT_MS) {
    const st = await rpc('sys.stats');
    const runs = st && st.stats ? st.stats.activeRuns : null;
    if (runs == null) { log(`stats unreadable (${st && st.error}) — retry`); await sleep(POLL_MS); continue; }
    if (runs !== lastRuns) { log(`activeRuns=${runs}`); lastRuns = runs; }
    if (runs > 0) { await sleep(POLL_MS); continue; }
    // 2026-10-28: bridge-version.json said 1.9.124 while bridge.zip still
    // served 1.9.123, and the update copied the OLDER files over this working
    // tree. Read the version INSIDE the zip first; wait until it matches.
    if (EXPECT) {
      const zv = await zipVersion();
      if (zv !== EXPECT) { log(`hub zip is ${zv || 'unreadable'}, not ${EXPECT} — waiting`); await sleep(POLL_MS); continue; }
    }
    const r = await rpc('bridge.update', {}, 180_000);
    if (r && r.ok) {
      log(`bridge.update ok → v${r.version} (restarting)`);
      for (let i = 0; i < 18; i++) {
        await sleep(10_000);
        const v = await hubVersion();
        log(`hub shows bridgeVersion ${v && v.version} online=${v && v.online}`);
        if (v && v.online && v.version && (!EXPECT || v.version === EXPECT)) { log('done: new bridge is up'); return 0; }
      }
      log('bridge.update was accepted but the hub did not show the new version within 3 min — check bridge.log');
      return 2;
    }
    log(`bridge.update refused: ${r && r.error} — retry`);
    await sleep(POLL_MS);
  }
  log('gave up: bridge never idle within the window');
  return 3;
}

main().then((c) => process.exit(c)).catch((e) => { log(`crashed: ${e.message}`); process.exit(1); });
