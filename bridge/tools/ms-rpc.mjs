// One-off RPC to this machine's bridge through the hub, as a phone would.
//   node tools/ms-rpc.mjs <type> '<json extra>' [timeoutSec]
import fs from 'fs'; import path from 'path'; import { fileURLToPath } from 'url'; import WebSocket from 'ws';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const [type, extra = '{}', secs = '30'] = process.argv.slice(2);
const id = `rpc-${Date.now()}`;
const ws = new WebSocket(`${cfg.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/api/machine/${cfg.machine}/ws`, { headers: { Authorization: `Bearer ${cfg.token}` } });
const t = setTimeout(() => { console.log(JSON.stringify({ error: 'timeout' })); process.exit(2); }, Number(secs) * 1000);
ws.on('open', () => { ws.send(JSON.stringify({ type: 'client.hello' })); ws.send(JSON.stringify({ type, id, ...JSON.parse(extra) })); });
ws.on('message', (raw) => { let m; try { m = JSON.parse(raw.toString()); } catch { return; } if (m.id === id) { clearTimeout(t); console.log(JSON.stringify(m)); ws.terminate(); process.exit(0); } });
ws.on('error', (e) => { console.log(JSON.stringify({ error: e.message })); process.exit(1); });
