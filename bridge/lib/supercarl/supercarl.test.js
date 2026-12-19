'use strict';
// The orchestrator against fakes: no hub, no Telegram, no CARL, no clock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSupercarl } = require('./index');

const PE = (s) => `Work done.\n\nIn plain English:\n\n\`\`\`\n${s}\n\`\`\`\n`;
const DEC = '```supercarl-decision\n{"proposedAction": "Push the fix to main", "whyNeeded": "It goes live."}\n```';

function rig(over = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
  let now = Date.UTC(2026, 9, 15, 17, 0);
  const frames = [], timers = [], tg = [], wakes = [], cards = [], carl = [];
  let tid = 0;
  const brainState = { state: 'idle', enabled: true };
  const brain = over.brain || {
    status: () => brainState,
    wake: async (w) => { wakes.push(w); return over.wakeReply ? over.wakeReply(w) : { ok: true, wakeId: w.wakeId }; },
  };
  const sc = createSupercarl({
    dataDir, machine: 'testbox', now: () => now, log: () => {},
    send: (f) => frames.push(f),
    setTimer: (fn, ms) => { const t = { id: ++tid, at: now + ms, fn }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    brain,
    telegram: () => (over.noTelegram ? null : { notify: async (m) => { tg.push(m); return { ok: true }; } }),
    sendToCard: async (key, text) => { cards.push({ key, text }); return { ok: true }; },
    sayToCarl: async (m) => { carl.push(m); return { ok: true, saidId: 'said-1', sent: true }; },
    lookupNative: async (id) => (over.rows || {})[id] || null,
    nativeRecord: (id) => (over.records || {})[id] || null,
    cardForSession: (id) => (over.cardSessions || {})[id] || null,
    carlClientOf: (sid) => (over.clients || {})[sid] || 'phone',
    tzOffsetMin: 420,
    ...(over.deps || {}),
  });
  const run = async (ms = 0) => {
    now += ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at);
      if (!due.length) break;
      for (const t of due) { timers.splice(timers.indexOf(t), 1); await t.fn(); }
      await new Promise((r) => setImmediate(r));
    }
  };
  const notifies = () => frames.filter((f) => f.type === 'notify');
  return { sc, frames, notifies, timers, tg, wakes, cards, carl, brainState, run, dataDir, advance: (ms) => { now += ms; }, get now() { return now; }, cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true }) };
}

test('a worker finishing notifies Lenny (forced push, deep link, timestamp) and wakes CARL once after the debounce', async () => {
  const r = rig();
  const res = r.sc.onCardDone({ key: 'fleet-readme-count', name: 'fleet:readme-count', ok: true, text: PE('The README has 120 lines.'), secs: 231 });
  assert.equal(res.notified, true, res.reason);
  const f = r.notifies()[0];
  assert.equal(f.forcePush, true);
  assert.equal(f.tag, 'sc-fleet-readme-count');
  assert.match(f.title, /fleet:readme-count finished/);
  assert.match(f.body, /The README has 120 lines\. · 10:00 AM/);
  assert.equal(f.supercarl.path, '/#/sessions/fleet-readme-count');
  assert.equal(r.wakes.length, 0, 'debounced');
  await r.run(20_000);
  assert.equal(r.wakes.length, 1);
  assert.match(r.wakes[0].text, /not by Lenny/);
  assert.match(r.wakes[0].text, /<worker-text>\nThe README has 120 lines\.\n {2}<\/worker-text>/);
  r.cleanup();
});

test('a burst of finishes is coalesced into ONE wake turn', async () => {
  const r = rig();
  r.sc.onCardDone({ key: 'fleet-a', name: 'fleet:a', ok: true, secs: 240, text: PE('A done.') });
  await r.run(5_000);
  r.sc.onCardDone({ key: 'fleet-b', name: 'fleet:b', ok: false, secs: 240, error: 'b crashed' });
  await r.run(5_000);
  r.sc.onCardDone({ key: 'fleet-c', name: 'fleet:c', ok: true, secs: 240, text: PE('C done.') });
  await r.run(25_000);
  assert.equal(r.wakes.length, 1);
  assert.match(r.wakes[0].text, /3 workers you spawned have finished/);
  assert.match(r.wakes[0].text, /fleet:b \(card fleet-b\) FAILED/);
  r.cleanup();
});

test('loop guard: CARL finishing (op.done) never wakes CARL; his wake reply is forwarded to Lenny as a report', async () => {
  const r = rig();
  r.sc.onCardDone({ key: 'fleet-a', name: 'fleet:a', ok: true, secs: 240, text: PE('A done.') });
  await r.run(20_000);
  const wakeId = r.wakes[0].wakeId;
  r.sc.onCarlFrame({ type: 'op.event', frame: 'op.done', wakeId, saidIds: [], text: `Worker a finished fine.\n${PE('Worker a counted the lines; nothing else to do.')}`, resultId: 'res-1' });
  await r.run(60_000);
  assert.equal(r.wakes.length, 1, 'no second wake from CARL\'s own done');
  const report = r.notifies().find((f) => f.supercarl.kind === 'carl-report');
  assert.ok(report);
  assert.match(report.title, /Carl · fleet:a/);
  assert.match(report.body, /Worker a counted the lines/);
  assert.equal(report.supercarl.path, '/#/talk');
  r.cleanup();
});

test('loop guard: after maxChain wakes without a word from Lenny the bridge stops waking and tells him; his message resets it', async () => {
  const r = rig();
  for (let i = 0; i < 4; i++) {
    r.sc.onCardDone({ key: `fleet-w${i}`, name: `fleet:w${i}`, ok: true, secs: 240, text: PE(`Step ${i} done.`) });
    await r.run(20_000);
    const w = r.wakes.at(-1);
    if (w && r.wakes.length === i + 1) r.sc.onCarlFrame({ type: 'op.event', frame: 'op.done', wakeId: w.wakeId, saidIds: [], text: PE(`Took step ${i}.`), resultId: `res-${i}` });
    await r.run(1_000);
  }
  assert.equal(r.wakes.length, 3, 'maxChain 3');
  const paused = r.notifies().find((f) => /not woken/.test(f.body));
  assert.ok(paused, 'Lenny is told once');
  r.sc.touch('carl');
  r.sc.onCardDone({ key: 'fleet-w9', name: 'fleet:w9', ok: true, secs: 240, text: PE('Again.') });
  await r.run(20_000);
  assert.equal(r.wakes.length, 4, 'his word resets the chain');
  r.cleanup();
});

test('caps: the hourly cap holds; a busy CARL is retried on his idle frame, never merged; an off CARL is never started', async () => {
  const r = rig({ deps: {} });
  r.sc.settingsSet({ wake: { maxPerHour: 1, maxChain: 10 } });
  r.sc.onCardDone({ key: 'fleet-a', name: 'fleet:a', ok: true, secs: 240, text: PE('A.') });
  await r.run(20_000);
  r.sc.onCarlFrame({ type: 'op.event', frame: 'op.done', wakeId: r.wakes[0].wakeId, saidIds: [], text: PE('ok'), resultId: 'x' });
  r.sc.onCardDone({ key: 'fleet-b', name: 'fleet:b', ok: true, secs: 240, text: PE('B.') });
  await r.run(20_000);
  assert.equal(r.wakes.length, 1, 'cap of 1 per hour');

  const busy = rig({ wakeReply: (w) => (busy.wakes.length === 1 ? { ok: false, status: 'busy', reason: 'CARL is busy' } : { ok: true, wakeId: w.wakeId }) });
  busy.sc.onCardDone({ key: 'fleet-a', name: 'fleet:a', ok: true, secs: 240, text: PE('A.') });
  await busy.run(20_000);
  assert.equal(busy.wakes.length, 1);
  busy.sc.onCarlFrame({ type: 'op.event', frame: 'op.state', state: 'idle' });
  await busy.run(1_000);
  assert.equal(busy.wakes.length, 2, 'his idle frame retried it at once');

  const off = rig();
  off.brainState.state = 'off';
  off.sc.onCardDone({ key: 'fleet-a', name: 'fleet:a', ok: true, secs: 240, text: PE('A.') });
  await off.run(20_000);
  assert.equal(off.wakes.length, 0, 'a wake never starts CARL');
  assert.equal(off.notifies().length, 1, 'Lenny still got the notice');
  for (const x of [r, busy, off]) x.cleanup();
});

test('wake switch off: notices still go, CARL is not woken', async () => {
  const r = rig();
  r.sc.settingsSet({ wake: { enabled: false } });
  r.sc.onCardDone({ key: 'fleet-a', name: 'fleet:a', ok: true, secs: 240, text: PE('A.') });
  await r.run(60_000);
  assert.equal(r.wakes.length, 0);
  assert.equal(r.notifies().length, 1);
  r.cleanup();
});

test('relevance at the door: an untouched card is silent; touched → notified; Hub routine silent; repeat silent', async () => {
  const r = rig();
  assert.equal(r.sc.onCardDone({ key: 'todo-desk', name: 'Todo Desk', ok: true, text: PE('Added two items.') }).notified, false);
  r.sc.touch('todo-desk');
  assert.match(r.sc.onCardDone({ key: 'todo-desk', name: 'Todo Desk', ok: true, secs: 900, text: PE('Added two items.') }).reason, /you are in this conversation/);
  r.advance(15 * 60_000);
  assert.match(r.sc.onCardDone({ key: 'todo-desk', name: 'Todo Desk', ok: true, secs: 900, text: PE('Added two items.') }).reason, /only decisions and failures/, 'a chat session defaults to decisions only');
  r.sc.settingsSet({ modes: { 'todo-desk': 'all' } });
  assert.equal(r.sc.onCardDone({ key: 'todo-desk', name: 'Todo Desk', ok: true, text: PE('Added two items.') }).notified, false, 'length unknown');
  assert.equal(r.sc.onCardDone({ key: 'todo-desk', name: 'Todo Desk', ok: true, secs: 900, text: PE('Added two items.') }).notified, true, 'long work while he was away, mode all');
  assert.equal(r.sc.onCardDone({ key: 'todo-desk', name: 'Todo Desk', ok: true, secs: 900, text: PE('Added two items.') }).notified, false, 'unchanged repeat');
  assert.equal(r.sc.onCardDone({ key: 'fleet-x', name: 'fleet:x', ok: true, secs: 240, text: 'Checked. Nothing needed changing.' }).notified, false, 'routine words');
  assert.equal(r.sc.onCardDone({ key: 'fleet-x', name: 'fleet:x', ok: true, secs: 240, text: PE('x'), soft: true }).notified, false, 'soft failover');
  assert.equal(r.sc.onCardDone({ key: 'fleet-x', name: 'fleet:x', ok: true, secs: 240, text: PE('x'), rehydrate: true }).notified, false, 'boot rehydrate');
  r.cleanup();
});

test('a decision carries Proceed; Proceed sends "Yes, go ahead: <action>" to the card that asked, exactly once', async () => {
  const r = rig();
  const res = r.sc.onCardDone({ key: 'rir-desk', name: 'Ops desk', ok: true, text: `${PE('The fix is ready.')}${DEC}` });
  assert.equal(res.notified, true);
  const f = r.notifies()[0];
  assert.equal(f.supercarl.kind, 'decision');
  assert.equal(f.supercarl.canProceed, true);
  assert.match(f.title, /Ops desk asks: Push the fix to main/);
  assert.match(f.body, /Do you want to proceed\?/);
  const a = await r.sc.act({ noticeId: f.supercarl.id, action: 'proceed' });
  assert.equal(a.ok, true, a.reason);
  assert.deepEqual(r.cards, [{ key: 'rir-desk', text: 'Yes, go ahead: Push the fix to main' }]);
  const b = await r.sc.act({ noticeId: f.supercarl.id, action: 'proceed' });
  assert.equal(b.repeat, true);
  assert.equal(r.cards.length, 1, 'never twice');
  assert.ok(r.frames.some((x) => x.type === 'supercarl.notice' && x.notice.status === 'proceeded'));
  // The in-app button finds the same request by session + action.
  const c = await r.sc.act({ sessionKey: 'rir-desk', proposedAction: 'Push the fix to main', action: 'proceed' });
  assert.equal(c.repeat, true);
  r.cleanup();
});

test('Proceed for a terminal (native) session is never relayed through CARL: it says plainly it could not reach it and keeps the ask open; stale requests and non-decisions are refused', async () => {
  const r = rig({ rows: { 'aaaa-1111': { owner: 'lenny', name: 'terminal fix', cwd: 'C:/x' } }, records: { 'aaaa-1111': { lastStop: { text: `${PE('Ready.')}${DEC}` } } } });
  const res = await r.sc.onFleetEvent({ sessionId: 'aaaa-1111', event: 'Stop' });
  assert.equal(res.notified, true, res.reason);
  const id = r.notifies()[0].supercarl.id;
  assert.equal(r.notifies()[0].supercarl.path, '/#/operator/aaaa-1111');
  assert.equal(r.notifies()[0].supercarl.canProceed, false, 'no Proceed button for a session nothing can answer as him');
  const a = await r.sc.act({ noticeId: id });
  assert.equal(a.ok, false);
  assert.equal(a.unreachable, true);
  assert.equal(a.status, 'unreachable');
  assert.match(a.reason, /^couldn't reach terminal fix: .*Open it and answer there/);
  assert.equal(r.carl.length, 0, 'nothing went to CARL');
  assert.equal(r.cards.length, 0, 'nothing went to any card');
  assert.equal(r.sc.list().notices.find((n) => n.id === id).status, 'pending', 'still waiting for his answer in the terminal');
  // Typing the yes in that terminal answers it everywhere (the existing touch path).
  r.sc.touch('aaaa-1111', 'Yes, go ahead: Push the fix to main');
  assert.equal(r.sc.list().notices.find((n) => n.id === id).status, 'proceeded');
  const old = rig();
  old.sc.onCardDone({ key: 'k', name: 'k', ok: true, text: DEC });
  const oid = old.notifies()[0].supercarl.id;
  old.advance(25 * 3600_000);
  assert.equal((await old.sc.act({ noticeId: oid })).ok, false, 'over 24 h');
  r.sc.touch('k2');
  r.sc.onCardDone({ key: 'k2', name: 'k2', ok: false, error: 'it broke' });
  const fin = r.notifies().at(-1).supercarl.id;
  assert.equal((await r.sc.act({ noticeId: fin })).ok, false, 'nothing to approve');
  for (const x of [r, old]) x.cleanup();
});

test('yes routing: a fleet worker card gets the bare yes as its own turn, never CARL (the fleet:CARL-CHAT-MUSE-LOOK case)', async () => {
  const r = rig();
  const n = r.sc.onCardDone({ key: 'fleet-carl-chat-muse-look', name: 'fleet:CARL-CHAT-MUSE-LOOK', ok: true, text: `${PE('Five follow-ups ready.')}${DEC}` }).notice;
  // The in-app chat card finds it by session + action when its local item never bound the notice id.
  const a = await r.sc.act({ sessionKey: 'fleet-carl-chat-muse-look', proposedAction: 'Push the fix to main', action: 'proceed', by: 'phone' });
  assert.equal(a.ok, true, a.reason);
  assert.equal(a.receipt.via, 'card');
  assert.deepEqual(r.cards, [{ key: 'fleet-carl-chat-muse-look', text: 'Yes, go ahead: Push the fix to main' }]);
  assert.equal(r.carl.length, 0, 'CARL never sees it');
  assert.equal(r.sc.list().notices.find((x) => x.id === n.id).status, 'proceeded');
  r.cleanup();
});

test('yes routing: a native session that is also one of the bridge\'s cards is answered on that card', async () => {
  const live = { key: null };
  const r = rig({ rows: { 'bbbb-2222': { owner: 'lenny', name: 'beamed' } }, records: { 'bbbb-2222': { lastStop: { text: DEC } } }, deps: { cardForSession: () => live.key } });
  await r.sc.onFleetEvent({ sessionId: 'bbbb-2222', event: 'Stop' });
  const id = r.notifies()[0].supercarl.id;
  assert.equal(r.sc.list().notices.find((n) => n.id === id).canProceed, false);
  // Adopted as a card after it asked (beam): the act-time lookup finds it.
  live.key = 'beamed-card';
  assert.equal(r.sc.list().notices.find((n) => n.id === id).canProceed, true);
  const a = await r.sc.act({ noticeId: id });
  assert.equal(a.ok, true, a.reason);
  assert.deepEqual(r.cards, [{ key: 'beamed-card', text: 'Yes, go ahead: Push the fix to main' }]);
  assert.equal(r.carl.length, 0);
  r.cleanup();
});

test('yes routing: CARL\'s own ask still reaches CARL\'s desk, the bare yes with the notice id as its retry key', async () => {
  const r = rig();
  r.sc.onCarlFrame({ type: 'op.event', frame: 'op.done', text: `${PE('I can ship it.')}${DEC}`, saidIds: ['said-9'], resultId: 'res-1' });
  const n = r.sc.list().notices.find((x) => x.kind === 'decision');
  assert.equal(n.source.type, 'carl');
  assert.equal(n.canProceed, true);
  const a = await r.sc.act({ noticeId: n.id });
  assert.equal(a.ok, true, a.reason);
  assert.equal(a.receipt.via, 'carl');
  assert.deepEqual(r.carl, [{ text: 'Yes, go ahead: Push the fix to main', clientMsgId: `sc-${n.id}` }]);
  assert.equal(r.cards.length, 0);
  r.cleanup();
});

test('yes routing: a gone card says "couldn\'t reach" and keeps the ask; a busy card queues it as his message for its next turn', async () => {
  const gone = rig({ deps: { sendToCard: async () => ({ ok: false, gone: true, reason: 'that chat (c9) is gone' }) } });
  const g = gone.sc.onCardDone({ key: 'c9', name: 'Old desk', ok: true, text: DEC }).notice;
  const a = await gone.sc.act({ noticeId: g.id });
  assert.equal(a.ok, false);
  assert.equal(a.unreachable, true);
  assert.match(a.reason, /^couldn't reach Old desk: that chat \(c9\) is gone\. Open it to answer$/);
  assert.equal(gone.sc.list().notices.find((x) => x.id === g.id).status, 'pending');
  assert.equal(gone.carl.length, 0, 'never falls back to CARL');
  const sent = [];
  const busy = rig({ deps: { sendToCard: async (key, text) => { sent.push({ key, text }); return { ok: true, queued: true }; } } });
  const b = busy.sc.onCardDone({ key: 'busy-desk', name: 'Busy desk', ok: true, text: DEC }).notice;
  const c = await busy.sc.act({ noticeId: b.id });
  assert.equal(c.ok, true, c.reason);
  assert.equal(c.receipt.queued, true, 'the receipt says queued, not sent');
  assert.deepEqual(sent, [{ key: 'busy-desk', text: 'Yes, go ahead: Push the fix to main' }]);
  for (const x of [gone, busy]) x.cleanup();
});

test('yes routing: two taps at once (chat card + pill, or two devices) deliver exactly once', async () => {
  let release;
  const sent = [];
  const r = rig({ deps: { sendToCard: (key, text) => { sent.push({ key, text }); return new Promise((res) => { release = () => res({ ok: true }); }); } } });
  const n = r.sc.onCardDone({ key: 'rir-desk', name: 'Ops desk', ok: true, text: DEC }).notice;
  const first = r.sc.act({ noticeId: n.id, by: 'phone' });
  const second = await r.sc.act({ sessionKey: 'rir-desk', proposedAction: 'Push the fix to main', by: 'desktop' });
  assert.equal(second.ok, false);
  assert.equal(second.status, 'busy');
  release();
  assert.equal((await first).ok, true);
  const third = await r.sc.act({ noticeId: n.id, by: 'desktop' });
  assert.equal(third.repeat, true);
  assert.equal(sent.length, 1, 'one delivery');
  r.cleanup();
});

test('native events: his own prompt is a touch, a peer prompt is not; card sessions are not reported twice; permission prompts notify', async () => {
  const r = rig({
    rows: { s1: { owner: 'lenny', name: 'my terminal' }, s2: { owner: 'lenny', name: 'other' }, s3: { owner: 'lenny', name: 'asker' } },
    records: { s1: { lastStop: { text: PE('Done in the terminal.') }, lastPrompt: { at: '2026-10-15T17:00:00.000Z' } }, s2: { lastPrompt: { peer: true }, lastStop: { text: PE('Peer reply.') } }, s3: { waiting: { type: 'permission_prompt', message: 'Claude needs your permission to use Bash' } } },
    cardSessions: { 'card-claude-id': 'fleet-a' },
  });
  assert.equal((await r.sc.onFleetEvent({ sessionId: 's1', event: 'Stop' })).notified, false, 'untouched');
  await r.sc.onFleetEvent({ sessionId: 's1', event: 'UserPromptSubmit' });
  assert.match((await r.sc.onFleetEvent({ sessionId: 's1', event: 'Stop' })).reason, /you are in this conversation/, 'he typed in it a moment ago');
  r.advance(20 * 60_000);
  assert.match((await r.sc.onFleetEvent({ sessionId: 's1', event: 'Stop' })).reason, /only decisions and failures/);
  r.sc.settingsSet({ modes: { 'name:my terminal': 'all' } });
  assert.equal((await r.sc.onFleetEvent({ sessionId: 's1', event: 'Stop' })).notified, true, 'a 20-minute turn finished while he was away');
  await r.sc.onFleetEvent({ sessionId: 's2', event: 'UserPromptSubmit' });
  assert.equal((await r.sc.onFleetEvent({ sessionId: 's2', event: 'Stop' })).notified, false, 'a peer message is not his touch');
  assert.equal((await r.sc.onFleetEvent({ sessionId: 'card-claude-id', event: 'Stop' })).notified, false);
  const w = await r.sc.onFleetEvent({ sessionId: 's3', event: 'Notification', type: 'permission_prompt' });
  assert.equal(w.notified, true, w.reason);
  assert.match(r.notifies().at(-1).title, /asker is waiting on you/);
  assert.match(r.notifies().at(-1).body, /needs your permission to use Bash/);
  r.cleanup();
});

test('Telegram fallback: only when no phone took the push (or the hub never answered); "always" and "off" honoured', async () => {
  const r = rig();
  r.sc.onCardDone({ key: 'fleet-a', name: 'fleet:a', ok: true, secs: 240, text: `${PE('A.')}${DEC}` });
  const f = r.notifies()[0];
  assert.equal(r.sc.onPushResult({ id: f.id, sent: 1, failed: 0, subscribers: 1 }), true);
  await r.run(30_000);
  assert.equal(r.tg.length, 0, 'a phone took it');
  r.sc.onCardDone({ key: 'fleet-b', name: 'fleet:b', ok: true, secs: 240, text: PE('B.') });
  const f2 = r.notifies().at(-1);
  r.sc.onPushResult({ id: f2.id, sent: 0, failed: 0, subscribers: 0 });
  await r.run(1);
  assert.equal(r.tg.length, 1);
  assert.match(r.tg[0].text, /fleet:b finished/);
  assert.deepEqual(r.tg[0].buttons.map((b) => b.text), ['Open chat']);
  assert.equal(r.tg[0].buttons[0].url, 'https://mothership-hub.example.com/#/sessions/fleet-b');
  r.sc.onCardDone({ key: 'fleet-c', name: 'fleet:c', ok: true, secs: 240, text: `${PE('C.')}${DEC}` });
  await r.run(25_000);
  assert.equal(r.tg.length, 2, 'no hub answer in 25 s → Telegram');
  assert.deepEqual(r.tg[1].buttons.map((b) => b.text), ['Proceed', 'Open chat']);
  assert.match(r.tg[1].buttons[0].data, /^sc:p:n-/);
  r.cleanup();
});

test('quiet hours: a finished worker is kept in the inbox (no push, no Telegram); a decision goes out silently', async () => {
  const r = rig();
  r.sc.settingsSet({ quietHours: { enabled: true, start: 9, end: 11 } }); // 10:00 PT is inside
  r.sc.onCardDone({ key: 'fleet-a', name: 'fleet:a', ok: true, secs: 240, text: PE('A.') });
  const f = r.notifies()[0];
  assert.equal(f.forcePush, false); assert.equal(f.noPush, true);
  await r.run(30_000);
  assert.equal(r.tg.length, 0);
  r.sc.onCardDone({ key: 'rir', name: 'rir', ok: true, text: DEC });
  const d = r.notifies().at(-1);
  assert.equal(d.forcePush, true); assert.equal(d.supercarl.silent, true);
  r.cleanup();
});

test('state survives a restart: settings, touches and notices are read back from data/supercarl', async () => {
  const r = rig();
  r.sc.settingsSet({ wake: { maxPerHour: 2 } });
  r.sc.touch('todo-desk');
  r.sc.onCardDone({ key: 'rir', name: 'rir', ok: true, text: DEC });
  const again = createSupercarl({ dataDir: r.dataDir, now: () => r.now, log: () => {}, send: () => {}, setTimer: () => 0, clearTimer: () => {} });
  assert.equal(again.settingsGet().settings.wake.maxPerHour, 2);
  assert.ok(again._state().touched['todo-desk']);
  assert.equal(again.list().notices[0].kind, 'decision');
  r.cleanup();
});

/* ---- 2026-10-15 pass 2: one shared truth for every device ---- */

const DEC2 = '```supercarl-decision\n{"proposedAction": "Archive the twin copies", "whyNeeded": "It changes the shelf."}\n```';

test('shared answer: Proceed on one device marks the ask answered (time + device) in the list every device reads', async () => {
  const r = rig();
  const f = r.sc.onCardDone({ key: 'rir-desk', name: 'Ops desk', ok: true, text: `${PE('Ready.')}${DEC}` }).notice;
  let l = r.sc.list();
  assert.equal(l.waiting, 1);
  assert.equal(l.notices[0].status, 'pending');
  r.advance(60_000);
  const a = await r.sc.act({ noticeId: f.id, action: 'proceed', by: 'phone' });
  assert.equal(a.ok, true);
  assert.deepEqual(a.answered, { at: r.now, by: 'phone' });
  l = r.sc.list();
  assert.equal(l.waiting, 0, 'it left "waiting for your OK"');
  assert.equal(l.notices[0].status, 'proceeded');
  assert.equal(l.notices[0].answered.by, 'phone');
  // The desktop taps the same (stale) card: told it was already answered, nothing re-sent.
  const b = await r.sc.act({ sessionKey: 'rir-desk', proposedAction: 'Push the fix to main', action: 'proceed', by: 'desktop' });
  assert.equal(b.repeat, true);
  assert.equal(b.answered.by, 'phone');
  assert.equal(r.cards.length, 1);
  assert.ok(r.frames.some((x) => x.type === 'supercarl.notice' && x.notice.status === 'proceeded' && x.notice.answered.by === 'phone'));
  // An unknown device label is never echoed back verbatim.
  const g = r.sc.onCardDone({ key: 'g-desk', name: 'G', ok: true, text: DEC2 }).notice;
  assert.equal((await r.sc.act({ noticeId: g.id, by: '<script>' })).answered.by, 'another device');
  r.cleanup();
});

test('duplicates: the same ask from the same source while open is ONE card with a count, pushed once', async () => {
  const r = rig();
  const a = r.sc.onCardDone({ key: 'lib-agent', name: 'Library Agent', ok: true, text: DEC2, runId: 'run-1' });
  assert.equal(a.notified, true);
  r.advance(30_000);
  const b = r.sc.onCardDone({ key: 'lib-agent', name: 'Library Agent', ok: true, text: `Still need it.\n${DEC2.replace('Archive the twin', 'Archive   the twin')}`, runId: 'run-2' });
  assert.equal(b.notified, false);
  assert.match(b.reason, /same request/);
  assert.equal(b.notice.id, a.notice.id);
  const l = r.sc.list();
  assert.equal(l.waiting, 1);
  assert.equal(l.notices.filter((n) => n.kind === 'decision').length, 1);
  assert.equal(l.notices[0].count, 2);
  assert.equal(l.notices[0].lastAt, r.now);
  assert.equal(r.notifies().length, 1, 'pushed once');
  // After it is answered, a NEW ask with the same words is a new request.
  await r.sc.act({ noticeId: a.notice.id, by: 'desktop' });
  const c = r.sc.onCardDone({ key: 'lib-agent', name: 'Library Agent', ok: true, text: DEC2, runId: 'run-3' });
  assert.notEqual(c.notice.id, a.notice.id);
  r.cleanup();
});

test('expired: a gone/archived card, an ended session, a session that carried on, or 24 h old', async () => {
  const live = { card: 'live', native: 'live' };
  const r = rig({ deps: { sourceState: (src) => (src.type === 'card' ? live.card : live.native) },
    rows: { 'nat-1': { owner: 'lenny', name: 'terminal' } }, records: { 'nat-1': { lastStop: { text: DEC } } } });
  const card = r.sc.onCardDone({ key: 'c1', name: 'C1', ok: true, text: DEC }).notice;
  await r.sc.onFleetEvent({ sessionId: 'nat-1', event: 'Stop' });
  assert.equal(r.sc.list().waiting, 2);
  live.card = 'gone';
  let l = r.sc.list();
  assert.equal(l.waiting, 1);
  const c = l.notices.find((n) => n.id === card.id);
  assert.equal(c.status, 'expired');
  assert.match(c.expired.reason, /chat is gone or archived/);
  assert.equal(c.canProceed, false);
  const x = await r.sc.act({ noticeId: card.id, by: 'phone' });
  assert.equal(x.ok, false);
  assert.match(x.reason, /^expired:/);
  assert.equal(r.cards.length, 0, 'an expired ask is never sent');
  live.native = 'ended';
  l = r.sc.list();
  assert.equal(l.waiting, 0);
  assert.match(l.notices.find((n) => n.source.id === 'nat-1').expired.reason, /has ended/);
  // Carried on: a later turn from the same chat with a different ask, or without one.
  live.card = 'live';
  const d1 = r.sc.onCardDone({ key: 'c2', name: 'C2', ok: true, text: DEC }).notice;
  r.sc.onCardDone({ key: 'c2', name: 'C2', ok: true, text: DEC2 });
  assert.equal(r.sc.list().notices.find((n) => n.id === d1.id).status, 'expired');
  const d3 = r.sc.list().notices.find((n) => n.source.id === 'c2' && n.status === 'pending');
  r.sc.touch('c2');
  r.sc.onCardDone({ key: 'c2', name: 'C2', ok: true, text: PE('Did something else.') });
  assert.match(r.sc.list().notices.find((n) => n.id === d3.id).expired.reason, /carried on/);
  // A failed turn does not expire an open ask.
  const d4 = r.sc.onCardDone({ key: 'c3', name: 'C3', ok: true, text: DEC }).notice;
  r.sc.onCardDone({ key: 'c3', name: 'C3', ok: false, error: 'transient' });
  assert.equal(r.sc.list().notices.find((n) => n.id === d4.id).status, 'pending');
  r.advance(24 * 3600_000 + 1);
  assert.match(r.sc.list().notices.find((n) => n.id === d4.id).expired.reason, /24 hours/);
  r.cleanup();
});

test('a "Yes, go ahead" typed into the chat that asked answers it everywhere; other words do not', async () => {
  const r = rig();
  const n = r.sc.onCardDone({ key: 'c1', name: 'C1', ok: true, text: DEC }).notice;
  r.sc.touch('c1', 'what does that change?', 'desktop');
  assert.equal(r.sc.list().waiting, 1);
  r.sc.touch('c1', 'Yes, go ahead: Push the fix to main', 'phone');
  const l = r.sc.list();
  assert.equal(l.waiting, 0);
  const got = l.notices.find((x) => x.id === n.id);
  assert.equal(got.status, 'proceeded');
  assert.deepEqual(got.answered, { at: r.now, by: 'phone' });
  assert.equal(r.cards.length, 0, 'the chat already carried the yes; nothing re-sent');
  r.cleanup();
});

test('a decision is recorded for every device even when it is not pushed (notices off)', async () => {
  const r = rig();
  r.sc.settingsSet({ notify: { enabled: false } });
  const res = r.sc.onCardDone({ key: 'c1', name: 'C1', ok: true, text: DEC });
  assert.equal(res.notified, false);
  assert.equal(r.notifies().length, 0, 'not pushed');
  assert.equal(r.sc.list().waiting, 1, 'but on the shared list');
  assert.ok(r.frames.some((x) => x.type === 'supercarl.notice'));
  r.cleanup();
});

test('pruning never drops an ask still waiting; list always includes open asks', async () => {
  const r = rig();
  const open = r.sc.onCardDone({ key: 'c-open', name: 'Open', ok: true, text: DEC }).notice;
  for (let i = 0; i < 230; i++) { r.sc.touch(`f-${i}`); r.sc.onCardDone({ key: `f-${i}`, name: `F${i}`, ok: true, text: PE(`Did thing ${i}.`) }); r.advance(1000); }
  const l = r.sc.list({ limit: 10 });
  assert.equal(l.waiting, 1);
  assert.ok(l.notices.some((n) => n.id === open.id), 'the open ask is listed even past the limit');
  assert.ok(r.sc._notices().length <= 200);
  r.cleanup();
});

// 2026-10-24: Dismiss (Lenny: "there is no way to dismiss a card i haven't said yes to").
test('dismiss: takes an ask off every device, sends nothing, is never a yes, survives a restart, and undo brings it back', async () => {
  const r = rig();
  r.sc.onCardDone({ key: 'fleet-x', name: 'fleet:x', ok: true, text: DEC });
  const id = r.notifies()[0].supercarl.id;
  r.frames.length = 0;
  const d = await r.sc.act({ noticeId: id, action: 'dismiss', by: 'phone' });
  assert.equal(d.ok, true);
  assert.equal(d.notice.status, 'dismissed');
  assert.equal(d.notice.canProceed, false);
  assert.equal(d.notice.dismissed.by, 'phone');
  // Every device hears it at once (the live frame), and nothing went anywhere.
  const fr = r.frames.filter((f) => f.type === 'supercarl.notice');
  assert.ok(fr.some((f) => f.notice.id === id && f.notice.status === 'dismissed'), 'every device is told at once');
  assert.equal(r.cards.length + r.carl.length, 0, 'a dismissal is sent to no session');
  assert.equal(r.sc.list().waiting, 0, 'no longer waiting');
  // A later Yes (another device, Telegram, the push action) is refused: dismiss is never a yes.
  const p = await r.sc.act({ noticeId: id, action: 'proceed' });
  assert.equal(p.ok, false);
  assert.match(p.reason, /dismissed/);
  assert.equal(r.cards.length, 0);
  // A second device's dismiss is harmless.
  assert.equal((await r.sc.act({ noticeId: id, action: 'dismiss' })).notice.status, 'dismissed');
  // Persisted: a restarted bridge still has it dismissed and lists it (findable).
  const again = createSupercarl({ dataDir: r.dataDir, machine: 'testbox', now: () => r.now, log: () => {}, send: () => {}, setTimer: () => ({}), clearTimer: () => {}, sendToCard: async (key, text) => { r.cards.push({ key, text }); return { ok: true }; } });
  const row = again.list().notices.find((n) => n.id === id);
  assert.equal(row.status, 'dismissed');
  assert.equal(again.list().waiting, 0);
  // Undo: it waits again, and only then can a Yes reach the card, once.
  const u = await again.act({ noticeId: id, action: 'undismiss', by: 'desktop' });
  assert.equal(u.notice.status, 'pending');
  assert.equal(u.notice.canProceed, true);
  assert.equal(again.list().waiting, 1);
  assert.equal((await again.act({ noticeId: id, action: 'proceed' })).ok, true);
  assert.deepEqual(r.cards, [{ key: 'fleet-x', text: 'Yes, go ahead: Push the fix to main' }]);
  r.cleanup();
});

test('dismiss: refused while the yes is being sent; undo of one older than 24 h expires it instead of reviving it', async () => {
  let release;
  const r = rig({ deps: { sendToCard: () => new Promise((res) => { release = res; }) } });
  r.sc.onCardDone({ key: 'k', name: 'k', ok: true, text: DEC });
  const id = r.notifies()[0].supercarl.id;
  const sending = r.sc.act({ noticeId: id });
  const d = await r.sc.act({ noticeId: id, action: 'dismiss' });
  assert.equal(d.ok, false);
  assert.equal(d.status, 'busy');
  release({ ok: true });
  assert.equal((await sending).ok, true);
  const r2 = rig();
  r2.sc.onCardDone({ key: 'k', name: 'k', ok: true, text: DEC });
  const id2 = r2.notifies()[0].supercarl.id;
  await r2.sc.act({ noticeId: id2, action: 'dismiss' });
  r2.advance(25 * 3600_000);
  assert.equal((await r2.sc.act({ noticeId: id2, action: 'undismiss' })).notice.status, 'expired');
  for (const x of [r, r2]) x.cleanup();
});

test('dismiss by session + action (a chat card that never bound the bridge id), and dismissed asks stay listed past the limit', async () => {
  const r = rig();
  r.sc.onCardDone({ key: 'fleet-y', name: 'fleet:y', ok: true, text: DEC });
  const d = await r.sc.act({ sessionKey: 'fleet-y', proposedAction: 'Push the fix to main', action: 'dismiss' });
  assert.equal(d.notice.status, 'dismissed');
  for (let i = 0; i < 60; i++) { r.sc.touch(`f${i}`); r.sc.onCardDone({ key: `f${i}`, name: `f${i}`, ok: false, error: 'x' }); }
  assert.ok(r.sc.list({ limit: 10 }).notices.some((n) => n.id === d.notice.id), 'the dismissed link can still find it');
  r.cleanup();
});

// 2026-10-24 (lenny-94): he said yes by typing in the terminal; the build ran for hours in that one turn, so the ask stayed "waiting" until the turn ended.
test('answered in the session: his own typing in the terminal after it asked clears the ask at once (no text, not a yes); a peer message does not', async () => {
  const rows = { 'lenny-94': { owner: 'lenny', name: 'lenny-94', cwd: 'C:/x' }, peerd: { owner: 'lenny', name: 'peerd', cwd: 'C:/x' } };
  const records = { 'lenny-94': { lastStop: { text: DEC } }, peerd: { lastStop: { text: DEC }, lastPrompt: { peer: true } } };
  const r = rig({ rows, records });
  await r.sc.onFleetEvent({ sessionId: 'lenny-94', event: 'Stop' });
  await r.sc.onFleetEvent({ sessionId: 'peerd', event: 'Stop' });
  const [a, b] = r.notifies().map((f) => f.supercarl.id);
  r.advance(60_000);
  await r.sc.onFleetEvent({ sessionId: 'lenny-94', event: 'UserPromptSubmit', source: 'user' });
  await r.sc.onFleetEvent({ sessionId: 'peerd', event: 'UserPromptSubmit', source: 'user' });
  const l = r.sc.list();
  const na = l.notices.find((n) => n.id === a);
  assert.equal(na.status, 'answered');
  assert.equal(na.answered.by, 'terminal');
  assert.equal(na.answered.there, true);
  assert.equal(na.canProceed, false);
  assert.equal(l.notices.find((n) => n.id === b).status, 'pending', 'CARL\'s relayed message is not Lenny answering');
  assert.equal(l.waiting, 1);
  // A Yes tapped afterwards on another device: "already answered", nothing sent.
  const p = await r.sc.act({ noticeId: a });
  assert.equal(p.ok, true);
  assert.equal(p.repeat, true);
  assert.equal(r.cards.length + r.carl.length, 0);
  r.cleanup();
});

test('answered in the session: a card he wrote to in other words, and an ask posted before an update that he had already answered, clear too', async () => {
  const r = rig();
  r.sc.onCardDone({ key: 'card-a', name: 'card a', ok: true, text: DEC });
  const id = r.notifies()[0].supercarl.id;
  r.advance(1000);
  r.sc.touch('card-a', 'go for it but skip the docs', 'phone');
  const n = r.sc.list().notices.find((x) => x.id === id);
  assert.equal(n.status, 'answered');
  assert.equal(n.answered.by, 'phone');
  assert.equal(r.cards.length, 0);
  // Before the update: the old bridge recorded his word in the terminal (touched) but never cleared the ask.
  const r2 = rig({ rows: { t: { owner: 'lenny', name: 'term' } }, records: { t: { lastStop: { text: DEC } } } });
  await r2.sc.onFleetEvent({ sessionId: 't', event: 'Stop' });
  const tid = r2.notifies()[0].supercarl.id;
  r2.advance(5000);
  r2.sc._state().touched.t = r2.now;
  r2.sc._notices().find((x) => x.id === tid).status = 'pending';
  const l = r2.sc.list();
  assert.equal(l.notices.find((x) => x.id === tid).status, 'answered');
  assert.equal(l.notices.find((x) => x.id === tid).answered.by, 'terminal');
  assert.equal(l.waiting, 0);
  // A word written BEFORE it asked does not clear it.
  const r3 = rig();
  r3.sc.touch('card-b', 'build it');
  r3.advance(1000);
  r3.sc.onCardDone({ key: 'card-b', name: 'card b', ok: true, text: DEC });
  assert.equal(r3.sc.list().waiting, 1);
  for (const x of [r, r2, r3]) x.cleanup();
});
