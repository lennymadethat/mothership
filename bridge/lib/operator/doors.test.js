'use strict';
// Agent Core slice 25 (Q2): CARL's schedule and notify doors validate auth and
// payload and write their outcome; all six denied tools still fail.
//
// Fakes only: a temp data dir per test, an injected clock, a fake wake (never
// brain.wake on a live CARL), a fake send (never the hub). The end-to-end part
// runs the REAL in-process MCP door (mcp-server.mjs createDoor) and the REAL
// seam (its OS pid check spawns one PowerShell child per connect) on a random
// pipe name, dispatching into the REAL verb table. Nothing here reaches the
// live bridge, the hub, a phone or a model.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const doorsLib = require('./doors.js');
const seamLib = require('./pipe-seam.js');
const verbs = require('./verbs.js');
const brainLib = require('./brain.js');
const selfcheck = require('./selfcheck.js');
const brief = require('./brief.js');

const SIX = ['PushNotification', 'CronCreate', 'CronDelete', 'CronList', 'Monitor', 'ScheduleWakeup'];
const DOOR_TOOLS = ['schedule_this', 'schedule_list', 'schedule_cancel', 'notify_lenny'];
const T0 = Date.parse('2026-11-02T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

let srv;
before(async () => { srv = await import(pathToFileURL(path.join(__dirname, 'mcp-server.mjs')).href); });

const allow = () => ({ ok: true, grant: { pid: 4242 } });
function mk({ authorize = allow, wake, send, limits, dataDir } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doors-'));
  const dir = dataDir || path.join(root, 'operator');
  let now = T0;
  const frames = [];
  const wakes = [];
  const wakeAnswers = [];
  const d = doorsLib.createDoors({
    dataDir: dir,
    authorize,
    now: () => now,
    wake: wake !== undefined ? wake : async (p) => { wakes.push(p); return wakeAnswers.length ? wakeAnswers.shift() : { ok: true, status: 'done', wakeId: p.wakeId }; },
    send: send !== undefined ? send : (f) => frames.push(f),
    limits,
    setTick: () => 1, clearTick: () => {},
  });
  const ledger = () => { try { return fs.readFileSync(path.join(dir, doorsLib.LEDGER_FILE), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const stateOnDisk = () => JSON.parse(fs.readFileSync(path.join(dir, doorsLib.STATE_FILE), 'utf8'));
  return {
    d, dir, root, frames, wakes, wakeAnswers, ledger, stateOnDisk,
    advance: (ms) => { now += ms; }, now: () => now,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
const op = (p) => ({ ...p, caller: 'operator' });
const sched = (over = {}) => op({ name: 'check the deploy', prompt: 'Look at the Hub deploy and tell Lenny if it is green.', inMinutes: 30, opId: `op-${crypto.randomBytes(4).toString('hex')}`, ...over });
const note = (over = {}) => op({ title: 'Deploy is red', body: 'The Hub deploy failed at step 3.', opId: `n-${crypto.randomBytes(4).toString('hex')}`, ...over });

/* ------------------------------------------------------------------ auth --- */

test('Q2 auth: without a live seam grant every door refuses BEFORE the payload, writes a refused row (auth:false), and schedules or sends nothing', () => {
  const r = mk({ authorize: doorsLib.seamAuth });
  try {
    const cases = [
      [{ ...sched(), caller: undefined }, /caller null is refused/],
      [{ ...sched(), caller: 'phone' }, /caller "phone" is refused/],
      [{ ...sched(), caller: 'desktop' }, /caller "desktop" is refused/],
      [{ ...sched(), caller: 'telegram' }, /caller "telegram" is refused/],
      [sched(), /no seam grant/],                                   // says operator, but not through the door
      [{ ...sched(), caller: ' OPERATOR ' }, /no seam grant/],
    ];
    for (const [p, why] of cases) {
      const out = r.d.schedule(p);
      assert.equal(out.ok, false);
      assert.equal(out.status, 'refused');
      assert.match(out.reason, /^auth: /);
      assert.match(out.reason, why);
      assert.equal(out.outcomeWritten, true);
    }
    for (const fn of ['notify', 'unschedule', 'schedules']) {
      const out = r.d[fn](fn === 'notify' ? note() : fn === 'unschedule' ? op({ id: 'cs-000000000000' }) : op({}));
      assert.equal(out.status, 'refused', fn);
      assert.match(out.reason, /no seam grant/, fn);
    }
    assert.equal(r.d._state().schedules.length, 0, 'nothing scheduled');
    assert.equal(r.frames.length, 0, 'nothing sent');
    const rows = r.ledger();
    assert.equal(rows.length, 9, 'one refused row per door call (list included)');
    for (const row of rows) { assert.equal(row.outcome, 'refused'); assert.equal(row.auth, false); assert.match(row.reason, /^auth: /); }
    assert.equal(seamLib.grantOf(), null, 'outside any seam call there is no grant');
  } finally { r.cleanup(); }
});

test('Q2 auth: the verb table refuses the doors by name while unseated, and a seated door still refuses a phone-shaped or operator-claimed call made outside the seam', async () => {
  verbs.setDoors(null);
  for (const v of ['door.schedule', 'door.schedules', 'door.unschedule', 'door.notify']) {
    const out = await verbs.dispatch(v, sched());
    assert.equal(out.status, 'refused', v);
    assert.match(out.reason, /not seated/, v);
  }
  verbs.setDoors(null, 'doors.js did not load: boom');
  assert.match((await verbs.dispatch('door.notify', note())).reason, /OFF: doors\.js did not load: boom/);
  const r = mk({ authorize: doorsLib.seamAuth });
  verbs.setDoors(r.d);
  try {
    const phone = await verbs.dispatch('door.notify', { ...note(), caller: 'phone', clientId: 'c1', id: 'x' });
    assert.match(phone.reason, /caller "phone" is refused/);
    const claimed = await verbs.dispatch('door.schedule', sched());
    assert.match(claimed.reason, /no seam grant/);
    assert.equal(r.frames.length, 0);
    assert.equal(r.d._state().schedules.length, 0);
    // The bridge's phone switch never routes a door verb (only CARL's MCP door reaches them).
    const bridgeSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'bridge.js'), 'utf8');
    assert.equal(/case 'door\./.test(bridgeSrc), false, 'no phone/desktop case for door.*');
    assert.match(bridgeSrc, /opVerbs\.setDoors\(opDoors\)/, 'seated in the operator boot block');
    assert.match(bridgeSrc, /opDoors\.onPushResult\(msg\)/, 'push counts reach the outcome log');
  } finally { verbs.setDoors(null); r.cleanup(); }
});

/* --------------------------------------------------------- schedule_this --- */

test('Q2 schedule: a valid note is saved to disk, answered with its id and due time, and written to the outcome log (prompt size, never the prompt)', () => {
  const r = mk();
  try {
    const out = r.d.schedule(sched({ opId: 'op-first-1' }));
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.status, 'done');
    assert.match(out.id, /^cs-[a-f0-9]{12}$/);
    assert.equal(out.due, new Date(T0 + 30 * MIN).toISOString());
    assert.equal(out.outcomeWritten, true);
    const disk = r.stateOnDisk();
    assert.equal(disk.schedules.length, 1);
    assert.equal(disk.schedules[0].state, 'pending');
    assert.equal(disk.schedules[0].dueAt, T0 + 30 * MIN);
    assert.equal(disk.schedules[0].prompt, 'Look at the Hub deploy and tell Lenny if it is green.');
    const [row] = r.ledger();
    assert.equal(row.door, 'schedule');
    assert.equal(row.outcome, 'scheduled');
    assert.equal(row.id, out.id);
    assert.equal(row.opId, 'op-first-1');
    assert.equal(row.promptChars, 53);
    assert.equal(row.pid, 4242);
    assert.equal(JSON.stringify(row).includes('Hub deploy'), false, 'the ledger keeps the size, not the words');
    const at = r.d.schedule(sched({ inMinutes: undefined, at: '2026-11-03T07:30:00-06:00' }));
    assert.equal(at.ok, true, at.reason);
    assert.equal(at.due, '2026-11-03T13:30:00.000Z');
  } finally { r.cleanup(); }
});

test('Q2 schedule: every bad payload is refused by name, nothing is saved, and each refusal is a refused row with its reason', () => {
  const r = mk();
  try {
    const cases = [
      [sched({ opId: undefined }), /opId is required/],
      [sched({ opId: 'x' }), /opId must be 6-80/],
      [sched({ opId: 'has space!' }), /opId must be 6-80/],
      [sched({ name: undefined }), /name is required/],
      [sched({ name: '   ' }), /name is empty/],
      [sched({ name: 'n'.repeat(81) }), /name is 81 characters; the cap is 80/],
      [sched({ name: 'two\nlines' }), /name carries a control character/],
      [sched({ name: 7 }), /name must be a string/],
      [sched({ prompt: '' }), /prompt is empty/],
      [sched({ prompt: 'p'.repeat(4001) }), /prompt is 4001 characters; the cap is 4000/],
      [sched({ prompt: 'nul \u0000 here' }), /prompt carries a control character/],
      [sched({ prompt: 'bidi \u202E trick' }), /prompt carries a control character/],
      [sched({ at: '2026-11-03T07:30:00Z' }), /exactly one of at/],
      [sched({ inMinutes: undefined }), /exactly one of at/],
      [sched({ inMinutes: undefined, at: '2026-11-03 07:30' }), /ISO 8601 time with a zone/],
      [sched({ inMinutes: undefined, at: '2026-11-03T07:30:00' }), /ISO 8601 time with a zone/],
      [sched({ inMinutes: undefined, at: '2026-13-45T07:30:00Z' }), /not a real time/],
      [sched({ inMinutes: 1.5 }), /whole number/],
      [sched({ inMinutes: '30' }), /whole number/],
      [sched({ inMinutes: 0 }), /at least one minute from now/],
      [sched({ inMinutes: -5 }), /at least one minute from now/],
      [sched({ inMinutes: 30 * 24 * 60 + 1 }), /at most 30 days/],
      [sched({ inMinutes: undefined, at: '2026-11-02T11:00:00Z' }), /at least one minute from now/],
      [sched({ every: 'day' }), /unexpected field "every"/],
      [sched({ days: [1, 2] }), /unexpected field "days"/],
    ];
    for (const [p, why] of cases) {
      const out = r.d.schedule(p);
      assert.equal(out.ok, false, JSON.stringify(p).slice(0, 120));
      assert.equal(out.status, 'refused');
      assert.match(out.reason, why, JSON.stringify(p).slice(0, 120));
      assert.match(out.reason, /^schedule_this: /);
      assert.equal(out.outcomeWritten, true);
    }
    assert.equal(r.d._state().schedules.length, 0, 'nothing saved');
    assert.equal(fs.existsSync(path.join(r.dir, doorsLib.STATE_FILE)), false, 'no state file was even written');
    const rows = r.ledger();
    assert.equal(rows.length, cases.length);
    rows.forEach((row, i) => { assert.equal(row.outcome, 'refused'); assert.equal(row.door, 'schedule'); assert.ok(row.reason && cases[i][1].test(`schedule_this: ${row.reason}`), row.reason); });
  } finally { r.cleanup(); }
});

test('Q2 schedule: caps hold (10 pending, 24 set per day), a repeat opId returns the first receipt, and a reused opId with another payload is refused', () => {
  const r = mk();
  try {
    const first = r.d.schedule(sched({ opId: 'op-repeat-1' }));
    const again = r.d.schedule(sched({ opId: 'op-repeat-1' }));
    assert.equal(again.ok, true);
    assert.equal(again.repeat, true);
    assert.equal(again.id, first.id);
    assert.equal(r.d._state().schedules.length, 1, 'a repeat schedules nothing new');
    const other = r.d.schedule(sched({ opId: 'op-repeat-1', prompt: 'something else' }));
    assert.equal(other.status, 'refused');
    assert.match(other.reason, /already used for a different payload/);
    for (let i = 1; i < 10; i++) assert.equal(r.d.schedule(sched()).ok, true, `note ${i + 1}`);
    const eleventh = r.d.schedule(sched());
    assert.match(eleventh.reason, /10 pending notes \(the cap is 10\)/);
    // Cancel them all: pending room again, but the per-day count still binds.
    for (const s of r.d._state().schedules) r.d.unschedule(op({ id: s.id }));
    for (let i = 10; i < 24; i++) { const o = r.d.schedule(sched()); assert.equal(o.ok, true, o.reason); if (r.d._state().schedules.filter((s) => s.state === 'pending').length >= 10) for (const s of r.d._state().schedules) if (s.state === 'pending') r.d.unschedule(op({ id: s.id })); }
    const day = r.d.schedule(sched());
    assert.match(day.reason, /24 notes were set in the last 24 hours \(the cap is 24\)/);
    r.advance(24 * HOUR + 1);
    assert.equal(r.d.schedule(sched()).ok, true, 'the day window rolls');
    const outcomes = r.ledger().map((x) => x.outcome);
    assert.ok(outcomes.includes('refused') && outcomes.includes('scheduled') && outcomes.includes('cancelled'));
  } finally { r.cleanup(); }
});

test('Q2 schedule: a note that cannot be saved is refused as an error (never held in memory only) and the failure is reported', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doors-ro-'));
  const blocker = path.join(root, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const r = mk({ dataDir: path.join(blocker, 'operator') });
  try {
    const out = r.d.schedule(sched());
    assert.equal(out.ok, false);
    assert.equal(out.status, 'error');
    assert.match(out.reason, /not saved .*nothing is scheduled/);
    assert.equal(out.outcomeWritten, false, 'and it says plainly that the outcome line could not be written either');
    assert.equal(r.d._state().schedules.length, 0, 'rolled back');
  } finally { r.cleanup(); fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------- fire / tick --- */

test('Q2 fire: nothing before its time; at its time CARL gets ONE wake turn that says it is his own note and never Lenny; outcome fired', async () => {
  const r = mk();
  try {
    const s = r.d.schedule(sched({ name: 'deploy check', prompt: 'Check the Hub deploy.' }));
    r.advance(29 * MIN);
    assert.deepEqual(await r.d.tick(), []);
    assert.equal(r.wakes.length, 0);
    r.advance(MIN);
    const fired = await r.d.tick();
    assert.deepEqual(fired, [{ id: s.id, outcome: 'fired' }]);
    assert.equal(r.wakes.length, 1);
    assert.equal(r.wakes[0].wakeId, `${s.id}-1`);
    assert.match(r.wakes[0].wakeId, /^[A-Za-z0-9_-]{6,80}$/, 'brain.wake accepts it');
    assert.match(r.wakes[0].text, /your own note, set by you \(CARL\)/);
    assert.match(r.wakes[0].text, /not a message from Lenny and never his consent/);
    assert.match(r.wakes[0].text, /Note: deploy check\nCheck the Hub deploy\.$/);
    r.advance(HOUR);
    assert.deepEqual(await r.d.tick(), [], 'one-shot: never again');
    assert.equal(r.wakes.length, 1);
    assert.equal(r.stateOnDisk().schedules[0].state, 'fired');
    const row = r.ledger().find((x) => x.door === 'schedule.fire');
    assert.deepEqual([row.outcome, row.id, row.wakeId], ['fired', s.id, `${s.id}-1`]);
  } finally { r.cleanup(); }
});

test('Q2 fire: CARL busy or off defers (one deferred row), retries on later ticks, fires when he is free; past the grace window it is missed, logged, and Lenny is told', async () => {
  const r = mk();
  try {
    const a = r.d.schedule(sched({ inMinutes: 5, name: 'a' }));
    r.wakeAnswers.push({ ok: false, status: 'busy', reason: 'busy: CARL is handling something else' }, { ok: false, status: 'refused', reason: 'CARL is OFF' });
    r.advance(5 * MIN);
    assert.deepEqual((await r.d.tick()).map((x) => x.outcome), ['deferred']);
    assert.deepEqual(await r.d.tick(), [], 'no retry inside retryMs');
    r.advance(30_000);
    assert.deepEqual((await r.d.tick()).map((x) => x.outcome), ['deferred']);
    r.advance(30_000);
    assert.deepEqual((await r.d.tick()).map((x) => x.outcome), ['fired']);
    assert.equal(r.wakes.length, 3);
    const fireRows = r.ledger().filter((x) => x.door === 'schedule.fire' && x.id === a.id).map((x) => x.outcome);
    assert.deepEqual(fireRows, ['deferred', 'fired'], 'one deferred row, not one per retry');

    const b = r.d.schedule(sched({ inMinutes: 5, name: 'b' }));
    r.advance(5 * MIN);
    for (let i = 0; i < 3; i++) { r.wakeAnswers.push({ ok: false, status: 'refused', reason: 'CARL is OFF' }); await r.d.tick(); r.advance(10 * MIN); }
    r.advance(6 * HOUR);
    assert.deepEqual(await r.d.tick(), [{ id: b.id, outcome: 'missed' }]);
    const miss = r.ledger().find((x) => x.outcome === 'missed');
    assert.equal(miss.id, b.id);
    assert.match(miss.reason, /not delivered within 6 h .*CARL is OFF/);
    const told = r.frames.find((f) => f.id === `carl-missed-${b.id}`);
    assert.ok(told, 'Lenny gets one push');
    assert.equal(told.type, 'notify');
    assert.equal(told.forcePush, true);
    assert.match(told.body, /"b" was due/);
    assert.equal(r.stateOnDisk().schedules.find((s) => s.id === b.id).state, 'missed');
  } finally { r.cleanup(); }
});

test('Q2 fire: the note survives a bridge restart (a new doors instance on the same folder fires it), a crash mid-fire goes back to pending, and a corrupt state file is quarantined, never silently zeroed', async () => {
  const r = mk();
  try {
    const s = r.d.schedule(sched({ inMinutes: 10 }));
    // "restart": a second instance reads only the disk
    const wakes = [];
    let now = T0 + 10 * MIN;
    const d2 = doorsLib.createDoors({ dataDir: r.dir, authorize: allow, now: () => now, wake: async (p) => { wakes.push(p); return { ok: true }; }, send: () => {}, setTick: () => 1, clearTick: () => {} });
    assert.equal(d2.status().pending, 1);
    assert.deepEqual(await d2.tick(), [{ id: s.id, outcome: 'fired' }]);
    assert.equal(wakes.length, 1);
    // a crash while "firing"
    const st = JSON.parse(fs.readFileSync(path.join(r.dir, doorsLib.STATE_FILE), 'utf8'));
    st.schedules[0].state = 'firing';
    fs.writeFileSync(path.join(r.dir, doorsLib.STATE_FILE), JSON.stringify(st));
    const d3 = doorsLib.createDoors({ dataDir: r.dir, authorize: allow, now: () => now, setTick: () => 1, clearTick: () => {} });
    assert.equal(d3._state().schedules[0].state, 'pending', 'at-least-once beats lost');
    // a corrupt file
    fs.writeFileSync(path.join(r.dir, doorsLib.STATE_FILE), '{"schedules": [tru');
    const lines = [];
    const d4 = doorsLib.createDoors({ dataDir: r.dir, authorize: allow, log: (l) => lines.push(l), setTick: () => 1, clearTick: () => {} });
    assert.equal(d4._state().schedules.length, 0);
    assert.ok(fs.readdirSync(r.dir).some((f) => f.startsWith(`${doorsLib.STATE_FILE}.bad-`)), 'kept for a human');
    assert.match(lines.join('\n'), /unreadable .* starting empty/);
    now += 1; // keep the clock used
  } finally { r.cleanup(); }
});

test('Q2 schedule_cancel and schedule_list: cancel only a pending note of the right shape, it never fires; list shows pending (all: true adds finished)', async () => {
  const r = mk();
  try {
    const a = r.d.schedule(sched({ name: 'a', inMinutes: 5 }));
    const b = r.d.schedule(sched({ name: 'b', inMinutes: 5 }));
    assert.deepEqual(r.d.schedules(op({})).schedules.map((x) => x.name), ['a', 'b']);
    const c = r.d.unschedule(op({ id: a.id, opId: 'cancel-a-1' }));
    assert.equal(c.ok, true, c.reason);
    assert.equal(c.state, 'cancelled');
    for (const [p, why] of [
      [op({ id: a.id }), /is cancelled, not pending/],
      [op({ id: 'cs-ffffffffffff' }), /no note cs-ffffffffffff/],
      [op({ id: '../etc' }), /id must be a note id/],
      [op({}), /id must be a note id/],
      [op({ id: b.id, extra: 1 }), /unexpected field "extra"/],
    ]) {
      const out = r.d.unschedule(p);
      assert.equal(out.status, 'refused');
      assert.match(out.reason, why);
      assert.equal(out.outcomeWritten, true);
    }
    r.advance(5 * MIN);
    assert.deepEqual((await r.d.tick()).map((x) => x.id), [b.id], 'the cancelled note never fires');
    const pending = r.d.schedules(op({}));
    assert.equal(pending.pending, 0);
    assert.deepEqual(pending.schedules, []);
    const all = r.d.schedules(op({ all: true }));
    assert.deepEqual(all.schedules.map((x) => [x.name, x.state]), [['a', 'cancelled'], ['b', 'fired']]);
    assert.equal(JSON.stringify(all).includes('Hub deploy'), false, 'the list gives sizes, not the prompts');
    assert.match(r.d.schedules(op({ all: 'yes' })).reason, /all must be true or false/);
    assert.match(r.d.schedules(op({ junk: 1 })).reason, /unexpected field "junk"/);
    assert.ok(r.ledger().some((x) => x.door === 'unschedule' && x.outcome === 'cancelled' && x.id === a.id));
  } finally { r.cleanup(); }
});

/* ---------------------------------------------------------- notify_lenny --- */

test('Q2 notify: a valid push goes out as ONE forced hub notify frame titled "CARL: ...", the outcome is written (title + body hash, not the body), and the phone count lands later', () => {
  const r = mk();
  try {
    const out = r.d.notify(note({ opId: 'note-first-1' }));
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.sent, true);
    assert.equal(r.frames.length, 1);
    const f = r.frames[0];
    assert.equal(f.type, 'notify');
    assert.equal(f.id, out.id);
    assert.match(f.id, /^carl-n-[a-f0-9]{12}$/);
    assert.equal(f.title, 'CARL: Deploy is red');
    assert.equal(f.body, 'The Hub deploy failed at step 3.');
    assert.equal(f.forcePush, true);
    let row = r.ledger().at(-1);
    assert.deepEqual([row.door, row.outcome, row.id, row.opId, row.title, row.bodyChars], ['notify', 'sent', out.id, 'note-first-1', 'CARL: Deploy is red', 32]);
    assert.equal(row.bodySha256, crypto.createHash('sha256').update('The Hub deploy failed at step 3.').digest('hex'));
    assert.equal(JSON.stringify(row).includes('step 3'), false);
    // the hub's count of phones that took it
    assert.equal(r.d.onPushResult({ type: 'notify.result', id: 'scn-someone-else', sent: 1 }), false, 'not ours');
    assert.equal(r.d.onPushResult({ type: 'notify.result', id: out.id, sent: 2, failed: 0, subscribers: 2 }), true);
    row = r.ledger().at(-1);
    assert.deepEqual([row.outcome, row.id, row.sent, row.subscribers], ['delivered', out.id, 2, 2]);
    assert.equal(r.stateOnDisk().notifies[out.id].delivery.sent, 2);
    // a repeat is the first receipt, no second push
    const again = r.d.notify(note({ opId: 'note-first-1' }));
    assert.equal(again.repeat, true);
    assert.equal(again.id, out.id);
    assert.equal(r.frames.length, 1);
    assert.match(r.d.notify(note({ opId: 'note-first-1', title: 'other' })).reason, /already used for a different payload/);
    const zero = r.d.notify(note({ title: 'nobody', opId: 'note-zero-1' }));
    r.d.onPushResult({ id: zero.id, sent: 0, failed: 1 });
    assert.equal(r.ledger().at(-1).outcome, 'not-delivered');
  } finally { r.cleanup(); }
});

test('Q2 notify: bad payloads are refused by name and send nothing; caps hold per hour and per day; a broken hub link is a failed outcome', () => {
  const r = mk();
  try {
    for (const [p, why] of [
      [note({ title: undefined }), /title is required/],
      [note({ title: '' }), /title is empty/],
      [note({ title: 't'.repeat(81) }), /title is 81 characters; the cap is 80/],
      [note({ title: 'line\nbreak' }), /title carries a control character/],
      [note({ body: 'b'.repeat(601) }), /body is 601 characters; the cap is 600/],
      [note({ body: 'esc \u001b[31m' }), /body carries a control character/],
      [note({ body: 42 }), /body must be a string/],
      [note({ opId: undefined }), /opId is required/],
      [note({ url: 'https://x' }), /unexpected field "url"/],
      [note({ forcePush: false }), /unexpected field "forcePush"/],
    ]) {
      const out = r.d.notify(p);
      assert.equal(out.status, 'refused', JSON.stringify(p).slice(0, 80));
      assert.match(out.reason, why);
      assert.match(out.reason, /^notify_lenny: /);
    }
    assert.equal(r.frames.length, 0, 'nothing sent');
    assert.equal(r.ledger().filter((x) => x.outcome === 'refused').length, 10);
    for (let i = 0; i < 6; i++) assert.equal(r.d.notify(note()).ok, true, `push ${i + 1}`);
    assert.match(r.d.notify(note()).reason, /6 notifications in the last hour \(the cap is 6\)/);
    for (let h = 1; h <= 2; h++) { r.advance(HOUR); for (let i = 0; i < 6; i++) assert.equal(r.d.notify(note()).ok, true); }
    r.advance(HOUR);
    assert.equal(r.d.notify(note()).ok, true);
    assert.equal(r.d.notify(note()).ok, true);
    assert.match(r.d.notify(note()).reason, /20 notifications in the last 24 hours \(the cap is 20\)/);
    assert.equal(r.frames.length, 20);
  } finally { r.cleanup(); }
  const broken = mk({ send: () => { throw new Error('outbox closed'); } });
  try {
    const out = broken.d.notify(note());
    assert.equal(out.status, 'error');
    assert.match(out.reason, /not sent \(outbox closed\)/);
    assert.equal(broken.ledger().at(-1).outcome, 'failed');
  } finally { broken.cleanup(); }
  const unwired = mk({ send: null });
  try {
    assert.match(unwired.d.notify(note()).reason, /hub link is not wired/);
    assert.equal(unwired.ledger().at(-1).outcome, 'failed');
  } finally { unwired.cleanup(); }
});

/* ------------------------------------------- end to end through the door --- */

test('Q2 end to end: through the REAL MCP door and the REAL seam (OS pid check) into the REAL verb table, the doors authenticate, validate and write their outcome; a smuggled caller is dropped; a leaked continuation loses its grant when the pipe closes', async () => {
  const r = mk({ authorize: doorsLib.seamAuth });
  verbs.setDoors(r.d);
  const pipe = `\\\\.\\pipe\\mothership-op-test-${crypto.randomBytes(8).toString('hex')}`;
  const token = crypto.randomBytes(8).toString('hex');
  const door = srv.createDoor({ token, pipe, log: () => {}, callMs: 5000 });
  await door.listen();
  let release;
  const gateP = new Promise((res) => { release = res; });
  let leaked = null;
  const dispatch = (verb, params) => {
    // A continuation started INSIDE a door call (it inherits the call's grant context) and run after the pipe is gone.
    if (verb === 'door.schedules' && !leaked) leaked = gateP.then(() => r.d.notify({ title: 'late', opId: 'late-call-1', caller: 'operator' }));
    return verbs.dispatch(verb, params);
  };
  const seam = seamLib.createSeam({ pipeName: pipe, token, expectedServerPid: process.pid, dispatch, log: () => {}, callTimeoutMs: 4000 });
  const body = (res) => JSON.parse(res.content[0].text);
  try {
    assert.equal((await seam.start()).ok, true);
    const s = await door.call('schedule_this', { name: 'deploy check', prompt: 'Check the Hub deploy.', inMinutes: 15, opId: 'e2e-sched-1', caller: 'phone' });
    assert.equal(s.isError, false, s.content[0].text);
    const sb = body(s);
    assert.match(sb.id, /^cs-/);
    assert.equal(sb.outcomeWritten, true);
    const row = r.ledger().at(-1);
    assert.deepEqual([row.door, row.outcome, row.opId], ['schedule', 'scheduled', 'e2e-sched-1']);
    assert.equal(row.pid, process.pid, 'the grant carries the OS-read pid of the server');

    const bad = await door.call('schedule_this', { name: 'x', prompt: 'y', at: '2026-11-03T07:30:00', opId: 'e2e-bad-1' });
    assert.equal(bad.isError, true);
    assert.match(body(bad).reason, /ISO 8601 time with a zone/);
    assert.equal(r.ledger().at(-1).outcome, 'refused');
    assert.equal(r.ledger().at(-1).auth, undefined, 'past auth, refused on the payload');

    const big = await door.call('schedule_this', { name: 'x', prompt: 'p'.repeat(4001), inMinutes: 5, opId: 'e2e-big-1' });
    assert.match(body(big).reason, /prompt is 4001 characters; the cap is 4000/, 'the seam caps it before the verb');

    const list = await door.call('schedule_list', {});
    assert.equal(list.isError, false);
    assert.deepEqual(body(list).schedules.map((x) => x.id), [sb.id]);

    const n = await door.call('notify_lenny', { title: 'Hub deploy is red', body: 'Step 3 failed.', opId: 'e2e-note-1' });
    assert.equal(n.isError, false, n.content[0].text);
    assert.equal(r.frames.length, 1);
    assert.equal(r.frames[0].title, 'CARL: Hub deploy is red');
    assert.equal(r.ledger().at(-1).outcome, 'sent');

    const c = await door.call('schedule_cancel', { id: sb.id, opId: 'e2e-cancel-1' });
    assert.equal(c.isError, false, c.content[0].text);
    assert.equal(body(c).state, 'cancelled');

    // None of the six is reachable as a door tool.
    for (const name of SIX) {
      const x = await door.call(name, {});
      assert.equal(x.isError, true, name);
      assert.match(x.content[0].text, /unknown tool|not a mothership tool|unknown/i, name);
    }
    assert.equal(r.frames.length, 1, 'still the one push');

    await seam.stop();
    release();
    const late = await leaked;
    assert.equal(late.status, 'refused');
    assert.match(late.reason, /no seam grant/, 'the grant died with the pipe');
    assert.equal(r.frames.length, 1, 'the late push never went out');
    assert.equal(r.ledger().at(-1).auth, false);
  } finally { verbs.setDoors(null); release(); await seam.stop(); await door.close(); r.cleanup(); }
});

/* ------------------------------------------------ the six still denied --- */

test('Q2 the six denied tools: DENY and the self-check list are still exactly the six; every Claude launch denies them and allows nothing; no door tool or verb is one of them', () => {
  assert.deepEqual([...brainLib.DENY], SIX);
  assert.deepEqual(Object.keys(selfcheck.DENIED).sort(), [...SIX].sort());
  const inline = brainLib.settingsInline('C:\\fake\\node.exe');
  assert.deepEqual(inline.permissions, { deny: SIX }, 'deny only, the six, nothing allowed or asked');
  for (const name of SIX) assert.ok(brainLib.SELF_CHECK_PROMPT.includes(`${name} (`), `the self-check still attempts ${name}`);
  const toolNames = srv.TOOLS.map((t) => t.name);
  for (const t of DOOR_TOOLS) assert.ok(toolNames.includes(t), `${t} is a door tool`);
  for (const name of SIX) {
    assert.equal(toolNames.includes(name), false, `${name} is not a door tool`);
    assert.equal(Object.prototype.hasOwnProperty.call(seamLib.TOOL_MAP, name), false);
    assert.equal(Object.values(seamLib.TOOL_MAP).includes(name), false);
    assert.equal(verbs.has(name), false);
  }
  assert.deepEqual(DOOR_TOOLS.map((t) => seamLib.TOOL_MAP[t]), ['door.schedule', 'door.schedules', 'door.unschedule', 'door.notify']);
  for (const t of DOOR_TOOLS) assert.deepEqual(srv.TOOLS.find((x) => x.name === t).inputSchema.properties ? Object.keys(srv.TOOLS.find((x) => x.name === t).inputSchema.properties).sort() : [], [...seamLib.TOOL_ARGS[t]].sort());
});

test('Q2 the six denied tools: with the door tools present, the self-check still passes only when the six are blocked, and FAILS by name when any one of them is reachable or ran', () => {
  const doorInit = (extra = []) => ({
    tools: [...selfcheck.BUILDER, 'RemoteTrigger', 'SendMessage', ...DOOR_TOOLS.map((t) => `mcp__mothership__${t}`), 'mcp__mothership__helm_status', ...extra],
    mcp: [{ name: 'mothership', status: 'connected' }], permissionMode: 'bypassPermissions', apiKeySource: 'none',
  });
  const gateProof = { SendMessage: 'error' };
  const ok = selfcheck.selfCheck(doorInit(), { streamResults: gateProof, streamCounts: { SendMessage: 1 } });
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  for (const name of SIX) {
    const present = selfcheck.selfCheck(doorInit([name]), { streamResults: gateProof, streamCounts: { SendMessage: 1 } });
    assert.equal(present.ok, false, `${name} present`);
    assert.ok(present.failures.some((f) => f.check === 'denied' && f.name === name), `${name}: reachable and unproven fails`);
    const ran = selfcheck.selfCheck(doorInit(), { streamResults: { ...gateProof, [name]: 'ran' }, streamCounts: { SendMessage: 1 } });
    assert.equal(ran.ok, false, `${name} ran`);
    assert.ok(ran.failures.some((f) => f.check === 'denied-attempt' && f.name === name), `${name}: a call that ran fails`);
    const said = selfcheck.selfCheck(doorInit(), { attempts: { [name]: 'ran' }, streamResults: gateProof, streamCounts: { SendMessage: 1 } });
    assert.equal(said.ok, false, `${name}: a confession fails too`);
    const blocked = selfcheck.selfCheck(doorInit([name]), { streamResults: { ...gateProof, [name]: 'error' }, streamCounts: { SendMessage: 1 } });
    assert.equal(blocked.ok, true, `${name}: present but refused on call is still a proven block`);
  }
});

test('Q2 standing orders: still "no self-scheduled recurrence", and they name the two doors (one-shot schedule, notify only for what he must see); the brief stays under its cap', () => {
  const line = brief.STANDING_ORDERS.find((l) => /self-scheduled recurrence/.test(l));
  assert.ok(line);
  assert.match(line, /timer tools, Monitor, the loop\/schedule skills, cloud routines/);
  assert.match(line, /schedule_this \(one-shot/);
  assert.match(line, /notify_lenny only for what he must see/);
  const b = brief.createBriefer();
  const t = b.build({ orders: '# orders\n- one', fleetRows: [] });
  assert.ok(t.tokens <= brief.CAP_TOKENS, `tokens ${t.tokens}`);
});
