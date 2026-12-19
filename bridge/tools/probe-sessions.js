// One-shot diagnostics via hub client WS.
// Usage:
//   node tools/probe-sessions.js              # session.list + wait for snapshot
//   node tools/probe-sessions.js --update      # force bridge.update then list
//   node tools/probe-sessions.js --ping-rpc    # round-trip providers.list (tiny)
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const args = new Set(process.argv.slice(2));
const machine = [...args].find((a) => !a.startsWith('--')) || cfg.machine || 'workstation';
const doUpdate = args.has('--update');
const pingRpc = args.has('--ping-rpc');
const url = `${cfg.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/api/machine/${machine}/ws?token=${encodeURIComponent(cfg.token)}`;
const ws = new WebSocket(url);
const t0 = Date.now();
let done = false;
const finish = (code) => {
  if (done) return;
  done = true;
  clearTimeout(timer);
  try { ws.close(); } catch {}
  setTimeout(() => process.exit(code), 200);
};
const timer = setTimeout(() => {
  console.log('TIMEOUT after', Date.now() - t0, 'ms');
  finish(2);
}, doUpdate ? 60000 : 25000);

const send = (obj) => {
  console.log('→', obj.type, obj.id || '');
  ws.send(JSON.stringify(obj));
};

ws.on('open', () => {
  console.log('WS open in', Date.now() - t0, 'ms as client on', machine);
  send({ type: 'client.hello', id: 'hello1' });
  if (doUpdate) {
    send({ type: 'bridge.update', id: 'upd1', force: true });
  } else if (pingRpc) {
    send({ type: 'providers.list', id: 'p1' });
  } else {
    send({ type: 'session.list', id: 't1', archived: false });
  }
});

ws.on('message', (d) => {
  let msg;
  try { msg = JSON.parse(d.toString()); } catch { return; }
  if (msg.type === 'ping' || msg.type === 'pong') return;
  if (msg.type === 'stats') {
    console.log('stats ts=', msg.stats?.ts, 'cpu=', msg.stats?.cpu);
    return;
  }
  if (msg.type === 'hub.hello') {
    console.log('hub.hello online=', msg.online, 'clientId=', msg.clientId);
    return;
  }
  if (msg.type === 'machine.online') {
    console.log('machine.online info.bridgeVersion=', msg.info?.bridgeVersion);
    if (doUpdate) {
      // after recycle, re-request list
      setTimeout(() => {
        send({ type: 'client.hello', id: 'hello2' });
        send({ type: 'session.list', id: 't1', archived: false });
      }, 1500);
    }
    return;
  }
  if (msg.type === 'machine.offline') {
    console.log('machine.offline');
    return;
  }
  if (msg.type === 'snapshot') {
    const n = (msg.sessions || []).length;
    console.log('snapshot sessions=', n, 'busy=', (msg.busy || []).length, 'ver=', msg.info?.bridgeVersion);
    if (n && !doUpdate) {
      console.log('first 5:', msg.sessions.slice(0, 5).map((s) => s.name || s.key).join(' | '));
      finish(0);
    }
    return;
  }
  if (msg.type === 'res') {
    console.log('res id=', msg.id, 'error=', msg.error || null, 'keys=', Object.keys(msg).join(','));
    if (msg.id === 't1') {
      if (msg.error) {
        console.log('session.list ERROR:', msg.error);
        finish(1);
      } else {
        const sessions = msg.sessions || [];
        console.log('session.list count:', sessions.length);
        console.log('first 8:', sessions.slice(0, 8).map((s) => s.name || s.key).join(' | '));
        finish(0);
      }
    } else if (msg.id === 'p1') {
      console.log('providers:', (msg.providers || []).map((p) => p.id || p.name || p).join(', '));
      finish(msg.error ? 1 : 0);
    } else if (msg.id === 'upd1') {
      console.log('bridge.update result:', JSON.stringify(msg).slice(0, 400));
      // wait for machine.online / snapshot
    }
    return;
  }
  console.log('msg:', msg.type, JSON.stringify(msg).slice(0, 240));
});

ws.on('error', (e) => {
  console.log('WS error', e.message);
  finish(1);
});
ws.on('close', (c, r) => {
  console.log('WS close', c, r && r.toString ? r.toString() : r);
});
