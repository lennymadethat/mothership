'use strict';
// What a finished turn's error string means for the failover chain.
// Kept out of bridge.js so the bounce rules can be tested without booting the hub.
//
// v1.9.28 (2026-09-23): the ledger showed helm changes that no cap justified —
// a 90 s quiet Grok tool call, a Codex websocket drop, a codex.exe that moved
// on self-update, a Claude exit(1). Every one of those walked the card to
// another brain. Now the classifier names the failure, and helmDecision()
// says what the bridge may do about it: a real usage cap walks; everything
// else retries on the SAME helm once, then paints a red bubble and stays put.

// A real usage wall — the login is capped. These are vendor sentences, not
// English words. "credit", "out of", "insufficient", "exhaust" on their own
// used to match ordinary prose and a one-off 402 and move the helm.
//   Codex : "You've hit your usage limit ... try again at 1:41 PM."
//   Claude: "You've hit your limit · resets 3pm", "Claude AI usage limit reached",
//           "spend limit", 429 / rate limit / overloaded, "credit balance is too low"
//   xAI   : 402 "usage balance exhausted" is NOT a cap (see isStaleBalanceError)
const QUOTA_RE = new RegExp([
  'hit your (usage )?limit',
  'reached your (usage |plan |spend |monthly )?limit',
  'usage limit( reached)?',
  'spend (limit|cap)',
  'quota( exceeded| exhausted| reached)?',
  'rate.?limit',
  '\\b429\\b',
  'overloaded',
  'too many requests',
  'limit reached',
  'monthly.{0,20}limit',
  'insufficient (credits?|quota|balance|funds)',
  'out of (credits?|quota|tokens|usage)',
  'credit balance (is )?too low',
  '(credits?|quota|usage) exhausted',
  'upgrade to continue',
].join('|'), 'i');

// xAI sometimes answers a live SuperGrok login with 402 "usage balance
// exhausted". The same login still answers in the terminal and on the next
// headless call. That string is not a dead account, so it must not park Grok.
function isStaleBalanceError(e) {
  return /usage balance exhausted/i.test(String(e || ''));
}

function isQuotaError(e) {
  const s = String(e || '');
  if (isStaleBalanceError(s)) return false;
  return QUOTA_RE.test(s);
}

// The CLI could not be started at all. Node reports ENOENT for BOTH a missing
// exe (the Codex app moves codex.exe into bin\<hash>\ on update) and a missing
// working folder. The runners now say which; either way it is the same helm's
// problem to fix, not a reason to change brains.
function isSpawnError(e) {
  return /ENOENT|failed to spawn|spawn failed|working folder missing|exe moved/i.test(String(e || ''));
}

// Runner/process died without a usable answer. Not a usage wall.
function isTransientRunnerError(e) {
  const s = String(e || '');
  if (isSpawnError(s)) return false;
  return /timeout waiting for response|print.?timeout|timed? ?out waiting|ETIMEDOUT|ECONNRESET|socket hang up|network (error|unreachable)|EAI_AGAIN|temporarily unavailable|exited \(\d+\)|killed|SIGTERM|EPIPE|ECONNABORTED|websocket closed|stream disconnected|before response\.completed|Reconnecting\.\.\./i.test(s);
}

function isContentFilterError(e) {
  return /content.?filter|output blocked by content|blocked by content filtering/i.test(String(e || ''));
}

// Claude Code rejected --model. The short names we invented (opus-5) land here.
function isBadModelError(e) {
  return /issue with the selected model|may not exist or you may not have access|unknown model|model not found|invalid model|model unavailable in current catalog/i.test(String(e || ''));
}

// Native --resume failed (stale/foreign session id after a bounce or provider
// switch). Same helm, drop the id, re-prime from the transcript.
function isResumeError(e) {
  return /session not found|unknown session|invalid session|no such session|could not (find|load|resume)|failed to (find|load|resume)|resume.*(fail|error|invalid)|conversation not found|not a valid session|unable to resume|session.*(expired|missing|gone)/i.test(String(e || ''));
}

// The vendor's own server or plan said no: a 5xx, "Unexpected server error",
// a model this login's plan does not allow. Nothing to retry on this brain;
// 2026-10-28 these ended the turn ("hard → fail") while other brains were
// free. Now they walk, and the brain is parked for a short while.
function isProviderDownError(e) {
  return /unexpected server error|internal server error|(500|502|503|504)|bad gateway|service unavailable|is not supported when using|not available (on|with) your (plan|account)/i.test(String(e || ''));
}

// Vendors name their own reset time. Believing it is what lets a walk skip a
// capped brain in a millisecond instead of re-testing it every 15 minutes.
//   Muse  : "Your usage window resets at 2026-11-02T00:00:00Z"
//   agy   : "Individual quota reached ... Resets in 82h58m41s."
//   Claude: "You will regain access on 2026-11-01 at 00:00 UTC."
//   Codex : "try again at Nov 1st, 2026 10:08 PM." (local time)
// Returns epoch ms in the future (at most 14 days), else null.
const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
function statedResetAt(error, now = Date.now()) {
  const s = String(error || '');
  const ok = (t) => (Number.isFinite(t) && t > now && t - now <= 14 * 86400e3 ? t : null);
  let m = s.match(/resets? in\s+(?:(\d+)\s*d\s*)?(?:(\d+)\s*h\s*)?(?:(\d+)\s*m(?!s)\s*)?(?:(\d+)\s*s)?/i);
  if (m && (m[1] || m[2] || m[3] || m[4])) {
    const r = ok(now + ((+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0)) * 1000);
    if (r) return r;
  }
  m = s.match(/(\d{4}-\d{2}-\d{2})\s+at\s+(\d{1,2}):(\d{2})\s*UTC/i);
  if (m) { const r = ok(Date.parse(`${m[1]}T${m[2].padStart(2, '0')}:${m[3]}:00Z`)); if (r) return r; }
  m = s.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?/);
  if (m) { const r = ok(Date.parse(m[1] + (m[2] || 'Z'))); if (r) return r; }
  m = s.match(/try again (?:at|on)\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?,?\s+(\d{1,2}):(\d{2})\s*([AP]M)?/i);
  if (m) {
    const mon = MONTHS.indexOf(m[1].toLowerCase());
    let h = +m[4] % 12; if (m[6] && /pm/i.test(m[6])) h += 12; if (!m[6]) h = +m[4];
    const y = m[3] ? +m[3] : new Date(now).getFullYear();
    if (mon >= 0) { const r = ok(new Date(y, mon, +m[2], h, +m[5]).getTime()); if (r) return r; }
  }
  return null;
}

function isFailoverError(e) {
  return isQuotaError(e) || isTransientRunnerError(e);
}

// One name per failure. Order matters: the specific sentences win over the
// generic ones (a Grok 402 also contains "exhausted"; a resume failure can
// contain "exited").
function classifyTurnError(e) {
  const s = String(e || '');
  if (!s) return 'ok';
  if (isStaleBalanceError(s)) return 'stale-balance';
  if (isContentFilterError(s)) return 'content-filter';
  if (isBadModelError(s)) return 'bad-model';
  if (isResumeError(s)) return 'resume';
  if (isQuotaError(s)) return 'cap';
  if (isProviderDownError(s)) return 'provider-down';
  if (isSpawnError(s)) return 'spawn';
  if (isTransientRunnerError(s)) return 'transient';
  return 'hard';
}

// How long an auto-chain should skip this brain after this error.
// A real usage cap is re-probed on a short timer. Nothing else is a wall.
function wallMsFor(error) {
  const e = String(error || '');
  if (isStaleBalanceError(e)) return 0;
  if (isQuotaError(e)) return 15 * 60 * 1000;
  if (isProviderDownError(e)) return 10 * 60 * 1000;
  return 0;
}

// What the bridge may do after a failed turn.
//   { action: 'walk' | 'retry' | 'fail', kind, wallMs, reason, clearModel?, dropResume? }
// - cap            → walk (any helm). This is the one thing failover is for.
// - stale-balance  → retry Grok once, then walk with NO wall.
// - transient      → home helm: retry once, then fail and STAY. Off-home
//                    (already in the chain): walk.
// - spawn          → retry once on the same helm (the runner re-resolves the
//                    exe / the bridge repairs the folder), then fail.
// - bad-model      → retry once on the account default, then walk.
// - provider-down  → walk (5xx, a model the plan refuses), 10-min wall.
// - content-filter → retry once with the chunked-edit prompt, then fail.
// - resume         → retry once with the native id dropped, then fail.
// - hard           → fail.
// `onHome` = the helm that failed is the card's chosen home. `retried` = this
// same kind already retried on this turn.
function helmDecision({ error, onHome, retried } = {}) {
  const kind = classifyTurnError(error);
  const wallMs = wallMsFor(error);
  const once = (extra) => (retried ? { action: 'fail', kind, wallMs: 0, reason: `${kind} again after a retry` }
    : { action: 'retry', kind, wallMs: 0, ...extra });
  switch (kind) {
    case 'ok': return { action: 'none', kind, wallMs: 0 };
    case 'cap': return { action: 'walk', kind, wallMs, reason: 'usage cap' };
    case 'stale-balance':
      return retried ? { action: 'walk', kind, wallMs: 0, reason: 'grok 402 twice' }
        : { action: 'retry', kind, wallMs: 0, reason: 'grok 402 once' };
    case 'transient':
      if (!onHome) return { action: 'walk', kind, wallMs: 0, reason: 'runner died off-home' };
      return once({ reason: 'runner died on home helm', dropResume: true });
    case 'spawn': return once({ reason: 'cli did not start', respawn: true });
    case 'bad-model': return retried ? { action: 'walk', kind, wallMs: 0, reason: 'model rejected twice' }
      : { action: 'retry', kind, wallMs: 0, reason: 'model id rejected', clearModel: true };
    case 'provider-down': return { action: 'walk', kind, wallMs, reason: 'vendor down or plan refused' };
    case 'content-filter': return once({ reason: 'content filter', chunked: true });
    case 'resume': return once({ reason: 'stale native session', dropResume: true });
    default: return { action: 'fail', kind, wallMs: 0, reason: 'hard error' };
  }
}

// Claude Code model ids. Short aliases (opus, sonnet, haiku, opus[1m]) are real.
// "opus-5" is not — the CLI's own flag is claude-opus-5, and every turn sent
// the short name failed with "may not exist". Probed 2026-09-23: claude-opus-5,
// claude-opus-5-5 and claude-fable-5-1 all answer on this login.
// v1.9.29: the floating CLI aliases are pinned to what they resolve to TODAY
// (probed headless 2026-09-23: opus → claude-opus-5-5, opus[1m] →
// claude-opus-5-5[1m], sonnet → claude-sonnet-5, haiku → claude-haiku-4-5,
// fable → claude-fable-5-1). A card that says "Opus" keeps meaning the same
// model next month, and the picker can show the id it actually runs.
const CLAUDE_MODEL_ALIAS = {
  'opus-5': 'claude-opus-5',
  'opus5': 'claude-opus-5',
  'opus-5-5': 'claude-opus-5-5',
  'opus-5.5': 'claude-opus-5-5',
  'fable-5': 'claude-fable-5',
  'fable-5-1': 'claude-fable-5-1',
  'fable-5.1': 'claude-fable-5-1',
  'sonnet-5': 'claude-sonnet-5',
  'opus': 'claude-opus-5-5',
  'opus[1m]': 'claude-opus-5-5',
  'sonnet': 'claude-sonnet-5',
  'sonnet[1m]': 'claude-sonnet-5',
  'haiku': 'claude-haiku-4-5',
  'fable': 'claude-fable-5-1',
};

function canonicalClaudeModel(model) {
  if (!model) return model;
  const raw = String(model).trim();
  return CLAUDE_MODEL_ALIAS[raw.toLowerCase()] || raw;
}

// First helm in `candidates` that is not the one that just failed, not already
// tried, and accepted. The failed helm must be in `tried` (or passed as
// `current`) or the chain walks back onto it — Codex wall → dead Grok → Codex.
function nextHelm(candidates, { current, tried, accept } = {}) {
  const seen = new Set();
  const blocked = new Set(tried || []);
  if (current) blocked.add(current);
  for (const p of candidates || []) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    if (blocked.has(p)) continue;
    if (accept && !accept(p)) continue;
    return p;
  }
  return null;
}

module.exports = {
  isQuotaError, isTransientRunnerError, isContentFilterError, isBadModelError, isSpawnError,
  isResumeError, isFailoverError, isStaleBalanceError, isProviderDownError, statedResetAt, classifyTurnError, helmDecision,
  wallMsFor, canonicalClaudeModel, nextHelm,
};
