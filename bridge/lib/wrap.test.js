// Pinned BEFORE anything reads a clock. The work-date tests below are about a
// UTC-vs-local off-by-one, so a runner in UTC would make them vacuously true.
// Node honours a runtime TZ change (verified v24), so this is the whole file's
// timezone, not a hint.
process.env.TZ = 'America/Los_Angeles';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wrap = require('./wrap.js');

const { parseWrapped, verdictFor, verifyArtifacts, isStale, CLOSEABLE, planSweep } = wrap;

/* The kill, the process table AND the harvester's spawner are fakes for the
 * whole file, seated before any test runs. A test that forgets to inject one
 * gets a refusal or a throw, never taskkill and never a real
 * `claude -p --dangerously-skip-permissions`: the first run of these tests
 * reached the real kill through system.js's load-time configure, and a
 * regression in alreadySaved would otherwise reach the real claude binary.
 * resolveClaude names a path that is not on disk, so launch() stops even
 * before the spawner. Every test that writes a record does it in sandbox()
 * temp folders, never the real ~/.claude/wraps. */
const NO_KILL = (pid, cb) => cb({ error: `test: no real kill (pid ${pid})` });
const NO_PROCS = (cb) => cb({ error: 'test: no real process table', procs: [] });
const NO_SPAWN = () => { throw new Error('test: no real spawn'); };
const NO_CLAUDE = () => 'C:\\test\\no-claude.exe';
const DEFAULT_PROJECTS = path.join(os.homedir(), '.claude', 'projects');
wrap.configure({ killPid: NO_KILL, claudeProcs: NO_PROCS, spawn: NO_SPAWN, resolveClaude: NO_CLAUDE });

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap6-'));
  const wrapsDir = path.join(root, 'wraps');
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(wrapsDir, { recursive: true });
  fs.mkdirSync(path.join(projectsDir, 'C--x'), { recursive: true });
  wrap.configure({ wrapsDir, projectsDir });
  return { root, wrapsDir, projectsDir };
}
// Back to the fakes (never the real spawner or claude), and the sandbox gone.
function restore(sb) {
  wrap.configure({
    wrapsDir: wrap.WRAPS_DIR, projectsDir: DEFAULT_PROJECTS,
    resolveClaude: NO_CLAUDE, spawn: NO_SPAWN, killPid: NO_KILL,
    sessionRecord: () => null, claudeProcs: NO_PROCS,
  });
  if (sb) fs.rmSync(sb.root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------------------
 * These are not style tests. Every one of them stands for a way the "save and
 * close everything" button could destroy work that was never actually saved.
 * ------------------------------------------------------------------------ */

/* -- parseWrapped: telling a real save from a harvester that gave up -------- */

test('null when the harvester never reported — it must NEVER read as success', () => {
  // The failure this exists for: `claude -p` exits 0 having refused, run out of
  // context, or crashed mid-answer. Exit code 0 is not a save.
  assert.equal(parseWrapped('I read the transcript and then stopped.'), null);
  assert.equal(parseWrapped(''), null);
});

test('an explicit empty wrap is [] — a real, closeable outcome', () => {
  // The prompt allows "nothing worth recording". That is different from
  // silence, and only one of the two is safe to close.
  assert.deepEqual(parseWrapped('Nothing durable here.\nWRAPPED nothing'), []);
});

test('pulls vault paths out of the WRAPPED line', () => {
  const out = 'blah\nWRAPPED wiki/chats/2026-08-24-x.md, wiki/log-inbox/2026-08-24-1900-y.md';
  assert.deepEqual(parseWrapped(out), [
    'wiki/chats/2026-08-24-x.md',
    'wiki/log-inbox/2026-08-24-1900-y.md',
  ]);
});

test('prose on the WRAPPED line is not mistaken for files', () => {
  assert.deepEqual(parseWrapped('WRAPPED nothing — the session had no durable content'), []);
});

test('backticks and trailing punctuation are stripped off paths', () => {
  assert.deepEqual(parseWrapped('WRAPPED `wiki/chats/a.md`, "wiki/projects/b.md".'), [
    'wiki/chats/a.md', 'wiki/projects/b.md',
  ]);
});

/* -- verdictFor: the gate the close button consults ------------------------ */

const V = (o) => verdictFor({ code: 0, out: '', artifacts: [], missing: [], ...o });

test('a non-zero exit is an error, whatever it claims', () => {
  assert.equal(V({ code: 1, out: 'WRAPPED wiki/chats/a.md' }).state, 'error');
});

test('no WRAPPED line is unverified — and unverified is not closeable', () => {
  const v = V({ out: 'I had a lovely time reading it.' });
  assert.equal(v.state, 'unverified');
  assert.equal(CLOSEABLE.has(v.state), false);
});

test('claimed files that are not on disk is unverified, not saved', () => {
  // The exact failure a green tick used to hide: the model names three pages it
  // never opened, and the session gets closed on the strength of that sentence.
  const v = V({ out: 'WRAPPED wiki/chats/a.md', artifacts: [], missing: ['wiki/chats/a.md'] });
  assert.equal(v.state, 'unverified');
  assert.match(v.reason, /not on disk/);
});

test('files that exist but predate the wrap is unverified', () => {
  // A page that was already there is not proof this wrap wrote anything.
  const v = V({
    out: 'WRAPPED wiki/chats/a.md',
    artifacts: [{ path: 'wiki/chats/a.md', fresh: false }],
  });
  assert.equal(v.state, 'unverified');
});

test('one fresh file on disk is a save', () => {
  const v = V({
    out: 'WRAPPED wiki/chats/a.md, wiki/log-inbox/b.md',
    artifacts: [{ path: 'wiki/chats/a.md', fresh: true }, { path: 'wiki/log-inbox/b.md', fresh: false }],
  });
  assert.equal(v.state, 'saved');
  assert.equal(CLOSEABLE.has(v.state), true);
});

test('an explicitly empty wrap is closeable', () => {
  const v = V({ out: 'WRAPPED nothing' });
  assert.equal(v.state, 'empty');
  assert.equal(CLOSEABLE.has(v.state), true);
});

test('only saved and empty are ever closeable', () => {
  // Written as an exhaustive assertion so that adding a new state cannot
  // silently widen what the button is allowed to kill.
  assert.deepEqual([...CLOSEABLE].sort(), ['empty', 'saved']);
});

/* -- verifyArtifacts against the real filesystem --------------------------- */

test('verifyArtifacts separates real fresh files from claims', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wraptest-'));
  const real = path.join(dir, 'real.md');
  fs.writeFileSync(real, '# hi');
  const { artifacts, missing } = await verifyArtifacts(
    [real, path.join(dir, 'imaginary.md')],
    Date.now() - 1000,
  );
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].fresh, true);
  assert.deepEqual(missing, [path.join(dir, 'imaginary.md')]);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* -- staleness: "saved at 5pm" must not look like "saved a minute ago" ----- */

test('a session that kept talking after its wrap reads as stale', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapstale-'));
  const t = path.join(dir, 's.jsonl');
  fs.writeFileSync(t, 'a'.repeat(100));
  const rec = { state: 'saved', transcript: { path: t, size: 100, mtimeMs: Date.now() } };
  assert.equal(isStale(rec), false);
  fs.appendFileSync(t, 'more turns happened');
  assert.equal(isStale(rec), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* -- planSweep: what the button is allowed to touch ------------------------ */

const proc = (o) => ({ kind: 'cli', helper: false, headless: false, session: null, ...o });

test('a BUSY session is never swept — including the one asking for it', () => {
  // Tapping "save and close everything" from the phone happens inside a live
  // session. Killing a session mid-turn is the one thing this must not do.
  const { targets, skipped } = planSweep([
    proc({ pid: 100, session: { id: 'aaa-111', status: 'busy', name: 'talking to me' } }),
    proc({ pid: 101, session: { id: 'bbb-222', status: 'idle', name: 'done' } }),
  ]);
  assert.deepEqual(targets.map((t) => t.pid), [101]);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].why, /still working/);
});

test('a session with no record is SKIPPED OUT LOUD, never silently', () => {
  // "Wrapping 6 sessions…" when there are 9 reads as success. Anything the
  // sweep cannot handle has to appear in the report with a reason.
  const { targets, skipped } = planSweep([proc({ pid: 200, session: null })]);
  assert.equal(targets.length, 0);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].why, /nothing to save/);
});

test('headless runs are reported, not swept', () => {
  const { targets, skipped } = planSweep([
    proc({ pid: 300, headless: true, session: { id: 'ccc-333', status: 'idle' } }),
  ]);
  assert.equal(targets.length, 0);
  assert.match(skipped[0].why, /background job/);
});

test('the Claude DESKTOP app is not a session and is left entirely alone', () => {
  // Measured 2026-08-22: closing these shuts Lenny's desktop app, not a chat.
  const { targets, skipped } = planSweep([
    proc({ pid: 400, kind: 'desktop', session: null }),
    proc({ pid: 401, kind: 'cli', helper: true, session: null }),
  ]);
  assert.equal(targets.length, 0);
  assert.equal(skipped.length, 0, 'not even listed — they were never candidates');
});

test('idle sessions with a transcript are the targets', () => {
  const { targets } = planSweep([
    proc({ pid: 500, session: { id: 'ddd-444', status: 'idle', name: 'Sector Tracking', cwd: 'C:\\x' } }),
  ]);
  assert.deepEqual(targets, [{ pid: 500, sessionId: 'ddd-444', name: 'Sector Tracking', cwd: 'C:\\x' }]);
});

/* -- alreadySaved: do not harvest the same transcript twice ---------------- */

test('a session saved with nothing said since is not saved again', async () => {
  // Six of the nine open sessions had already been harvested earlier the same
  // day. Without this, the sweep runs a full model pass on each of them a
  // second time and risks writing the near-duplicate page the wrap prompt
  // spends a paragraph trying to avoid.
  const sb = sandbox();
  try {
    const t = path.join(sb.projectsDir, 'C--x', 's.jsonl');
    fs.writeFileSync(t, 'x'.repeat(50));
    const id = 'dup-test-' + process.pid;
    const rec = { sessionId: id, state: 'saved', artifacts: [{ path: 'wiki/chats/a.md' }], transcript: { path: t, size: 50 } };
    fs.writeFileSync(path.join(sb.wrapsDir, `${id}.json`), JSON.stringify(rec));

    assert.ok(wrap.alreadySaved(id), 'unchanged since its save → skip the harvest');

    // The moment it says anything more, that save is out of date and it must be
    // re-saved before it can be closed.
    fs.appendFileSync(t, 'a new turn happened');
    assert.equal(wrap.alreadySaved(id), null);
  } finally { restore(sb); }
});

test('an unproven save is never treated as already saved', () => {
  const sb = sandbox();
  try {
    const id = 'unv-test-' + process.pid;
    fs.writeFileSync(path.join(sb.wrapsDir, `${id}.json`), JSON.stringify({ sessionId: id, state: 'unverified' }));
    assert.equal(wrap.alreadySaved(id), null);
  } finally { restore(sb); }
});

/* -- the work date is LOCAL, not UTC --------------------------------------- */
//
// Recorded twice in the vault before it was fixed (2026-08-22 key-hunt harvest,
// 2026-08-23 lenny-aa) and reproduced live on 2026-08-24. Transcript timestamps
// are UTC; Lenny works PT. Anything after 17:00 PT carried tomorrow's date.
//
// These tests only mean anything in a western timezone, which is where this
// machine lives — so they assert against an explicit one rather than the
// runner's, and skip rather than lie if the runtime has no tz database.

test('an evening PT session is dated today, not tomorrow', () => {
  const evening = Date.parse('2026-08-25T01:17:55Z');   // 2026-08-24 18:17 PT
  assert.equal(new Date(evening).toISOString().slice(0, 10), '2026-08-25', 'UTC really does read tomorrow');
  assert.equal(wrap.localDate(evening), '2026-08-24');
});

test('an evening session from YESTERDAY stays a HARVEST', () => {
  // The dangerous direction. Read in UTC, work done at 18:17 PT yesterday reads
  // as TODAY — which flips HARVEST to LIVE and unlocks the state-of-play
  // rewrite, the one write in the whole skill that can rewind a project.
  const p = wrap.buildWrapPrompt({
    transcript: 'C:/t/x.jsonl',
    lastActivity: Date.parse('2026-08-25T01:17:55Z'),   // 08-24 18:17 PT
    now: Date.parse('2026-08-26T00:30:00Z'),            // 08-25 17:30 PT
  });
  assert.match(p, /MODE: HARVEST/);
  assert.match(p, /WORK DATE: 2026-08-24/);
  assert.match(p, /Do NOT rewrite/);
});

/* -- slice 1 (2026-10-02): the sweep finds targets again, and the close gate
 *    proves the pid is still the session before it kills ------------------ */

test('planSweep returns the live CLI rows with their procStart, and names unregistered exes out loud', () => {
  const { targets, skipped } = planSweep([
    proc({ pid: 600, procStart: '134352505038638558', session: { id: 'eee-555', status: 'idle', name: 'Ops HUB', cwd: 'C:\\x' } }),
    proc({ pid: 601, kind: 'cli-unregistered', why: 'no session record for this pid', session: null }),
    proc({ pid: 602, kind: 'desktop', session: null }),
  ]);
  assert.deepEqual(targets, [{ pid: 600, sessionId: 'eee-555', name: 'Ops HUB', cwd: 'C:\\x', procStart: '134352505038638558' }]);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].why, /without a matching session record .* not closeable/);
});

test('the close gate re-checks that the pid still belongs to the planned session', () => {
  wrap.configure({ sessionRecord: (pid) => (pid === 700 ? { id: 'fff-666', procStart: '100' } : null) });
  assert.equal(wrap.stillSameSession({ pid: 700, sessionId: 'fff-666', procStart: '100' }).ok, true);
  assert.equal(wrap.stillSameSession({ pid: 700, sessionId: 'fff-666' }).ok, true, 'no procStart in the plan → sessionId match is the check');
  assert.match(wrap.stillSameSession({ pid: 700, sessionId: 'fff-666', procStart: '101' }).why, /pid reused/);
  assert.match(wrap.stillSameSession({ pid: 700, sessionId: 'zzz-000' }).why, /now belongs to session/);
  assert.match(wrap.stillSameSession({ pid: 701, sessionId: 'fff-666' }).why, /no session record/);
  wrap.configure({ sessionRecord: () => null });
});

test('a single Save on an already-saved, unchanged session is refused by name (the 08-23 refire)', async () => {
  const sb = sandbox();
  let spawned = 0;
  wrap.configure({ spawn: () => { spawned += 1; throw new Error('test: no real spawn'); } });
  try {
    const t = path.join(sb.projectsDir, 'C--x', 's.jsonl');
    fs.writeFileSync(t, 'x'.repeat(50));
    const id = 'single-test-' + process.pid;
    fs.writeFileSync(path.join(sb.wrapsDir, `${id}.json`), JSON.stringify({ sessionId: id, state: 'saved', artifacts: [{ path: 'wiki/chats/a.md' }], transcript: { path: t, size: 50 } }));
    const r = await new Promise((res) => wrap.wrapSession({ pid: 1, sessionId: id }, res));
    assert.equal(r.already, true);
    assert.match(r.reason, /already saved, nothing said since/);
    assert.equal(r.state, 'saved');
    assert.equal(spawned, 0, 'the spawner was never called');
  } finally { restore(sb); }
});

/* -- slice 6 (2026-10-08): the harvester runs on resolveClaude(), the single
 *    Save honours alreadySaved, and the DELAYED sweep kill re-reads the live
 *    process table and requires (pid, procStart) at GetProcessTimes precision.
 *    Every test here points wrap.js at temp folders (never the real
 *    ~/.claude/wraps/_sweep.json), injects the spawner and the kill, and so
 *    spawns no claude and kills nothing. ------------------------------------ */

const { EventEmitter } = require('events');
// sandbox(), restore() and the NO_* fakes are at the top of the file.
async function until(fn, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
}
// Loading system.js re-configures wrap.js with the REAL process table and
// kill; put the fakes straight back.
function loadSystemSafely() {
  const sys = require('./system.js');
  wrap.configure({ killPid: NO_KILL, claudeProcs: NO_PROCS });
  return sys;
}
function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {};
  return c;
}

test("the harvester runs on resolveClaude()'s binary with -p, never a hard-coded path", async () => {
  const sb = sandbox();
  const id = 'rc-test-' + process.pid;
  fs.writeFileSync(path.join(sb.projectsDir, 'C--x', `${id}.jsonl`), '{"type":"user"}\n');
  const seen = [];
  let child;
  wrap.configure({
    resolveClaude: () => process.execPath,   // a real file on disk, never run
    spawn: (cmd, args, opts) => { seen.push({ cmd, args, opts }); child = fakeChild(); return child; },
  });
  try {
    const r = await new Promise((res) => wrap.wrapSession({ pid: 1, sessionId: id }, res));
    assert.equal(r.started, true);
    assert.ok(await until(() => seen.length === 1), 'the injected spawner was called');
    assert.equal(seen[0].cmd, process.execPath);
    assert.equal(seen[0].args[0], '-p');
    assert.equal(seen[0].opts.windowsHide, true);
    child.stdout.emit('data', 'Nothing durable.\nWRAPPED nothing');
    child.emit('close', 0);
    assert.ok(await until(() => wrap.wrapStatus(id).state === 'empty'), `state ${wrap.wrapStatus(id).state}`);
  } finally { restore(sb); }
});

test('a resolveClaude() path that is not on disk is an error by name, and nothing is spawned', async () => {
  const sb = sandbox();
  const id = 'rc-missing-' + process.pid;
  fs.writeFileSync(path.join(sb.projectsDir, 'C--x', `${id}.jsonl`), '{"type":"user"}\n');
  let spawned = 0;
  wrap.configure({ resolveClaude: () => 'C:\\nope\\claude.exe', spawn: () => { spawned += 1; return fakeChild(); } });
  try {
    await new Promise((res) => wrap.wrapSession({ pid: 1, sessionId: id }, res));
    assert.ok(await until(() => wrap.wrapStatus(id).state === 'error'));
    assert.match(wrap.wrapStatus(id).error, /claude CLI not found \(C:\\nope\\claude\.exe\)/);
    assert.equal(spawned, 0);
  } finally { restore(sb); }
});

test('single Save: alreadySaved short-circuits (no spawn); force re-saves', async () => {
  const sb = sandbox();
  const id = 'single6-' + process.pid;
  const t = path.join(sb.projectsDir, 'C--x', `${id}.jsonl`);
  fs.writeFileSync(t, 'x'.repeat(50));
  fs.writeFileSync(path.join(sb.wrapsDir, `${id}.json`), JSON.stringify({ sessionId: id, state: 'saved', artifacts: [], transcript: { path: t, size: 50 } }));
  const seen = [];
  let child;
  wrap.configure({ resolveClaude: () => process.execPath, spawn: (cmd, args) => { seen.push(args); child = fakeChild(); return child; } });
  try {
    const a = await new Promise((res) => wrap.wrapSession({ pid: 1, sessionId: id }, res));
    assert.equal(a.already, true);
    assert.match(a.reason, /already saved, nothing said since/);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(seen.length, 0, 'no second harvest');
    const b = await new Promise((res) => wrap.wrapSession({ pid: 1, sessionId: id, force: true }, res));
    assert.equal(b.started, true);
    assert.ok(await until(() => seen.length === 1), 'force runs the harvester');
    child.emit('close', 1);
    assert.ok(await until(() => wrap.wrapStatus(id).state === 'error'));
  } finally { restore(sb); }
});

// One saved, idle target; the second process-table read (the pre-kill
// re-check) is whatever `live` says.
function runSweep(sb, live) {
  const id = 'sweep6-' + Math.random().toString(36).slice(2, 10);
  const t = path.join(sb.projectsDir, 'C--x', `${id}.jsonl`);
  fs.writeFileSync(t, 'y'.repeat(40));
  fs.writeFileSync(path.join(sb.wrapsDir, `${id}.json`), JSON.stringify({ sessionId: id, state: 'saved', reason: '1 page in the vault', artifacts: [{ path: 'wiki/chats/a.md' }], transcript: { path: t, size: 40 } }));
  const planned = { pid: 900, kind: 'cli', precision: 'exact', procStart: '134352505038638558', helper: false, headless: false, session: { id, status: 'idle', name: 'sweep me', cwd: 'C:\\x' } };
  let reads = 0;
  let spawns = 0;
  const kills = [];
  // system.js's own comparison (exact at GetProcessTimes precision), read
  // from it here; wrap.js never require()s it (see the deps note there).
  const { procStartMatch } = loadSystemSafely();
  wrap.configure({
    procStartMatch,
    sessionRecord: (pid) => (pid === 900 ? { id, procStart: '134352505038638558' } : null),
    claudeProcs: (cb) => { reads += 1; cb(reads === 1 ? { procs: [planned] } : live(planned)); },
    killPid: (pid, cb) => { kills.push(pid); cb({ ok: true }); },
    // The target is already saved: a harvest here would be a regression, and
    // it still never reaches a real claude.
    spawn: () => { spawns += 1; throw new Error('test: no real spawn'); },
  });
  return new Promise((res) => wrap.startSweep({ close: true }, (r) => res({ r, kills, reads: () => reads, spawns: () => spawns, id })));
}

test('sweep: the delayed kill re-reads the process table and kills only on an EXACT (pid, procStart) match', async () => {
  const sb = sandbox();
  try {
    const { r, kills, reads, spawns, id } = await runSweep(sb, (p) => ({ procs: [p] }));
    assert.equal(r.started, true);
    assert.equal(spawns(), 0, 'already saved: no harvester was spawned');
    assert.equal(reads(), 2, 'the process table was read again before the kill');
    assert.deepEqual(kills, [900]);
    const item = wrap.sweepStatus().items.find((i) => i.sessionId === id);
    assert.equal(item.closed, true);
  } finally { restore(sb); }
});

test('sweep: a pid reused by a newer claude.exe (start time changed) kills NOTHING', async () => {
  const sb = sandbox();
  try {
    const { kills, id } = await runSweep(sb, (p) => ({ procs: [{ ...p, kind: 'cli-unregistered', why: 'procStart mismatch (pid reused by a newer claude.exe?)', procStart: null, session: null }] }));
    assert.deepEqual(kills, []);
    const item = wrap.sweepStatus().items.find((i) => i.sessionId === id);
    assert.equal(item.closed, false);
    assert.match(item.reason, /^saved, but not closed: pid reused/);
  } finally { restore(sb); }
});

test('sweep: an exact start time that differs from the plan kills nothing (procStartMatch says no)', async () => {
  const sb = sandbox();
  try {
    const { kills, id } = await runSweep(sb, (p) => ({ procs: [{ ...p, procStart: '134352505038638559' }] }));
    assert.deepEqual(kills, []);
    assert.match(wrap.sweepStatus().items.find((i) => i.sessionId === id).reason, /pid reused: procStart mismatch/);
  } finally { restore(sb); }
});

test('sweep: a start time read only at CIM microsecond precision is not trusted for a kill', async () => {
  const sb = sandbox();
  try {
    const { kills, id } = await runSweep(sb, (p) => ({ procs: [{ ...p, precision: 'micro' }] }));
    assert.deepEqual(kills, []);
    assert.match(wrap.sweepStatus().items.find((i) => i.sessionId === id).reason, /micro precision only, not GetProcessTimes — not closing/);
  } finally { restore(sb); }
});

test('sweep: a process already gone, or an unread table, kills nothing and says which', async () => {
  const sb = sandbox();
  try {
    const gone = await runSweep(sb, () => ({ procs: [] }));
    assert.deepEqual(gone.kills, []);
    assert.match(wrap.sweepStatus().items.find((i) => i.sessionId === gone.id).reason, /the process is already gone/);
    const unread = await runSweep(sb, () => ({ error: 'powershell timed out', procs: [] }));
    assert.deepEqual(unread.kills, []);
    assert.match(wrap.sweepStatus().items.find((i) => i.sessionId === unread.id).reason, /process table unread: powershell timed out/);
  } finally { restore(sb); }
});

test('planSweep over a realistic table: one target, every other row skipped out loud or never a candidate', () => {
  const { targets, skipped } = planSweep([
    proc({ pid: 1, kind: 'desktop', exe: 'C:\\Users\\operator\\AppData\\Local\\AnthropicClaude\\claude.exe' }),
    proc({ pid: 2, kind: 'cli', helper: true }),
    proc({ pid: 3, kind: 'cli-unregistered', why: 'procStart mismatch' }),
    proc({ pid: 4, headless: true, session: { id: 'h-1', status: 'idle' } }),
    proc({ pid: 5, procStart: '10', session: { id: 'b-1', status: 'busy', name: 'mid-turn' } }),
    proc({ pid: 6, procStart: '20', session: { id: 'i-1', status: 'idle', name: 'quiet', cwd: 'C:\\q' } }),
    proc({ pid: 7, kind: 'other' }),
  ]);
  assert.deepEqual(targets, [{ pid: 6, sessionId: 'i-1', name: 'quiet', cwd: 'C:\\q', procStart: '20' }]);
  assert.deepEqual(skipped.map((s) => s.pid), [3, 4, 5]);
  assert.match(skipped[0].why, /not closeable/);
  assert.match(skipped[1].why, /background job/);
  assert.match(skipped[2].why, /still working/);
});
