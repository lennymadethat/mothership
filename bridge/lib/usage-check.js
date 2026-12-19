'use strict';
// Does this brain actually have usage left? (v1.9.29, 2026-09-23)
//
// Until now the bridge INFERRED a cap from an error string after a turn had
// already failed. Grok answered five different cards with 402 inside twenty
// minutes on 09-16 and no Grok turn succeeded for seven days; Lenny's account
// page said he had usage. Whoever was right, a string is not a meter.
//
// Two brains publish a real meter, and we read it:
//   codex     `codex app-server` → account/rateLimits/read
//             { primary:{usedPercent,windowDurationMins,resetsAt}, secondary:{…}|null, rateLimitReachedType, spendControlReached }
//             (9.0: each window is filed by its windowDurationMins, never by its slot — see parseCodexRateLimits)
//   anthropic GET https://api.anthropic.com/api/oauth/usage with the CLI's own
//             OAuth token (~/.claude/.credentials.json): five_hour / seven_day
//             utilization + resets_at, extra_usage.is_enabled
// Antigravity >= 1.3.3: native /usage, zero model turns (agy-meter.js).
// Grok: native ACP _x.ai/billing. Muse: MSP usage/read (observed snapshot).
// OpenCode free-route quota remains unverified. Never spend a model prompt
// to check usage: unknown is not proof that a vendor has no meter.
//
// check(provider) → { provider, capped: true|false|null, pct5h, pct7d,
//                     resetsAt (ms) , plan, extraUsage, source, checkedAt, error, ms }
// capped === null means "could not learn" — callers keep their old behaviour.
const fs = require('fs');
const os = require('os');
const path = require('path');

const last = new Map(); // provider -> result
const inflight = new Map();

// ── parsers (pure, tested) ────────────────────────────────────────────────
// Slice 9.0 (bridge 1.9.58): a Codex window is filed by ITS OWN duration, never
// by its slot. Plans differ: Plus had primary = 5 h (300 min) + secondary =
// week (10080 min); Lenny's ChatGPT Pro Lite has ONE weekly window in the
// primary slot (`window_minutes:10080`, `secondary:null`, measured in Codex's
// session file 2026-10-09). Reading the slot as the window filed the week's 6 %
// as "5h 6 %". ≤ 300 min → the 5-hour window, ≥ 10080 min → the 7-day window;
// a window with no duration keeps the old slot reading (primary = 5 h,
// secondary = 7 d); one in between (a daily window, say) is neither, but still
// counts for the cap and its reset. `windows` lists what the vendor sent, so a
// reader can tell "this plan has no 5-hour window" from "unread".
// Two spellings, one reader: the app-server reply (camelCase:
// usedPercent / windowDurationMins / resetsAt) and the session file's
// token_count.rate_limits (snake_case: used_percent / window_minutes /
// resets_at). resetsAt is unix SECONDS in both.
const FIVE_HOUR_MAX_MINS = 300;
const WEEK_MIN_MINS = 10080;
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null));
function codexWindow(slot, w) {
  if (!w || typeof w !== 'object') return null;
  const pct = finite(w.usedPercent ?? w.used_percent);
  const mins = finite(w.windowDurationMins ?? w.window_minutes);
  const reset = finite(w.resetsAt ?? w.resets_at);
  return { slot, mins, pct, resetsAt: reset != null ? reset * 1000 : null };
}
function windowBucket(w) {
  if (w.mins == null) return w.slot === 'primary' ? '5h' : '7d';   // the pre-9.0 reading, only when the vendor names no duration
  if (w.mins <= FIVE_HOUR_MAX_MINS) return '5h';
  if (w.mins >= WEEK_MIN_MINS) return '7d';
  return null;
}
function parseCodexRateLimits(result) {
  const rl = result && (result.rateLimits || result.rate_limits || result);
  if (!rl || typeof rl !== 'object' || !('primary' in rl || 'secondary' in rl || 'rateLimitReachedType' in rl || 'rate_limit_reached_type' in rl)) return null;
  const windows = [codexWindow('primary', rl.primary), codexWindow('secondary', rl.secondary)].filter(Boolean);
  let five = null;
  let week = null;
  for (const w of windows) {
    const b = windowBucket(w);
    if (b === '5h' && !five) five = w;
    else if (b === '7d' && !week) week = w;
  }
  const pct5h = five ? five.pct : null;
  const pct7d = week ? week.pct : null;
  const reachedType = rl.rateLimitReachedType ?? rl.rate_limit_reached_type ?? null;
  const full = windows.filter((w) => w.pct != null && w.pct >= 100);
  const reached = !!reachedType || !!(rl.spendControlReached ?? rl.spend_control_reached) || full.length > 0;
  let resetsAt = null;
  const cands = full.map((w) => w.resetsAt).filter((v) => v != null);
  if (reached && !cands.length) {
    const first = windows.find((w) => w.resetsAt != null);
    if (first) cands.push(first.resetsAt);
  }
  if (cands.length) resetsAt = Math.min(...cands);
  return { capped: reached, pct5h, pct7d, resetsAt, plan: rl.planType || rl.plan_type || null, reason: reachedType || null, windows };
}

function parseClaudeUsage(json) {
  if (!json || typeof json !== 'object' || !('five_hour' in json || 'seven_day' in json)) return null;
  const fh = json.five_hour || {};
  const sd = json.seven_day || {};
  const pct5h = Number.isFinite(fh.utilization) ? fh.utilization : null;
  const pct7d = Number.isFinite(sd.utilization) ? sd.utilization : null;
  const extra = !!(json.extra_usage && json.extra_usage.is_enabled && !json.extra_usage.spend_limit_reached);
  const locked = !!(fh.locked_reason || sd.locked_reason);
  const exceeded = Array.isArray(json.limits) && json.limits.some((l) => l && /exceed|block|over/i.test(String(l.severity || '')));
  const full = (pct5h != null && pct5h >= 100) || (pct7d != null && pct7d >= 100) || exceeded || locked;
  // A full window with extra usage switched on still answers (and bills).
  const capped = full && !extra;
  let resetsAt = null;
  const cands = [];
  if (pct5h != null && pct5h >= 100 && fh.resets_at) cands.push(Date.parse(fh.resets_at));
  if (pct7d != null && pct7d >= 100 && sd.resets_at) cands.push(Date.parse(sd.resets_at));
  if (full && !cands.length && fh.resets_at) cands.push(Date.parse(fh.resets_at));
  if (cands.length) resetsAt = Math.min(...cands.filter(Number.isFinite));
  return { capped, pct5h, pct7d, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, extraUsage: extra, plan: null };
}

// ── meters ────────────────────────────────────────────────────────────────
async function codexMeter(opts = {}) {
  let exe;
  try { exe = opts.resolveCodex ? opts.resolveCodex() : require('./runners/codex-cli').resolveCodex(); } catch {}
  const r = await require('./native-quota').read({ ...opts, exe, args:['app-server','--stdio'],
    method:'account/rateLimits/read', initialized:true,
    initialize:{clientInfo:{name:'mothership_quota',version:'1.0.0'},capabilities:{}} });
  if (r.error) return r;
  const parsed = parseCodexRateLimits(r.result);
  return parsed ? {...parsed, source:'codex-rate-limits'} : {error:'rateLimits: unexpected shape'};
}

async function claudeCreditsMeter() {
  let tok = null;
  try {
    const credPath = path.join(os.homedir(), '.claude-sub-credits', 'AppData', 'Roaming', 'Anthropic', 'credentials', 'default.json');
    const c = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    tok = c && c.access_token;
  } catch {}
  if (!tok) return { error: 'no Claude sub-credits OAuth token on disk' };
  try {
    const r = await fetch('https://api.anthropic.com/api/oauth/profile', {
      headers: { Authorization: `Bearer ${tok}`, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return { error: `profile HTTP ${r.status}` };
    const profile = await r.json();
    const org = profile && profile.organization;
    if (!org || org.billing_type !== 'prepaid') return { error: `expected prepaid org, got ${org?.billing_type || 'unknown'}` };
    if (org.has_extra_usage_enabled) return { error: 'extra card usage is enabled on prepaid org', extraUsage: true, capped: true };
    let spentUsd = 0;
    try {
      const usagePath = path.join(__dirname, '..', 'data', 'usage.jsonl');
      if (fs.existsSync(usagePath)) {
        for (const line of fs.readFileSync(usagePath, 'utf8').split('\n')) {
          if (!line.includes('"anthropiccredits"')) continue;
          const row = JSON.parse(line);
          if (row && row.provider === 'anthropiccredits' && Number.isFinite(Number(row.cost))) spentUsd += Number(row.cost);
        }
      }
    } catch {}
    // 2026-10-27: the ledger is NOT the balance. It summed $197 of "API-equivalent"
    // cost while the Console said $109.25 of the $200 grant was left, so it capped
    // a lane with half its money unspent. The prepaid org (auto-reload off, extra
    // usage off) stops by itself at zero: Anthropic answers "credit balance is too
    // low", which turn-errors classifies as a cap and walls the lane. The ledger
    // stays as information only, and no window number is invented (pct5h was a
    // fake 0, which read as a real meter and released the lane's walls).
    return { capped: false, pct5h: null, pct7d: null, resetsAt: null, extraUsage: false, spentUsd: Math.round(spentUsd * 100) / 100, plan: 'sub-api-credits (prepaid)', source: 'claude-oauth-profile' };
  } catch (e) { return { error: e.message }; }
}

// The Claude CLI (2.1.x) keeps its live login in %APPDATA%\Anthropic\
// credentials\default.json; ~/.claude/.credentials.json is the older store and
// can hold an expired token beside it (2026-10-27: the old token answered 401
// while the CLI itself was fine). Read the CLI's own store first.
function readClaudeOAuthTokens() {
  const out = [];
  try {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const c = JSON.parse(fs.readFileSync(path.join(appData, 'Anthropic', 'credentials', 'default.json'), 'utf8'));
    if (c && c.access_token) out.push({ tok: c.access_token, store: 'appdata' });
  } catch {}
  try {
    const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8'));
    const t = c && c.claudeAiOauth && c.claudeAiOauth.accessToken;
    if (t) out.push({ tok: t, store: 'legacy' });
  } catch {}
  return out;
}
// Anthropic answers the subscription usage read with 400 "Usage limits are not
// applicable to API organizations" when the login is a Console (prepaid API
// credits) org rather than a claude.ai subscription. That is not a meter
// hiccup: every turn on that login is metered money, so say so by name.
const API_ORG_REASON = 'Claude login is an API organization (prepaid API credits), not the Claude subscription: re-login to Claude Code with the subscription account';
function claudeUsageRefusal(status, body) {
  const msg = String((body && body.error && body.error.message) || (body && body.message) || '');
  if (status === 400 && /API organi[sz]ations?/i.test(msg)) return API_ORG_REASON;
  return null;
}

async function claudeMeter() {
  const toks = readClaudeOAuthTokens();
  if (!toks.length) return { error: 'no Claude OAuth token on disk' };
  let last = null;
  for (const { tok, store } of toks) {
    try {
      const r = await fetch('https://api.anthropic.com/api/oauth/usage', {
        headers: { Authorization: `Bearer ${tok}`, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      let body = null;
      try { body = await r.json(); } catch {}
      if (r.status === 401) { last = { error: `usage HTTP 401 (${store} token expired)` }; continue; }
      if (!r.ok) {
        const why = claudeUsageRefusal(r.status, body);
        return why ? { error: why, apiOrg: true, store } : { error: `usage HTTP ${r.status}` };
      }
      const parsed = parseClaudeUsage(body);
      return parsed ? { ...parsed, source: 'claude-oauth-usage', store } : { error: 'usage: unexpected shape' };
    } catch (e) { last = { error: e.message }; }
  }
  return last || { error: 'no Claude OAuth token on disk' };
}

// ── public ────────────────────────────────────────────────────────────────
// opts: { resolveCodex, resolveGrok, resolveAgy, resolveOc, models: {antigravity, opencode} }
async function check(provider, opts = {}) {
  if (inflight.has(provider)) return inflight.get(provider);
  const t0 = Date.now();
  const p = (async () => {
    let r;
    try {
      if (provider === 'codex') r = await codexMeter(opts);
      else if (provider === 'anthropic') r = await claudeMeter();
      else if (provider === 'anthropiccredits') r = await claudeCreditsMeter();
      else if (provider === 'grok') r = { ...(await require('./native-quota').grokUsage(opts)), source: 'grok-native-billing' };
      else if (provider === 'muse') r = { ...(await require('./native-quota').museUsage(opts)), source: 'muse-native-usage' };
      else if (provider === 'antigravity') r = { ...(await require('./agy-meter').readUsage({ ...opts, model: opts.models?.antigravity })), source: 'agy-native-usage' };
      else if (provider === 'opencode') r = { source:'unverified', error:'No zero-model quota reader established for the OpenCode free route' };
      else r = { error: 'no meter for this provider' };
    } catch (e) { r = { error: e.message }; }
    const out = {
      provider, capped: r.capped === true ? true : (r.capped === false ? false : null),
      pct5h: r.pct5h ?? null, pct7d: r.pct7d ?? null, resetsAt: r.resetsAt || null,
      // 9.0: the windows the vendor named (Codex only), so "no 5-hour window
      // on this plan" never reads as "unread" (lib/fleet/headroom.js).
      ...(Array.isArray(r.windows) ? { windows: r.windows } : {}),
      ...(r.windowsComplete === false ? { windowsComplete:false } : {}),
      ...('observedAt' in r ? { observedAt:r.observedAt } : {}),
      ...(r.quotaGroup ? {quotaGroup:r.quotaGroup,model:r.model} : {}),
      plan: r.plan || null, extraUsage: r.extraUsage ?? null, kind: r.kind || null,
      source: r.source || 'none', error: r.error || null, checkedAt: Date.now(), ms: Date.now() - t0,
    };
    last.set(provider, out);
    return out;
  })().finally(() => inflight.delete(provider));
  inflight.set(provider, p);
  return p;
}

// Demand-driven cache; failed reads back off too. Concurrent callers share work.
async function refresh(provider, opts = {}) {
  const cached = lastFor(provider);
  const age = Date.now() - (cached?.checkedAt || 0);
  if (cached && age >= 0 && age < (cached.error ? 60000 : 300000)) return cached;
  return check(provider, opts);
}
async function refreshAll(opts = {}) {
  await Promise.all(['anthropic','anthropiccredits','codex','antigravity','grok','muse','opencode'].map(p=>refresh(p,opts)));
  return snapshot();
}
function snapshot() { const o = {}; for (const [k, v] of last) o[k] = v; return o; }
function lastFor(provider) { return last.get(provider) || null; }
function hasMeter(provider) { return ['codex','anthropic','anthropiccredits','antigravity','grok','muse'].includes(provider); }

// A fresh subscription meter is required before an automatic Claude launch.
// An available executable is not evidence that extra usage cannot be billed.
function canUseClaudeSubscription(meter, now = Date.now()) {
  return !!(meter && !meter.error && Number.isFinite(meter.checkedAt)
    && now - meter.checkedAt <= 60000 && meter.checkedAt <= now + 5000
    && meter.extraUsage === false && meter.capped === false
    && [meter.pct5h, meter.pct7d].some(Number.isFinite)
    && ![meter.pct5h, meter.pct7d].some(v => Number.isFinite(v) && v >= 100));
}

module.exports = { check, snapshot, lastFor, hasMeter, canUseClaudeSubscription, parseCodexRateLimits, parseClaudeUsage, claudeUsageRefusal, API_ORG_REASON, refresh, refreshAll, _last: last };
