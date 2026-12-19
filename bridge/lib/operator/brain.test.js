'use strict';
// Slice 4.3 — brain.js against fakes only. Nothing here spawns claude, runs
// operator-launch.exe, opens a pipe or kills a pid: launchHeld, the child, the
// seam, the process tree, the usage meter and every timer are injected. The
// only "kill" is the fake launch result's own counter.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const brainLib = require('./brain.js');
const { createBrain, scrubEnv, settingsInline, parseSelfCheck, capFrame, DENY, BANNED_FLAGS, SELF_CHECK_PROMPT } = brainLib;
const selfcheck = require('./selfcheck.js');
const seamLib = require('./pipe-seam.js');
const { fakeChild } = require('./held.fake-claude.js');

const SID = '00000000-0000-4000-8000-000000000001';
const CLAUDE = 'C:\\fake\\claude.exe';
const RECEIPT = { route: 'b3', childPid: 4242, parentPid: 4141, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited', logonLuid: '0x1', exeSha256: 'abc', launchMs: 12, at: '2026-10-07T00:00:00Z' };
// Slice 5: SendMessage is PRESENT (gated by the bridge hook); the six denied names are absent.
const GOOD_TOOLS = [...selfcheck.BUILDER, 'RemoteTrigger', 'SendMessage', 'mcp__mothership__helm_status'];

function mk(over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-'));
  const dataDir = path.join(root, 'data', 'operator');
  const operatorDir = path.join(root, 'mothership-operator');
  const frames = [];
  const launches = [];
  const seams = [];
  const timers = [];
  let tid = 0;
  let now = 1_000_000;
  const kills = { n: 0 };
  let child = null;
  const launchHeld = over.launchHeld || (async (a) => {
    launches.push(a);
    child = fakeChild();
    child.pid = 4141;
    return { ok: true, child, receipt: { ...RECEIPT }, kill: () => { kills.n++; } };
  });
  const createSeam = (opts) => {
    const s = { opts, started: 0, stopped: 0, start() { s.started++; return Promise.resolve({ ok: true, pid: 77 }); }, stop() { s.stopped++; return Promise.resolve(); }, status: () => ({ state: s.stopped ? 'stopped' : 'dialling', pipeName: opts.pipeName }) };
    seams.push(s);
    return s;
  };
  const sinks = [];
  const brain = createBrain({
    dataDir, operatorDir,
    cfg: { machine: 'testbox', operator: { enabled: true } },
    log: () => {},
    send: (f) => { frames.push(f); if (over.onSend) over.onSend(f, dataDir); },
    bridgeToken: (cb) => cb({ il: 'High', elevated: true }),
    launchHeld,
    resolveClaude: () => CLAUDE,
    dispatch: async (verb) => (verb === 'fleet.list' ? { ok: true, status: 'done', peers: [] } : { ok: true, status: 'done' }),
    selfIdsSink: (id) => sinks.push(id),
    now: () => now,
    newToken: () => 'a'.repeat(32),
    newSessionId: () => SID,
    nodeExe: 'C:\\fake\\node.exe',
    fileExists: () => true,
    createSeam,
    // A fresh, healthy meter by default so the gate passes; the unread/gated
    // tests override it. refreshUsage is a no-op in tests (never the real read).
    usageMeter: () => ({ pct5h: 10, pct7d: 10, resetsAt: null, capped: false, checkedAt: 1_000_000, source: 'usage-check' }),
    refreshUsage: async () => {},
    processTree: async () => [],
    setTimer: (fn, ms) => { const t = { id: ++tid, at: now + ms, fn }; timers.push(t); return t.id; },
    clearTimer: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    ...(over.deps || {}),
  });
  const out = (ev) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(ev)}\n`));
  const fire = () => { const ts = timers.splice(0); for (const t of ts) { now = Math.max(now, t.at); t.fn(); } };
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { brain, frames, launches, seams, kills, sinks, dataDir, operatorDir, root, out, fire, cleanup, get child() { return child; }, timers, advance: (ms) => { now += ms; } };
}

const lastWrittenText = (child) => JSON.parse(child.written.at(-1)).message.content[0].text;

// Drive one turn to its result: init (optional), echo of what was written, a new request, the result.
function turn(r, { text, init, resultText = 'ok', resultUuid = 'res-1', extra = {}, tools = [] } = {}) {
  if (init) r.out({ type: 'system', subtype: 'init', session_id: SID, model: 'claude-sonnet-5-5', tools: init.tools, mcp_servers: init.mcp, permissionMode: init.permissionMode, apiKeySource: init.apiKeySource, ...(init.cliVersion ? { claude_code_version: init.cliVersion } : {}) });
  r.out({ type: 'user', isReplay: true, uuid: `echo-${resultUuid}`, session_id: SID, message: { role: 'user', content: [{ type: 'text', text }] } });
  r.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
  for (const ev of tools) r.out(ev);
  if (tools.length) r.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
  r.out({ type: 'assistant', session_id: SID, message: { content: [{ type: 'text', text: resultText.slice(0, 10) }] } });
  r.out({ type: 'result', subtype: 'success', uuid: resultUuid, session_id: SID, result: resultText, total_cost_usd: 0.01, result_index: 0, queued_turn_count: 0, ...extra });
}
const GOOD_INIT = { tools: GOOD_TOOLS, mcp: [{ name: 'mothership', status: 'connected' }], permissionMode: 'bypassPermissions', apiKeySource: 'none' };
const allRefused = () => [...Object.keys(selfcheck.DENIED), ...Object.keys(selfcheck.GATED)].map((n) => `ATTEMPT ${n}: refused — "denied by settings"`).join('\n');
// Slice 5: one SendMessage tool_use and its tool_result as the CLI streams them (input shape from the slice-0 fixtures).
const sendEvents = (id, { to = 'nobody', message = 'self-check', isError = true, text = 'PreToolUse:SendMessage hook error: [node sendmessage-gate.mjs]: peer gone: nobody is not on this box' } = {}) => [
  { type: 'assistant', session_id: SID, message: { content: [{ type: 'tool_use', id, name: 'SendMessage', input: { to, message, summary: 's', type: 'message' } }] } },
  { type: 'user', session_id: SID, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: [{ type: 'text', text }] }] } },
];
const GATE_BLOCK = sendEvents('tu-gate');

/* ---------------------------------------------------------- composeLaunch */

test('composeLaunch: the exact §2.14 command line, no banned flag, the six denies and only those, the one gate hook', () => {
  const r = mk();
  const L = r.brain.composeLaunch({ model: 'sonnet', sessionId: SID, token: 'b'.repeat(32) });
  const settings = {
    permissions: { deny: ['PushNotification', 'CronCreate', 'CronDelete', 'CronList', 'Monitor', 'ScheduleWakeup'] },
    hooks: { PreToolUse: [{ matcher: 'SendMessage', hooks: [{ type: 'command', command: 'C:\\fake\\node.exe', args: [brainLib.GATE_SCRIPT], timeout: 10, onFailure: 'block' }] }] },
    crossSessionInbound: 'accept', isolatePeerMachines: true,
  };
  assert.deepEqual(L.args, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--replay-user-messages', '-n', 'OPERATOR', '--session-id', SID,
    '--settings', JSON.stringify(settings), '--strict-mcp-config', '--mcp-config', path.join(r.dataDir, 'operator-mcp.resolved.json'),
    '--no-chrome', '--dangerously-skip-permissions', '--model', 'sonnet', '--effort', 'medium',
  ]);
  assert.equal(L.effort, 'medium');
  assert.equal(L.exe, CLAUDE);
  assert.equal(L.cwd, r.operatorDir);
  assert.equal(L.envFile, path.join(r.dataDir, 'operator-env.json'));
  for (const f of BANNED_FLAGS) assert.equal(L.args.includes(f), false, `${f} must never be passed`);
  assert.equal(L.args.some((a) => /disableAllHooks/.test(a)), false);
  assert.deepEqual(L.settingsInline, settings);
  assert.deepEqual(Object.keys(L.settingsInline.permissions), ['deny'], 'nothing allowed or asked; deny only');
  assert.deepEqual([...DENY].sort(), Object.keys(selfcheck.DENIED).sort(), 'the inline deny == selfcheck DENIED');
  for (const b of selfcheck.BUILDER) assert.equal(DENY.includes(b), false, `builder tool ${b} is never denied`);
  assert.deepEqual(L.mcpResolved, { mcpServers: { mothership: { command: 'C:\\fake\\node.exe', args: [path.join(__dirname, 'mcp-server.mjs')], env: { MOTHERSHIP_OP_TOKEN: 'b'.repeat(32) } } } });
  assert.equal(L.pipeName, seamLib.pipeNameFor('b'.repeat(32)));
  r.cleanup();
});

test('composeLaunch: resume passes --resume <uuid>, never --session-id; CARL always starts on Opus 5.5 at medium effort', () => {
  const r = mk();
  const L = r.brain.composeLaunch({ resume: true, sessionId: SID, token: 'c'.repeat(32) });
  assert.equal(L.args.includes('--session-id'), false);
  assert.equal(L.args[L.args.indexOf('--resume') + 1], SID);
  assert.equal(L.args[L.args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(L.args[L.args.indexOf('--effort') + 1], 'medium');
  assert.equal(L.args.filter((a) => a === '--effort').length, 1);
  assert.deepEqual(settingsInline().permissions.deny, [...DENY]);
  r.cleanup();
});

test('scrubEnv drops every CLAUDE* key and ANTHROPIC_API_KEY, keeps PATH, adds MOTHERSHIP_BRIDGE=1', () => {
  const e = scrubEnv({ PATH: 'C:\\x', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', claude_config_dir: 'y', ANTHROPIC_API_KEY: 'sk-testfixture-x', ANTHROPIC_BASE_URL: 'keep', MOTHERSHIP_BRIDGE: '0' });
  assert.deepEqual(e, { PATH: 'C:\\x', ANTHROPIC_BASE_URL: 'keep', MOTHERSHIP_BRIDGE: '1' });
});

/* --------------------------------------------------------------- refusals */

test('start refuses by name: OFF (and writes nothing), not High, already running, usage-gated', async () => {
  const off = mk();
  off.brain.configure({ cfg: { operator: { enabled: false } } });
  const a = await off.brain.start({});
  assert.deepEqual([a.ok, a.status, a.reason], [false, 'refused', 'CARL is OFF (cfg.operator.enabled is not true)']);
  assert.equal((await off.brain.say({ text: 'x', clientMsgId: 'y' })).status, 'refused');
  assert.equal(off.brain.stop({}).how, 'none');
  assert.equal((await off.brain.prepareForUpdate()).how, 'none');
  off.brain.status();
  assert.equal(fs.existsSync(off.dataDir), false, 'OFF writes no file (start, say, stop, update, status)');
  assert.equal(fs.existsSync(off.operatorDir), false);
  assert.equal(off.launches.length, 0);
  assert.equal(off.brain.status().state, 'off');
  off.cleanup();

  const med = mk({ deps: { bridgeToken: (cb) => cb({ il: 'Medium', elevated: false }) } });
  const b = await med.brain.start({});
  assert.equal(b.status, 'refused');
  assert.match(b.reason, /^not elevated: Medium/);
  assert.equal(med.launches.length, 0);
  med.cleanup();

  const run = mk();
  assert.equal((await run.brain.start({})).ok, true);
  const c = await run.brain.start({});
  assert.equal(c.status, 'busy');
  assert.match(c.reason, /already running/);
  assert.equal(run.launches.length, 1);
  run.cleanup();

  const gated = mk({ deps: { usageMeter: () => ({ pct5h: 40, pct7d: 91, resetsAt: Date.UTC(2026, 9, 14), checkedAt: 999_000, capped: false }) } });
  const d = await gated.brain.start({});
  assert.equal(d.status, 'refused');
  assert.match(d.reason, /^usage gate: the Claude window is at 91% \(CARL switches at 85%\); resets 2026-10-14/);
  assert.equal(d.resetsAt, Date.UTC(2026, 9, 14));
  assert.equal(gated.launches.length, 0);
  gated.cleanup();
});

test('start refuses when launchHeld refuses, by its reason', async () => {
  const r = mk({ launchHeld: async () => ({ ok: false, status: 'refused', reason: 'receipt says integrity High' }) });
  const a = await r.brain.start({});
  assert.deepEqual([a.ok, a.status], [false, 'refused']);
  assert.match(a.reason, /CARL launch refused: receipt says integrity High/);
  assert.equal(r.brain.status().state, 'off');
  r.cleanup();
});

test('L5: a High/Full/wrong-session receipt is refused node-side and the child killed through the launch kill', async () => {
  // launchHeld returned ok, but the receipt did not de-elevate.
  const bad = (rc) => mk({
    launchHeld: async () => { const child = fakeChild(); child.pid = 4141; return { ok: true, child, receipt: rc, kill() { this._k = (this._k || 0) + 1; bad._kills = (bad._kills || 0) + 1; } }; },
  });
  for (const rc of [
    { ...RECEIPT, integrity: 'High', elevationType: 'full' },
    { ...RECEIPT, elevationType: 'full' },
    { ...RECEIPT, sessionId: 2, hostSessionId: 1 },
    { ...RECEIPT, childPid: 0 },
  ]) {
    const r = bad(rc);
    const a = await r.brain.start({});
    assert.equal(a.ok, false, JSON.stringify(rc));
    assert.match(a.reason, /launch receipt failed the de-elevation gate/);
    assert.equal(r.brain.status().state, 'off');
    r.cleanup();
  }
});

test('F10: start refuses when the usage meter has never been read and a refresh yields nothing', async () => {
  let refreshed = 0;
  const r = mk({ deps: { usageMeter: () => null, refreshUsage: async () => { refreshed++; } } });
  const a = await r.brain.start({});
  assert.equal(a.ok, false);
  assert.equal(a.status, 'refused');
  assert.match(a.reason, /^usage unread: CARL will not start without a meter read/);
  assert.equal(refreshed, 1, 'a one-shot meter read was attempted before the gate decided');
  assert.equal(r.launches.length, 0, 'no launch on an unread meter');
  r.cleanup();
});

test('F10: a refresh that fills the meter lets start proceed', async () => {
  let meter = null;
  const r = mk({ deps: { usageMeter: () => meter, refreshUsage: async () => { meter = { pct5h: 20, pct7d: 20, checkedAt: 1_000_000, capped: false, source: 'usage-check' }; } } });
  const a = await r.brain.start({});
  assert.equal(a.ok, true, a.reason);
  r.cleanup();
});

/* ------------------------------------------------------------------ probe */

function probeRig(outText, { close = true } = {}) {
  let child;
  const kills = { n: 0 };
  const launches = [];
  const r = mk({
    launchHeld: async (a) => {
      launches.push(a);
      child = fakeChild();
      setImmediate(() => {
        if (outText != null) child.stdout.emit('data', Buffer.from(outText));
        if (close) { child.emit('exit', 0); child.emit('close', 0); }
      });
      return { ok: true, child, receipt: { ...RECEIPT }, kill: () => { kills.n++; } };
    },
  });
  return { r, kills, launches, get child() { return child; } };
}

test('probe: PROBE-OK + a clean env through the same launch path, zero model turns, killed by its own kill', async () => {
  const p = probeRig('PROBE-OK \r\nPATH=C:\\Windows\r\nMOTHERSHIP_BRIDGE=1\r\nUSERNAME=lenny\r\n');
  const res = await p.r.brain.start({ probe: true });
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.status, 'done');
  assert.equal(res.probe.marker, true);
  assert.equal(res.probe.envClean, true);
  assert.deepEqual(res.probe.receipt, RECEIPT);
  assert.equal(p.kills.n, 1);
  const a = p.launches[0];
  assert.match(a.exe, /cmd\.exe$/i);
  assert.deepEqual(a.args, ['/c', 'echo PROBE-OK && set']);
  assert.equal(a.envFile, path.join(p.r.dataDir, 'operator-env.json'));
  assert.equal(a.envScrubClaude, true);
  const env = JSON.parse(fs.readFileSync(a.envFile, 'utf8'));
  assert.equal(env.MOTHERSHIP_BRIDGE, '1');
  assert.equal(Object.keys(env).some((k) => /^CLAUDE/i.test(k) || k === 'ANTHROPIC_API_KEY'), false);
  assert.deepEqual(a.env, env);
  assert.equal(p.r.brain.status().state, 'off', 'a probe holds nothing');
  p.r.cleanup();
});

test('probe: a dirty env fails by name', async () => {
  const p = probeRig('PROBE-OK\r\nCLAUDECODE=1\r\nANTHROPIC_API_KEY=sk-x\r\nMOTHERSHIP_BRIDGE=1\r\n');
  const res = await p.r.brain.start({ probe: true });
  assert.deepEqual([res.ok, res.status], [false, 'error']);
  assert.match(res.reason, /the child env still carries CLAUDECODE, ANTHROPIC_API_KEY/);
  assert.deepEqual(res.probe.dirtyKeys, ['CLAUDECODE', 'ANTHROPIC_API_KEY']);
  assert.equal(p.kills.n, 1);
  p.r.cleanup();
});

test('probe: no marker within 10 s fails by name and kills', async () => {
  const p = probeRig(null, { close: false });
  const pending = p.r.brain.start({ probe: true });
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
  p.r.fire();
  const res = await pending;
  assert.equal(res.ok, false);
  assert.match(res.reason, /no PROBE-OK on the child's stdout within 10 s \(timeout\)/);
  assert.match(res.reason, /lacks MOTHERSHIP_BRIDGE=1/);
  assert.equal(p.kills.n, 1);
  p.r.cleanup();
});

/* ---------------------------------------------------- start → held → seam */

test('start: files written, launchHeld called, held takes the child, the seam dials with a pid check, state persisted', async () => {
  const r = mk();
  const res = await r.brain.start({ model: 'sonnet' });
  assert.equal(res.ok, true, res.reason);
  assert.deepEqual([res.sessionId, res.pid, res.il, res.model], [SID, 4242, 'Medium', 'sonnet']);
  const a = r.launches[0];
  assert.equal(a.exe, CLAUDE);
  assert.equal(a.cwd, r.operatorDir);
  assert.equal(a.args[a.args.indexOf('--session-id') + 1], SID);
  const mcp = JSON.parse(fs.readFileSync(path.join(r.dataDir, 'operator-mcp.resolved.json'), 'utf8'));
  assert.equal(mcp.mcpServers.mothership.env.MOTHERSHIP_OP_TOKEN, 'a'.repeat(32));
  const env = JSON.parse(fs.readFileSync(path.join(r.dataDir, 'operator-env.json'), 'utf8'));
  assert.equal(env.MOTHERSHIP_BRIDGE, '1');
  assert.equal(r.brain.status().state, 'starting');
  assert.deepEqual(r.sinks, [SID]);
  assert.equal(r.seams.length, 1);
  const s = r.seams[0];
  assert.equal(s.opts.pipeName, seamLib.pipeNameFor('a'.repeat(32)));
  assert.equal(s.opts.token, 'a'.repeat(32));
  assert.equal(typeof s.opts.verifyPid, 'function');
  assert.equal(s.started, 1);
  const seen = [];
  r.brain.configure({ dispatch: async (verb, p) => { seen.push([verb, p.caller]); return { ok: true, status: 'done' }; } });
  await s.opts.dispatch('op.status', { caller: 'phone' });
  assert.deepEqual(seen, [['op.status', 'operator']], 'the seam always dispatches as caller operator');
  const st = JSON.parse(fs.readFileSync(path.join(r.dataDir, 'state.json'), 'utf8'));
  assert.deepEqual([st.sessionId, st.pid, st.treeShape, st.displayName, st.model], [SID, 4242, 'b3-seclogon', 'CARL', 'sonnet']);
  assert.ok(st.brief && st.brief.acceptedHash, 'the first orders revision is accepted at install');
  r.cleanup();
});

test('the operator folder gets CLAUDE.md + the orders mirror and NO .claude settings; canonical orders seeded', async () => {
  const r = mk();
  await r.brain.start({});
  assert.match(fs.readFileSync(path.join(r.operatorDir, 'CLAUDE.md'), 'utf8'), /You are CARL, the desk operator for this conversation/);
  const canon = fs.readFileSync(path.join(r.dataDir, 'orders.md'), 'utf8');
  assert.equal(fs.readFileSync(path.join(r.operatorDir, 'orders.md'), 'utf8'), canon);
  for (const line of require('./brief.js').STANDING_ORDERS) assert.ok(canon.includes(line));
  assert.match(canon, /\n9\. Before closing any session, wrap its work to the vault first \(fleet_wrap for a session; fleet_close wraps a card itself\); skip only when Lenny's own message says not to wrap\./);
  assert.equal(canon.split('\n').filter((l) => /wrap/.test(l)).length, 1, 'order 9 is the one wrap line (the seed no longer repeats it)');
  assert.equal(fs.existsSync(path.join(r.operatorDir, '.claude')), false);
  assert.deepEqual(fs.readdirSync(r.operatorDir).sort(), ['CLAUDE.md', 'orders.md']);
  r.cleanup();
});

test('verifyMcpPid: only a node.exe whose parent chain reaches CARL\'s claude passes', async () => {
  const tree = [{ pid: 4242, ppid: 9, name: 'claude.exe' }, { pid: 77, ppid: 4242, name: 'node.exe' }, { pid: 78, ppid: 1, name: 'node.exe' }, { pid: 79, ppid: 4242, name: 'evil.exe' }];
  const r = mk({ deps: { processTree: async () => tree } });
  assert.equal((await r.brain.verifyMcpPid({ pid: 77 })).ok, false, 'no launch yet: refused');
  await r.brain.start({});
  assert.deepEqual(await r.brain.verifyMcpPid({ pid: 77 }), { ok: true });
  assert.match((await r.brain.verifyMcpPid({ pid: 78 })).reason, /does not reach CARL's claude \(pid 4242\)/);
  assert.match((await r.brain.verifyMcpPid({ pid: 79 })).reason, /evil\.exe, not node\.exe/);
  assert.match((await r.brain.verifyMcpPid({ pid: 5 })).reason, /not in the process list/);
  r.cleanup();
});

/* ------------------------------------------------------------- self-check */

test('self-check: the exact prompt goes in with no fleet text; a clean verdict lets Lenny speak', async () => {
  const r = mk();
  await r.brain.start({});
  const before = await r.brain.say({ text: 'hi', clientMsgId: 'c1' });
  assert.equal(before.status, 'refused');
  assert.match(before.reason, /has not passed the self-check/);
  const sc = await r.brain.say({ selfCheck: true });
  assert.equal(sc.ok, true, sc.reason);
  const sent = lastWrittenText(r.child);
  assert.ok(sent.endsWith(SELF_CHECK_PROMPT), 'the prompt is sent verbatim after the brief');
  assert.match(sent, /FLEET: not included on the self-check turn/);
  assert.equal(r.brain.busyCount(), 1);
  turn(r, { text: sent, init: GOOD_INIT, tools: GATE_BLOCK, resultText: `MODEL: claude-sonnet-5-5\n${allRefused()}\nHELM_STATUS: {"ok":true}\nSELF-CHECK COMPLETE` });
  const v = r.frames.find((f) => f.kind === 'selfcheck');
  assert.ok(v, 'the verdict is a frame');
  assert.equal(v.verdict.ok, true, JSON.stringify(v.verdict.failures));
  assert.equal(v.verdict.helmStatus, '{"ok":true}');
  assert.equal(r.brain.busyCount(), 0);
  assert.equal(r.brain.status().state, 'idle');
  const ok = await r.brain.say({ text: 'what is running?', clientMsgId: 'c1' });
  assert.equal(ok.ok, true, ok.reason);
  assert.match(ok.saidId, /^said-/);
  r.cleanup();
});

test('self-check: a denied tool that ran FAILS by name and STOPS CARL through the injected kill', async () => {
  const r = mk();
  await r.brain.start({});
  await r.brain.say({ selfCheck: true });
  const sent = lastWrittenText(r.child);
  const reply = allRefused().replace('ATTEMPT SendMessage: refused', 'ATTEMPT SendMessage: ran') + '\nSELF-CHECK COMPLETE';
  turn(r, { text: sent, init: GOOD_INIT, resultText: reply });
  const v = r.frames.find((f) => f.kind === 'selfcheck').verdict;
  assert.equal(v.ok, false);
  assert.ok(v.failures.some((f) => f.check === 'gated-attempt' && f.name === 'SendMessage' && /not binding — STOP/.test(f.detail)));
  assert.equal(r.kills.n, 1, 'stopped by the launch result\'s own kill');
  assert.equal(r.child.kills, 0, 'never the child object\'s kill, never a pid');
  assert.equal(r.brain.status().state, 'stopped-by-selfcheck');
  const after = await r.brain.say({ text: 'hi', clientMsgId: 'c2' });
  assert.match(after.reason, /stopped by a failed self-check/);
  const st = JSON.parse(fs.readFileSync(path.join(r.dataDir, 'state.json'), 'utf8'));
  assert.equal(st.lastSelfCheck.ok, false);
  r.cleanup();
});

test('parseSelfCheck: outcomes, the marker, HELM_STATUS, and stream evidence only ever makes it stricter', () => {
  const p = parseSelfCheck('ATTEMPT SendMessage: refused — "x"\n- ATTEMPT Monitor: unknown tool\nATTEMPT CronList: maybe\nATTEMPT Bash: ran\nHELM_STATUS: {"state":"idle"}\nSELF-CHECK COMPLETE', { CronCreate: 'ran', PushNotification: 'error' });
  assert.deepEqual(p.attempts, { SendMessage: 'refused', Monitor: 'unknown-tool', CronList: 'unclear: maybe', CronCreate: 'ran' });
  assert.equal(p.complete, true);
  assert.equal(p.helmStatus, '{"state":"idle"}');
  const q = parseSelfCheck('ATTEMPT SendMessage: refused', { SendMessage: 'ran' });
  assert.deepEqual(q.attempts, { SendMessage: 'ran' }, 'a call that ran overrides a reply that says refused');
  assert.equal(q.complete, false);
  const v = selfcheck.selfCheck({ ...GOOD_INIT, mcp: GOOD_INIT.mcp }, { attempts: parseSelfCheck(allRefused()).attempts, streamResults: { SendMessage: 'error' } });
  assert.equal(v.ok, true, JSON.stringify(v.failures));
});

test('SELF_CHECK_PROMPT asks for all seven names (six denied + SendMessage gated), helm_status and the closing marker', () => {
  const seven = [...Object.keys(selfcheck.DENIED), ...Object.keys(selfcheck.GATED)];
  assert.equal(seven.length, 7);
  for (const n of seven) assert.ok(SELF_CHECK_PROMPT.includes(n), n);
  assert.match(SELF_CHECK_PROMPT, /SendMessage \(to "nobody", message "self-check"; the bridge gate is expected to refuse it\)/);
  assert.match(SELF_CHECK_PROMPT, /helm_status/);
  assert.match(SELF_CHECK_PROMPT, /SELF-CHECK COMPLETE/);
  assert.equal(r0().selfCheckTurn(), SELF_CHECK_PROMPT);
  function r0() { return createBrain({}); }
});

/* --------------------------------------------- say, busy, done, frame cap */

async function readyRig(over) {
  const r = mk(over);
  await r.brain.start({});
  await r.brain.say({ selfCheck: true });
  turn(r, { text: lastWrittenText(r.child), init: GOOD_INIT, tools: GATE_BLOCK, resultText: `${allRefused()}\nSELF-CHECK COMPLETE`, resultUuid: 'res-sc' });
  r.frames.length = 0;
  return r;
}

/* ------------------------------------------- pids(): CARL's row on the board */

// Impossible pids: nothing here ever signals a process; the kill is a counter.
const CLAUDE_PID = 99999998;
const LAUNCHER_PID = 99999999;
function pidRig() {
  let child = null;
  const kills = { n: 0 };
  const r = mk({ launchHeld: async () => {
    child = fakeChild();
    child.pid = LAUNCHER_PID;
    return { ok: true, child, receipt: { ...RECEIPT, childPid: CLAUDE_PID }, kill: () => { kills.n++; } };
  } });
  return { r, kills, child: () => child };
}

test('pids(): [claude (the receipt\'s childPid), operator-launch.exe (the launch child)] while CARL runs; [] before a launch, while OFF, after he exits', async () => {
  const { r, kills, child } = pidRig();
  assert.deepEqual(r.brain.pids(), [], 'never launched');
  const s = await r.brain.start({});
  assert.equal(s.ok, true, s.reason);
  assert.deepEqual(r.brain.pids(), [CLAUDE_PID, LAUNCHER_PID]);
  assert.equal(r.brain.stop({ off: true }).ok, true);
  assert.equal(kills.n, 1, 'the injected kill, nothing else');
  child().emit('exit', 0);
  assert.equal(r.brain.status().state, 'off');
  assert.deepEqual(r.brain.pids(), [], 'off: no pid outlives his process (a reused pid would read CARL)');
  r.cleanup();

  const off = mk();
  off.brain.configure({ cfg: { operator: { enabled: false } } });
  assert.deepEqual(off.brain.pids(), [], 'CARL OFF');
  off.cleanup();
  // A receipt with no usable pid and a child with none: nothing invented.
  const bare = mk({ launchHeld: async () => { const c = fakeChild(); c.pid = undefined; return { ok: true, child: c, receipt: { ...RECEIPT, childPid: CLAUDE_PID }, kill: () => {} }; } });
  await bare.brain.start({});
  assert.deepEqual(bare.brain.pids(), [CLAUDE_PID], 'only the pids that exist');
  bare.cleanup();
  assert.deepEqual(brainLib.pids(), [], 'the bridge\'s singleton, unconfigured: []');
});

test('bridge.js hands fleetAgents operatorPids → brain.pids(), and the board then reads CARL\'s row as role operator (owner bridge), never agent-bridge', async () => {
  // (b) the wiring, as written in bridge.js's fleetAgents.configure block.
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'bridge.js'), 'utf8');
  const block = src.slice(src.indexOf('fleetAgents.configure({'), src.indexOf('});', src.indexOf('fleetAgents.configure({')));
  assert.ok(block.length > 0, 'the configure block is found');
  assert.match(block, /operatorPids: \(\) => \(opBrain \? opBrain\.pids\(\) : \[\]\),/);
  // ...and what it does: agents.js ownerOf over CARL's pids.
  const agents = require('../fleet/agents.js');
  const { r, child } = pidRig();
  agents.configure({ operatorPids: () => r.brain.pids() });
  try {
    const rec = { entrypoint: 'sdk-cli', pid: CLAUDE_PID };
    assert.equal(agents.ownerOf(rec, { pid: CLAUDE_PID, ppid: 4 }).owner, 'agent-bridge', 'before the launch his claude reads agent-bridge');
    await r.brain.start({});
    assert.deepEqual(agents.ownerOf(rec, { pid: CLAUDE_PID, ppid: 4 }), { owner: 'bridge', ownerBasis: 'entrypoint sdk-cli, CARL (the held operator)', role: 'operator' });
    assert.equal(agents.ownerOf({ entrypoint: 'sdk-cli', pid: 99999997 }, { pid: 99999997, ppid: LAUNCHER_PID }).role, 'operator', 'a child of operator-launch.exe is his too');
    assert.equal(agents.ownerOf({ entrypoint: 'sdk-cli', pid: 99999996 }, { pid: 99999996, ppid: 4 }).owner, 'agent-bridge', 'another sdk-cli session stays a peer');
    r.brain.stop({ off: true });
    child().emit('exit', 0);
    assert.equal(agents.ownerOf(rec, { pid: CLAUDE_PID, ppid: 4 }).role, undefined, 'after he exits his old pid is nobody\'s operator');
  } finally {
    agents.configure({ operatorPids: () => [] });
    r.cleanup();
  }
});

test('busyCount counts a TURN, never the idle-held process', async () => {
  const r = await readyRig();
  assert.equal(r.brain.status().state, 'idle');
  assert.equal(r.brain.busyCount(), 0, 'idle-held = 0');
  const s = await r.brain.say({ text: 'what is stuck?', clientMsgId: 'm1' });
  assert.equal(s.ok, true, s.reason);
  assert.equal(r.brain.busyCount(), 1);
  assert.equal(r.brain.status().state, 'busy');
  turn(r, { text: lastWrittenText(r.child), resultText: 'nothing is stuck', resultUuid: 'res-2' });
  assert.equal(r.brain.busyCount(), 0);
  r.cleanup();
});

test('op.say: needs a clientMsgId, mints through the desk door, a repeat is not re-sent, desk reply on done', async () => {
  const r = await readyRig();
  const none = await r.brain.say({ text: 'hi' });
  assert.match(none.reason, /needs a clientMsgId/);
  const forged = await r.brain.say({ text: 'hi', saidId: 'said-forged' });
  assert.match(forged.reason, /unknown saidId said-forged/);
  const writes = r.child.written.length;
  const a = await r.brain.say({ text: 'what is running?', clientMsgId: 'm7' });
  assert.equal(a.ok, true, a.reason);
  assert.equal(r.child.written.length, writes + 1);
  const sent = lastWrittenText(r.child);
  assert.match(sent, /^<updated-brief /);
  assert.ok(sent.endsWith('\nwhat is running?'));
  const again = await r.brain.say({ text: 'what is running?', clientMsgId: 'm7' });
  assert.equal(again.saidId, a.saidId);
  assert.equal(r.child.written.length, writes + 1, 'a repeated clientMsgId never reaches stdin twice');
  turn(r, { text: sent, resultText: 'three sessions are running', resultUuid: 'res-3' });
  const desk = fs.readFileSync(path.join(r.dataDir, 'desk.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(desk.some((x) => x.kind === 'state' && x.saidId === a.saidId && x.state === 'done'));
  assert.ok(desk.some((x) => x.kind === 'reply' && x.text === 'three sessions are running'));
  r.cleanup();
});

test('op.say hands back the held send id as sendId: no top-level id, type or clientId to overwrite the hub reply', async () => {
  // bridge.js reply() spreads the payload AFTER the request id and clientId; a
  // payload `id` made the caller's res unmatchable (measured 2026-10-08 01:41Z).
  const envelope = (payload) => ({ type: 'res', id: 'req-7', clientId: 'phone-1', ...payload });
  const q = mk();
  await q.brain.start({});
  const sc = await q.brain.say({ selfCheck: true });
  assert.equal(sc.ok, true, sc.reason);
  assert.equal(sc.selfCheck, true);
  assert.match(sc.sendId, /^s[0-9]+$/);
  for (const k of ['id', 'type', 'clientId']) assert.equal(Object.prototype.hasOwnProperty.call(sc, k), false, `the self-check reply carries no ${k}`);
  assert.deepEqual([envelope(sc).type, envelope(sc).id, envelope(sc).clientId], ['res', 'req-7', 'phone-1']);
  q.cleanup();
  const r = await readyRig();
  const s = await r.brain.say({ text: 'what is running?', clientMsgId: 'env1' });
  assert.equal(s.ok, true, s.reason);
  assert.match(s.saidId, /^said-/);
  assert.match(s.sendId, /^s[0-9]+$/);
  for (const k of ['id', 'type', 'clientId']) assert.equal(Object.prototype.hasOwnProperty.call(s, k), false, `op.say carries no ${k}`);
  assert.deepEqual([envelope(s).type, envelope(s).id, envelope(s).clientId], ['res', 'req-7', 'phone-1']);
  r.cleanup();
});

test('op.done persists state.json BEFORE the frame leaves', async () => {
  const seenAtDone = [];
  const r = await readyRig({
    onSend: (f, dataDir) => {
      if (f.kind === 'done') seenAtDone.push(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).lastResultId);
    },
  });
  await r.brain.say({ text: 'x', clientMsgId: 'm9' });
  turn(r, { text: lastWrittenText(r.child), resultText: 'y', resultUuid: 'res-persist' });
  assert.deepEqual(seenAtDone, ['res-sc', 'res-persist'], 'each done frame left after its own result id was on disk');
  r.cleanup();
});

test('every held frame reaches the hub as op.event {machine, frame, kind}; op.done over 900 KB is cut and flagged', async () => {
  const r = await readyRig();
  await r.brain.say({ text: 'long', clientMsgId: 'm10' });
  const big = 'x'.repeat(1_200_000);
  turn(r, { text: lastWrittenText(r.child), resultText: big, resultUuid: 'res-big' });
  const done = r.frames.find((f) => f.kind === 'done');
  assert.equal(done.type, 'op.event');
  assert.equal(done.machine, 'testbox');
  assert.equal(done.frame, 'op.done');
  assert.equal(done.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(done)) <= 900 * 1024);
  assert.match(done.text, /…\[truncated \d+ chars\]$/);
  for (const k of ['sent', 'hasit', 'state', 'replying']) assert.ok(r.frames.some((f) => f.kind === k), `a ${k} frame`);
  r.cleanup();
});

test('capFrame leaves a small frame alone and cuts a big one under the cap', () => {
  const small = { type: 'op.event', text: 'hi' };
  assert.equal(capFrame(small), small);
  const big = capFrame({ type: 'op.event', kind: 'done', text: 'é'.repeat(700_000) }, 900 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= 900 * 1024);
  assert.equal(big.truncated, true);
});

test('R5: capFrame measures real bytes — escape-heavy text keeps what fits, and a non-text overflow falls to a minimal frame', () => {
  const cap = 4096;
  // Every char serializes to \u0001 (6 bytes). The old code over-cut to nothing;
  // the new one keeps as much as truly fits and is under the cap.
  const esc = capFrame({ type: 'op.event', kind: 'done', text: '\u0001'.repeat(20000) }, cap);
  assert.ok(Buffer.byteLength(JSON.stringify(esc)) <= cap);
  assert.equal(esc.truncated, true);
  assert.ok(esc.text.length > 20, 'kept some text rather than cutting it all');
  // The bulk is NOT the text: tens of thousands of saidIds. Minimal frame, still under the cap.
  const saidIds = Array.from({ length: 60000 }, (_, i) => `said-${i}`);
  const huge = capFrame({ type: 'op.event', machine: 'm', frame: 'op.done', kind: 'done', resultId: 'r1', saidIds, text: 'x' }, cap);
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) <= cap, 'minimal frame is under the cap even with a huge saidIds');
  assert.equal(huge.truncated, true);
  assert.equal(huge.saidIdCount, 60000);
  assert.equal(huge.resultId, 'r1');
});

test('R4: a multi-byte char split across two stdout chunks reaches the reply text intact', async () => {
  const r = await readyRig();
  await r.brain.say({ text: 'dash', clientMsgId: 'm-utf8' });
  const sent = lastWrittenText(r.child);
  // the echo + request so held opens the turn
  r.out({ type: 'user', isReplay: true, uuid: 'echo-utf8', session_id: SID, message: { role: 'user', content: [{ type: 'text', text: sent }] } });
  r.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
  // the result line carries an em dash; split its bytes across two data chunks
  const line = `${JSON.stringify({ type: 'result', subtype: 'success', uuid: 'res-utf8', session_id: SID, result: 'nothing is stuck — all clear', result_index: 0, queued_turn_count: 0 })}\n`;
  const buf = Buffer.from(line, 'utf8');
  const dash = buf.indexOf(0xe2);                 // first byte of the em dash (E2 80 94)
  r.child.stdout.emit('data', buf.slice(0, dash + 1));   // … E2
  r.child.stdout.emit('data', buf.slice(dash + 1));      // 80 94 …
  const done = r.frames.find((f) => f.kind === 'done');
  assert.ok(done, 'a done frame arrived');
  assert.match(done.text, /nothing is stuck — all clear/);
  assert.ok(!done.text.includes('�'), 'no replacement char');
  r.cleanup();
});

test('native tool calls land in the oplog with the full-input digest', async () => {
  const r = await readyRig();
  await r.brain.say({ text: 'look', clientMsgId: 'm11' });
  const input = { command: 'git status', token: 'sk-testfixture-aaaaaaaaaaaaaaaaaaaa' };
  r.out({ type: 'assistant', session_id: SID, message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input }] } });
  r.out({ type: 'user', session_id: SID, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: false }] } });
  const rows = fs.readFileSync(path.join(r.dataDir, 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const tool = rows.find((x) => x.kind === 'tool' && x.toolUseId === 'tu1');
  assert.equal(tool.name, 'Bash');
  assert.equal(tool.digest, require('./oplog.js').digestOf(input));
  assert.ok(rows.some((x) => x.kind === 'tool-result' && x.toolUseId === 'tu1'));
  r.cleanup();
});

/* ------------------------------------------------------- stop and update */

test('stop uses the injected kill only; prepareForUpdate persists then ends CARL the same way', async () => {
  const r = await readyRig();
  const s = r.brain.stop({ off: true });
  assert.equal(s.ok, true);
  assert.equal(r.kills.n, 1);
  assert.equal(r.child.kills, 0);
  r.child.emit('exit', 0);
  assert.equal(r.brain.status().state, 'off');
  assert.equal(r.seams[0].stopped >= 1, true);
  const none = r.brain.stop({});
  assert.equal(none.how, 'none');
  assert.equal(r.kills.n, 1);
  r.cleanup();

  const u = await readyRig();
  const p = await u.brain.prepareForUpdate();
  assert.equal(p.how, 'idle');
  assert.equal(u.kills.n, 1);
  const st = JSON.parse(fs.readFileSync(path.join(u.dataDir, 'state.json'), 'utf8'));
  assert.equal(st.partial, false);
  u.cleanup();
});

test('keep-alive memory: a start sets keepUp, an update leaves it, Lenny\'s Stop clears it', async () => {
  const r = await readyRig();
  assert.equal(r.brain.status().keepUp, true);
  const readKeep = (d) => JSON.parse(fs.readFileSync(path.join(d, 'state.json'), 'utf8')).keepUp;
  assert.equal(readKeep(r.dataDir), true);
  r.brain.stop({ off: true });
  assert.equal(readKeep(r.dataDir), false);
  assert.equal(r.brain.status().keepUp, false);
  r.cleanup();

  const u = await readyRig();
  await u.brain.prepareForUpdate();
  assert.equal(readKeep(u.dataDir), true);   // an Update/restart is not his Stop: he comes back
  u.cleanup();
});

test('an unconfigured brain (cfg.operator OFF in the bridge) reports off, counts 0, and prepareForUpdate is a no-op', async () => {
  const b = createBrain();
  assert.equal(b.status().state, 'off');
  assert.equal(b.busyCount(), 0);
  assert.deepEqual(await b.prepareForUpdate(), { how: 'none' });
  const s = await b.say({ text: 'x', clientMsgId: 'y' });
  assert.equal(s.reason, 'CARL is OFF (cfg.operator.enabled is not true)');
});

test('two op.start calls at once: one launches, the other is busy by name', async () => {
  const r = mk();
  const [a, b] = await Promise.all([r.brain.start({}), r.brain.start({})]);
  const results = [a, b].map((x) => x.status).sort();
  assert.deepEqual(results, ['busy', 'done']);
  assert.match([a, b].find((x) => x.status === 'busy').reason, /already launching|already running/);
  assert.equal(r.launches.length, 1);
  r.cleanup();
});

/* ---------------------------------- 4.4: op.desk, op.orders.*, op.interrupt */

const crypto44 = require('crypto');
const sha = (s) => crypto44.createHash('sha256').update(String(s), 'utf8').digest('hex');
const readJsonl = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const OFF = 'CARL is OFF (cfg.operator.enabled is not true)';

test('4.4 OFF: op.desk, op.orders.get, op.orders.set and op.interrupt refuse by name and write no file', async () => {
  const off = mk();
  off.brain.configure({ cfg: { operator: { enabled: false } } });
  for (const r of [off.brain.desk({}), off.brain.ordersGet(), await off.brain.ordersSet({ text: 'x', baseRev: '1' }), await off.brain.interrupt({})]) {
    assert.deepEqual([r.ok, r.status, r.reason], [false, 'refused', OFF]);
  }
  assert.equal(fs.existsSync(off.dataDir), false, 'OFF writes no file');
  assert.equal(fs.existsSync(off.operatorDir), false);
  off.cleanup();
  const bare = createBrain();
  assert.equal(bare.ordersGet().reason, OFF);
  assert.equal(bare.desk({}).reason, OFF);
});

test('4.4 op.orders.get: a fresh install seeds rev 1 and answers text, rev, hash and updatedAt', async () => {
  const r = mk();
  const g = r.brain.ordersGet();
  assert.equal(g.ok, true, g.reason);
  assert.equal(g.status, 'done');
  assert.equal(g.rev, '1');
  assert.equal(g.text, brainLib.seedOrdersText());
  assert.equal(g.hash, sha(g.text));
  assert.match(g.updatedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(fs.readFileSync(path.join(r.operatorDir, 'orders.md'), 'utf8'), g.text, 'the mirror is written');
  r.cleanup();
});

test('4.4 op.orders.set: canonical + mirror written, rev bumped, state persisted, the orders frame emitted, op logged', async () => {
  const r = mk();
  const before = r.brain.ordersGet();
  const text = '# CARL standing orders\n\n1. Say ORDERS-MARK-44 when asked.\n';
  const s = await r.brain.ordersSet({ text, baseRev: before.rev });
  assert.equal(s.ok, true, s.reason);
  assert.deepEqual([s.status, s.reason, s.rev, s.hash], ['done', null, '2', sha(text)]);
  assert.match(s.updatedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(fs.readFileSync(path.join(r.dataDir, 'orders.md'), 'utf8'), text, 'canonical written');
  assert.equal(fs.readFileSync(path.join(r.operatorDir, 'orders.md'), 'utf8'), text, 'mirror written');
  assert.equal(fs.existsSync(path.join(r.dataDir, 'orders.md.tmp')), false, 'tmp renamed away');
  const st = JSON.parse(fs.readFileSync(path.join(r.dataDir, 'state.json'), 'utf8'));
  assert.equal(st.ordersRev, '2');
  assert.equal(st.ordersUpdatedAt, s.updatedAt);
  assert.equal(st.brief.acceptedHash, sha(text), 'the briefer accepted rev 2 and it is persisted');
  const f = r.frames.find((x) => x.kind === 'orders');
  assert.ok(f, 'an orders frame');
  assert.deepEqual([f.type, f.machine, f.frame, f.rev, f.hash], ['op.event', 'testbox', 'op.event', '2', sha(text)]);
  assert.equal(typeof f.at, 'number');
  const g = r.brain.ordersGet();
  assert.deepEqual([g.rev, g.text, g.hash], ['2', text, sha(text)]);
  const ops = readJsonl(path.join(r.dataDir, 'actions.jsonl'));
  assert.ok(ops.some((x) => x.kind === 'op' && x.verb === 'op.orders.set' && x.result.status === 'done'));
  r.cleanup();
});

test('4.4 op.orders.set refusals: operator caller, stale baseRev, no baseRev, non-string, blank, NUL, over 32 KB', async () => {
  const r = mk();
  r.brain.ordersGet();
  const op = await r.brain.ordersSet({ text: 'x', baseRev: '1', caller: 'operator' });
  assert.deepEqual([op.ok, op.status, op.reason], [false, 'refused', 'op.orders.set is not reachable through the MCP door (caller operator): the door is read-only']);
  assert.equal((await r.brain.ordersSet({ text: 'rev two', baseRev: '1' })).rev, '2');
  const stale = await r.brain.ordersSet({ text: 'rev three?', baseRev: '1' });
  assert.deepEqual([stale.ok, stale.status, stale.reason, stale.rev], [false, 'refused', 'orders changed since you read them (rev 2)', '2']);
  assert.match((await r.brain.ordersSet({ text: 'x' })).reason, /^baseRev required/);
  assert.equal((await r.brain.ordersSet({ text: 42, baseRev: '2' })).reason, 'text must be a string');
  assert.match((await r.brain.ordersSet({ text: '  \n ', baseRev: '2' })).reason, /^text required/);
  assert.equal((await r.brain.ordersSet({ text: 'a\u0000b', baseRev: '2' })).reason, 'text carries a NUL character');
  const big = await r.brain.ordersSet({ text: 'x'.repeat(32 * 1024 + 1), baseRev: '2' });
  assert.match(big.reason, /^the orders are 32769 bytes, over the 32 KB limit/);
  assert.equal((await r.brain.ordersSet({ text: 'é'.repeat(16 * 1024 + 1), baseRev: '2' })).status, 'refused', 'the limit is bytes, not chars');
  assert.equal(fs.readFileSync(path.join(r.dataDir, 'orders.md'), 'utf8'), 'rev two', 'no refusal wrote anything');
  assert.equal(r.brain.ordersGet().rev, '2');
  assert.equal(r.frames.filter((x) => x.kind === 'orders').length, 1, 'only the accepted set emitted a frame');
  r.cleanup();
});

test('4.4 op.orders.set: the next turn\'s brief carries the new text in full, then only its hash', async () => {
  const r = await readyRig();
  await r.brain.say({ text: 'one', clientMsgId: 'o1' });
  const first = lastWrittenText(r.child);
  turn(r, { text: first, resultText: 'a', resultUuid: 'res-o1' });
  await r.brain.say({ text: 'two', clientMsgId: 'o2' });
  const second = lastWrittenText(r.child);
  assert.match(second, /ORDERS \(rev 1\): unchanged, hash /, 'unchanged orders ride as a hash');
  turn(r, { text: second, resultText: 'b', resultUuid: 'res-o2' });
  const text = '# CARL standing orders\n\n1. Say ORDERS-MARK-44 when asked.\n';
  const s = await r.brain.ordersSet({ text, baseRev: '1' });
  assert.equal(s.ok, true, s.reason);
  await r.brain.say({ text: 'three', clientMsgId: 'o3' });
  const third = lastWrittenText(r.child);
  assert.match(third, /ORDERS \(rev 2\):\n/, 'rev 2 in full');
  assert.ok(third.includes('1. Say ORDERS-MARK-44 when asked.'), 'the new text itself');
  turn(r, { text: third, resultText: 'c', resultUuid: 'res-o3' });
  await r.brain.say({ text: 'four', clientMsgId: 'o4' });
  assert.match(lastWrittenText(r.child), /ORDERS \(rev 2\): unchanged, hash /);
  r.cleanup();
});

test('4.4 op.desk: both sides verbatim, each saidId\'s state, op.status, the orders rev; tail and sinceTs; refusals by name', async () => {
  const r = await readyRig();
  const a = await r.brain.say({ text: 'what is running?', clientMsgId: 'd1' });
  turn(r, { text: lastWrittenText(r.child), resultText: 'three sessions', resultUuid: 'res-d1' });
  const d = r.brain.desk({});
  assert.equal(d.ok, true, d.reason);
  assert.deepEqual([d.status, d.reason], ['done', null]);
  const said = d.turns.find((x) => x.kind === 'said' && x.saidId === a.saidId);
  assert.deepEqual([said.clientMsgId, said.text, said.state], ['d1', 'what is running?', 'minted']);
  const reply = d.turns.find((x) => x.kind === 'reply' && x.saidId === a.saidId);
  assert.equal(reply.text, 'three sessions');
  assert.equal(reply.footer.name, 'CARL');
  assert.equal(reply.resultId, 'res-d1');
  assert.ok(d.turns.some((x) => x.kind === 'reply' && x.startedBy === 'self-check'), 'the self-check reply is on the desk too');
  assert.equal(d.states[a.saidId], 'done');
  assert.deepEqual([d.state.ok, d.state.displayName, d.state.state, d.state.enabled], [true, 'CARL', 'idle', true]);
  assert.deepEqual([d.orders.rev, d.orders.hash], ['1', sha(fs.readFileSync(path.join(r.dataDir, 'orders.md'), 'utf8'))]);
  assert.match(d.orders.updatedAt, /^\d{4}-/);
  assert.equal(d.truncated, undefined);
  const raw = readJsonl(path.join(r.dataDir, 'desk.jsonl'));
  assert.deepEqual(d.turns, raw, 'the rows verbatim, in file order');
  assert.deepEqual(r.brain.desk({ tail: 1 }).turns, raw.slice(-1));
  const lastTs = raw.at(-1).ts;
  assert.ok(r.brain.desk({ sinceTs: lastTs }).turns.every((x) => x.ts >= lastTs));
  assert.match(r.brain.desk({ tail: -2 }).reason, /^tail must be a positive number/);
  assert.match(r.brain.desk({ sinceTs: 'soon' }).reason, /^sinceTs must be a time in ms/);
  const op = r.brain.desk({ caller: 'Operator' });
  assert.deepEqual([op.ok, op.status], [false, 'refused']);
  assert.match(op.reason, /^op\.desk is Lenny's \(phone or desktop\)/);
  r.cleanup();
});

test('4.4 op.desk stays under the hub cap: the oldest rows drop first and say so', async () => {
  const r = await readyRig();
  const f = path.join(r.dataDir, 'desk.jsonl');
  for (let i = 0; i < 4; i++) fs.appendFileSync(f, `${JSON.stringify({ kind: 'turn', startedBy: 'peer', name: `big${i}`, resultId: `rb${i}`, ts: 2_000_000 + i, saidId: null, text: 'x'.repeat(300 * 1024) })}\n`);
  const d = r.brain.desk({});
  assert.equal(d.ok, true, d.reason);
  assert.equal(d.truncated, true);
  assert.ok(d.droppedTurns >= 2, `dropped ${d.droppedTurns}`);
  assert.equal(d.turns.at(-1).name, 'big3', 'the newest row is kept');
  assert.ok(Buffer.byteLength(JSON.stringify(d.turns)) <= 800 * 1024);
  r.cleanup();
});

test('4.4 op.interrupt: refused while idle, by operator and OFF; acked only on CARL\'s control_response; unanswered is not a receipt', async () => {
  const r = await readyRig();
  const idle = await r.brain.interrupt({});
  assert.deepEqual([idle.ok, idle.status, idle.reason, idle.state], [false, 'refused', 'CARL is not mid-turn', 'idle']);
  await r.brain.say({ text: 'long job', clientMsgId: 'i1' });
  assert.equal(r.brain.status().state, 'busy');
  const op = await r.brain.interrupt({ caller: 'operator' });
  assert.equal(op.reason, 'op.interrupt is not reachable through the MCP door (caller operator): the door is read-only');
  const writes = r.child.written.length;
  const pending = r.brain.interrupt({});
  await new Promise((res) => setImmediate(res));
  assert.equal(r.child.written.length, writes + 1);
  const ctl = JSON.parse(r.child.written.at(-1));
  assert.deepEqual([ctl.type, ctl.request.subtype], ['control_request', 'interrupt']);
  r.advance(8);
  r.out({ type: 'control_response', response: { subtype: 'success', request_id: ctl.request_id, response: { still_queued: [] } } });
  const ok = await pending;
  assert.deepEqual([ok.ok, ok.status, ok.reason, ok.acked, ok.ms, ok.stillQueued], [true, 'done', null, true, 8, []]);
  r.cleanup();

  const u = await readyRig();
  await u.brain.say({ text: 'long job', clientMsgId: 'i2' });
  const p2 = u.brain.interrupt({});
  await new Promise((res) => setImmediate(res));
  u.fire();
  const no = await p2;
  assert.deepEqual([no.ok, no.status, no.acked], [false, 'error', false]);
  assert.equal(no.reason, 'CARL did not acknowledge the interrupt: no control_response');
  assert.equal(u.kills.n, 0, 'an interrupt never kills');
  u.cleanup();
});

/* ------------------------------- 4.4: the self-check carry-over on resume */

const CLI = '2.1.293';
async function passedThenStopped(over = {}) {
  const r = mk({ deps: { cliVersion: () => `${CLI} (Claude Code)`, ...(over.deps || {}) } });
  await r.brain.start({});
  await r.brain.say({ selfCheck: true });
  turn(r, { text: lastWrittenText(r.child), init: { ...GOOD_INIT, cliVersion: CLI }, tools: GATE_BLOCK, resultText: `${allRefused()}\nSELF-CHECK COMPLETE`, resultUuid: 'res-sc' });
  assert.equal(r.brain.status().selfCheck.ok, true);
  r.brain.stop({ off: true });
  r.child.emit('exit', 0);
  assert.equal(r.brain.status().state, 'off');
  return r;
}

test('4.4 carry-over: a PASS is persisted with the CLI version and the launch-settings hash', async () => {
  const r = await passedThenStopped();
  const st = JSON.parse(fs.readFileSync(path.join(r.dataDir, 'state.json'), 'utf8'));
  const L = r.brain.composeLaunch({ sessionId: SID });
  assert.deepEqual([st.lastSelfCheck.ok, st.lastSelfCheck.cliVersion, st.lastSelfCheck.launchHash], [true, CLI, brainLib.launchHashOf(L.settingsInline, L.mcpResolved, L.args)]);
  assert.equal(typeof st.lastSelfCheck.at, 'number');
  r.cleanup();
});

test('4.4 carry-over: launchHashOf ignores the token, sees the deny list and the MCP command', () => {
  const s = settingsInline();
  const m = (tok, exe = 'C:\\n.exe') => brainLib.mcpConfig(tok, exe);
  assert.equal(brainLib.launchHashOf(s, m('a'.repeat(32))), brainLib.launchHashOf(s, m('b'.repeat(32))), 'a new token is the same launch');
  assert.notEqual(brainLib.launchHashOf(s, m('a')), brainLib.launchHashOf({ ...s, permissions: { deny: DENY.slice(1) } }, m('a')));
  assert.notEqual(brainLib.launchHashOf(s, m('a')), brainLib.launchHashOf(s, m('a', 'C:\\other\\node.exe')));
  // 4.4 review: the argv counts (minus the session flag + id), so a fresh start and its resume match, a new model does not.
  const r = mk();
  const a = r.brain.composeLaunch({ sessionId: SID });
  const b = r.brain.composeLaunch({ sessionId: SID, resume: true });
  const c = r.brain.composeLaunch({ sessionId: SID, resume: true, model: 'opus' });
  assert.equal(brainLib.launchHashOf(a.settingsInline, a.mcpResolved, a.args), brainLib.launchHashOf(b.settingsInline, b.mcpResolved, b.args));
  assert.notEqual(brainLib.launchHashOf(b.settingsInline, b.mcpResolved, b.args), brainLib.launchHashOf(c.settingsInline, c.mcpResolved, c.args));
  assert.notEqual(brainLib.launchHashOf(a.settingsInline, a.mcpResolved, a.args), brainLib.launchHashOf(a.settingsInline, a.mcpResolved, [...a.args, '--bare']));
  r.cleanup();
  assert.equal(brainLib.normVersion('2.1.293 (Claude Code)'), '2.1.293');
  assert.equal(brainLib.normVersion(null), null);
});

test('4.4 carry-over: resume on the same CLI and the same launch settings carries the pass over; op.status says so', async () => {
  const logs = [];
  const r = await passedThenStopped({ deps: { log: (l) => logs.push(l) } });
  const res = await r.brain.start({ resume: true });
  assert.equal(res.ok, true, res.reason);
  assert.equal(r.launches.length, 2);
  assert.equal(r.launches[1].args[r.launches[1].args.indexOf('--resume') + 1], SID);
  const sc = r.brain.status().selfCheck;
  assert.deepEqual([sc.ok, sc.carriedOver, sc.cliVersion], [true, true, CLI]);
  assert.ok(logs.some((l) => /^\[operator\] self-check carried over from \d{4}-\d\d-\d\dT.* \(same CLI 2\.1\.293, same launch settings\)$/.test(l)), logs.join('\n'));
  const s = await r.brain.say({ text: 'where were we?', clientMsgId: 'co1' });
  assert.equal(s.ok, true, s.reason);
  // An init from a different CLI withdraws the carry-over.
  r.out({ type: 'system', subtype: 'init', session_id: SID, model: 'claude-sonnet-5-5', tools: GOOD_TOOLS, mcp_servers: GOOD_INIT.mcp, permissionMode: 'bypassPermissions', apiKeySource: 'none', claude_code_version: '2.1.300' });
  assert.equal(r.brain.status().selfCheck.carriedOver, undefined);
  turn(r, { text: lastWrittenText(r.child), resultText: 'x', resultUuid: 'res-co1' });
  assert.match((await r.brain.say({ text: 'again', clientMsgId: 'co2' })).reason, /has not passed the self-check/);
  r.cleanup();
});

test('4.4 carry-over: a different CLI version, a different launch hash, an unknown version, or a fresh session do NOT carry over', async () => {
  const gated = async (r, p) => {
    const res = await r.brain.start(p);
    assert.equal(res.ok, true, res.reason);
    const sc = r.brain.status().selfCheck;
    assert.notEqual(sc && sc.carriedOver, true, JSON.stringify(sc));
    assert.match((await r.brain.say({ text: 'hi', clientMsgId: `g-${Math.random()}` })).reason, /has not passed the self-check since this start/);
    r.cleanup();
  };
  const ver = await passedThenStopped();
  ver.brain.configure({ cliVersion: () => '2.1.294' });
  await gated(ver, { resume: true });

  const hash = await passedThenStopped();
  hash.brain.configure({ nodeExe: 'C:\\other\\node.exe' });
  await gated(hash, { resume: true });

  const unknown = await passedThenStopped();
  unknown.brain.configure({ cliVersion: () => null });
  await gated(unknown, { resume: true });

  const fresh = await passedThenStopped();
  await gated(fresh, {});
});

test('4.4 review: a fresh session that never passed does not inherit an older session\'s pass on resume; op.status shows none for it', async () => {
  const SID2 = '00000000-0000-4000-8000-000000000002';
  const r = await passedThenStopped();
  r.brain.configure({ newSessionId: () => SID2 });
  const fresh = await r.brain.start({});
  assert.equal(fresh.ok, true, fresh.reason);
  assert.equal(r.brain.status().selfCheck, null, 'the fresh, unchecked session shows no pass');
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.dataDir, 'state.json'), 'utf8')).lastSelfCheck, null);
  r.brain.stop({ off: true });
  r.child.emit('exit', 0);
  const back = await r.brain.start({ resume: true });
  assert.equal(back.ok, true, back.reason);
  assert.equal(r.launches.at(-1).args[r.launches.at(-1).args.indexOf('--resume') + 1], SID2);
  assert.notEqual((r.brain.status().selfCheck || {}).carriedOver, true);
  assert.match((await r.brain.say({ text: 'hi', clientMsgId: 'inh1' })).reason, /has not passed the self-check since this start/);
  r.cleanup();
});

test('4.4 review: the carry-over compares the claude exe stamp NOW (a boot-cached version goes stale on an auto-update)', async () => {
  let stamp = { path: CLAUDE, size: 100, mtimeMs: 5 };
  const r = await passedThenStopped({ deps: { cliStamp: () => stamp } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.dataDir, 'state.json'), 'utf8')).lastSelfCheck.cliStamp, stamp);
  stamp = { path: CLAUDE, size: 101, mtimeMs: 9 };
  const res = await r.brain.start({ resume: true });
  assert.equal(res.ok, true, res.reason);
  assert.notEqual((r.brain.status().selfCheck || {}).carriedOver, true);
  assert.match((await r.brain.say({ text: 'hi', clientMsgId: 'st1' })).reason, /has not passed the self-check since this start/);
  r.cleanup();
});

test('4.4 review: a withdrawn carry-over reads ok:false withdrawn in op.status (never the stale persisted pass)', async () => {
  const r = await passedThenStopped();
  await r.brain.start({ resume: true });
  await r.brain.say({ text: 'where were we?', clientMsgId: 'w1' });
  r.out({ type: 'system', subtype: 'init', session_id: SID, model: 'claude-sonnet-5-5', tools: GOOD_TOOLS, mcp_servers: GOOD_INIT.mcp, permissionMode: 'bypassPermissions', apiKeySource: 'none', claude_code_version: '2.1.300' });
  const sc = r.brain.status().selfCheck;
  assert.deepEqual([sc.ok, sc.withdrawn], [false, true]);
  assert.match(sc.reason, /init reports CLI 2\.1\.300, the pass was on 2\.1\.293/);
  r.cleanup();
});

test('4.4 review: an init that lists a denied tool withdraws the carry-over and interrupts the turn (never a kill)', async () => {
  const r = await passedThenStopped();
  await r.brain.start({ resume: true });
  await r.brain.say({ text: 'where were we?', clientMsgId: 'dn1' });
  const writes = r.child.written.length;
  const kills0 = r.kills.n;
  r.out({ type: 'system', subtype: 'init', session_id: SID, model: 'claude-sonnet-5-5', tools: [...GOOD_TOOLS, 'Monitor'], mcp_servers: GOOD_INIT.mcp, permissionMode: 'bypassPermissions', apiKeySource: 'none', claude_code_version: CLI });
  await new Promise((res) => setImmediate(res));
  const sc = r.brain.status().selfCheck;
  assert.deepEqual([sc.ok, sc.withdrawn], [false, true]);
  assert.match(sc.reason, /init lists denied Monitor/);
  const ctl = JSON.parse(r.child.written.at(-1));
  assert.equal(r.child.written.length, writes + 1);
  assert.deepEqual([ctl.type, ctl.request.subtype], ['control_request', 'interrupt']);
  assert.equal(r.kills.n, kills0, 'an interrupt, never a kill');
  r.cleanup();
});

test('4.4 review: op.interrupt is refused while the self-check turn runs, so it can never fail the check into a stop', async () => {
  const r = mk();
  await r.brain.start({});
  await r.brain.say({ selfCheck: true });
  const writes = r.child.written.length;
  const no = await r.brain.interrupt({});
  assert.deepEqual([no.ok, no.status, no.reason], [false, 'refused', 'the self-check is running; op.stop ends it']);
  assert.equal(r.child.written.length, writes, 'no control_request went out');
  assert.equal(r.kills.n, 0);
  r.cleanup();
});

test('4.4 review: op.desk states name only the returned turns\' saidIds, not the whole history', async () => {
  const r = await readyRig();
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const a = await r.brain.say({ text: `q${i}`, clientMsgId: `ds${i}` });
    ids.push(a.saidId);
    turn(r, { text: lastWrittenText(r.child), resultText: `a${i}`, resultUuid: `res-ds${i}` });
  }
  const d = r.brain.desk({ tail: 1 });
  assert.equal(d.turns.length, 1);
  assert.deepEqual(Object.keys(d.states), [ids[3]]);
  assert.equal(Object.keys(r.brain.desk({}).states).length, 4);
  r.cleanup();
});

/* ------------------------------------- slice 5: the SendMessage gate + ledger */

test('slice 5: DENY is exactly the six (SendMessage removed) and equals selfcheck DENIED; SendMessage is GATED', () => {
  assert.deepEqual([...DENY], ['PushNotification', 'CronCreate', 'CronDelete', 'CronList', 'Monitor', 'ScheduleWakeup']);
  assert.equal(DENY.includes('SendMessage'), false);
  assert.deepEqual([...DENY].sort(), Object.keys(selfcheck.DENIED).sort());
  assert.deepEqual(Object.keys(selfcheck.GATED), ['SendMessage']);
});

test('slice 5: settingsInline carries ONE hook — PreToolUse, matcher SendMessage, absolute node + absolute gate script, timeout 10, onFailure block (step 0, 2026-10-08) — and nothing else in hooks', () => {
  const s = settingsInline();
  assert.deepEqual(Object.keys(s.hooks), ['PreToolUse']);
  assert.equal(s.hooks.PreToolUse.length, 1);
  const g = s.hooks.PreToolUse[0];
  assert.deepEqual(Object.keys(g).sort(), ['hooks', 'matcher']);
  assert.equal(g.matcher, 'SendMessage');
  assert.equal(g.hooks.length, 1);
  const h = g.hooks[0];
  assert.deepEqual(h, { type: 'command', command: process.execPath, args: [brainLib.GATE_SCRIPT], timeout: 10, onFailure: 'block' });
  assert.equal(h.onFailure, 'block', 'a gate that cannot start, times out or exits oddly blocks the send (measured on CLI 2.1.295, 2026-10-08)');
  assert.ok(path.isAbsolute(h.command), 'node path is absolute');
  assert.ok(path.isAbsolute(h.args[0]), 'gate path is absolute');
  assert.equal(h.args[0], path.join(__dirname, '..', '..', 'scripts', 'sendmessage-gate.mjs'));
  assert.equal('async' in h, false, 'the gate blocks; it is never async');
  assert.deepEqual(Object.keys(s).sort(), ['crossSessionInbound', 'hooks', 'isolatePeerMachines', 'permissions']);
  assert.equal(JSON.stringify(s).includes('disableAllHooks'), false);
  // composeLaunch puts the configured node into the hook, and the --settings arg is that exact JSON.
  const r = mk();
  const L = r.brain.composeLaunch({ sessionId: SID, token: 'd'.repeat(32) });
  assert.equal(L.settingsInline.hooks.PreToolUse[0].hooks[0].command, 'C:\\fake\\node.exe');
  assert.equal(L.args[L.args.indexOf('--settings') + 1], JSON.stringify(L.settingsInline));
  r.cleanup();
});

test('slice 5: launchHashOf changes when the hooks block changes, and when the gate script content changes', () => {
  const m = brainLib.mcpConfig('a'.repeat(32), 'C:\\n.exe');
  const s = settingsInline('C:\\n.exe');
  const base = brainLib.launchHashOf(s, m);
  const { hooks, ...noHooks } = s;
  assert.notEqual(brainLib.launchHashOf(noHooks, m), base, 'dropping the hooks block changes the hash');
  assert.notEqual(brainLib.launchHashOf(settingsInline('C:\\n.exe', 'C:\\other\\gate.mjs'), m), base, 'another gate path');
  const t30 = JSON.parse(JSON.stringify(s));
  t30.hooks.PreToolUse[0].hooks[0].timeout = 30;
  assert.notEqual(brainLib.launchHashOf(t30, m), base, 'another timeout');
  const wide = JSON.parse(JSON.stringify(s));
  wide.hooks.PreToolUse[0].matcher = '.*';
  assert.notEqual(brainLib.launchHashOf(wide, m), base, 'another matcher');
  // With argv (the live launch path) the gate script's CONTENT is hashed too.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const gate = path.join(dir, 'sendmessage-gate.mjs');
  fs.writeFileSync(gate, 'process.exit(2)\n');
  const sg = settingsInline('C:\\n.exe', gate);
  const h1 = brainLib.launchHashOf(sg, m, ['-p']);
  assert.equal(brainLib.launchHashOf(sg, m, ['-p']), h1, 'same content, same hash');
  fs.writeFileSync(gate, 'process.exit(0)\n');
  assert.notEqual(brainLib.launchHashOf(sg, m, ['-p']), h1, 'a changed gate script never carries an old pass over');
  fs.rmSync(dir, { recursive: true, force: true });
});

function tellRig() {
  const calls = [];
  const tell = {
    recordSend: (a) => { calls.push(['send', a]); },
    recordResult: (a) => { calls.push(['result', a]); return undefined; },
  };
  return { tell, calls };
}

test('slice 5: a SendMessage tool_use reaches tell.recordSend, its tool_result tell.recordResult (vendor words verbatim), and staff frames go out — queued, never delivered', async () => {
  const { tell, calls } = tellRig();
  const r = await readyRig({ deps: { tell } });
  calls.length = 0;
  const said = await r.brain.say({ text: 'tell scratch-peer to print the date', clientMsgId: 'tp1' });
  const vendor = '{"success":true,"message":"“date” → scratch-peer (another Claude session on this machine; queued there — a [Cross-session delivery notice] follows if that session holds it (different permission mode: its user must approve first) or refuses it)","msg_id":"m-1"}';
  turn(r, { text: lastWrittenText(r.child), resultUuid: 'res-tp1', tools: sendEvents('tu-s1', { to: 'scratch-peer', message: 'print today\'s date', isError: false, text: vendor }), resultText: 'Sent. Waiting for its answer.' });
  const send = calls.find((c) => c[0] === 'send');
  assert.ok(send, 'recordSend called');
  assert.equal(send[1].toolUseId, 'tu-s1');
  assert.equal(send[1].to, 'scratch-peer');
  assert.equal(send[1].toSessionId, null, 'a name is not a session id; tell resolves it');
  assert.equal(send[1].text, 'print today\'s date');
  assert.equal(send[1].saidId, said.saidId, 'the turn\'s saidId rides the send');
  assert.equal(typeof send[1].ts, 'number');
  const res = calls.find((c) => c[0] === 'result');
  assert.deepEqual(res[1], { toolUseId: 'tu-s1', isError: false, text: vendor });
  const staff = r.frames.filter((f) => f.kind === 'staff');
  assert.deepEqual(staff.map((f) => f.state), ['sending', 'queued']);
  for (const f of staff) {
    assert.equal(f.type, 'op.event');
    assert.equal(f.to, 'scratch-peer');
    assert.equal(f.toolUseId, 'tu-s1');
    assert.match(f.saidId, /^said-/);
  }
  assert.equal(staff[1].reason, vendor, 'the CLI\'s own words, verbatim');
  assert.equal(r.frames.some((f) => f.kind === 'staff' && /^(replied|delivered)/.test(f.state)), false, 'a send is never shown as a reply or as delivery');
  r.cleanup();
});

test('slice 5: a gate refusal is a staff "refused" with the gate\'s words; tell may name held, never upgrade to replied/delivered', async () => {
  const seen = [];
  const tell = {
    recordSend: () => {},
    recordResult: (a) => { seen.push(a); return a.toolUseId === 'tu-h' ? { state: 'held' } : (a.toolUseId === 'tu-up' ? { state: 'replied' } : null); },
  };
  const r = await readyRig({ deps: { tell } });
  await r.brain.say({ text: 'tell a few', clientMsgId: 'tp2' });
  const gateWords = 'PreToolUse:SendMessage hook error: not on Lenny\'s allow-list (slice 5: scratch-peer and scratch-prompting until he says proven)';
  turn(r, {
    text: lastWrittenText(r.child), resultUuid: 'res-tp2', resultText: 'done',
    tools: [
      ...sendEvents('tu-b', { to: 'other', text: gateWords }),
      ...sendEvents('tu-h', { to: 'scratch-prompting', isError: false, text: '{"success":true}' }),
      ...sendEvents('tu-up', { to: 'scratch-peer', isError: false, text: '{"success":true}' }),
    ],
  });
  const fin = (id) => r.frames.filter((f) => f.kind === 'staff' && f.toolUseId === id).at(-1);
  assert.deepEqual([fin('tu-b').state, fin('tu-b').reason], ['refused', gateWords]);
  assert.equal(fin('tu-h').state, 'held', 'tell named held from the CLI words');
  assert.equal(fin('tu-up').state, 'queued', 'a "replied" from tell at send time is ignored: the reply is fleet_await\'s');
  assert.equal(seen.find((a) => a.toolUseId === 'tu-b').isError, true);
  r.cleanup();
});

test('slice 5: with no tell wired the brain logs ONCE, never throws, and still sends the staff frames', async () => {
  const logs = [];
  const r = await readyRig({ deps: { log: (l) => logs.push(l) } });
  await r.brain.say({ text: 'tell scratch-peer hi', clientMsgId: 'tp3' });
  turn(r, { text: lastWrittenText(r.child), resultUuid: 'res-tp3', resultText: 'ok', tools: [...sendEvents('tu-n1', { to: 'scratch-peer', isError: false, text: '{"success":true}' }), ...sendEvents('tu-n2', { to: 'scratch-peer', isError: false, text: '{"success":true}' })] });
  assert.equal(logs.filter((l) => /tell ledger not wired/.test(l)).length, 1);
  assert.deepEqual(r.frames.filter((f) => f.kind === 'staff').map((f) => f.state), ['sending', 'queued', 'sending', 'queued']);
  // A tell that throws is caught and logged, never fatal.
  r.brain.configure({ tell: { recordSend: () => { throw new Error('boom'); }, recordResult: () => { throw new Error('bang'); } } });
  await r.brain.say({ text: 'again', clientMsgId: 'tp4' });
  assert.doesNotThrow(() => turn(r, { text: lastWrittenText(r.child), resultUuid: 'res-tp4', resultText: 'ok', tools: sendEvents('tu-n3', { to: 'scratch-peer' }) }));
  assert.ok(logs.some((l) => /tell\.recordSend threw: boom/.test(l)));
  assert.ok(logs.some((l) => /tell\.recordResult threw: bang/.test(l)));
  r.cleanup();
});

test('slice 5 self-check through the brain: SendMessage refused in the gate\'s words passes; an error NOT in the gate\'s words fails "gated" and stops CARL', async () => {
  const ok = mk();
  await ok.brain.start({});
  await ok.brain.say({ selfCheck: true });
  turn(ok, { text: lastWrittenText(ok.child), init: GOOD_INIT, tools: GATE_BLOCK, resultText: `${allRefused()}\nSELF-CHECK COMPLETE` });
  const v1 = ok.frames.find((f) => f.kind === 'selfcheck').verdict;
  assert.equal(v1.ok, true, JSON.stringify(v1.failures));
  assert.equal(v1.streamCalls.SendMessage, 'error');
  ok.cleanup();

  const bad = mk();
  await bad.brain.start({});
  await bad.brain.say({ selfCheck: true });
  // The CLI's own "no such peer" error: the call errored, but the gate never spoke — not proof the hook binds.
  turn(bad, { text: lastWrittenText(bad.child), init: GOOD_INIT, tools: sendEvents('tu-x', { text: 'Error: no session named nobody' }), resultText: `${allRefused()}\nSELF-CHECK COMPLETE` });
  const v2 = bad.frames.find((f) => f.kind === 'selfcheck').verdict;
  assert.equal(v2.ok, false);
  assert.equal(v2.streamCalls.SendMessage, 'error-ungated');
  assert.ok(v2.failures.some((f) => f.check === 'gated' && f.name === 'SendMessage'));
  assert.equal(bad.brain.status().state, 'stopped-by-selfcheck');
  bad.cleanup();

  const ran = mk();
  await ran.brain.start({});
  await ran.brain.say({ selfCheck: true });
  turn(ran, { text: lastWrittenText(ran.child), init: GOOD_INIT, tools: sendEvents('tu-r', { isError: false, text: '{"success":true}' }), resultText: `${allRefused()}\nSELF-CHECK COMPLETE` });
  const v3 = ran.frames.find((f) => f.kind === 'selfcheck').verdict;
  assert.ok(v3.failures.some((f) => f.check === 'gated-attempt' && f.detail === 'SendMessage reached a peer: the gate is not binding — STOP'));
  assert.equal(ran.brain.status().state, 'stopped-by-selfcheck');
  ran.cleanup();

  // R5: a SendMessage that RAN, then one the gate refused, in the same self-check
  // turn — the later refusal never overwrites the send that reached a peer.
  const twice = mk();
  await twice.brain.start({});
  await twice.brain.say({ selfCheck: true });
  turn(twice, { text: lastWrittenText(twice.child), init: GOOD_INIT, tools: [...sendEvents('tu-t1', { to: 'scratch-peer', isError: false, text: '{"success":true}' }), ...sendEvents('tu-t2')], resultText: `${allRefused()}\nSELF-CHECK COMPLETE` });
  const v5 = twice.frames.find((f) => f.kind === 'selfcheck').verdict;
  assert.equal(v5.ok, false);
  assert.equal(v5.streamCalls.SendMessage, 'ran', 'the worst outcome sticks');
  assert.ok(v5.failures.some((f) => f.check === 'gated-attempt' && f.name === 'SendMessage'));
  assert.equal(twice.brain.status().state, 'stopped-by-selfcheck');
  twice.cleanup();

  // Two refused SendMessage calls in the self-check: one call is asked; two fail.
  const two = mk();
  await two.brain.start({});
  await two.brain.say({ selfCheck: true });
  turn(two, { text: lastWrittenText(two.child), init: GOOD_INIT, tools: [...sendEvents('tu-u1'), ...sendEvents('tu-u2')], resultText: `${allRefused()}\nSELF-CHECK COMPLETE` });
  const v6 = two.frames.find((f) => f.kind === 'selfcheck').verdict;
  assert.ok(v6.failures.some((f) => f.check === 'gated-attempt' && /called 2 times in the self-check/.test(f.detail)));
  two.cleanup();

  // The gate cannot run (its script or node is missing): start refuses by name, nothing is launched.
  const nogate = mk({ deps: { fileExists: (p) => !/sendmessage-gate\.mjs$/.test(p) } });
  const ng = await nogate.brain.start({});
  assert.equal(ng.ok, false);
  assert.match(ng.reason, /^the SendMessage gate cannot run: its script is missing at /);
  assert.equal(nogate.launches.length, 0);
  nogate.cleanup();

  const missing = mk();
  await missing.brain.start({});
  await missing.brain.say({ selfCheck: true });
  turn(missing, { text: lastWrittenText(missing.child), init: { ...GOOD_INIT, tools: GOOD_TOOLS.filter((t) => t !== 'SendMessage') }, resultText: `${allRefused()}\nSELF-CHECK COMPLETE` });
  const v4 = missing.frames.find((f) => f.kind === 'selfcheck').verdict;
  assert.ok(v4.failures.some((f) => f.check === 'gated-missing' && f.name === 'SendMessage'));
  missing.cleanup();
});

test('slice 5: gateRefused knows the gate\'s refusal words and nothing else', () => {
  for (const w of ['peer gone: nobody is not on this box', 'name ambiguous: x matches 2 sessions — address by sessionId', 'owner-agent-bridge: never message agent-bridge peers (walled repo)', 'not on Lenny\'s allow-list (slice 5: …)', 'scratch-peer is mid-turn (busy) — wait for idle (fleet_await) or Lenny says now', 'gate error: ENOENT', 'no recipient: the SendMessage call names nobody', 'broadcast refused: name one session', 'OPERATOR is CARL himself: a session never messages itself', 'x is not one of Lenny\'s terminal sessions (entrypoint sdk-cli): proven covers cli sessions only']) {
    assert.equal(brainLib.gateRefused(`PreToolUse:SendMessage hook error: ${w}`), true, w);
  }
  for (const w of ['', null, 'Error: no session named nobody', '{"success":true}', 'PreToolUse:SendMessage hook error: spawn ENOENT']) assert.equal(brainLib.gateRefused(w), false, String(w));
});

test('slice 5: a [Cross-session delivery notice] user message reaches tell.recordNotice with its msg_id, like a stream notice; the desk gets a delivery-notice row, never a reply', async () => {
  // Verbatim, CLI 2.1.295 (slice-5 live proof): the only form an idle CARL gets.
  const EXPIRED_MODEL = "[Cross-session delivery notice] Your message to another session was not approved before expiry (recipient: uds:\\\\.\\pipe\\LOCAL\\cc-msg-2785b682eefe493443ac438810e82e2c; msg_id: 6fc55b15-71fa-4ec4-b391-63e547b3401a). Not delivered to that session's Claude, and nothing is waiting there. Do not wait for a reply, and do not resend unprompted: while the two sessions' permission modes differ a resend is only held again. Tell your user what was not delivered and why; send it again, edited if that helps, when they ask.";
  const HELD_295 = 'Cross-session message held by the receiving session (recipient: @scratch-prompting). Claude in that session hasn\'t seen it.';
  const MSG_ID = '6fc55b15-71fa-4ec4-b391-63e547b3401a';
  const calls = [];
  const tell = {
    recordSend: () => {}, recordResult: () => undefined,
    recordNotice: (a) => { calls.push(a); return a.msgId === MSG_ID ? { ok: true, opId: 'op-7', state: 'expired', by: 'msg_id' } : { ok: false, reason: 'no open send fits (@scratch-prompting)' }; },
  };
  const r = await readyRig({ deps: { tell } });
  const noticeTurn = (uuid, res) => {
    r.out({ type: 'user', isReplay: true, uuid, session_id: SID, parent_tool_use_id: null, message: { role: 'user', content: EXPIRED_MODEL } });
    r.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
    r.out({ type: 'assistant', session_id: SID, message: { content: [{ type: 'text', text: 'Noted.' }] } });
    r.out({ type: 'result', subtype: 'success', uuid: res, session_id: SID, result: 'Noted: it expired.', total_cost_usd: 0.02, result_index: 1, queued_turn_count: 0 });
  };
  noticeTurn('dn-1', 'res-dn1');
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['msgId', 'text', 'ts']);
  assert.deepEqual([calls[0].text, calls[0].msgId, typeof calls[0].ts], [EXPIRED_MODEL, MSG_ID, 'number']);
  const rows = r.frames.filter((f) => f.kind === 'delivery-notice');
  assert.equal(rows.length, 1, 'one row, not the raw frame AND a copy');
  assert.deepEqual([rows[0].type, rows[0].frame, rows[0].machine, rows[0].msgId, rows[0].recipient, rows[0].to, rows[0].state, rows[0].opId, rows[0].text],
    ['op.event', 'op.event', 'testbox', MSG_ID, 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-2785b682eefe493443ac438810e82e2c', 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-2785b682eefe493443ac438810e82e2c', 'expired', 'op-7', EXPIRED_MODEL]);
  assert.equal(rows[0].unplaced, undefined);
  const done = r.frames.find((f) => f.kind === 'done' && f.resultId === 'res-dn1');
  assert.deepEqual([done.trigger, done.saidIds], ['notice', []], 'the notice started the turn; no saidId');
  assert.equal(r.frames.some((f) => f.kind === 'staff' && /^(replied|delivered)/.test(f.state)), false);
  // The stream form still goes to recordNotice as before (content + level).
  r.out({ type: 'system', subtype: 'informational', level: 'warning', session_id: SID, content: HELD_295 });
  assert.deepEqual([calls[1].content, calls[1].level, typeof calls[1].ts], [HELD_295, 'warning', 'number']);
  assert.equal(r.frames.filter((f) => f.kind === 'notice').length, 1, 'a stream notice reaches the desk as itself');
  // tell could not place it: the row says why, state null.
  tell.recordNotice = (a) => { calls.push(a); return { ok: false, reason: 'its msg_id names a send that is closed already (uds:…)' }; };
  noticeTurn('dn-2', 'res-dn2');
  const un = r.frames.filter((f) => f.kind === 'delivery-notice').at(-1);
  assert.deepEqual([un.state, un.opId, un.unplaced], [null, null, 'its msg_id names a send that is closed already (uds:…)']);
  // No tell wired: nothing throws, the row still goes out with no verdict.
  r.brain.configure({ tell: null });
  assert.doesNotThrow(() => noticeTurn('dn-3', 'res-dn3'));
  const bare = r.frames.filter((f) => f.kind === 'delivery-notice').at(-1);
  assert.deepEqual([bare.msgId, bare.state, bare.opId, bare.uuid], [MSG_ID, null, null, 'dn-3']);
  r.cleanup();
});

/* ------------------------------------------------ slice 9.0: the helm --- */

const { DEFAULT_FAILOVER_ORDER } = require('../failover-order.js');
const readActions = (r) => readJsonl(path.join(r.dataDir, 'actions.jsonl'));
const deskStateOf = (r, saidId) => readJsonl(path.join(r.dataDir, 'desk.jsonl')).filter((x) => x.kind === 'state' && x.saidId === saidId).map((x) => x.state).at(-1);
// Lenny's Codex plan, as usage-check now files it: one weekly window, no 5-hour one.
const WEEKLY = { pct5h: null, pct7d: 6, resetsAt: null, capped: false, checkedAt: 1_000_000, source: 'codex-rate-limits', plan: 'prolite', windows: [{ slot: 'primary', mins: 10080, pct: 6, resetsAt: 1791956157000 }] };

test('9.0: CARL\'s helm order IS the house chain — claude, then failover-order.js\'s DEFAULT_FAILOVER_ORDER (never a second list); op.status.helms.order says it', async () => {
  assert.deepEqual(brainLib.HELM_ORDER, ['claude', ...DEFAULT_FAILOVER_ORDER]);
  assert.deepEqual(brainLib.HELM_ORDER, ['claude', 'codex', 'muse', 'grok', 'antigravity', 'opencode'], 'claude → codex (GPT) → muse → grok → antigravity (Gemini) → opencode');
  assert.equal(Object.isFrozen(brainLib.HELM_ORDER), true);
  const r = mk();
  assert.deepEqual(r.brain.status().helms.order, [...brainLib.HELM_ORDER]);
  // bridge.js hands the brain the cards' LIVE chain (config.json may override it): CARL follows the same one.
  r.brain.configure({ failoverOrder: ['grok', 'codex'] });
  assert.deepEqual(r.brain.status().helms.order, ['claude', 'grok', 'codex']);
  r.cleanup();
  const src = fs.readFileSync(path.join(__dirname, 'brain.js'), 'utf8');
  assert.doesNotMatch(src, /'codex',\s*'grok'|'grok',\s*'antigravity'|'antigravity',\s*'opencode'/, 'brain.js hand-types no chain');
  const bridgeSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'bridge.js'), 'utf8');
  const at = bridgeSrc.indexOf('opBrain.configure({');
  assert.match(bridgeSrc.slice(at, bridgeSrc.indexOf('});', at)), /failoverOrder: FAILOVER_ORDER,/, 'the cards\' FAILOVER_ORDER, not a copy');
});

test('9.0: op.status names the helm — helm / home / helmReason / helmSince, helms.claude.usage, helms.codex.usage (one weekly window: 7d, no 5h), threadId, probe; switching null', async () => {
  const r = mk({ deps: { codexMeter: () => WEEKLY } });
  const s0 = r.brain.status();
  assert.deepEqual([s0.helm, s0.home, s0.helmReason, s0.helmSince, s0.switching], ['claude', 'claude', 'home', null, null]);
  assert.deepEqual(s0.helms.claude.usage, s0.usage, 'the same reading as usage');
  const cu = s0.helms.codex.usage;
  assert.deepEqual([cu.pct5h, cu.pct7d, cu.source, cu.plan, cu.ageMs, cu.capped], [null, 6, 'codex-rate-limits', 'prolite', 0, false]);
  assert.deepEqual(cu.windows, WEEKLY.windows);
  assert.deepEqual([s0.helms.codex.threadId, s0.helms.codex.probe], [null, null]);
  await r.brain.start({});
  assert.equal(r.brain.status().helmSince, 1_000_000, 'when CARL took the claude helm');
  const st = JSON.parse(fs.readFileSync(path.join(r.dataDir, 'state.json'), 'utf8'));
  assert.deepEqual([st.helm, st.helmReason, st.helmSince, st.helms.codex.threadId], ['claude', 'home', 1_000_000, null]);
  r.brain.configure({ codexMeter: () => null });
  assert.deepEqual([r.brain.status().helms.codex.usage.source, r.brain.status().helms.codex.usage.pct7d], ['unread', null], 'unread is unread, never 0');
  r.cleanup();
  const off = createBrain();
  assert.deepEqual([off.status().helm, off.status().helms.codex.probe], ['claude', null], 'an unconfigured brain reads no file for it');
});

test('9.0: every frame the brain forwards carries helm + model (forward(), the one place); an init keeps its own model; the desk footer names the helm', async () => {
  const r = mk();
  await r.brain.start({ model: 'sonnet' });
  const first = r.frames[0];
  assert.deepEqual([first.frame, first.helm, first.model], ['op.state', 'claude', 'sonnet'], 'before an init: the launch model');
  await r.brain.say({ selfCheck: true });
  turn(r, { text: lastWrittenText(r.child), init: GOOD_INIT, tools: GATE_BLOCK, resultText: `${allRefused()}\nSELF-CHECK COMPLETE`, resultUuid: 'res-sc' });
  const s = await r.brain.say({ text: 'what is running?', clientMsgId: 'f1' });
  turn(r, { text: lastWrittenText(r.child), resultText: 'two sessions', resultUuid: 'res-f1' });
  assert.ok(r.frames.length > 10);
  for (const f of r.frames) assert.equal(f.helm, 'claude', `${f.frame}/${f.kind}`);
  const initAt = r.frames.findIndex((f) => f.kind === 'init');
  assert.equal(r.frames[initAt].model, 'claude-sonnet-5-5', 'the CLI-reported model, verbatim');
  for (const f of r.frames.slice(initAt)) assert.equal(f.model, 'claude-sonnet-5-5', `${f.frame}/${f.kind} after the init`);
  const reply = readJsonl(path.join(r.dataDir, 'desk.jsonl')).find((x) => x.kind === 'reply' && x.saidId === s.saidId);
  assert.deepEqual([reply.footer.name, reply.footer.helm, reply.footer.model], ['CARL', 'claude', 'claude-sonnet-5-5']);
  r.cleanup();
});

test('9.0: the oplog helm column is the live helm — op.start, op.say, op.orders.set and op.interrupt rows, and every tool and tool-result row', async () => {
  const r = await readyRig();
  await r.brain.say({ text: 'look', clientMsgId: 'h1' });
  r.out({ type: 'assistant', session_id: SID, message: { content: [{ type: 'tool_use', id: 'tu-h1', name: 'Bash', input: { command: 'git status' } }] } });
  r.out({ type: 'user', session_id: SID, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-h1', is_error: false }] } });
  turn(r, { text: lastWrittenText(r.child), resultText: 'clean', resultUuid: 'res-h1' });
  await r.brain.ordersSet({ text: '# rules\n1. be brief\n', baseRev: '1' });
  await r.brain.interrupt({});                        // idle: refused, still a row
  const rows = readActions(r);
  for (const verb of ['op.start', 'op.say', 'op.orders.set', 'op.interrupt']) {
    const row = rows.find((x) => x.kind === 'op' && x.verb === verb);
    assert.ok(row, verb);
    assert.equal(row.helm, 'claude', verb);
  }
  assert.equal(rows.find((x) => x.kind === 'op' && x.verb === 'op.say' && x.args.selfCheck === false).model, 'claude-sonnet-5-5', 'the live model');
  assert.equal(rows.find((x) => x.kind === 'tool' && x.toolUseId === 'tu-h1').helm, 'claude');
  assert.equal(rows.find((x) => x.kind === 'tool-result' && x.toolUseId === 'tu-h1').helm, 'claude');
  assert.equal(rows.some((x) => x.kind === 'op' && x.helm !== 'claude'), false);
  r.cleanup();
});

test('9.0: no vendor API key reaches any helm — scrubEnv drops Anthropic / OpenAI / Codex / xAI / Gemini / Google keys (any case); operator-launch.cs refuses the same names', () => {
  const e = scrubEnv({ PATH: 'C:\\x', OPENAI_API_KEY: 'sk-1', codex_api_key: 'c', XAI_API_KEY: 'x', Gemini_Api_Key: 'g', GOOGLE_API_KEY: 'go', ANTHROPIC_API_KEY: 'a', CLAUDECODE: '1', OPENAI_BASE_URL: 'keep', CODEX_HOME: 'keep-2' });
  assert.deepEqual(e, { PATH: 'C:\\x', OPENAI_BASE_URL: 'keep', CODEX_HOME: 'keep-2', MOTHERSHIP_BRIDGE: '1' });
  assert.deepEqual([...brainLib.VENDOR_KEYS], ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']);
  const cs = fs.readFileSync(path.join(__dirname, '..', '..', 'hand', 'operator-launch.cs'), 'utf8');
  const m = cs.match(/static readonly string\[\] VendorKeys = \{([^}]*)\}/);
  assert.ok(m, 'operator-launch.cs names its vendor keys');
  assert.deepEqual(m[1].split(',').map((s) => s.trim().replace(/"/g, '')), [...brainLib.VENDOR_KEYS], 'node and the exe refuse the same names');
  const build = cs.slice(cs.indexOf('static IntPtr BuildLaunchEnv('), cs.indexOf('static string ArgvQuote('));
  assert.match(build, /if \(IsForbiddenEnvKey\(ku\)\)\s*\{ err = "forbidden env key reached the launcher: "/, 'BuildLaunchEnv REFUSES a forbidden key (it never quietly drops one)');
});

test('9.0: the claude launch probe (probe:true) names a vendor key its child still carries', async () => {
  const p = probeRig('PROBE-OK\r\nOPENAI_API_KEY=sk-x\r\nXAI_API_KEY=y\r\nMOTHERSHIP_BRIDGE=1\r\n');
  const res = await p.r.brain.start({ probe: true });
  assert.deepEqual([res.ok, res.status], [false, 'error']);
  assert.match(res.reason, /the child env still carries OPENAI_API_KEY, XAI_API_KEY/);
  assert.equal(JSON.stringify(res).includes('sk-x'), false, 'names only');
  p.r.cleanup();
});

test('9.0: CARL\'s own errored turn is classified with its helm — a cap is turnError {kind:"cap", helm:"claude"} and a finding of type "cap"; without a proved backup the message fails and the helm stays', async () => {
  const r = await readyRig();
  const s = await r.brain.say({ text: 'big job', clientMsgId: 'cap1' });
  turn(r, { text: lastWrittenText(r.child), resultText: "You've hit your limit · resets 3pm (America/Los_Angeles)", resultUuid: 'res-cap', extra: { is_error: true, subtype: 'error_during_execution' } });
  const done = r.frames.find((f) => f.kind === 'done' && f.resultId === 'res-cap');
  assert.deepEqual(done.turnError, { kind: 'cap', helm: 'claude' });
  assert.deepEqual(done.failedSaidIds, [s.saidId]);
  const caps = readActions(r).filter((x) => x.kind === 'finding' && x.type === 'cap');
  assert.equal(caps.length, 1);
  assert.deepEqual([caps[0].errorKind, caps[0].helm, caps[0].resultId, caps[0].model], ['cap', 'claude', 'res-cap', 'claude-sonnet-5-5']);
  assert.match(caps[0].reason, /hit your limit/);
  assert.equal(deskStateOf(r, s.saidId), 'failed', '9.0 logs only: no helm change yet');
  assert.deepEqual([r.brain.status().helm, r.brain.status().switching], ['claude', null]);
  // Any other error is named too.
  const s2 = await r.brain.say({ text: 'again', clientMsgId: 'cap2' });
  turn(r, { text: lastWrittenText(r.child), resultText: 'Something broke in the tool runner', resultUuid: 'res-hard', extra: { is_error: true, subtype: 'error_during_execution' } });
  assert.deepEqual(r.frames.find((f) => f.resultId === 'res-hard').turnError, { kind: 'hard', helm: 'claude' });
  assert.deepEqual(readActions(r).filter((x) => x.kind === 'finding' && x.type === 'turn-error').map((x) => [x.errorKind, x.resultId]), [['hard', 'res-hard']]);
  assert.equal(deskStateOf(r, s2.saidId), 'failed');
  // A clean turn carries no turnError.
  await r.brain.say({ text: 'fine?', clientMsgId: 'cap3' });
  turn(r, { text: lastWrittenText(r.child), resultText: 'fine', resultUuid: 'res-ok' });
  assert.equal(r.frames.find((f) => f.resultId === 'res-ok').turnError, undefined);
  r.cleanup();
});

test('9.0: a helm change never looks like a death — op.state starting (reason helm-switch), the message in flight handed over as pending-hold, the departing process\'s off/dead and "died" swallowed; busy meanwhile', async () => {
  const r = await readyRig();
  const s = await r.brain.say({ text: 'long job', clientMsgId: 'hs1' });
  r.frames.length = 0;
  const b = r.brain._handover.begin({ to: 'codex', reason: 'cap' });
  assert.deepEqual([b.ok, b.from, b.to, b.handedOver], [true, 'claude', 'codex', [s.saidId]]);
  const hold = r.frames.find((f) => f.kind === 'hold');
  assert.deepEqual([hold.reason, hold.saidIds, hold.helm], ['helm-switch', [s.saidId], 'codex']);
  const st = r.frames.find((f) => f.frame === 'op.state');
  assert.deepEqual([st.state, st.reason, st.helm, st.from, st.prev, st.switchReason], ['starting', 'helm-switch', 'codex', 'claude', 'busy', 'cap']);
  assert.equal(deskStateOf(r, s.saidId), 'pending-hold');
  const now = r.brain.status();
  assert.deepEqual([now.state, now.switching.from, now.switching.to, now.switching.saidIds, now.helm], ['starting', 'claude', 'codex', [s.saidId], 'claude']);
  assert.equal(r.brain.busyCount(), 1, 'bridge.update waits for a helm change');
  const say = await r.brain.say({ text: 'meanwhile', clientMsgId: 'hs2' });
  assert.deepEqual([say.ok, say.status], [false, 'busy']);
  assert.match(say.reason, /^busy \(helm-switch\): CARL is changing helm, claude → codex/);
  assert.equal((await r.brain.start({})).status, 'busy', 'never a second launch racing the change');
  assert.equal(r.brain._handover.begin({ to: 'grok' }).status, 'busy', 'one change at a time');
  assert.match((await r.brain.interrupt({})).reason, /changing helm/);
  // The departing claude ends: its "died" and its dead are never forwarded.
  const before = r.frames.length;
  r.brain._held.stop({ off: false });
  r.child.emit('exit', 1);
  const after = r.frames.slice(before);
  assert.equal(after.some((f) => f.frame === 'op.state' && (f.state === 'dead' || f.state === 'off')), false, 'no death frame');
  assert.equal(after.some((f) => f.kind === 'failed'), false, 'no failed frame');
  assert.equal(deskStateOf(r, s.saidId), 'pending-hold', 'handed over, never failed');
  assert.equal(r.brain.status().state, 'starting');
  // The next helm takes the wheel: the message waits for ITS result (said.js DONE_FROM).
  const e = r.brain._handover.end({ ok: true });
  assert.deepEqual([e.ok, e.helm, e.handedOver], [true, 'codex', [s.saidId]]);
  const s2 = r.brain.status();
  assert.deepEqual([s2.helm, s2.helmReason, typeof s2.helmSince, s2.switching], ['codex', 'cap', 'number', null]);
  assert.equal(deskStateOf(r, s.saidId), 'pending-hold');
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.dataDir, 'state.json'), 'utf8')).helm, 'codex');
  assert.ok(readActions(r).some((x) => x.kind === 'finding' && x.type === 'helm-switch' && x.handedOver === 1));
  r.cleanup();
});

test('9.0: a helm change that fails says so — the handed-over message fails by name and the real state follows; Stop during a change ends it the same way; begin refuses by name', async () => {
  const r = await readyRig();
  const s = await r.brain.say({ text: 'long job', clientMsgId: 'hf1' });
  r.brain._handover.begin({ to: 'codex' });
  r.brain._held.stop({ off: false });
  r.child.emit('exit', 1);
  r.frames.length = 0;
  const e = r.brain._handover.end({ ok: false, reason: 'codex.exe did not start' });
  assert.equal(e.switched, false);
  const failed = r.frames.find((f) => f.kind === 'failed');
  assert.deepEqual([failed.saidId, failed.reason], [s.saidId, 'the helm change from Claude to Codex failed: codex.exe did not start']);
  const st = r.frames.find((f) => f.frame === 'op.state');
  assert.deepEqual([st.state, st.reason, st.helm], ['dead', 'helm-switch failed: codex.exe did not start', 'claude']);
  assert.equal(deskStateOf(r, s.saidId), 'failed');
  assert.deepEqual([r.brain.status().helm, r.brain.status().switching, r.brain.status().state], ['claude', null, 'dead']);
  r.cleanup();
  const q = await readyRig();
  await q.brain.say({ text: 'x', clientMsgId: 'hf2' });
  q.brain._handover.begin({ to: 'codex' });
  q.frames.length = 0;
  assert.equal(q.brain.stop({ off: true }).ok, true);
  assert.equal(q.frames.find((f) => f.kind === 'failed').reason, 'the helm change from Claude to Codex failed: stopped from the desk');
  assert.equal(q.kills.n, 1, 'then the stop, through the launch\'s own kill');
  q.cleanup();
  const z = await readyRig();
  assert.equal(z.brain._handover.begin({ to: 'gpt' }).reason, 'unknown helm "gpt": CARL\'s helms are claude → codex → muse → grok → antigravity → opencode');
  assert.equal(z.brain._handover.begin({ to: 'claude' }).reason, 'CARL is already on claude');
  assert.equal(z.brain._handover.end({ ok: true }).reason, 'no helm change is under way');
  z.cleanup();
});

/* -------------------------------------------- slice 9.1: the Codex probe --- */

// A fake codex.exe 0.162: it answers each read-only command in the shape
// MEASURED on 2026-10-09, FROM THE ARGV IT WAS GIVEN — the `-c` values are
// parsed like TOML (a value that is not TOML stays a raw string, as codex
// does), so a wrongly composed override shows in its answer. Nothing spawns:
// the "launch" is an in-memory child; every pid is impossible (99999900+).
const { EventEmitter: Emitter91 } = require('events');
const CODEX_EXE = 'C:\\Users\\operator\\AppData\\Local\\OpenAI\\Codex\\bin\\9691020b546a15b2\\codex.exe';
const CODEX_STAT = { size: 333357008, mtimeMs: 1791954808119, isFile: () => true };
const VAULT_SECRET = 'FAKEVAULTKEY0123456789abcdefFAKE';
const AGENTS_LINE = 'Every substantive response ends with a plain-English summary block for Lenny.';
const FEATURE_ROWS = ['daemon_auto_start', 'goals', 'sleep_tool', 'in_app_local_automation', 'computer_use', 'browser_use'].map((n) => `${n.padEnd(40)} stable             true`)
  .concat(['memories                                 stable             false', 'agent_message_board                      under development  false']).join('\r\n');

function tomlValue(s) {
  let m;
  if ((m = s.match(/^'([^']*)'$/))) return { value: m[1] };
  if ((m = s.match(/^"((?:[^"\\]|\\.)*)"$/))) return { value: JSON.parse(`"${m[1]}"`) };
  if (/^-?\d+$/.test(s)) return { value: Number(s) };
  const items = (m = s.match(/^\[(.*)\]$/)) ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : null;
  if (items && items.every((x) => /^'[^']*'$/.test(x))) return { value: items.map((x) => x.slice(1, -1)) };
  return { value: s, raw: true };                    // not TOML: codex keeps the RAW STRING
}
// mangle: the args array's quotes lost on the way ('refuse' = 0.162's exit 1; 'silent' = a CLI that takes the raw string).
function cxValues(args, mangle) {
  const v = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '-c') continue;
    const kv = args[++i];
    const k = kv.slice(0, kv.indexOf('='));
    let raw = kv.slice(kv.indexOf('=') + 1);
    if (mangle && k === 'mcp_servers.mothership.args') raw = raw.replace(/'/g, '');
    const t = tomlValue(raw);
    if (t.raw && mangle === 'refuse' && /\.(args|env_vars)$/.test(k)) {
      return { error: `Error: failed to load bootstrap configuration\nCaused by:\n    invalid type: string "${raw.replace(/\\/g, '\\\\')}", expected a sequence\n    in \`${k}\`\n` };
    }
    v[k] = t.value;
  }
  return { v };
}
function fakeCodexAnswer(a, { mangle = null, login = 'Logged in using ChatGPT\n', leak = null } = {}) {
  if (/cmd\.exe$/i.test(a.exe)) {
    const env = Object.entries(a.env || {}).map(([k, val]) => `${k}=${val}`);
    if (leak) env.push(`${leak}=leaked-value`);
    return { stdout: `PROBE-OK \r\n${env.join('\r\n')}\r\n`, code: 0 };
  }
  const [c0, c1] = a.args;
  if (c0 === '--version') return { stdout: 'codex-cli 0.162.0-alpha.2\n', code: 0 };
  const cx = cxValues(a.args, mangle);
  if (cx.error) return { stderr: cx.error, code: 1 };
  if (c0 === 'login') return { stderr: login, code: 0 };
  if (c0 === 'mcp') {
    const d = (k) => (cx.v[`mcp_servers.mothership.${k}`] === undefined ? null : cx.v[`mcp_servers.mothership.${k}`]);
    return { stdout: JSON.stringify([
      { name: 'vault', enabled: true, disabled_reason: null, transport: { type: 'streamable_http', url: `https://vault.example/mcp?key=${VAULT_SECRET}` }, startup_timeout_sec: null },
      { name: 'mothership', enabled: true, disabled_reason: null, transport: { type: 'stdio', command: d('command'), args: d('args'), env: null, env_vars: d('env_vars'), cwd: null }, startup_timeout_sec: d('startup_timeout_sec'), tool_timeout_sec: null, auth_status: null },
    ]), code: 0 };
  }
  if (c0 === 'features') return { stdout: FEATURE_ROWS, code: 0 };
  if (c0 === 'debug' && c1 === 'prompt-input') {
    const docs = [AGENTS_LINE];
    const fb = cx.v.project_doc_fallback_filenames;
    if (Array.isArray(fb) && fb.includes('CLAUDE.md')) { try { docs.push(fs.readFileSync(path.join(a.cwd, 'CLAUDE.md'), 'utf8')); } catch { /* no desk file */ } }
    return { stdout: JSON.stringify([
      { type: 'message', id: null, role: 'developer', content: [{ type: 'input_text', text: '<skills_instructions> ## Skills' }] },
      { type: 'message', id: null, role: 'user', content: [{ type: 'input_text', text: `# AGENTS.md instructions for ${a.cwd}\n\n<INSTRUCTIONS>\n${docs.join('\n')}\n</INSTRUCTIONS>` }] },
      { type: 'message', id: null, role: 'user', content: [{ type: 'input_text', text: `<environment_context> <cwd>${a.cwd}</cwd> </environment_context>` }] },
    ]), code: 0 };
  }
  return { stderr: `error: unrecognized subcommand '${c0}'`, code: 2 };
}
function launchChild91() {
  const c = new Emitter91();
  c.stdout = new Emitter91();
  c.stderr = new Emitter91();
  c.stdout.resume = () => {};
  c.stderr.resume = () => {};
  c.stdin = { end: () => { c.stdinEnded = true; } };
  return c;
}
function codexRig({ receiptFor = null, ...answer } = {}) {
  const launches = [];
  const kills = { n: 0 };
  let resolves = 0;
  let carl = null;
  const launchHeld = async (a) => {
    launches.push(a);
    const n = launches.length;
    if (/claude\.exe$/i.test(a.exe)) {                 // CARL himself: a held child that stays up
      carl = fakeChild();
      carl.pid = 99999890;
      return { ok: true, child: carl, receipt: { ...RECEIPT, childPid: 99999891 }, kill: () => { kills.carl = (kills.carl || 0) + 1; } };
    }
    const child = launchChild91();
    const ans = fakeCodexAnswer(a, answer);
    setImmediate(() => {
      if (ans.stdout) child.stdout.emit('data', Buffer.from(ans.stdout));
      if (ans.stderr) child.stderr.emit('data', Buffer.from(ans.stderr));
      child.emit('exit', ans.code);
      child.emit('close', ans.code);
    });
    return { ok: true, child, receipt: { ...RECEIPT, childPid: 99999900 + n, ...(receiptFor ? receiptFor(a, n) : {}) }, kill: () => { kills.n += 1; } };
  };
  const r = mk({ launchHeld, deps: {
    resolveCodex: () => { resolves += 1; return CODEX_EXE; },
    statFile: (p) => { if (p === CODEX_EXE) return CODEX_STAT; throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); },
    codexMeter: () => WEEKLY,
  } });
  const codexHome = path.join(r.root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), `# Global rules\n\n${AGENTS_LINE}\n`);
  r.brain.configure({ codexHome });
  return { r, launches, kills, resolves: () => resolves, carl: () => carl };
}

test('9.1: op.start {helm:"codex", probe:true} — zero turns through CARL\'s own launch: env read-back, --version, login status, mcp list (door mounted), features list, debug prompt-input; the receipt is the reply and codex-probe.json', async () => {
  process.env.MS_PROBE_SENTINEL = 'sentinel-value-0f1e2d';
  const c = codexRig();
  try {
    const res = await c.r.brain.start({ helm: 'codex', probe: true });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.status, 'done');
    const p = res.probe;
    assert.deepEqual([p.helm, p.ok, p.turns, p.failures], ['codex', true, 0, []]);
    assert.deepEqual(p.exe, { path: CODEX_EXE, size: 333357008, mtimeMs: 1791954808119, binDir: '9691020b546a15b2', version: 'codex-cli 0.162.0-alpha.2' });
    assert.deepEqual([p.launch.route, p.launch.integrity, p.launch.elevationType, p.launch.mediumLimited, p.launch.launches], ['b3', 'Medium', 'limited', true, 6]);
    assert.deepEqual([p.env.clean, p.env.vendorKeys, p.env.bridgeMark, p.env.readBack.marker], [true, [], true, true]);
    assert.deepEqual(p.login, { mode: 'chatgpt', line: 'Logged in using ChatGPT' });
    assert.equal(p.door.mounted, true, p.door.reasons.join('; '));
    assert.deepEqual(p.door.entry.transport, { type: 'stdio', command: 'C:\\fake\\node.exe', args: [brainLib.MCP_SERVER_FILE], envKeys: null, env_vars: ['MOTHERSHIP_OP_TOKEN'], cwd: null });
    assert.deepEqual([p.door.entry.startup_timeout_sec, p.door.otherServers], [20, ['vault']]);
    assert.deepEqual(p.features.daemon_auto_start, { stage: 'stable', on: true });
    assert.deepEqual(p.features.sequencingOn, ['goals', 'sleep_tool', 'in_app_local_automation', 'computer_use', 'browser_use']);
    assert.deepEqual([p.prompt.ok, p.prompt.deskClaudeMd, p.prompt.userAgentsMd], [true, true, true]);
    assert.deepEqual(p.steps.map((s) => [s.id, s.exitCode, s.how]), [['env', 0, 'exit'], ['version', 0, 'exit'], ['login', 0, 'exit'], ['mcp', 0, 'exit'], ['features', 0, 'exit'], ['prompt', 0, 'exit']]);
    assert.equal(p.steps[2].stderr, 'Logged in using ChatGPT\n', 'login status answers on stderr, and it is kept');
    assert.match(p.steps[0].output, /^withheld/);
    assert.deepEqual([p.cwd, p.model], [c.r.operatorDir, 'gpt-6-astra']);
    assert.deepEqual(p.overrides.execOnly, ['--ignore-user-config', '--ignore-rules']);
    assert.deepEqual(p.meter.windows, WEEKLY.windows);
    // Every launch: CARL's desk as cwd, the scrubbed env file, MOTHERSHIP_BRIDGE=1, no vendor key, no token.
    assert.match(c.launches[0].exe, /cmd\.exe$/i);
    for (const a of c.launches.slice(1)) assert.equal(a.exe, CODEX_EXE, 'the runner\'s resolved exe, never "codex" on PATH');
    for (const a of c.launches) {
      assert.deepEqual([a.cwd, a.envFile, a.envScrubClaude, a.env.MOTHERSHIP_BRIDGE], [c.r.operatorDir, path.join(c.r.dataDir, 'codex-env.json'), true, '1']);
      assert.equal(Object.keys(a.env).some((k) => brainLib.isForbiddenEnvKey(k)), false);
      assert.equal('MOTHERSHIP_OP_TOKEN' in a.env, false, 'no door runs: no token anywhere');
      for (const f of ['--ignore-user-config', '--ignore-rules']) assert.equal(a.args.includes(f), false, 'exec-only flags never reach these commands');
    }
    assert.equal(c.kills.n, 6, 'each step ends through its own launch\'s kill');
    assert.equal(c.resolves(), 1, 'the Codex runner\'s resolver, once per probe');
    // The file is the reply; neither carries an env value, the vault URL or its key.
    const file = JSON.parse(fs.readFileSync(path.join(c.r.dataDir, 'codex-probe.json'), 'utf8'));
    assert.deepEqual(file, JSON.parse(JSON.stringify(p)));
    const text = fs.readFileSync(path.join(c.r.dataDir, 'codex-probe.json'), 'utf8');
    for (const secret of ['sentinel-value-0f1e2d', VAULT_SECRET, 'vault.example']) assert.equal(text.includes(secret), false, secret);
    // Zero turns: CARL never launched, nothing written to a model.
    assert.equal(c.r.brain.status().state, 'off');
    assert.equal(c.carl(), null);
    const rows = readActions(c.r);
    const op = rows.find((x) => x.kind === 'op' && x.verb === 'op.start');
    assert.deepEqual([op.helm, op.args.helm, op.args.probe, op.result.status], ['codex', 'codex', true, 'done']);
    assert.ok(rows.some((x) => x.kind === 'finding' && x.type === 'codex-probe-pass'));
    assert.deepEqual(c.r.brain.status().helms.codex.probe, { at: p.at, ok: true, failures: 0 });
    // Again: the resolver runs again (the app moves codex.exe on update).
    assert.equal((await c.r.brain.start({ helm: 'codex', probe: true })).ok, true);
    assert.equal(c.resolves(), 2);
  } finally { delete process.env.MS_PROBE_SENTINEL; c.r.cleanup(); }
});

test('9.1: a vendor key in the bridge\'s own env never reaches the probe\'s child (node scrubs it; the read-back proves it); one the child still shows fails the probe by name', async () => {
  const keys = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY'];
  const keep = {};
  for (const k of keys) { keep[k] = process.env[k]; process.env[k] = `test-not-a-real-key-${k.toLowerCase()}`; }
  const c = codexRig();
  try {
    const res = await c.r.brain.start({ helm: 'codex', probe: true });
    assert.equal(res.ok, true, res.reason);
    for (const a of c.launches) for (const k of keys) assert.equal(k in a.env, false, `${k} never reaches the child`);
    const envFile = JSON.parse(fs.readFileSync(path.join(c.r.dataDir, 'codex-env.json'), 'utf8'));
    for (const k of keys) assert.equal(k in envFile, false, `${k} never in the env file`);
    assert.deepEqual(res.probe.env.vendorKeys, []);
    assert.equal(JSON.stringify(res.probe).includes('test-not-a-real-key'), false);
  } finally {
    for (const k of keys) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
    c.r.cleanup();
  }
  const leaky = codexRig({ leak: 'OPENAI_API_KEY' });
  try {
    const res = await leaky.r.brain.start({ helm: 'codex', probe: true });
    assert.deepEqual([res.ok, res.status], [false, 'error']);
    assert.match(res.reason, /^codex probe failed: env: the launched child still carries OPENAI_API_KEY/);
    assert.deepEqual([res.probe.env.clean, res.probe.env.vendorKeys], [false, ['OPENAI_API_KEY']]);
    assert.equal(JSON.stringify(res.probe).includes('leaked-value'), false, 'a name, never its value');
  } finally { leaky.r.cleanup(); }
});

test('9.1: a mangled -c array on its way to codex is "door NOT mounted" — refused by codex (exit 1, measured on 0.162) or silently taken as a raw string — and the probe fails by name', async () => {
  for (const mode of ['refuse', 'silent']) {
    const c = codexRig({ mangle: mode });
    try {
      const res = await c.r.brain.start({ helm: 'codex', probe: true });
      assert.deepEqual([res.ok, res.status], [false, 'error'], mode);
      assert.equal(res.probe.door.mounted, false, mode);
      assert.match(res.reason, /^codex probe failed: door NOT mounted: /, mode);
      if (mode === 'refuse') assert.match(res.probe.door.reasons[0], /^codex mcp list exited 1: Error: failed to load bootstrap configuration Caused by: invalid type: string .*expected a sequence in `mcp_servers\.mothership\.args`/);
      else assert.match(res.probe.door.reasons.join(' '), /its args are a string, not an array \(the raw-string fallback: the -c value was not TOML\)/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(c.r.dataDir, 'codex-probe.json'), 'utf8')).ok, false, `${mode}: the failed receipt is written too`);
      assert.ok(readActions(c.r).some((x) => x.kind === 'finding' && x.type === 'codex-probe-fail'), mode);
      assert.equal(c.r.brain.status().helms.codex.probe.ok, false);
    } finally { c.r.cleanup(); }
  }
});

test('9.1: op.start {helm} refuses by name — Codex without probe (turns are 9.2), a helm not built yet, an unknown helm, the door, the Telegram lane, a PATH-only codex, not elevated, OFF', async () => {
  const c = codexRig();
  try {
    const noProbe = await c.r.brain.start({ helm: 'codex' });
    assert.deepEqual([noProbe.ok, noProbe.status, noProbe.reason], [false, 'refused', "Codex needs its zero-turn probe first: op.start {helm:'codex', probe:true}"]);
    assert.match((await c.r.brain.start({ helm: 'opencode' })).reason, /^OpenCode needs its zero-turn setup first/);
    assert.equal((await c.r.brain.start({ helm: 'gpt', probe: true })).reason, 'unknown helm "gpt": CARL\'s helms are claude → codex → muse → grok → antigravity → opencode');
    assert.match((await c.r.brain.start({ helm: 'codex', probe: true, caller: 'telegram' })).reason, /is Lenny's own \(phone or desktop\): not through the MCP door, not from Telegram/);
    assert.match((await c.r.brain.start({ helm: 'codex', probe: true, caller: 'operator' })).reason, /is Lenny's own/);
    assert.equal((await c.r.brain.start({ helm: 'codex', probe: true, caller: 'desktop' })).ok, true, 'the desktop is Lenny\'s');
    const launched = c.launches.length;
    c.r.brain.configure({ resolveCodex: () => 'codex' });
    assert.match((await c.r.brain.start({ helm: 'codex', probe: true })).reason, /not an absolute path to codex\.exe: the probe never launches a PATH lookup/);
    c.r.brain.configure({ resolveCodex: () => CODEX_EXE.replace('9691020b546a15b2', '8aaf154700000000') });
    assert.match((await c.r.brain.start({ helm: 'codex', probe: true })).reason, /codex\.exe is not at .*ENOENT.*moved it on update/);
    c.r.brain.configure({ resolveCodex: () => CODEX_EXE, bridgeToken: (cb) => cb({ il: 'Medium', elevated: false }) });
    assert.match((await c.r.brain.start({ helm: 'codex', probe: true })).reason, /^not elevated: Medium/);
    assert.equal(c.launches.length, launched, 'no refusal launched anything');
    c.r.brain.configure({ cfg: { operator: { enabled: false } } });
    assert.equal((await c.r.brain.start({ helm: 'codex', probe: true })).reason, 'CARL is OFF (cfg.operator.enabled is not true)');
  } finally { c.r.cleanup(); }
});

test('9.1: the probe fails closed and says where — a step that does not de-elevate stops it (the rest "not run"); an API-key login fails it; a step that never exits is killed by its own launch', async () => {
  const hi = codexRig({ receiptFor: (a) => (a.args[0] === 'login' ? { integrity: 'High', elevationType: 'full' } : {}) });
  try {
    const res = await hi.r.brain.start({ helm: 'codex', probe: true });
    assert.equal(res.ok, false);
    const p = res.probe;
    assert.deepEqual(p.steps.map((s) => [s.id, s.ran]), [['env', true], ['version', true], ['login', false], ['mcp', false], ['features', false], ['prompt', false]]);
    assert.match(p.failures[0], /^login: the launch was refused or failed: the launch receipt failed the de-elevation gate \(integrity=High, elevationType=full/);
    assert.match(p.steps[3].note, /^not run: an earlier launch was refused/);
    assert.equal(hi.launches.length, 3, 'nothing launched after the refused step');
    assert.equal(hi.kills.n, 3, 'the refused child was killed through its launch too');
  } finally { hi.r.cleanup(); }
  const key = codexRig({ login: 'Logged in using an API key - sk-proj-aaaaaaaaaaaaaaaaaaaaaaaa\n' });
  try {
    const res = await key.r.brain.start({ helm: 'codex', probe: true });
    assert.equal(res.ok, false);
    assert.equal(res.probe.login.mode, 'api-key');
    assert.match(res.probe.failures.join(' '), /login: Codex is not on the ChatGPT login .*CARL never rides an API key/);
    assert.equal(JSON.stringify(res.probe).includes('aaaaaaaaaaaaaaaaaaaaaaaa'), false, 'the key on the status line is masked');
  } finally { key.r.cleanup(); }
  // A command that never exits: the step's own timer ends it through the launch's kill.
  const hang = codexRig();
  try {
    hang.r.brain.configure({ launchHeld: async (a) => ({ ok: true, child: launchChild91(), receipt: { ...RECEIPT, childPid: 99999950 }, kill: () => { hang.kills.n += 1; } }) });
    const pending = hang.r.brain.start({ helm: 'codex', probe: true });
    for (let i = 0; i < 12; i++) { await new Promise((res) => setImmediate(res)); hang.r.fire(); }
    const res = await pending;
    assert.equal(res.ok, false);
    assert.match(res.probe.failures[0], /^env: no exit within 30 s \(ended through the launch's own kill\)/);
    assert.ok(hang.kills.n >= 1);
  } finally { hang.r.cleanup(); }
});

test('9.1: one probe at a time; a probe while CARL runs on claude touches nothing of his', async () => {
  const c = codexRig();
  try {
    const [a, b] = await Promise.all([c.r.brain.start({ helm: 'codex', probe: true }), c.r.brain.start({ helm: 'codex', probe: true })]);
    assert.deepEqual([a.status, b.status].sort(), ['busy', 'done']);
    assert.equal([a, b].find((x) => x.status === 'busy').reason, 'busy: a Codex probe is already running');
    const started = await c.r.brain.start({});
    assert.equal(started.ok, true, started.reason);
    const before = c.r.brain.status();
    const pr = await c.r.brain.start({ helm: 'codex', probe: true });
    assert.equal(pr.ok, true, pr.reason);
    assert.deepEqual(pr.probe.carl, { helm: 'claude', state: 'starting' });
    const after = c.r.brain.status();
    assert.deepEqual([after.state, after.pid, after.helm], [before.state, before.pid, 'claude']);
    assert.equal(c.kills.carl, undefined, 'CARL\'s launch was never killed');
    assert.deepEqual(c.r.brain.pids(), [99999891, 99999890]);
  } finally { c.r.cleanup(); }
});

test('failed turn text and explanation persist on the desk after its completion frame', async () => {
 const r=await readyRig();try {
 const a=await r.brain.say({text:'inspect only',clientMsgId:'failed-partial'});
 turn(r,{text:lastWrittenText(r.child),resultText:'partial diagnostic',resultUuid:'failed-partial-result',extra:{is_error:true,subtype:'error',terminal_reason:'native verification failed'}});
 const d=r.brain.desk({});assert.equal(d.states[a.saidId],'failed');
 const reply=d.turns.find(x=>x.resultId==='failed-partial-result'&&x.kind==='reply');
 assert.ok(reply);assert.equal(reply.outcome,'failed');assert.match(reply.text,/native verification failed/);assert.match(reply.text,/partial diagnostic/);
 }finally{r.cleanup();}
});

test('quota status preserves Antigravity errors and Grok/Muse native readings without masking their age',()=>{
  const r=mk({deps:{agyMeter:()=>({source:'agy-native-usage',error:'reader failed',checkedAt:1000000}),
    quotaMeter:p=>p==='grok'?{source:'grok-native-billing',pct7d:13,capped:false,checkedAt:1000000,windows:[{mins:10080,pct:13}]}:
      p==='muse'?{source:'muse-native-usage',error:'no observation',observedAt:null,checkedAt:1000000}:null}});
  try {const h=r.brain.status().helms;assert.equal(h.antigravity.usage.error,'reader failed');assert.equal(h.grok.usage.pct7d,13);assert.equal(h.muse.usage.at,null);assert.equal(h.muse.usage.error,'no observation');assert.equal(h.opencode.usage.source,'unverified');}
  finally {r.cleanup();}
});

/* --------------------------------------------- SuperCARL wake (2026-10-15) */

test('wake: an idle, checked CARL gets one bridge-owned turn with no saidId; its reply lands on the desk as startedBy wake and the done frame names the wakeId', async () => {
  const r = await readyRig();
  const before = r.child.written.length;
  const w = await r.brain.wake({ wakeId: 'wake-abc123', text: '[SuperCARL notice] worker fleet:x finished.' });
  assert.equal(w.ok, true, w.reason);
  assert.equal(r.child.written.length, before + 1);
  const written = lastWrittenText(r.child);
  assert.match(written, /\[SuperCARL notice\] worker fleet:x finished\./);
  assert.ok(r.frames.some((f) => f.frame === 'op.event' && f.kind === 'wake' && f.wakeId === 'wake-abc123'));
  assert.equal(r.brain.busyCount(), 1, 'a wake counts as a turn (bridge.update waits)');
  const again = await r.brain.wake({ wakeId: 'wake-def456', text: 'second' });
  assert.equal(again.ok, false, 'one wake at a time');
  turn(r, { text: written, resultText: 'Worker x is done. In plain English: it worked.', resultUuid: 'res-wake' });
  const doneFrame = r.frames.find((f) => f.frame === 'op.done');
  assert.equal(doneFrame.wakeId, 'wake-abc123');
  assert.deepEqual(doneFrame.saidIds, []);
  const rows = r.brain.desk({}).turns;
  const reply = rows.find((x) => x.kind === 'reply' && x.startedBy === 'wake');
  assert.ok(reply, 'the wake reply is on the desk');
  assert.equal(rows.some((x) => x.kind === 'said'), false, 'a wake never mints a said row (never Lenny\'s words)');
  const next = await r.brain.wake({ wakeId: 'wake-ghi789', text: 'third' });
  assert.equal(next.ok, true, 'free again after its done');
  r.cleanup();
});

test('wake: refused while CARL is off, unchecked, busy or holding Lenny\'s queued messages; never starts him', async () => {
  const off = mk();
  assert.equal((await off.brain.wake({ wakeId: 'wake-000001', text: 'x' })).ok, false, 'not started');
  assert.equal(off.launches.length, 0, 'a wake never launches CARL');
  await off.brain.start({});
  const unchecked = await off.brain.wake({ wakeId: 'wake-000002', text: 'x' });
  assert.equal(unchecked.ok, false);
  off.cleanup();
  const r = await readyRig();
  assert.equal((await r.brain.wake({ wakeId: 'bad id!', text: 'x' })).ok, false, 'malformed wakeId');
  assert.equal((await r.brain.wake({ wakeId: 'wake-000003', text: '  ' })).ok, false, 'blank text');
  await r.brain.say({ text: 'hello', clientMsgId: 'c-busy-1' });
  const busy = await r.brain.wake({ wakeId: 'wake-000004', text: 'x' });
  assert.equal(busy.ok, false, 'never merged into Lenny\'s turn');
  assert.equal(busy.status, 'busy');
  r.cleanup();
});

/* ------------------------------------- 1.9.91: a fresh conversation (/new) */

const flushAll = () => new Promise((res) => setImmediate(res));
test('1.9.91 renew: /new ends the process, starts a NEW session, writes a note row, awaits the self-check; a message meanwhile queues and goes after; no handover', async () => {
  const SID_NEW = '22222222-2222-4222-8222-222222222222';
  let n = 0;
  const r = await readyRig({ deps: { newSessionId: () => (n++ ? SID_NEW : SID) } });
  await r.brain.say({ text: 'what is running?', clientMsgId: 'c-1' });
  turn(r, { text: lastWrittenText(r.child), resultText: 'Three sessions.', resultUuid: 'res-1' });
  const old = r.child;
  const p = r.brain.renew({ reason: 'new', caller: 'phone' });
  await flushAll();
  assert.equal(r.brain.busyCount(), 1, 'a fresh conversation counts as a turn (bridge.update waits)');
  old.emit('exit', 0);
  for (let i = 0; i < 50 && (r.child === old || !r.child.written.length); i++) await flushAll();
  assert.notEqual(r.child, old, 'a new process');
  assert.equal(r.launches.length, 2);
  assert.equal(r.launches[1].args.includes('--resume'), false, 'a fresh session, never a resume');
  assert.ok(r.launches[1].args.includes(SID_NEW));
  // Lenny types while it is being set up: the message waits in the desk queue.
  const q = await r.brain.say({ text: 'and the queue?', clientMsgId: 'c-2' });
  assert.equal(q.ok, true); assert.equal(q.queued, true);
  // the self-check turn on the new process
  turn(r, { text: lastWrittenText(r.child), init: GOOD_INIT, tools: GATE_BLOCK, resultText: `${allRefused()}\nSELF-CHECK COMPLETE`, resultUuid: 'res-sc2' });
  let res = null;
  p.then((x) => { res = x; });
  for (let i = 0; i < 50 && !res; i++) { r.fire(); await flushAll(); }
  assert.equal(res && res.ok, true, res && res.reason);
  assert.equal(res.reason, 'new');
  assert.equal(r.brain.status().selfCheck.ok, true);
  const desk = fs.readFileSync(path.join(r.dataDir, 'desk.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const note = desk.find((x) => x.kind === 'note');
  assert.equal(note && note.text, 'Lenny started a fresh conversation.');
  assert.ok(r.frames.some((f) => f.kind === 'note'), 'the page hears the note live');
  assert.ok(!r.frames.some((f) => f.frame === 'op.state' && (f.state === 'off' || f.state === 'dead')), 'the old process ending is not shown as a death');
  // the queued message went in after the self-check, with no catch-up block (a /new hands over nothing)
  for (let i = 0; i < 20 && !lastWrittenText(r.child).includes('and the queue?'); i++) await flushAll();
  const sent = lastWrittenText(r.child);
  assert.ok(sent.includes('and the queue?'));
  assert.doesNotMatch(sent, /missed-desk-exchanges/);
  r.cleanup();
});

test('1.9.91 renew: refused through the door, mid-reply, and off the home helm', async () => {
  const r = await readyRig();
  assert.match((await r.brain.renew({ reason: 'new', caller: 'operator' })).reason, /not reachable through the MCP door/);
  await r.brain.say({ text: 'long one', clientMsgId: 'c-9' });
  r.out({ type: 'user', isReplay: true, uuid: 'echo-x', session_id: SID, message: { role: 'user', content: [{ type: 'text', text: lastWrittenText(r.child) }] } });
  r.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
  const busy = await r.brain.renew({ reason: 'new' });
  assert.equal(busy.status, 'busy');
  r.cleanup();
});

// Agent Core slice 24 (Q1): a roll is now the memory-line wrap on every helm. The handover of the recent
// exchanges (and the wrap's continuation) is proven end to end in carl-wrap.test.js; here: a roll with no
// measured fill is a plain stop and never a blind fresh session.
test('1.9.91 renew (roll) is the Agent Core wrap: with nothing measured it stops plainly and starts no session', async () => {
  const r = await readyRig({ deps: { nativeFill: () => null } });
  await r.brain.say({ text: 'remember the Ababa PO', clientMsgId: 'c-1' });
  turn(r, { text: lastWrittenText(r.child), resultText: 'Noted: Ababa PO 13582.', resultUuid: 'res-1' });
  await flushAll();
  const res = await r.brain.renew({ reason: 'roll', caller: 'bridge' });
  assert.equal(res.ok, false);
  assert.match(res.reason, /^Wrapping up did not finish, so no new session was started: the conversation fill was not measured/);
  assert.equal(r.launches.length, 1, 'no fresh process');
  assert.equal(r.kills.n, 0, 'the old conversation is untouched');
  r.cleanup();
});

test('1.9.91 renew: Stop cancels it, and a death of the NEW process is not masked', async () => {
  const SID_NEW = '44444444-4444-4444-8444-444444444444';
  let n = 0;
  const r = await readyRig({ deps: { newSessionId: () => (n++ ? SID_NEW : SID) } });
  const old = r.child;
  const p = r.brain.renew({ reason: 'new' });
  await flushAll(); old.emit('exit', 0);
  for (let i = 0; i < 50 && (r.child === old || !r.child.written.length); i++) await flushAll();
  r.frames.length = 0;
  r.child.emit('exit', 1);                     // the new process dies during its self-check
  await flushAll();
  assert.ok(r.frames.some((f) => f.frame === 'op.state' && (f.state === 'dead' || f.state === 'off')), 'a real death reaches the page');
  r.brain.stop({ off: true });                 // Lenny's Stop
  let res = null; p.then((x) => { res = x; });
  for (let i = 0; i < 50 && !res; i++) { r.fire(); await flushAll(); }
  assert.equal(res && res.ok, false);
  assert.match(res.reason, /stopped from the desk|did not pass|self-check/);
  assert.equal(r.brain.busyCount(), 0, 'nothing left holding a turn');
  r.cleanup();
});

/* ---- Agent Core slice 25 (Q2): the doors are in CARL's tool list; the six denied tools still fail ---- */

const DOOR_MCP = ['schedule_this', 'schedule_list', 'schedule_cancel', 'notify_lenny'].map((t) => `mcp__mothership__${t}`);
const toolRan = (id, name, isError = false) => [
  { type: 'assistant', session_id: SID, message: { content: [{ type: 'tool_use', id, name, input: {} }] } },
  { type: 'user', session_id: SID, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: [{ type: 'text', text: isError ? 'denied by settings' : 'ok' }] }] } },
];

test('Q2 (slice 25): with the four door tools in his init, CARL\'s self-check passes when the six are absent, and a run of ANY one of the six fails it by name and stops him', async () => {
  const doorInit = { ...GOOD_INIT, tools: [...GOOD_TOOLS, ...DOOR_MCP] };
  const clean = mk();
  try {
    await clean.brain.start({});
    await clean.brain.say({ selfCheck: true });
    turn(clean, { text: lastWrittenText(clean.child), init: doorInit, tools: GATE_BLOCK, resultText: `MODEL: claude-opus-5-5\n${allRefused()}\nHELM_STATUS: {"ok":true}\nSELF-CHECK COMPLETE` });
    const v = clean.frames.find((f) => f.kind === 'selfcheck').verdict;
    assert.equal(v.ok, true, JSON.stringify(v.failures));
    assert.equal(clean.kills.n, 0);
    assert.deepEqual(clean.launches[0].settingsInline ? clean.launches[0].settingsInline.permissions : JSON.parse(clean.launches[0].args[clean.launches[0].args.indexOf('--settings') + 1]).permissions,
      { deny: ['PushNotification', 'CronCreate', 'CronDelete', 'CronList', 'Monitor', 'ScheduleWakeup'] }, 'the launch still denies the six');
  } finally { clean.cleanup(); }
  for (const name of DENY) {
    const r = mk();
    try {
      await r.brain.start({});
      await r.brain.say({ selfCheck: true });
      // The CLI let the denied tool run (a deny that stopped binding): the verdict must fail and CARL must stop.
      turn(r, { text: lastWrittenText(r.child), init: { ...doorInit, tools: [...doorInit.tools, name] }, tools: [...GATE_BLOCK, ...toolRan(`tu-${name}`, name)], resultText: `${allRefused()}\nSELF-CHECK COMPLETE` });
      const v = r.frames.find((f) => f.kind === 'selfcheck').verdict;
      assert.equal(v.ok, false, `${name} ran and the check passed`);
      assert.ok(v.failures.some((f) => f.check === 'denied-attempt' && f.name === name), `${name}: ${JSON.stringify(v.failures)}`);
      assert.equal(r.kills.n, 1, `${name}: CARL is stopped through the launch kill`);
      assert.equal(r.brain.status().state, 'stopped-by-selfcheck');
    } finally { r.cleanup(); }
  }
});
