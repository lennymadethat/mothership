// ladder-control.js — the Ladder Control door (Nov 15, 2026).
//
// The desk's Ladder Control page (the Mothership control app) reaches
// the counting gate ONLY through this door:
//   browser -> hub Worker /api/ladders* (behind the desk's owner auth,
//   authed()) -> MachineRelay DO (role 'laddoor') -> bridge dispatch
//   case 'ladders.api' -> THIS door -> counting gate.
//
// The gate's admin token (COUNTING_GATE_ADMIN_TOKEN) is read BY NAME —
// process.env first, then the .env.master file (paths.js envMasterPath,
// the hub.js pattern) — held in this process's memory only, injected as
// x-admin-token on writes, and never logged, printed, or sent anywhere
// else. Reads (control data, registry) are the gate's public readouts
// and carry no token, exactly as the gate's own /dashboard serves them.
//
// Gate Dashboard + Registry pages (added Nov 15, 2026, later the same
// day — Lenny's ruling: the gate's human surfaces live on the desk, not
// on a separate website) ride THIS SAME door: the desk's
// /api/gate/dashboard and /api/gate/registry routes arrive here as
// doors 'dashboard' and 'gate-registry', and both read the gate's
// /registry readout — the exact JSON the worker's retired /dashboard
// page rendered and its /registry browser view showed. The gate's
// /registry JSON data door itself is unchanged and stays the source;
// only the worker's human HTML pages were retired (410 + a pointer at
// these desk pages).
//
// Its own net: a broken door costs only the Ladder Control page's
// calls, never the bridge.

const fs = require('fs');
const { envMasterPath } = require('./paths');

const GATE = 'https://your-worker.example.com';
const TOKEN_NAME = 'COUNTING_GATE_ADMIN_TOKEN';
// C3: the .env.master location comes from paths.js (envMasterPath) — the
// one place filesystem locations are decided; never a literal home path.
const ENV_MASTER = envMasterPath;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ACTIONS = new Set(['save', 'activate', 'discard', 'reset']);
const MAX_BODY = 16384;
const MAX_REPLY = 512000;

function readEnvVar(text, name) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m && m[1] === name) return m[2].trim().replace(/^["']|["']$/g, '');
  }
  return null;
}

// The token BY NAME: env, then .env.master. -> {ok:true, token} |
// {ok:false, reason}; a reason names the variable, never a value.
function readGateToken({ env = process.env, envMasterPath = ENV_MASTER, readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  let token = env && env[TOKEN_NAME] ? String(env[TOKEN_NAME]).trim() : null;
  let fileWhy = '';
  if (!token) {
    let text = null;
    try { text = readFile(envMasterPath); } catch (e) { fileWhy = `.env.master unreadable (${e && e.code ? e.code : 'error'})`; }
    if (text != null) token = readEnvVar(text, TOKEN_NAME);
  }
  if (!token) return { ok: false, reason: `${TOKEN_NAME} not found (env, then .env.master${fileWhy ? `: ${fileWhy}` : ''})` };
  if (/\s/.test(token)) return { ok: false, reason: `${TOKEN_NAME} contains whitespace` };
  return { ok: true, token };
}

function createLadderDoor({ gate = GATE, readToken = readGateToken, fetchFn = fetch } = {}) {
  let cached = null; // token string, memory only
  const token = () => {
    if (cached) return { ok: true, token: cached };
    const r = readToken();
    if (r.ok) cached = r.token;
    return r;
  };

  async function call(path, { method = 'GET', body = null, auth = false } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (auth) {
      const t = token();
      if (!t.ok) return { status: 503, text: JSON.stringify({ error: `ladder door: ${t.reason}` }) };
      headers['x-admin-token'] = t.token;
    }
    let r;
    try {
      r = await fetchFn(gate + path, { method, headers, body: body == null ? undefined : body, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      return { status: 502, text: JSON.stringify({ error: `ladder door: gate fetch failed (${e.message})` }) };
    }
    const text = await r.text();
    if (text.length > MAX_REPLY) return { status: 502, text: JSON.stringify({ error: 'ladder door: gate reply too large' }) };
    return { status: r.status, text };
  }

  // msg: {door:'data'|'registry'|'dashboard'|'gate-registry'|'credits'|
  //       'models'|'credits-save'|'admin'|'session-switch'|'session-pin'|
  //       'session-unpin'|'pool-unlatch'|'chain-verify',
  //       name?, action?, body?}
  // -> {status, text} (the gate's own reply, passed through untouched)
  //  | {error} for a malformed ask, refused HERE before any fetch.
  async function handle(msg) {
    const door = String((msg && msg.door) || '');
    if (door === 'data') return call('/control/data');
    if (door === 'registry') return call('/registry');
    // The desk's Gate Dashboard + Gate Registry pages: both render the
    // gate's /registry readout (the dashboard's full data object).
    if (door === 'dashboard') return call('/registry');
    if (door === 'gate-registry') return call('/registry');
    // The desk's Credits page + Super Table view (Nov 15, 2026): the
    // gate's own credits rows / model registry, token carried here.
    if (door === 'credits') return call('/control/credits', { auth: true });
    if (door === 'models') return call('/control/models', { auth: true });
    // Chain verify on demand (Nov 18, 2026): the desk's Ladder Control
    // asks the gate to replay its tamper-evident chain from the first
    // entry; the gate's own verdict passes through untouched. The
    // gate's route is a public read - no admin token rides this call.
    if (door === 'chain-verify') return call('/chain/verify');
    if (door === 'credits-save') {
      const name = String(msg.name || '');
      if (!NAME_RE.test(name)) return { error: 'ladder door: bad credit id' };
      const body = typeof msg.body === 'string' ? msg.body : '';
      if (body.length > MAX_BODY) return { error: 'ladder door: body too large' };
      if (body) { try { JSON.parse(body); } catch { return { error: 'ladder door: body is not JSON' }; } }
      return call(`/admin/credits/${name}/save`, { method: 'POST', body: body || '{}', auth: true });
    }
    if (door === 'admin') {
      const name = String(msg.name || '');
      const action = String(msg.action || '');
      if (!NAME_RE.test(name)) return { error: 'ladder door: bad ladder name' };
      if (!ACTIONS.has(action)) return { error: 'ladder door: bad action' };
      const body = typeof msg.body === 'string' ? msg.body : '';
      if (body.length > MAX_BODY) return { error: 'ladder door: body too large' };
      if (body) { try { JSON.parse(body); } catch { return { error: 'ladder door: body is not JSON' }; } }
      return call(`/admin/ladders/${name}/${action}`, { method: 'POST', body: body || '{}', auth: true });
    }
    // Option B owner unlatch (Lenny's ruling, Nov 13, 2026 + amendment;
    // built as ruled Nov 17, 2026): the desk's Dashboard asks to clear
    // a pool's latch; the gate re-checks the VENDOR'S USAGE METER —
    // never a test call, never the gate's own estimate. The meter is
    // read FRESH here, by the estate's meter reader (the bridge's
    // agy-meter: the AGY CLI's zero-turn /usage read), and the raw
    // values ride the call; the GATE judges them (source, quota group,
    // freshness, exhaustion) and its verdict passes through untouched.
    // Pools with no meter reader wired here get meter:null + the
    // reason, and the gate refuses for them by name — no other signal
    // is ever substituted.
    if (door === 'pool-unlatch') {
      const pool = String(msg.name || '');
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(pool)) return { error: 'ladder door: bad pool id' };
      const METER_MODELS = {
        'subscription-antigravity': 'gemini-3.8-flash-high',
        'subscription-antigravity-partner': 'claude-sonnet-5-5-medium',
      };
      let meter = null;
      let meterError = null;
      const model = METER_MODELS[pool];
      if (!model) {
        meterError = `no vendor-meter reader is wired for pool ${pool} in the bridge`;
      } else {
        try {
          const agyMeter = require('./agy-meter');
          const r = await agyMeter.readUsage({ model });
          if (r && !r.error && typeof r.pct5h === 'number' && typeof r.pct7d === 'number' && r.quotaGroup) {
            meter = {
              source: 'agy-cli-usage', group: r.quotaGroup, model,
              pct_5h: r.pct5h, pct_7d: r.pct7d, capped: !!r.capped,
              resets_at: r.resetsAt || null, read_at: Date.now(),
            };
          } else {
            meterError = (r && r.error) || 'the Antigravity meter returned no usable reading';
          }
        } catch (e) {
          meterError = `vendor meter read failed (${e.message})`;
        }
      }
      return call(`/admin/pools/${encodeURIComponent(pool)}/unlatch`, {
        method: 'POST', auth: true,
        body: JSON.stringify({ meter, meter_error: meterError }),
      });
    }
    // Owner session controls (checklist D9, Nov 15, 2026): Lenny's
    // manual switch and owner pin for a held session, executed by the
    // gate and logged in its chain. Same discipline as 'admin': the
    // body is validated HERE (shape only — the gate enforces the
    // whitelist law) before any fetch, the admin token rides the call,
    // and the gate's own reply passes through untouched.
    if (door === 'session-switch' || door === 'session-pin' || door === 'session-unpin') {
      const body = typeof msg.body === 'string' ? msg.body : '';
      if (!body || body.length > MAX_BODY) return { error: 'ladder door: bad session-control body' };
      let parsed;
      try { parsed = JSON.parse(body); } catch { return { error: 'ladder door: body is not JSON' }; }
      if (!parsed || typeof parsed.session_id !== 'string' || !parsed.session_id) return { error: 'ladder door: session_id required' };
      if (door === 'session-switch' && (typeof parsed.target_pool !== 'string' || !parsed.target_pool)) return { error: 'ladder door: target_pool required' };
      if (door === 'session-pin' && (typeof parsed.pool !== 'string' || !parsed.pool)) return { error: 'ladder door: pool required' };
      const action = door === 'session-switch' ? 'switch' : door === 'session-pin' ? 'pin' : 'unpin';
      return call(`/admin/session/${action}`, { method: 'POST', body, auth: true });
    }
    return { error: 'ladder door: unknown door' };
  }

  return { handle, status: () => ({ on: true, gate }) };
}

module.exports = { createLadderDoor, readGateToken };
