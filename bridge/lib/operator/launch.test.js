const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const launch = require('./launch.js');

/* Slice 4.0 — the de-elevation launch probe, node side. The probe runs against
 * lib/operator/launch.fake-exe.js (FAKE_OP_LAUNCH env), never the real
 * operator-launch.exe, never a real token, never a real kill. Every answer is
 * law-2 shaped; the winner gate is Medium + not-Full + same-session + marker. */

const FAKE = path.join(__dirname, 'launch.fake-exe.js');

// A candidate that de-elevated as designed (passes the winner gate), and one that failed.
const pass = (name, o = {}) => ({
  name, attempted: true, ok: true, childPid: 100 + name.charCodeAt(1), parentPid: 4242, sessionId: 1,
  integrity: 'Medium', elevationType: 'Limited', logonLuid: '0x3e7',
  stdio: { sentBytes: 40, gotBytes: 90, marker: true, whoamiLevel: 'Medium Mandatory Level' },
  ms: 120, error: null, ...o,
});
const fail = (name, message, o = {}) => ({
  name, attempted: true, ok: false, childPid: null, parentPid: 4242, sessionId: null,
  integrity: null, elevationType: null, logonLuid: null,
  stdio: { sentBytes: 0, gotBytes: 0, marker: false, whoamiLevel: null },
  ms: 25, error: { api: 'CreateProcessAsUser', code: 1314, message }, ...o,
});

// A built, current exe on a temp root; the fake is launched through an injected
// spawn carrying FAKE_OP_LAUNCH. Returns the root, a captured log array, cleanup.
function setup(scenario, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oplaunch-'));
  const src = path.join(root, 'operator-launch.cs');
  fs.writeFileSync(src, 'class OperatorLaunch {}\n');
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'operator-launch.exe'), 'fake');
  fs.writeFileSync(path.join(root, 'bin', 'operator-launch.exe.src.sha256'), crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex'));
  const logs = [];
  launch._reset();
  launch.configure({
    exePath: path.join(root, 'bin', 'operator-launch.exe'),
    srcPath: src,
    stampPath: path.join(root, 'bin', 'operator-launch.exe.src.sha256'),
    buildScript: path.join(root, 'build-operator-launch.ps1'),
    dataDir: path.join(root, 'data'),
    bridgeToken: (cb) => cb({ il: 'High', elevated: true }),
    spawn: (cmd, args, o) => spawn(process.execPath, [FAKE, ...args], { ...o, env: { ...process.env, FAKE_OP_LAUNCH: JSON.stringify(scenario || {}) } }),
    build: (s, cb) => cb({ error: 'not in tests' }),
    log: (l) => logs.push(l),
    ...opts,
  });
  return { root, logs, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const saved = (root) => JSON.parse(fs.readFileSync(path.join(root, 'data', 'launch-probe.json'), 'utf8'));

test('winner b2: the first de-elevated route wins and is logged + persisted', async () => {
  const s = setup({ candidates: [pass('b2'), pass('b3')] });
  const r = await launch.probe({});
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.equal(r.winner, 'b2');
  assert.equal(r.candidates.length, 2);
  assert.equal(r.host.sessionId, 1);
  assert.match(s.logs.join('\n'), /launch probe: winner b2 \(il=Medium session=1\)/);
  assert.equal(saved(s.root).winner, 'b2');
  s.cleanup();
});

test('only b3: b2 failed, b3 de-elevated → winner b3', async () => {
  const s = setup({ candidates: [fail('b2', 'restricted token was odd'), pass('b3')] });
  const r = await launch.probe({});
  assert.equal(r.ok, true);
  assert.equal(r.winner, 'b3');
  assert.match(s.logs.join('\n'), /winner b3/);
  s.cleanup();
});

test('none: every route fails the gate → winner null, every error kept, "no candidate passed"', async () => {
  const s = setup({
    candidates: [
      fail('b2', 'TokenLinkedToken identification level', { name: 'b1' }),                 // b1 identification
      pass('b2', { integrity: 'High', elevationType: 'Full' }),                            // b2 came back High/Full — not de-elevated
      fail('b3', 'seclogon service is disabled', { error: { api: 'CreateProcessWithTokenW', code: 1312, message: 'seclogon service is disabled' } }),
    ],
  });
  const r = await launch.probe({});
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.equal(r.winner, null);
  assert.equal(r.candidates.length, 3);
  assert.equal(r.candidates[0].error.message, 'TokenLinkedToken identification level');
  assert.equal(r.candidates[2].error.message, 'seclogon service is disabled');
  assert.match(s.logs.join('\n'), /launch probe: no candidate passed/);
  assert.equal(saved(s.root).winner, null);
  s.cleanup();
});

test('a trailing route-a marker ("not probed here") is never mistaken for a winner', async () => {
  const s = setup({ candidates: [pass('b2'), { name: 'a', attempted: false, error: { api: null, code: null, message: 'not probed here' } }] });
  const r = await launch.probe({});
  assert.equal(r.winner, 'b2');
  assert.equal(r.candidates[1].attempted, false);
  s.cleanup();
});

test('build-if-stale fails by name and never spawns a process', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oplaunch-stale-'));
  const src = path.join(root, 'operator-launch.cs');
  fs.writeFileSync(src, 'class X {}\n');
  fs.writeFileSync(path.join(root, 'build-operator-launch.ps1'), '# stub so runBuild calls the injected build\n');   // exe + stamp absent → stale
  let spawned = 0;
  launch._reset();
  launch.configure({
    exePath: path.join(root, 'bin', 'operator-launch.exe'),
    srcPath: src,
    stampPath: path.join(root, 'bin', 'operator-launch.exe.src.sha256'),
    buildScript: path.join(root, 'build-operator-launch.ps1'),
    dataDir: path.join(root, 'data'),
    bridgeToken: (cb) => cb({ il: 'High', elevated: true }),
    spawn: () => { spawned++; throw new Error('a stale build must never spawn'); },
    build: (sc, cb) => cb({ error: 'csc.exe exploded' }),
    log: () => {},
  });
  const r = await launch.probe({});
  assert.equal(r.ok, false);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /operator-launch\.exe missing — build-operator-launch\.ps1 failed: csc\.exe exploded/);
  assert.equal(spawned, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a missing operator-launch.cs fails by name, no build, no spawn', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oplaunch-nosrc-'));
  let spawned = 0;
  let built = 0;
  launch._reset();
  launch.configure({
    exePath: path.join(root, 'bin', 'operator-launch.exe'),
    srcPath: path.join(root, 'operator-launch.cs'),       // does not exist
    stampPath: path.join(root, 'bin', 'operator-launch.exe.src.sha256'),
    buildScript: path.join(root, 'build-operator-launch.ps1'),
    dataDir: path.join(root, 'data'),
    bridgeToken: (cb) => cb({ il: 'High', elevated: true }),
    spawn: () => { spawned++; return null; },
    build: (sc, cb) => { built++; cb({ ok: true }); },
    log: () => {},
  });
  const r = await launch.probe({});
  assert.equal(r.ok, false);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /operator-launch\.cs missing/);
  assert.equal(spawned, 0);
  assert.equal(built, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the overall cap returns an error and kills through the injectable — never a real pid', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oplaunch-cap-'));
  const src = path.join(root, 'operator-launch.cs');
  fs.writeFileSync(src, 'class X {}\n');
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'operator-launch.exe'), 'fake');
  fs.writeFileSync(path.join(root, 'bin', 'operator-launch.exe.src.sha256'), crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex'));
  // A fabricated child that never closes, and a captured cap timer: no OS process,
  // no pid, so the kill can never reach anything real.
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let realKillAttempt = false;
  child.kill = () => { realKillAttempt = true; };
  let killed = null;
  let capFn = null;
  launch._reset();
  launch.configure({
    exePath: path.join(root, 'bin', 'operator-launch.exe'),
    srcPath: src,
    stampPath: path.join(root, 'bin', 'operator-launch.exe.src.sha256'),
    buildScript: path.join(root, 'build-operator-launch.ps1'),
    dataDir: path.join(root, 'data'),
    bridgeToken: (cb) => cb({ il: 'High', elevated: true }),
    spawn: () => child,
    kill: (c) => { killed = c; },                 // injectable spy — not child.kill()
    setTimer: (fn) => { capFn = fn; return 1; },  // capture the cap; do not schedule
    clearTimer: () => {},
    log: () => {},
  });
  const pending = launch.probe({});
  for (let i = 0; i < 50 && !capFn; i++) await new Promise((r) => setImmediate(r));   // let spawn + setTimer run
  assert.ok(capFn, 'the cap timer was scheduled');
  capFn();                                        // fire the cap
  const r = await pending;
  assert.equal(r.ok, false);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /exceeded the 60s cap/);
  assert.equal(killed, child, 'the cap killed through the injectable');
  assert.equal(realKillAttempt, false, 'no fake pid reached a real kill');
  fs.rmSync(root, { recursive: true, force: true });
});

test('op.probe refuses when the bridge is not High', async () => {
  let spawned = 0;
  const s = setup({ candidates: [pass('b2')] }, { bridgeToken: (cb) => cb({ il: 'Medium', elevated: false }), spawn: () => { spawned++; return null; } });
  const r = await launch.probe({});
  assert.equal(r.ok, false);
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /not elevated: Medium/);
  assert.equal(spawned, 0, 'a refused probe never touches the exe');
  s.cleanup();
});

test('a second op.probe while one runs is refused busy', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oplaunch-busy-'));
  const src = path.join(root, 'operator-launch.cs');
  fs.writeFileSync(src, 'class X {}\n');
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'operator-launch.exe'), 'fake');
  fs.writeFileSync(path.join(root, 'bin', 'operator-launch.exe.src.sha256'), crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex'));
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  launch._reset();
  launch.configure({
    exePath: path.join(root, 'bin', 'operator-launch.exe'),
    srcPath: src,
    stampPath: path.join(root, 'bin', 'operator-launch.exe.src.sha256'),
    buildScript: path.join(root, 'build-operator-launch.ps1'),
    dataDir: path.join(root, 'data'),
    bridgeToken: (cb) => cb({ il: 'High', elevated: true }),
    spawn: () => child,                 // never closes → the first probe stays in flight
    setTimer: () => 1,
    clearTimer: () => {},
    log: () => {},
  });
  const first = launch.probe({});
  for (let i = 0; i < 20; i++) await Promise.resolve();   // let the first gate pass and claim the slot
  const second = await launch.probe({});
  assert.equal(second.ok, false);
  assert.equal(second.status, 'busy');
  assert.match(second.reason, /busy/);
  child.emit('close', 0);                                 // release the first (no output → error row)
  const r1 = await first;
  assert.equal(r1.ok, false);
  fs.rmSync(root, { recursive: true, force: true });
});

/* ---------------------------------------------------------- launchHeld (4.3) */

const readAll = (stream) => new Promise((resolve) => {
  const chunks = [];
  stream.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
  stream.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
  stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  stream.resume();
});

test('launchHeld: the receipt is read, the child is handed back paused, and the stream flows on resume', async () => {
  const s = setup({ streamLines: ['{"type":"system","subtype":"init"}', '{"type":"result"}'] });
  const r = await launch.launchHeld({ exe: 'C:\\claude.exe', args: ['-p', '--model', 'sonnet'], cwd: 'C:\\x', envFile: path.join(s.root, 'env.json') });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.receipt.route, 'b3');
  assert.equal(r.receipt.integrity, 'Medium');
  assert.equal(r.receipt.childPid, 4242);
  assert.equal(typeof r.kill, 'function');
  const text = await readAll(r.child.stdout);
  assert.match(text, /"subtype":"init"/);
  assert.match(text, /"type":"result"/);
  s.cleanup();
});

test('launchHeld: bytes glued to the receipt line in ONE chunk reach held.js intact (R8 leftover unshift)', async () => {
  const s = setup({ glued: '{"type":"first","n":1}\n', streamLines: ['{"type":"second"}'] });
  const r = await launch.launchHeld({ exe: 'C:\\claude.exe', args: [], cwd: 'C:\\x', envFile: path.join(s.root, 'env.json') });
  assert.equal(r.ok, true, r.reason);
  const text = await readAll(r.child.stdout);
  assert.ok(text.startsWith('{"type":"first","n":1}\n'), 'the first stream line was not swallowed with the receipt');
  assert.match(text, /"type":"second"/);
  s.cleanup();
});

test('launchHeld: the exe exiting with a {launchError} before a receipt fails by name', async () => {
  const s = setup({ launchRefuse: { message: 'child did not de-elevate (il=High)' } });
  const r = await launch.launchHeld({ exe: 'C:\\claude.exe', args: [], cwd: 'C:\\x', envFile: path.join(s.root, 'env.json') });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /exited \(9\) before a receipt/);
  assert.match(r.reason, /child did not de-elevate/);
  s.cleanup();
});

test('launchHeld: a non-elevated bridge refuses and spawns nothing', async () => {
  let spawned = 0;
  const s = setup({ streamLines: [] }, { bridgeToken: (cb) => cb({ il: 'Medium', elevated: false }), spawn: () => { spawned++; return null; } });
  const r = await launch.launchHeld({ exe: 'C:\\claude.exe', args: [], cwd: 'C:\\x', envFile: path.join(s.root, 'env.json') });
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /^not elevated: Medium/);
  assert.equal(spawned, 0);
  s.cleanup();
});

test('launchHeld: a flood with no receipt newline hits the byte cap, fails, and kills through the injectable', async () => {
  let killed = null;
  const s = setup({ noReceiptBytes: 70 * 1024 }, { kill: (c) => { killed = c; try { c.kill(); } catch { /* reap the real fake */ } } });
  const r = await launch.launchHeld({ exe: 'C:\\claude.exe', args: [], cwd: 'C:\\x', envFile: path.join(s.root, 'env.json') });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no receipt newline \(cap 65536\)/);
  assert.ok(killed, 'the cap killed through the injectable');
  s.cleanup();
});

test('launchHeld: no receipt within the timeout fails by name and kills', async () => {
  let killed = null;
  let capFn = null;
  const s = setup({ silent: true }, {
    kill: (c) => { killed = c; try { c.kill(); } catch { /* reap */ } },
    setTimer: (fn) => { capFn = fn; return 1; },
    clearTimer: () => {},
    receiptMs: 50,
  });
  // A fake that writes nothing then stays open.
  const pending = launch.launchHeld({ exe: 'C:\\claude.exe', args: [], cwd: 'C:\\x', envFile: path.join(s.root, 'env.json') });
  for (let i = 0; i < 50 && !capFn; i++) await new Promise((res) => setImmediate(res));
  assert.ok(capFn, 'the receipt timer was scheduled');
  capFn();
  const r = await pending;
  assert.equal(r.ok, false);
  assert.match(r.reason, /sent no receipt within/);
  assert.ok(killed);
  s.cleanup();
});
