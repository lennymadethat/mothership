const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCloser } = require('./close.js');
const { createOplog } = require('../operator/oplog.js');
const { procStartMatch } = require('../system.js');

/* Slice 6 — fleet.close / fleet.wrap. Every side effect is a fake: the
 * registry, the process table, the harvester and the kill are injected, and
 * the kill only records the pid it was handed. Nothing here signals a real
 * process, spawns claude or touches a live session. The action log is the real
 * oplog.js on a temp folder (so opId idempotency is the real rule). */

const START = '134352505038638558';

function rig(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'close-test-'));
  let clock = 1_000_000;
  const st = {
    rows: [{ sessionId: 'aaaa1111-2222-3333-4444-555566667777', short: 'aaaa1111', name: 'scratch-peer', owner: 'lenny', kind: 'cli', entrypoint: 'cli', registry: true, status: 'idle', pid: 4242, procStart: START, cwd: 'C:\\w\\x', ...(over.row || {}) }],
    procs: [{ pid: 4242, kind: 'cli', precision: 'exact', procStart: START, exe: 'C:\\Users\\operator\\.local\\bin\\claude.exe', session: { id: 'aaaa1111-2222-3333-4444-555566667777' }, ...(over.proc || {}) }],
    kills: [],
    wraps: [],
    wrapState: over.wrapState || 'saved',
    already: over.already || false,
    afterHarvest: null,   // fn run once the harvest verdict is read (to change the world mid-close)
    afterKill: over.afterKill || 'gone',   // 'gone' | 'stays' | 'listed'
    killError: null,
  };
  const registry = {
    async resolveTarget({ sessionId, name }) {
      if (st.registryThrows) throw new Error(st.registryThrows);
      if (sessionId) {
        const row = st.rows.find((r) => r.sessionId === sessionId || r.short === sessionId);
        return row ? { ok: true, row: { ...row } } : { ok: false, reason: `unknown sessionId ${String(sessionId).slice(0, 12)}` };
      }
      const hits = st.rows.filter((r) => r.name === name);
      if (hits.length === 1) return { ok: true, row: { ...hits[0] } };
      if (hits.length > 1) return { ok: false, reason: `name ambiguous: ${hits.length} sessions are "${name}" — pick by id` };
      return { ok: false, reason: `unknown name "${name}"` };
    },
  };
  const procs = { claudeProcs: (cb) => cb({ procs: st.procs.map((p) => ({ ...p })) }), procStartMatch };
  const killPid = (pid, cb) => {
    st.kills.push(pid);
    if (st.killError) return cb({ error: st.killError });
    if (st.afterKill === 'gone') { st.procs = st.procs.filter((p) => p.pid !== pid); st.rows = st.rows.filter((r) => r.pid !== pid); }
    if (st.afterKill === 'listed') st.procs = st.procs.filter((p) => p.pid !== pid);
    if (typeof st.afterKill === 'function') st.afterKill(pid);
    return cb({ ok: true });
  };
  let reads = 0;
  const wrap = {
    // Current while saved and the session has not talked since.
    alreadySaved: () => (st.talkedSince ? null : (st.already || st.savedNow) ? { state: 'saved' } : null),
    wrapSession(args, cb) {
      st.wraps.push(args);
      if (over.wrapError) return cb({ error: over.wrapError });
      if (st.already && !args.force) return cb({ ok: true, already: true, state: 'saved', artifacts: ['C:\\MothershipVault\\wiki\\chats\\old.md'], reason: 'already saved, nothing said since — pass force to save again' });
      reads = 0;
      return cb({ ok: true, started: true, sessionId: args.sessionId, queued: 1 });
    },
    wrapStatus() {
      reads++;
      if (over.harvestGate && !over.harvestGate.open) return { state: 'running' };
      if (reads < 2) return { state: 'running' };
      if (st.afterHarvest) { const f = st.afterHarvest; st.afterHarvest = null; f(); }
      // This harvest's record: started now, unless the rig plays the PREVIOUS
      // record (an older start) or a save the session has talked past (stale).
      const rec = { startedAt: over.oldRecord ? clock - 3_600_000 : clock, stale: !!over.staleVerdict };
      if (st.wrapState === 'saved') { st.savedNow = true; return { state: 'saved', artifacts: ['C:\\MothershipVault\\wiki\\chats\\2026-10-08-scratch-peer.md'], reason: '1 page in the vault', ...rec }; }
      if (st.wrapState === 'empty') { st.savedNow = true; return { state: 'empty', artifacts: [], reason: 'nothing in this session was worth recording', ...rec }; }
      if (st.wrapState === 'running') return { state: 'running' };
      return { state: st.wrapState, reason: 'the harvester never reported what it wrote' };
    },
  };
  const oplog = createOplog({ dataDir: dir, now: () => clock });
  const sleep = over.realSleep ? (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) : async (ms) => { clock += ms; };
  const closer = createCloser({
    registry, procs, killPid, wrap, oplog, machineId: 'testbox', bridgePid: 999,
    now: () => clock, sleep, harvestPollMs: 1000, harvestTimeoutMs: 10_000, goneWaitMs: 3000, gonePollMs: 500,
    desktopPids: over.desktopPids || null,
  });
  return { closer, st, oplog, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const SID = 'aaaa1111-2222-3333-4444-555566667777';
let n = 0;
const op = () => `op-test-${++n}`;

test('happy path: harvest first, exact (pid, procStart), one kill, verified gone, path of the harvested file', async () => {
  const r = rig();
  try {
    const out = await r.closer.close({ sessionId: SID, saidId: 'said-1', opId: op() });
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.status, 'done');
    assert.equal(out.reason, null);
    assert.deepEqual(out.killed, { pid: 4242, procStart: START });
    assert.equal(out.verifiedGone, true);
    assert.equal(out.harvested.state, 'saved');
    assert.equal(out.harvested.path, 'C:\\MothershipVault\\wiki\\chats\\2026-10-08-scratch-peer.md');
    assert.equal(out.harvested.alreadySaved, false);
    assert.deepEqual(r.st.kills, [4242]);
    assert.equal(r.st.wraps.length, 1, 'harvested once');
    assert.equal(r.st.wraps[0].sessionId, SID);
    assert.match(out.opId, /^op-/);
  } finally { r.cleanup(); }
});

test('the refusal ORDER: each check is named in turn, and none of them harvests or kills', async () => {
  const r = rig({ row: { owner: 'agent-bridge', kind: 'desktop', entrypoint: 'claude-desktop', status: 'busy', procStart: null } });
  const order = [];
  const step = async (patch) => {
    Object.assign(r.st.rows[0], patch);
    const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    order.push(out.reason);
    assert.equal(out.ok, false);
    assert.equal(out.verifiedGone, false);
    assert.equal(out.killed, null);
    return out;
  };
  try {
    await step({});
    await step({ owner: 'lenny' });
    await step({ kind: 'cli', entrypoint: 'cli' });
    const busy = await step({ procStart: START });
    assert.equal(busy.status, 'busy');
    await step({ status: 'shell' });
    assert.match(order[0], /^owner-agent-bridge: /);
    assert.equal(order[1], 'that is the desktop app, not a session');
    assert.match(order[2], /^unregistered claude\.exe: not closeable \(scratch-peer: no recorded procStart\)/);
    assert.equal(order[3], 'busy: scratch-peer is mid-turn');
    assert.match(order[4], /^shell: scratch-peer/);
    assert.equal(r.st.wraps.length, 0, 'no harvest before every check passed');
    assert.deepEqual(r.st.kills, []);
    r.st.rows[0].status = 'idle';
    r.st.wrapState = 'unverified';
    const h = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.match(h.reason, /^harvest failed — not closing: unverified: /);
    assert.equal(r.st.wraps.length, 1);
    assert.deepEqual(r.st.kills, [], 'a failed harvest kills nothing');
  } finally { r.cleanup(); }
});

test('resolve refusals: unknown session and an ambiguous name, by name', async () => {
  const r = rig();
  try {
    const u = await r.closer.close({ sessionId: 'zzzz9999', saidId: 's', opId: op() });
    assert.equal(u.status, 'refused');
    assert.match(u.reason, /^unknown sessionId zzzz9999/);
    r.st.rows.push({ ...r.st.rows[0], sessionId: 'bbbb', short: 'bbbb', pid: 5 });
    const a = await r.closer.close({ name: 'scratch-peer', saidId: 's', opId: op() });
    assert.match(a.reason, /^name ambiguous: 2 sessions are "scratch-peer"/);
    const none = await r.closer.close({ saidId: 's', opId: op() });
    assert.match(none.reason, /^unknown session: sessionId required/);
    assert.deepEqual(r.st.kills, []);
    assert.equal(r.st.wraps.length, 0);
  } finally { r.cleanup(); }
});

test('asked to close the desktop app by pid: refused by name (process kind, exe path, or the desktop pid list)', async () => {
  const r = rig({ desktopPids: () => [7001] });
  try {
    r.st.procs.push({ pid: 7000, kind: 'desktop', exe: 'C:\\Users\\operator\\AppData\\Local\\AnthropicClaude\\app-1.2\\claude.exe' });
    r.st.procs.push({ pid: 7002, kind: 'other', exe: 'C:\\Users\\operator\\AppData\\Local\\AnthropicClaude\\claude.exe' });
    r.st.procs.push({ pid: 7003, kind: 'cli-unregistered', why: 'no session record for this pid' });
    for (const pid of [7000, 7001, 7002]) {
      const out = await r.closer.close({ pid, saidId: 's', opId: op() });
      assert.equal(out.reason, 'that is the desktop app, not a session', `pid ${pid}`);
    }
    const un = await r.closer.close({ pid: 7003, saidId: 's', opId: op() });
    assert.equal(un.reason, 'unregistered claude.exe: not closeable (pid 7003: no session record for this pid)');
    const gone = await r.closer.close({ pid: 7999, saidId: 's', opId: op() });
    assert.match(gone.reason, /^unknown session: no claude\.exe with pid 7999/);
    // A pid that IS a registered session resolves to it and closes the normal way.
    const ok = await r.closer.close({ pid: 4242, saidId: 's', opId: op() });
    assert.equal(ok.status, 'done', ok.reason);
    assert.deepEqual(r.st.kills, [4242]);
  } finally { r.cleanup(); }
});

test('CARL himself and this bridge are refused by name', async () => {
  const r = rig({ row: { role: 'operator', owner: 'bridge', name: 'OPERATOR' } });
  try {
    const c = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.match(c.reason, /^that is CARL himself \(OPERATOR\): op\.stop ends CARL/);
    delete r.st.rows[0].role;
    r.st.rows[0].pid = 999;
    const b = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(b.reason, 'that is this bridge, not a session');
    assert.deepEqual(r.st.kills, []);
  } finally { r.cleanup(); }
});

test('harvest failures kill nothing: the harvester errors, says unverified, or never finishes', async () => {
  for (const [o, re] of [
    [{ wrapError: 'no session id for this process — there is nothing to save' }, /^harvest failed — not closing: no session id/],
    [{ wrapState: 'error' }, /^harvest failed — not closing: error: /],
    [{ wrapState: 'running' }, /^harvest failed — not closing: still running after 10 s/],
  ]) {
    const r = rig(o);
    try {
      const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
      assert.equal(out.ok, false);
      assert.equal(out.status, 'refused');
      assert.match(out.reason, re);
      assert.deepEqual(r.st.kills, [], 'nothing killed');
      assert.equal(out.verifiedGone, false);
    } finally { r.cleanup(); }
  }
});

test('already saved with nothing said since: no second harvest, alreadySaved:true, then the close goes ahead', async () => {
  const r = rig({ already: true });
  try {
    const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(out.status, 'done', out.reason);
    assert.equal(out.harvested.alreadySaved, true);
    assert.equal(out.harvested.path, 'C:\\MothershipVault\\wiki\\chats\\old.md');
    assert.equal(r.st.wraps.length, 1, 'one wrapSession call, answered by its own alreadySaved guard');
    assert.equal(r.st.wraps[0].force, false);
  } finally { r.cleanup(); }
});

test('exact procStart: a CIM-only microsecond match is refused as pid reused; so is a changed pid or start', async () => {
  const cases = [
    [{ proc: { precision: 'micro' } }, /^pid reused: pid 4242's start time matched only at micro precision \(CIM\); closing needs an exact GetProcessTimes match/],
    [{ proc: { kind: 'cli-unregistered', why: 'procStart mismatch (pid reused by a newer claude.exe?)', procStart: null } }, /^pid reused: pid 4242 is cli-unregistered now/],
    [{ proc: { procStart: '134352505038638559' } }, /^pid reused: pid 4242 started at 134352505038638559/],
    [{ proc: { startFt: '134352505038638550' } }, /^pid reused: procStart mismatch/],
  ];
  for (const [o, re] of cases) {
    const r = rig(o);
    try {
      const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
      assert.equal(out.status, 'refused');
      assert.match(out.reason, re);
      assert.equal(out.harvested.state, 'saved', 'the harvest still ran first and is reported');
      assert.deepEqual(r.st.kills, []);
    } finally { r.cleanup(); }
  }
  // The registry itself changing during the harvest.
  const r = rig();
  try {
    r.st.afterHarvest = () => { r.st.rows[0].procStart = '999'; };
    const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.match(out.reason, /^pid reused: procStart changed from 134352505038638558 to 999/);
    r.st.rows[0].procStart = START;
    r.st.afterHarvest = () => { r.st.rows[0].pid = 5151; };
    const out2 = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.match(out2.reason, /^pid reused: the registry now says pid 5151, not 4242/);
    assert.deepEqual(r.st.kills, []);
  } finally { r.cleanup(); }
  // A reader that carries GetProcessTimes' value, equal: proven exactly.
  const ok = rig({ proc: { startFt: START, kind: 'cli', precision: 'micro' } });
  try {
    const out = await ok.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(out.status, 'done', out.reason);
  } finally { ok.cleanup(); }
});

test('a session that went busy (or vanished) during the harvest is not killed', async () => {
  const r = rig();
  try {
    r.st.afterHarvest = () => { r.st.rows[0].status = 'busy'; };
    const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(out.status, 'busy');
    assert.equal(out.reason, 'busy: scratch-peer is mid-turn (it started during the harvest)');
    r.st.rows[0].status = 'idle';
    r.st.afterHarvest = () => { r.st.rows = []; };
    const gone = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.match(gone.reason, /^not closing: scratch-peer is no longer listed .*nothing was killed/);
    assert.deepEqual(r.st.kills, []);
  } finally { r.cleanup(); }
});

test('verifiedGone false: the process or the record survives the kill → still listed after kill', async () => {
  for (const [afterKill, re] of [['stays', /^still listed after kill: pid 4242 is still running/], ['listed', /^still listed after kill: scratch-peer is still in the session list/]]) {
    const r = rig({ afterKill });
    try {
      const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
      assert.equal(out.ok, false);
      assert.equal(out.status, 'error');
      assert.match(out.reason, re);
      assert.equal(out.verifiedGone, false);
      assert.deepEqual(out.killed, { pid: 4242, procStart: START }, 'the kill that ran is reported');
      assert.deepEqual(r.st.kills, [4242], 'one kill, never a retry');
    } finally { r.cleanup(); }
  }
});

test('a pid reused by a NEW claude.exe after the kill counts as gone (start time differs)', async () => {
  // After the kill, a different claude.exe holds the pid and the session record is gone.
  const r = rig({ afterKill: () => { r.st.procs = [{ pid: 4242, kind: 'cli', precision: 'exact', procStart: '134352999999999999' }]; r.st.rows = []; } });
  try {
    const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(out.verifiedGone, true, out.reason);
    assert.equal(out.status, 'done');
  } finally { r.cleanup(); }
});

test('kill failure is an error by name, not a success', async () => {
  const r = rig();
  try {
    r.st.killError = 'Access is denied.';
    const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(out.status, 'error');
    assert.equal(out.reason, 'kill failed: Access is denied.');
    assert.equal(out.verifiedGone, false);
    assert.equal(out.killed, null);
  } finally { r.cleanup(); }
});

test('one close per sessionId at a time: a second opId is refused busy while the first harvests', async () => {
  const gate = { open: false };
  const r = rig({ harvestGate: gate, realSleep: true });
  try {
    const first = r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(r.closer.closing(), [SID]);
    const second = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(second.status, 'busy');
    assert.match(second.reason, /^busy: a close of scratch-peer is already running \(one close per session at a time\)/);
    gate.open = true;
    const out = await first;
    assert.equal(out.status, 'done', out.reason);
    assert.deepEqual(r.st.kills, [4242], 'exactly one kill');
    assert.deepEqual(r.closer.closing(), []);
  } finally { r.cleanup(); }
});

test('opId idempotent: a repeat returns the first receipt and runs nothing; a refusal is not a receipt', async () => {
  const r = rig();
  try {
    const id = op();
    const a = await r.closer.close({ sessionId: SID, saidId: 's', opId: id });
    assert.equal(a.status, 'done');
    const b = await r.closer.close({ sessionId: SID, saidId: 's', opId: id });
    assert.equal(b.repeat, true);
    assert.equal(b.status, 'done');
    assert.equal(b.opId, a.opId);
    assert.deepEqual(r.st.kills, [4242], 'never killed twice');
    assert.equal(r.st.wraps.length, 1);
    const rows = fs.readFileSync(path.join(r.dir, 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(rows.some((x) => x.kind === 'op' && x.verb === 'fleet.close' && x.result.status === 'done'), 'the close is in the action log');
    // A refusal: the same opId runs again once the reason clears.
    const r2 = rig({ row: { status: 'busy' } });
    try {
      const id2 = op();
      const x = await r2.closer.close({ sessionId: SID, saidId: 's', opId: id2 });
      assert.equal(x.status, 'busy');
      r2.st.rows[0].status = 'idle';
      const y = await r2.closer.close({ sessionId: SID, saidId: 's', opId: id2 });
      assert.equal(y.status, 'done', y.reason);
      assert.equal(y.repeat, undefined);
    } finally { r2.cleanup(); }
  } finally { r.cleanup(); }
});

test('opId is required, and no close runs without an action log', async () => {
  const r = rig();
  try {
    const out = await r.closer.close({ sessionId: SID, saidId: 's' });
    assert.equal(out.reason, 'opId required (a repeat returns the first receipt)');
    const bare = createCloser({ registry: {}, procs: {}, killPid: () => { throw new Error('never'); }, wrap: {} });
    const b = await bare.close({ sessionId: SID, saidId: 's', opId: 'x' });
    assert.equal(b.reason, 'the action log is not wired: no close without a receipt');
    assert.deepEqual(r.st.kills, []);
  } finally { r.cleanup(); }
});

test('fleet.wrap: harvests without a kill; already saved is refused by name; a slow harvest is partial, never an empty success', async () => {
  const r = rig();
  try {
    const out = await r.closer.wrap({ sessionId: SID, opId: op() });
    assert.equal(out.status, 'done', out.reason);
    assert.equal(out.state, 'saved');
    assert.deepEqual(out.artifacts, ['C:\\MothershipVault\\wiki\\chats\\2026-10-08-scratch-peer.md']);
    assert.equal(out.alreadySaved, false);
    assert.deepEqual(r.st.kills, []);
    r.st.already = true;
    const again = await r.closer.wrap({ sessionId: SID, opId: op() });
    assert.equal(again.status, 'refused');
    assert.equal(again.reason, 'already harvested, nothing said since (pass force to save again)');
    assert.equal(again.alreadySaved, true);
    const forced = await r.closer.wrap({ sessionId: SID, opId: op(), force: true });
    assert.equal(forced.status, 'done', forced.reason);
    assert.equal(r.st.wraps[r.st.wraps.length - 1].force, true);
  } finally { r.cleanup(); }
  const slow = rig({ wrapState: 'running' });
  try {
    const out = await slow.closer.wrap({ sessionId: SID, opId: op(), waitMs: 3000 });
    assert.equal(out.ok, true);
    assert.equal(out.status, 'partial');
    assert.match(out.reason, /^harvest running: not finished within 3 s/);
  } finally { slow.cleanup(); }
  const bad = rig({ wrapState: 'unverified' });
  try {
    const out = await bad.closer.wrap({ sessionId: SID, opId: op() });
    assert.equal(out.status, 'error');
    assert.match(out.reason, /^harvest failed: unverified: /);
  } finally { bad.cleanup(); }
  const ab = rig({ row: { owner: 'agent-bridge' } });
  try {
    const out = await ab.closer.wrap({ sessionId: SID, opId: op() });
    assert.match(out.reason, /^owner-agent-bridge: /);
    assert.equal('killed' in out, false);
  } finally { ab.cleanup(); }
});

/* -- review fixes (2026-10-08): stale harvests, the state allow-list, an
 *    unread list after the kill, and refusals outside act() --------------- */

test('a harvest that is out of date kills nothing: a stale save, the PREVIOUS record, or talk between the verdict and the kill', async () => {
  const stale = rig({ staleVerdict: true });
  try {
    const out = await stale.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(out.status, 'refused');
    assert.match(out.reason, /^harvest failed — not closing: harvest out of date: scratch-peer talked since the save/);
    assert.deepEqual(stale.st.kills, []);
  } finally { stale.cleanup(); }
  // wrapStatus answers with an older record: the harvester never wrote its own.
  const old = rig({ oldRecord: true });
  try {
    const out = await old.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.match(out.reason, /^harvest failed — not closing: the saved verdict is an older record \(started .*\), not this harvest/);
    assert.deepEqual(old.st.kills, []);
  } finally { old.cleanup(); }
  // Saved, then the session talks before the kill: alreadySaved no longer holds.
  const talk = rig();
  try {
    talk.st.afterHarvest = () => { talk.st.talkedSince = true; };
    const out = await talk.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(out.reason, 'harvest out of date — not closing: scratch-peer talked since the save; nothing was killed');
    assert.equal(out.harvested.state, 'saved', 'the harvest that ran is still reported');
    assert.deepEqual(talk.st.kills, []);
  } finally { talk.cleanup(); }
});

test('the state check is an allow-list: waiting on a question and an unread status are refused by name; a finished turn (idle_prompt) closes', async () => {
  for (const [patch, re] of [
    [{ status: 'waiting', waitingType: 'permission_prompt' }, /^waiting: scratch-peer is asking \(permission_prompt\) — not closed/],
    [{ status: 'waiting', waitingType: 'elicitation_dialog' }, /^waiting: scratch-peer is asking \(elicitation_dialog\)/],
    [{ status: 'unknown' }, /^status unknown: scratch-peer's state is unread \(\?\) — not closed/],
    [{ status: undefined }, /^status unknown: /],
    [{ status: 'starting' }, /^status starting: scratch-peer is not idle — not closed/],
  ]) {
    const r = rig({ row: patch });
    try {
      const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
      assert.equal(out.status, 'refused', JSON.stringify(patch));
      assert.match(out.reason, re);
      assert.equal(r.st.wraps.length, 0, 'refused before the harvest');
      assert.deepEqual(r.st.kills, []);
    } finally { r.cleanup(); }
  }
  const done = rig({ row: { status: 'waiting', waitingType: 'idle_prompt' } });
  try {
    const out = await done.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(out.status, 'done', out.reason);
  } finally { done.cleanup(); }
  // The step-7 re-read uses the same list: a question asked during the harvest.
  const mid = rig();
  try {
    mid.st.afterHarvest = () => { Object.assign(mid.st.rows[0], { status: 'waiting', waitingType: 'permission_prompt' }); };
    const out = await mid.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.match(out.reason, /^waiting: scratch-peer is asking \(permission_prompt\)/);
    assert.deepEqual(mid.st.kills, []);
  } finally { mid.cleanup(); }
});

test('after the kill, a session list that cannot be read is not "gone": partial, verifiedGone false, and it says the list is unread', async () => {
  const r = rig({ afterKill: (pid) => { r.st.procs = r.st.procs.filter((p) => p.pid !== pid); r.st.registryThrows = 'agents --json timed out'; } });
  try {
    const out = await r.closer.close({ sessionId: SID, saidId: 's', opId: op() });
    assert.equal(out.ok, false);
    assert.equal(out.status, 'partial');
    assert.equal(out.verifiedGone, false);
    assert.equal(out.reason, 'killed, gone from the process table, but the session list could not be read (the registry read threw: agents --json timed out) — not verified gone');
    assert.deepEqual(out.killed, { pid: 4242, procStart: START });
    assert.deepEqual(r.st.kills, [4242]);
  } finally { r.cleanup(); }
});

test('a close without an opId still leaves a refusal row in the action log', async () => {
  const r = rig();
  try {
    const out = await r.closer.close({ sessionId: SID, saidId: 'said-9' });
    assert.equal(out.reason, 'opId required (a repeat returns the first receipt)');
    const rows = fs.readFileSync(path.join(r.dir, 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const f = rows.find((x) => x.kind === 'finding' && x.type === 'refusal' && x.verb === 'fleet.close');
    assert.ok(f, 'refusal finding written');
    assert.equal(f.reason, 'opId required (a repeat returns the first receipt)');
    assert.equal(f.args.sessionId, SID);
    assert.equal(f.args.saidId, 'said-9');
  } finally { r.cleanup(); }
});

test('operator path (2026-10-22): requireSaved refuses an unwrapped session by name and starts no harvest; once fleet_wrap saved it, the close runs without a second harvest', async () => {
  const r = rig();
  try {
    const a = await r.closer.close({ sessionId: SID, opId: op(), caller: 'operator', requireSaved: true, askedBy: 'lenny', reason: 'he asked' });
    assert.equal(a.status, 'refused');
    assert.match(a.reason, /^not wrapped yet: call fleet_wrap for scratch-peer first/);
    assert.deepEqual(r.st.wraps, [], 'no harvest was started inside the door call');
    assert.deepEqual(r.st.kills, []);
    r.st.already = true;
    const b = await r.closer.close({ sessionId: SID, opId: op(), caller: 'operator', requireSaved: true, askedBy: 'lenny', reason: 'he asked' });
    assert.equal(b.status, 'done', b.reason);
    assert.equal(b.harvested.alreadySaved, true);
    assert.deepEqual(r.st.wraps, []);
    assert.deepEqual(r.st.kills, [4242]);
    const rows = fs.readFileSync(path.join(r.dir, 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const row = rows.filter((x) => x.verb === 'fleet.close' && x.result && x.result.status === 'done').pop() || rows.filter((x) => x.verb === 'fleet.close').pop();
    assert.equal(row.args.askedBy, 'lenny');
    assert.equal(row.args.why, 'he asked');
  } finally { r.cleanup(); }
});

test('operator path (2026-10-22): skipHarvest (Lenny said not to wrap) kills without any harvest and says so', async () => {
  const r = rig();
  try {
    const out = await r.closer.close({ sessionId: SID, opId: op(), caller: 'operator', skipHarvest: true, askedBy: 'lenny', reason: 'r' });
    assert.equal(out.status, 'done', out.reason);
    assert.equal(out.harvested.state, 'skipped');
    assert.deepEqual(r.st.wraps, []);
    assert.deepEqual(r.st.kills, [4242]);
  } finally { r.cleanup(); }
});
