const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const oc = require('./other-clis.js');
const fleet = require('./agents.js');

/* What these stand for (the reach build, 2026-10-20):
 *  - "live" is decided conservatively and says its BASIS: a process that names the session, a
 *    Codex writer lock, a store that shows a turn in progress while a process of that CLI exists,
 *    use in the last 3 minutes, an open terminal of that CLI plus use in the last 30 minutes,
 *    or an unreadable process table. Only a quiet session nothing points at is idle.
 *  - a crashed run's stale "turn in progress" does not freeze a session forever
 *  - a Mothership card's conversation, a Hub agent's, agent-bridge's and CARL's own helm
 *    conversation are never tellable
 *  - nothing here spawns anything: `run` is a fake, the reader is a fake, no store is read */

const NOW = Date.parse('2026-10-20T20:00:00Z');
const MIN = 60_000;
const ID = '01a13697-92a5-76e2-9f6c-d940b94907c6';
const BRIDGE = 4242;
const row = (o = {}) => ({ cli: 'codex', sessionId: ID, cwd: 'C:\\Users\\operator\\Documents\\app', title: 'Fix it', model: 'gpt-6-astra', lastActiveMs: NOW - 2 * 3600_000, storeBusy: false, source: 'codex threads db', ...o });
const proc = (o = {}) => ({ pid: 100, ppid: 9, cli: 'codex', name: 'codex.exe', headless: false, ids: [], ...o });
const ctx = (o = {}) => ({ procs: [], procsOk: true, now: NOW, bridgePid: BRIDGE, codexLive: null, cards: [], ownDone: new Map(), ...o });

test('a quiet session nothing points at is idle and tellable', () => {
  const d = oc.decorate(row(), ctx());
  assert.equal(d.liveState, 'idle');
  assert.equal(d.live, false);
  assert.equal(d.tellable, true);
  assert.equal(d.sessionId, `codex:${ID}`);
  assert.equal(d.nativeSessionId, ID);
  assert.equal(d.owner, 'lenny');
  assert.equal(d.kind, 'other-cli');
  assert.equal(d.lastActiveAgeS, 7200);
});

test('a process that names the session is live: a terminal, a headless run, or a Mothership run each say so', () => {
  const t = oc.decorate(row(), ctx({ procs: [proc({ ids: [ID] })] }));
  assert.equal(t.liveState, 'live');
  assert.match(t.liveBasis, /Codex terminal has it open \(pid 100\)/);
  assert.equal(t.tellable, false);
  assert.match(t.tellableWhy, /looks live/);
  const h = oc.decorate(row(), ctx({ procs: [proc({ ids: [ID], headless: true })] }));
  assert.match(h.liveBasis, /headless Codex run is in flight/);
  const m = oc.decorate(row(), ctx({ procs: [proc({ ids: [ID], headless: true, ppid: BRIDGE })] }));
  assert.match(m.liveBasis, /a Mothership run holds it/);
  const upper = oc.decorate(row({ sessionId: 'ses_AbCdEfGhIjKl1', cli: 'opencode' }), ctx({ procs: [proc({ cli: 'opencode', ids: ['ses_abcdefghijkl1'] })] }));
  assert.equal(upper.liveState, 'live', 'ids are matched case-insensitively (opencode ids are mixed case)');
});

test('a held Codex writer lock makes a thread live even with no process naming it', () => {
  const d = oc.decorate(row(), ctx({ codexLive: new Set([ID]) }));
  assert.equal(d.liveState, 'live');
  assert.match(d.liveBasis, /writer lock/);
});

test('a store that shows a turn in progress is live only while a process of that CLI exists and the mark is fresh', () => {
  const busy = row({ storeBusy: true, lastActiveMs: NOW - 5 * MIN });
  assert.equal(oc.decorate(busy, ctx({ procs: [proc({ headless: true })] })).liveState, 'live');
  assert.equal(oc.decorate(busy, ctx({ procs: [] })).liveState, 'idle', 'no process of that CLI: a crashed run, not a live one');
  assert.equal(oc.decorate(row({ storeBusy: true, lastActiveMs: NOW - 40 * MIN }), ctx({ procs: [proc()] })).liveState, 'idle', 'a 40-minute-old mark with only helpers around is stale');
  assert.equal(oc.decorate(busy, ctx({ procs: [], procsOk: false })).liveState, 'live', 'an unreadable process table cannot clear it');
});

test('use in the last 3 minutes is recent (refused); the bridge\'s own just-finished run is not counted against it', () => {
  const fresh = row({ lastActiveMs: NOW - 60_000 });
  const d = oc.decorate(fresh, ctx());
  assert.equal(d.liveState, 'recent');
  assert.equal(d.tellable, false);
  const own = new Map([[`codex:${ID}`, NOW - 1000]]);
  assert.equal(oc.decorate(row({ lastActiveMs: NOW - 2000 }), ctx({ ownDone: own })).liveState, 'idle', 'the write was the bridge\'s own run');
  assert.equal(oc.decorate(row({ lastActiveMs: NOW - 500 }), ctx({ ownDone: new Map([[`codex:${ID}`, NOW - 60_000]]) })).liveState, 'recent', 'newer than our own run: someone else wrote it');
});

test('an open terminal of the same CLI plus use in the last 30 minutes cannot be told apart from this session: refused', () => {
  const r = row({ lastActiveMs: NOW - 12 * MIN });
  const d = oc.decorate(r, ctx({ procs: [proc({ headless: false })] }));
  assert.equal(d.liveState, 'recent');
  assert.match(d.liveBasis, /cannot tell which window/);
  assert.equal(oc.decorate(r, ctx({ procs: [proc({ headless: true })] })).liveState, 'idle', 'a helper process is not a terminal');
  assert.equal(oc.decorate(r, ctx({ procs: [proc({ headless: false, ppid: BRIDGE })] })).liveState, 'idle', 'the bridge\'s own child is not a terminal');
  assert.equal(oc.decorate(r, ctx({ procs: [proc({ cli: 'grok' })] })).liveState, 'idle', 'another CLI\'s terminal says nothing');
  assert.equal(oc.decorate(row({ lastActiveMs: NOW - 90 * MIN }), ctx({ procs: [proc()] })).liveState, 'idle', 'older than 30 minutes');
  assert.equal(oc.decorate(row({ cli: 'muse', ended: true, lastActiveMs: NOW - 12 * MIN }), ctx({ procs: [proc({ cli: 'muse' })] })).liveState, 'idle', 'a muse session that wrote its session.end is closed');
});

test('when the lock table was read, an open Codex terminal elsewhere does not block this thread (the locks name the open ones)', () => {
  const r = row({ lastActiveMs: NOW - 12 * MIN });
  assert.equal(oc.decorate(r, ctx({ procs: [proc()], codexLive: new Set() })).liveState, 'idle');
  assert.equal(oc.decorate(r, ctx({ procs: [proc()], codexLive: null })).liveState, 'recent', 'unread locks: the terminal rule stands');
});

test('an unreadable process table makes a recently used session "unknown" (refused), an old one idle', () => {
  const d = oc.decorate(row({ lastActiveMs: NOW - 10 * MIN }), ctx({ procsOk: false }));
  assert.equal(d.liveState, 'unknown');
  assert.equal(d.tellable, false);
  assert.match(d.liveBasis, /process table could not be read/);
  assert.equal(oc.decorate(row(), ctx({ procsOk: false })).liveState, 'idle');
});

test('ownership: a Mothership card\'s conversation, a Hub agent\'s, agent-bridge\'s and CARL\'s own helm thread are never tellable', () => {
  const card = oc.decorate(row(), ctx({ cards: [{ key: 'fleet-count', nativeSessionId: ID.toUpperCase(), provider: 'codex' }] }));
  assert.equal(card.tellable, false);
  assert.equal(card.owner, 'mothership-card:fleet-count');
  assert.match(card.tellableWhy, /card_send/);
  for (const [cwd, re] of [
    ['C:\\Users\\operator\\mothership-agents\\intake', /Hub agent/],
    ['C:\\Users\\operator\\Documents\\agent-bridge', /agent-bridge/],
    ['C:\\Users\\operator\\mothership-operator', /CARL's own helm/],
  ]) {
    const d = oc.decorate(row({ cwd }), ctx());
    assert.equal(d.tellable, false, cwd);
    assert.match(d.tellableWhy, re);
    assert.equal(d.owner, 'other-system');
  }
  assert.equal(oc.decorate(row({ cwd: 'C:\\Users\\operator\\Documents\\work-agent' }), ctx()).tellable, true, 'Lenny\'s own repo folders are fine');
});

test('wire() drops the raw millisecond field and nothing else', () => {
  const d = oc.decorate(row(), ctx());
  assert.ok('_lastActiveMs' in d);
  const w = oc.wire(d);
  assert.equal('_lastActiveMs' in w, false);
  assert.equal(w.title, 'Fix it');
});

/* ---- the parent side, with a fake child ---- */

function fakeRun(answers, log = []) {
  return (cmd, args, opts, cb) => {
    const req = JSON.parse(args[1]);
    log.push(req);
    const a = typeof answers === 'function' ? answers(req) : answers;
    if (a instanceof Error) return cb(a, '', '');
    return cb(null, `${JSON.stringify(a)}\n`, '');
  };
}
const scanAnswer = (rows, o = {}) => ({ rows, errors: {}, skipped: {}, absent: [], asOf: NOW, procs: [], procsOk: true, ...o });

test('list(): the child\'s rows are decorated, cached for the ttl, and concurrent callers share one scan', async () => {
  const log = [];
  let t = NOW;
  const r = oc.createOtherClis({ run: fakeRun(scanAnswer([row()]), log), platform: 'win32', now: () => t, ttlMs: 5000, bridgePid: BRIDGE });
  const [a, b] = await Promise.all([r.list({}), r.list({})]);
  assert.equal(log.length, 1, 'one scan for two callers');
  assert.equal(a.rows.length, 1);
  assert.equal(a.rows[0].tellable, true);
  assert.equal('_lastActiveMs' in a.rows[0], false, 'the raw field never reaches the wire');
  assert.equal(a.ok, true);
  await r.list({});
  assert.equal(log.length, 1, 'cached');
  t += 6000;
  await r.list({});
  assert.equal(log.length, 2, 'the ttl expired');
  await r.list({ fresh: true });
  assert.equal(log.length, 3, 'fresh skips the cache');
});

test('list(): a failed child is an error named, never an empty success; a store error and an unreadable process table are named', async () => {
  const r1 = oc.createOtherClis({ run: fakeRun(new Error('spawn ENOENT')), platform: 'win32' });
  const a = await r1.list({});
  assert.equal(a.ok, false);
  assert.match(a.error, /the session scan failed/);
  const r2 = oc.createOtherClis({ run: fakeRun(scanAnswer([row()], { errors: { grok: 'Grok sessions unreadable' }, procsOk: false, procsError: 'process table unreadable: x' })), platform: 'win32' });
  const b = await r2.list({});
  assert.equal(b.ok, false);
  assert.ok(b.errors.some((e) => /grok: Grok sessions unreadable/.test(e)));
  assert.ok(b.errors.some((e) => /process table unreadable/.test(e)));
  assert.equal(b.rows.length, 1, 'the rows that were read still come back');
  const r3 = oc.createOtherClis({ run: () => { throw new Error('cannot start'); }, platform: 'win32' });
  assert.match((await r3.list({})).error, /could not start/);
});

test('list(): an absent CLI is not an error; a non-Windows machine answers empty and supported:false without a scan', async () => {
  const log = [];
  const r = oc.createOtherClis({ run: fakeRun(scanAnswer([], { absent: ['muse'] }), log), platform: 'win32' });
  const a = await r.list({});
  assert.equal(a.ok, true);
  assert.deepEqual(a.absent, ['muse']);
  const lin = oc.createOtherClis({ run: fakeRun(scanAnswer([row()]), log), platform: 'linux' });
  const b = await lin.list({});
  assert.deepEqual([b.ok, b.supported, b.rows.length], [true, false, 0]);
  assert.equal(log.length, 1);
});

test('list(): a Codex thread the existing native reader says is locked is live; an unread lock table is "unread", not "none"', async () => {
  const mkR = (codexLive) => oc.createOtherClis({ run: fakeRun(scanAnswer([row()])), platform: 'win32', codexLive, now: () => NOW });
  const locked = await mkR(async () => ({ ok: true, rows: [{ nativeSessionId: ID.toUpperCase() }] })).list({});
  assert.equal(locked.rows[0].liveState, 'live');
  assert.equal(locked.codexLocks, 'read');
  const broken = await mkR(async () => ({ ok: false, rows: [], error: 'Codex native discovery unavailable' })).list({});
  assert.equal(broken.codexLocks, 'unread');
  const threw = await mkR(async () => { throw new Error('x'); }).list({});
  assert.equal(threw.codexLocks, 'unread');
});

test('lookup(): reads ONE session fresh (never the cache), decorates it, and says plainly when it is not there or the CLI is unknown', async () => {
  const log = [];
  const r = oc.createOtherClis({ run: fakeRun((q) => (q.op === 'lookup' ? { row: q.sessionId === ID ? row() : null, error: null, procs: [], procsOk: true, asOf: NOW } : scanAnswer([])), log), platform: 'win32', now: () => NOW });
  await r.list({});
  const a = await r.lookup({ cli: 'codex', sessionId: ID });
  assert.equal(a.ok, true);
  assert.equal(a.row.tellable, true);
  assert.equal(a.row._lastActiveMs, NOW - 2 * 3600_000, 'the tell path keeps the raw field');
  assert.equal(log.at(-1).op, 'lookup');
  const none = await r.lookup({ cli: 'codex', sessionId: 'nope-nope-nope' });
  assert.equal(none.ok, true);
  assert.equal(none.row, null);
  assert.match(none.reason, /no Codex session/);
  const bad = await r.lookup({ cli: 'claude', sessionId: ID });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /unknown CLI "claude"/);
  const failed = await oc.createOtherClis({ run: fakeRun(new Error('boom')), platform: 'win32' }).lookup({ cli: 'grok', sessionId: ID });
  assert.equal(failed.ok, false);
});

test('find(): cli:id, a bare id and an 8-character short id resolve; two matches are refused by name; an old cli:id falls back to a store read', async () => {
  const other = '01a13697-ffff-76e2-9f6c-d940b94907c6';
  const r = oc.createOtherClis({
    run: fakeRun((q) => (q.op === 'lookup' ? { row: q.sessionId === 'ses_OldOldOldOld1' ? row({ cli: 'opencode', sessionId: 'ses_OldOldOldOld1' }) : null, procs: [], procsOk: true, asOf: NOW } : scanAnswer([row(), row({ sessionId: other, title: 'second' })]))),
    platform: 'win32', now: () => NOW,
  });
  assert.equal((await r.find(`codex:${ID}`)).row.title, 'Fix it');
  assert.equal((await r.find(ID)).ok, true);
  assert.equal((await r.find(ID.slice(0, 8) + '-92a5')).ok, true, 'a long-enough prefix');
  const amb = await r.find('01a13697');
  assert.equal(amb.ok, false);
  assert.match(amb.reason, /ambiguous/);
  const old = await r.find('opencode:ses_OldOldOldOld1');
  assert.equal(old.ok, true);
  assert.equal(old.row.cli, 'opencode');
  const unk = await r.find('grok:00000000-0000-0000-0000-000000000000');
  assert.equal(unk.ok, false);
  assert.match(unk.reason, /unknown other-CLI session/);
  assert.equal((await r.find('')).ok, false);
});

test('peek(): passes the child\'s read through; an unknown CLI is refused before any child starts', async () => {
  const log = [];
  const r = oc.createOtherClis({ run: fakeRun({ ok: true, turns: [{ role: 'assistant', text: 'hi' }], lastMessage: { text: 'hi' } }, log), platform: 'win32' });
  const p = await r.peek({ cli: 'agy', sessionId: ID, lines: 5 });
  assert.equal(p.ok, true);
  assert.equal(log[0].cli, 'antigravity', 'aliases are normalised');
  assert.equal(log[0].lines, 5);
  const n = await r.peek({ cli: 'claude', sessionId: ID });
  assert.equal(n.ok, false);
  assert.equal(log.length, 1);
});

test('markOwn: after the bridge\'s own run on a session, its fresh write is not read as "someone else is using it"', async () => {
  let t = NOW;
  const r = oc.createOtherClis({ run: fakeRun((q) => (q.op === 'lookup' ? { row: row({ lastActiveMs: NOW - 1000 }), procs: [], procsOk: true, asOf: NOW } : scanAnswer([]))), platform: 'win32', now: () => t });
  const before = await r.lookup({ cli: 'codex', sessionId: ID });
  assert.equal(before.row.liveState, 'recent');
  r.markOwn('codex', ID);
  const after = await r.lookup({ cli: 'codex', sessionId: ID });
  assert.equal(after.row.liveState, 'idle');
});

/* ---- on the board: fleet.list carries otherCliSessions beside peers, never inside them ---- */

test('fleet.list: otherCliSessions ride beside peers, are not counted as Claude sessions, resolveTarget never reads them, and a failing reader never costs the Claude read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-fleet-'));
  let listed = 0;
  const reader = { list: async ({ fresh }) => { listed++; return { ok: true, rows: [{ sessionId: `codex:${ID}`, cli: 'codex', tellable: true }], asOf: 'x', errors: [], skipped: { grok: 3 }, absent: ['muse'], processes: { ok: true, count: 2 }, codexLocks: 'read' }; } };
  fleet.configure({
    machineId: 'testbox', bridgePid: BRIDGE, resolveClaude: () => 'C:\\definitely\\not\\here\\claude.exe',
    bridgeToken: (cb) => cb({ il: 'High', elevated: true, pid: BRIDGE, basis: 'test' }), wrapStatus: () => ({ state: 'none' }), cards: () => [],
    projectsDir: dir, sessionsDir: dir, events: null, settingSourcesEmptyParents: () => null, operatorPids: () => [], nativeSessions: null,
    claudeProcs: (cb) => cb({ procs: [] }), otherClis: reader,
  });
  fleet.invalidate();
  fs.writeFileSync(path.join(dir, '41.json'), JSON.stringify({ pid: 41, sessionId: 'aaaa-1', cwd: 'C:\\x', startedAt: NOW - 1000, updatedAt: NOW, statusUpdatedAt: NOW, status: 'idle', kind: 'interactive', entrypoint: 'cli', name: 'alpha' }));
  fleet.configure({ claudeProcs: (cb) => cb({ procs: [{ pid: 41, ppid: 9, mem: 1, kind: 'cli', headless: false, cmd: '' }] }) });
  const r = await fleet.list({ fresh: true, light: true });
  assert.equal(r.peers.length, 1, 'the Codex row is not a peer');
  assert.equal(r.counts.peers, 1);
  assert.deepEqual(r.otherCliSessions.map((x) => x.sessionId), [`codex:${ID}`]);
  assert.equal(r.sources.otherClis.ok, true);
  assert.deepEqual(r.sources.otherClis.skipped, { grok: 3 });
  assert.deepEqual(r.sources.otherClis.absent, ['muse']);
  assert.equal(r.sources.otherClis.codexLocks, 'read');
  const before = listed;
  const t = await fleet.resolveTarget({ sessionId: 'aaaa-1' });
  assert.equal(t.ok, true);
  assert.equal(listed, before, 'process-control lookups never trigger a scan');

  fleet.configure({ otherClis: { list: async () => { throw new Error('child exploded'); } } });
  fleet.invalidate();
  const bad = await fleet.list({ fresh: true, light: true });
  assert.equal(bad.peers.length, 1, 'the Claude read is untouched');
  assert.equal(bad.status, 'partial');
  assert.match(bad.reason, /other CLIs: other-CLI discovery threw: child exploded/);
  assert.deepEqual(bad.otherCliSessions, []);

  fleet.configure({ otherClis: { list: async () => ({ ok: false, rows: [], error: 'the session scan timed out after 25 s' }) } });
  fleet.invalidate();
  const down = await fleet.list({ fresh: true, light: true });
  assert.equal(down.sources.otherClis.ok, false);
  assert.match(down.sources.otherClis.error, /timed out/);

  fleet.configure({ otherClis: null });
  fleet.invalidate();
  const none = await fleet.list({ fresh: true, light: true });
  assert.equal('otherCliSessions' in none, false, 'no reader wired: the answer is exactly what it was');
  fs.rmSync(dir, { recursive: true, force: true });
});
