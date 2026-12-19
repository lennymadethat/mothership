// One-shot: unstick a hung Mothership session.
// Stops the run, kills orphan grok PIDs for the native session id, bounces the
// helm to drop a poisoned --resume id, re-primes, and kicks a recovery turn.
// Usage: node tools/unstuck-session.mjs --key <sessionKey>
//
// D8: no default session key — this used to default to one specific card
// left over from a debugging session, so a mistyped or omitted argument
// silently unstuck the WRONG session instead of failing loudly. `--key` is
// now required.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'node:module';
import WebSocket from 'ws';
import { execSync } from 'child_process';
import { computeBouncePlan } from '../lib/bounce.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--key') out.key = argv[++i];
  }
  return out;
}
const { key } = parseArgs(process.argv.slice(2));
if (!key) {
  console.error('usage: node tools/unstuck-session.mjs --key <sessionKey>');
  process.exit(1);
}
const sessionsPath = path.join(ROOT, 'data', 'sessions.json');

const url =
  cfg.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '') +
  '/api/machine/' +
  cfg.machine +
  '/ws?token=' +
  encodeURIComponent(cfg.token);

function trailingUsers(sessionKey) {
  const p = path.join(ROOT, 'data', 'transcripts', sessionKey + '.jsonl');
  if (!fs.existsSync(p)) return [];
  const lines = fs
    .readFileSync(p, 'utf8')
    .trim()
    .split(/\n/)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const out = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const r = lines[i];
    if (!r) continue;
    if (r.role === 'assistant' && (r.text || r.ok === false || r.error || r.soft)) break;
    if (
      r.role === 'user' &&
      r.text &&
      !r.system &&
      !/^\[SYSTEM/i.test(r.text) &&
      !/^\[system/i.test(r.text)
    ) {
      out.unshift(r.text);
    }
  }
  return out;
}

function buildRecoveryPrompt(sessionKey) {
  const trailing = trailingUsers(sessionKey).slice(-4);
  const body = trailing.join('\n\n---\n\n').trim();
  if (body) {
    return (
      '[SYSTEM — operator unstuck this session (runner stopped; poisoned native resume dropped; re-primed). ' +
      'Continue the work below NOW. Be concise on status if mid-loop; do not restart a finished multi-hour job.]\n\n' +
      body
    );
  }
  return (
    '[SYSTEM — operator unstuck this session (runner stopped; poisoned native resume dropped; re-primed). ' +
    'Answer NOW with brief status: what you were doing, whether anything is still running, and what happens next. ' +
    'Prefer continue existing work; do not invent a new plan.]'
  );
}

function killOrphanGrok(sessionId) {
  if (!sessionId) return [];
  try {
    const out = execSync(
      `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='grok.exe'\\" | Where-Object { $_.CommandLine -like '*${sessionId}*' } | ForEach-Object { $_.ProcessId }"`,
      { encoding: 'utf8' },
    );
    const pids = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s));
    for (const pid of pids) {
      try {
        execSync(`taskkill /pid ${pid} /t /f`, { stdio: 'ignore' });
        console.log('killed orphan grok pid', pid);
      } catch (e) {
        console.log('kill failed', pid, e.message);
      }
    }
    return pids;
  } catch {
    return [];
  }
}

const ws = new WebSocket(url);
let reqId = 0;
const pending = new Map();
let gotDelta = false;
let gotDone = false;

function req(type, payload = {}, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const id = 'r' + ++reqId;
    const t = setTimeout(() => {
      pending.delete(id);
      reject(new Error('timeout ' + type));
    }, timeoutMs);
    pending.set(id, { resolve, reject, t });
    ws.send(JSON.stringify({ type, id, ...payload }));
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

ws.on('open', async () => {
  console.log('connected as client to', cfg.machine);
  ws.send(JSON.stringify({ type: 'client.hello' }));
  await sleep(600);

  let nativeId = null;
  let preferred = 'grok';
  try {
    const raw = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    const arr = Array.isArray(raw) ? raw : Object.values(raw.sessions || raw);
    const s = arr.find((x) => (x.key || x.id) === key);
    nativeId = s && s.claudeSessionId;
    preferred = (s && (s.preferred || s.provider)) || 'grok';
    console.log('target:', key, s && s.name, 'provider=', s && s.provider, 'preferred=', preferred, 'nativeId=', nativeId);
  } catch {}

  try {
    console.log('1) stop…');
    const stop = await req('claude.stop', { sessionKey: key });
    console.log('   stop:', stop.ok);
  } catch (e) {
    console.log('   stop err (continuing):', e.message);
  }

  killOrphanGrok(nativeId);
  await sleep(800);

  // Bounce helm away + back so switchProvider nulls claudeSessionId and sets
  // handoff=true (re-prime from Mothership transcript, no poisoned --resume).
  // D8: switchProvider ALSO stashes the departing helm's native id for a
  // cheap resume later — on this same-turn bounce that stash would otherwise
  // hand the EXACT poisoned id right back on the return leg. computeBouncePlan
  // (lib/bounce.js) inserts a session.clearnativeid between the two legs so
  // the return leg finds nothing to resume and drops it instead.
  const plan = computeBouncePlan(preferred);
  try {
    console.log('2) bounce provider', preferred, '→', plan.bounceTo, '→', preferred, '(clearing stashed native id in between)');
    for (const step of plan.steps) {
      if (step.rpc === 'claude.stop') continue; // already done in step 1 above
      await req(step.rpc, { key, provider: step.provider });
      await sleep(300);
    }
    console.log('   bounce done, preferred restored to', preferred, '— native id cleared, not restored');
  } catch (e) {
    console.log('   bounce err:', e.message);
  }

  await sleep(500);

  let sentAt = 0;
  try {
    console.log('3) recovery turn…');
    const prompt = buildRecoveryPrompt(key);
    console.log('   prompt chars:', prompt.length, 'replay=', trailingUsers(key).length > 0);
    sentAt = Date.now();
    const send = await req('claude.send', { sessionKey: key, prompt }, 60000);
    console.log('   send:', JSON.stringify(send));
  } catch (e) {
    console.error('   send ERR:', e.message);
    process.exitCode = 1;
  }

  // Wait up to 3 min for first real answer (ignore bounce/pre-send done events)
  const deadline = Date.now() + 180000;
  const tick = setInterval(() => {
    if (gotDone) {
      clearInterval(tick);
      console.log('\nrecovery complete');
      try {
        ws.close();
      } catch {}
      process.exit(0);
    }
    if (Date.now() > deadline) {
      clearInterval(tick);
      console.log('\nno done within 3 min — card should still be running; check phone');
      try {
        ws.close();
      } catch {}
      process.exit(gotDelta ? 0 : 2);
    }
  }, 1000);

  // Expose sentAt for message handler via global
  globalThis.__unstuckSentAt = () => sentAt;
});

ws.on('message', (d) => {
  let msg;
  try {
    msg = JSON.parse(d);
  } catch {
    return;
  }
  if (msg.type === 'res' && msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    clearTimeout(p.t);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg);
    return;
  }
  if (msg.type === 'hub.hello') console.log('hub.hello online=', msg.online);
  if (msg.type === 'snapshot') console.log('busy=', msg.busy);
  if (msg.type === 'claude.event' && msg.key === key) {
    const ev = msg.ev || {};
    const sentAt = typeof globalThis.__unstuckSentAt === 'function' ? globalThis.__unstuckSentAt() : 0;
    if (ev.kind === 'delta' && ev.text) {
      if (!sentAt || Date.now() < sentAt) return;
      if (!gotDelta) {
        gotDelta = true;
        console.log('[first delta]');
      }
      process.stdout.write(ev.text);
    } else if (ev.kind === 'done') {
      if (!sentAt || Date.now() < sentAt - 50) {
        console.log('[pre-send done ignored ok=' + ev.ok + ' err=' + (ev.error || '') + ']');
        return;
      }
      gotDone = true;
      console.log(
        '\n[done ok=' +
          ev.ok +
          ' soft=' +
          !!ev.soft +
          ' err=' +
          (ev.error || '') +
          ' text=' +
          (ev.text || '').slice(0, 200) +
          ']',
      );
    } else if (['init', 'tool', 'hang', 'stopped', 'user', 'activity', 'handoff'].includes(ev.kind))
      console.log(
        '[ev]',
        ev.kind,
        ev.from ? `${ev.from}→${ev.to}` : '',
        ev.phase || ev.label || ev.name || '',
      );
  }
});

ws.on('error', (e) => {
  console.error('ws err', e.message);
  process.exit(1);
});
