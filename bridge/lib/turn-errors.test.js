'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const te = require('./turn-errors');

// Every string below is verbatim from bridge/data/turns.jsonl (2026-09-18 → 23).
const CODEX_CAP = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 1:41 PM.';
const GROK_402 = 'grok error: Internal error: { "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted", "http_status": 402 }';
const STREAM = 'Reconnecting... 5/5 (stream disconnected before completion: websocket closed by server before response.completed)';
const OPUS = "There's an issue with the selected model (opus-5). It may not exist or you may not have access to it. Run --model to pick a different model.";
const CODEX_ENOENT = 'failed to spawn codex: spawn C:\\Users\\operator\\AppData\\Local\\OpenAI\\Codex\\bin\\cdef5aaf3e41ab53\\codex.exe ENOENT';
const CODEX_MOVED = 'codex: exe moved (self-update) — C:\\Users\\operator\\AppData\\Local\\OpenAI\\Codex\\bin\\cdef5aaf3e41ab53\\codex.exe is gone, re-resolving';
const CODEX_NOCWD = 'codex: working folder missing: C:\\Users\\operator\\Documents\\STAGE ANIMATION';
const CLAUDE_EXIT1 = 'claude exited (1) without result. ';
const GROK_KILLED = 'grok exited (1) without result. ';
const AGY_502 = 'agy: ERROR — API error (attempt 1): request failed (code 502): <!DOCTYPE html> <html lang=en>';
const CLAUDE_CAP = "You've hit your limit · resets 3pm (America/Chicago)";
const CLAUDE_CREDIT = 'Your credit balance is too low to access the Anthropic API.';

test('opus-5 is not a Claude Code model id', () => {
  assert.equal(te.canonicalClaudeModel('opus-5'), 'claude-opus-5');
  assert.equal(te.canonicalClaudeModel('OPUS-5'), 'claude-opus-5');
  assert.equal(te.canonicalClaudeModel('fable-5'), 'claude-fable-5');
  assert.equal(te.canonicalClaudeModel('fable-5-1'), 'claude-fable-5-1');
  assert.equal(te.canonicalClaudeModel('opus-5-5'), 'claude-opus-5-5');
  assert.equal(te.canonicalClaudeModel('claude-opus-5'), 'claude-opus-5');
  assert.equal(te.canonicalClaudeModel(''), '');
});

test('floating CLI aliases are pinned to what they resolve to today (probed 2026-09-23)', () => {
  // `opus` answered as claude-opus-5-5 — the picker used to label it "Opus 4.8".
  assert.equal(te.canonicalClaudeModel('opus'), 'claude-opus-5-5');
  assert.equal(te.canonicalClaudeModel('opus[1m]'), 'claude-opus-5-5');
  assert.equal(te.canonicalClaudeModel('sonnet'), 'claude-sonnet-5');
  assert.equal(te.canonicalClaudeModel('haiku'), 'claude-haiku-4-5');
  assert.equal(te.canonicalClaudeModel('fable'), 'claude-fable-5-1');
  // Explicit ids pass through untouched.
  assert.equal(te.canonicalClaudeModel('claude-opus-4-8'), 'claude-opus-4-8');
  assert.equal(te.canonicalClaudeModel('claude-haiku-4-5'), 'claude-haiku-4-5');
});

test('a usage cap is a vendor sentence, not an English word', () => {
  assert.equal(te.isQuotaError(CODEX_CAP), true);
  assert.equal(te.isQuotaError(CLAUDE_CAP), true);
  assert.equal(te.isQuotaError(CLAUDE_CREDIT), true);
  assert.equal(te.isQuotaError('429 Too Many Requests'), true);
  // Ordinary prose that used to move the helm.
  assert.equal(te.isQuotaError('I ran out of ideas for the credit-card form; the exhaust fan is insufficient.'), false);
  assert.equal(te.isQuotaError('Read the file out of the repo and give credit to the author.'), false);
  assert.equal(te.isQuotaError('Bash exited (1): git credential helper not found'), false);
  // xAI 402 is its own thing — not a cap.
  assert.equal(te.isQuotaError(GROK_402), false);
  assert.equal(te.isStaleBalanceError(GROK_402), true);
});

test('every ledger failure gets one name', () => {
  assert.equal(te.classifyTurnError(CODEX_CAP), 'cap');
  assert.equal(te.classifyTurnError(CLAUDE_CAP), 'cap');
  assert.equal(te.classifyTurnError(GROK_402), 'stale-balance');
  assert.equal(te.classifyTurnError(STREAM), 'transient');
  assert.equal(te.classifyTurnError(CLAUDE_EXIT1), 'transient');
  assert.equal(te.classifyTurnError(GROK_KILLED), 'transient');
  assert.equal(te.classifyTurnError(OPUS), 'bad-model');
  assert.equal(te.classifyTurnError(CODEX_ENOENT), 'spawn');
  assert.equal(te.classifyTurnError(CODEX_MOVED), 'spawn');
  assert.equal(te.classifyTurnError(CODEX_NOCWD), 'spawn');
  assert.equal(te.classifyTurnError(AGY_502), 'hard');
  assert.equal(te.classifyTurnError(''), 'ok');
  assert.equal(te.classifyTurnError(null), 'ok');
});

test('only a real cap is a wall; a Grok 402 and a dropped stream are not', () => {
  assert.equal(te.wallMsFor(CODEX_CAP), 15 * 60 * 1000);
  assert.equal(te.wallMsFor(CLAUDE_CAP), 15 * 60 * 1000);
  assert.equal(te.wallMsFor(GROK_402), 0);
  assert.equal(te.wallMsFor(STREAM), 0);
  assert.equal(te.wallMsFor(CODEX_ENOENT), 0);
  assert.equal(te.wallMsFor(OPUS), 0);
});

test('a manual helm with usage does not move: a hiccup on the home helm retries, then stays', () => {
  // Codex home, websocket drop after 5 reconnects.
  const first = te.helmDecision({ error: STREAM, onHome: true, retried: false });
  assert.equal(first.action, 'retry');
  assert.equal(first.kind, 'transient');
  const second = te.helmDecision({ error: STREAM, onHome: true, retried: true });
  assert.equal(second.action, 'fail'); // red bubble, same brain — never a walk
  // Claude home, exit(1) without a result.
  assert.equal(te.helmDecision({ error: CLAUDE_EXIT1, onHome: true, retried: false }).action, 'retry');
  assert.equal(te.helmDecision({ error: CLAUDE_EXIT1, onHome: true, retried: true }).action, 'fail');
  // Off-home the card is already in the chain: a dead runner walks on.
  assert.equal(te.helmDecision({ error: STREAM, onHome: false, retried: false }).action, 'walk');
});

test('a real cap walks, home or not, and only a cap arms a wall', () => {
  const home = te.helmDecision({ error: CODEX_CAP, onHome: true, retried: false });
  assert.equal(home.action, 'walk');
  assert.equal(home.wallMs, 15 * 60 * 1000);
  const away = te.helmDecision({ error: CODEX_CAP, onHome: false, retried: true });
  assert.equal(away.action, 'walk');
});

test('a Grok 402 retries once on the same login and does not wall Grok', () => {
  const first = te.helmDecision({ error: GROK_402, onHome: true, retried: false });
  assert.equal(first.action, 'retry');
  assert.equal(first.kind, 'stale-balance');
  assert.equal(first.wallMs, 0);
  const second = te.helmDecision({ error: GROK_402, onHome: true, retried: true });
  assert.equal(second.action, 'walk');
  assert.equal(second.wallMs, 0); // walks off, but the next card can still open on Grok
});

test('a missing codex.exe or working folder relaunches the same helm, never another brain', () => {
  for (const e of [CODEX_ENOENT, CODEX_MOVED, CODEX_NOCWD]) {
    const d = te.helmDecision({ error: e, onHome: true, retried: false });
    assert.equal(d.action, 'retry', e);
    assert.equal(d.kind, 'spawn', e);
    assert.equal(te.helmDecision({ error: e, onHome: false, retried: false }).action, 'retry', e);
    assert.equal(te.helmDecision({ error: e, onHome: true, retried: true }).action, 'fail', e);
  }
});

test('a rejected model id retries on the account default once, then walks (1.9.122)', () => {
  const d = te.helmDecision({ error: OPUS, onHome: true, retried: false });
  assert.equal(d.action, 'retry');
  assert.equal(d.clearModel, true);
  assert.equal(te.isFailoverError(OPUS), false);
  assert.equal(te.helmDecision({ error: OPUS, onHome: true, retried: true }).action, 'walk');
});

test('a Codex cap does not return to Codex: the chain skips the helm that failed and the walled one', () => {
  const chain = ['codex', 'grok', 'antigravity', 'opencode'];
  const alive = new Set(['codex', 'grok', 'antigravity', 'opencode']);
  const walled = new Map();
  const wall = (p, err) => walled.set(p, Date.now() + te.wallMsFor(err));
  const isWalled = (p) => (walled.get(p) || 0) > Date.now();
  const accept = (p) => alive.has(p) && !isWalled(p);
  // 01:38Z Codex cap on the card's home.
  const tried = ['codex'];
  wall('codex', CODEX_CAP);
  assert.equal(te.nextHelm(chain, { current: 'codex', tried, accept }), 'grok');
  // 01:51Z the Grok turn dies (was a watchdog kill). Codex capped 13 min ago — still walled.
  tried.push('grok');
  assert.equal(te.nextHelm(chain, { current: 'grok', tried, accept }), 'antigravity');
  // A fresh card, no tried list, while the Codex wall stands: it must not open on Codex.
  assert.equal(te.nextHelm(chain, { tried: [], accept }), 'grok');
  // A Grok 402 arms NO wall, so Grok is still a candidate for the next card.
  wall('grok', GROK_402);
  assert.equal(isWalled('grok'), false);
});

// 1.9.122 (2026-10-28): every vendor's own reset sentence, verbatim from bridge.log.
test('statedResetAt reads each vendor reset sentence', () => {
  const now = Date.parse('2026-10-28T16:00:00Z');
  const at = (e) => { const t = te.statedResetAt(e, now); return t && new Date(t).toISOString(); };
  assert.equal(at('API error 429: Subscription quota exhausted. Your usage window resets at 2026-11-02T00:00:00Z'), '2026-11-02T00:00:00.000Z');
  assert.equal(at('agy: ERROR — Individual quota reached. Resets in 82h58m41s.'), '2026-11-01T02:58:41.000Z');
  assert.equal(at('API Error: 400 You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.'), '2026-11-01T00:00:00.000Z');
  assert.ok(at("You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 1st, 2026 10:08 PM."));
  assert.equal(at('You have hit your limit'), null);
  assert.equal(at('resets at 2020-01-01T00:00:00Z'), null, 'a past time is not a wall');
  assert.equal(at('resets at 2027-06-01T00:00:00Z'), null, 'more than 14 days out is not believed');
});
test('a vendor 5xx or a model the plan refuses walks instead of failing', () => {
  for (const e of ['Unexpected server error. Check server logs for details.', "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account."]) {
    const d = te.helmDecision({ error: e, onHome: true });
    assert.equal(d.kind, 'provider-down'); assert.equal(d.action, 'walk'); assert.ok(d.wallMs > 0);
  }
});
test('a model rejected twice walks', () => {
  const e = 'There is an issue with the selected model';
  assert.equal(te.helmDecision({ error: e, onHome: true }).action, 'retry');
  assert.equal(te.helmDecision({ error: e, onHome: true, retried: true }).action, 'walk');
});
