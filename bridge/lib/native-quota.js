'use strict';
// Only native read commands: no sessions, prompts, auth writes or process signals.
const { spawn } = require('child_process');
const { cleanEnv } = require('./agy-meter-env');
const active = new Set();
function read({ exe, args, initialize, method, initialized = false, spawnProcess = spawn, timeoutMs = 20000 }) {
  if (!/^[A-Za-z]:[\\/].*\.exe$/i.test(exe || '')) return Promise.resolve({ error: 'Native quota reader needs an absolute executable path' });
  if (active.has(exe)) return Promise.resolve({ error: 'Previous native quota reader has not exited' });
  return new Promise(resolve => {
    let child, timer, done = false, out = '', bytes = 0;
    const finish = result => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { child?.stdin.end(); } catch {}
      // EOF is the native shutdown. Never signal a process; do not keep the
      // bridge alive if a broken CLI ignores EOF. active prevents accumulation.
      child?.unref?.(); child?.stdout?.unref?.(); child?.stderr?.unref?.();
      resolve(result);
    };
    const send = value => { try { child.stdin.write(JSON.stringify(value) + '\n'); } catch { finish({ error: 'Native quota stdin failed' }); } };
    try { child = spawnProcess(exe, args, { windowsHide: true, shell: false, env: cleanEnv(), stdio: ['pipe','pipe','pipe'] }); }
    catch { return finish({ error: 'Native quota process could not start' }); }
    active.add(exe);
    timer = setTimeout(() => finish({ error: 'Native quota read timed out' }), timeoutMs);
    child.stdin.on('error', () => finish({ error: 'Native quota stdin failed' }));
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (done) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) return finish({ error: 'Native quota output exceeded its limit' });
      out += chunk;
      if (!method) return;
      let i;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i); out = out.slice(i + 1);
        let ev; try { ev = JSON.parse(line); } catch { return finish({ error: 'Native quota returned invalid JSON' }); }
        if (ev.id !== 1 && ev.id !== 2) continue;
        if (ev.error) return finish({ error: `Native quota ${ev.id === 1 ? 'initialize' : 'read'} failed (RPC ${Number(ev.error.code) || 'unknown'})` });
        if (ev.id === 1) {
          if (initialized) send({ jsonrpc:'2.0', method:'initialized', params:{} });
          send({ jsonrpc:'2.0', id:2, method, params:{} });
        } else return finish({ result: ev.result });
      }
    });
    child.on('error', () => { active.delete(exe); finish({ error:'Native quota process failed' }); });
    child.on('close', code => {
      active.delete(exe);
      finish(method ? { error:'Native quota process closed before its reply' } : code === 0 ? { out } : { error:`Native quota read exited (${code})` });
    });
    if (method) send({ jsonrpc:'2.0', id:1, method:'initialize', params:initialize });
    else child.stdin.end();
  });
}
const number = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
function parseGrok(j) {
  const c = j?.config, p = c?.currentPeriod;
  const start = Date.parse(p?.start), end = Date.parse(p?.end);
  if (!number(c?.creditUsagePercent) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return { error:'Grok billing returned no valid allowance window' };
  const mins = (end - start) / 60000;
  const weekly = p.type === 'USAGE_PERIOD_TYPE_WEEKLY';
  const pct = c.creditUsagePercent;
  return { capped:pct >= 100, pct5h:null, pct7d:weekly ? pct : null,
    windowsComplete:false, windows:[{slot:p.type,mins,pct,startsAt:start,resetsAt:end}], resetsAt:pct >= 100 ? end : null,
    plan:j.subscription_tier || null, extraUsage:number(c.onDemandCap?.val) ? c.onDemandCap.val > 0 : null };
}
function parseMuse(j) {
  const u = j?.usage;
  if (!u) return { error:'Muse has no observed subscription usage in this native host', observedAt:null };
  if (!number(u.observedAtMs) || !u.observedAtMs) return { error:'Muse quota observation has no timestamp' };
  const windows = [];
  for (const [slot, w] of [['window',u.window],['weekly',u.weekly]]) {
    if (!w) continue;
    const mins = slot === 'weekly' ? 10080 : w.windowDurationMins;
    if (!number(w.usedPercent) || !number(mins) || !mins || !number(w.resetsAtMs) || !w.resetsAtMs) return { error:'Muse quota window is malformed' };
    windows.push({slot,mins,pct:w.usedPercent,resetsAt:w.resetsAtMs});
  }
  if (!windows.length) return { error:'Muse returned no allowance windows', observedAt:u.observedAtMs };
  const full = windows.filter(w=>w.pct>=100);
  return { capped:full.length>0, pct5h:windows.find(w=>w.mins<=300)?.pct ?? null,
    pct7d:windows.find(w=>w.mins>=10080)?.pct ?? null, windowsComplete:false, windows, observedAt:u.observedAtMs,
    resetsAt:full.length ? Math.max(...full.map(w=>w.resetsAt)) : null, plan:typeof u.tier === 'string' ? u.tier : null };
}
async function grokUsage(opts = {}) {
  const exe = opts.resolveGrok ? opts.resolveGrok() : require('./runners/grok-cli').resolveGrok();
  const r = await read({...opts, exe, args:['agent','--no-leader','stdio'], method:'_x.ai/billing',
    initialize:{protocolVersion:1,clientInfo:{name:'mothership_quota',version:'1.0.0'},clientCapabilities:{}}});
  return r.error ? r : parseGrok(r.result);
}
async function museUsage(opts = {}) {
  const exe = opts.resolveMuse ? opts.resolveMuse() : require('./runners/muse-cli').resolveMuse();
  const r = await read({...opts, exe, args:['serve','--no-session-log','--disable-write','--disable-shell'], method:'usage/read', initialized:true,
    initialize:{clientInfo:{name:'mothership_quota',version:'1.0.0'},capabilities:{}}});
  return r.error ? r : parseMuse(r.result);
}
module.exports = { read, parseGrok, parseMuse, grokUsage, museUsage };
