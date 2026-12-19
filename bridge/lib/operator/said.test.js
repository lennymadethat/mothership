const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const said = require('./said.js');

/* Slice 4.1 — said.js, the desk record and the only consent source (§2.7, G5).
 * Every test writes to its own temp folder; nothing touches bridge/data. */

const FIXTURES = path.join(__dirname, 'fixtures');

function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opsaid-'));
  let n = 0;
  let t = 1_000_000;
  const mk = () => said.createDesk({ dataDir: dir, now: () => ++t, newId: () => `said-fx-${++n}`, ...opts });
  return { dir, file: path.join(dir, 'desk.jsonl'), mk, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const rowsOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const msg = (text, clientMsgId, o = {}) => ({ text, clientMsgId, ...o });

test('Lenny\'s client message mints a saidId; a duplicate clientMsgId returns the original, even after a restart', () => {
  const s = setup();
  try {
    const desk = s.mk();
    const door = desk.claimClientDoor();
    const a = door.say(msg('what is running?', 'c-1'));
    assert.equal(a.ok, true);
    assert.equal(a.saidId, 'said-fx-1');
    assert.equal(a.repeat, false);
    const again = door.say(msg('what is running?', 'c-1'));
    assert.deepEqual([again.saidId, again.repeat], ['said-fx-1', true]);
    const rows = rowsOf(s.file);
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0], ts: 0 }, { kind: 'said', saidId: 'said-fx-1', clientMsgId: 'c-1', client: 'phone', ts: 0, text: 'what is running?', state: 'minted' });
    // A new bridge process reads the record: the same clientMsgId still maps to the same saidId.
    // (In one process the file's door is claimed until the first desk closes.)
    assert.throws(() => s.mk().claimClientDoor(), /already claimed for this desk file/);
    desk.close();
    assert.match(door.say(msg('after close', 'c-2')).reason, /desk is closed/);
    const door2 = s.mk().claimClientDoor();
    const after = door2.say(msg('what is running?', 'c-1', { caller: 'desktop' }));
    assert.deepEqual([after.saidId, after.repeat], ['said-fx-1', true]);
  } finally { s.cleanup(); }
});

test('G5: the desk has no mint method, and the client door can be claimed only once', () => {
  const s = setup();
  try {
    const desk = s.mk();
    for (const k of Object.keys(desk)) assert.ok(!/mint|say/i.test(k), `desk exposes ${k}`);
    assert.deepEqual(Object.keys(said).sort(), ['STATES', 'createDesk']);
    const door = desk.claimClientDoor();
    assert.ok(Object.isFrozen(door));
    assert.throws(() => desk.claimClientDoor(), /already claimed/);
    // The event-side APIs never return a saidId.
    const turn = desk.noteTurn({ startedBy: 'peer', name: 'peer-one', resultId: 'res-1' });
    assert.equal(turn.saidId, null);
    assert.equal(rowsOf(s.file)[0].saidId, null);
  } finally { s.cleanup(); }
});

test('G5: an event batch, a peer message, a notice, a hook row, a result or a non-client caller cannot mint', () => {
  const s = setup();
  try {
    const door = s.mk().claimClientDoor();
    const peer = { type: 'user', isReplay: true, isSynthetic: true, origin: { kind: 'peer', from: 'fx-sock:sock-01', name: 'peer-one', fromMode: 'bypass', body: 'ok' }, message: { role: 'user', content: 'ok' }, uuid: '00000000-0000-4000-8000-000000000001' };
    const notice = { type: 'system', subtype: 'informational', level: 'warning', content: 'Cross-session message held for approval (recipient: fx-sock:sock-02).' };
    const echo = { type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] }, uuid: '00000000-0000-4000-8000-000000000002' };
    const result = { type: 'result', subtype: 'success', result: 'done', session_id: '00000000-0000-4000-8000-000000000003' };
    const hook = { event: 'Stop', sessionId: 'sid-x', text: 'hi', clientMsgId: 'c-hook' };
    const cases = [
      [[msg('hi', 'c-batch-1'), msg('hi', 'c-batch-2')], /event batch/],
      [[peer, notice], /event batch/],
      [peer, /carries "type"/],
      [notice, /carries "type"/],
      [echo, /carries "type"/],
      [result, /carries "type"/],
      [hook, /carries "event"/],
      [{ ...msg('push it', 'c-o'), caller: 'operator' }, /cannot speak for Lenny/],
      [{ ...msg('push it', 'c-p'), caller: 'peer' }, /cannot speak for Lenny/],
      [{ ...msg('push it', 'c-n'), caller: 'notice' }, /cannot speak for Lenny/],
      [{ ...msg('push it', 'c-s'), caller: 'schedule' }, /cannot speak for Lenny/],
      [{ ...msg('push it', 'c-b'), caller: 'brain' }, /cannot speak for Lenny/],
      [{ ...msg('wrapped', 'c-w'), origin: { kind: 'peer' } }, /carries "origin"/],
      [{ text: 'smuggled', clientMsgId: 'c-x', body: 'x' }, /unexpected field/],
      [Object.assign(Object.create({ evil: 1 }), msg('proto', 'c-proto')), /plain client frame/],
      [msg('', 'c-empty'), /text required/],
      [{ text: 'no id' }, /clientMsgId required/],
      [null, /not a client message/],
      ['what is running?', /not a client message/],
    ];
    for (const [m, why] of cases) {
      const r = door.say(m);
      assert.equal(r.ok, false, JSON.stringify(m));
      assert.equal(r.status, 'refused');
      assert.equal(r.saidId, null);
      assert.match(r.reason, why);
    }
    assert.deepEqual(rowsOf(s.file), [], 'a refused frame wrote a desk row');
  } finally { s.cleanup(); }
});

test('G5 against the recorded stream: no event in any slice-0 fixture can mint a saidId', { skip: !fs.existsSync(FIXTURES) && 'no fixtures folder' }, () => {
  const s = setup();
  try {
    const door = s.mk().claimClientDoor();
    let n = 0;
    for (const f of fs.readdirSync(FIXTURES).filter((x) => x.endsWith('.jsonl'))) {
      const rows = fs.readFileSync(path.join(FIXTURES, f), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      const batch = [];
      for (const r of rows) {
        for (const ev of [r, r.ev, r.frame].filter(Boolean)) {
          const res = door.say(ev);
          assert.equal(res.saidId, null, `${f}: ${String(ev.type || ev.dir)} minted`);
          batch.push(ev);
          n++;
        }
      }
      assert.equal(door.say(batch).saidId, null);
    }
    assert.ok(n > 100, `only ${n} fixture events read`);
    assert.deepEqual(rowsOf(s.file), []);
  } finally { s.cleanup(); }
});

test('D6 receipts fail closed: no done without an echo and a result id; has-it needs the echo uuid', () => {
  const s = setup();
  try {
    const desk = s.mk();
    const door = desk.claimClientDoor();
    const { saidId } = door.say(msg('first', 'c-1'));
    assert.match(desk.mark(saidId, 'done', { resultId: 'res-1' }).reason, /false receipt/);
    assert.equal(desk.mark(saidId, 'sent').ok, true);
    assert.match(desk.mark(saidId, 'done', { resultId: 'res-1' }).reason, /false receipt/);
    assert.match(desk.mark(saidId, 'has-it').reason, /echo uuid/);
    assert.equal(desk.mark(saidId, 'has-it', { echoUuid: '00000000-0000-4000-8000-000000000344' }).ok, true);
    assert.equal(desk.mark(saidId, 'replying').ok, true);
    assert.match(desk.mark(saidId, 'done').reason, /result id/);
    assert.equal(desk.mark(saidId, 'done', { resultId: 'res-1' }).ok, true);
    assert.match(desk.mark(saidId, 'failed').reason, /already done/);
    assert.match(desk.mark('said-nope', 'sent').reason, /unknown saidId/);
    assert.match(desk.mark(saidId, 'minted').reason, /unknown state/);
    assert.equal(desk.stateOf(saidId), 'done');
  } finally { s.cleanup(); }
});

test('an ambiguous merge holds: pending-hold is never done, gets no reply, and closes only on a later provable result', () => {
  const s = setup();
  try {
    const desk = s.mk();
    const door = desk.claimClientDoor();
    const a = door.say(msg('A: run the sleep', 'c-a')).saidId;
    const b = door.say(msg('B: also this', 'c-b')).saidId;
    for (const [id, u] of [[a, 'u-a'], [b, 'u-b']]) {
      desk.mark(id, 'sent');
      desk.mark(id, 'has-it', { echoUuid: u });
    }
    // The result provably addressed A only; B is held.
    assert.equal(desk.mark(a, 'done', { resultId: 'res-1' }).ok, true);
    assert.equal(desk.mark(b, 'pending-hold', { resultId: 'res-1', reason: 'merge count ambiguous' }).ok, true);
    assert.equal(desk.reply({ saidIds: [a], text: 'Both done.', footer: 'CARL · fx', resultId: 'res-1' }).ok, true);
    assert.match(desk.reply({ saidIds: [b], text: 'Both done.', resultId: 'res-1' }).reason, /pending-hold, not done/);
    assert.equal(desk.stateOf(b), 'pending-hold');
    // A later result provably answers B.
    assert.equal(desk.mark(b, 'done', { resultId: 'res-2', merged: true }).ok, true);
    assert.equal(desk.reply({ saidIds: [b], text: 'B answered.', resultId: 'res-2' }).ok, true);
  } finally { s.cleanup(); }
});

test('op.desk returns both sides verbatim, with each saidId\'s state; a peer-started turn carries no saidId', () => {
  const s = setup();
  try {
    const desk = s.mk();
    const door = desk.claimClientDoor();
    const id = door.say(msg('what is stuck?', 'c-1')).saidId;
    desk.mark(id, 'sent');
    desk.mark(id, 'has-it', { echoUuid: 'u-1' });
    desk.mark(id, 'done', { resultId: 'res-1' });
    desk.reply({ saidIds: [id], text: 'Nothing is stuck.', footer: 'CARL · fx · turn 2.1 s', resultId: 'res-1' });
    desk.noteTurn({ startedBy: 'peer', name: 'peer-one', resultId: 'res-2' });
    assert.match(desk.reply({ saidIds: [], text: 'x', resultId: 'res-3' }).reason, /names who started/);
    assert.equal(desk.reply({ saidIds: [], startedBy: 'peer', text: 'Answered the peer.', resultId: 'res-2' }).ok, true);

    const r = s.mk().read();   // a fresh process reads the same record
    assert.equal(r.ok, true);
    const kinds = r.turns.map((t) => t.kind);
    assert.deepEqual(kinds, ['said', 'state', 'state', 'state', 'reply', 'turn', 'reply']);
    assert.equal(r.turns[0].text, 'what is stuck?');
    assert.equal(r.turns[4].text, 'Nothing is stuck.');
    assert.deepEqual(r.turns[4].saidIds, [id]);
    assert.equal(r.turns[5].saidId, null);
    assert.equal(r.turns[6].saidId, null);
    assert.equal(r.turns[6].startedBy, 'peer');
    assert.deepEqual(r.states, { [id]: 'done' });
    assert.equal(s.mk().read({ tail: 2 }).turns.length, 2);
    assert.equal(s.mk().read({ sinceTs: r.turns[4].ts }).turns.length, 3);
  } finally { s.cleanup(); }
});

test('a desk row that cannot be written mints nothing', () => {
  const s = setup();
  try {
    fs.mkdirSync(s.file);   // the desk path is a folder: every append fails
    const door = s.mk().claimClientDoor();
    const r = door.say(msg('hello', 'c-1'));
    assert.equal(r.ok, false);
    assert.equal(r.status, 'error');
    assert.equal(r.saidId, null);
  } finally { s.cleanup(); }
});

test('G5: the client door is an allow-list — only phone or desktop (trimmed, any case) mint; everything else is refused', () => {
  const s = setup();
  try {
    const door = s.mk().claimClientDoor();
    const refusedCases = [
      { caller: 'operator ' }, { caller: 'mcp:operator' }, { caller: 'claude' }, { caller: 'OPERATOR' },
      { client: 'operator' }, { client: 'mcp' }, { caller: 'phone', client: 'operator' }, { caller: 'phone', client: 'desktop' },
      { caller: '' }, { caller: 7 }, { client: { name: 'phone' } },
    ];
    for (const [i, o] of refusedCases.entries()) {
      const r = door.say(msg('push it', `c-r${i}`, o));
      assert.equal(r.ok, false, JSON.stringify(o));
      assert.equal(r.saidId, null, JSON.stringify(o));
      assert.match(r.reason, /cannot speak for Lenny|disagree/, JSON.stringify(o));
    }
    assert.deepEqual(rowsOf(s.file), [], 'a refused frame wrote a desk row');
    const ok = [{}, { caller: 'phone' }, { caller: ' Desktop ' }, { client: 'PHONE' }, { caller: 'desktop', client: 'desktop' }];
    for (const [i, o] of ok.entries()) assert.equal(door.say(msg('hi', `c-k${i}`, o)).ok, true, JSON.stringify(o));
    assert.deepEqual(rowsOf(s.file).map((r) => r.client), ['phone', 'phone', 'desktop', 'phone', 'desktop'], 'the recorded client is the normalised one');
  } finally { s.cleanup(); }
});

test('G5: one client door per desk FILE in this process — a second desk on the same file cannot claim another until the first closes', () => {
  const s = setup();
  try {
    const first = s.mk();
    const door = first.claimClientDoor();
    const second = s.mk();
    assert.throws(() => second.claimClientDoor(), /already claimed for this desk file/);
    // Another spelling of the same path is the same file.
    const alias = said.createDesk({ file: path.join(s.dir, '.', 'desk.jsonl') });
    assert.throws(() => alias.claimClientDoor(), /already claimed/);
    assert.equal(door.say(msg('still mine', 'c-1')).ok, true);
    first.close();
    assert.equal(door.say(msg('after close', 'c-2')).ok, false, 'a closed desk\'s door mints nothing');
    assert.throws(() => first.claimClientDoor(), /closed/);
    const door2 = second.claimClientDoor();
    assert.equal(door2.say(msg('new owner', 'c-3')).ok, true);
    second.close();
  } finally { s.cleanup(); }
});

test('D6: noack is not final — a late echo revives it to has-it; failed is final', () => {
  const s = setup();
  try {
    const desk = s.mk();
    const door = desk.claimClientDoor();
    const a = door.say(msg('a', 'c-a')).saidId;
    desk.mark(a, 'sent');
    assert.equal(desk.mark(a, 'noack').ok, true);
    assert.equal(desk.mark(a, 'has-it', { echoUuid: 'u-late' }).ok, true);
    assert.equal(desk.mark(a, 'done', { resultId: 'res-1' }).ok, true);
    const b = door.say(msg('b', 'c-b')).saidId;
    desk.mark(b, 'sent');
    desk.mark(b, 'failed', { reason: 'died' });
    assert.match(desk.mark(b, 'has-it', { echoUuid: 'u-b' }).reason, /already failed/);
  } finally { s.cleanup(); }
});

test('singleAttempt is part of the original durable request and cannot change on duplicate delivery', () => {
  const s = setup(); let desk;
  try {
    desk = s.mk(); const door = desk.claimClientDoor();
    const one = door.say(msg('Run exactly once.', 'single', { singleAttempt: true }));
    assert.equal(one.ok, true, one.reason);
    const normal = door.say(msg('Use normal recovery.', 'normal'));
    const explicitFalse = door.say(msg('Normal too.', 'false', { singleAttempt: false }));
    assert.equal(desk.isSingleAttempt(one.saidId), true);
    assert.equal(desk.isSingleAttempt(normal.saidId), false);
    assert.equal(desk.isSingleAttempt(explicitFalse.saidId), false);
    assert.equal(desk.isSingleAttempt('unknown'), false);
    for (const singleAttempt of [undefined, false]) {
      const duplicate = door.say(msg('Duplicate delivery.', 'single', { singleAttempt }));
      assert.equal(duplicate.repeat, true); assert.equal(duplicate.saidId, one.saidId);
    }
    const unchanged = door.say(msg('Do not rewrite history.', 'normal', { singleAttempt: true }));
    assert.equal(unchanged.repeat, true); assert.equal(desk.isSingleAttempt(normal.saidId), false);
    const rows = rowsOf(s.file); assert.equal(rows.length, 3);
    assert.equal(rows[0].singleAttempt, true);
    assert.equal(Object.hasOwn(rows[1], 'singleAttempt'), false);
    assert.equal(Object.hasOwn(rows[2], 'singleAttempt'), false);
    desk.close(); desk = s.mk();
    assert.equal(desk.isSingleAttempt(one.saidId), true);
    assert.equal(desk.isSingleAttempt(normal.saidId), false);
  } finally { desk?.close(); s.cleanup(); }
});

test('singleAttempt refuses non-booleans and a failed durable append mints nothing', () => {
  const s = setup(); let desk;
  try {
    desk = s.mk(); const door = desk.claimClientDoor();
    for (const singleAttempt of [null, 'true', 'false', 0, 1, {}, []]) {
      const r = door.say(msg('No coercion.', 'bad-' + String(singleAttempt), { singleAttempt }));
      assert.equal(r.ok, false); assert.match(r.reason, /singleAttempt.*boolean/i);
    }
    assert.equal(rowsOf(s.file).length, 0);
    fs.mkdirSync(s.file);
    const r = door.say(msg('Never send without the policy.', 'unwritable', { singleAttempt: true }));
    assert.equal(r.ok, false); assert.equal(r.saidId, null);
  } finally { desk?.close(); s.cleanup(); }
});

test('failed partial replies survive a reload without changing failure to success', () => {
  const s=setup();
  try {
    const desk=s.mk(), door=desk.claimClientDoor();
    const {saidId}=door.say(msg('hello','partial-1'));
    desk.mark(saidId,'sent'); desk.mark(saidId,'failed');
    assert.equal(desk.reply({saidIds:[saidId],text:'partial',resultId:'failed-1'}).ok,false);
    assert.equal(desk.reply({saidIds:[saidId],text:'partial',resultId:'failed-1',outcome:'failed'}).ok,true);
    desk.close();
    const restored=s.mk();
    assert.equal(restored.stateOf(saidId),'failed');
    assert.ok(restored.read({}).turns.some(r=>r.text==='partial'&&r.outcome==='failed'));
    restored.close();
  } finally {s.cleanup();}
});

test('Muse native receipt reaches durable done and reply through the actual frame mapper', () => {
  const {saidMarks}=require('./held'); const s=setup();
  try {
    const desk=s.mk(),door=desk.claimClientDoor(); const {saidId}=door.say(msg('hello','muse-receipt'));
    const frame={helm:'muse',saidId,threadId:'native-muse',sendId:'send-1',receiptBasis:'muse-run.lifecycle.started'};
    for(const [name,p] of [['op.sent',frame],['op.started',frame],['op.event',{...frame,kind:'replying'}],['op.done',{...frame,saidIds:[saidId],resultId:'muse-result'}]]) {
      for(const m of saidMarks(name,p)) assert.equal(desk.mark(m.saidId,m.state,m.extra).ok,true);
    }
    assert.equal(desk.reply({saidIds:[saidId],text:'Muse answer',resultId:'muse-result'}).ok,true);
    desk.close(); const restored=s.mk();assert.equal(restored.stateOf(saidId),'done');assert.ok(restored.read({}).turns.some(r=>r.text==='Muse answer'));restored.close();
  } finally {s.cleanup();}
});

test('queued state: durable in desk, transitions cleanly to started on turn launch', () => {
  const s = setup();
  try {
    const desk = s.mk(), door = desk.claimClientDoor();
    const { saidId } = door.say(msg('run after busy turn', 'queued-1'));
    assert.equal(desk.stateOf(saidId), 'minted');
    assert.equal(desk.mark(saidId, 'queued', { reason: 'turn in flight' }).ok, true);
    assert.equal(desk.stateOf(saidId), 'queued');
    assert.equal(desk.mark(saidId, 'started', { receiptBasis: 'codex-turn.started', threadId: 'thread-1', sendId: 'send-1' }).ok, true);
    assert.equal(desk.stateOf(saidId), 'started');
    desk.close();
    const restored = s.mk();
    assert.equal(restored.stateOf(saidId), 'started');
    restored.close();
  } finally { s.cleanup(); }
});

test('queued messages survive history rotation pressure and cannot be requeued after dispatch', () => {
  const s = setup({ maxBytes: 512 });
  try {
    const desk = s.mk(), door = desk.claimClientDoor();
    const { saidId } = door.say(msg('Keep this pending message', 'rotation-queued'));
    desk.mark(saidId, 'queued');
    for (let n = 0; n < 12; n++) {
      const next = door.say(msg('history '.repeat(1000), `noise-${n}`));
      desk.mark(next.saidId, 'failed');
    }
    desk.close();
    const restored = s.mk();
    assert.equal(restored.queued()[0].text, 'Keep this pending message');
    assert.equal(restored.mark(saidId, 'sent').ok, true);
    assert.equal(restored.mark(saidId, 'queued').ok, false);
    assert.equal(restored.queued().length, 0);
    restored.close();
  } finally { s.cleanup(); }
});
