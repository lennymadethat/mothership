const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const verbs = require('./verbs.js');
const fleet = require('../fleet/agents.js');
const tt = require('../fleet/transcript-tail.js');

/* The verb table is the one contract. Slice 1 pins: two fleet verbs, both
 * read-only; slice 2 adds the eight hand.* rows (nine since 1.9.44: hand.closeLeftover); slice 3 adds fleet.events
 * (read-only). None needs a receipt; every
 * answer is law-2 shaped; refusals name their reason. The hand rows run
 * against lib/hand.fake-exe.js — never the real hand.exe. */

const NOW = Date.now();
const rec = (o) => ({
  pid: 1, sessionId: 'sid', cwd: 'C:\\w\\x', startedAt: NOW - 3600_000, updatedAt: NOW - 60_000,
  statusUpdatedAt: NOW - 30_000, status: 'idle', kind: 'interactive', entrypoint: 'cli',
  name: 'n', nameSource: 'derived', procStart: '1', bridgeSessionId: null, ...o,
});
const proc = (o) => ({ pid: 1, ppid: 9, mem: 1048576, kind: 'cli', headless: false, helper: false, cmd: '', ...o });

function setup() {
  const sessions = fs.mkdtempSync(path.join(os.tmpdir(), 'verbs-sessions-'));
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'verbs-projects-'));
  fs.writeFileSync(path.join(sessions, '71.json'), JSON.stringify(rec({ pid: 71, sessionId: 'mmmm-13-aaaa', name: 'COACH WORK' })));
  fs.writeFileSync(path.join(sessions, '72.json'), JSON.stringify(rec({ pid: 72, sessionId: 'nnnn-14-bbbb', name: 'twin' })));
  fs.writeFileSync(path.join(sessions, '73.json'), JSON.stringify(rec({ pid: 73, sessionId: 'oooo-15-cccc', name: 'twin' })));
  fs.writeFileSync(path.join(sessions, '74.json'), JSON.stringify(rec({ pid: 74, sessionId: 'pppp-16-dddd', name: 'junk' })));
  const dir = path.join(projects, tt.cwdSlug('C:\\w\\x'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mmmm-13-aaaa.jsonl'), [
    JSON.stringify({ type: 'user', timestamp: '2026-10-02T10:00:00Z', message: { role: 'user', content: 'hello' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-10-02T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi there.' }] } }),
    JSON.stringify({ type: 'system', subtype: 'away_summary', timestamp: '2026-10-02T10:01:00Z', content: 'We fixed the thing.' }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'pppp-16-dddd.jsonl'), 'garbage\nmore garbage\n');
  fleet.configure({
    machineId: 'testbox', bridgePid: 1, sessionsDir: sessions, projectsDir: projects,
    resolveClaude: () => 'C:\\definitely\\not\\here\\claude.exe',
    claudeProcs: (cb) => cb({ procs: [proc({ pid: 71 }), proc({ pid: 72 }), proc({ pid: 73 }), proc({ pid: 74 })] }),
    bridgeToken: (cb) => cb({ il: 'Medium', elevated: false }),
    wrapStatus: () => ({ state: 'none' }), cards: () => [],
  });
  fleet.invalidate();
  return () => { fs.rmSync(sessions, { recursive: true, force: true }); fs.rmSync(projects, { recursive: true, force: true }); };
}

const HAND_VERBS = ['hand.act', 'hand.arm', 'hand.closeLeftover', 'hand.disarm', 'hand.proof', 'hand.release', 'hand.screenshot', 'hand.status', 'hand.tree'];

const OP_VERBS = ['op.desk', 'op.interrupt', 'op.orders.get', 'op.orders.set', 'op.probe', 'op.renew', 'op.say', 'op.start', 'op.status', 'op.stop', 'op.tell.allow', 'op.tell.policy'];

// Slice 5: fleet.await (read) and fleet.tell (refused by name: the relay lane is slice 9).
const TELL_VERBS = ['fleet.await', 'fleet.tell', 'fleet.tellAny'];

// Slice 6: spawn, wrap, close + the card hands and the desk receipt.
const SLICE6_VERBS = ['card.send', 'card.stop', 'desk.receipt', 'fleet.bgprobe', 'fleet.close', 'fleet.headroom', 'fleet.spawn', 'fleet.stop', 'fleet.wrap'];

// Slice 8b: the Agent Hub's eight agents (lib/operator/hub.js; its own tests in hub.test.js).
const HUB_VERBS = ['hub.agents', 'hub.ask', 'hub.thread'];

test('the table holds the three fleet reads, fleet.await + fleet.tell + fleet.tellAny, the nine hand verbs, the twelve op verbs, the nine slice-6 verbs and the three Hub verbs; only fleet.close is irreversible and needs a receipt', () => {
  const d = verbs.describe();
  assert.deepEqual(d.map((v) => v.name).sort(), ['fleet.events', 'fleet.list', 'fleet.peek', ...TELL_VERBS, ...HAND_VERBS, ...OP_VERBS, ...SLICE6_VERBS, 'card.model', ...HUB_VERBS,
    // Agent Core slice 25 (Q2): CARL's schedule and notify doors.
    'door.schedule', 'door.schedules', 'door.unschedule', 'door.notify'].sort());
  for (const v of d) {
    const close = v.name === 'fleet.close';
    assert.equal(v.irreversible, close, `${v.name} irreversible`);
    assert.equal(v.needsSaid, close, `${v.name} needsSaid`);
  }
  for (const v of d) assert.equal(typeof v.params, 'object', `${v.name} lists its params`);
  assert.equal(verbs.has('fleet.tell'), true, 'present so it refuses by name, never "unknown verb"');
  assert.equal(verbs.has('claude.procs.kill'), false, 'the unchecked kill never joins the table');
});

test('an unknown verb is refused by name, never thrown', async () => {
  const r = await verbs.dispatch('fleet.nuke', { sessionId: 'x' });
  assert.deepEqual(r, { ok: false, status: 'refused', reason: 'unknown verb fleet.nuke' });
});

test('fleet.list returns the law-2 shape with the reader named', async () => {
  const cleanup = setup();
  const r = await verbs.dispatch('fleet.list', { fresh: true, light: true });
  assert.equal(r.ok, true);
  assert.ok(['done', 'partial'].includes(r.status));
  assert.equal(r.status, 'partial', 'the CLI read failed in this test → partial, by name');
  assert.match(r.reason, /registry fallback/);
  assert.equal(r.bridge.il, 'Medium');
  assert.equal(r.counts.peers, 4);
  cleanup();
});

test('fleet.peek by id: labelled fallback tail, last message verbatim, empty events explained', async () => {
  const cleanup = setup();
  const r = await verbs.dispatch('fleet.peek', { sessionId: 'mmmm-13-aaaa', lines: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.equal(r.name, 'COACH WORK');
  assert.equal(r.tail.label, 'internal format, fallback');
  assert.equal(r.tail.parsed, 3);
  assert.deepEqual(r.lastMessage, { text: 'We fixed the thing.', ts: '2026-10-02T10:01:00Z', source: 'away_summary' });
  assert.deepEqual(r.events, []);
  assert.match(r.eventsNote, /^event bus OFF: /, 'the bus is not started in this test, and the note says so');
  cleanup();
});

test('fleet.peek by a colliding name is refused: pick by id', async () => {
  const cleanup = setup();
  const r = await verbs.dispatch('fleet.peek', { name: 'twin' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /name ambiguous: 2 sessions are "twin" — pick by id/);
  cleanup();
});

test('fleet.peek names a missing transcript and a changed format', async () => {
  const cleanup = setup();
  const missing = await verbs.dispatch('fleet.peek', { sessionId: 'nnnn-14-bbbb' });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'error');
  assert.equal(missing.reason, 'transcript not found');
  assert.deepEqual(missing.tail.lines, []);
  const junk = await verbs.dispatch('fleet.peek', { sessionId: 'pppp-16-dddd' });
  assert.equal(junk.ok, false);
  assert.match(junk.reason, /format changed: 0 lines parsed/);
  const unknown = await verbs.dispatch('fleet.peek', { sessionId: 'zzzz' });
  assert.equal(unknown.status, 'refused');
  assert.match(unknown.reason, /unknown sessionId/);
  cleanup();
});

test('fleet.peek resolves bridge cards by stable id, key and exact name without changing process-control resolution', async () => {
  const cleanup = setup();
  const card = { key: 'fleet-count', sessionId: 'card:fleet-count', nativeSessionId: 'native-codex', short: 'fleet-count', name: 'fleet:count', kind: 'card' };
  const calls = [];
  fleet.configure({ cards: () => [card] });
  verbs.setFleetOps({ peekCard: p => { calls.push(p); return { ok: true, status: 'done', kind: 'card', answer: '42' }; } });
  try {
    for (const params of [{ sessionId: card.sessionId }, { sessionId: card.key }, { name: card.name }, { sessionId: card.nativeSessionId }]) {
      const r = await verbs.dispatch('fleet.peek', params);
      assert.equal(r.ok, true);
      assert.equal(r.kind, 'card');
    }
    assert.deepEqual(calls, Array(4).fill({ key: 'fleet-count', lines: 40 }));
    assert.equal((await fleet.resolveTarget({ sessionId: card.sessionId })).ok, false, 'default resolver never turns a card into a process target');
    card.name = 'COACH WORK'; fleet.invalidate();
    assert.match((await verbs.dispatch('fleet.peek', { name: card.name })).reason, /name ambiguous/);
    verbs.setFleetOps({});
    assert.match((await verbs.dispatch('fleet.peek', { sessionId: card.sessionId })).reason, /card reader/);
  } finally { verbs.setFleetOps({}); cleanup(); }
});

test('peek lines are capped at the table maximum', async () => {
  const cleanup = setup();
  const r = await verbs.dispatch('fleet.peek', { sessionId: 'mmmm-13-aaaa', lines: 99999 });
  assert.equal(r.ok, true);
  assert.ok(r.tail.lines.length <= verbs.MAX_PEEK_LINES);
  cleanup();
});

test('a verb that throws comes back as an error row, not an exception', async () => {
  verbs.TABLE['fleet.boom'] = { name: 'fleet.boom', params: {}, irreversible: false, needsSaid: false, run: async () => { throw new Error('kaboom'); } };
  const r = await verbs.dispatch('fleet.boom', {});
  delete verbs.TABLE['fleet.boom'];
  assert.deepEqual(r, { ok: false, status: 'error', reason: 'fleet.boom threw: kaboom' });
});


/* ---- slice 3: fleet.events + the peek overlay, against the REAL bus on a
 * temp folder (never ~/.mothership). The bus is started per test and reset
 * after, so the slice-1 tests above see it OFF. ---- */

const events = require('../fleet/events.js');

function busSetup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verbs-events-'));
  const dir = path.join(root, 'fleet-events');
  events._internals.reset();
  events.configure({
    dir, cursorPath: path.join(root, 'data', 'fleet-events-cursor.json'), settingsPath: path.join(root, 'no-settings.json'),
    agentsList: async () => ({ ok: false, reason: 'not in tests' }), pollMs: 0, pokeMs: 0, log: () => {}, emit: () => {},
  });
  const started = events.start();
  assert.equal(started.ok, true, started.reason);
  // Named for TODAY (local date), as the hook names it. A fixed day name is a
  // time bomb with the real clock: two days later pass() treats the file as a
  // cold day-file (stat once a minute) and a second pass in the same test reads
  // nothing (CI, 2026-10-04: `3 !== 50`).
  const d = new Date();
  const file = path.join(dir, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`);
  const write = (event, sessionId, payload = {}) => {
    const ms = Date.now();
    fs.appendFileSync(file, JSON.stringify({ v: 1, at: new Date(ms).toISOString(), ms, ppid: 71, pid: 9, event, sessionId, payload: { hook_event_name: event, session_id: sessionId, ...payload } }) + '\n');
  };
  return { write, pass: () => events._internals.pass(), done: () => { events._internals.reset(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test('fleet.events is in the table, read-only, and relays events.list as it answers', async () => {
  const v = verbs.describe().find((x) => x.name === 'fleet.events');
  assert.ok(v, 'the verb exists');
  assert.equal(v.irreversible, false);
  assert.equal(v.needsSaid, false);
  for (const k of ['since', 'sessionId', 'kinds', 'limit']) assert.ok(k in v.params, `params name ${k}`);
  const bus = busSetup();
  bus.write('SessionStart', 'mmmm-13-aaaa', { source: 'startup' });
  bus.write('UserPromptSubmit', 'mmmm-13-aaaa', { prompt: 'hi', source: 'user' });
  bus.write('Stop', 'mmmm-13-aaaa', { last_assistant_message: 'Done.' });
  bus.write('Stop', 'nnnn-14-bbbb', { last_assistant_message: 'Other.' });
  assert.equal(bus.pass(), 4);
  const r = await verbs.dispatch('fleet.events', { sessionId: 'mmmm-13-aaaa', limit: 10, type: 'fleet.events', id: 'frame-1' });
  assert.deepEqual(r, events.list({ sessionId: 'mmmm-13-aaaa', limit: 10 }), 'the row passes only its params through; the answer is events.list verbatim');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.deepEqual(r.events.map((e) => e.event), ['SessionStart', 'UserPromptSubmit', 'Stop']);
  assert.equal(r.bus.active, true);
  const after = await verbs.dispatch('fleet.events', { since: r.events[0].seq, kinds: 'Stop' });
  assert.deepEqual(after.events.map((e) => e.sessionId), ['mmmm-13-aaaa', 'nnnn-14-bbbb']);
  const bad = await verbs.dispatch('fleet.events', { since: 'yesterday' });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'refused');
  assert.match(bad.reason, /since must be a seq number/);
  bus.done();
});

test('fleet.peek carries the session\'s hook ring (newest last) and no OFF note while the bus runs', async () => {
  const cleanup = setup();
  const bus = busSetup();
  bus.write('UserPromptSubmit', 'mmmm-13-aaaa', { prompt: 'go', source: 'user' });
  bus.write('Notification', 'mmmm-13-aaaa', { notification_type: 'permission_prompt', message: 'needs Bash' });
  bus.write('Stop', 'mmmm-13-aaaa', { last_assistant_message: 'All set.' });
  bus.pass();
  const r = await verbs.dispatch('fleet.peek', { sessionId: 'mmmm-13-aaaa', lines: 10 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.events.map((e) => e.event), ['UserPromptSubmit', 'Notification', 'Stop']);
  assert.ok(r.events[0].seq < r.events[2].seq, 'newest last');
  assert.equal(r.events[1].type, 'permission_prompt');
  assert.equal(r.eventsNote, undefined, 'the bus is on and heard this session — nothing to explain');
  const quiet = await verbs.dispatch('fleet.peek', { sessionId: 'nnnn-14-bbbb' });
  assert.deepEqual(quiet.events, [], 'a failed tail still answers the events part');
  assert.match(quiet.eventsNote, /^none-yet: no event from this session yet/);
  // The ring is capped at 50 for peek.
  for (let i = 0; i < 60; i++) bus.write('UserPromptSubmit', 'mmmm-13-aaaa', { prompt: `p${i}` });
  bus.pass();
  const full = await verbs.dispatch('fleet.peek', { sessionId: 'mmmm-13-aaaa', lines: 10 });
  assert.equal(full.events.length, 50);
  bus.done();
  cleanup();
});

test('fleet.peek says `event bus OFF: <reason>` only when the bus is off', async () => {
  const cleanup = setup();
  events._internals.reset();
  const r = await verbs.dispatch('fleet.peek', { sessionId: 'mmmm-13-aaaa', lines: 10 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.events, []);
  assert.equal(r.eventsNote, 'event bus OFF: not started');
  const off = await verbs.dispatch('fleet.events', {});
  assert.equal(off.ok, false, 'a bus that is not listening is never an empty success');
  assert.equal(off.status, 'refused');
  assert.equal(off.reason, 'event bus OFF: not started');
  assert.equal(off.events, undefined);
  assert.equal(off.bus.active, false);
  assert.equal(off.bus.reason, 'not started');
  cleanup();
});

test('fleet.peek carries the Stop verbatim as lastStop, once', async () => {
  const cleanup = setup();
  const bus = busSetup();
  const big = 'y'.repeat(5000);
  bus.write('Stop', 'mmmm-13-aaaa', { last_assistant_message: big });
  bus.pass();
  const r = await verbs.dispatch('fleet.peek', { sessionId: 'mmmm-13-aaaa', lines: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.lastStop.text, big, 'peek is where the whole reply lives');
  bus.done();
  cleanup();
});

test('a broken events.js costs the bus, never the verb table: fleet.events refuses and peek names it', async () => {
  const Module = require('module');
  const verbsPath = require.resolve('./verbs.js');
  const realLoad = Module._load;
  delete require.cache[verbsPath];
  Module._load = function (request, parent, ...rest) {
    if (parent && parent.filename === verbsPath && request === '../fleet/events') throw new Error('Unexpected token }');
    return realLoad.call(this, request, parent, ...rest);
  };
  let broken;
  try { broken = require('./verbs.js'); } finally { Module._load = realLoad; delete require.cache[verbsPath]; }
  require('./verbs.js');   // the cache holds the healthy table again for any later test
  assert.ok(broken.has('fleet.list'), 'the table loaded');
  const r = await broken.dispatch('fleet.events', {});
  assert.deepEqual(r, { ok: false, status: 'refused', reason: 'event bus OFF: events.js did not load: Unexpected token }' });
  const cleanup = setup();
  const peek = await broken.dispatch('fleet.peek', { sessionId: 'mmmm-13-aaaa', lines: 10 });
  assert.equal(peek.ok, true);
  assert.deepEqual(peek.events, []);
  assert.equal(peek.eventsNote, 'event bus OFF: events.js did not load: Unexpected token }');
  cleanup();
});

/* ---- the hand rows, against the fake exe ---- */

const hand = require('../hand.js');
const { spawn } = require('child_process');
const crypto = require('crypto');

function handSetup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verbs-hand-'));
  const src = path.join(root, 'hand.cs');
  fs.writeFileSync(src, 'class Hand {}\n');
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'hand.exe'), 'fake');
  fs.writeFileSync(path.join(root, 'bin', 'hand.exe.src.sha256'), crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex'));
  hand._reset();
  hand.configure({
    exePath: path.join(root, 'bin', 'hand.exe'), srcPath: src, stampPath: path.join(root, 'bin', 'hand.exe.src.sha256'),
    buildScript: path.join(root, 'build-hand.ps1'), policyPath: path.join(__dirname, '..', '..', 'hand', 'policy.json'),
    shotsDir: path.join(root, 'shots'), provenPath: path.join(root, 'proven.json'), scratchDir: path.join(root, 'scratch'), cwd: root,
    // Never the real ledger: an arm scans Notepad and may write tabs.json.
    tabsPath: path.join(root, 'tabs.json'), proofsLog: path.join(root, 'proofs.jsonl'),
    bridgeToken: (cb) => cb({ il: 'High', elevated: true }),
    spawn: (cmd, args, opts) => spawn(process.execPath, [path.join(__dirname, '..', 'hand.fake-exe.js'), ...args], { ...opts, env: { ...process.env, FAKE_HAND: '{}' } }),
    build: (s, cb) => cb({ error: 'not in tests' }),
    emit: () => {}, log: () => {},
    timeouts: { shutdown: 400 },
  });
  return async () => { await hand.shutdown(); fs.rmSync(root, { recursive: true, force: true }); };
}

test('hand.release dispatches even while another caller holds the hand', async () => {
  const cleanup = handSetup();
  const a = await verbs.dispatch('hand.arm', { caller: 'phone', clientId: 'c-phone-1' });
  assert.equal(a.ok, true, a.reason);
  assert.equal(a.hand.holder, 'phone');
  const other = await verbs.dispatch('hand.disarm', { caller: 'operator' });
  assert.equal(other.status, 'busy');
  assert.equal(other.reason, 'busy: hand held by phone');
  const r = await verbs.dispatch('hand.release', { caller: 'operator' });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.equal(r.hand.armed, false);
  assert.equal(r.hand.holder, null);
  assert.ok(r.asOf && r.bridge && r.bridge.il === 'High');
  await cleanup();
});

test('hand verbs answer law-2 rows through dispatch, refusals by name', async () => {
  const cleanup = handSetup();
  const st = await verbs.dispatch('hand.status', {});
  assert.equal(st.ok, true);
  assert.equal(st.running, false, 'status never spawns the exe');
  const notArmed = await verbs.dispatch('hand.screenshot', { monitor: 1 });
  assert.deepEqual([notArmed.ok, notArmed.status, notArmed.reason], [false, 'refused', 'not armed']);
  await verbs.dispatch('hand.arm', {});
  const gated = await verbs.dispatch('hand.act', { opId: 'v1', action: 'type', target: { hwnd: 1 }, text: 'x' });
  assert.equal(gated.reason, 'no foreground right — press your grant key or use a pattern');
  const proof = await verbs.dispatch('hand.proof', { run: 'nonsense' });
  assert.equal(proof.status, 'refused');
  assert.match(proof.reason, /unknown proof run nonsense/);
  await cleanup();
});

/* ---- slice 4.3: CARL's op.* rows and the needsSaid verifier seam (D10) ---- */

test('op.start / op.say / op.stop refuse caller operator by name: the MCP door is read-only', async () => {
  for (const name of ['op.start', 'op.say', 'op.stop']) {
    const r = await verbs.dispatch(name, { caller: 'operator', text: 'x', clientMsgId: 'c' });
    assert.deepEqual(r, { ok: false, status: 'refused', reason: `${name} is not reachable through the MCP door (caller operator): the door is read-only` });
    const r2 = await verbs.dispatch(name, { caller: ' Operator ' });
    assert.equal(r2.status, 'refused', `${name} refuses any casing of operator`);
  }
});

test('op.status is reachable by caller operator and keeps the helmStatusStub keys', async () => {
  const stub = require('./pipe-seam.js').helmStatusStub();
  const r = await verbs.dispatch('op.status', { caller: 'operator' });
  assert.equal(r.ok, true);
  for (const k of Object.keys(stub)) assert.ok(Object.prototype.hasOwnProperty.call(r, k), `op.status carries ${k}`);
  assert.equal(r.state, 'off', 'the unconfigured brain (cfg.operator OFF) reads off');
  assert.equal(r.reason, 'CARL is OFF (cfg.operator.enabled is not true)');
  assert.equal(r.displayName, 'CARL');
});

test('op.start / op.say from the phone reach the brain, which refuses while CARL is OFF', async () => {
  const a = await verbs.dispatch('op.start', {});
  assert.deepEqual([a.ok, a.status, a.reason], [false, 'refused', 'CARL is OFF (cfg.operator.enabled is not true)']);
  const b = await verbs.dispatch('op.say', { text: 'hi', clientMsgId: 'c1' });
  assert.equal(b.reason, 'CARL is OFF (cfg.operator.enabled is not true)');
  const c = await verbs.dispatch('op.stop', {});
  assert.equal(c.ok, true, 'stopping an OFF CARL is a no-op success');
});

test('needsSaid: an unseated verifier refuses, a seated ok passes, a seated refusal refuses, operator never passes', async () => {
  let ran = 0;
  verbs.TABLE['test.consent'] = { name: 'test.consent', params: {}, irreversible: true, needsSaid: true, run: async () => { ran++; return { ok: true, status: 'done', reason: null }; } };
  try {
    verbs.setSaidVerifier(null);
    const a = await verbs.dispatch('test.consent', { saidId: 's1' });
    assert.deepEqual(a, { ok: false, status: 'refused', reason: "test.consent needs Lenny's consent (saidId) and no consent verifier is seated" });
    const seen = [];
    verbs.setSaidVerifier(async (q) => { seen.push(q); return q.params.saidId === 'good' ? { ok: true } : { ok: false, reason: 'no passkey tap' }; });
    const b = await verbs.dispatch('test.consent', { saidId: 'good' });
    assert.equal(b.ok, true);
    assert.equal(ran, 1);
    assert.deepEqual(seen[0], { verb: 'test.consent', params: { saidId: 'good' } });
    const c = await verbs.dispatch('test.consent', { saidId: 'bad' });
    assert.deepEqual(c, { ok: false, status: 'refused', reason: 'test.consent: consent not verified: no passkey tap' });
    const d = await verbs.dispatch('test.consent', { saidId: 'good', caller: 'operator' });
    assert.equal(d.status, 'refused');
    assert.match(d.reason, /operator caller can never give it/);
    verbs.setSaidVerifier(async () => { throw new Error('boom'); });
    const e = await verbs.dispatch('test.consent', { saidId: 'good' });
    assert.match(e.reason, /consent not verified: the verifier threw: boom/);
    assert.equal(ran, 1, 'only the verified call ran');
  } finally {
    verbs.setSaidVerifier(null);
    delete verbs.TABLE['test.consent'];
  }
});

/* ---- slice 4.4: op.desk / op.orders.get / op.orders.set / op.interrupt rows ---- */

test('op.orders.set / op.interrupt refuse caller operator by name; op.desk names the desk as Lenny\'s', async () => {
  for (const name of ['op.orders.set', 'op.interrupt']) {
    const r = await verbs.dispatch(name, { caller: 'operator', text: 'x', baseRev: '1' });
    assert.deepEqual(r, { ok: false, status: 'refused', reason: `${name} is not reachable through the MCP door (caller operator): the door is read-only` });
    assert.equal((await verbs.dispatch(name, { caller: ' OPERATOR ' })).status, 'refused', `${name} refuses any casing of operator`);
  }
  const d = await verbs.dispatch('op.desk', { caller: 'operator' });
  assert.deepEqual(d, { ok: false, status: 'refused', reason: "op.desk is Lenny's (phone or desktop): it is not reachable through the MCP door (caller operator)" });
});

test('the 4.4 rows reach the brain, which refuses all four by name while CARL is OFF (op.orders.get even through the door)', async () => {
  const OFF = 'CARL is OFF (cfg.operator.enabled is not true)';
  for (const [name, p] of [['op.desk', { tail: 5 }], ['op.orders.get', {}], ['op.orders.get', { caller: 'operator' }], ['op.orders.set', { text: 'x', baseRev: '1' }], ['op.interrupt', {}]]) {
    const r = await verbs.dispatch(name, p);
    assert.deepEqual([r.ok, r.status, r.reason], [false, 'refused', OFF], name);
  }
  const rows = Object.fromEntries(verbs.describe().map((v) => [v.name, v]));
  assert.deepEqual(Object.keys(rows['op.desk'].params).sort(), ['sinceTs', 'tail']);
  assert.deepEqual(Object.keys(rows['op.orders.set'].params).sort(), ['baseRev', 'text']);
  assert.deepEqual(rows['op.orders.get'].params, {});
  assert.deepEqual(rows['op.interrupt'].params, {});
});

/* ---- slice 5: fleet.await, fleet.tell, op.tell.policy, op.tell.allow ---- */

const tellLib = require('./tell.js');

test('fleet.tell is refused by name and points at the two real routes: SendMessage for Claude, fleet.tellAny for the other CLIs', async () => {
  for (const caller of [undefined, 'phone', 'operator']) {
    const r = await verbs.dispatch('fleet.tell', { caller, sessionId: 'x', text: 'hi' });
    assert.deepEqual(r, { ok: false, status: 'refused', reason: 'fleet.tell is not a verb: Claude sessions use the native SendMessage, other CLIs use fleet.tellAny (session_tell)' });
  }
});

test('fleet.await refuses by name while no tell ledger runs (CARL OFF), and reads it once one does — caller operator included', async () => {
  tellLib._reset();
  const off = await verbs.dispatch('fleet.await', { caller: 'operator', to: 'peer-one' });
  assert.deepEqual(off, { ok: false, status: 'refused', reason: 'fleet.await: the tell ledger is not running (CARL is OFF, so no send was made)' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verbs-tell-'));
  try {
    const sid = 'aaaaaaaa-1111-4000-8000-000000000001';
    const t0 = Date.now();
    // The target picked the message up (its cross-session prompt: sender pipe +
    // body hash, never the text), then its Stop: that Stop is the reply.
    const pick = { at: new Date(t0 - 5).toISOString(), ms: t0 - 5, from: null, fromName: 'OPERATOR', bodySha: require('../fleet/events.js').bodySha('date?'), bodyChars: 5 };
    const t = tellLib.configure({
      dataDir: dir,
      registry: () => [{ pid: 1, sessionId: sid, name: 'peer-one', status: 'idle', entrypoint: 'cli' }],
      events: { overlayFor: () => ({ peerPrompts: [pick], lastStop: { at: new Date(t0 + 5).toISOString(), text: 'It is Thursday.' }, mixed: false, lastEvent: { event: 'Stop' } }) },
    });
    t.recordSend({ toolUseId: 'toolu_v1', to: 'peer-one', text: 'date?', ts: t0 - 10 });
    t.recordResult({ toolUseId: 'toolu_v1', isError: false, text: '{"success":true,"message":"queued there","msg_id":"m"}' });
    const r = await verbs.dispatch('fleet.await', { caller: 'operator', toolUseId: 'toolu_v1', waitMs: 1000, type: 'fleet.await', id: 'frame-9' });
    assert.equal(r.ok, true);
    assert.equal(r.state, 'replied');
    assert.equal(r.reply.text, 'It is Thursday.');
    assert.equal(r.id, undefined, 'no reply key may overwrite the hub frame id');
    const v = verbs.describe().find((x) => x.name === 'fleet.await');
    assert.deepEqual(Object.keys(v.params).sort(), ['opId', 'to', 'toolUseId', 'waitMs']);
  } finally { tellLib._reset(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('op.tell.allow refuses caller operator (any casing) and writes nothing; op.tell.policy is a read the door may make', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verbs-policy-'));
  tellLib._reset();
  try {
    tellLib.configure({ dataDir: dir });
    for (const caller of ['operator', ' Operator ']) {
      const r = await verbs.dispatch('op.tell.allow', { caller, allow: ['anyone'], proven: true });
      assert.deepEqual(r, { ok: false, status: 'refused', reason: "op.tell.allow is Lenny's (phone or desktop): it is not reachable through the MCP door (caller operator)" });
    }
    assert.deepEqual(fs.readdirSync(dir), [], 'nothing written, not even an op row');
    const none = await verbs.dispatch('op.tell.policy', { caller: 'operator' });
    assert.deepEqual([none.ok, none.policy], [true, null]);
    assert.match(none.reason, /no policy file: the gate refuses every SendMessage/);
  } finally { tellLib._reset(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('op.tell.allow from the phone: atomic write the gate reads, one op row, then op.tell.policy shows it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verbs-policy-'));
  tellLib._reset();
  try {
    tellLib.configure({ dataDir: dir });
    const r = await verbs.dispatch('op.tell.allow', { allow: ['scratch-peer', 'scratch-prompting'], now: { 'scratch-prompting': 60 }, id: 'req-1', clientId: 'c1', type: 'op.tell.allow' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.status, 'done');
    assert.deepEqual(r.policy.allow, ['scratch-peer', 'scratch-prompting']);
    assert.equal(r.policy.proven, false);
    assert.ok(r.policy.now['scratch-prompting'] > Date.now());
    assert.equal(r.id, undefined);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['actions.jsonl', 'tell-policy.json'], 'no temp file left behind');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'tell-policy.json'), 'utf8'));
    assert.deepEqual(onDisk.allow, ['scratch-peer', 'scratch-prompting']);
    const ops = fs.readFileSync(path.join(dir, 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(ops.length, 1);
    assert.equal(ops[0].verb, 'op.tell.allow');
    assert.equal(ops[0].caller, 'phone');
    const bad = await verbs.dispatch('op.tell.allow', { allow: 'scratch-peer', id: 'req-2' });
    assert.deepEqual([bad.ok, bad.status], [false, 'refused']);
    const got = await verbs.dispatch('op.tell.policy', {});
    assert.deepEqual(got.policy.allow, ['scratch-peer', 'scratch-prompting'], 'the refused patch changed nothing');
    const gate = await import(require('url').pathToFileURL(path.join(__dirname, '..', '..', 'scripts', 'sendmessage-gate.mjs')).href);
    assert.deepEqual(gate.readPolicy(dir).allow, ['scratch-peer', 'scratch-prompting'], 'the gate reads exactly what the verb wrote');
  } finally { tellLib._reset(); fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---- slice 6: spawn, wrap, close, the card hands and the consent verifier.
 * Every hand is a fake seated through setFleetOps; the closer and spawner are
 * fakes that record what they were asked. The desk is the real said.js on a
 * temp folder, written through its own client door. Nothing kills or spawns. ---- */

const { createDesk } = require('./said.js');

function deskRig(t0 = 1_760_000_000_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verbs-desk-'));
  let clock = t0;
  const desk = createDesk({ dataDir: dir, now: () => clock });
  const door = desk.claimClientDoor();
  let n = 0;
  const say = (text, client = 'phone') => door.say({ text, clientMsgId: `c-${++n}`, caller: client }).saidId;
  const resolve = async ({ sessionId, name }) => {
    const rows = [{ sessionId: 'aaaa1111-2222-3333-4444-555566667777', short: 'aaaa1111', name: 'scratch-peer' }];
    const row = rows.find((r) => (sessionId && (r.sessionId === sessionId || r.short === sessionId)) || (name && r.name === name));
    return row ? { ok: true, row } : { ok: false, reason: 'unknown' };
  };
  const consent = verbs.createDeskVerifier({ readDesk: (q) => desk.read(q), resolve, now: () => clock });
  return {
    dir, desk, say, consent,
    tick: (ms) => { clock += ms; },
    cleanup: () => { desk.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

const SID6 = 'aaaa1111-2222-3333-4444-555566667777';

test('slice 6: with nothing seated every new verb refuses by name (never "unknown verb"), and a load error is named', async () => {
  verbs.setFleetOps(null);
  try {
    for (const [name, piece] of [['fleet.headroom', 'headroom'], ['fleet.spawn', 'spawner'], ['fleet.wrap', 'closer'], ['card.send', 'card hands'], ['card.stop', 'card hands'], ['desk.receipt', 'desk reader']]) {
      const r = await verbs.dispatch(name, { key: 'k', text: 'hi', sessionId: SID6, opId: 'o', target: 'x' });
      assert.equal(r.status, 'refused', name);
      assert.equal(r.reason, `${name}: ${piece} is not running (CARL is OFF: the slice-6 hands are seated only when cfg.operator.enabled is true)`);
    }
    verbs.setFleetOps({ loadErrors: { spawner: "Cannot find module './spawn'" } });
    const s = await verbs.dispatch('fleet.spawn', { repo: 'C:\\x', name: 'w', task: 't', opId: 'o' });
    assert.equal(s.reason, "fleet.spawn: spawner did not load: Cannot find module './spawn'");
  } finally { verbs.setFleetOps(null); }
});

test('fleet.close through verbs: refused with no verifier seated; the operator caller takes its own path (refused by name while the operator closer is unseated) and the phone closer never runs for it', async () => {
  const calls = [];
  verbs.setFleetOps({ closer: { close: async (p) => { calls.push(p); return { ok: true, status: 'done', reason: null }; } } });
  try {
    verbs.setSaidVerifier(null);
    const a = await verbs.dispatch('fleet.close', { sessionId: SID6, saidId: 'said-1', opId: 'o1' });
    assert.deepEqual(a, { ok: false, status: 'refused', reason: "fleet.close needs Lenny's consent (saidId) and no consent verifier is seated" });
    verbs.setSaidVerifier(async () => ({ ok: true }));
    for (const caller of ['operator', ' OPERATOR ']) {
      const b = await verbs.dispatch('fleet.close', { sessionId: SID6, saidId: 'said-1', opId: 'o1', caller });
      assert.deepEqual(b, { ok: false, status: 'refused', reason: 'fleet.close: operator closer is not running (CARL is OFF: the slice-6 hands are seated only when cfg.operator.enabled is true)' });
    }
    assert.equal(calls.length, 0, 'the closer never ran');
    const c = await verbs.dispatch('fleet.close', { sessionId: SID6, saidId: 'said-1', opId: 'o1' });
    assert.equal(c.ok, true);
    assert.deepEqual(calls, [{ sessionId: SID6, name: undefined, pid: undefined, saidId: 'said-1', opId: 'o1', caller: 'phone' }]);
  } finally { verbs.setSaidVerifier(null); verbs.setFleetOps(null); }
});

test('the consent verifier: Lenny\'s own desk message, 10 minutes, names the target, says to close — each reason by name', async () => {
  const d = deskRig();
  try {
    const v = d.consent.verify;
    const P = (saidId) => ({ verb: 'fleet.close', params: { sessionId: SID6, saidId } });
    assert.deepEqual(await v(P(undefined)), { ok: false, reason: 'no Lenny receipt (no saidId: desk_receipt finds his message)' });
    assert.deepEqual(await v(P('said-made-up')), { ok: false, reason: 'no Lenny receipt (no desk message has that saidId)' });
    // A row that is not his phone or desktop (written behind the door's back).
    fs.appendFileSync(path.join(d.dir, 'desk.jsonl'), `${JSON.stringify({ kind: 'said', saidId: 'said-forged', client: 'operator', ts: 1_760_000_000_000, text: 'close scratch-peer', state: 'minted' })}\n`);
    assert.deepEqual(await v(P('said-forged')), { ok: false, reason: 'no Lenny receipt (that saidId is not his phone, desktop or Telegram message)' });
    const good = d.say('yes, close scratch-peer now');
    assert.deepEqual(await v(P(good)), { ok: true, saidId: good, ts: 1_760_000_000_000, text: 'yes, close scratch-peer now', clause: 'close scratch-peer now' });
    const byId = d.say('kill aaaa1111 please', 'desktop');
    assert.equal((await v(P(byId))).ok, true, 'a sessionId prefix names it too, from the desktop as well');
    const other = d.say('close the other one');
    assert.deepEqual(await v(P(other)), { ok: false, reason: 'receipt does not name scratch-peer' });
    const noWord = d.say('what is scratch-peer doing?');
    assert.deepEqual(await v(P(noWord)), { ok: false, reason: 'receipt does not say to close' });
    assert.equal((await v(P(d.say('please end scratch-peer')))).ok, true, '"end" counts');
    assert.equal((await v(P(d.say('send scratch-peer a note')))).reason, 'receipt does not say to close', '"send" is not "end"');
    d.tick(10 * 60_000);
    assert.equal((await v(P(good))).ok, true, 'exactly 10 minutes is inside the window');
    d.tick(60_000);
    assert.deepEqual(await v(P(good)), { ok: false, reason: 'receipt is 11 min old (limit 10)' });
    assert.deepEqual(await v({ verb: 'fleet.spawn', params: { saidId: good } }), { ok: false, reason: 'no consent rule for fleet.spawn' });
  } finally { d.cleanup(); }
});

test('the seated verifier through dispatch: a good receipt reaches the closer; a stale one is refused with its reason; operator never', async () => {
  const d = deskRig();
  const calls = [];
  verbs.setFleetOps({ closer: { close: async (p) => { calls.push(p); return { ok: true, status: 'done', reason: null, verifiedGone: true }; } } });
  verbs.setSaidVerifier(d.consent.verify);
  try {
    const sid = d.say('close scratch-peer');
    const ok = await verbs.dispatch('fleet.close', { sessionId: SID6, saidId: sid, opId: 'o-1' });
    assert.equal(ok.ok, true);
    assert.equal(calls.length, 1);
    const op = await verbs.dispatch('fleet.close', { sessionId: SID6, saidId: sid, opId: 'o-2', caller: 'operator' });
    assert.match(op.reason, /operator closer is not running/);
    d.tick(11 * 60_000);
    const stale = await verbs.dispatch('fleet.close', { sessionId: SID6, saidId: sid, opId: 'o-3' });
    assert.deepEqual(stale, { ok: false, status: 'refused', reason: 'fleet.close: consent not verified: receipt is 11 min old (limit 10)' });
    assert.equal(calls.length, 1);
  } finally { verbs.setSaidVerifier(null); verbs.setFleetOps(null); d.cleanup(); }
});

test('desk.receipt: the newest matching Lenny message in the window, or "no receipt" — and the door may read it', async () => {
  const d = deskRig();
  verbs.setFleetOps({ consent: d.consent });
  try {
    const none = await verbs.dispatch('desk.receipt', { target: 'scratch-peer', caller: 'operator' });
    assert.deepEqual(none, { ok: false, status: 'refused', reason: 'no receipt: no message from Lenny in the last 10 min names scratch-peer and says to close' });
    d.say('close scratch-peer');
    d.tick(1000);
    const newest = d.say('ok yes close scratch-peer', 'desktop');
    d.say('close something-else');
    const r = await verbs.dispatch('desk.receipt', { target: 'scratch-peer', caller: 'operator' });
    assert.equal(r.ok, true);
    assert.equal(r.saidId, newest);
    assert.equal(r.text, 'ok yes close scratch-peer');
    assert.equal(r.client, 'desktop');
    assert.equal(r.ageS, 0);
    assert.deepEqual(r.target, { name: 'scratch-peer', sessionId: SID6 });
    const byId = await verbs.dispatch('desk.receipt', { target: SID6 });
    assert.equal(byId.saidId, newest, 'a sessionId target resolves to its name');
    d.tick(10 * 60_000 + 1);
    const old = await verbs.dispatch('desk.receipt', { target: 'scratch-peer' });
    assert.match(old.reason, /^no receipt: /, 'outside the window it is gone');
    const bad = await verbs.dispatch('desk.receipt', {});
    assert.equal(bad.reason, 'target required (a sessionId or a session name)');
  } finally { verbs.setFleetOps(null); d.cleanup(); }
});

test('card.send honours noQueue (default on, off only when asked) and passes the busy refusal through by name; waitMs is capped', async () => {
  const sent = [];
  verbs.setFleetOps({
    sendCard: async (p) => {
      sent.push(p);
      if (p.noQueue) return { ok: false, status: 'busy', reason: `busy: card ${p.key} is mid-run (noQueue: not queued)` };
      return { ok: true, status: 'done', reason: null, key: p.key, queued: true, position: 1 };
    },
  });
  try {
    const a = await verbs.dispatch('card.send', { key: 'fleet-count', text: 'and the words?', caller: 'operator' });
    assert.deepEqual(a, { ok: false, status: 'busy', reason: 'busy: card fleet-count is mid-run (noQueue: not queued)' });
    assert.equal(sent[0].noQueue, true, 'noQueue is the default');
    assert.equal(sent[0].caller, 'operator');
    const b = await verbs.dispatch('card.send', { key: 'fleet-count', text: 'x', noQueue: false, waitMs: 999_999 });
    assert.equal(b.ok, true);
    assert.equal(sent[1].noQueue, false);
    assert.equal(sent[1].waitMs, verbs.MAX_CARD_WAIT_MS);
    const c = await verbs.dispatch('card.send', { key: 'k', text: '   ' });
    assert.equal(c.reason, 'card.send needs a key and text');
    assert.equal(sent.length, 2);
  } finally { verbs.setFleetOps(null); }
});

test('fleet.stop: an interactive session of Lenny\'s is refused by name; a card key reaches stopCard; CARL and agent-bridge are refused', async () => {
  const cleanup = setup();
  const stopped = [];
  verbs.setFleetOps({ stopCard: async ({ key }) => { stopped.push(key); return { ok: true, status: 'done', reason: null, stopped: true, how: 'claude.stop' }; }, cardForSession: () => null });
  try {
    const r = await verbs.dispatch('fleet.stop', { sessionId: 'mmmm-13-aaaa', caller: 'operator' });
    assert.deepEqual(r, { ok: false, status: 'refused', reason: verbs.STOP_INTERACTIVE });
    assert.equal(verbs.STOP_INTERACTIVE, 'interactive session: no documented interrupt — close or your Esc');
    const k = await verbs.dispatch('fleet.stop', { key: 'fleet-count', caller: 'operator' });
    assert.equal(k.ok, true);
    const cs = await verbs.dispatch('card.stop', { key: 'fleet-two' });
    assert.equal(cs.how, 'claude.stop');
    assert.deepEqual(stopped, ['fleet-count', 'fleet-two']);
    const none = await verbs.dispatch('fleet.stop', {});
    assert.equal(none.reason, 'fleet.stop needs a sessionId or a card key');
    const unknown = await verbs.dispatch('fleet.stop', { sessionId: 'zzzz' });
    assert.match(unknown.reason, /unknown sessionId/);
  } finally { verbs.setFleetOps(null); cleanup(); }
});

test('fleet.spawn / fleet.wrap / fleet.headroom pass through with the caller; fleet.bgprobe is Lenny\'s only', async () => {
  const seen = [];
  verbs.setFleetOps({
    spawner: {
      spawn: async (p) => { seen.push(['spawn', p]); return { ok: true, status: 'done', reason: null, sessionKey: 'fleet-count', drivable: true, lane: 'card' }; },
      probeBg: async (p) => { seen.push(['probe', p]); return { ok: true, status: 'done', reason: null, probe: false }; },
    },
    closer: { wrap: async (p) => { seen.push(['wrap', p]); return { ok: true, status: 'done', reason: null, state: 'saved', artifacts: ['a.md'], alreadySaved: false }; } },
    headroom: { verdict: async () => ({ ok: true, status: 'done', reason: null, verdict: 'tight', binding: 'meter unread', pct5h: '?', sentence: 'Tight: the Claude meter is unread.' }) },
  });
  try {
    const s = await verbs.dispatch('fleet.spawn', { repo: 'C:\\Users\\operator\\Documents\\agenthub-hub', name: 'count', task: 'count README lines', opId: 'o1', caller: 'operator', bogus: 1 });
    assert.equal(s.drivable, true);
    assert.deepEqual(seen[0], ['spawn', { repo: 'C:\\Users\\operator\\Documents\\agenthub-hub', name: 'count', task: 'count README lines', lane: 'card', provider: undefined, model: undefined, opId: 'o1', saidId: undefined, caller: 'operator' }]);
    const w = await verbs.dispatch('fleet.wrap', { sessionId: SID6, opId: 'o2', caller: 'operator' });
    assert.deepEqual(w.artifacts, ['a.md']);
    assert.equal(seen[1][1].caller, 'operator');
    const h = await verbs.dispatch('fleet.headroom', { caller: 'operator' });
    assert.equal(h.pct5h, '?', 'an unread meter is "?", never 0');
    const pOp = await verbs.dispatch('fleet.bgprobe', { caller: 'operator' });
    assert.match(pOp.reason, /^fleet\.bgprobe is Lenny's \(phone or desktop\): it costs a turn/);
    assert.equal(seen.filter((x) => x[0] === 'probe').length, 0);
    const pNoOp = await verbs.dispatch('fleet.bgprobe', {});
    assert.equal(pNoOp.reason, 'fleet.bgprobe needs an opId: without one a double tap runs two probes (two model turns)');
    assert.equal(seen.filter((x) => x[0] === 'probe').length, 0);
    const pPhone = await verbs.dispatch('fleet.bgprobe', { opId: 'o-probe' });
    assert.equal(pPhone.ok, true);
    assert.deepEqual(seen.filter((x) => x[0] === 'probe'), [['probe', { caller: 'phone', opId: 'o-probe' }]]);
  } finally { verbs.setFleetOps(null); }
});

/* -- review fixes (2026-10-08) --------------------------------------------- */

test('fleet.headroom answers for the provider asked (lower-cased), Claude by default', async () => {
  const asked = [];
  verbs.setFleetOps({ headroom: { verdict: async (a) => { asked.push(a); return { ok: true, status: 'done', reason: null, verdict: 'go', provider: a.provider }; } } });
  try {
    await verbs.dispatch('fleet.headroom', { caller: 'operator' });
    await verbs.dispatch('fleet.headroom', { provider: ' Codex ', caller: 'operator' });
    assert.deepEqual(asked, [{ provider: 'anthropic' }, { provider: 'codex' }]);
  } finally { verbs.setFleetOps(null); }
});

test('consent: the name is a whole word in ONE clause that says to close and does not say not to', async () => {
  const d = deskRig();
  try {
    const v = d.consent.verify;
    const P = (saidId) => ({ verb: 'fleet.close', params: { sessionId: SID6, saidId } });
    // Another session whose name CONTAINS this one is not this one.
    assert.deepEqual(await v(P(d.say('close scratch-peer-dev please'))), { ok: false, reason: 'receipt does not name scratch-peer' });
    assert.deepEqual(await v(P(d.say('close my-scratch-peer'))), { ok: false, reason: 'receipt does not name scratch-peer' });
    // Negation in the clause that names it and says close.
    for (const text of ['do NOT close scratch-peer, keep it open', "don't close scratch-peer", 'never kill scratch-peer', 'keep scratch-peer, do not close it yet']) {
      const r = await v(P(d.say(text)));
      assert.equal(r.ok, false, text);
      assert.match(r.reason, /^receipt (says not to close scratch-peer|does not say to close)/, text);
    }
    assert.equal((await v(P(d.say('do NOT close scratch-peer')))).reason, "receipt says not to close scratch-peer (a not/don't/never/keep/leave/wait in the same clause)");
    // 'end' alone is not consent; 'end <name>' is.
    assert.deepEqual(await v(P(d.say('scratch-peer is near the end of its task, leave it running'))), { ok: false, reason: 'receipt does not say to close' });
    assert.equal((await v(P(d.say('end scratch-peer')))).ok, true);
    // Close words in a different clause from the name do not count.
    assert.equal((await v(P(d.say('close the build, scratch-peer is fine')))).reason, 'receipt does not say to close');
    // Punctuation around the name is not part of it.
    assert.equal((await v(P(d.say('ok — close scratch-peer.')))).ok, true);
    assert.equal((await v(P(d.say('close (scratch-peer) now')))).ok, true);
  } finally { d.cleanup(); }
});

test('consent: a pid-only close is refused by name — Lenny\'s words name a session, not a pid', async () => {
  const d = deskRig();
  try {
    const sid = d.say('close scratch-peer');
    const r = await d.consent.verify({ verb: 'fleet.close', params: { pid: 4242, saidId: sid } });
    assert.deepEqual(r, { ok: false, reason: "a pid-only close cannot be matched to Lenny's message — pass the sessionId or name" });
  } finally { d.cleanup(); }
});

test('consent: one message closes a target once — a second close on that saidId is refused, and desk.receipt stops offering it', async () => {
  const d = deskRig();
  const calls = [];
  verbs.setFleetOps({ consent: d.consent, closer: { close: async (p) => { calls.push(p); return { ok: true, status: 'done', reason: null, sessionId: SID6, name: 'scratch-peer', killed: { pid: 1, procStart: '1' }, verifiedGone: true }; } } });
  verbs.setSaidVerifier(d.consent.verify, d.consent.markUsed);
  try {
    const sid = d.say('close scratch-peer');
    assert.equal((await verbs.dispatch('desk.receipt', { target: 'scratch-peer' })).saidId, sid);
    const first = await verbs.dispatch('fleet.close', { name: 'scratch-peer', saidId: sid, opId: 'o-a' });
    assert.equal(first.ok, true);
    const again = await verbs.dispatch('fleet.close', { sessionId: SID6, saidId: sid, opId: 'o-b' });
    assert.equal(again.status, 'refused');
    assert.match(again.reason, /^fleet\.close: consent not verified: receipt already used: that message closed scratch-peer at \d{4}-\d\d-\d\dT.* — a new close needs a new message$/);
    assert.equal(calls.length, 1, 'the closer ran once');
    const rec = await verbs.dispatch('desk.receipt', { target: 'scratch-peer' });
    assert.match(rec.reason, /^no receipt: /, 'a used message is not offered again');
    // A new message is a new receipt.
    const sid2 = d.say('yes close scratch-peer again');
    assert.equal((await verbs.dispatch('fleet.close', { sessionId: SID6, saidId: sid2, opId: 'o-c' })).ok, true);
  } finally { verbs.setSaidVerifier(null); verbs.setFleetOps(null); d.cleanup(); }
});

test('consent refusals before the verb runs are written to the action log (operator caller, no verifier, consent not verified)', async () => {
  const findings = [];
  const oplog = { finding: (f) => { findings.push(f); return f; } };
  verbs.setFleetOps({ oplog, closer: { close: async () => ({ ok: true, status: 'done', reason: null }) } });
  try {
    verbs.setSaidVerifier(null);
    await verbs.dispatch('fleet.close', { sessionId: SID6, saidId: 'said-1', opId: 'o1' });
    await verbs.dispatch('fleet.close', { name: 'scratch-peer', saidId: 'said-2', opId: 'o2', caller: 'operator' });
    verbs.setSaidVerifier(async () => ({ ok: false, reason: 'receipt does not name scratch-peer' }));
    await verbs.dispatch('fleet.close', { pid: 4242, saidId: 'said-3', opId: 'o3', caller: 'desktop' });
    assert.equal(findings.length, 3);
    assert.ok(findings.every((f) => f.type === 'refusal' && f.verb === 'fleet.close'));
    assert.deepEqual(findings.map((f) => f.caller), ['phone', 'operator', 'desktop']);
    assert.equal(findings[0].reason, "fleet.close needs Lenny's consent (saidId) and no consent verifier is seated");
    assert.match(findings[1].reason, /operator closer is not running/);
    assert.equal(findings[2].reason, 'fleet.close: consent not verified: receipt does not name scratch-peer');
    assert.deepEqual(findings[1].args, { sessionId: null, name: 'scratch-peer', pid: null, saidId: 'said-2' });
    assert.deepEqual(findings[2].args, { sessionId: null, name: null, pid: 4242, saidId: 'said-3' });
    // A verb that is neither irreversible nor consent-gated writes nothing here.
    await verbs.dispatch('fleet.spawn', { caller: 'operator' });
    assert.equal(findings.length, 3);
  } finally { verbs.setSaidVerifier(null); verbs.setFleetOps(null); }
});

test('9.2: op.start passes helm through to the brain; the door is refused first and an unwired launcher cannot start Codex', async () => {
  const door = await verbs.dispatch('op.start', { helm: 'codex', probe: true, caller: 'operator' });
  assert.equal(door.reason, 'op.start is not reachable through the MCP door (caller operator): the door is read-only');
  assert.match(verbs.TABLE['op.start'].params.helm, /'claude' default \| 'codex'/);
  const brainLib = require('./brain.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verbs-helm-'));
  // The singleton brain, seated on a scratch folder only for this test (never the bridge's data).
  brainLib.configure({ dataDir: path.join(dir, 'data'), operatorDir: path.join(dir, 'desk'), cfg: { operator: { enabled: true } }, log: () => {} });
  try {
    const r = await verbs.dispatch('op.start', { helm: 'codex' });
    assert.deepEqual([r.ok, r.status, r.reason], [false, 'refused', 'CARL cannot launch: launch.launchHeld is not available']);
    const g = await verbs.dispatch('op.start', { helm: 'grok', probe: true, caller: 'desktop' });
    assert.equal(g.reason, 'Grok probe requires the elevated bridge');
    const s = await verbs.dispatch('op.status', { caller: 'operator' });
    assert.deepEqual([s.helm, s.home, s.helms.order], ['claude', 'claude', ['claude', 'codex', 'muse', 'grok', 'antigravity', 'opencode']], 'the door reads the helm too');
  } finally {
    brainLib.configure({ cfg: {} });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('op.say forwards singleAttempt without coercion and documents the optional boolean', async () => {
  const brain = require('./brain.js'), original = brain.say, seen = [];
  try {
    brain.say = async p => { seen.push(p); return { ok: true, status: 'done' }; };
    for (const singleAttempt of [undefined, false, true]) {
      const r = await verbs.dispatch('op.say', { text: 'One request.', clientMsgId: 'policy-' + String(singleAttempt), singleAttempt });
      assert.equal(r.ok, true); assert.equal(seen.at(-1).singleAttempt, singleAttempt);
    }
    assert.match(verbs.describe().find(v => v.name === 'op.say').params.singleAttempt, /boolean/i);
  } finally { brain.say = original; }
});


/* ---- reach: fleet.tellAny and the other-CLI half of fleet.peek ---- */

test('fleet.tellAny refuses by name while no relay is seated (CARL OFF), and passes exactly its four arguments to the relay once one is — the operator caller included, and it is not irreversible', async () => {
  verbs.setFleetOps({});
  const off = await verbs.dispatch('fleet.tellAny', { cli: 'codex', sessionId: 'x'.repeat(8), text: 'hi', caller: 'operator' });
  assert.equal(off.status, 'refused');
  assert.match(off.reason, /fleet\.tellAny: other-CLI relay is not running/);
  const seen = [];
  verbs.setFleetOps({ tellAny: { tell: async (a) => { seen.push(a); return { ok: true, status: 'done', reason: null, state: 'answered', answer: { text: 'ok', ts: 't' } }; } } });
  for (const caller of ['operator', 'phone', undefined]) {
    const r = await verbs.dispatch('fleet.tellAny', { cli: 'grok', sessionId: 'abcdef12-aaaa', text: 'hello', waitMs: 5000, caller, saidId: 'smuggled', extra: 1 });
    assert.equal(r.ok, true);
  }
  assert.deepEqual(seen[0], { cli: 'grok', sessionId: 'abcdef12-aaaa', text: 'hello', waitMs: 5000, caller: 'operator' });
  assert.equal(seen[2].caller, 'phone', 'a hub frame without a caller is the phone');
  assert.equal(Object.keys(seen[0]).sort().join(), 'caller,cli,sessionId,text,waitMs');
  const d = verbs.describe().find((v) => v.name === 'fleet.tellAny');
  assert.equal(d.irreversible, false);
  assert.equal(d.needsSaid, false);
  verbs.setFleetOps({});
});

test('fleet.peek reads an other-CLI conversation by cli:id (no turn, quoted turns, its liveness and whether it is tellable); a bare id works when the Claude board does not know it; an unknown one is refused', async () => {
  const row = { sessionId: 'codex:01a13697-92a5-76e2-9f6c-d940b94907c6', nativeSessionId: '01a13697-92a5-76e2-9f6c-d940b94907c6', cli: 'codex', label: 'Codex', title: 'Fix it', owner: 'lenny', liveState: 'idle', live: false, liveBasis: 'quiet', cwd: 'C:\\x', lastActiveAt: '2026-10-20T20:00:00.000Z', tellable: true, tellableWhy: null };
  const peeks = [];
  verbs.setFleetOps({ otherClis: {
    find: async (q) => (/01a13697|codex:/.test(q) ? { ok: true, row } : { ok: false, reason: `unknown other-CLI session ${q}` }),
    peek: async (a) => { peeks.push(a); return { ok: true, turns: [{ role: 'user', text: 'fix it' }, { role: 'assistant', text: 'done' }], lastMessage: { role: 'assistant', text: 'done' }, source: 'codex thread_items' }; },
  } });
  const a = await verbs.dispatch('fleet.peek', { sessionId: row.sessionId, lines: 5, caller: 'operator' });
  assert.equal(a.ok, true);
  assert.equal(a.kind, 'other-cli');
  assert.equal(a.cli, 'codex');
  assert.equal(a.lastMessage.text, 'done');
  assert.equal(a.turns.length, 2);
  assert.equal(a.tellable, true);
  assert.equal(a.sessionStatus, 'idle');
  assert.match(a.tail.label, /Codex's own store/);
  assert.deepEqual(peeks[0], { cli: 'codex', sessionId: row.nativeSessionId, lines: 5 });
  const bare = await verbs.dispatch('fleet.peek', { sessionId: '01a13697-92a5-76e2-9f6c-d940b94907c6' });
  assert.equal(bare.ok, true, 'a native id the Claude board does not know falls through to the other-CLI board');
  const unk = await verbs.dispatch('fleet.peek', { sessionId: 'grok:ffffffff-0000-0000-0000-000000000000' });
  assert.equal(unk.status, 'refused');
  assert.match(unk.reason, /unknown other-CLI session/);
  verbs.setFleetOps({});
  const off = await verbs.dispatch('fleet.peek', { sessionId: 'codex:01a13697-92a5-76e2-9f6c-d940b94907c6' });
  assert.equal(off.status, 'refused');
  assert.match(off.reason, /other-CLI reader/);
});
