const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const hand = require('./hand.js');

/* lib/hand.js against a FAKE exe (lib/hand.fake-exe.js) — never the real one.
 * Pins: release is always allowed; arm refuses a non-elevated bridge and a
 * stale exe by name; one holder; the exe's refusals verbatim; proven.json
 * gates input (grant-only needs a fresh press per act); opId receipts; the
 * fixed proof stops at the first failing step, names it and cleans up its own
 * tab; a probe pass counts only from a background start; release cancels an
 * arm on its way; EOF shutdown (then kill); events forwarded; the exe crashing,
 * hanging or never getting ready comes back as a named law-2 row; screenshot
 * foreground {hwnd, rect, monitor}; tree {pid, any:true}; hand.status keeps
 * lastProof + monitors across a disarm; step 3 asks for the grant before its
 * method-4 probe; the terminal run reaches the exe's tier rule in every proven
 * state; ready keeps policyLoaded/policyError; Notepad's tabs carry Store
 * Notepad's real TabItem names ("<file>. Unmodified." / "<file>. Modified.",
 * measured 2026-10-02) and close-own-tab refuses a tab that reads "Modified.";
 * the stop run waits for Lenny's mouse and keyboard to be still (selfcheck
 * idleMs) before it types and says "typing" first; every cleanup act settles
 * and a touched one is retried once; every proof reply carries cleanup, which
 * says in words whether its tab is still open and dirty; a proven method types
 * unattended only with policy.json input.unattendedAllowed (plan §3 rule 8);
 * the stop run's 8.3 passes only when the document read back after the stop
 * holds exactly the characters typed (count and content), and a garbled or
 * unreadable read-back fails 8.3 by name with the tab still saved and closed. */

const FAKE = path.join(__dirname, 'hand.fake-exe.js');
// The phone as the bridge sees it: the hub stamps clientId on every client frame.
const PH = { caller: 'phone', clientId: 'c-phone-1' };
const POLICY = path.join(__dirname, '..', 'hand', 'policy.json');

function setup(o = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hand-test-'));
  const src = path.join(root, 'hand.cs');
  fs.writeFileSync(src, '// fake source\nclass Hand {}\n');
  fs.mkdirSync(path.join(root, 'bin'));
  const exe = path.join(root, 'bin', 'hand.exe');
  const stampPath = path.join(root, 'bin', 'hand.exe.src.sha256');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
  if (!o.noExe) fs.writeFileSync(exe, 'not a real exe');
  if (!o.noExe) fs.writeFileSync(stampPath, o.staleStamp ? 'deadbeef' : `${sha.toUpperCase()}\r\n`);
  const buildScript = path.join(root, 'build-hand.ps1');
  fs.writeFileSync(buildScript, '# fake build script, never run by the tests\n');
  const events = [];
  const spawned = [];
  const builds = [];
  const trace = [];   // emits and requests to the exe, in the order they happened
  // Lenny's word (policy.json input.unattendedAllowed) on or off for this test:
  // a copy of the real policy in the temp root, never the real file.
  let policyPath = POLICY;
  if (o.unattendedAllowed !== undefined) {
    const pol = JSON.parse(fs.readFileSync(POLICY, 'utf8'));
    pol.input = { ...(pol.input || {}), unattendedAllowed: o.unattendedAllowed };
    policyPath = path.join(root, 'policy.json');
    fs.writeFileSync(policyPath, JSON.stringify(pol, null, 2));
  }
  // The fake's steering, serialized at EVERY spawn: a test may change it
  // between spawns (t.fake.preTabs = … before the next arm).
  const fake = o.fake || (o.fake = {});
  hand._reset();
  hand.configure({
    exePath: exe, srcPath: src, stampPath, buildScript, policyPath,
    shotsDir: path.join(root, 'shots'), provenPath: path.join(root, 'data', 'proven.json'),
    // The tab ledger and the proof log live in the temp root — never the real data/hand.
    tabsPath: path.join(root, 'data', 'tabs.json'), proofsLog: path.join(root, 'data', 'proofs.jsonl'),
    now: o.now || (() => Date.now()),
    scratchDir: path.join(root, 'scratch'), cwd: root,
    bridgeToken: (cb) => cb(o.token || { il: 'High', elevated: true }),
    spawn: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      const child = spawn(process.execPath, [FAKE, ...args], { ...opts, env: { ...process.env, FAKE_HAND: JSON.stringify(fake) } });
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk, ...rest) => { try { trace.push({ sent: JSON.parse(String(chunk)) }); } catch {} return write(chunk, ...rest); };
      return child;
    },
    build: (script, cb) => {
      builds.push(script);
      if (o.build) return o.build({ exe, stampPath, sha }, cb);
      cb({ error: 'csc.exe not found' });
    },
    listPids: (image, cb) => cb(image === 'WindowsTerminal.exe' ? [555] : []),
    emit: (ev) => { events.push(ev); trace.push({ emit: ev }); },
    log: () => {},
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    timeouts: { request: 4000, ready: 4000, shutdown: 400, release: 2000, proof: 4000, lockWait: 3000, lockPoll: 5, grantWait: 2000, saveWait: 800, savePoll: 20, ...(o.timeouts || {}) },
  });
  const prove = (methods) => {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'proven.json'), JSON.stringify({ methods, at: 'test' }));
  };
  // maxRetries: Windows hands back EPERM while a just-exited fake child still holds a file in the temp root (CI, 2026-10-07).
  const cleanup = async () => { await hand.shutdown(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); };
  return { root, exe, events, spawned, builds, trace, prove, cleanup, fake };
}

const law2 = (r) => {
  assert.equal(typeof r.ok, 'boolean');
  assert.ok(['done', 'partial', 'error', 'refused', 'busy', 'held', 'stopped', 'locked'].includes(r.status), `status ${r.status}`);
  assert.ok('reason' in r);
  if (!r.ok) assert.ok(r.reason, 'a refusal names its reason');
  assert.ok(r.asOf);
  assert.ok(r.bridge && 'il' in r.bridge && 'elevated' in r.bridge);
  assert.ok(r.hand && 'armed' in r.hand && 'holder' in r.hand && 'pid' in r.hand);
};

test('release is always allowed: with nothing running, and from a caller who does not hold the hand', async () => {
  const t = setup();
  const idle = await hand.release({ caller: 'anyone' });
  law2(idle);
  assert.equal(idle.ok, true);
  assert.equal(idle.running, false);
  assert.equal(t.spawned.length, 0, 'release never spawns the exe');
  const a = await hand.arm({ ...PH });
  assert.equal(a.ok, true, a.reason);
  const r = await hand.release({ caller: 'some-helm' });
  law2(r);
  assert.equal(r.ok, true);
  assert.equal(r.hand.armed, false);
  assert.equal(r.hand.holder, null);
  assert.ok(r.hand.pid, 'release keeps the process alive');
  await t.cleanup();
});

test('arm refuses a non-elevated bridge by name and never spawns', async () => {
  const t = setup({ token: { il: 'Medium', elevated: false } });
  const r = await hand.arm({ ...PH });
  law2(r);
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'not elevated: Medium');
  assert.equal(t.spawned.length, 0);
  await t.cleanup();
});

test('spawned on the first arm only, with --policy/--shots, cwd and windowsHide', async () => {
  const t = setup();
  const st = await hand.status();
  law2(st);
  assert.equal(st.running, false);
  assert.equal(t.spawned.length, 0, 'status never spawns');
  assert.equal(st.stopKey, 'Ctrl+Alt+Pause', 'status names the stop key from policy.json');
  assert.equal(st.grantKey, 'Ctrl+Alt+Y');
  assert.equal(st.keys.stop.vk, 19);
  assert.deepEqual(st.proven.methods, []);
  await hand.arm({ ...PH });
  assert.equal(t.spawned.length, 1);
  const s = t.spawned[0];
  assert.equal(s.cmd, t.exe);
  assert.deepEqual(s.args, ['--policy', POLICY, '--shots', path.join(t.root, 'shots')]);
  assert.equal(s.opts.cwd, t.root);
  assert.equal(s.opts.windowsHide, true);
  assert.ok(fs.existsSync(path.join(t.root, 'shots')), 'shots dir made');
  await t.cleanup();
});

test('a stale exe is rebuilt once; a failed build is named and nothing spawns', async () => {
  const t = setup({ staleStamp: true });
  const r = await hand.arm({ ...PH });
  law2(r);
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /^hand\.exe stale \(built from a different hand\.cs\) — build-hand\.ps1 failed: csc\.exe not found$/);
  assert.equal(t.builds.length, 1);
  assert.equal(t.spawned.length, 0);
  await t.cleanup();

  const m = setup({ noExe: true });
  const r2 = await hand.arm({ ...PH });
  assert.match(r2.reason, /^hand\.exe missing — build-hand\.ps1 failed/);
  await m.cleanup();

  const ok = setup({ noExe: true, build: ({ exe, stampPath, sha }, cb) => { fs.writeFileSync(exe, 'built'); fs.writeFileSync(stampPath, sha); cb({ ok: true }); } });
  const r3 = await hand.arm({ ...PH });
  assert.equal(r3.ok, true, r3.reason);
  assert.equal(ok.builds.length, 1);
  await ok.cleanup();
});

test('one holder: a second caller is busy, by name; the holder works', async () => {
  const t = setup();
  const a = await hand.arm({ ...PH });
  assert.equal(a.ok, true);
  assert.equal(a.hand.holder, 'phone');
  const b = await hand.arm({ caller: 'operator' });
  assert.equal(b.status, 'busy');
  assert.equal(b.reason, 'busy: hand held by phone');
  for (const fn of ['screenshot', 'tree', 'act', 'disarm']) {
    const r = await hand[fn]({ caller: 'operator', target: { hwnd: 1 }, opId: 'z', action: 'invoke' });
    assert.equal(r.status, 'busy', fn);
    assert.equal(r.reason, 'busy: hand held by phone', fn);
  }
  const again = await hand.arm({ ...PH });
  assert.equal(again.reason, 'already armed');
  const s = await hand.screenshot({ ...PH, monitor: 2 });
  law2(s);
  assert.equal(s.ok, true, s.reason);
  assert.equal(s.width, 1280);
  assert.ok(s.jpegBase64.length > 0);
  assert.equal(Buffer.from(s.jpegBase64, 'base64')[0], 0xff);
  assert.equal(s.fileId, path.basename(s.file));
  await t.cleanup();
});

test('holder-only verbs are refused "not armed" when nobody armed the hand', async () => {
  const t = setup();
  const r = await hand.tree({ ...PH, target: { hwnd: 1 } });
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'not armed');
  assert.equal(t.spawned.length, 0);
  await t.cleanup();
});

test("the exe's own arm refusal is relayed verbatim and nobody holds the hand", async () => {
  const t = setup({ fake: { refuseArm: 'stop key taken — not arming' } });
  const r = await hand.arm({ ...PH });
  law2(r);
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'stop key taken — not arming');
  assert.equal(r.hand.holder, null);
  assert.equal(r.hand.armed, false);
  await t.cleanup();
});

test('a screenshot over the relay cap is refused by name and the file is kept', async () => {
  const t = setup({ fake: { bigShot: true } });
  await hand.arm({ ...PH });
  const s = await hand.screenshot({ ...PH, monitor: 1 });
  assert.equal(s.status, 'refused');
  assert.equal(s.reason, 'screenshot too large for the relay');
  assert.ok(s.base64Bytes > hand.MAX_SHOT_B64);
  assert.ok(fs.existsSync(s.file));
  assert.equal(s.jpegBase64, undefined);
  await t.cleanup();
});

test('input actions are refused until proven.json lists a method; patterns are not', async () => {
  const t = setup({ unattendedAllowed: true });
  await hand.arm({ ...PH });
  const ty = await hand.act({ ...PH, opId: 'a1', action: 'type', target: { hwnd: 4242 }, text: 'hi' });
  assert.equal(ty.status, 'refused');
  assert.equal(ty.reason, 'no foreground right — press your grant key or use a pattern');
  for (const action of ['click', 'keys', 'scroll']) {
    const r = await hand.act({ ...PH, opId: `g-${action}`, action, target: { hwnd: 4242 } });
    assert.equal(r.reason, hand.NO_FOREGROUND, action);
  }
  const sv = await hand.act({ ...PH, opId: 'a2', action: 'setvalue', target: { hwnd: 4242, nodeId: 'n7' }, text: 'hi' });
  assert.equal(sv.ok, true, sv.reason);
  t.prove([1]);
  const ty2 = await hand.act({ ...PH, opId: 'a3', action: 'type', target: { hwnd: 4242 }, text: 'hi' });
  assert.equal(ty2.ok, true, ty2.reason);
  assert.equal(ty2.via, 'input');
  await t.cleanup();
});

test('grant-only proof ([4]) keeps unattended input off: no fresh press, no input act', async () => {
  const t = setup();
  t.prove([4]);
  await hand.arm(PH);
  const ty = await hand.act({ ...PH, opId: 'g1', action: 'type', target: { hwnd: 4242 }, text: 'hi' });
  assert.equal(ty.status, 'refused');
  assert.equal(ty.reason, hand.NO_FOREGROUND);
  assert.equal(ty.grantNeeded, true);
  const st = await hand.status();
  assert.equal(st.proven.unattended, false);
  assert.equal(st.proven.input, 'grant key each time');
  await t.cleanup();
});

test('grant-only: a fresh press lets one input act through and is then spent', async () => {
  const t = setup({ fake: { grantEvery: 40 } });
  t.prove([4]);
  await hand.arm(PH);
  for (let i = 0; i < 200 && !(hand._state().grantAt > 0); i++) await new Promise((r) => setTimeout(r, 5));
  const ty = await hand.act({ ...PH, opId: 'g2', action: 'type', target: { hwnd: 4242 }, text: 'hi' });
  assert.equal(ty.ok, true, ty.reason);
  const st = hand._state();
  assert.equal(st.grantUsedAt, st.grantAt, 'the press was spent by that act');
  await t.cleanup();
});

test("the exe's focus-check refusal comes back verbatim", async () => {
  const t = setup({ unattendedAllowed: true, fake: { focusFail: true } });
  t.prove([1]);
  await hand.arm({ ...PH });
  const r = await hand.act({ ...PH, opId: 'f1', action: 'type', target: { hwnd: 4242 }, text: 'x' });
  law2(r);
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'refused: focus check failed, typed nothing');
  await t.cleanup();
});

test('opId idempotency: a repeat returns the earlier receipt and sends nothing', async () => {
  const t = setup();
  await hand.arm({ ...PH });
  const one = await hand.act({ ...PH, opId: 'op-1', action: 'invoke', target: { hwnd: 4242, name: 'File' } });
  assert.equal(one.ok, true);
  assert.equal(one.seq, 1);
  const rep = await hand.act({ ...PH, opId: 'op-1', action: 'invoke', target: { hwnd: 4242, name: 'File' } });
  assert.equal(rep.seq, 1, 'the exe saw one act');
  assert.equal(rep.repeat, true);
  const two = await hand.act({ ...PH, opId: 'op-2', action: 'invoke', target: { hwnd: 4242, name: 'File' } });
  assert.equal(two.seq, 2);
  const none = await hand.act({ ...PH, action: 'invoke', target: { hwnd: 1 } });
  assert.equal(none.reason, 'opId required');
  await t.cleanup();
});

test('acts are never queued: a second act while one is in flight is busy', async () => {
  const t = setup({ fake: { slowAct: 200 } });
  await hand.arm({ ...PH });
  const [a, b] = await Promise.all([
    hand.act({ ...PH, opId: 'q1', action: 'invoke', target: { hwnd: 4242, name: 'File' } }),
    hand.act({ ...PH, opId: 'q2', action: 'invoke', target: { hwnd: 4242, name: 'File' } }),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.status, 'busy');
  assert.match(b.reason, /^busy: hand held by phone \(act q1 in flight\)$/);
  await t.cleanup();
});

test('the full proof runs steps 0-7, writes proven.json and reads the bytes from disk', async () => {
  const t = setup({ fake: { probePass: [4], grantEvery: 30 } });
  const r = await hand.proof({ ...PH, run: 'full' });
  law2(r);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.status, 'done');
  assert.deepEqual(r.steps.map((s) => s.n), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.ok(r.steps.every((s) => s.ok && typeof s.ms === 'number'));
  assert.deepEqual(r.foreground.methodsProved, [4]);
  assert.equal(r.foreground.unattended, false);
  assert.match(r.steps[3].detail, /grant key only — unattended input stays off/);
  assert.equal(r.foreground.spiLockTimeout, 2147483647);
  const proven = JSON.parse(fs.readFileSync(path.join(t.root, 'data', 'proven.json'), 'utf8'));
  assert.deepEqual(proven.methods, [4]);
  assert.match(r.file.path, /hand-proof-\d{8}-\d{6}\.txt$/);
  assert.ok(r.file.path.startsWith(path.join(t.root, 'scratch')));
  assert.match(fs.readFileSync(r.file.path, 'utf8'), /^Hello from the Mothership hand \d{8}-\d{6}$/);
  assert.ok(r.file.bytes > 0);
  assert.match(r.steps[2].detail, /will not touch: "someone else\.txt\. Modified\."/);
  assert.match(r.steps[4].detail, /typed line/);
  assert.equal(r.steps.find((s) => s.n === 1).shot.ok, true, 'step 1 keeps its screenshot');
  assert.ok(r.steps.find((s) => s.n === 1).shot.file);
  assert.equal(r.steps.find((s) => s.n === 6).shot.ok, true, 'the strip keeps later shots');
  assert.match(r.steps[4].detail, /after your grant press/);
  assert.equal(r.hand.holder, 'phone', 'the proof leaves the hand armed by its caller');
  assert.deepEqual([r.cleanup.ok, r.cleanup.saved, r.cleanup.closed, r.cleanup.tabOpen], [true, true, true, false]);
  assert.match(r.cleanup.detail, /^saved, then closed its own tab hand-proof-\d{8}-\d{6}\.txt only — nothing of the Watcher's is left open; checked every Notepad window for earlier Watcher tabs: none; Notepad re-minimized as it was$/);
  await t.cleanup();
});

test('step 3 asks for the grant (grant-wanted) before it sends the method-4 probe', async () => {
  const t = setup({ fake: { probePass: [4], grantEvery: 30 } });
  const r = await hand.proof({ ...PH, run: 'full' });
  assert.equal(r.ok, true, r.reason);
  const ask = t.trace.findIndex((x) => x.emit && x.emit.ev === 'grant-wanted' && x.emit.step === 3);
  const probe4 = t.trace.findIndex((x) => x.sent && x.sent.cmd === 'probe-foreground' && x.sent.method === 4);
  assert.ok(ask >= 0, 'step 3 emitted grant-wanted');
  assert.ok(probe4 >= 0, 'the method-4 probe was sent');
  assert.ok(ask < probe4, `the ask (#${ask}) comes before the method-4 request (#${probe4})`);
  const ev = t.trace[ask].emit;
  assert.deepEqual(Object.keys(ev), ['ev', 'from', 'step', 'action', 'waitMs', 'at']);
  assert.deepEqual([ev.from, ev.step, ev.action, ev.waitMs], ['bridge', 3, 'probe-foreground method 4', 2000]);
  assert.equal(typeof ev.at, 'number');
  assert.equal(t.events.filter((e) => e.ev === 'grant-wanted' && e.step === 3).length, 1, 'asked once, for method 4 only');
  await t.cleanup();

  // Method 1 proves itself (and Lenny's word is in policy.json), so method 4
  // never runs and nobody is asked.
  const u = setup({ unattendedAllowed: true, fake: { probePass: [1, 2, 3, 4] } });
  const r2 = await hand.proof(PH);
  assert.equal(r2.ok, true, r2.reason);
  assert.ok(!u.events.some((e) => e.ev === 'grant-wanted'), 'no ask when method 4 is not run');
  await u.cleanup();
});

test('a proof with no proven method stays on the pattern path and records none', async () => {
  const t = setup({ fake: { probePass: [] } });
  const r = await hand.proof({ ...PH });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.foreground.methodsProved, []);
  assert.match(r.steps[3].detail, /passed: none/);
  assert.match(r.steps[4].detail, /no typed line/);
  assert.deepEqual(hand.readProven().methods, []);
  await t.cleanup();
});

test('the proof stops at the first failing step and names it', async () => {
  const t = setup({ fake: { openFail: 'notepad did not open the tab in 5 s' } });
  const r = await hand.proof({ ...PH, run: 'full' });
  law2(r);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failedStep, { n: 2, name: 'open its own file in Notepad' });
  assert.equal(r.reason, 'step 2 (open its own file in Notepad) failed: notepad did not open the tab in 5 s');
  assert.deepEqual(r.steps.map((s) => s.n), [0, 1, 2]);
  assert.equal(fs.existsSync(path.join(t.root, 'data', 'proven.json')), false, 'no probe ran');
  await t.cleanup();

  const ne = setup({ token: { il: 'Medium', elevated: false } });
  const r2 = await hand.proof({ ...PH });
  assert.deepEqual(r2.failedStep, { n: 0, name: 'arm' });
  assert.match(r2.reason, /not elevated: Medium/);
  await ne.cleanup();
});

test('proof run "stop": a touch mid-input answers stopped by you at step N', async () => {
  const t = setup({ fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, grantEvery: 30 } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.steps.map((s) => s.n), [0, 2, 8.1, 8.2, 8.3, 8.4, 8.5], 'sub-steps numbered once each, in order');
  assert.match(r.steps[3].detail, /grant key only/);
  assert.equal(r.stopTest.status, 'stopped');
  assert.match(r.stopTest.reason, /^stopped by you at step \d+$/);
  assert.equal(r.stopTest.lastStop.by, 'human-touch');
  await t.cleanup();
});

test('proof run "terminal": typing into a terminal is refused by tier before any input', async () => {
  const t = setup();
  t.prove([1]);
  const r = await hand.proof({ ...PH, run: 'terminal' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.refusalTest.reason, 'refused: click tier');
  assert.deepEqual(r.cleanup, { ok: true, saved: false, closed: false, tabOpen: false, dirty: false, detail: 'nothing to clean up — this run opened no Notepad tab; checked every Notepad window for earlier Watcher tabs: none', leftovers: [], leftoversChecked: true }, 'cleanup is on every reply');
  await t.cleanup();
});

test("proof run 'terminal' reaches the exe's tier rule when only the grant key is proven, or nothing is", async () => {
  for (const methods of [[4], []]) {
    const t = setup();
    if (methods.length) t.prove(methods);
    const r = await hand.proof({ ...PH, run: 'terminal' });
    assert.equal(r.ok, true, `proven ${JSON.stringify(methods)}: ${r.reason}`);
    assert.equal(r.refusalTest.reason, 'refused: click tier', "the exe answered, not node's NO_FOREGROUND");
    assert.match(r.steps.find((s) => s.n === 9).detail, /^refused before any input: refused: click tier$/);
    const acts = t.trace.filter((x) => x.sent && x.sent.cmd === 'act');
    assert.equal(acts.length, 1, 'one act went to the exe');
    assert.deepEqual([acts[0].sent.action, acts[0].sent.target], ['type', { hwnd: 999 }]);
    assert.ok(!t.events.some((e) => e.ev === 'grant-wanted'), 'the terminal run never asks for a grant');
    await t.cleanup();
  }
});

test('proof run "terminal": any refusal but the tier rule fails step 9 by name', async () => {
  const t = setup({ fake: { terminalReason: "refused: another agent's window" } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'terminal' });
  law2(r);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failedStep, { n: 9, name: 'type into a terminal is refused by tier' });
  assert.equal(r.reason, "step 9 (type into a terminal is refused by tier) failed: refused, but not by the tier rule: refused: another agent's window");
  assert.equal(r.refusalTest.reason, "refused: another agent's window");
  await t.cleanup();
});

test('proof run "locked": an act while locked answers locked', async () => {
  const t = setup({ fake: { locked: true } });
  const r = await hand.proof({ ...PH, run: 'locked' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.lockTest.act.status, 'locked');
  // The leftover scan is refused on a locked screen too: cleanup says it could
  // not check, and so is not ok — never "nothing left".
  assert.deepEqual(r.cleanup, { ok: false, saved: false, closed: false, tabOpen: false, dirty: false, detail: 'nothing to clean up — this run opened no Notepad tab; could not check for leftovers: the screen was locked', leftovers: [], leftoversChecked: false, leftoversWhy: 'the screen was locked' }, 'cleanup is on every reply');
  await t.cleanup();
});

test('a second caller cannot start a proof or arm while one runs', async () => {
  const t = setup({ fake: { slowAct: 100 } });
  const p = hand.proof({ ...PH });
  for (let i = 0; i < 4000 && !hand._state().armed; i++) await new Promise((r) => setTimeout(r, 5)); // up to 20 s on a slow CI runner
  assert.equal(hand._state().armed, true, 'the proof armed the hand');
  const b = await hand.arm({ caller: 'operator' });
  assert.equal(b.status, 'busy');
  const c = await hand.proof({ caller: 'operator' });
  assert.equal(c.status, 'busy');
  const rel = await hand.release({ caller: 'operator' });
  assert.equal(rel.ok, true, 'release still goes through mid-proof');
  const r = await p;
  assert.equal(r.ok, false, 'the released proof fails at its step, by name');
  assert.ok(r.failedStep);
  assert.equal(typeof r.cleanup.detail, 'string', 'a released run still says what it left');
  await t.cleanup();
});

test('shutdown sends EOF and the exe exits; one that ignores EOF is killed', async () => {
  const t = setup();
  await hand.arm({ ...PH });
  const d = await hand.shutdown();
  assert.equal(d.how, 'eof');
  assert.equal(hand._state().child, null);
  assert.ok(t.events.some((e) => e.ev === 'stopped' && e.by === 'eof'));
  await t.cleanup();

  const k = setup({ fake: { ignoreEof: true } });
  await hand.arm({ ...PH });
  const t0 = Date.now();
  const d2 = await hand.shutdown();
  assert.equal(d2.how, 'killed');
  assert.ok(Date.now() - t0 < 2000);
  await k.cleanup();
});

test('disarm is holder-only, sends EOF and ends the process', async () => {
  const t = setup();
  await hand.arm({ ...PH });
  const d = await hand.disarm({ ...PH });
  law2(d);
  assert.equal(d.ok, true);
  assert.equal(d.running, false);
  assert.equal(d.hand.pid, null);
  await t.cleanup();
});

test('events are forwarded through the injected emit', async () => {
  const t = setup();
  await hand.arm({ ...PH });
  await hand.release({ ...PH });
  const kinds = t.events.map((e) => e.ev);
  assert.ok(kinds.includes('ready'));
  assert.ok(t.events.some((e) => e.ev === 'state' && e.armed === true));
  assert.ok(t.events.some((e) => e.ev === 'stopped' && e.by === 'release'));
  const st = await hand.status();
  assert.equal(st.lastStop.by, 'release');
  assert.equal(st.ready.il, 'High');
  await t.cleanup();
});

test("hand.status ready keeps the exe's policyLoaded and policyError", async () => {
  const t = setup();
  await hand.arm(PH);
  const st = await hand.status();
  assert.equal(st.ready.policyLoaded, true);
  assert.equal(st.ready.policyError, null);
  await t.cleanup();

  const b = setup({ fake: { policyError: 'policy.json unreadable at start: ENOENT' } });
  await hand.arm(PH);
  const st2 = await hand.status();
  law2(st2);
  assert.equal(st2.ready.policyLoaded, false);
  assert.equal(st2.ready.policyError, 'policy.json unreadable at start: ENOENT');
  assert.equal(st2.ready.il, 'High');
  await b.cleanup();
});

test('a missing hand.cs is named; status reads the exe state without building', async () => {
  const t = setup();
  fs.rmSync(path.join(t.root, 'hand.cs'));
  const st = await hand.status();
  assert.equal(st.exe.stale, true);
  assert.match(st.exe.reason, /hand\/hand\.cs missing/);
  assert.equal(t.builds.length, 0);
  const r = await hand.arm({ ...PH });
  assert.match(r.reason, /hand\/hand\.cs missing/);
  await t.cleanup();
});

test('proof run "stop" with an unattended method takes the foreground first, judged by re-reading', async () => {
  const t = setup({ unattendedAllowed: true, fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, probePass: [1] } });
  t.prove([1]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  assert.equal(r.ok, true, r.reason);
  assert.match(r.steps[3].detail, /method 1 .* brought its tab forward/);
  await t.cleanup();
});

test('proof run "stop" with nothing proven fails by name and closes its own tab', async () => {
  const t = setup({ fake: { typeStops: true } });
  const r = await hand.proof({ ...PH, run: 'stop' });
  assert.equal(r.ok, false);
  assert.deepEqual(r.failedStep, { n: 8.2, name: 'get the foreground for input' });
  assert.match(r.reason, /no foreground method is proven — run the full proof first/);
  assert.equal(r.cleanup.saved, true, r.cleanup.detail);
  assert.equal(r.cleanup.closed, true, r.cleanup.detail);
  await t.cleanup();
});

test('a probe pass from an already-front window proves nothing: inconclusive, proven.json stays empty', async () => {
  const t = setup({ fake: { probePass: [1, 2, 3, 4], alreadyFront: true } });
  const r = await hand.proof(PH);
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.foreground.methodsProved, []);
  assert.ok(r.foreground.probes.every((x) => x.verdict === 'inconclusive' && x.passed === false));
  assert.match(r.foreground.probes[0].note, /already in front before the call/);
  assert.deepEqual(hand.readProven().methods, []);
  assert.match(r.steps[4].detail, /no typed line/);
  await t.cleanup();
});

test('once a method proves itself, the later methods are inconclusive and not run', async () => {
  const t = setup({ unattendedAllowed: true, fake: { probePass: [1, 2, 3, 4] } });
  const r = await hand.proof(PH);
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.foreground.methodsProved, [1]);
  assert.equal(r.foreground.unattended, true);
  assert.deepEqual(r.foreground.probes.map((x) => x.verdict), ['passed', 'inconclusive', 'inconclusive', 'inconclusive']);
  assert.match(r.foreground.probes[1].note, /not run — method 1 already brought the window forward/);
  assert.deepEqual(hand.readProven().methods, [1]);
  await t.cleanup();
});

test('step 6 polls the disk: a late Store-Notepad save still passes; a save that never lands is named', async () => {
  const t = setup({ fake: { probePass: [], slowSave: 150 } });
  const r = await hand.proof(PH);
  assert.equal(r.ok, true, r.reason);
  assert.ok(r.file.bytes > 0);
  await t.cleanup();

  const n = setup({ fake: { probePass: [], saveNever: true } });
  const r2 = await hand.proof(PH);
  assert.equal(r2.ok, false);
  assert.equal(r2.failedStep.n, 6);
  assert.match(r2.reason, /did not hold the line within 800 ms of the save/);
  await n.cleanup();
});

test('a failed full proof saves and closes its own tab (cleanup), never leaving it dirty', async () => {
  const t = setup({ fake: { probePass: [], readBack: 'something else' } });
  const r = await hand.proof(PH);
  assert.equal(r.ok, false);
  assert.equal(r.failedStep.n, 5);
  assert.match(r.reason, /readback mismatch/);
  assert.deepEqual([r.cleanup.saved, r.cleanup.closed], [true, true], r.cleanup.detail);
  await t.cleanup();
});

test('release during a slow rebuild cancels the arm: answered stopped, nothing spawned, not armed', async () => {
  const t = setup({ noExe: true, build: ({ exe, stampPath, sha }, cb) => setTimeout(() => { fs.writeFileSync(exe, 'built'); fs.writeFileSync(stampPath, sha); cb({ ok: true }); }, 150) });
  const pending = hand.arm(PH);
  await new Promise((r) => setTimeout(r, 20));
  const rel = await hand.release({ caller: 'anyone' });
  assert.equal(rel.ok, true);
  assert.match(rel.note, /arm by phone is cancelled/);
  const a = await pending;
  law2(a);
  assert.equal(a.status, 'stopped');
  assert.equal(a.reason, 'released while arming — not armed');
  assert.equal(a.hand.armed, false);
  assert.equal(t.spawned.length, 0);
  await t.cleanup();
});

test('release while the exe is still starting: it ends disarmed, holder cleared', async () => {
  const t = setup();
  const pending = hand.arm(PH);
  for (let i = 0; i < 400 && !hand._state().child; i++) await new Promise((r) => setTimeout(r, 2));
  const rel = await hand.release({ caller: 'anyone' });
  assert.equal(rel.ok, true);
  const a = await pending;
  assert.equal(a.status, 'stopped');
  assert.equal(hand._state().armed, false);
  assert.equal(hand._state().holder, null);
  await t.cleanup();
});

test('an exe that never says ready is named and not left running', async () => {
  const t = setup({ fake: { noReady: true }, timeouts: { ready: 300 } });
  const r = await hand.arm(PH);
  law2(r);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /^hand\.exe sent no ready event in 300 ms/);
  assert.equal(hand._state().child, null);
  await t.cleanup();
});

test('a non-elevated exe fails step 0 by name and is released, not left armed', async () => {
  const t = setup({ fake: { notElevated: true } });
  const r = await hand.proof(PH);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failedStep, { n: 0, name: 'arm' });
  assert.match(r.reason, /not elevated \(IL Medium\) — released/);
  assert.equal(r.hand.armed, false);
  assert.equal(r.hand.holder, null);
  await t.cleanup();
});

test('the exe crashing mid-request is an error row naming the command', async () => {
  const t = setup({ fake: { crashOn: 'tree' } });
  await hand.arm(PH);
  const r = await hand.tree({ ...PH, target: { hwnd: 1 } });
  law2(r);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /^hand\.exe exited \(code 3\) during tree$/);
  assert.equal(r.hand.armed, false, 'the arm went with the process');
  await t.cleanup();
});

test('a request the exe never answers times out by name; the act keeps its receipt', async () => {
  const t = setup({ fake: { hangOn: 'act' }, timeouts: { request: 250 } });
  await hand.arm(PH);
  const r = await hand.act({ ...PH, opId: 'h1', action: 'invoke', target: { hwnd: 4242, name: 'File' } });
  law2(r);
  assert.equal(r.status, 'error');
  assert.equal(r.reason, 'hand.exe did not answer act in 250 ms');
  const rep = await hand.act({ ...PH, opId: 'h1', action: 'invoke', target: { hwnd: 4242, name: 'File' } });
  assert.equal(rep.repeat, true, 'outcome unknown — never sent twice');
  await t.cleanup();
});

test('a pre-flight refusal from the exe (locked) is not kept as a receipt', async () => {
  const t = setup({ fake: { locked: true } });
  await hand.arm(PH);
  const r = await hand.act({ ...PH, opId: 'L1', action: 'invoke', target: { hwnd: 4242, name: 'File' } });
  assert.equal(r.status, 'locked');
  const again = await hand.act({ ...PH, opId: 'L1', action: 'invoke', target: { hwnd: 4242, name: 'File' } });
  assert.notEqual(again.repeat, true, 'the retry ran');
  await t.cleanup();
});

test('screenshot ids stay unique across spawns', async () => {
  const t = setup();
  await hand.arm(PH);
  const a = await hand.screenshot({ ...PH, monitor: 1 });
  await hand.disarm(PH);
  await hand.arm(PH);
  const b = await hand.screenshot({ ...PH, monitor: 1 });
  assert.equal(a.ok, true, a.reason);
  assert.equal(b.ok, true, b.reason);
  assert.notEqual(a.fileId, b.fileId);
  assert.ok(fs.existsSync(a.file), 'the earlier shot was not overwritten');
  await t.cleanup();
});

test('holder is origin + name: an in-process caller cannot claim "phone"; a hub reconnect keeps the hold', async () => {
  const t = setup();
  const forged = await hand.arm({ caller: 'phone' });
  law2(forged);
  assert.equal(forged.status, 'refused');
  assert.match(forged.reason, /reserved for the hub/);
  const a = await hand.arm({ clientId: 'c-1' });
  assert.equal(a.ok, true, a.reason);
  assert.equal(a.hand.holder, 'phone');
  const local = await hand.screenshot({ caller: 'operator', monitor: 1 });
  assert.equal(local.status, 'busy');
  const re = await hand.screenshot({ clientId: 'c-2-after-reconnect', monitor: 1 });
  assert.equal(re.ok, true, re.reason);
  await t.cleanup();
});

test('screenshot foreground is the system foreground with hwnd, rect and the monitor its centre is on', async () => {
  const t = setup();
  await hand.arm(PH);
  const s = await hand.screenshot({ ...PH, monitor: 2 });
  assert.equal(s.ok, true, s.reason);
  assert.deepEqual(Object.keys(s.foreground), ['hwnd', 'pid', 'exe', 'title', 'tier', 'rect', 'monitor']);
  assert.equal(s.foreground.hwnd, 31337);
  assert.deepEqual(Object.keys(s.foreground.rect), ['l', 't', 'w', 'h']);
  assert.equal(s.foreground.monitor, 1, 'the shot is of monitor 2, the foreground sits on 1 — the reply says so');
  await t.cleanup();

  const off = setup({ fake: { fgMonitor: null } });
  await hand.arm(PH);
  const s2 = await hand.screenshot({ ...PH, monitor: 1 });
  assert.equal(s2.foreground.monitor, null, 'off every monitor (minimized) is null, never a guess');
  await off.cleanup();
});

test('tree {pid} on a multi-window process is refused verbatim; {pid, any:true} answers; the terminal run uses it', async () => {
  const t = setup();
  t.prove([1]);
  await hand.arm(PH);
  const amb = await hand.tree({ ...PH, target: { pid: 555 } });
  law2(amb);
  assert.equal(amb.status, 'refused');
  assert.equal(amb.reason, 'ambiguous pid: 2 windows');
  const any = await hand.tree({ ...PH, target: { pid: 555, any: true } });
  assert.equal(any.ok, true, any.reason);
  assert.equal(any.root.hwnd, 999);
  const r = await hand.proof({ ...PH, run: 'terminal' });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual([r.refusalTest.pid, r.refusalTest.hwnd], [555, 999], 'the terminal run found the window through {pid, any:true}');
  await t.cleanup();
});

test('hand.status carries lastProof and monitors, and keeps them across a disarm and the exe exiting', async () => {
  const t = setup({ fake: { probePass: [4], grantEvery: 30 } });
  const before = await hand.status();
  law2(before);
  assert.equal(before.lastProof, null);
  assert.equal(before.monitors, null);
  assert.equal(before.monitorsAsOf, null);
  const r = await hand.proof({ ...PH, run: 'full' });
  assert.equal(r.ok, true, r.reason);
  await hand.disarm(PH);
  const st = await hand.status();
  law2(st);
  assert.equal(st.running, false);
  assert.equal(st.lastProof.run, 'full');
  assert.equal(st.lastProof.ok, true);
  assert.deepEqual(st.lastProof.steps.map((s) => s.n), r.steps.map((s) => s.n));
  assert.deepEqual(st.lastProof.foreground.methodsProved, [4]);
  assert.equal(st.lastProof.file.path, r.file.path);
  assert.ok(st.lastProof.asOf);
  assert.equal(st.lastProof.hand, undefined, 'the stored proof carries no stale hand envelope');
  assert.equal(st.monitors.length, 2);
  assert.deepEqual(st.monitors.map((m) => m.index), [1, 2]);
  assert.ok(st.monitorsAsOf);
  assert.equal(st.proven.input, 'grant key each time', 'proven.input stays');
  await t.cleanup();

  const f = setup({ fake: { openFail: 'notepad did not open the tab in 5 s' } });
  const bad = await hand.proof({ ...PH, run: 'full' });
  assert.equal(bad.ok, false);
  const st2 = await hand.status();
  assert.deepEqual(st2.lastProof.failedStep, { n: 2, name: 'open its own file in Notepad' }, 'a failed proof is kept too');
  await f.cleanup();
});

/* Store Notepad 11.2607 names a TabItem "<file>. Unmodified." / "<file>. Modified."
 * (measured on Workstation 2026-10-02). The live proof failed step 2 twice because the
 * exe looked for the bare file name. These talk to the fake the way lib/hand.js
 * does, or run the proof through it. */

// The fake spoken to directly, one request at a time, as lib/hand.js would.
function fakeSession(fake = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hand-fake-'));
  const child = spawn(process.execPath, [FAKE, '--shots', dir], { env: { ...process.env, FAKE_HAND: JSON.stringify(fake) }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id != null && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    }
  });
  let n = 0;
  const ask = (cmd, params = {}) => new Promise((resolve, reject) => {
    const id = `t${++n}`;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`fake did not answer ${cmd}`)); }, 4000);
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(`${JSON.stringify({ id, cmd, ...params })}\n`);
  });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const end = () => new Promise((resolve) => {
    const done = () => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); };
    if (exited) return done();
    const kill = setTimeout(() => child.kill(), 2000);
    child.on('exit', () => { clearTimeout(kill); done(); });
    child.stdin.end();
  });
  const proofFile = () => { const f = path.join(dir, 'hand-proof-20261002-154842.txt'); fs.writeFileSync(f, ''); return f; };
  return { ask, end, proofFile };
}

test('a full proof passes steps 2 and 7 against Store Notepad\'s real TabItem names', async () => {
  const t = setup({ fake: { probePass: [4], grantEvery: 30 } });
  try {
    const r = await hand.proof({ ...PH, run: 'full' });
    assert.equal(r.ok, true, r.reason);
    const s2 = r.steps.find((s) => s.n === 2);
    const s7 = r.steps.find((s) => s.n === 7);
    assert.equal(s2.ok, true, s2.detail);
    assert.match(s2.detail, /^tab "hand-proof-\d{8}-\d{6}\.txt" in Notepad pid 777/, 'tabName stays the bare file name');
    assert.match(s2.detail, /will not touch: "someone else\.txt\. Modified\."/, 'other tabs by their raw TabItem names');
    assert.equal(s7.ok, true, s7.detail);
    assert.match(s7.detail, /^closed its own tab only; Notepad re-minimized as it was$/);
    const close = t.trace.find((x) => x.sent && x.sent.cmd === 'close-own-tab');
    assert.equal(close.sent.tabName, path.basename(r.file.path), 'close-own-tab is asked by the bare file name');
  } finally { await t.cleanup(); }
});

test('the fake names tabs "<file>. Unmodified." like Notepad, so a bare-name matcher finds nothing', async () => {
  const f = fakeSession();
  try {
    assert.equal((await f.ask('arm')).ok, true);
    const file = f.proofFile();
    const bare = path.basename(file);
    const o = await f.ask('open-notepad', { path: file });
    assert.equal(o.ok, true, o.reason);
    assert.equal(o.tabName, bare);
    assert.equal(o.tabUiaName, `${bare}. Unmodified.`);
    assert.deepEqual(o.otherTabs, ['someone else.txt. Modified.']);
    const all = [o.tabUiaName, ...o.otherTabs];
    assert.ok(all.every((n) => /\. (Unmodified|Modified)\.$/.test(n)), `every tab name carries Notepad's suffix: ${all.join(' | ')}`);
    assert.equal(all.includes(bare), false, 'no tab is named the bare file name — an exact match cannot find it');
    // The same file again: refused by its raw name, never adopted.
    const again = await f.ask('open-notepad', { path: file });
    assert.deepEqual([again.ok, again.status, again.reason], [false, 'refused', `tab already exists: ${bare}. Unmodified.`]);
  } finally { await f.end(); }

  // The pre-fix exe looked for the bare name: step 2 fails exactly as it did on Workstation.
  const t = setup({ fake: { bareMatcher: true } });
  try {
    const r = await hand.proof({ ...PH, run: 'full' });
    law2(r);
    assert.equal(r.ok, false);
    assert.deepEqual(r.failedStep, { n: 2, name: 'open its own file in Notepad' });
    assert.equal(r.reason, 'step 2 (open its own file in Notepad) failed: notepad did not open the tab in 5 s');
  } finally { await t.cleanup(); }
});

test('close-own-tab refuses a tab that reads "Modified." — tab is dirty (Modified)', async () => {
  const f = fakeSession();
  try {
    await f.ask('arm');
    const file = f.proofFile();
    const o = await f.ask('open-notepad', { path: file });
    const w = await f.ask('act', { action: 'setvalue', target: { hwnd: o.hwnd, nodeId: 'n7' }, text: 'unsaved line' });
    assert.equal(w.ok, true, w.reason);
    const c1 = await f.ask('close-own-tab', { hwnd: o.hwnd, tabName: o.tabName, restoreMinimized: true });
    assert.deepEqual([c1.ok, c1.status, c1.reason], [false, 'refused', 'tab is dirty (Modified)']);
    const sv = await f.ask('act', { action: 'invoke', target: { hwnd: o.hwnd, name: 'Save' } });
    assert.equal(sv.ok, true, sv.reason);
    const c2 = await f.ask('close-own-tab', { hwnd: o.hwnd, tabName: o.tabName, restoreMinimized: true });
    assert.equal(c2.ok, true, c2.reason);
    assert.equal(c2.tabUiaName, `${o.tabName}. Unmodified.`, 'saved: Notepad flips the tab back to Unmodified');
    const c3 = await f.ask('close-own-tab', { hwnd: o.hwnd, tabName: o.tabName });
    assert.deepEqual([c3.ok, c3.reason], [false, 'that is not my tab'], 'a closed tab is no longer the hand\'s');
  } finally { await f.end(); }

  // Through the proof: the tab still reads Modified after the save, so step 7 refuses by name.
  const t = setup({ fake: { probePass: [], dirtyTab: true } });
  try {
    const r = await hand.proof({ ...PH, run: 'full' });
    law2(r);
    assert.equal(r.ok, false);
    assert.deepEqual(r.failedStep, { n: 7, name: 'close its own tab' });
    assert.equal(r.reason, 'step 7 (close its own tab) failed: tab is dirty (Modified)');
    assert.ok(r.steps.find((s) => s.n === 6).ok, 'the save itself landed on disk');
  } finally { await t.cleanup(); }
});

/* Settle before typing and before cleanup (measured on Workstation 2026-10-02: the
 * stop run's yield fired 49 ms into typing on the mouse still moving from the
 * Stop-test click, and the cleanup save 90 ms later on the same motion), the
 * cleanup statement on every reply, and plan §3 safety rule 8 (a proven method
 * types with nobody at the keys only on Lenny's word in policy.json). */

const sentActs = (t, action) => t.trace.filter((x) => x.sent && x.sent.cmd === 'act' && (!action || x.sent.action === action));
const cleanupFlags = (cu) => [cu.ok, cu.saved, cu.closed, cu.tabOpen, cu.dirty];

test('the settle defaults are the measured fix: 2 s before typing, 1.5 s before cleanup, give up at 30 s, poll 250 ms', async () => {
  const t = setup();
  const s = hand.settings().timeouts;
  assert.deepEqual([s.settleType, s.settleCleanup, s.settleMax, s.settlePoll], [2000, 1500, 30000, 250]);
  await t.cleanup();
});

test('stop run: 8.3 waits until selfcheck idleMs says still, emits settle then typing, then types', async () => {
  const t = setup({ fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, grantEvery: 30, idleSeq: [0, 300, 2500] } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  law2(r);
  assert.equal(r.ok, true, r.reason);
  const at = (pred) => t.trace.findIndex(pred);
  const checks = t.trace.map((x, i) => (x.sent && x.sent.cmd === 'selfcheck' ? i : -1)).filter((i) => i >= 0);
  const typing = at((x) => x.emit && x.emit.ev === 'typing');
  const typed = at((x) => x.sent && x.sent.cmd === 'act' && x.sent.action === 'type');
  assert.ok(checks.length >= 3, `selfcheck polled until still (${checks.length})`);
  assert.ok(checks[2] < typing && typing < typed, 'the still read (2500 ms) came before typing, typing before the type act');
  // Grant-only: the press is asked for first, then the stillness after it is measured.
  const ask = at((x) => x.emit && x.emit.ev === 'grant-wanted' && x.emit.step === 8.3);
  assert.ok(ask >= 0 && ask < checks[0], 'the grant ask comes before the settle');
  const settle = t.events.filter((e) => e.ev === 'settle');
  assert.equal(settle.length, 1, 'one settle line — at most one a second');
  assert.deepEqual(Object.keys(settle[0]), ['ev', 'from', 'step', 'needMs', 'idleMs', 'at']);
  assert.deepEqual([settle[0].from, settle[0].step, settle[0].needMs, settle[0].idleMs], ['bridge', 8.3, 2000, 0]);
  assert.equal(typeof settle[0].at, 'number');
  const ev = t.trace[typing].emit;
  assert.deepEqual(Object.keys(ev), ['ev', 'from', 'step', 'hint', 'at']);
  assert.deepEqual([ev.from, ev.step, ev.hint], ['bridge', 8.3, 'nudge the mouse now']);
  assert.equal(t.events.filter((e) => e.ev === 'typing').length, 1);
  const n = STOP_LINE_HEAD.length;
  assert.match(r.steps.find((s) => s.n === 8.3).detail, new RegExp(`^stopped by you at step 3; every key up; read back exactly: ${n} typed, ${n} in the document \\(typing began after [\\d.]+ s of waiting for you to be still\\); the Watcher's own read-back: exact$`));
  assert.deepEqual(cleanupFlags(r.cleanup), [true, true, true, false, false]);
  assert.match(r.cleanup.detail, /^saved, then closed its own tab hand-proof-\d{8}-\d{6}\.txt only — nothing of the Watcher's is left open; checked every Notepad window for earlier Watcher tabs: none; Notepad re-minimized as it was$/);
  await t.cleanup();
});

test('stop run: a stop before any character went out fails 8.3 by name and still cleans up', async () => {
  const t = setup({ fake: { typeStops: true, grantEvery: 30 } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  law2(r);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failedStep, { n: 8.3, name: 'nudge the mouse mid-input' });
  assert.match(r.steps.find((s) => s.n === 8.3).detail, /^stopped by you at step 3 — before any character went out, so this run did not test typing; run it again and nudge a moment after "typing — nudge the mouse now" shows/);
  assert.deepEqual(r.stopTest.prefix, { typed: 0, docLen: null, exact: null, firstBad: null, exe: { typed: 0, matched: 0, exact: true, firstBad: null } });
  assert.equal(r.cleanup.ok, true, r.cleanup.detail);
  await t.cleanup();
});

test("stop run: the Watcher's own halt (focus lost, no `by`) is not Lenny's stop — 8.3 fails by name, the tab is still saved and closed", async () => {
  const t = setup({ fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, typeStopsBy: 'focus', grantEvery: 30 } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  law2(r);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failedStep, { n: 8.3, name: 'nudge the mouse mid-input' });
  const row = r.steps.find((s) => s.n === 8.3);
  assert.equal(row.status, 'error');
  assert.match(row.detail, new RegExp(`^focus lost mid-input after ${STOP_LINE_HEAD.length} units — stopped — that stop was the Watcher's own, not your nudge; every key up`));
  assert.equal(r.stopTest.status, 'stopped');
  assert.ok(!t.events.some((e) => e.ev === 'stopped'), 'no stopped event: the exe halted itself');
  assert.equal(r.cleanup.saved, true, r.cleanup.detail);
  assert.equal(r.cleanup.closed, true, r.cleanup.detail);
  await t.cleanup();
});

// The line the stop run types begins with this; the fake lands a prefix of it.
const STOP_LINE_HEAD = 'The Mothership hand is typing one long line';
const seqFromType = (t) => {
  const seq = t.trace.filter((x) => x.sent && ['act', 'close-own-tab', 'read-text'].includes(x.sent.cmd)).map((x) => (x.sent.cmd === 'act' ? x.sent.action : x.sent.cmd));
  return seq.slice(seq.indexOf('type'));
};

test('stop run read-back: the document holds exactly what was typed — 8.3 passes and says so, 8.4 + 8.5 still clean up', async () => {
  const t = setup({ fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, grantEvery: 30 } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  law2(r);
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.steps.map((s) => s.n), [0, 2, 8.1, 8.2, 8.3, 8.4, 8.5]);
  const n = STOP_LINE_HEAD.length;
  const d = r.steps.find((s) => s.n === 8.3).detail;
  assert.match(d, /read back exactly: \d+ typed, \d+ in the document/);
  assert.ok(d.startsWith(`stopped by you at step 3; every key up; read back exactly: ${n} typed, ${n} in the document`), d);
  assert.match(d, /; the Watcher's own read-back: exact$/);
  assert.deepEqual(r.stopTest.prefix, { typed: n, docLen: n, exact: true, firstBad: null, exe: { typed: n, matched: n, exact: true, firstBad: null } });
  assert.ok(r.steps.find((s) => s.n === 8.4).ok && r.steps.find((s) => s.n === 8.5).ok, '8.4 and 8.5 ran and passed');
  assert.deepEqual(seqFromType(t).slice(0, 2), ['type', 'read-text'], 'the bridge read the document back right after the stop');
  assert.equal(r.cleanup.ok, true, r.cleanup.detail);
  assert.deepEqual(cleanupFlags(r.cleanup), [true, true, true, false, false]);
  assert.equal(fs.readFileSync(r.file.path, 'utf8'), STOP_LINE_HEAD, 'the saved file holds the typed prefix');
  await t.cleanup();
});

test('stop run read-back: a garbled document (count kept, chars substituted) fails 8.3 by name — and the tab is still saved and closed', async () => {
  // As 2026-10-02: as many characters landed as were sent, runs replaced by their last char.
  const t = setup({ fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, typeGarble: 'Theeee', grantEvery: 30 } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  law2(r);
  assert.equal(r.ok, false);
  assert.equal(r.status, 'error');
  assert.deepEqual(r.failedStep, { n: 8.3, name: 'nudge the mouse mid-input' });
  const row = r.steps.find((s) => s.n === 8.3);
  assert.equal(row.status, 'error');
  const n = STOP_LINE_HEAD.length;
  assert.match(row.detail, /mismatch at char \d+: typed "/);
  assert.equal(row.detail, `stopped by you at step 3; every key up — but the document does not hold what was typed: mismatch at char 4: typed " Mothership hand", the document has "eeeeeeeeeeeeeeee" (${n} typed, ${n} in the document); the Watcher's own read-back: mismatch at char 4`);
  assert.deepEqual(r.stopTest.prefix.firstBad, { at: 4, expected: ' Mothership hand', got: 'eeeeeeeeeeeeeeee' });
  assert.equal(r.stopTest.prefix.exact, false);
  assert.equal(r.stopTest.prefix.exe.exact, false);
  // The garbled tab is never left open or dirty: finish() saves and closes it.
  const seq = seqFromType(t);
  assert.ok(seq.includes('invoke'), `saved after the failed read-back: ${seq.join(', ')}`);
  assert.ok(seq.indexOf('close-own-tab') > seq.indexOf('invoke'), `closed after the save: ${seq.join(', ')}`);
  assert.equal(r.cleanup.ok, true, r.cleanup.detail);
  assert.deepEqual(cleanupFlags(r.cleanup), [true, true, true, false, false]);
  assert.match(r.cleanup.detail, /^saved, then closed its own tab hand-proof-\d{8}-\d{6}\.txt only — nothing of the Watcher's is left open; checked every Notepad window for earlier Watcher tabs: none; /);
  await t.cleanup();
});

test('stop run read-back: a document that cannot be read fails 8.3 by name — and the tab is still saved and closed', async () => {
  const t = setup({ fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, readTextFails: 'UIA timeout', grantEvery: 30 } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  law2(r);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failedStep, { n: 8.3, name: 'nudge the mouse mid-input' });
  const row = r.steps.find((s) => s.n === 8.3);
  assert.equal(row.status, 'error');
  assert.match(row.detail, /could not read the document back after the stop: /);
  assert.equal(row.detail, "stopped by you at step 3; every key up — could not read the document back after the stop: UIA timeout; the Watcher's own read-back: exact");
  assert.deepEqual(r.stopTest.prefix, { typed: STOP_LINE_HEAD.length, docLen: null, exact: null, firstBad: null, exe: { typed: STOP_LINE_HEAD.length, matched: STOP_LINE_HEAD.length, exact: true, firstBad: null } });
  const seq = seqFromType(t);
  assert.ok(seq.includes('invoke') && seq.indexOf('close-own-tab') > seq.indexOf('invoke'), seq.join(', '));
  assert.equal(r.cleanup.ok, true, r.cleanup.detail);
  assert.deepEqual(cleanupFlags(r.cleanup), [true, true, true, false, false]);
  await t.cleanup();
});

test('stop run: a mouse that never goes still fails 8.3 by name, types nothing, and cleanup says the tab is NOT dirty', async () => {
  const t = setup({ fake: { typeStops: true, grantEvery: 30, idleSeq: [0] }, timeouts: { settleMax: 200 } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  law2(r);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failedStep, { n: 8.3, name: 'nudge the mouse mid-input' });
  assert.equal(r.reason, 'step 8.3 (nudge the mouse mid-input) failed: your mouse/keyboard never went quiet for 2 s in 0.2 s — type not sent');
  assert.equal(r.stopTest.status, 'refused');
  assert.equal(sentActs(t, 'type').length, 0, 'nothing typed');
  assert.ok(!t.events.some((e) => e.ev === 'typing'), 'never said typing');
  // The cleanup settles too, gives up by name, and says what is left, read from the tab.
  assert.deepEqual(cleanupFlags(r.cleanup), [false, false, false, true, false]);
  assert.match(r.cleanup.detail, /^save failed \(save not attempted — your mouse\/keyboard never went quiet for 1\.5 s in 0\.2 s\); its tab hand-proof-\d{8}-\d{6}\.txt is still open in Notepad pid 777 and is NOT dirty — close it; no save prompt \(read now: its tab reads "hand-proof-\d{8}-\d{6}\.txt\. Unmodified\."\)$/);
  assert.equal(sentActs(t).length, 0, 'no act at all went out');
  await t.cleanup();
});

test('stop run cleanup: a touch on the save and on the close is settled and retried once, each', async () => {
  const t = setup({ fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, grantEvery: 30, stopCleanup: 1, stopClose: 1 } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.steps.map((s) => s.n), [0, 2, 8.1, 8.2, 8.3, 8.4, 8.5]);
  assert.equal(r.steps.find((s) => s.n === 8.4).detail, 'File → Save via UIA (no keystroke); retried once after a touch stopped it');
  assert.equal(r.steps.find((s) => s.n === 8.5).detail, 'closed its own tab only; Notepad re-minimized as it was; retried once after a touch stopped it');
  // A settle (selfcheck) before every cleanup act, the retries included.
  const seq = t.trace.filter((x) => x.sent && ['selfcheck', 'act', 'close-own-tab'].includes(x.sent.cmd)).map((x) => (x.sent.cmd === 'act' ? x.sent.action : x.sent.cmd));
  assert.deepEqual(seq.slice(seq.indexOf('type')), ['type', 'selfcheck', 'expand', 'selfcheck', 'expand', 'invoke', 'selfcheck', 'close-own-tab', 'selfcheck', 'close-own-tab']);
  assert.deepEqual(cleanupFlags(r.cleanup), [true, true, true, false, false]);
  await t.cleanup();
});

test('stop run cleanup gives up after one retry, never closes unsaved, and says whether its tab is dirty', async () => {
  // Nothing landed before the stop: 8.3 fails by name (it tested no typing),
  // and the finish cleanup still saves-then-gives-up the same way as 8.4 would.
  const t = setup({ fake: { typeStops: true, grantEvery: 30, stopCleanup: 2 } });
  t.prove([4]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  law2(r);
  assert.equal(r.ok, false);
  assert.equal(r.status, 'error');
  assert.deepEqual(r.failedStep, { n: 8.3, name: 'nudge the mouse mid-input' });
  assert.match(r.reason, /failed: stopped by you at step 3 — before any character went out, so this run did not test typing/);
  assert.equal(sentActs(t, 'expand').length, 2, 'retried once, not more');
  assert.ok(!t.trace.some((x) => x.sent && x.sent.cmd === 'close-own-tab'), 'an unsaved tab is never closed');
  assert.deepEqual(cleanupFlags(r.cleanup), [false, false, false, true, false]);
  assert.match(r.cleanup.detail, /^save failed \(expand File: stopped by you at step 3 — .*gave up\); its tab hand-proof-\d{8}-\d{6}\.txt is still open in Notepad pid 777 and is NOT dirty — close it; no save prompt \(read now: /);
  await t.cleanup();

  // Some of the line landed before the stop: the tab is dirty, and cleanup says so.
  const d = setup({ fake: { typeStops: true, typeStopsAfter: 'The Moth', grantEvery: 30, stopCleanup: 2 } });
  d.prove([4]);
  const r2 = await hand.proof({ ...PH, run: 'stop' });
  assert.equal(r2.ok, false);
  assert.deepEqual(cleanupFlags(r2.cleanup), [false, false, false, true, true]);
  assert.match(r2.cleanup.detail, /its tab hand-proof-\d{8}-\d{6}\.txt is still open in Notepad pid 777 and IS dirty — close it and choose Don't save \(read now: its tab reads "hand-proof-\d{8}-\d{6}\.txt\. Modified\.", the window title "\*hand-proof-\d{8}-\d{6}\.txt - Notepad"\)$/);
  await d.cleanup();
});

test("a failed full run's cleanup (finish) settles first and retries a touched save once", async () => {
  const t = setup({ fake: { probePass: [], readBack: 'something else', stopCleanup: 1, idleSeq: [0, 2500] } });
  const r = await hand.proof(PH);
  assert.equal(r.ok, false);
  assert.equal(r.failedStep.n, 5);
  assert.deepEqual(cleanupFlags(r.cleanup), [true, true, true, false, false], r.cleanup.detail);
  assert.match(r.cleanup.detail, /^saved, then closed its own tab hand-proof-\d{8}-\d{6}\.txt only — nothing of the Watcher's is left open; checked every Notepad window for earlier Watcher tabs: none; /);
  const settle = t.events.filter((e) => e.ev === 'settle');
  assert.deepEqual(settle.map((e) => [e.step, e.needMs, e.idleMs]), [['cleanup', 1500, 0]]);
  assert.equal(sentActs(t, 'expand').length, 2, 'the touched save was retried once');
  await t.cleanup();
});

test('a release mid-run leaves its tab alone and says so: not cleaned up, still open, NOT dirty by the record', async () => {
  const t = setup();
  t.prove([4]);
  const pending = hand.proof({ ...PH, run: 'stop' });
  for (let i = 0; i < 400 && !t.events.some((e) => e.ev === 'grant-wanted'); i++) await new Promise((res) => setTimeout(res, 5));
  await hand.release({ caller: 'anyone' });
  const r = await pending;
  law2(r);
  assert.equal(r.ok, false);
  assert.equal(r.status, 'stopped');
  assert.deepEqual(r.failedStep, { n: 8.3, name: 'nudge the mouse mid-input' });
  assert.equal(sentActs(t).length, 0, 'nothing acted');
  assert.deepEqual(cleanupFlags(r.cleanup), [false, false, false, true, false]);
  assert.match(r.cleanup.detail, /^not cleaned up — you released the hand, so it stopped acting; its tab hand-proof-\d{8}-\d{6}\.txt is still open in Notepad pid 777 and is NOT dirty — close it; no save prompt \(not re-read: the hand is not armed; nothing was ever written into it\); could not check for leftovers: you released The Watcher$/);
  assert.equal(r.cleanup.leftoversChecked, false, 'a released run does not scan');
  await t.cleanup();
});

test("rule 8: the real policy.json carries Lenny's 2026-10-07 word — unattended typing on; hand.status says so", async () => {
  const pol = JSON.parse(fs.readFileSync(POLICY, 'utf8'));
  assert.deepEqual([pol.input.unattendedAllowed, pol.input.since, pol.input.basis], [true, '2026-10-07', 'Lenny: proven'], "Lenny's word only — he said proven on 2026-10-07");
  const t = setup();
  const st = await hand.status();
  law2(st);
  assert.equal(st.policy.unattendedAllowed, true);
  assert.match(st.policy.note, /^Lenny's word only \(plan §3 safety rule 8\)/);
  assert.deepEqual(st.unattended, { allowed: true, since: '2026-10-07', basis: 'Lenny: proven' });
  assert.equal(st.proven.inputWords, 'off', 'nothing proven in this temp root: off');
  await t.cleanup();
});

test("rule 8: proven.json with method 2 (as on Workstation) is 'grant key each time' without Lenny's word, 'unattended' with it", async () => {
  // proven.json exactly as lib/hand.js wrote it after tonight's full proof.
  // The real policy is on since 2026-10-07; the off state is a temp copy.
  const t = setup({ unattendedAllowed: false });
  fs.mkdirSync(path.join(t.root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(t.root, 'data', 'proven.json'), JSON.stringify({
    methods: [2], names: [hand.METHOD_NAMES[2]], at: '2026-10-02T23:41:07.000Z', run: 'proof-20261002-164107',
    probes: [{ method: 1, verdict: 'failed', passed: false }, { method: 2, verdict: 'passed', passed: true }],
  }, null, 2));
  const st = await hand.status();
  assert.deepEqual(st.proven.methods, [2]);
  assert.deepEqual([st.proven.unattendedProved, st.proven.unattended, st.proven.input], [true, false, 'grant key each time']);
  assert.equal(st.policy.unattendedAllowed, false);
  assert.deepEqual(hand.inputRight(), { any: true, unattended: false, unattendedProved: true, unattendedAllowed: false, methods: [2] });
  await hand.arm(PH);
  const ty = await hand.act({ ...PH, opId: 'r8-1', action: 'type', target: { hwnd: 4242 }, text: 'hi' });
  assert.equal(ty.status, 'refused');
  assert.equal(ty.reason, hand.NO_FOREGROUND);
  assert.equal(ty.grantNeeded, true);
  assert.match(ty.note, /^unattended typing is off until Lenny says so \(policy\.json input\.unattendedAllowed\)/);
  assert.equal(sentActs(t).length, 0, 'the type never reached the exe');
  await t.cleanup();

  // The proof's own input act asks for the grant too: the stop run with [2]
  // takes no foreground by itself, asks for the press, then types.
  const s = setup({ unattendedAllowed: false, fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, grantEvery: 30 } });
  s.prove([2]);
  const r = await hand.proof({ ...PH, run: 'stop' });
  assert.equal(r.ok, true, r.reason);
  assert.match(r.steps.find((x) => x.n === 8.2).detail, /^method 2 proved, but unattended typing is off until you say so \(policy\.json input\.unattendedAllowed\) — the type below waits up to 2000 ms for your press, then for your mouse and keyboard to be still$/);
  assert.ok(!s.trace.some((x) => x.sent && x.sent.cmd === 'probe-foreground'), 'no foreground grab without the press');
  const ask = s.trace.findIndex((x) => x.emit && x.emit.ev === 'grant-wanted' && x.emit.step === 8.3);
  const typed = s.trace.findIndex((x) => x.sent && x.sent.cmd === 'act' && x.sent.action === 'type');
  assert.ok(ask >= 0 && ask < typed, 'grant-wanted before the type');
  await s.cleanup();

  // A full proof that proves method 2 records it, and still asks for every input act.
  const f = setup({ unattendedAllowed: false, fake: { probePass: [2], grantEvery: 30 } });
  const rf = await hand.proof({ ...PH, run: 'full' });
  assert.equal(rf.ok, true, rf.reason);
  assert.deepEqual(rf.foreground.methodsProved, [2]);
  assert.deepEqual([rf.foreground.unattendedProved, rf.foreground.unattendedAllowed, rf.foreground.unattended], [true, false, false]);
  assert.match(rf.steps[3].detail, /^passed: 2 \(AttachThreadInput \+ SetForegroundWindow \+ BringWindowToTop\) — recorded, but unattended typing stays off until you say so/);
  assert.deepEqual(f.events.filter((e) => e.ev === 'grant-wanted').map((e) => `${e.step}:${e.action}`), ['4:click', '4:type', '6:keys']);
  assert.match(rf.steps[4].detail, /after your grant press/);
  assert.deepEqual(hand.readProven().methods, [2]);
  assert.equal((await hand.status()).proven.input, 'grant key each time');
  await f.cleanup();

  // With his word in policy.json the same proven.json is unattended: no press needed.
  const u = setup({ unattendedAllowed: true });
  u.prove([2]);
  const st2 = await hand.status();
  assert.deepEqual([st2.proven.unattended, st2.proven.input, st2.policy.unattendedAllowed], [true, 'unattended', true]);
  await hand.arm(PH);
  const ty2 = await hand.act({ ...PH, opId: 'r8-2', action: 'type', target: { hwnd: 4242 }, text: 'hi' });
  assert.equal(ty2.ok, true, ty2.reason);
  await u.cleanup();
});

/* The leftover tab (2026-10-07, bridge 1.9.44). Two stop runs on Workstation: the
 * first left its saved tab open in The Watcher's own Notepad window, and the
 * second's cleanup still said "nothing of the hand's is left open" — it only
 * ever looked at its own tab. Now every proof tab is in the ledger
 * (data/hand/tabs.json, node writes it) from 'opening' to 'open', then
 * 'closed' or 'gone', with its Notepad's pid + process start time; every arm
 * and the end of every proof scan every Notepad window (notepad-tabs,
 * read-only); and hand.closeLeftover closes such a tab on Lenny's tap only.
 * All against the fake: no real window, no real taskkill. */

const ledgerOf = (t) => JSON.parse(fs.readFileSync(path.join(t.root, 'data', 'tabs.json'), 'utf8'));
const sentCmds = (t, from = 0) => t.trace.slice(from).filter((x) => x.sent).map((x) => x.sent.cmd);
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
// The next run's hand-proof-<ts> must differ from the last (the file is created 'wx').
const laterClock = (ms) => hand.configure({ now: () => Date.now() + ms });
// Run 1 of the repro: a stop run whose close is stopped twice by a touch, so
// its saved, clean tab stays open in window 4242.
async function leaveATab(t) {
  t.prove([4]);
  const r1 = await hand.proof({ ...PH, run: 'stop' });
  assert.equal(r1.ok, false, 'run 1 failed at its close');
  assert.deepEqual(r1.failedStep, { n: 8.5, name: 'close own tab (cleanup)' });
  assert.equal(r1.cleanup.tabOpen, true, r1.cleanup.detail);
  const tabName = path.basename(r1.file.path);
  return { r1, tabName, runId: `proof-${tabName.slice('hand-proof-'.length, -'.txt'.length)}` };   // the ledger's key, as lib/hand.js names it
}
const STOP_LEAVES = () => ({ typeStops: true, typeStopsAfter: STOP_LINE_HEAD, grantEvery: 30, stopClose: 2 });
// A ledger entry written by hand, as an earlier bridge would have left it.
function seedLedger(t, { tabName = 'hand-proof-20261001-120000.txt', state = 'open', pid = 777, pidStart = '133000000000000000', wrote = false, text = 'saved line' } = {}) {
  const scratch = path.join(t.root, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  const file = path.join(scratch, tabName);
  fs.writeFileSync(file, text);
  const entry = {
    runId: `proof-${tabName.slice(11, 26)}`, run: 'stop', openedAt: '2026-10-01T19:00:00.000Z', file, tabName, state,
    hwnd: 4242, pid, pidStart, notepadIl: 'High', wrote, fileSha256: sha256(file), fileBytes: text.length, closedAt: null, closedBy: null, lastSeen: null,
  };
  fs.mkdirSync(path.join(t.root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(t.root, 'data', 'tabs.json'), JSON.stringify({ version: 1, tabs: [entry] }, null, 2));
  return entry;
}

test('leftover 1 (the repro): run 1 leaves its tab; run 2 says so by name, never "nothing left open"', async () => {
  const t = setup({ fake: STOP_LEAVES() });
  try {
    const { r1, tabName, runId } = await leaveATab(t);
    assert.match(r1.cleanup.detail, /is still open in Notepad pid 777 and is NOT dirty — close it; no save prompt \(read now: /);
    laterClock(1000);
    const r2 = await hand.proof({ ...PH, run: 'stop' });
    law2(r2);
    assert.equal(r2.ok, true, r2.reason);
    assert.equal(r2.cleanup.ok, false, 'a Watcher tab is still open: cleanup is not ok');
    assert.match(r2.cleanup.detail, /^saved, then closed its own tab hand-proof-\d{8}-\d{6}\.txt only; a tab from the (\w{3} \d{1,2}, )?\d{1,2}:\d{2} [AP]M stop test is still open in The Watcher's own Notepad window \(hand-proof-\d{8}-\d{6}\.txt\); nothing was typed in it — close it; no save prompt, so that window stays open; Notepad re-minimized as it was$/);
    assert.ok(r2.cleanup.detail.includes(`(${tabName})`), 'the leftover is named by its file');
    assert.doesNotMatch(r2.cleanup.detail, /nothing of the (hand|Watcher)'s is left open/);
    assert.equal(r2.cleanup.leftoversChecked, true);
    assert.equal(r2.cleanup.leftovers.length, 1);
    assert.deepEqual(
      (({ runId: id, tabName: n, where, dirty, fileChanged, closable, sharedWithThisRun }) => ({ id, n, where, dirty, fileChanged, closable, sharedWithThisRun }))(r2.cleanup.leftovers[0]),
      { id: runId, n: tabName, where: 'same-process', dirty: false, fileChanged: false, closable: true, sharedWithThisRun: true },
    );
    assert.match(r2.steps.find((s) => s.n === 2).detail, /in the same window: an earlier Watcher tab \(hand-proof-\d{8}-\d{6}\.txt, stop test, (\w{3} \d{1,2}, )?\d{1,2}:\d{2} [AP]M\) — that window will stay open after this run closes its own tab; will not touch: "someone else\.txt\. Modified\."$/);
    assert.deepEqual(r2.sharedWindow, [runId]);
    assert.deepEqual(r1.sharedWindow, [], 'sharedWindow is always present');
    assert.ok(!sentCmds(t).includes('close-leftover'), 'no script ever closes a leftover');
  } finally { await t.cleanup(); }
});

test('leftover 2: the leftover is still named after the exe and the bridge restart', async () => {
  const t = setup({ fake: STOP_LEAVES() });
  try {
    const { tabName, runId } = await leaveATab(t);
    await hand.disarm(PH);
    t.fake.preTabs = [{ file: tabName }];   // the new Watcher process finds the tab still open
    t.fake.stopClose = 0;
    hand._reset();                          // a bridge restart: state, lastScan and lastProof gone
    const a = await hand.arm(PH);
    assert.equal(a.ok, true, a.reason);
    assert.equal(a.leftoversChecked, true);
    assert.deepEqual(a.leftovers.map((l) => [l.runId, l.where, l.closable]), [[runId, 'same-process', true]]);
    assert.equal(ledgerOf(t).tabs.find((x) => x.runId === runId).state, 'open', 'the ledger on disk still holds run 1 open');
    laterClock(1000);
    const r2 = await hand.proof({ ...PH, run: 'stop' });
    assert.equal(r2.ok, true, r2.reason);
    assert.equal(r2.cleanup.ok, false);
    assert.ok(r2.cleanup.detail.includes(`is still open in The Watcher's own Notepad window (${tabName})`), r2.cleanup.detail);
    assert.equal(r2.cleanup.leftovers[0].where, 'same-process');
  } finally { await t.cleanup(); }
});

test('leftover 3: the ledger follows a tab from opening to closed; a vanished window is gone, outside the Watcher', async () => {
  const t = setup({ fake: { probePass: [4], grantEvery: 30 } });
  try {
    const r = await hand.proof({ ...PH, run: 'full' });
    assert.equal(r.ok, true, r.reason);
    const l = ledgerOf(t);
    assert.equal(l.version, 1);
    assert.equal(l.tabs.length, 1);
    const e = l.tabs[0];
    assert.match(e.runId, /^proof-\d{8}-\d{6}$/);
    assert.deepEqual([e.run, e.state, e.closedBy, e.pid, e.hwnd, e.pidStart, e.notepadIl, e.wrote], ['full', 'closed', 'this run', 777, 4242, '133000000000000000', 'High', false]);
    assert.equal(typeof e.pidStart, 'string', 'pidStart is a decimal string, never a number');
    assert.equal(e.fileSha256, sha256(r.file.path), 'the sha of the bytes on disk');
    assert.equal(e.fileBytes, fs.statSync(r.file.path).size);
    assert.ok(e.closedAt && e.openedAt);
    // The ledger write came BEFORE open-notepad: proven by its 'opening' entry on a crash (leftover 10).
  } finally { await t.cleanup(); }

  const g = setup({ fake: { probePass: [], goneWindow: true, readBack: 'x' } });
  try {
    const r = await hand.proof({ ...PH, run: 'full' });
    assert.equal(r.ok, false);
    const e = ledgerOf(g).tabs[0];
    assert.deepEqual([e.state, e.closedBy], ['gone', 'outside the Watcher']);
    assert.equal(r.cleanup.tabOpen, false);
    assert.match(r.cleanup.detail, /its Notepad window is gone\); checked every Notepad window for earlier Watcher tabs: none$/);
  } finally { await g.cleanup(); }
});

test('leftover 4: a recorded tab closed by hand is marked gone at the next arm; the next proof is clean', async () => {
  const t = setup({ fake: { probePass: [4], grantEvery: 30 } });
  try {
    const seeded = seedLedger(t);
    const a = await hand.arm(PH);
    assert.equal(a.ok, true, a.reason);
    assert.deepEqual([a.leftoversChecked, a.leftovers], [true, []]);
    const e = ledgerOf(t).tabs.find((x) => x.runId === seeded.runId);
    assert.deepEqual([e.state, e.closedBy, e.lastSeen.where], ['gone', 'outside the Watcher', 'nowhere']);
    const r = await hand.proof({ ...PH, run: 'full' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.cleanup.ok, true, r.cleanup.detail);
    assert.match(r.cleanup.detail, /checked every Notepad window for earlier Watcher tabs: none/);
  } finally { await t.cleanup(); }
});

test('leftover 5: a tab Notepad restored into another window is "elsewhere" — named, never closed', async () => {
  const t = setup({ fake: { probePass: [4], grantEvery: 30 } });
  try {
    const seeded = seedLedger(t);
    t.fake.elsewhere = [{ file: seeded.tabName }];
    const a = await hand.arm(PH);
    assert.deepEqual(a.leftovers.map((l) => [l.tabName, l.where, l.closable, l.pid, l.il]), [[seeded.tabName, 'elsewhere', false, 888, 'Medium']]);
    const r = await hand.proof({ ...PH, run: 'full' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.cleanup.ok, false);
    assert.match(r.cleanup.detail, /; Notepad reopened a tab from the Oct 1, \d{1,2}:\d{2} [AP]M stop test in another Notepad window \(hand-proof-20261001-120000\.txt\) — The Watcher won't touch a window it didn't open; close that tab yourself; no save prompt; /);
    const mark = t.trace.length;
    const c = await hand.closeLeftover({ ...PH, tab: seeded.tabName });
    law2(c);
    assert.deepEqual([c.ok, c.status, c.reason], [false, 'refused', 'not the Notepad it opened (Notepad reopened it in another window)']);
    assert.ok(!sentCmds(t, mark).includes('close-leftover'), 'nothing sent to close');
  } finally { await t.cleanup(); }
});

test('leftover 6: pid 777 reused by a new process (start time differs) is not the Notepad it opened', async () => {
  const t = setup();
  try {
    const seeded = seedLedger(t);
    t.fake.preTabs = [{ file: seeded.tabName }];
    t.fake.pidStartNow = '133000000000000555';
    const a = await hand.arm(PH);
    assert.deepEqual(a.leftovers.map((l) => [l.where, l.closable, l.pid, l.il]), [['elsewhere', false, 777, 'High']]);
    const mark = t.trace.length;
    const c = await hand.closeLeftover({ ...PH, tab: seeded.tabName });
    assert.deepEqual([c.ok, c.reason], [false, "not the Notepad it opened (The Watcher can't prove it opened that tab in this Notepad)"]);
    assert.ok(!sentCmds(t, mark).includes('close-leftover'));
  } finally { await t.cleanup(); }
});

test('leftover 7: a leftover someone typed in is dirty — The Watcher leaves it', async () => {
  const t = setup({ fake: { probePass: [4], grantEvery: 30 } });
  try {
    const seeded = seedLedger(t);
    t.fake.preTabs = [{ file: seeded.tabName, modified: true }];
    const a = await hand.arm(PH);
    assert.deepEqual(a.leftovers.map((l) => [l.where, l.dirty, l.closable]), [['same-process', true, false]]);
    const r = await hand.proof({ ...PH, run: 'full' });
    assert.match(r.cleanup.detail, /a tab from the Oct 1, \d{1,2}:\d{2} [AP]M stop test is still open in The Watcher's own Notepad window \(hand-proof-20261001-120000\.txt\) with text that isn't saved — The Watcher leaves it; close it and choose Don't save, or keep it/);
    const mark = t.trace.length;
    const c = await hand.closeLeftover({ ...PH, tab: seeded.tabName });
    assert.deepEqual([c.ok, c.reason], [false, 'someone typed in it — The Watcher leaves it']);
    assert.ok(!sentCmds(t, mark).includes('close-leftover'));
  } finally { await t.cleanup(); }
});

test('leftover 8: a leftover whose file changed since the save is refused before anything is sent', async () => {
  const t = setup({ fake: STOP_LEAVES() });
  try {
    const { r1, tabName } = await leaveATab(t);
    fs.appendFileSync(r1.file.path, ' and more');
    const mark = t.trace.length;
    const c = await hand.closeLeftover({ ...PH, tab: tabName });
    assert.deepEqual([c.ok, c.status, c.reason], [false, 'refused', 'the file changed since the Watcher saved it']);
    assert.deepEqual(sentCmds(t, mark), [], 'refused on the ledger and the disk alone — the exe was not asked');
    const a = (await hand.status()).leftovers;
    assert.equal(a.length, 1, 'still open in the record');
  } finally { await t.cleanup(); }
});

test('leftover 9: a release mid-run is not a scan — cleanup cannot say nothing is left', async () => {
  const t = setup();
  try {
    t.prove([4]);
    const pending = hand.proof({ ...PH, run: 'stop' });
    for (let i = 0; i < 400 && !t.events.some((e) => e.ev === 'grant-wanted'); i++) await new Promise((res) => setTimeout(res, 5));
    await hand.release({ caller: 'anyone' });
    const r = await pending;
    assert.deepEqual([r.cleanup.ok, r.cleanup.leftoversChecked, r.cleanup.leftoversWhy], [false, false, 'you released The Watcher']);
    assert.match(r.cleanup.detail, /; could not check for leftovers: you released The Watcher$/);
    assert.ok(!sentCmds(t).includes('notepad-tabs') || sentCmds(t).lastIndexOf('notepad-tabs') < sentCmds(t).indexOf('open-notepad'), 'no scan after the release');
  } finally { await t.cleanup(); }
});

test('leftover 10: an exe that dies on open-notepad leaves an "opening" entry; the next arm names its tab, never closable', async () => {
  const t = setup({ fake: { crashOn: 'open-notepad' } });
  try {
    const r = await hand.proof({ ...PH, run: 'full' });
    assert.equal(r.ok, false);
    assert.equal(r.failedStep.n, 2);
    const e = ledgerOf(t).tabs[0];
    assert.deepEqual([e.state, e.pid, e.pidStart, e.hwnd], ['opening', null, null, null], 'written before Notepad was asked');
    assert.equal(r.cleanup.leftoversWhy, 'The Watcher is not running');
    t.fake.crashOn = null;
    t.fake.preTabs = [{ file: e.tabName }];
    const a = await hand.arm(PH);
    assert.equal(a.ok, true, a.reason);
    assert.deepEqual(a.leftovers.map((l) => [l.tabName, l.where, l.closable, l.il]), [[e.tabName, 'elsewhere', false, 'High']], 'in an elevated window: the words say so, not "another Notepad window"');
    const c = await hand.closeLeftover({ ...PH, tab: e.tabName });
    assert.deepEqual([c.ok, c.reason], [false, "that tab is not open in the Watcher's record (opening)"]);
  } finally { await t.cleanup(); }
});

test('leftover 11: closeLeftover closes the tab the ledger proves — notepad-tabs then close-leftover, nothing else', async () => {
  const t = setup({ fake: STOP_LEAVES() });
  try {
    const { r1, tabName, runId } = await leaveATab(t);
    const before = (await hand.status()).leftovers;
    assert.deepEqual(before.map((l) => [l.runId, l.tabName, l.state]), [[runId, tabName, 'open']]);
    const mark = t.trace.length;
    const c = await hand.closeLeftover({ ...PH, tab: tabName });
    law2(c);
    assert.equal(c.ok, true, c.reason);
    assert.deepEqual([c.status, c.closed, c.tab, c.runId, c.windowGone], ['done', true, tabName, runId, false]);
    assert.match(c.detail, new RegExp(`^closed the tab from the (\\w{3} \\d{1,2}, )?\\d{1,2}:\\d{2} [AP]M stop test \\(${tabName.replace(/[.]/g, '\\.')}\\); nothing else was touched$`));
    assert.deepEqual(sentCmds(t, mark), ['notepad-tabs', 'close-leftover'], 'one read-only scan, one close');
    const sent = t.trace.slice(mark).find((x) => x.sent && x.sent.cmd === 'close-leftover').sent;
    assert.deepEqual([sent.hwnd, sent.pid, sent.pidStart, sent.tabName, sent.path, sent.sha256], [4242, 777, '133000000000000000', tabName, r1.file.path, sha256(r1.file.path)]);
    const e = ledgerOf(t).tabs.find((x) => x.runId === runId);
    assert.deepEqual([e.state, e.closedBy], ['closed', 'your tap']);
    assert.deepEqual((await hand.status()).leftovers, []);
    const tr = await hand.tree({ ...PH, target: { hwnd: 4242 } });
    const names = tr.nodes.filter((n) => n.type === 'TabItem').map((n) => n.name);
    assert.deepEqual(names, ['someone else.txt. Modified.'], "Lenny's tab is still there, and only it");
    const again = await hand.closeLeftover({ ...PH, tab: tabName });
    assert.deepEqual([again.ok, again.reason], [false, "that tab is not open in the Watcher's record (closed)"]);
  } finally { await t.cleanup(); }
});

test('leftover 12: closeLeftover refusals — during a proof, a non-holder, not armed, not a proof name, no record', async () => {
  // slowAct 1500: the proof must still be running when the busy check lands, even on a loaded machine or a slow CI runner
  // (with 150 ms the whole proof finished first and the check read 'not armed' — 2026-10-07 twice).
  const t = setup({ fake: { slowAct: 1500 } });
  try {
    const na = await hand.closeLeftover({ ...PH, tab: 'hand-proof-20261001-120000.txt' });
    assert.deepEqual([na.ok, na.status, na.reason], [false, 'refused', 'not armed']);
    const p = hand.proof({ ...PH });
    // CI runners arm the fake slowly: wait up to 20 s (was 2 s; CI 2026-10-07 answered 'not armed').
    // Wait for the proof itself (not just the arm) to be in flight; if it ends first, say why so CI shows the cause.
    let settled = null; p.then((r) => { settled = r; }, (e) => { settled = { threw: String(e && e.message) }; });
    // holderGate answers 'not armed' until BOTH armed and holder are set; proofRunning flips before them. Wait for all three.
    const inFlight = () => { const st = hand._state(); return st.proofRunning && st.armed && !!st.holder; };
    for (let i = 0; i < 4000 && !inFlight() && !settled; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(inFlight(), `the proof should be armed and running before the busy check; state ${JSON.stringify({ ...hand._state(), settled }).slice(0, 700)}`);
    const during = await hand.closeLeftover({ ...PH, tab: 'hand-proof-20261001-120000.txt' });
    assert.deepEqual([during.status, during.reason], ['busy', 'busy: hand held by phone (proof running)']);
    await p;
    const other = await hand.closeLeftover({ caller: 'operator', tab: 'hand-proof-20261001-120000.txt' });
    assert.deepEqual([other.status, other.reason], ['busy', 'busy: hand held by phone']);
    const bad = await hand.closeLeftover({ ...PH, tab: 'notes.txt' });
    assert.deepEqual([bad.status, bad.reason], ['refused', 'refused: not a Watcher proof tab name']);
    const unknown = await hand.closeLeftover({ ...PH, tab: 'hand-proof-20200101-000000.txt' });
    assert.deepEqual([unknown.status, unknown.reason], ['refused', "The Watcher has no record of opening that tab — it won't touch it"]);
    assert.ok(!sentCmds(t).includes('close-leftover'));
  } finally { await t.cleanup(); }
});

test('leftover 13: hand.status after a bridge restart reads leftovers from the ledger, recentProofs from proofs.jsonl, unattended from policy', async () => {
  const t = setup({ fake: STOP_LEAVES() });
  try {
    const { tabName, runId } = await leaveATab(t);
    hand._reset();
    const st = await hand.status();
    law2(st);
    assert.equal(st.lastProof, null, 'the in-memory proof is gone with the restart');
    assert.deepEqual(st.leftovers.map((l) => [l.runId, l.run, l.tabName, l.state]), [[runId, 'stop', tabName, 'open']]);
    assert.equal(st.leftoversAsOf, null, 'no scan since the restart');
    assert.equal(st.recentProofs.length, 1);
    assert.deepEqual([st.recentProofs[0].run, st.recentProofs[0].ok, st.recentProofs[0].status], ['stop', false, 'stopped'], 'run 1 stopped at its close');
    assert.equal(typeof st.recentProofs[0].cleanup.detail, 'string');
    assert.deepEqual(st.unattended, { allowed: true, since: '2026-10-07', basis: 'Lenny: proven' });
    const lines = fs.readFileSync(path.join(t.root, 'data', 'proofs.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.ok(!/jpegBase64/.test(lines[0]), 'no picture bytes in the log');
  } finally { await t.cleanup(); }
});

test('leftover 14: every arm scans, read-only — one notepad-tabs; an unreadable window means not checked', async () => {
  const t = setup();
  try {
    const a = await hand.arm(PH);
    assert.equal(a.ok, true, a.reason);
    const cmds = sentCmds(t);
    assert.deepEqual(cmds.slice(cmds.indexOf('arm') + 1), ['notepad-tabs']);
    assert.deepEqual([a.leftoversChecked, a.leftovers], [true, []]);
    assert.ok((await hand.status()).leftoversAsOf, 'the scan time rides hand.status');
  } finally { await t.cleanup(); }

  const u = setup({ fake: { tabsUnreadable: true } });
  try {
    const a = await hand.arm(PH);
    assert.equal(a.ok, true, 'an unreadable scan never fails the arm');
    assert.deepEqual([a.leftoversChecked, a.leftoversWhy], [false, 'a Notepad window could not be read']);
  } finally { await u.cleanup(); }
});

test('leftover 15: the ledger is kept tidy — an unreadable file is set aside, old closed entries pruned, open ones never', async () => {
  const t = setup();
  try {
    fs.mkdirSync(path.join(t.root, 'data'), { recursive: true });
    fs.writeFileSync(path.join(t.root, 'data', 'tabs.json'), '{ not json');
    assert.deepEqual(hand.readLedger().tabs, []);
    assert.ok(fs.readdirSync(path.join(t.root, 'data')).some((f) => /^tabs\.json\.bad-\d+$/.test(f)), 'set aside, not lost');
    const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
    const tabs = [];
    for (let i = 0; i < 105; i++) tabs.push({ runId: `proof-old-${i}`, tabName: `hand-proof-2026090${i % 9}-0000${String(i).padStart(2, '0')}.txt`, state: i < 3 ? 'open' : 'closed', closedAt: i % 2 ? old : new Date().toISOString() });
    fs.writeFileSync(path.join(t.root, 'data', 'tabs.json'), JSON.stringify({ version: 1, tabs }));
    await hand.arm(PH);   // the scan marks the 3 unseen open entries gone and writes the ledger
    const l = ledgerOf(t);
    assert.ok(l.tabs.length <= 100, `capped at 100 (${l.tabs.length})`);
    assert.ok(!l.tabs.some((x) => x.closedAt === old), 'closed > 7 days ago: pruned');
    assert.equal(hand.proofTabName('*hand-proof-20261007-141502.txt. Modified.'), 'hand-proof-20261007-141502.txt');
    assert.equal(hand.proofTabName('notes.txt. Modified.'), null);
    assert.equal(hand.proofTabName('hand-proof-20261007-141502.txt.bak'), null);
  } finally { await t.cleanup(); }
});

test('unattended (Lenny said proven 2026-10-07): the stop run with method 2 takes the foreground itself and types after the stillness wait — no grant ask', async () => {
  const t = setup({ fake: { typeStops: true, typeStopsAfter: STOP_LINE_HEAD, probePass: [2] } });   // the real policy, no grantEvery
  try {
    t.prove([2]);
    const r = await hand.proof({ ...PH, run: 'stop' });
    law2(r);
    assert.equal(r.ok, true, r.reason);
    const probe = t.trace.find((x) => x.sent && x.sent.cmd === 'probe-foreground');
    assert.ok(probe, 'probe-foreground sent');
    assert.equal(probe.sent.method, 2);
    assert.ok(!t.events.some((e) => e.ev === 'grant-wanted'), 'no grant asked');
    const typing = t.trace.findIndex((x) => x.emit && x.emit.ev === 'typing');
    const typed = t.trace.findIndex((x) => x.sent && x.sent.cmd === 'act' && x.sent.action === 'type');
    assert.ok(typing >= 0 && typing < typed, 'typing said before the type');
    assert.equal(r.steps.find((s) => s.n === 8.2).detail, 'method 2 (AttachThreadInput + SetForegroundWindow + BringWindowToTop) brought its tab forward (re-read)');
    const st = await hand.status();
    assert.equal(st.proven.input, 'unattended', 'the machine word the web matches is unchanged');
    assert.equal(st.proven.inputWords, 'unattended (Lenny said proven 2026-10-07)');
    // A wire hand.act input needs no press now either.
    const ty = await hand.act({ ...PH, opId: 'u-1', action: 'click', target: { hwnd: 4242 } });
    assert.equal(ty.ok, true, ty.reason);
  } finally { await t.cleanup(); }
});

/* Review fixes (2026-10-07, before 1.9.44 ships). */

test('leftover 16: a Notepad window read with no tabs is not a scan — the open entry stays open, nothing says "none"', async () => {
  const t = setup({ fake: { tabsEmpty: true, probePass: [4], grantEvery: 30 } });
  try {
    const seeded = seedLedger(t);
    const a = await hand.arm(PH);
    assert.equal(a.ok, true, 'an empty read never fails the arm');
    assert.deepEqual([a.leftoversChecked, a.leftoversWhy, a.leftovers], [false, 'a Notepad window could not be read', []]);
    const e = ledgerOf(t).tabs.find((x) => x.runId === seeded.runId);
    assert.deepEqual([e.state, e.closedBy, e.lastSeen], ['open', null, null], 'never marked gone on a read that saw nothing');
    const r = await hand.proof({ ...PH, run: 'full' });
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual([r.cleanup.ok, r.cleanup.leftoversChecked], [false, false]);
    assert.match(r.cleanup.detail, /; could not check for leftovers: a Notepad window could not be read; /);
    assert.ok(!/nothing of the Watcher's is left open|: none/.test(r.cleanup.detail), r.cleanup.detail);
    assert.equal(ledgerOf(t).tabs.find((x) => x.runId === seeded.runId).state, 'open');
  } finally { await t.cleanup(); }
});

test('unattended full proof: steps 4 and 6 take the foreground with the proven method and wait for stillness before input', async () => {
  const t = setup({ fake: { probePass: [2] } });   // the real policy (Lenny's word), no grantEvery: nobody presses anything
  try {
    const r = await hand.proof({ ...PH, run: 'full' });
    law2(r);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.foreground.unattended, true);
    assert.ok(!t.events.some((e) => e.ev === 'grant-wanted'), 'no grant asked');
    const sent = t.trace.filter((x) => x.sent).map((x) => x.sent);
    const at = (pred) => sent.findIndex(pred);
    const click = at((s) => s.cmd === 'act' && s.action === 'click');
    const keys = at((s) => s.cmd === 'act' && s.action === 'keys');
    assert.ok(click > 0 && keys > click, 'both input acts went out');
    const probesBefore = (i, from) => sent.slice(from, i).filter((s) => s.cmd === 'probe-foreground');
    const step3End = at((s) => s.cmd === 'act' && s.action === 'setvalue');
    assert.deepEqual(probesBefore(click, step3End).map((s) => s.method), [2], 'one method-2 probe after step 3, before the click');
    assert.deepEqual(probesBefore(keys, click).map((s) => s.method), [2], 'one method-2 probe before Ctrl+S');
    const lastProbe = (i) => sent.slice(0, i).map((s) => s.cmd).lastIndexOf('probe-foreground');
    assert.ok(sent.slice(lastProbe(click), click).some((s) => s.cmd === 'selfcheck'), 'stillness read after the probe, before the click');
    assert.ok(sent.slice(lastProbe(keys), keys).some((s) => s.cmd === 'selfcheck'), 'stillness read after the probe, before Ctrl+S');
    assert.match(r.steps.find((s) => s.n === 4).detail, /; then a visible click \+ typed line \(SendInput, focus-checked; method 2 took the foreground first \(re-read\), then it waited for your mouse and keyboard to be still\)$/);
    assert.match(r.steps.find((s) => s.n === 6).detail, /; also Ctrl\+S \(SendInput, focus-checked; method 2 took the foreground first \(re-read\), then it waited for your mouse and keyboard to be still\); \d+ bytes on disk hold the line$/);
  } finally { await t.cleanup(); }

  // Something took the foreground after step 3: step 4 fails by name, sends no input, and the tab is still saved and closed.
  const f = setup({ fake: { probePass: [2], probeFailAfter: 2 } });
  try {
    const r = await hand.proof({ ...PH, run: 'full' });
    assert.equal(r.ok, false);
    assert.deepEqual(r.failedStep, { n: 4, name: 'write the text' });
    assert.equal(r.steps.find((s) => s.n === 4).detail, 'before the click: method 2 (AttachThreadInput + SetForegroundWindow + BringWindowToTop) did not bring its tab forward this time — typed nothing');
    assert.ok(!f.trace.some((x) => x.sent && x.sent.cmd === 'act' && ['click', 'type', 'keys'].includes(x.sent.action)), 'no input act sent');
    assert.equal(r.cleanup.closed, true, r.cleanup.detail);
    assert.equal(r.cleanup.ok, true, r.cleanup.detail);
  } finally { await f.cleanup(); }
});

test("leftover words: a tab in The Watcher's own kind of window is never called 'another Notepad window'", () => {
  const base = { runId: 'proof-20261001-120000', run: 'stop', openedAt: '2026-10-01T19:00:00.000Z', tabName: 'hand-proof-20261001-120000.txt', where: 'elsewhere', dirty: false, fileChanged: false, closable: false };
  const shared = hand.leftoverWords({ ...base, il: 'High', sharedWithThisRun: true });
  assert.match(shared, /^a tab from the Oct 1, \d{1,2}:\d{2} [AP]M stop test is open in The Watcher's own Notepad window, the one this run used \(hand-proof-20261001-120000\.txt\), but The Watcher can't prove it opened it in that Notepad — it won't close it; close it yourself; no save prompt$/);
  const high = hand.leftoverWords({ ...base, il: 'High', sharedWithThisRun: false, dirty: true });
  assert.match(high, /^a tab from the Oct 1, \d{1,2}:\d{2} [AP]M stop test is open in an elevated Notepad window — the kind The Watcher opens — \(hand-proof-20261001-120000\.txt\), but The Watcher can't prove it opened it in that Notepad — it won't close it; close it yourself; choose Don't save$/);
  const medium = hand.leftoverWords({ ...base, il: 'Medium', sharedWithThisRun: false });
  assert.match(medium, /^Notepad reopened a tab from the Oct 1, \d{1,2}:\d{2} [AP]M stop test in another Notepad window \(hand-proof-20261001-120000\.txt\) — The Watcher won't touch a window it didn't open; close that tab yourself; no save prompt$/);
  for (const s of [shared, high]) assert.ok(!/another Notepad window|didn't open/.test(s), s);
  assert.equal(hand.leftoverWords({ ...base, runId: null, where: 'unrecorded', il: 'High' }), "a Notepad tab is open on an old proof file The Watcher has no record of opening (hand-proof-20261001-120000.txt) — it won't touch it");
});

test("a run whose open-notepad gave up still looks for its own tab: Notepad opened it late, so cleanup names it and is not ok", async () => {
  const t = setup({ fake: { bareMatcher: true } });   // the tab lands in window 4242, open-notepad says it did not
  try {
    const r = await hand.proof({ ...PH, run: 'full' });
    law2(r);
    assert.deepEqual(r.failedStep, { n: 2, name: 'open its own file in Notepad' });
    const name = path.basename(r.file.path);
    assert.equal(r.cleanup.ok, false, 'its own late tab is open: not ok');
    assert.equal(r.cleanup.leftoversChecked, true);
    assert.deepEqual(r.cleanup.leftovers.map((l) => [l.tabName, l.where, l.closable, l.il]), [[name, 'this-run', false, 'High']]);
    assert.equal(r.cleanup.detail, `the hand never got hold of a tab of its own; this run's own empty file did open after all, in an elevated Notepad window — the kind The Watcher opens — (${name}) — close it; no save prompt`);
    const e = ledgerOf(t).tabs[0];
    assert.equal(e.state, 'opening', 'its own entry is never marked gone by its own scan');
  } finally { await t.cleanup(); }
});

test('hand.status reads, never repairs: a corrupt ledger is not set aside; recentProofs reads only the tail of a big log', async () => {
  const t = setup();
  try {
    const data = path.join(t.root, 'data');
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'tabs.json'), '{ not json');
    const pad = 'x'.repeat(3000);
    const lines = [];
    for (let i = 0; i < 150; i++) lines.push(JSON.stringify({ run: 'full', ok: true, status: 'done', reason: null, asOf: `t${i}`, pad }));
    fs.writeFileSync(path.join(data, 'proofs.jsonl'), `${lines.join('\n')}\n`);
    assert.ok(fs.statSync(path.join(data, 'proofs.jsonl')).size > 256 * 1024, 'bigger than the tail read');
    const st = await hand.status();
    law2(st);
    assert.deepEqual(st.leftovers, []);
    assert.deepEqual(fs.readdirSync(data).filter((f) => /^tabs\.json\.bad-/.test(f)), [], 'a read-only status sets nothing aside');
    assert.equal(fs.readFileSync(path.join(data, 'tabs.json'), 'utf8'), '{ not json');
    assert.deepEqual(st.recentProofs.map((p) => p.asOf), ['t149', 't148', 't147', 't146', 't145'], 'newest first, from the tail');
  } finally { await t.cleanup(); }
});
