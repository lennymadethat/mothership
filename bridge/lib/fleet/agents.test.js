const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fleet = require('./agents.js');

/* What these stand for:
 *  - a name is a label, never a key (two live `lenny-8a` on 10-01 and 10-02)
 *  - owner comes from the record + parent pid, and says its basis
 *  - a registry file whose pid is gone is counted as stale, never shown live
 *  - when `claude agents --json` fails the answer is PARTIAL and says
 *    "registry fallback" by name; when both sources fail there is no number
 *  - nothing here spawns the CLI: resolveClaude points at a path that does
 *    not exist, so the CLI read fails fast and the fallback is what we test. */

const NOW = Date.parse('2026-10-02T16:00:00Z');
const rec = (o) => ({
  pid: 1, sessionId: 'sid', cwd: 'C:\\Users\\x', startedAt: NOW - 3600_000, updatedAt: NOW - 60_000,
  statusUpdatedAt: NOW - 30_000, status: 'idle', kind: 'interactive', entrypoint: 'cli',
  name: 'n', nameSource: 'derived', procStart: '134352505038638558', bridgeSessionId: null, version: '2.1.287', ...o,
});
const proc = (o) => ({ pid: 1, ppid: 9, mem: 300 * 1048576, kind: 'cli', headless: false, helper: false, cmd: '', ...o });

const BRIDGE_PID = 4242;
const base = () => {
  fleet.configure({
    machineId: 'testbox', bridgePid: BRIDGE_PID,
    resolveClaude: () => 'C:\\definitely\\not\\here\\claude.exe',
    bridgeToken: (cb) => cb({ il: 'High', elevated: true, pid: BRIDGE_PID, basis: 'test' }),
    wrapStatus: () => ({ state: 'none' }),
    cards: () => [{ key: 'c1', name: 'card one' }],
    projectsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-projects-')),
    events: null,
    settingSourcesEmptyParents: () => null,
    operatorPids: () => [],
  });
  fleet.invalidate();
};

test('buildRows: identity is (machineId, sessionId); colliding names are flagged, not merged', () => {
  base();
  const agents = { ok: true, rows: [
    { pid: 11, sessionId: 'aaaa-1', name: 'lenny-8a', status: 'idle', kind: 'interactive', cwd: 'C:\\u', startedAt: NOW - 1000 },
    { pid: 12, sessionId: 'bbbb-2', name: 'lenny-8a', status: 'busy', kind: 'interactive', cwd: 'C:\\u', startedAt: NOW - 2000 },
    { pid: 13, sessionId: 'cccc-3', name: 'Ops HUB', status: 'idle', kind: 'interactive', cwd: 'C:\\u', startedAt: NOW - 3000 },
  ] };
  const registry = { ok: true, records: [rec({ pid: 11, sessionId: 'aaaa-1', name: 'lenny-8a' }), rec({ pid: 12, sessionId: 'bbbb-2', name: 'lenny-8a', status: 'busy' }), rec({ pid: 13, sessionId: 'cccc-3', name: 'Ops HUB', nameSource: 'user' })] };
  const procs = { procs: [proc({ pid: 11 }), proc({ pid: 12 }), proc({ pid: 13 })] };
  const { rows, nameCount } = fleet.buildRows({ agents, registry, procs, now: NOW });
  assert.equal(rows.length, 3, 'two rows share a name and BOTH are listed');
  const amb = rows.filter((r) => r.nameAmbiguous);
  assert.deepEqual(amb.map((r) => r.sessionId).sort(), ['aaaa-1', 'bbbb-2']);
  assert.equal(rows.find((r) => r.sessionId === 'cccc-3').nameAmbiguous, false);
  assert.equal(nameCount.get('lenny-8a'), 2);
  for (const r of rows) {
    assert.equal(r.machineId, 'testbox');
    assert.equal(r.short, r.sessionId.slice(0, 8));
    assert.equal(r.source, 'agents+registry');
  }
  assert.equal(rows.find((r) => r.sessionId === 'cccc-3').nameSource, 'user');
});

test('owner is read from the record and the parent pid, with its basis stated', () => {
  base();
  const r = (entrypoint, ppid) => fleet.ownerOf({ entrypoint }, { ppid });
  assert.deepEqual(r('cli', 777), { owner: 'lenny', ownerBasis: 'entrypoint cli' });
  assert.equal(r('sdk-cli', BRIDGE_PID).owner, 'bridge');
  assert.equal(r('sdk-cli', 777).owner, 'agent-bridge');
  assert.match(r('sdk-cli', 777).ownerBasis, /parent pid 777/);
  assert.equal(fleet.ownerOf(null, null).owner, 'unknown');
});

test('buildRows: status age is real (statusUpdatedAt), shell is its own state, RC link is read', () => {
  base();
  const agents = { ok: true, rows: [{ pid: 21, sessionId: 'dddd-4', name: 'x', status: 'idle', kind: 'interactive', cwd: 'C:\\u', startedAt: NOW - 90_000 }] };
  const registry = { ok: true, records: [rec({ pid: 21, sessionId: 'dddd-4', status: 'shell', statusUpdatedAt: NOW - 45_000, bridgeSessionId: 'session_01X' })] };
  const { rows } = fleet.buildRows({ agents, registry, procs: { procs: [proc({ pid: 21 })] }, now: NOW });
  assert.equal(rows[0].status, 'shell');
  assert.equal(rows[0].statusAgeS, 45);
  assert.equal(rows[0].sessionAgeS, 90);
  assert.equal(rows[0].rcLinked, true);
  assert.equal(rows[0].memMb, 300);
  assert.equal(rows[0].hookCoverage, null, 'no event bus yet — null, never a guess');
});

test('buildRows: a registry file whose pid is gone is counted stale, never shown live; unregistered exes are listed apart', () => {
  base();
  const agents = { ok: true, rows: [] };
  const registry = { ok: true, records: [rec({ pid: 31, sessionId: 'eeee-5' }), rec({ pid: 32, sessionId: 'ffff-6' })] };
  const procs = { procs: [proc({ pid: 31 }), proc({ pid: 99, kind: 'cli-unregistered', why: 'no session record for this pid' }), proc({ pid: 100, kind: 'desktop' })] };
  const { rows, staleRegistry, unregistered, desktop } = fleet.buildRows({ agents, registry, procs, now: NOW });
  assert.deepEqual(rows.map((r) => r.sessionId), ['eeee-5']);
  assert.equal(rows[0].source, 'registry');
  assert.equal(staleRegistry, 1);
  assert.deepEqual(unregistered.map((u) => u.pid), [99]);
  assert.match(unregistered[0].why, /no session record/);
  assert.equal(desktop.length, 1);
});

test('list(): when agents --json fails the answer is PARTIAL and says "registry fallback" by name', async () => {
  base();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-sessions-'));
  fs.writeFileSync(path.join(dir, '41.json'), JSON.stringify(rec({ pid: 41, sessionId: 'gggg-7', name: 'alpha' })));
  fs.writeFileSync(path.join(dir, '42.json'), JSON.stringify(rec({ pid: 42, sessionId: 'hhhh-8', name: 'alpha' })));
  fs.writeFileSync(path.join(dir, '41.deadbeef.key'), '{"not":"read"}');
  fs.writeFileSync(path.join(dir, '43.json'), '{ this is mid-write');
  fleet.configure({ sessionsDir: dir, claudeProcs: (cb) => cb({ procs: [proc({ pid: 41 }), proc({ pid: 42 })] }) });
  fleet.invalidate();
  const r = await fleet.list({ fresh: true, light: true });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'partial');
  assert.match(r.reason, /agents --json failed: cli binary not found — registry fallback/);
  assert.equal(r.sources.agentsJson.ok, false);
  assert.equal(r.sources.registry.count, 2);
  assert.equal(r.sources.registry.unreadable, 1, 'the mid-write file is counted, not thrown');
  assert.equal(r.peers.length, 2);
  assert.ok(r.peers.every((p) => p.source === 'registry'));
  assert.ok(r.peers.every((p) => p.nameAmbiguous), 'both "alpha" rows are flagged');
  assert.equal(r.counts.peers, 2);
  assert.equal(r.counts.ambiguousNames, 1);
  assert.equal(r.bridge.il, 'High');
  assert.match(r.bridge.reader, /High integrity/);
  assert.deepEqual(r.cards, [{ key: 'c1', name: 'card one' }]);
  assert.ok(r.asOf, 'every answer is stamped');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('list(): when BOTH sources fail there is no number — ok:false with both reasons', async () => {
  base();
  fleet.configure({ sessionsDir: path.join(os.tmpdir(), 'fleet-missing-' + process.pid), claudeProcs: (cb) => cb({ procs: [] }) });
  fleet.invalidate();
  const r = await fleet.list({ fresh: true, light: true });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /cli binary not found/);
  assert.match(r.reason, /registry unreadable/);
  assert.deepEqual(r.peers, []);
});

test('list(): concurrent callers share one read; a 2 s cache answers the next', async () => {
  base();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-sessions-'));
  fs.writeFileSync(path.join(dir, '51.json'), JSON.stringify(rec({ pid: 51, sessionId: 'iiii-9', name: 'solo' })));
  let procReads = 0;
  fleet.configure({ sessionsDir: dir, claudeProcs: (cb) => { procReads++; cb({ procs: [proc({ pid: 51 })] }); } });
  fleet.invalidate();
  const [a, b] = await Promise.all([fleet.list({ light: true }), fleet.list({ light: true })]);
  assert.equal(procReads, 1, 'two callers, one read in flight');
  assert.equal(a.peers.length, 1);
  assert.equal(b.peers.length, 1);
  const c = await fleet.list({ light: true });
  assert.equal(c.cached, true);
  assert.equal(procReads, 1);
  const d = await fleet.list({ light: true, fresh: true });
  assert.equal(d.cached, undefined);
  assert.equal(procReads, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('resolveTarget: a unique name resolves, a colliding name is refused by name, an id always works', async () => {
  base();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-sessions-'));
  fs.writeFileSync(path.join(dir, '61.json'), JSON.stringify(rec({ pid: 61, sessionId: 'jjjj-10-aaaa', name: 'twin' })));
  fs.writeFileSync(path.join(dir, '62.json'), JSON.stringify(rec({ pid: 62, sessionId: 'kkkk-11-bbbb', name: 'twin' })));
  fs.writeFileSync(path.join(dir, '63.json'), JSON.stringify(rec({ pid: 63, sessionId: 'llll-12-cccc', name: 'only' })));
  fleet.configure({ sessionsDir: dir, claudeProcs: (cb) => cb({ procs: [proc({ pid: 61 }), proc({ pid: 62 }), proc({ pid: 63 })] }) });
  fleet.invalidate();
  assert.equal((await fleet.resolveTarget({ name: 'only' })).row.sessionId, 'llll-12-cccc');
  const amb = await fleet.resolveTarget({ name: 'twin' });
  assert.equal(amb.ok, false);
  assert.match(amb.reason, /name ambiguous: 2 sessions are "twin" — pick by id/);
  assert.equal((await fleet.resolveTarget({ sessionId: 'kkkk-11-bbbb' })).row.name, 'twin');
  assert.equal((await fleet.resolveTarget({ sessionId: 'kkkk-11-' })).row.sessionId, 'kkkk-11-bbbb', 'the 8-char short id works too');
  assert.match((await fleet.resolveTarget({ sessionId: 'nope' })).reason, /unknown sessionId/);
  assert.match((await fleet.resolveTarget({})).reason, /required/);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---- slice 3: the event overlay, against an injected fake bus ----
 * agents.js never requires lib/fleet/events.js; bridge.js injects it. These
 * tests inject a fake with the same four calls (active, list, overlayFor,
 * coverageFor) so nothing here reads the real hook folder. */

const ISO = (ms) => new Date(ms).toISOString();
function fakeEvents(records = {}, { active = true, reason = null, throwOn = null } = {}) {
  return {
    active: () => active,
    list: () => ({ ok: true, bus: { active, reason } }),
    overlayFor: (sid) => {
      if (throwOn === 'overlayFor') throw new Error('bus broke');
      return records[sid] ? JSON.parse(JSON.stringify(records[sid])) : null;
    },
    coverageFor: (row) => {
      if (records[row.sessionId]) return { state: 'reported', lastAt: records[row.sessionId].lastAt };
      if (row.settingSourcesEmpty === true) return { state: 'no-hook-coverage', basis: 'bridge child started with --setting-sources ""' };
      return { state: 'none-yet', basis: 'no event from this session yet' };
    },
  };
}
const ov = (o) => ({
  sessionId: 'x', lastAt: ISO(NOW), lastEvent: { event: 'Stop', at: ISO(NOW), ms: NOW },
  events: [], lastStop: null, waiting: null, mixed: false, promptsSinceLastStop: 0, ended: null, ...o,
});
function registryDir(recs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-sessions-'));
  for (const r of recs) fs.writeFileSync(path.join(dir, `${r.pid}.json`), JSON.stringify(r));
  return dir;
}

test('overlay: Stop text, waiting, mixed, prompts and coverage land on the row; counts and sources say so', async () => {
  base();
  const dir = registryDir([
    rec({ pid: 81, sessionId: 'heard-1', name: 'a', status: 'idle' }),
    rec({ pid: 82, sessionId: 'quiet-2', name: 'b', status: 'idle' }),
    rec({ pid: 83, sessionId: 'recap-3', name: 'c', status: 'busy', entrypoint: 'sdk-cli' }),
  ]);
  const t0 = Date.now();
  fleet.configure({
    sessionsDir: dir,
    claudeProcs: (cb) => cb({ procs: [proc({ pid: 81 }), proc({ pid: 82 }), proc({ pid: 83, ppid: 777, started: t0 + 50 })] }),
    settingSourcesEmptyParents: () => new Map([[777, t0]]),
    events: fakeEvents({
      'heard-1': ov({
        sessionId: 'heard-1', lastStop: { at: ISO(NOW), text: 'Reply, verbatim.', truncated: false },
        waiting: { type: 'permission_prompt', message: 'Claude needs your permission to use Bash', at: ISO(NOW) },
        mixed: true, promptsSinceLastStop: 2,
      }),
    }),
  });
  fleet.invalidate();
  const r = await fleet.list({ fresh: true, light: true });
  assert.equal(r.ok, true);
  const heard = r.peers.find((p) => p.sessionId === 'heard-1');
  assert.deepEqual(heard.lastMessage, { text: 'Reply, verbatim.', ts: ISO(NOW), source: 'stop-hook' }, 'a light read gets the Stop text — the tail was skipped');
  assert.equal(heard.status, 'waiting');
  assert.equal(heard.waiting, 'Claude needs your permission to use Bash');
  assert.equal(heard.waitingType, 'permission_prompt', 'the Notification type rides beside its text');
  assert.equal(heard.mixed, true);
  assert.equal(heard.promptsSinceLastStop, 2);
  assert.equal(heard.ended, null);
  assert.deepEqual(heard.lastEvent, { event: 'Stop', at: ISO(NOW), ms: NOW });
  assert.equal(heard.hookCoverage.state, 'reported');
  const quiet = r.peers.find((p) => p.sessionId === 'quiet-2');
  assert.equal(quiet.hookCoverage.state, 'none-yet');
  assert.equal(quiet.lastMessage, null);
  assert.equal(quiet.mixed, undefined, 'no record → no overlay fields, never a default guess');
  const recap = r.peers.find((p) => p.sessionId === 'recap-3');
  assert.equal(recap.settingSourcesEmpty, true, 'tied by the process table: ppid is the tagged cmd.exe, started after the spawn');
  assert.deepEqual(recap.hookCoverage, { state: 'no-hook-coverage', basis: 'bridge child started with --setting-sources ""' });
  assert.equal(r.counts.hookReported, 1);
  assert.equal(r.counts.hookNoneYet, 1);
  assert.equal(r.counts.hookNoCoverage, 1);
  assert.equal(r.counts.waiting, 1);
  assert.equal(r.counts.busy, 1);
  assert.deepEqual(r.sources.events, { active: true, reason: null });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('overlay: a tagged cmd pid is not enough — a claude.exe that started BEFORE the spawn is left untagged', () => {
  base();
  const spawned = NOW;
  fleet.configure({ settingSourcesEmptyParents: () => new Map([[777, spawned]]) });
  const registry = { ok: true, records: [rec({ pid: 91, sessionId: 'old-1' }), rec({ pid: 92, sessionId: 'nostart-2' }), rec({ pid: 93, sessionId: 'new-3' })] };
  const procs = { procs: [proc({ pid: 91, ppid: 777, started: spawned - 60_000 }), proc({ pid: 92, ppid: 777, started: 0 }), proc({ pid: 93, ppid: 777, started: spawned + 10 })] };
  const { rows } = fleet.buildRows({ agents: { ok: false, rows: [] }, registry, procs, now: NOW });
  const by = (sid) => rows.find((r) => r.sessionId === sid);
  assert.equal(by('old-1').settingSourcesEmpty, undefined, 'a reused pid with an older child is not ours');
  assert.equal(by('nostart-2').settingSourcesEmpty, undefined, 'no start time → cannot be tied → unset');
  assert.equal(by('new-3').settingSourcesEmpty, true);
});

test('owner: a tagged sdk-cli child is Mothership (its parent is our cmd.exe), an untagged one stays agent-bridge', () => {
  base();
  fleet.configure({ settingSourcesEmptyParents: () => new Map([[777, NOW]]) });
  const registry = { ok: true, records: [rec({ pid: 94, sessionId: 'ours-1', entrypoint: 'sdk-cli' }), rec({ pid: 95, sessionId: 'hub-2', entrypoint: 'sdk-cli' })] };
  const procs = { procs: [proc({ pid: 94, ppid: 777, started: NOW + 10 }), proc({ pid: 95, ppid: 778, started: NOW + 10 })] };
  const { rows } = fleet.buildRows({ agents: { ok: false, rows: [] }, registry, procs, now: NOW });
  const by = (sid) => rows.find((r) => r.sessionId === sid);
  assert.equal(by('ours-1').owner, 'bridge');
  assert.match(by('ours-1').ownerBasis, /cmd\.exe this bridge spawned/);
  assert.equal(by('ours-1').settingSourcesEmpty, true);
  assert.equal(by('hub-2').owner, 'agent-bridge');
  assert.equal(by('hub-2').settingSourcesEmpty, undefined);
});

test('owner: CARL (pid or parent in operatorPids) is the bridge with role operator; other sdk-cli rows stay agent-bridge', () => {
  base();
  // Measured live 2026-10-08: CARL's claude read {owner:'agent-bridge', entrypoint:'sdk-cli'} because
  // operator-launch.exe starts it via CreateProcessWithTokenW (parent = launcher/seclogon, not the bridge).
  const LAUNCHER = 5150;
  fleet.configure({ operatorPids: () => [35492, LAUNCHER] });
  const registry = { ok: true, records: [
    rec({ pid: 35492, sessionId: 'carl-1', name: 'OPERATOR', entrypoint: 'sdk-cli' }),
    rec({ pid: 35493, sessionId: 'child-2', entrypoint: 'sdk-cli' }),
    rec({ pid: 96, sessionId: 'hub-3', entrypoint: 'sdk-cli' }),
    rec({ pid: 97, sessionId: 'term-4', entrypoint: 'cli' }),
  ] };
  const procs = { procs: [
    proc({ pid: 35492, ppid: 1188 }),            // parent = seclogon svchost, not in the list
    proc({ pid: 35493, ppid: LAUNCHER }),        // parent = the known launcher pid
    proc({ pid: 96, ppid: 778 }),
    proc({ pid: 97, ppid: 9 }),
  ] };
  const { rows } = fleet.buildRows({ agents: { ok: false, rows: [] }, registry, procs, now: NOW });
  const by = (sid) => rows.find((r) => r.sessionId === sid);
  assert.equal(by('carl-1').owner, 'bridge');
  assert.equal(by('carl-1').role, 'operator');
  assert.equal(by('carl-1').ownerBasis, 'entrypoint sdk-cli, CARL (the held operator)');
  assert.equal(by('child-2').owner, 'bridge', 'a claude whose parent is the known launcher pid is CARL too');
  assert.equal(by('child-2').role, 'operator');
  assert.equal(by('hub-3').owner, 'agent-bridge');
  assert.match(by('hub-3').ownerBasis, /parent pid 778/);
  assert.equal(by('hub-3').role, undefined, 'a peer carries no role');
  assert.equal(by('term-4').owner, 'lenny', 'a terminal session is never CARL, even if its pid were listed');
  assert.equal(by('term-4').role, undefined);
  // ownerOf direct: registry pid alone (process table missing) still matches.
  assert.equal(fleet.ownerOf({ entrypoint: 'sdk-cli', pid: 35492 }, null).role, 'operator');
});

test('owner: operatorPids default / throwing / non-array never changes the agent-bridge answer', () => {
  base();
  const r = () => fleet.ownerOf({ entrypoint: 'sdk-cli', pid: 35492 }, { pid: 35492, ppid: 777 });
  assert.equal(r().owner, 'agent-bridge', 'default operatorPids is empty');
  fleet.configure({ operatorPids: () => { throw new Error('brain gone'); } });
  assert.equal(r().owner, 'agent-bridge');
  assert.equal(r().role, undefined);
  fleet.configure({ operatorPids: () => ({ claudePid: 35492 }) });
  assert.equal(r().owner, 'agent-bridge', 'the brain shape must be flattened by bridge.js, not guessed here');
  fleet.configure({ operatorPids: () => [null, 0, 'x'] });
  assert.equal(r().owner, 'agent-bridge');
  fleet.configure({ operatorPids: () => [] });
});

test('overlay: the tail keeps a NEWER quote; a busy registry status newer than the wait stays busy', () => {
  base();
  const row = (o) => ({ sessionId: 's', status: 'idle', statusUpdatedAt: NOW - 30_000, waiting: null, lastMessage: null, ...o });
  fleet.configure({
    events: fakeEvents({
      older: ov({ sessionId: 'older', lastStop: { at: ISO(NOW - 60_000), text: 'old stop' } }),
      busy: ov({ sessionId: 'busy', waiting: { type: 'idle_prompt', message: null, at: ISO(NOW - 10_000) } }),
      waits: ov({ sessionId: 'waits', waiting: { type: 'idle_prompt', message: null, at: ISO(NOW - 10_000) } }),
    }),
  });
  const data = { ok: true, status: 'done', peers: [
    row({ sessionId: 'older', lastMessage: { text: 'newer tail', ts: ISO(NOW - 5_000), source: 'assistant' } }),
    row({ sessionId: 'busy', status: 'busy', statusUpdatedAt: NOW - 1_000 }),
    row({ sessionId: 'waits', status: 'busy', statusUpdatedAt: NOW - 20_000 }),
  ], counts: { peers: 3 }, sources: {} };
  const r = fleet.withEvents(data);
  const by = (sid) => r.peers.find((p) => p.sessionId === sid);
  assert.deepEqual(by('older').lastMessage, { text: 'newer tail', ts: ISO(NOW - 5_000), source: 'assistant' });
  assert.equal(by('busy').status, 'busy', 'the registry said busy AFTER the wait was heard');
  assert.equal(by('busy').waiting, null, 'a newer registry status takes the wait text with it (the web buckets on waiting)');
  assert.equal(by('waits').status, 'waiting', 'a busy older than the wait yields to it');
  assert.equal(by('waits').waitingType, 'idle_prompt', 'an idle_prompt with no message keeps its type');
  assert.equal(by('busy').waitingType, undefined, 'a wait the registry overrode carries no type');
  assert.equal(data.peers[1].waiting, null, 'the input rows are never mutated (the cache keeps the plain join)');
});

test('overlay: a permission approved (registry busy, newer) or dismissed with Esc (registry idle, newer) is not a wait', () => {
  base();
  const permission = (at) => ({ type: 'permission_prompt', message: 'Claude needs your permission to use Bash', at: ISO(at) });
  fleet.configure({
    events: fakeEvents({
      approved: ov({ sessionId: 'approved', waiting: permission(NOW - 10_000) }),
      escaped: ov({ sessionId: 'escaped', waiting: permission(NOW - 10_000) }),
      asking: ov({ sessionId: 'asking', waiting: permission(NOW - 10_000) }),
    }),
  });
  const row = (o) => ({ sessionId: 's', status: 'idle', statusUpdatedAt: NOW - 30_000, waiting: null, lastMessage: null, ...o });
  const r = fleet.withEvents({ ok: true, status: 'done', peers: [
    row({ sessionId: 'approved', status: 'busy', statusUpdatedAt: NOW - 5_000 }),
    row({ sessionId: 'escaped', status: 'idle', statusUpdatedAt: NOW - 5_000 }),
    row({ sessionId: 'asking', status: 'busy', statusUpdatedAt: NOW - 20_000 }),
  ], counts: { peers: 3 }, sources: {} });
  const by = (sid) => r.peers.find((p) => p.sessionId === sid);
  assert.equal(by('approved').status, 'busy');
  assert.equal(by('approved').waiting, null);
  assert.equal(by('escaped').status, 'idle', 'Esc sends no Stop; the newer idle flip wins');
  assert.equal(by('escaped').waiting, null);
  assert.equal(by('asking').status, 'waiting', 'the registry is older than the prompt: it is still asking');
  assert.equal(by('asking').waiting, 'Claude needs your permission to use Bash');
  assert.equal(by('asking').waitingType, 'permission_prompt');
  assert.equal(by('approved').waitingType, undefined);
  assert.equal(r.counts.waiting, 1);
});

test('overlay: a 16 KB Stop is quoted at the tail cap on the row, marked truncated', () => {
  base();
  const big = 'x'.repeat(16 * 1024);
  fleet.configure({ events: fakeEvents({ long: ov({ sessionId: 'long', lastStop: { at: ISO(NOW), text: big, truncated: false } }) }) });
  const r = fleet.withEvents({ ok: true, status: 'done', peers: [{ sessionId: 'long', status: 'idle', statusUpdatedAt: NOW - 30_000, waiting: null, lastMessage: null }], counts: { peers: 1 }, sources: {} });
  const lm = r.peers[0].lastMessage;
  assert.equal(fleet.STOP_QUOTE_CAP, 600);
  assert.ok(lm.text.length <= 601, `quote is ${lm.text.length} chars`);
  assert.equal(lm.text, `${big.slice(0, 600)}…`);
  assert.equal(lm.truncated, true);
  assert.equal(lm.source, 'stop-hook');
  assert.ok(JSON.stringify(r.peers[0]).length < 2000, 'the row no longer carries the whole reply');
});

test('eventFrame: a Notification keeps type fleet.event; its own kind travels as notificationType; machine cannot be overridden', () => {
  const n = fleet.eventFrame({ seq: 7, at: ISO(NOW), sessionId: 'a', event: 'Notification', type: 'permission_prompt', machine: 'evil' }, 'workstation');
  assert.equal(n.type, 'fleet.event');
  assert.equal(n.machine, 'workstation');
  assert.equal(n.notificationType, 'permission_prompt');
  assert.equal(n.event, 'Notification');
  assert.equal(n.seq, 7);
  const stop = fleet.eventFrame({ seq: 8, sessionId: 'a', event: 'Stop' }, 'workstation');
  assert.deepEqual(stop, { seq: 8, sessionId: 'a', event: 'Stop', type: 'fleet.event', machine: 'workstation' }, 'no notificationType key when the event has no kind');
});

test('overlay: no bus wired, bus OFF, or a throwing bus → hookCoverage null, hook counts null, the reason named', () => {
  base();
  const data = () => ({ ok: true, status: 'done', peers: [{ sessionId: 'a', status: 'idle', hookCoverage: null }], counts: { peers: 1 }, sources: { registry: { ok: true } } });
  const none = fleet.withEvents(data());
  assert.deepEqual(none.sources.events, { active: false, reason: 'event bus not wired' });
  assert.equal(none.peers[0].hookCoverage, null);
  assert.equal(none.counts.hookReported, null);
  assert.deepEqual(none.sources.registry, { ok: true }, 'the other sources are kept');
  fleet.configure({ events: fakeEvents({}, { active: false, reason: 'event folder unusable: EACCES' }) });
  const off = fleet.withEvents(data());
  assert.deepEqual(off.sources.events, { active: false, reason: 'event folder unusable: EACCES' });
  assert.equal(off.peers[0].hookCoverage, null);
  assert.equal(off.counts.hookNoCoverage, null);
  fleet.configure({ events: fakeEvents({}, { throwOn: 'overlayFor' }) });
  const broke = fleet.withEvents(data());
  assert.equal(broke.ok, true, 'a throwing bus never costs the fleet read');
  assert.deepEqual(broke.sources.events, { active: false, reason: 'event overlay threw: bus broke' });
  assert.equal(broke.peers[0].hookCoverage, null);
  const err = fleet.withEvents({ ok: false, status: 'error', reason: 'x', peers: [], sources: {} });
  assert.equal(err.ok, false);
  assert.ok(err.sources.events, 'an error answer still names the bus state');
});

test('overlay: a cached answer carries the overlay as it is NOW, not as it was when cached', async () => {
  base();
  const dir = registryDir([rec({ pid: 95, sessionId: 'live-1', name: 'solo' })]);
  const records = {};
  fleet.configure({ sessionsDir: dir, claudeProcs: (cb) => cb({ procs: [proc({ pid: 95 })] }), events: fakeEvents(records) });
  fleet.invalidate();
  const a = await fleet.list({ light: true });
  assert.equal(a.peers[0].hookCoverage.state, 'none-yet');
  records['live-1'] = ov({ sessionId: 'live-1', lastStop: { at: ISO(NOW), text: 'just finished' } });
  const b = await fleet.list({ light: true });
  assert.equal(b.cached, true);
  assert.equal(b.peers[0].hookCoverage.state, 'reported');
  assert.equal(b.peers[0].lastMessage.text, 'just finished');
  assert.equal(b.peers[0].lastMessage.source, 'stop-hook');
  fs.rmSync(dir, { recursive: true, force: true });
});
