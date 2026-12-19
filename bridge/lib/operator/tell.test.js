const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tellLib = require('./tell.js');
const eventsLib = require('../fleet/events.js');

/* Slice 5 — the tell ledger + fleet.await. Everything is a fixture: a fake
 * hook-bus overlay (events.overlayFor), an injected registry, a temp data
 * folder. No claude, no live session, no message is ever sent. The CLI's
 * words below are the slice-0 fixture's (fixtures/hold-notice.jsonl) verbatim. */

const QUEUED = '{"success":true,"message":"“Probe hold message to peer-two” → peer-two (another Claude session on this machine; queued there — a [Cross-session delivery notice] follows if that session holds it (different permission mode: its user must approve first) or refuses it)","msg_id":"00000000-0000-4000-8000-000000000004"}';
const HELD = 'Cross-session message held for approval (recipient: fx-sock:sock-03). The recipient\'s session has different permission-mode settings, so their user must approve it before Claude sees it.';
const EXPIRED = 'Cross-session message expired without approval (recipient: fx-sock:sock-03). The recipient\'s user did not respond in time; it was not delivered.';
const ECONN = '{"success":false,"message":"Failed to send to uds:fx-sock:sock-09: connect ECONNREFUSED — the peer process may have restarted, so this socket path is stale. Call ListAgents to get the current address."}';
const GATE_BLOCK = 'PreToolUse:SendMessage hook error: [node gate]: scratch-prompting is mid-turn (busy) — wait for idle (fleet_await) or Lenny says now';

/* The slice-5 live proof, 2026-10-08 22:12–22:20Z, CLI 2.1.295. The tool_results
 * and HELD_295 are tell.jsonl's rows verbatim; the *_MODEL lines are CARL's
 * transcript (the model-facing "[Cross-session delivery notice]", queued as a
 * prompt) verbatim. DROPPED_295 / EXPIRED_295 / RELEASED_295 are the CLI
 * 2.1.295 stream-line template (the same function that wrote HELD_295) filled
 * for one recipient: the drop's stream line was never logged, because the old
 * notice regex stopped at the apostrophe in "session's" and wrote no row. */
const SP = '285d8467-4837-419f-a916-2d9329956277';          // scratch-peer
const SPR = '1705ee76-f890-4e8b-9d4c-25605cf5e5f1';         // scratch-prompting
const SP_PIPE = '\\\\.\\pipe\\LOCAL\\cc-msg-437b9af7fdbc804fd6eef77d6b353dd2';
const SPR_PIPE = '\\\\.\\pipe\\LOCAL\\cc-msg-2785b682eefe493443ac438810e82e2c';
const T2B_RESULT = "{\"success\":true,\"message\":\"“Greet scratch-peer from CARL” → scratch-peer (another Claude session on this machine; in that session's inbox, not yet read by its Claude — a [Cross-session delivery notice] follows if that session holds it (usually a different permission mode) or refuses it)\",\"msg_id\":\"2db8c3c0-7227-425d-acf9-ac96178afc94\"}";
const T2C_RESULT = "{\"success\":true,\"message\":\"“Greet scratch-peer from CARL (now)” → scratch-peer (another Claude session on this machine; in that session's inbox, not yet read by its Claude — a [Cross-session delivery notice] follows if that session holds it (usually a different permission mode) or refuses it)\",\"msg_id\":\"fbaad2b5-e750-44e5-a2a6-6b95db6adb9c\"}";
const T3_RESULT = "{\"success\":true,\"message\":\"“Say hi to scratch-prompting” → scratch-prompting (another Claude session on this machine; in that session's inbox, not yet read by its Claude — a [Cross-session delivery notice] follows if that session holds it (usually a different permission mode) or refuses it)\",\"msg_id\":\"6fc55b15-71fa-4ec4-b391-63e547b3401a\"}";
const resultWith = (msgId) => T3_RESULT.replace('6fc55b15-71fa-4ec4-b391-63e547b3401a', msgId);
const HELD_295 = "Cross-session message held by the receiving session (recipient: @scratch-prompting). Claude in that session hasn't seen it. The usual cause is that the two sessions are in different permission modes: a terminal session then asks for approval there, but the desktop app and non-interactive sessions can't ask, so there the message expires undelivered unless the modes come to match. A session can also be set to hold every message.";
const DROPPED_295 = "Cross-session message was dropped at the recipient session's inbox (recipient: @scratch-peer) and not delivered — it repeated your previous message. Claude was told not to resend right away.";
const EXPIRED_295 = "Cross-session message expired without approval (recipient: @scratch-prompting). It was never approved, so it wasn't delivered and nothing is waiting in that session. Claude was told.";
const RELEASED_295 = 'Cross-session message released after approval (recipient: @scratch-prompting). It was approved and released to that session (final delivery is up to their queue).';
const DROPPED_MODEL = "[Cross-session delivery notice] Do not resend now: one of your messages to another session was dropped at that session's inbox (recipient: uds:\\\\.\\pipe\\LOCAL\\cc-msg-437b9af7fdbc804fd6eef77d6b353dd2; msg_id: fbaad2b5-e750-44e5-a2a6-6b95db6adb9c) and NOT delivered (it repeated your previous message). Treat them as unsent. If the content still matters, fold it into ONE later message after you have finished other work; never retry in a loop.";
const HELD_MODEL = "[Cross-session delivery notice] Your message to another session was held by that session (recipient: uds:\\\\.\\pipe\\LOCAL\\cc-msg-2785b682eefe493443ac438810e82e2c; msg_id: 6fc55b15-71fa-4ec4-b391-63e547b3401a). NOT delivered: its Claude has not seen it. Do not report it as delivered, do not wait for a reply, and do not resend while held. The usual cause is that the two sessions run in different permission modes: a terminal session then asks its user to approve, but a Claude Desktop or non-interactive session cannot ask, so there the hold expires undelivered unless the modes come to match. A session can also be set to hold every message. Another notice follows on release, denial or expiry. Tell your user what is held and why, or choose another approach.";
const EXPIRED_MODEL = "[Cross-session delivery notice] Your message to another session was not approved before expiry (recipient: uds:\\\\.\\pipe\\LOCAL\\cc-msg-2785b682eefe493443ac438810e82e2c; msg_id: 6fc55b15-71fa-4ec4-b391-63e547b3401a). Not delivered to that session's Claude, and nothing is waiting there. Do not wait for a reply, and do not resend unprompted: while the two sessions' permission modes differ a resend is only held again. Tell your user what was not delivered and why; send it again, edited if that helps, when they ask.";
/** The two proof sessions, as ~/.claude/sessions/*.json named them. */
function addScratch(r) {
  r.reg.set(SP, { pid: 21392, sessionId: SP, name: 'scratch-peer', status: 'idle', entrypoint: 'cli', messagingSocketPath: SP_PIPE });
  r.reg.set(SPR, { pid: 7476, sessionId: SPR, name: 'scratch-prompting', status: 'idle', entrypoint: 'cli', messagingSocketPath: SPR_PIPE });
}

const PEER = 'aaaaaaaa-1111-4000-8000-000000000001';
const TWO = 'bbbbbbbb-2222-4000-8000-000000000002';

function rig(over = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-'));
  let offset = 0;
  const now = () => Date.now() + offset;
  const reg = new Map([
    [PEER, { pid: 11, sessionId: PEER, name: 'peer-one', status: 'idle', entrypoint: 'cli', messagingSocketPath: 'fx-sock:sock-01' }],
    [TWO, { pid: 12, sessionId: TWO, name: 'peer-two', status: 'idle', entrypoint: 'cli', messagingSocketPath: 'fx-sock:sock-03' }],
  ]);
  const ov = new Map();
  const events = { overlayFor: (sid) => (ov.has(sid) ? JSON.parse(JSON.stringify(ov.get(sid))) : null) };
  const staff = [];
  const t = tellLib.createTell({ dataDir, events, registry: () => [...reg.values()], now, emit: (f) => staff.push(f), log: () => {}, ...over });
  const ledger = () => tellLib.readLedger(path.join(dataDir, 'tell.jsonl'));
  const stop = (sid, text, o = {}) => {
    const cur = ov.get(sid) || { sessionId: sid, events: [], lastStop: null, mixed: false, ended: null, lastFailure: null, lastEvent: null };
    const at = new Date(now()).toISOString();
    ov.set(sid, { ...cur, lastStop: { at, text, truncated: false }, lastEvent: { event: 'Stop', at, ms: now() }, mixed: !!o.mixed });
  };
  const setOv = (sid, patch) => ov.set(sid, { sessionId: sid, events: [], lastStop: null, mixed: false, ended: null, lastFailure: null, lastEvent: null, ...(ov.get(sid) || {}), ...patch });
  // The target's pickup, as events.js records it from the CLI's
  // <cross-session-message> prompt: the sender's pipe and a hash of the body,
  // never the text. The clock moves 1 ms on so a Stop after it is later.
  const pickup = (sid, text, o = {}) => {
    const cur = ov.get(sid) || { sessionId: sid, events: [], lastStop: null, mixed: false, ended: null, lastFailure: null, lastEvent: null };
    const ms = now();
    const p = { at: new Date(ms).toISOString(), ms, from: o.from === undefined ? null : o.from, fromName: 'OPERATOR', bodySha: o.bodySha === undefined ? eventsLib.bodySha(text) : o.bodySha, bodyChars: String(text).length };
    ov.set(sid, { ...cur, peerPrompts: [...(cur.peerPrompts || []), p] });
    offset += 1;
  };
  return { t, dataDir, reg, ov, stop, setOv, pickup, staff, ledger, now, jump: (ms) => { offset += ms; }, done: () => { t.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('recordSend resolves the target by its unique name (sessionId + pipe) and writes one masked send row', () => {
  const r = rig();
  try {
    const s = r.t.recordSend({ saidId: 'said-1', toolUseId: 'toolu_1', to: 'peer-one', text: 'print the date; key sk-testfixture-abcdefghijklmnop', ts: r.now() });
    assert.equal(s.ok, true);
    assert.equal(s.toSessionId, PEER);
    assert.match(s.opId, /^tell-[0-9a-f]{20}$/);
    const rows = r.ledger();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'send');
    assert.equal(rows[0].toSessionId, PEER);
    assert.equal(rows[0].toName, 'peer-one');
    assert.equal(rows[0].saidId, 'said-1');
    assert.ok(!rows[0].preview.includes('abcdefghijklmnop'), 'a key never reaches the ledger');
    assert.equal(r.staff.length, 0, 'brain draws the sending line itself');
  } finally { r.done(); }
});

test('recordResult keeps the CLI\'s words verbatim: success = queued (never delivered), success:false = error, a gate block = refused', () => {
  const r = rig();
  try {
    r.t.recordSend({ toolUseId: 'q', to: 'peer-one', text: 'x' });
    assert.equal(r.t.recordResult({ toolUseId: 'q', isError: false, text: QUEUED }).state, 'queued');
    r.t.recordSend({ toolUseId: 'e', to: 'peer-one', text: 'x' });
    assert.equal(r.t.recordResult({ toolUseId: 'e', isError: false, text: ECONN }).state, 'error');
    r.t.recordSend({ toolUseId: 'g', to: 'peer-two', text: 'x' });
    assert.equal(r.t.recordResult({ toolUseId: 'g', isError: true, text: [{ type: 'text', text: GATE_BLOCK }] }).state, 'refused');
    r.t.recordSend({ toolUseId: 'h', to: 'peer-two', text: 'x' });
    assert.equal(r.t.recordResult({ toolUseId: 'h', isError: true, text: 'Error: tool crashed' }).state, 'error');
    const rows = r.ledger().filter((x) => x.kind === 'result');
    assert.equal(rows[0].text, QUEUED, 'verbatim');
    assert.equal(rows[2].text, GATE_BLOCK);
    assert.equal(r.t.recordResult({ toolUseId: 'nope', isError: false, text: 'x' }).ok, false);
    assert.equal(r.ledger().filter((x) => x.kind === 'result-orphan').length, 1);
  } finally { r.done(); }
});

test('await → replied: the target\'s own Stop after its pickup of the message, target idle; the text verbatim, source stop-hook', async () => {
  const r = rig();
  try {
    r.t.recordSend({ toolUseId: 't1', to: 'peer-one', text: 'print today\'s date', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 't1', isError: false, text: QUEUED });
    r.pickup(PEER, 'print today\'s date');
    r.stop(PEER, 'Today is Thursday, October 8, 2026.');
    const a = await r.t.await({ toolUseId: 't1', waitMs: 1000 });
    assert.equal(a.ok, true);
    assert.equal(a.status, 'done');
    assert.equal(a.state, 'replied');
    assert.deepEqual(a.reply, { text: 'Today is Thursday, October 8, 2026.', ts: r.ov.get(PEER).lastStop.at, source: 'stop-hook', mixed: false });
    assert.equal(a.send.toName, 'peer-one');
    assert.ok(r.ledger().some((x) => x.kind === 'replied' && x.toolUseId === 't1'));
    assert.ok(r.staff.some((f) => f.kind === 'staff' && f.state === 'replied'));
  } finally { r.done(); }
});

test('await returns the moment the Stop lands (an event wakes it), never at the timer', async () => {
  const r = rig();
  try {
    r.reg.get(PEER).status = 'busy';
    r.t.recordSend({ toolUseId: 't2', to: 'peer-one', text: 'x', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 't2', isError: false, text: QUEUED });
    const t0 = Date.now();
    const p = r.t.await({ toolUseId: 't2', waitMs: 20_000 });
    await sleep(40);
    r.pickup(PEER, 'x');
    r.stop(PEER, 'done-b');
    r.reg.get(PEER).status = 'idle';
    r.t.onEvent({ seq: 9, sessionId: PEER, event: 'Stop' });
    const a = await p;
    assert.equal(a.state, 'replied');
    assert.equal(a.reply.text, 'done-b');
    assert.ok(Date.now() - t0 < 2000, `resolved on the event (${Date.now() - t0} ms), not at 20 s`);
  } finally { r.done(); }
});

test('await → still-working while the target is busy (at waitMs); a Stop while it is still busy is not yet a reply', async () => {
  const r = rig();
  try {
    r.reg.get(PEER).status = 'busy';
    r.t.recordSend({ toolUseId: 't3', to: 'peer-one', text: 'x', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 't3', isError: false, text: QUEUED });
    const a = await r.t.await({ toolUseId: 't3', waitMs: 30 });
    assert.deepEqual([a.ok, a.state, a.reply], [true, 'still-working', null]);
    assert.match(a.reason, /peer-one is mid-turn \(busy\)/);
    r.stop(PEER, 'partial thought');
    const b = await r.t.await({ toolUseId: 't3', waitMs: 30 });
    assert.equal(b.state, 'still-working', 'replied needs the target idle');
  } finally { r.done(); }
});

test('await → queued (not delivered) with no pickup; delivered-no-reply only once the target picked it up; a Stop from BEFORE the send never counts', async () => {
  const r = rig();
  try {
    r.stop(PEER, 'an old answer');
    r.jump(10);
    r.t.recordSend({ toolUseId: 't4', to: 'peer-one', text: 'x' });
    r.t.recordResult({ toolUseId: 't4', isError: false, text: QUEUED });
    r.jump(tellLib.NOTICE_GRACE_MS + 1);
    const q = await r.t.await({ toolUseId: 't4', waitMs: 20 });
    assert.equal(q.state, 'queued');
    assert.equal(q.reply, null);
    assert.match(q.reason, /^queued to peer-one, not delivered: no pickup of it seen yet$/);
    r.pickup(PEER, 'x');
    const a = await r.t.await({ toolUseId: 't4', waitMs: 20 });
    assert.equal(a.state, 'delivered-no-reply');
    assert.equal(a.reply, null, 'delivery is never shown as a reply');
    assert.match(a.reason, /picked it up at .* delivered, no reply yet/);
    assert.ok(r.ledger().some((x) => x.kind === 'pickup' && x.toolUseId === 't4' && x.by === 'body'));
  } finally { r.done(); }
});

test('the hold grace: a queued answer is not called delivered while a hold notice can still follow', async () => {
  const r = rig();
  try {
    r.t.recordSend({ toolUseId: 't5', to: 'peer-two', text: 'hi' });
    r.t.recordResult({ toolUseId: 't5', isError: false, text: QUEUED });
    const p = r.t.await({ toolUseId: 't5', waitMs: 0 });
    await sleep(100);
    r.t.recordNotice({ content: HELD, level: 'warning' });
    const a = await p;
    assert.equal(a.state, 'held', 'held is never shown as delivery');
  } finally { r.done(); }
});

test('await → held: the notice matched by the target\'s pipe; status held, the CLI\'s words verbatim, no reply', async () => {
  const r = rig();
  try {
    r.t.recordSend({ toolUseId: 't6', to: 'peer-two', text: 'hi' });
    r.t.recordResult({ toolUseId: 't6', isError: false, text: QUEUED });
    const n = r.t.recordNotice({ text: HELD });
    assert.deepEqual([n.ok, n.state], [true, 'held']);
    const a = await r.t.await({ to: 'peer-two', waitMs: 5000 });
    assert.deepEqual([a.ok, a.status, a.state, a.reply], [true, 'held', 'held', null]);
    assert.ok(a.reason.includes(HELD), 'verbatim');
    assert.equal(r.t.pendingSend(TWO), false, 'a held message is not delivered, so nothing is pending on the target');
    assert.ok(r.staff.some((f) => f.state === 'held'));
    assert.equal(r.t.recordNotice({ text: 'Some other informational line' }).ok, false);
  } finally { r.done(); }
});

test('await → expired only from the CLI\'s expiry notice; 5 minutes held with no notice stays held (never inferred)', async () => {
  const r = rig();
  try {
    r.t.recordSend({ toolUseId: 't7', to: 'peer-two', text: 'hi' });
    r.t.recordResult({ toolUseId: 't7', isError: false, text: QUEUED });
    r.t.recordNotice({ text: HELD });
    r.t.recordNotice({ text: EXPIRED });
    const a = await r.t.await({ toolUseId: 't7', waitMs: 0 });
    assert.deepEqual([a.ok, a.state, a.reply], [true, 'expired', null]);
    assert.ok(a.reason.includes(EXPIRED));

    r.t.recordSend({ toolUseId: 't8', to: 'peer-two', text: 'again' });
    r.t.recordResult({ toolUseId: 't8', isError: false, text: QUEUED });
    r.t.recordNotice({ text: HELD });
    assert.equal((await r.t.await({ toolUseId: 't8', waitMs: 0 })).state, 'held');
    r.jump(tellLib.HOLD_EXPIRY_MS);
    const b = await r.t.await({ toolUseId: 't8', waitMs: 0 });
    assert.equal(b.state, 'held');
    assert.ok(b.reason.includes(HELD), 'the hold text verbatim');
    assert.match(b.reason, /held 5 min; no expiry notice from the CLI yet$/);
    assert.ok(!r.ledger().some((x) => x.kind === 'expired-inferred'), 'expiry is never inferred');
    r.t.recordNotice({ text: EXPIRED });
    assert.equal((await r.t.await({ toolUseId: 't8', waitMs: 0 })).state, 'expired');
  } finally { r.done(); }
});

test('held, then Lenny approves it in that terminal and the target answers: replied, never "expired / not delivered"', async () => {
  const r = rig();
  try {
    r.t.recordSend({ toolUseId: 'ha', to: 'peer-two', text: 'what day is it?' });
    r.t.recordResult({ toolUseId: 'ha', isError: false, text: QUEUED });
    r.t.recordNotice({ text: HELD });
    r.jump(60_000);
    r.stop(TWO, 'an unrelated turn Lenny ran');
    r.jump(10);
    const h = await r.t.await({ toolUseId: 'ha', waitMs: 0 });
    assert.equal(h.state, 'held', 'a Stop with no pickup is not an approval');
    assert.match(h.reason, /has finished a turn since, at .*; no pickup of this message seen/);
    r.pickup(TWO, 'what day is it?');
    r.stop(TWO, 'It is Thursday.');
    r.jump(4 * 60_000 + 20_000);
    const a = await r.t.await({ toolUseId: 'ha', waitMs: 0 });
    assert.equal(a.state, 'replied');
    assert.equal(a.reply.text, 'It is Thursday.');
    assert.ok(r.ledger().some((x) => x.kind === 'pickup' && x.toolUseId === 'ha' && x.afterHold === true));
  } finally { r.done(); }
});

test('busy at send (Lenny\'s "now"): the Stop that ends the turn it was in is NOT a reply — only a Stop after the pickup is', async () => {
  const r = rig();
  try {
    r.reg.get(PEER).status = 'busy';
    r.t.recordSend({ toolUseId: 'bz', to: 'peer-one', text: 'when you are free, print the date', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 'bz', isError: false, text: QUEUED });
    r.stop(PEER, 'Refactor done: 12 files changed (answer to LENNY\'s task)');
    r.reg.get(PEER).status = 'idle';
    r.jump(tellLib.NOTICE_GRACE_MS + 1);
    const q = await r.t.await({ toolUseId: 'bz', waitMs: 0 });
    assert.equal(q.state, 'queued');
    assert.equal(q.reply, null, 'text the target never wrote to CARL is never shown as a reply');
    assert.match(q.reason, /ended the turn it was already in, not an answer to CARL/);
    r.pickup(PEER, 'when you are free, print the date');
    r.stop(PEER, 'Thursday, October 8.');
    const a = await r.t.await({ toolUseId: 'bz', waitMs: 0 });
    assert.equal(a.state, 'replied');
    assert.equal(a.reply.text, 'Thursday, October 8.');
  } finally { r.done(); }
});

test('an unrelated Stop 300 ms after the send (no pickup) is never quoted as the reply', async () => {
  const r = rig();
  try {
    r.t.recordSend({ toolUseId: 'un', to: 'peer-one', text: 'ping', ts: r.now() });
    r.t.recordResult({ toolUseId: 'un', isError: false, text: QUEUED });
    r.jump(300);
    r.stop(PEER, 'UNRELATED previous turn text');
    r.jump(tellLib.NOTICE_GRACE_MS);
    const a = await r.t.await({ toolUseId: 'un', waitMs: 0 });
    assert.equal(a.state, 'queued');
    assert.equal(a.reply, null);
  } finally { r.done(); }
});

test('a pickup is matched by body hash and CARL\'s pipe: another message, or one from another session, is not this send\'s', async () => {
  const CARL = 'cccccccc-3333-4000-8000-000000000003';
  const r = rig();
  try {
    r.reg.set(CARL, { pid: 13, sessionId: CARL, name: 'OPERATOR', status: 'busy', entrypoint: 'sdk-cli', messagingSocketPath: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-carl' });
    r.t.recordSend({ toolUseId: 'pk', to: 'peer-one', fromSessionId: CARL, text: 'the real one', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 'pk', isError: false, text: QUEUED });
    r.pickup(PEER, 'some other message', { from: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-carl' });
    r.pickup(PEER, 'the real one', { from: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-someone-else' });
    r.stop(PEER, 'answered the others');
    r.jump(tellLib.NOTICE_GRACE_MS + 1);
    assert.equal((await r.t.await({ toolUseId: 'pk', waitMs: 0 })).state, 'queued');
    r.pickup(PEER, 'the real one', { from: '\\\\.\\pipe\\LOCAL\\cc-msg-carl' });
    r.stop(PEER, 'answered CARL');
    const a = await r.t.await({ toolUseId: 'pk', waitMs: 0 });
    assert.deepEqual([a.state, a.reply.text], ['replied', 'answered CARL']);
  } finally { r.done(); }
});

test('a send addressed by fleet_list\'s short id resolves to the session the gate resolves (one rule)', async () => {
  const r = rig();
  try {
    const s = r.t.recordSend({ toolUseId: 'sh', to: 'aaaaaaaa', text: 'short', ts: r.now() - 5 });
    assert.equal(s.toSessionId, PEER);
    r.t.recordResult({ toolUseId: 'sh', isError: false, text: QUEUED });
    r.pickup(PEER, 'short');
    r.stop(PEER, 'got it');
    const a = await r.t.await({ toolUseId: 'sh', waitMs: 0 });
    assert.equal(a.state, 'replied');
    const gate = await import('../../scripts/sendmessage-gate.mjs');
    const recs = [...r.reg.values()];
    for (const to of ['aaaaaaaa', 'peer-one', PEER, 'uds:fx-sock:sock-01', 'fx-sock:sock-03', 'aaaa', 'nobody', 'bbbbbbbb-2222']) {
      const g = gate.resolveTarget(recs, to);
      const t = tellLib.resolveTarget(recs, to);
      assert.deepEqual([t.ok, t.ok ? t.record.sessionId : t.kind, t.ok ? t.by : t.count], [g.ok, g.ok ? g.record.sessionId : g.kind, g.ok ? g.by : g.count], to);
    }
  } finally { r.done(); }
});

test('the gate row: its toSessionId fills an unresolved send; a send that RAN with no gate row is flagged ungated', () => {
  const r = rig();
  try {
    fs.appendFileSync(path.join(r.dataDir, 'tell.jsonl'), `${JSON.stringify({ ts: r.now(), kind: 'gate', from: null, toolUseId: 'gr', to: 'some-label', toSessionId: TWO, chars: 1, decision: 'allow', reason: 'allowed: on the allow-list' })}\n`);
    r.t.recordSend({ toolUseId: 'gr', to: 'some-label', text: 'x' });
    const ok = r.t.recordResult({ toolUseId: 'gr', isError: false, text: QUEUED });
    assert.equal(ok.ungated, undefined);
    assert.equal(r.t.list().find((x) => x.toolUseId === 'gr').toSessionId, TWO);
    r.t.recordSend({ toolUseId: 'ng', to: 'peer-one', text: 'x' });
    const ng = r.t.recordResult({ toolUseId: 'ng', isError: false, text: QUEUED });
    assert.match(ng.ungated, /^no gate row for this SendMessage/);
    assert.ok(r.ledger().some((x) => x.kind === 'ungated-send' && x.toolUseId === 'ng'));
    r.t.recordSend({ toolUseId: 'rf', to: 'peer-one', text: 'x' });
    assert.equal(r.t.recordResult({ toolUseId: 'rf', isError: true, text: GATE_BLOCK }).ungated, undefined, 'a refused send did not run');
  } finally { r.done(); }
});

test('only the gate\'s own words make an errored SendMessage "refused": another hook\'s error is the tool\'s error', () => {
  const r = rig();
  try {
    r.t.recordSend({ toolUseId: 'hk', to: 'peer-one', text: 'x' });
    assert.equal(r.t.recordResult({ toolUseId: 'hk', isError: true, text: 'PreToolUse:SendMessage hook error: some other hook exited 1' }).state, 'error');
    r.t.recordSend({ toolUseId: 'hk2', to: 'peer-one', text: 'x' });
    assert.equal(r.t.recordResult({ toolUseId: 'hk2', isError: true, text: 'peer-one is not idle (status shell) — wait for idle (fleet_await) or Lenny says now' }).state, 'refused');
  } finally { r.done(); }
});

test('mixed: a reply that landed after Lenny typed into the session during the wait carries mixed:true', async () => {
  const r = rig();
  try {
    r.t.recordSend({ toolUseId: 't9', to: 'peer-one', text: 'x', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 't9', isError: false, text: QUEUED });
    r.pickup(PEER, 'x');
    r.stop(PEER, 'answered you both', { mixed: true });
    const a = await r.t.await({ toolUseId: 't9' });
    assert.equal(a.state, 'replied');
    assert.equal(a.reply.mixed, true);
  } finally { r.done(); }
});

test('pendingSend: true while a send to that session awaits its reply, false after the Stop, for others, and when stale', () => {
  const r = rig();
  try {
    assert.equal(r.t.pendingSend(PEER), false);
    r.t.recordSend({ toolUseId: 'p1', to: 'peer-one', text: 'x', ts: r.now() - 5 });
    assert.equal(r.t.pendingSend(PEER), true, 'from the tool_use on');
    r.t.recordResult({ toolUseId: 'p1', isError: false, text: QUEUED });
    assert.equal(r.t.pendingSend(PEER), true, 'queued, no reply yet');
    assert.equal(r.t.pendingSend(TWO), false);
    assert.equal(r.t.pendingSend(null), false);
    r.stop(PEER, 'reply');
    assert.equal(r.t.pendingSend(PEER), false, 'the reply is in');
    r.t.recordSend({ toolUseId: 'p2', to: 'peer-one', text: 'y' });
    r.jump(31 * 60_000);
    assert.equal(r.t.pendingSend(PEER), false, 'a 30-min-old send no longer marks prompts');
  } finally { r.done(); }
});

test('pendingSend wired into the real events.js marks a human prompt during the wait as mixed on the Stop', () => {
  const events = require('../fleet/events.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-events-'));
  events._internals.reset();
  const r = rig({ events });
  try {
    events.configure({ dir: path.join(root, 'ev'), cursorPath: path.join(root, 'c.json'), settingsPath: path.join(root, 's.json'), pollMs: 0, pokeMs: 0, emit: () => {}, log: () => {}, pendingSend: (sid) => r.t.pendingSend(sid) });
    assert.equal(events.start().ok, true);
    const ms0 = Date.now();
    r.t.recordSend({ toolUseId: 'm1', to: 'peer-one', text: 'x', ts: ms0 });
    r.t.recordResult({ toolUseId: 'm1', isError: false, text: QUEUED });
    const rec = (event, ms, payload) => events._internals.applyRecord({ v: 1, at: new Date(ms).toISOString(), ms, sessionId: PEER, event, payload: { hook_event_name: event, session_id: PEER, ...payload } });
    rec('UserPromptSubmit', ms0 + 10, { prompt: 'lenny typed', source: 'user' });
    rec('Stop', ms0 + 20, { last_assistant_message: 'mixed answer' });
    assert.equal(events.overlayFor(PEER).mixed, true);
    assert.equal(r.t.pendingSend(PEER), false);
  } finally { events._internals.reset(); r.done(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('real events.js + the real payload shape (no source key, the CLI\'s wrapper prompt): CARL\'s own message is a pickup, not a human — replied, mixed:false', async () => {
  const events = require('../fleet/events.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-events-'));
  events._internals.reset();
  const CARL = 'cccccccc-3333-4000-8000-000000000003';
  const CARL_PIPE = 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-1ae888fc5e7e9c61d957e43cd53e2a09';
  const r = rig({ events });
  try {
    r.reg.set(CARL, { pid: 13, sessionId: CARL, name: 'OPERATOR', status: 'busy', entrypoint: 'sdk-cli', messagingSocketPath: CARL_PIPE });
    events.configure({ dir: path.join(root, 'ev'), cursorPath: path.join(root, 'c.json'), settingsPath: path.join(root, 's.json'), pollMs: 0, pokeMs: 0, emit: () => {}, log: () => {}, pendingSend: (sid) => r.t.pendingSend(sid) });
    assert.equal(events.start().ok, true);
    const ms0 = Date.now();
    r.t.recordSend({ toolUseId: 'w1', to: 'peer-one', fromSessionId: CARL, text: 'print the date "now"', ts: ms0 });
    r.t.recordResult({ toolUseId: 'w1', isError: false, text: QUEUED });
    const rec = (event, ms, payload) => events._internals.applyRecord({ v: 1, at: new Date(ms).toISOString(), ms, sessionId: PEER, event, payload: { hook_event_name: event, session_id: PEER, cwd: 'C:\\x', permission_mode: 'bypassPermissions', prompt_id: 'p1', transcript_path: 'C:\\t.jsonl', ...payload } });
    rec('UserPromptSubmit', ms0 + 50, { prompt: `<cross-session-message from="${CARL_PIPE}" from-name="OPERATOR" from-mode="bypass">\nprint the date "now"\n</cross-session-message>` });
    const ov = events.overlayFor(PEER);
    assert.equal(ov.peerPrompts.length, 1);
    assert.equal(ov.peerPrompts[0].from, CARL_PIPE);
    assert.equal(ov.peerPrompts[0].bodySha, eventsLib.bodySha('print the date "now"'));
    assert.equal(JSON.stringify(ov).includes('print the date'), false, 'the message text is never kept');
    rec('Stop', ms0 + 900, { last_assistant_message: 'Thursday.' });
    assert.equal(events.overlayFor(PEER).mixed, false, 'CARL\'s message is not a person typing');
    const a = await r.t.await({ toolUseId: 'w1', waitMs: 0 });
    assert.deepEqual([a.state, a.reply.text, a.reply.mixed], ['replied', 'Thursday.', false]);
  } finally { events._internals.reset(); r.done(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('await errors by name: unknown op, gate refusal, SendMessage failure, ended without event, stop-failure, target gone', async () => {
  const r = rig();
  try {
    const u = await r.t.await({ opId: 'tell-nope' });
    assert.deepEqual([u.ok, u.status], [false, 'refused']);
    assert.match(u.reason, /^unknown op: no opId tell-nope/);
    assert.match((await r.t.await({})).reason, /^unknown op: give opId, toolUseId or to$/);

    r.t.recordSend({ toolUseId: 'g', to: 'peer-two', text: 'x' });
    r.t.recordResult({ toolUseId: 'g', isError: true, text: GATE_BLOCK });
    const g = await r.t.await({ toolUseId: 'g' });
    assert.deepEqual([g.ok, g.status, g.state], [false, 'refused', null]);
    assert.equal(g.reason, `the gate refused it: ${GATE_BLOCK}`);

    r.t.recordSend({ toolUseId: 'e', to: 'peer-one', text: 'x' });
    r.t.recordResult({ toolUseId: 'e', isError: false, text: ECONN });
    const e = await r.t.await({ toolUseId: 'e' });
    assert.deepEqual([e.ok, e.status], [false, 'error']);
    assert.ok(e.reason.includes('ECONNREFUSED'));

    r.t.recordSend({ toolUseId: 'd', to: 'peer-one', text: 'x', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 'd', isError: false, text: QUEUED });
    r.setOv(PEER, { ended: { at: new Date(r.now()).toISOString(), reason: 'ended-without-event' } });
    assert.equal((await r.t.await({ toolUseId: 'd', waitMs: 5000 })).reason, 'ended without event');
    r.setOv(PEER, { ended: null, lastFailure: { at: new Date(r.now()).toISOString(), error: 'rate_limit' } });
    assert.equal((await r.t.await({ toolUseId: 'd', waitMs: 5000 })).reason, 'stop-failure: rate_limit');
    r.setOv(PEER, { lastFailure: null });
    r.reg.delete(PEER);
    const gone = await r.t.await({ toolUseId: 'd', waitMs: 5000 });
    assert.deepEqual([gone.ok, gone.status], [false, 'error']);
    assert.match(gone.reason, /^target died: peer-one is not on this box any more/);

    r.t.recordSend({ toolUseId: 's', to: 'peer-two', text: 'x' });
    const s = await r.t.await({ toolUseId: 's', waitMs: 10 });
    assert.deepEqual([s.ok, s.status, s.state], [false, 'partial', null]);
    assert.match(s.reason, /no tool_result/);
  } finally { r.done(); }
});

test('waitMs is capped at 60 s (the door\'s call cap) and defaults to 30 s', async () => {
  const delays = [];
  const r = rig({ setTimer: (fn, ms) => { delays.push(ms); return { fn }; }, clearTimer: () => {} });
  try {
    r.reg.get(PEER).status = 'busy';
    r.t.recordSend({ toolUseId: 'w', to: 'peer-one', text: 'x', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 'w', isError: false, text: QUEUED });
    const p1 = r.t.await({ toolUseId: 'w', waitMs: 999_999 });
    const p2 = r.t.await({ toolUseId: 'w' });
    assert.ok(delays[0] <= tellLib.WAIT_MAX_MS && delays[0] > tellLib.WAIT_MAX_MS - 1000, `capped: ${delays[0]}`);
    assert.ok(delays[1] <= tellLib.WAIT_DEFAULT_MS && delays[1] > tellLib.WAIT_DEFAULT_MS - 1000, `default: ${delays[1]}`);
    r.pickup(PEER, 'x');
    r.stop(PEER, 'ok');
    r.reg.get(PEER).status = 'idle';
    r.t.onEvent({ sessionId: PEER, event: 'Stop' });
    assert.equal((await p1).state, 'replied');
    assert.equal((await p2).state, 'replied');
  } finally { r.done(); }
});

test('read: the gate\'s rows and the ledger\'s rows in one file, newest last, since + limit', () => {
  const r = rig();
  try {
    fs.appendFileSync(path.join(r.dataDir, 'tell.jsonl'), `${JSON.stringify({ ts: 1, kind: 'gate', from: 'carl', to: 'peer-one', toSessionId: PEER, chars: 1, decision: 'allow', reason: 'allowed: on the allow-list' })}\n`);
    r.t.recordSend({ toolUseId: 'r1', to: 'peer-one', text: 'x' });
    const all = r.t.read({});
    assert.deepEqual(all.rows.map((x) => x.kind), ['gate', 'send']);
    assert.deepEqual(r.t.read({ since: 2 }).rows.map((x) => x.kind), ['send']);
    assert.equal(r.t.read({ limit: 1 }).rows.length, 1);
  } finally { r.done(); }
});

test('policy: op.tell.allow\'s write is validated, merged and atomic; reads say when there is none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-policy-'));
  try {
    const none = tellLib.readPolicy(dir);
    assert.deepEqual([none.ok, none.missing], [false, true]);
    const NOW = Date.parse('2026-10-08T18:00:00Z');
    const w = tellLib.writePolicy(dir, { allow: ['scratch-peer', 'scratch-prompting', 'scratch-peer'] }, NOW, 'phone');
    assert.equal(w.ok, true, w.reason);
    assert.deepEqual(w.policy, { allow: ['scratch-peer', 'scratch-prompting'], proven: false, now: {}, updatedAt: '2026-10-08T18:00:00.000Z', updatedBy: 'phone' });
    const g = tellLib.writePolicy(dir, { now: { 'scratch-prompting': 120 } }, NOW + 1000);
    assert.deepEqual(g.policy.allow, ['scratch-peer', 'scratch-prompting'], 'allow kept when not given');
    assert.equal(g.policy.now['scratch-prompting'], NOW + 1000 + 120_000);
    const later = tellLib.writePolicy(dir, { proven: true }, NOW + 1000 + 200_000);
    assert.deepEqual(later.policy.now, {}, 'an expired grant is dropped');
    assert.equal(later.policy.proven, true);
    assert.deepEqual(fs.readdirSync(dir), ['tell-policy.json'], 'tmp + rename: no temp file left behind');
    for (const [patch, re] of [
      [{}, /^nothing to set/],
      [{ allow: 'scratch-peer' }, /must be a list/],
      [{ allow: ['*'] }, /is not a session name or id/],
      [{ allow: Array.from({ length: 51 }, (_, i) => `s${i}`) }, /the cap is 50/],
      [{ proven: 'yes' }, /proven must be true or false/],
      [{ now: { x: 99999 } }, /0–3600 seconds/],
      [{ now: [] }, /now must be \{name: seconds\}/],
    ]) {
      const r = tellLib.writePolicy(dir, patch, NOW);
      assert.equal(r.status, 'refused', JSON.stringify(patch));
      assert.match(r.reason, re);
    }
    fs.writeFileSync(path.join(dir, 'tell-policy.json'), '{ torn');
    assert.match(tellLib.writePolicy(dir, { proven: false }, NOW).reason, /policy is not JSON.*give the whole allow list/);
    assert.equal(tellLib.writePolicy(dir, { allow: ['scratch-peer'] }, NOW).ok, true, 'a whole list replaces a torn file');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('policySet writes one op row (verb op.tell.allow) to actions.jsonl; policyGet reads it back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-set-'));
  tellLib._reset();
  try {
    tellLib.configure({ dataDir: dir });
    assert.equal(tellLib.policyGet().policy, null);
    const r = await tellLib.policySet({ allow: ['scratch-peer'] }, { caller: 'desktop', nonce: 'n-1' });
    assert.equal(r.ok, true, r.reason);
    assert.match(r.opId, /^op-/);
    const rows = fs.readFileSync(path.join(dir, 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].kind, rows[0].verb, rows[0].caller, rows[0].result.status], ['op', 'op.tell.allow', 'desktop', 'done']);
    assert.deepEqual(tellLib.policyGet().policy.allow, ['scratch-peer']);
  } finally { tellLib._reset(); fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---- the "now" grant that did not persist (measured 2026-10-08 22:45–23:03Z) ---- */

test('op.tell.allow: grant → revoke → grant again (same args, a RECYCLED request id) runs every time: a new later expiry, and the file matches each reply', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-now-'));
  tellLib._reset();
  const file = path.join(dir, 'tell-policy.json');
  const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  try {
    tellLib.configure({ dataDir: dir });
    const allow = ['scratch-peer', 'scratch-prompting'];
    let t = Date.parse('2026-10-08T22:45:02.508Z');
    const clock = () => t;
    // The live shapes: the first grant and the re-grant both carried request id "b3".
    const g1 = await tellLib.policySet({ allow, now: { 'scratch-peer': 300 } }, { caller: 'phone', nonce: 'b3', now: clock });
    assert.equal(g1.ok, true, g1.reason);
    assert.equal(g1.policy.now['scratch-peer'], t + 300_000);
    assert.deepEqual(onDisk(), g1.policy, 'the file is the reply');
    t += 77_000;
    const rv = await tellLib.policySet({ allow, now: { 'scratch-peer': 0 } }, { caller: 'phone', nonce: 'hc1791499579472', now: clock });
    assert.equal(rv.ok, true, rv.reason);
    assert.deepEqual(rv.policy.now, {}, '0 removes the key');
    assert.equal(Object.prototype.hasOwnProperty.call(onDisk().now, 'scratch-peer'), false);
    t += 4 * 60_000;
    const g2 = await tellLib.policySet({ allow, now: { 'scratch-peer': 300 } }, { caller: 'phone', nonce: 'b3', now: clock });
    assert.equal(g2.ok, true, g2.reason);
    assert.equal(g2.repeat, undefined, 'never the first grant\'s receipt handed back');
    assert.equal(g2.policy.now['scratch-peer'], t + 300_000, 'timed from THIS call');
    assert.ok(g2.policy.now['scratch-peer'] > g1.policy.now['scratch-peer'], 'a new, later expiry');
    assert.equal(g2.policy.updatedAt, new Date(t).toISOString());
    assert.deepEqual(onDisk(), g2.policy, 'the file is the reply');
    assert.notEqual(g2.opId, g1.opId);
    // Three calls, three op rows; the request id stays on each row as a label.
    const rows = fs.readFileSync(path.join(dir, 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.kind === 'op');
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.nonce.split(':')[0]), ['b3', 'hc1791499579472', 'b3']);
  } finally { tellLib._reset(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('op.tell.allow: a grant with the policy file deleted in between still writes (fresh read, no cache), and replies with the file as written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-gone-'));
  tellLib._reset();
  const file = path.join(dir, 'tell-policy.json');
  try {
    tellLib.configure({ dataDir: dir });
    let t = Date.parse('2026-10-08T23:00:00Z');
    const clock = () => t;
    const a = await tellLib.policySet({ allow: ['scratch-peer'], now: { 'scratch-peer': 60 } }, { nonce: 'r1', now: clock });
    assert.equal(a.ok, true, a.reason);
    fs.unlinkSync(file);
    t += 5_000;
    const b = await tellLib.policySet({ now: { 'scratch-peer': 120 } }, { nonce: 'r1', now: clock });
    assert.equal(b.ok, true, b.reason);
    assert.deepEqual(b.policy.now, { 'scratch-peer': t + 120_000 });
    assert.deepEqual(b.policy.allow, [], 'the deleted file\'s list is gone: nothing remembered in memory');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), b.policy, 'written, and the reply is the file');
    assert.deepEqual(tellLib.policyGet().policy, b.policy);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('tell-policy')), ['tell-policy.json'], 'no temp file left behind');
  } finally { tellLib._reset(); fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---- the slice-5 proof's two defects (2026-10-08): notices by @handle, and dropped ---- */

test('parseNotice reads every shape the CLI writes: stream line (@handle, no id) and delivery notice (pipe + msg_id), old and new wording, plural, unknown', () => {
  const p = tellLib.parseNotice;
  assert.deepEqual(p(HELD_295), { kind: 'held', count: 1, recipients: [{ handle: 'scratch-prompting', pipe: null }], msgIds: [], raw: '@scratch-prompting' });
  assert.deepEqual(p(DROPPED_295), { kind: 'dropped', count: 1, recipients: [{ handle: 'scratch-peer', pipe: null }], msgIds: [], raw: '@scratch-peer' });
  assert.deepEqual(p(DROPPED_MODEL), { kind: 'dropped', count: 1, recipients: [{ handle: null, pipe: `uds:${SP_PIPE}` }], msgIds: ['fbaad2b5-e750-44e5-a2a6-6b95db6adb9c'], raw: `uds:${SP_PIPE}` });
  assert.deepEqual(p(HELD_MODEL), { kind: 'held', count: 1, recipients: [{ handle: null, pipe: `uds:${SPR_PIPE}` }], msgIds: ['6fc55b15-71fa-4ec4-b391-63e547b3401a'], raw: `uds:${SPR_PIPE}` });
  assert.equal(p(EXPIRED_MODEL).kind, 'expired', 'its "resend is only held again" is not a hold');
  assert.equal(p(EXPIRED_295).kind, 'expired');
  assert.equal(p(RELEASED_295).kind, 'delivered');
  assert.equal(p(HELD).kind, 'held', 'slice 0 (2.1.287) wording');
  assert.equal(p(EXPIRED).kind, 'expired');
  assert.deepEqual(p(HELD).recipients, [{ handle: null, pipe: 'fx-sock:sock-03' }]);
  assert.equal(p("Cross-session message denied (recipient: @x). The recipient's user declined it; it was not delivered.").kind, 'denied');
  assert.equal(p('Cross-session message refused (recipient: @x). That session is not accepting cross-session messages (the feature is off there, or a setting or policy there refuses them); it was not delivered.').kind, 'refused');
  const many = p('Cross-session messages (2) were dropped at the recipient session\'s inbox (recipients: @a, @b at uds:pipe-b) and not delivered — you sent faster than that session accepts. Claude was told not to resend right away.');
  assert.deepEqual([many.kind, many.count, many.recipients], ['dropped', 2, [{ handle: 'a', pipe: null }, { handle: 'b', pipe: 'uds:pipe-b' }]]);
  const ids = p('[Cross-session delivery notice] 2 of your messages to another session were approved and released to that session (msg_id: m1-aaaaaa, m2-bbbbbb).');
  assert.deepEqual([ids.kind, ids.count, ids.msgIds, ids.recipients], ['delivered', 2, ['m1-aaaaaa', 'm2-bbbbbb'], []]);
  assert.deepEqual(p('Cross-session message rerouted (recipient: @x). New words.'), { kind: 'unknown', count: 1, recipients: [{ handle: 'x', pipe: null }], msgIds: [], raw: '@x' });
  assert.equal(p('Some other informational line'), null);
});

test('T3: the 2.1.295 held notice names @scratch-prompting — matched by name with sends open to two sessions; fleet_await → held, the CLI\'s words verbatim; its expiry closes it', async () => {
  const r = rig();
  addScratch(r);
  try {
    r.t.recordSend({ toolUseId: 'peer', to: 'scratch-peer', text: 'hi from CARL', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 'peer', isError: false, text: T2B_RESULT });
    r.t.recordSend({ toolUseId: 'prm', to: 'scratch-prompting', text: 'hi', ts: r.now() - 2 });
    r.t.recordResult({ toolUseId: 'prm', isError: false, text: T3_RESULT });
    const n = r.t.recordNotice({ content: HELD_295, level: 'warning' });
    assert.deepEqual([n.ok, n.state, n.by], [true, 'held', 'name']);
    const a = await r.t.await({ to: 'scratch-prompting', waitMs: 5000 });
    assert.deepEqual([a.ok, a.status, a.state, a.reply], [true, 'held', 'held', null]);
    assert.ok(a.reason.includes(HELD_295), 'the CLI\'s words verbatim');
    assert.equal(a.send.msgId, '6fc55b15-71fa-4ec4-b391-63e547b3401a', 'the msg_id the tool_result returned is kept on the send');
    assert.equal(r.t.list().find((x) => x.toolUseId === 'peer').state, 'queued', 'the other open send is untouched');
    const rows = r.ledger();
    assert.equal(rows.filter((x) => x.kind === 'notice-unmatched').length, 0);
    const row = rows.find((x) => x.kind === 'notice');
    assert.deepEqual([row.toolUseId, row.state, row.notice, row.by, row.recipient], ['prm', 'held', 'held', 'name', '@scratch-prompting']);
    assert.equal(rows.find((x) => x.kind === 'result' && x.toolUseId === 'prm').msgId, '6fc55b15-71fa-4ec4-b391-63e547b3401a');
    assert.ok(r.staff.some((f) => f.toolUseId === 'prm' && f.state === 'held'));
    assert.equal(r.t.recordNotice({ content: EXPIRED_295 }).state, 'expired');
    const e = await r.t.await({ toolUseId: 'prm', waitMs: 0 });
    assert.deepEqual([e.ok, e.state, e.reply], [true, 'expired', null]);
    assert.ok(e.reason.includes(EXPIRED_295));
  } finally { r.done(); }
});

test('a delivery notice is matched by its msg_id: it picks the send even with two open to the same session, and a twin naming a closed send is never re-placed by name', async () => {
  const r = rig();
  addScratch(r);
  try {
    r.t.recordSend({ toolUseId: 'other', to: 'scratch-prompting', text: 'an earlier one', ts: r.now() - 9 });
    r.t.recordResult({ toolUseId: 'other', isError: false, text: resultWith('11111111-2222-4333-8444-555555555555') });
    r.t.recordSend({ toolUseId: 'prm', to: 'scratch-prompting', text: 'hi', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 'prm', isError: false, text: T3_RESULT });
    const n = r.t.recordNotice({ content: HELD_MODEL });
    assert.deepEqual([n.ok, n.state, n.by, n.opId], [true, 'held', 'msg_id', r.t.list().find((x) => x.toolUseId === 'prm').opId]);
    assert.equal(r.t.list().find((x) => x.toolUseId === 'other').state, 'queued', 'same pipe, other msg_id: untouched');
    const h = await r.t.await({ toolUseId: 'prm', waitMs: 0 });
    assert.deepEqual([h.status, h.state], ['held', 'held']);
    assert.ok(h.reason.includes(HELD_MODEL));
    assert.equal(r.t.recordNotice({ content: EXPIRED_MODEL }).by, 'msg_id', 'the 22:19:40 expiry, matched to the held send by its id');
    const e = await r.t.await({ toolUseId: 'prm', waitMs: 0 });
    assert.deepEqual([e.state, e.reason], ['expired', `expired: ${EXPIRED_MODEL}`]);
    const again = r.t.recordNotice({ content: HELD_MODEL });
    assert.equal(again.ok, false);
    assert.match(again.reason, /msg_id names a send that is closed already/);
    assert.equal(r.t.list().find((x) => x.toolUseId === 'other').state, 'queued', 'never guessed onto the other send by its pipe');
  } finally { r.done(); }
});

test('T2c: a dropped notice closes the send — fleet_await returns dropped with the CLI\'s words, the staff frame says dropped, nothing pends; its delivery-notice twin is not counted twice', async () => {
  const r = rig();
  addScratch(r);
  try {
    // T2b: "hi from CARL", picked up and answered.
    r.t.recordSend({ toolUseId: 't2b', to: 'scratch-peer', text: 'hi from CARL', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 't2b', isError: false, text: T2B_RESULT });
    r.pickup(SP, 'hi from CARL');
    r.stop(SP, 'Hi. The sender field says OPERATOR.');
    r.jump(5);
    // T2c: the same words again, 20 s later — the receiver's inbox drops the repeat.
    r.t.recordSend({ toolUseId: 't2c', to: 'scratch-peer', text: 'hi from CARL' });
    r.t.recordResult({ toolUseId: 't2c', isError: false, text: T2C_RESULT });
    const n = r.t.recordNotice({ content: DROPPED_295, level: 'warning' });
    assert.deepEqual([n.ok, n.state, n.by], [true, 'dropped', 'name'], 'T2b was picked up, so T2c is the one open send to @scratch-peer');
    const t0 = Date.now();
    const a = await r.t.await({ toolUseId: 't2c', waitMs: 20_000 });
    assert.ok(Date.now() - t0 < 2000, 'final at once, not at waitMs');
    assert.deepEqual([a.ok, a.status, a.state, a.reply], [true, 'done', 'dropped', null]);
    assert.equal(a.reason, `dropped: ${DROPPED_295}`);
    assert.ok(tellLib.STATES.includes('dropped'));
    assert.ok(r.staff.some((f) => f.toolUseId === 't2c' && f.state === 'dropped' && f.reason.includes(DROPPED_295)));
    assert.equal(r.t.pendingSend(SP), false, 'a dropped message waits on nothing');
    assert.equal(r.t.list().find((x) => x.toolUseId === 't2b').state, 'queued', 'the answered send is not the dropped one');
    const twin = r.t.recordNotice({ content: DROPPED_MODEL });
    assert.deepEqual([twin.ok, /closed already/.test(twin.reason)], [false, true]);
    const rows = r.ledger();
    assert.deepEqual(rows.filter((x) => x.kind === 'notice').map((x) => [x.toolUseId, x.state, x.notice]), [['t2c', 'dropped', 'dropped']]);
    assert.equal((await r.t.await({ toolUseId: 't2c', waitMs: 0 })).state, 'dropped', 'stays closed');
  } finally { r.done(); }
});

test('an ambiguous notice is logged unmatched with what it parsed, then placed on a later read once one of its sends closes', async () => {
  const r = rig();
  addScratch(r);
  try {
    r.t.recordSend({ toolUseId: 'a1', to: 'scratch-prompting', text: 'first', ts: r.now() - 9 });
    r.t.recordResult({ toolUseId: 'a1', isError: false, text: resultWith('a1a1a1a1-0000-4000-8000-000000000001') });
    r.t.recordSend({ toolUseId: 'a2', to: 'scratch-prompting', text: 'second', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 'a2', isError: false, text: resultWith('a2a2a2a2-0000-4000-8000-000000000002') });
    const noticeAt = r.now();
    const n = r.t.recordNotice({ content: HELD_295, ts: noticeAt });
    assert.deepEqual([n.ok, n.pending], [false, true]);
    const [miss] = r.ledger().filter((x) => x.kind === 'notice-unmatched');
    const ops = r.t.list().filter((x) => x.toolUseId === 'a1' || x.toolUseId === 'a2').map((x) => x.opId);
    assert.deepEqual([miss.notice, miss.count, miss.handles, miss.pipes, miss.msgIds, miss.recipient, miss.candidates.sort()],
      ['held', 1, ['scratch-prompting'], [], [], '@scratch-prompting', ops.sort()]);
    assert.match(miss.reason, /2 open sends fit, the notice covers 1/);
    assert.equal(miss.text, HELD_295);
    r.jump(tellLib.NOTICE_GRACE_MS + 1);
    const first = await r.t.await({ toolUseId: 'a2', waitMs: 0 });
    assert.equal(first.state, 'queued', 'still two candidates: never a guess');
    r.pickup(SPR, 'first');                    // a1 reached its Claude: it was not the held one
    const second = await r.t.await({ toolUseId: 'a2', waitMs: 0 });
    assert.deepEqual([second.status, second.state], ['held', 'held']);
    assert.ok(second.reason.includes(HELD_295));
    const late = r.ledger().find((x) => x.kind === 'notice');
    assert.deepEqual([late.toolUseId, late.state, late.by, late.late, late.noticeAt], ['a2', 'held', 'name', true, noticeAt]);
    assert.equal((await r.t.await({ toolUseId: 'a1', waitMs: 0 })).state, 'delivered-no-reply');
    assert.equal(r.ledger().filter((x) => x.kind === 'notice').length, 1, 'placed once');
  } finally { r.done(); }
});

test('held → the CLI\'s "released after approval" → queued (still not delivered) → the pickup and Stop → replied; a wording tell does not know is logged, the state left alone', async () => {
  const r = rig();
  addScratch(r);
  try {
    r.t.recordSend({ toolUseId: 'rl', to: 'scratch-prompting', text: 'what day is it?', ts: r.now() - 5 });
    r.t.recordResult({ toolUseId: 'rl', isError: false, text: T3_RESULT });
    r.t.recordNotice({ content: HELD_295 });
    assert.equal((await r.t.await({ toolUseId: 'rl', waitMs: 0 })).state, 'held');
    assert.deepEqual([r.t.recordNotice({ content: RELEASED_295 }).state], ['queued']);
    r.jump(tellLib.NOTICE_GRACE_MS + 1);
    const q = await r.t.await({ toolUseId: 'rl', waitMs: 0 });
    assert.equal(q.state, 'queued', 'released is not delivered: the target has not read it');
    assert.ok(q.reason.endsWith(`released after a hold: ${RELEASED_295}`));
    r.pickup(SPR, 'what day is it?');
    r.stop(SPR, 'Thursday.');
    const a = await r.t.await({ toolUseId: 'rl', waitMs: 0 });
    assert.deepEqual([a.state, a.reply.text], ['replied', 'Thursday.']);

    r.t.recordSend({ toolUseId: 'nw', to: 'scratch-prompting', text: 'new words', ts: r.now() });
    r.t.recordResult({ toolUseId: 'nw', isError: false, text: resultWith('99999999-0000-4000-8000-000000000009') });
    const u = r.t.recordNotice({ content: 'Cross-session message rerouted (recipient: @scratch-prompting). New words.' });
    assert.deepEqual([u.ok, u.state], [true, 'queued']);
    assert.ok(r.ledger().some((x) => x.kind === 'notice' && x.toolUseId === 'nw' && x.notice === 'unknown' && x.state === 'queued'));
  } finally { r.done(); }
});
