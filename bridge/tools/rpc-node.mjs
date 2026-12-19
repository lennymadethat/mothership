// rpc-node.mjs — ms-rpc variant reading type+payload from files (the
// PowerShell channel mangles quoted JSON argv). Env: RPC_TYPE_FILE,
// RPC_PAYLOAD_FILE, RPC_TIMEOUT_SEC.
import fs from 'fs'; import path from 'path'; import WebSocket from 'ws';
const ROOT = 'C:/Users/operator/Documents/mothership-access-hub/bridge';
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const type = fs.readFileSync(process.env.RPC_TYPE_FILE, 'utf8').trim();
const extra = fs.readFileSync(process.env.RPC_PAYLOAD_FILE, 'utf8');
const secs = Number(process.env.RPC_TIMEOUT_SEC || '30');
const id = `rpc-${Date.now()}`;
const ws = new WebSocket(`${cfg.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/api/machine/${cfg.machine}/ws`, { headers: { Authorization: `Bearer ${cfg.token}` } });
const t = setTimeout(() => { console.log(JSON.stringify({ error: 'timeout' })); process.exit(2); }, secs * 1000);
ws.on('open', () => { ws.send(JSON.stringify({ type: 'client.hello' })); ws.send(JSON.stringify({ type, id, ...JSON.parse(extra || '{}') })); });
ws.on('message', (raw) => { let m; try { m = JSON.parse(raw.toString()); } catch { return; } if (m.id === id) { clearTimeout(t); console.log(JSON.stringify(m)); ws.terminate(); process.exit(0); } });
ws.on('error', (e) => { console.log(JSON.stringify({ error: e.message })); process.exit(1); });
