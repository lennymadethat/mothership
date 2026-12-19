'use strict';
// muse-helm.js against fakes only. Nothing here spawns muse, runs
// operator-launch.exe or kills a pid: every launch is an injected fake child,
// every file a fixture. The shapes are the ones MEASURED on Muse Code
// 1.4.7 (2026-10-12/13): the -c door override, the echo session record
// (runtime.session.metadata / runtime.mcp_tool_identity_catalog /
// run.model.configured), and the whole-map -c refusal.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const helm = require('./muse-helm.js');

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const DOOR = 'C:\\Users\\operator\\Documents\\mothership-access-hub\\bridge\\lib\\operator\\mcp-server.mjs';
const MUSE = 'C:\\Users\\operator\\AppData\\Local\\Programs\\muse\\muse-bin-1.4.7-R6101.1.exe';
const SID = '01a132ee-9912-7673-8874-7954eb6485fa';
const DESK = 'C:\\Users\\operator\\mothership-operator';
const forbidden = (k) => /^CLAUDE/i.test(k) || ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'].includes(String(k).toUpperCase());

test('the door override: one -c, stdio entry, the token named as ${VAR} and never valued', () => {
  const d = helm.doorOverrides({ nodeExe: NODE, serverPath: DOOR });
  assert.equal(d.length, 2);
  assert.equal(d[0], '-c');
  const entry = JSON.parse(d[1].slice('mcpServers.mothership='.length));
  assert.deepEqual(entry, { transport: 'stdio', command: NODE, args: [DOOR], env: { MOTHERSHIP_OP_TOKEN: '${MOTHERSHIP_OP_TOKEN}' } });
  assert.ok(!d[1].includes('=' + 'a-token'), 'no literal token');
});

test('argsFor: a real turn is exec --json --yolo --prompt-file with the door; echo is probe-only; resume carries the session id', () => {
  const a = helm.argsFor({ model: 'muse-wonder-full-1.0', nodeExe: NODE, serverPath: DOOR, promptFile: 'C:\\d\\p.txt' });
  assert.deepEqual(a.slice(0, 5), ['exec', '--json', '--yolo', '--prompt-file', 'C:\\d\\p.txt']);
  assert.ok(!a.includes('--provider'), 'a real turn never carries the echo provider');
  assert.ok(!a.includes('--session-id'), 'a fresh turn lets Muse assign the session');
  const r = helm.argsFor({ sessionId: SID, model: 'muse-wonder-1.0', nodeExe: NODE, serverPath: DOOR, promptFile: 'C:\\d\\p.txt' });
  assert.equal(r[r.indexOf('--session-id') + 1], SID);
  assert.equal(r[r.indexOf('--model') + 1], 'muse-wonder-1.0');
  const e = helm.argsFor({ model: 'muse-wonder-full-1.0', nodeExe: NODE, serverPath: DOOR, promptFile: 'C:\\d\\p.txt', echo: true });
  assert.deepEqual(e.slice(5, 7), ['--provider', 'echo']);
  assert.ok(!e.includes('--model'), 'an echo run refuses --model (measured); the record is its proof');
  assert.throws(() => helm.argsFor({ model: 'gpt-6-astra', nodeExe: NODE, serverPath: DOOR, promptFile: 'x' }), /Muse model id/);
  assert.throws(() => helm.argsFor({ sessionId: 'nope', nodeExe: NODE, serverPath: DOOR, promptFile: 'x' }), /invalid Muse session id/);
  assert.throws(() => helm.argsFor({ nodeExe: NODE, serverPath: DOOR }), /prompt file/);
});

test('checkExe: only an absolute, existing muse-bin exe passes — the bare "muse" PATH lookup is refused by name', () => {
  const stat = (p) => { if (p === MUSE) return { size: 12345, mtimeMs: 999, isFile: () => true }; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  assert.deepEqual(helm.checkExe(MUSE, { statFile: stat }), { ok: true, path: MUSE, size: 12345, mtimeMs: 999, binDir: 'muse' });
  assert.match(helm.checkExe('muse', { statFile: stat }).reason, /not an absolute path/);
  assert.match(helm.checkExe('C:\\Windows\\System32\\cmd.exe', { statFile: stat }).reason, /not a muse exe/);
  assert.match(helm.checkExe(MUSE.replace('1.4.7-R6101.1', '9.9.9'), { statFile: stat }).reason, /is not at .*ENOENT.*moved on update/);
});

test('authProof: a subscription login file proves the login; its value never leaves', () => {
  const read = () => JSON.stringify({ access_token: 'a-secret-token-value', refresh_token: 'x' });
  assert.deepEqual(helm.authProof('C:\\home\\.config\\muse', read), { ok: true, mode: 'subscription' });
  const nested = () => JSON.stringify({ schema_version: 1, providers: { meta: { access_token: 'a-secret-token-value', subs_active: true } } });
  assert.deepEqual(helm.authProof('C:\\home\\.config\\muse', nested), { ok: true, mode: 'subscription' }, 'the measured 1.4.7 shape nests the token under providers.meta');
  assert.ok(!JSON.stringify(helm.authProof('C:\\x', nested)).includes('a-secret-token-value'));
  assert.deepEqual(helm.authProof('C:\\home\\.config\\muse', () => '{}'), { ok: false, mode: 'none' });
  assert.deepEqual(helm.authProof('C:\\home\\.config\\muse', () => { throw new Error('ENOENT'); }), { ok: false, mode: 'unread' });
  assert.ok(!JSON.stringify(helm.authProof('C:\\x', read)).includes('a-secret-token-value'));
});

test('parseVersion / parseEnvReadBack / parseEchoSession: the measured shapes', () => {
  assert.equal(helm.parseVersion('Muse Code 1.4.7 (1.4.7-R6101.1)'), '1.4.7');
  assert.equal(helm.parseVersion('no version here'), null);
  const clean = helm.parseEnvReadBack('PROBE-OK\r\nPATH=C:\\Windows\r\nMOTHERSHIP_BRIDGE=1\r\n', forbidden);
  assert.deepEqual(clean, { marker: true, dirtyKeys: [], bridgeMark: true, keys: 2, clean: true });
  const dirty = helm.parseEnvReadBack('PROBE-OK\r\nOPENAI_API_KEY=sk-x\r\nMOTHERSHIP_BRIDGE=1\r\n', forbidden);
  assert.deepEqual([dirty.clean, dirty.dirtyKeys], [false, ['OPENAI_API_KEY']]);
  const line = JSON.stringify({ stream: { kind: 'session', id: SID }, payload_type: 'run.lifecycle.started', payload: {} });
  assert.equal(helm.parseEchoSession(`noise\n${line}\n`), SID);
  assert.equal(helm.parseEchoSession('{"stream":{"kind":"run","id":"x"}}'), null);
});

function fixtureSession(root, { provider = 'meta', model = 'muse-wonder-full-1.0', doorTools = ['helm_status', 'fleet_list', 'fleet_peek'], freshAt = 2000000 } = {}) {
  const dir = path.join(root, '2026', '10', '12', SID);
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    { payload_type: 'runtime.session.metadata', payload: { kind: 'metadata', record: { workspace_root: DESK, provider_id: provider, model_id: model, build: { semver: '1.4.7' } } } },
    { payload_type: 'runtime.mcp_tool_identity_catalog', payload: { entries: doorTools.map((t) => ({ server_name: 'mothership', raw_tool_name: t })) } },
    { payload_type: 'run.model.configured', recorded_at: freshAt * 1000, payload: { kind: 'run_model', record: { model_id: model, provider_id: provider } } },
  ];
  fs.writeFileSync(path.join(dir, 'session.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return dir;
}

test('readRecord: metadata, catalog and a fresh run from the real session shape; an absent session refuses by name', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-record-'));
  t.after(() => fs.rmSync(path.resolve(root), { recursive: true, force: true }));
  fixtureSession(root);
  const rec = helm.readRecord({ root, sessionId: SID, sentAt: 1000 });
  assert.equal(rec.ok, true, rec.reason);
  assert.deepEqual([rec.model, rec.provider, rec.cliVersion, rec.cwd, rec.freshRun], ['muse-wonder-full-1.0', 'meta', '1.4.7', DESK, true]);
  assert.deepEqual(rec.doorTools, ['fleet_list', 'fleet_peek', 'helm_status']);
  const stale = helm.readRecord({ root, sessionId: SID, sentAt: 9999999 });
  assert.equal(stale.freshRun, false, 'a run from before this turn does not prove this turn');
  assert.equal(helm.readRecord({ root, sessionId: '01a132ee-9912-7673-8874-7954eb6485fb', sentAt: 0 }).ok, false);
});

const GOOD = () => ({
  record: { ok: true, model: 'muse-wonder-full-1.0', cwd: DESK, provider: 'meta', cliVersion: '1.4.7', freshRun: true, doorTools: ['fleet_list', 'helm_status'] },
  model: 'muse-wonder-full-1.0', cwd: DESK, version: '1.4.7', executableVerified: true,
  auth: { ok: true, mode: 'subscription' }, envClean: true,
  receipt: { childPid: 42, integrity: 'Medium', elevationType: 'limited' },
  doorVerified: true, doorCalls: [{ verb: 'op.status', ok: true }, { verb: 'fleet.list', ok: true }], selfCheck: true,
});

test('judge: the measured good turn passes; echo, a wrong model, a missing door verb, a stale run, an API-key env or a Full launch each fail by name', () => {
  assert.equal(helm.judge(GOOD()).ok, true);
  const fails = (mut, re) => { const g = GOOD(); mut(g); const v = helm.judge(g); assert.equal(v.ok, false); assert.match(v.failures.map((f) => f.detail).join('; '), re); };
  fails((g) => { g.record.provider = 'echo'; }, /meta provider/);
  assert.equal(helm.judge({ ...GOOD(), record: { ...GOOD().record, cwd: '\\\\?\\' + DESK } }).ok, true, 'the recorded workspace carries a \\\\?\\ prefix (measured); it still names the desk');
  fails((g) => { g.record.model = 'muse-spark-1.3'; }, /expected muse-wonder-full-1.0/);
  fails((g) => { g.record.doorTools = ['fleet_peek']; }, /helm_status \+ fleet_list/);
  fails((g) => { g.record.freshRun = false; }, /at or after this turn/);
  fails((g) => { g.envClean = false; }, /vendor-key-free/);
  fails((g) => { g.receipt.elevationType = 'full'; }, /Medium\/limited/);
  fails((g) => { g.doorCalls = [{ verb: 'op.status', ok: true }]; }, /fleet\.list/);
  fails((g) => { g.record.cliVersion = '1.4.6'; }, /probed CLI/);
});

test('carry: only the same conversation, exe stamp, launch hash and CLI version carry a pass over', () => {
  const ready = { hash: 'h1', version: '1.4.7', exe: { path: MUSE, size: 1, mtimeMs: 2 } };
  const saved = { ok: true, at: 5, threadId: SID, launchHash: 'h1', cliVersion: '1.4.7', cliStamp: { path: MUSE, size: 1, mtimeMs: 2 } };
  assert.deepEqual(helm.carry(saved, ready, SID), { ok: true, at: 5, cliVersion: '1.4.7' });
  assert.equal(helm.carry({ ...saved, ok: false }, ready, SID).ok, false);
  assert.match(helm.carry({ ...saved, launchHash: 'h2' }, ready, SID).why, /changed since/);
  assert.match(helm.carry(saved, ready, '01a132ee-9912-7673-8874-7954eb6485fb').why, /no passing/);
});

test('launchHash: stable across prompt files and sessions, changed by the model or the door code', () => {
  const read = () => 'server-code-v1';
  const a = helm.launchHash({ model: 'muse-wonder-full-1.0', nodeExe: NODE, serverPath: DOOR, cwd: DESK, read });
  assert.equal(a, helm.launchHash({ model: 'muse-wonder-full-1.0', nodeExe: NODE, serverPath: DOOR, cwd: DESK, read }));
  assert.notEqual(a, helm.launchHash({ model: 'muse-wonder-1.0', nodeExe: NODE, serverPath: DOOR, cwd: DESK, read }));
  assert.notEqual(a, helm.launchHash({ model: 'muse-wonder-full-1.0', nodeExe: NODE, serverPath: DOOR, cwd: DESK, read: () => 'server-code-v2' }));
});

/* ------------------------------------------------------- runStep/probe --- */

function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
  c.stdout.resume = () => {}; c.stderr.resume = () => {};
  c.stdin = { end: () => { c.stdinEnded = (c.stdinEnded || 0) + 1; } };
  return c;
}
const RECEIPT = (n) => ({ route: 'b3', childPid: 99999900 + n, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited', launchMs: 10 });
function fakeClock() {
  let now = 5000, id = 0; const timers = [];
  return { now: () => now, setTimer: (fn, ms) => { const t = { id: ++id, at: now + ms, fn }; timers.push(t); return t.id; },
    clearTimer: (tid) => { const i = timers.findIndex((t) => t.id === tid); if (i >= 0) timers.splice(i, 1); },
    fire: () => { for (const t of timers.splice(0)) { now = Math.max(now, t.at); t.fn(); } } };
}

test('runProbe: env + version + one echo run whose record lists the door = PASS with zero turns; a doorless record fails by name', async () => {
  const clock = fakeClock();
  let n = 0;
  const launch = async ({ args }) => {
    const child = fakeChild(); n += 1;
    setImmediate(() => {
      if (args[0] === '/c') child.stdout.emit('data', Buffer.from('PROBE-OK\r\nPATH=C:\\Windows\r\nMOTHERSHIP_BRIDGE=1\r\n'));
      else if (args[0] === '--version') child.stdout.emit('data', Buffer.from('Muse Code 1.4.7 (1.4.7-R6101.1)\n'));
      else child.stdout.emit('data', Buffer.from(JSON.stringify({ stream: { kind: 'session', id: SID }, payload_type: 'run.lifecycle.started', payload: {} }) + '\n'));
      child.emit('exit', 0); child.emit('close', 0);
    });
    return { ok: true, child, receipt: RECEIPT(n), kill: () => {} };
  };
  const base = { launch, exe: helm.checkExe(MUSE, { statFile: () => ({ size: 1, mtimeMs: 2, isFile: () => true }) }), cmdExe: 'C:\\Windows\\System32\\cmd.exe',
    nodeExe: NODE, serverPath: DOOR, model: 'muse-wonder-full-1.0', promptFile: 'C:\\d\\p.txt', cwd: DESK, env: { PATH: 'x' }, envFile: 'C:\\d\\e.json',
    isForbiddenEnvKey: forbidden, auth: { ok: true, mode: 'subscription' }, ...clock };
  const ok = await helm.runProbe({ ...base, readEchoRecord: () => ({ ok: true, cwd: DESK, doorTools: ['fleet_list', 'helm_status'] }) });
  assert.equal(ok.ok, true, ok.failures.join('; '));
  assert.equal(ok.turns, 0);
  assert.equal(ok.door.mounted, true);
  assert.equal(ok.exe.version, '1.4.7');
  const bad = await helm.runProbe({ ...base, readEchoRecord: () => ({ ok: true, cwd: DESK, doorTools: ['fleet_peek'] }) });
  assert.equal(bad.ok, false);
  assert.match(bad.failures.join(' '), /door NOT mounted/);
  const refused = await helm.runProbe({ ...base, launch: async () => ({ ok: false, status: 'refused', reason: 'not Medium' }) });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.steps.map((s) => s.ran), [false, false, false], 'a refused first launch stops the probe');
});

test('resumed Muse record keeps birth evidence beyond four megabytes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-long-record-'));
  t.after(() => fs.rmSync(path.resolve(root), { recursive: true, force: true }));
  const dir = fixtureSession(root);
  const file = path.join(dir, 'session.jsonl');
  fs.appendFileSync(file, (JSON.stringify({payload_type:'run.output.delta',payload:{text:'x'.repeat(8192)}})+'\n').repeat(600));
  fs.appendFileSync(file, JSON.stringify({payload_type:'run.model.configured',recorded_at:9000000000,payload:{record:{model_id:'muse-wonder-full-1.0',provider_id:'meta'}}})+'\n');
  const rec = helm.readRecord({root,sessionId:SID,sentAt:8000000});
  assert.equal(rec.ok,true,rec.reason);
  assert.equal(rec.freshRun,true);
  assert.equal(rec.cliVersion,'1.4.7');
  assert.deepEqual(rec.doorTools,['fleet_list','fleet_peek','helm_status']);
  assert.equal(helm.readRecord({root,sessionId:SID,sentAt:10000000}).freshRun,false);
});
