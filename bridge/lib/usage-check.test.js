'use strict';
// A cap is a METER reading, not an error string. Fixtures are the real
// payloads Workstation got on 2026-09-23.
const test = require('node:test');
const assert = require('node:assert/strict');
const uc = require('./usage-check');

test('automatic Claude subscription launch requires a fresh, non-billable allowance', () => {
  const now = Date.now(), good = { checkedAt: now, extraUsage: false, capped: false, pct5h: 30, pct7d: 40 };
  assert.equal(uc.canUseClaudeSubscription(good, now), true);
  for (const patch of [{error:'unread'}, {checkedAt:now-60001}, {checkedAt:now+5001},
    {extraUsage:true}, {extraUsage:null}, {capped:null}, {capped:true}, {pct7d:100}, {pct5h:null,pct7d:null}]) {
    assert.equal(uc.canUseClaudeSubscription({...good,...patch},now),false);
  }
  assert.equal(uc.canUseClaudeSubscription(null,now),false);
});

const CODEX_LIVE = {
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex', primary: { usedPercent: 26, windowDurationMins: 300, resetsAt: 1790183163 },
    secondary: { usedPercent: 28, windowDurationMins: 10080, resetsAt: 1790731510 },
    credits: { hasCredits: false, unlimited: false, balance: '0' }, spendControlReached: false, planType: 'plus', rateLimitReachedType: null,
  },
};
const CLAUDE_LIVE = {
  five_hour: { utilization: 37.0, resets_at: '2026-09-23T18:00:00.396203+00:00', locked_reason: null },
  seven_day: { utilization: 10.0, resets_at: '2026-09-30T13:00:00.396224+00:00', locked_reason: null },
  extra_usage: { is_enabled: false, user_disabled: true, spend_limit_reached: false },
  limits: [{ kind: 'session', group: 'session', percent: 37, severity: 'normal' }],
};

test('Codex at 26% / 28% is not capped, and the plan is read, not guessed', () => {
  const r = uc.parseCodexRateLimits(CODEX_LIVE);
  assert.equal(r.capped, false);
  assert.equal(r.pct5h, 26);
  assert.equal(r.pct7d, 28);
  assert.equal(r.plan, 'plus');
  assert.equal(r.resetsAt, null);
});

test('Codex is capped when the vendor says so, and the wall ends at the vendor reset', () => {
  const full = JSON.parse(JSON.stringify(CODEX_LIVE));
  full.rateLimits.primary.usedPercent = 100;
  full.rateLimits.rateLimitReachedType = 'primary';
  const r = uc.parseCodexRateLimits(full);
  assert.equal(r.capped, true);
  assert.equal(r.resetsAt, 1790183163 * 1000);
  assert.equal(r.reason, 'primary');
  // Weekly window gone with a fresh 5h window: the earlier reset of a FULL window wins.
  const weekly = JSON.parse(JSON.stringify(CODEX_LIVE));
  weekly.rateLimits.secondary.usedPercent = 100;
  assert.equal(uc.parseCodexRateLimits(weekly).capped, true);
  assert.equal(uc.parseCodexRateLimits(weekly).resetsAt, 1790731510 * 1000);
  assert.equal(uc.parseCodexRateLimits({ nonsense: true }), null);
});

// Slice 9.0: Lenny's plan (prolite) has ONE weekly window, in the primary slot.
// The app-server's camelCase reply and Codex's own session file (token_count
// .rate_limits, snake_case — the shape measured on disk 2026-10-09) must both
// read as "7d 6 %, no 5-hour window", never "5h 6 %".
const CODEX_WEEKLY_ONLY = {
  rateLimits: {
    limitId: 'codex', primary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: 1791956157 }, secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: '0' }, spendControlReached: null, planType: 'prolite', rateLimitReachedType: null,
  },
};
const CODEX_SESSION_FILE_ROW = {
  limit_id: 'codex', limit_name: null, primary: { used_percent: 6.0, window_minutes: 10080, resets_at: 1791956157 }, secondary: null,
  credits: { has_credits: false, unlimited: false, balance: '0' }, individual_limit: null, spend_control_reached: null, plan_type: 'prolite', rate_limit_reached_type: null,
};

test('9.0: a single weekly window fills pct7d and leaves pct5h null — app-server camelCase and the session file\'s snake_case alike', () => {
  for (const [name, payload] of [['app-server', CODEX_WEEKLY_ONLY], ['session file', CODEX_SESSION_FILE_ROW]]) {
    const r = uc.parseCodexRateLimits(payload);
    assert.equal(r.pct5h, null, `${name}: no 5-hour window on this plan`);
    assert.equal(r.pct7d, 6, `${name}: the week's 6 % is the 7-day figure`);
    assert.equal(r.capped, false, name);
    assert.equal(r.resetsAt, null, `${name}: a reset only matters once a window is full`);
    assert.equal(r.plan, 'prolite', name);
    assert.deepEqual(r.windows, [{ slot: 'primary', mins: 10080, pct: 6, resetsAt: 1791956157 * 1000 }], name);
  }
  // At its cap the weekly window is the wall, and its reset is the vendor's.
  const full = JSON.parse(JSON.stringify(CODEX_WEEKLY_ONLY));
  full.rateLimits.primary.usedPercent = 100;
  full.rateLimits.rateLimitReachedType = 'primary';
  const c = uc.parseCodexRateLimits(full);
  assert.deepEqual([c.capped, c.pct5h, c.pct7d, c.resetsAt, c.reason], [true, null, 100, 1791956157 * 1000, 'primary']);
});

test('9.0: windows are filed by duration, not slot — a weekly primary with a 5-hour secondary reads the right way round; no duration keeps the slot reading', () => {
  const swapped = { primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 2 }, secondary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1 } };
  const r = uc.parseCodexRateLimits(swapped);
  assert.deepEqual([r.pct5h, r.pct7d], [12, 40]);
  // The pre-9.0 payload shape (no windowDurationMins): primary = 5 h, secondary = 7 d, as before.
  const legacy = uc.parseCodexRateLimits({ primary: { usedPercent: 26, resetsAt: 5 }, secondary: { usedPercent: 28, resetsAt: 6 } });
  assert.deepEqual([legacy.pct5h, legacy.pct7d, legacy.capped], [26, 28, false]);
  // A window between the two (a daily one) is neither figure, but it still caps.
  const daily = uc.parseCodexRateLimits({ primary: { usedPercent: 100, windowDurationMins: 1440, resetsAt: 7 }, secondary: null });
  assert.deepEqual([daily.pct5h, daily.pct7d, daily.capped, daily.resetsAt], [null, null, true, 7000]);
});

test('Claude at 37% / 10% with extra usage off is not capped', () => {
  const r = uc.parseClaudeUsage(CLAUDE_LIVE);
  assert.equal(r.capped, false);
  assert.equal(r.pct5h, 37);
  assert.equal(r.pct7d, 10);
  assert.equal(r.extraUsage, false);
  assert.equal(r.resetsAt, null);
});

test('a full Claude window is a cap only while extra usage is off', () => {
  const full = JSON.parse(JSON.stringify(CLAUDE_LIVE));
  full.five_hour.utilization = 100;
  const r = uc.parseClaudeUsage(full);
  assert.equal(r.capped, true);
  assert.equal(r.resetsAt, Date.parse('2026-09-23T18:00:00.396203+00:00'));
  // Extra usage ON: the same window still answers (and bills) — not a wall.
  full.extra_usage.is_enabled = true;
  assert.equal(uc.parseClaudeUsage(full).capped, false);
  assert.equal(uc.parseClaudeUsage(full).extraUsage, true);
  assert.equal(uc.parseClaudeUsage({}), null);
});

test('OpenCode unknown never launches a model probe; native readers are registered', async () => {
  const r = await uc.check('opencode');
  assert.equal(r.capped,null); assert.equal(r.source,'unverified'); assert.match(r.error,/zero-model/);
  for(const p of ['grok','muse','antigravity','codex','anthropic']) assert.equal(uc.hasMeter(p),true);
  assert.equal(uc.hasMeter('opencode'),false);
});
test('refresh reuses recent success and failed attempts without invoking a reader', async () => {
  for(const error of [null,'no observation']) {
    const cached={provider:'muse',checkedAt:Date.now(),error,pct5h:null,pct7d:null};
    uc._last.set('muse',cached);
    assert.equal(await uc.refresh('muse',{resolveMuse:()=>{throw Error('must not launch')}}),cached);
  }
  uc._last.delete('muse');
});

test('a Console (prepaid API) login is named as such, not read as a meter hiccup', () => {
  const body = { type: 'error', error: { type: 'invalid_request_error', message: 'Usage limits are not applicable to API organizations' } };
  assert.equal(uc.claudeUsageRefusal(400, body), uc.API_ORG_REASON);
  assert.match(uc.API_ORG_REASON, /prepaid API credits/);
  assert.equal(uc.claudeUsageRefusal(400, { error: { message: 'something else' } }), null);
  assert.equal(uc.claudeUsageRefusal(500, body), null);
  // The gate stays shut on that reading: an error is never a fresh allowance.
  assert.equal(uc.canUseClaudeSubscription({ error: uc.API_ORG_REASON, apiOrg: true, checkedAt: Date.now() }), false);
});
