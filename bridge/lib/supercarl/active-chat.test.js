'use strict';
// 2026-10-16, Lenny at the desk: "I'm in an active chat with Fieldagent, I don't
// need CARL confirming every response in this way." Between 10:29 and 11:44 PT
// the bridge sent a "✓ <session> finished" Telegram message after nearly every
// reply of the sessions he was chatting with (FIELDAGENT alone: six in 18 minutes).
// These tests replay that morning and pin the rule that replaced it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSupercarl } = require('./index');
const { modeOf } = require('./relevance');
const settingsLib = require('./settings');

const PE = (s) => `Done.\n\nIn plain English:\n\n\`\`\`\n${s}\n\`\`\`\n`;
const DEC = '```supercarl-decision\n{"proposedAction": "Order the antenna parts", "whyNeeded": "It spends money."}\n```';
const iso = (ms) => new Date(ms).toISOString();

function rig({ rows = {}, settings = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-active-'));
  if (settings) {
    fs.mkdirSync(path.join(dataDir, 'supercarl'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'supercarl', 'settings.json'), JSON.stringify(settings));
  }
  let now = Date.UTC(2026, 9, 16, 18, 20); // 11:20 PT
  const frames = [], tg = [], timers = [];
  const records = {};
  const sc = createSupercarl({
    dataDir, machine: 'testbox', now: () => now, log: () => {},
    send: (f) => frames.push(f),
    setTimer: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    brain: { status: () => ({ state: 'idle', enabled: true }), wake: async (w) => ({ ok: true, wakeId: w.wakeId }) },
    telegram: () => ({ notify: async (m) => { tg.push(m); return { ok: true }; } }),
    sendToCard: async () => ({ ok: true }),
    sayToCarl: async () => ({ ok: true }),
    lookupNative: async (id) => rows[id] || null,
    nativeRecord: (id) => records[id] || null,
    cardForSession: () => null,
    carlClientOf: (sid) => (String(sid).startsWith('tg') ? 'telegram' : 'phone'),
    tzOffsetMin: 420,
  });
  const run = async (ms) => {
    now += ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= now);
      if (!due.length) break;
      for (const t of due) { timers.splice(timers.indexOf(t), 1); await t.fn(); }
    }
  };
  // One exchange in a native terminal: his prompt, then the reply's Stop `secs` later.
  const exchange = async (sid, secs, reply, { peer = false } = {}) => {
    records[sid] = { ...(records[sid] || {}), lastPrompt: { at: iso(now), ...(peer ? { peer: true } : {}) } };
    await sc.onFleetEvent({ sessionId: sid, event: 'UserPromptSubmit', at: iso(now) });
    now += secs * 1000;
    records[sid].lastStop = { at: iso(now), text: reply };
    return sc.onFleetEvent({ sessionId: sid, event: 'Stop', at: iso(now) });
  };
  const notifies = () => frames.filter((f) => f.type === 'notify');
  return { sc, frames, tg, notifies, records, exchange, run, advance: (ms) => { now += ms; }, get now() { return now; }, cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true }) };
}

const FIELDAGENT = 'c2c583da-f9f7-4e8a-b5b7-b5c688952fdb';
const rowsOf = { [FIELDAGENT]: { owner: 'lenny', name: 'FIELDAGENT', cwd: 'C:/Users/operator/work-agent' }, 'bf21af02': { owner: 'lenny', name: 'lenny-ad' } };

test('the 2026-10-16 morning: rapid replies from an active Fieldagent chat produce ZERO notices and zero Telegram messages', async () => {
  const r = rig({ rows: rowsOf });
  // The real gaps from fleet-events/2026-10-16.jsonl (prompt → Stop, seconds; then his next prompt).
  const plan = [[16, 140], [102, 18], [4, 88], [7, 337], [25, 296], [91, 0]];
  const replies = ['Remote control is on.', 'The three lookups are still running.', 'The antenna and Smartsheet results are in.', 'The us3ops survey is in.', 'One lookup is still running.', 'All four lookups are in.'];
  for (let i = 0; i < plan.length; i++) {
    const res = await r.exchange(FIELDAGENT, plan[i][0], PE(replies[i]));
    assert.equal(res.notified, false, `reply ${i + 1}: ${res.reason}`);
    assert.match(res.reason, /you are in this conversation/);
    r.advance(plan[i][1] * 1000);
  }
  await r.run(60_000); // past the 25 s Telegram fallback wait
  assert.equal(r.notifies().length, 0, 'no finished notice at all');
  assert.equal(r.tg.length, 0, 'nothing on Telegram');
  r.cleanup();
});

test('Telegram follows the same rule: even with Telegram "always", an active chat sends nothing', async () => {
  const r = rig({ rows: rowsOf, settings: { telegram: 'always', chatMode: 'all' } });
  for (let i = 0; i < 5; i++) { await r.exchange('bf21af02', 30 + i * 20, PE(`Step ${i} done.`)); r.advance(60_000); }
  await r.run(60_000);
  assert.equal(r.notifies().length, 0);
  assert.equal(r.tg.length, 0);
  r.cleanup();
});

test('in an active chat, a decision, a permission prompt and a failure still reach him', async () => {
  const r = rig({ rows: rowsOf });
  const d = await r.exchange(FIELDAGENT, 12, `${PE('I found the parts.')}${DEC}`);
  assert.equal(d.notified, true, d.reason);
  assert.equal(r.notifies().at(-1).supercarl.kind, 'decision');
  r.records[FIELDAGENT].waiting = { type: 'permission_prompt', message: 'Claude needs your permission to use Bash' };
  const w = await r.sc.onFleetEvent({ sessionId: FIELDAGENT, event: 'Notification', type: 'permission_prompt' });
  assert.equal(w.notified, true, w.reason);
  r.records[FIELDAGENT].lastFailure = { text: 'API error 529' };
  const f = await r.sc.onFleetEvent({ sessionId: FIELDAGENT, event: 'StopFailure' });
  assert.equal(f.notified, true, f.reason);
  r.cleanup();
});

test('a "ready on your word" reply in a live chat is not pushed (it is in the chat he is reading)', async () => {
  const r = rig({ rows: rowsOf, settings: { chatMode: 'all' } });
  const res = await r.exchange('bf21af02', 40, 'Staged. Ready to ship to main on your word.');
  assert.equal(res.notified, false);
  assert.match(res.reason, /you are in this conversation/);
  r.cleanup();
});

test('long work while he is away: one notice per quiet period, only in "all" mode, never for a short turn', async () => {
  const r = rig({ rows: rowsOf, settings: { chatMode: 'all' } });
  // He asks, walks away; the turn runs 25 minutes.
  const long = await r.exchange('bf21af02', 25 * 60, PE('The ad render finished.'));
  assert.equal(long.notified, true, long.reason);
  assert.match(r.notifies()[0].title, /lenny-ad finished/);
  // CARL nudges it (a peer prompt, not Lenny); another long turn ends: same quiet period.
  const again = await r.exchange('bf21af02', 12 * 60, PE('The second render finished.'), { peer: true });
  assert.equal(again.notified, false);
  assert.match(again.reason, /already told you once while you were away/);
  // A short turn after he has been silent a while: not worth a notice.
  r.advance(30 * 60_000);
  const short = await r.exchange('bf21af02', 40, PE('Quick check done.'), { peer: true });
  assert.match(short.reason, /a short turn/);
  // He comes back, asks again, leaves; the next long finish is a new quiet period.
  const back = await r.exchange('bf21af02', 15 * 60, PE('The third render finished.'));
  assert.equal(back.notified, true, back.reason);
  assert.equal(r.notifies().length, 2);
  r.cleanup();
});

test('"only decisions and failures" is the default for sessions he chats with (Fieldagent included); workers stay "all"', async () => {
  const S = settingsLib.normalize({});
  assert.equal(S.chatMode, 'decisions');
  assert.equal(modeOf(S, { type: 'native', id: FIELDAGENT, name: 'FIELDAGENT' }), 'decisions');
  assert.equal(modeOf(S, { type: 'card', id: 'fieldagent', key: 'fieldagent', name: 'Fieldagent' }), 'decisions');
  assert.equal(modeOf(S, { type: 'card', id: 'fleet-a', key: 'fleet-a', worker: true }), 'all');
  assert.equal(modeOf(S, { type: 'carl', id: 'carl-wake' }), 'all');
  const r = rig({ rows: rowsOf });
  const res = await r.exchange(FIELDAGENT, 40 * 60, PE('All four lookups are in.'));
  assert.equal(res.notified, false);
  assert.match(res.reason, /only decisions and failures/);
  r.cleanup();
});

test('per-source mode: the inbox switch keys a native session by its name, survives a new terminal id, and can be undone', async () => {
  const r = rig({ rows: rowsOf });
  const d = await r.exchange(FIELDAGENT, 10, `${PE('Parts found.')}${DEC}`);
  const id = d.notice.id;
  assert.equal(d.notice ? r.sc.list().notices.find((n) => n.id === id).mode : null, 'decisions');
  const set = await r.sc.act({ noticeId: id, action: 'mode', mode: 'all' });
  assert.deepEqual([set.ok, set.modeKey, set.mode], [true, 'name:fieldagent', 'all']);
  assert.equal(r.sc.settingsGet().settings.modes['name:fieldagent'], 'all');
  assert.equal(modeOf(r.sc.settingsGet().settings, { type: 'native', id: 'new-terminal-id', name: 'FIELDAGENT' }), 'all');
  assert.equal((await r.sc.act({ noticeId: id, action: 'mode', mode: 'loud' })).ok, false);
  r.sc.settingsSet({ modes: { 'name:fieldagent': null } });
  assert.equal(r.sc.settingsGet().settings.modes['name:fieldagent'], undefined);
  r.cleanup();
});

test('a desk message to CARL (phone or Telegram) makes CARL a live conversation: his quick reply sends nothing', async () => {
  const r = rig();
  r.sc.onCarlFrame({ type: 'op.event', frame: 'op.done', saidIds: ['said-1'], text: 'Staged. Ready to ship to main on your word.', resultId: 'x1' });
  assert.equal(r.notifies().length, 0, 'phone desk exchange');
  r.advance(30 * 60_000);
  r.sc.onCarlFrame({ type: 'op.event', frame: 'op.done', saidIds: ['tg-1'], text: PE('Answered on Telegram.'), resultId: 'x2' });
  assert.equal(r.notifies().length, 0, 'Telegram exchange is answered in Telegram');
  assert.ok(r.sc._state().touched.carl >= r.now - 1000, 'a Telegram message is still a word from him');
  r.cleanup();
});

test('settings: new fields default, clamp and reject unknown modes', () => {
  const n = settingsLib.normalize({ activeMinutes: 999, longRunMinutes: -1, chatMode: 'loud', modes: { a: 'all', b: 'never', '': 'all' } });
  assert.deepEqual([n.activeMinutes, n.longRunMinutes, n.chatMode], [120, 0, 'decisions']);
  assert.deepEqual(n.modes, { a: 'all' });
  const d = settingsLib.normalize({});
  assert.deepEqual([d.activeMinutes, d.longRunMinutes, d.chatMode], [10, 3, 'decisions']);
  assert.deepEqual(settingsLib.applyPatch(n, { modes: { a: null, c: 'decisions' } }).modes, { c: 'decisions' });
});
