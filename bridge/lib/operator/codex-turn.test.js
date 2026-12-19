'use strict';
// All launches and model records are fakes. No CLI, credential or live pipe is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const { createBrain } = require('./brain');
const turn = require('./codex-turn');
const { createDesk } = require('./said');
const SID = '01a117eb-6b62-7463-8c6a-cbc639e7badb';
const CLAUDE_SID = '00000000-0000-4000-8000-000000000001';
const EXE = 'C:\\fake\\codex.exe';
const NOW = Date.UTC(2026, 9, 9, 21, 0);
const RC = { childPid: 4242, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited' };
const tick = () => new Promise(r => setImmediate(r));

function rig(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carl-codex-'));
  // Only the exact directory minted above is removed; no live data paths.
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data'), cwd = path.join(root, 'desk');
  fs.mkdirSync(dataDir); fs.mkdirSync(cwd);
  const probe = { ok: true, model: 'gpt-6-astra', cwd, env: { clean: true }, launch: { mediumLimited: true }, login: { mode: 'chatgpt' }, door: { mounted: true },
    exe: { path: EXE, size: 10, mtimeMs: 20, version: 'codex-cli 0.162.0-alpha.2' } };
  const probeFile = path.join(dataDir, 'codex-probe.json');
  fs.writeFileSync(probeFile, JSON.stringify(probe));
  const legacy = { sessionId: CLAUDE_SID, model: 'sonnet', lastSelfCheck: { ok: true, at: 111, sessionId: CLAUDE_SID }, helms: { codex: { threadId: SID } } };
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(legacy));
  const launches = [], seams = [], frames = [];
  const auth = { auth_mode: 'chatgpt', tokens: { access_token: 'fixture-not-a-secret' }, OPENAI_API_KEY: null };
  let child, kills = 0, native = {};
  const brain = createBrain({ dataDir, operatorDir: cwd, codexHome: path.join(root, 'codex-home'), cfg: { operator: { enabled: true } },
    log: () => {}, now: () => NOW, send: f => frames.push(f), bridgeToken: cb => cb({ il: 'High', elevated: true }),
    resolveCodex: () => EXE, statFile: () => ({ isFile: () => true, size: 10, mtimeMs: 20 }),
    readTextFile: f => path.basename(f) === 'auth.json' ? JSON.stringify(auth) : fs.readFileSync(f, 'utf8'),
    codexMeter: () => ({ pct5h: null, pct7d: 8, checkedAt: NOW, capped: false }), refreshCodexUsage: async () => {},
    usageMeter: () => ({ pct5h: 100, pct7d: 100, capped: true, checkedAt: NOW }), refreshUsage: async () => {},
    readCodexRecord: ({threadId}) => ({ ok: true, threadId, cliVersion: '0.162.0-alpha.2', provider: 'openai', model: 'gpt-6-astra', cwd,
      approvalPolicy: 'never', sandbox: 'danger-full-access', turnId: 'native-turn', ...native }),
    createSeam: opts => {
      const s = { opts, stopped: false, start: async () => { opts.onState({ state: 'connected' }); return { ok: true }; },
        stop: () => { s.stopped = true; }, status: () => ({ state: s.stopped ? 'stopped' : 'connected' }) };
      seams.push(s); return s;
    },
    dispatch: async () => ({ ok: true, status: 'done', peers: [] }),
    launchHeld: async args => {
      launches.push(args);
      child = new EventEmitter(); child.pid = 4141; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.text = '';
      child.stdin = new Writable({ write(c, enc, cb) { child.text += c.toString(); cb(); } });
      return { ok: true, child, receipt: { ...RC, ...options.receipt }, kill: () => { kills++; } };
    },
    ...options.deps,
  });
  const out = o => child.stdout.write(JSON.stringify(o) + '\n');
  const begin = () => { out({ type: 'thread.started', thread_id: SID }); out({ type: 'turn.started' }); };
  async function door() { for (const verb of ['op.status', 'fleet.list']) await seams.at(-1).opts.dispatch(verb, {}); }
  async function complete({ calls = true, code = 0, completed = true } = {}) {
    begin(); if (calls) await door();
    out({ type: 'item.completed', item: { type: 'agent_message', text: 'Two workers are running.' } });
    if (completed) out({ type: 'turn.completed', usage: { input_tokens: 11, output_tokens: 4 } });
    child.emit('close', code); await tick();
  }
  t.after(() => brain.stop());
  return { brain, root, cwd, probeFile, probe, legacy, auth, launches, seams, frames, out, begin, door, complete,
    native: v => { native = v; }, kills: () => kills, get child() { return child; } };
}

test('9.2: start is zero-turn; one checked turn proves native settings and actual door calls; Claude state survives', async t => {
  const r = rig(t);
  const start = await r.brain.start({ helm: 'codex' });
  assert.equal(start.ok, true, start.reason); assert.equal(start.turns, 0); assert.equal(r.launches.length, 0);
  assert.equal(r.brain.status().selfCheck, null); assert.equal(r.brain.status().state, 'idle');
  assert.equal((await r.brain.say({ text: 'hello', clientMsgId: 'x' })).status, 'refused');
  const check = await r.brain.say({ selfCheck: true, clientMsgId: 'check-1' });
  assert.equal(check.ok, true, check.reason); assert.equal(r.launches.length, 1);
  assert.match(r.child.text, /helm_status and mcp__mothership__fleet_list/);
  await r.complete();
  assert.equal(r.brain.status().selfCheck.ok, true, JSON.stringify(r.brain._verdict()));
  assert.equal(r.brain.status().state, 'idle'); assert.equal(r.brain.status().pid, null); assert.deepEqual(r.brain.pids(), []);
  assert.equal(r.brain._state().sessionId, CLAUDE_SID); assert.equal(r.brain._state().model, 'sonnet');
  assert.deepEqual(r.brain._state().lastSelfCheck, r.legacy.lastSelfCheck);
  assert.equal(r.brain._state().helms.codex.threadId, SID);
  assert.equal(r.brain.status().usage.pct7d, 8); assert.equal(r.brain.status().helms.claude.usage.pct7d, 100);
  const said = await r.brain.say({ text: 'what next?', clientMsgId: 'say-2' });
  assert.equal(said.ok, true, said.reason);
  assert.deepEqual(r.launches[1].args.slice(0, 4), ['exec', 'resume', SID, '-']);
  assert.equal(r.seams.length, 2); assert.equal(r.seams[0].stopped, true);
  r.begin();
  let desk = r.brain.desk({});
  assert.equal(desk.states[said.saidId], 'started');
  assert.equal(desk.turns.some(x => x.saidId === said.saidId && x.echoUuid), false);
  r.out({ type: 'item.completed', item: { type: 'agent_message', text: 'A real answer.' } });
  r.out({ type: 'turn.completed', usage: { output_tokens: 4 } }); r.child.emit('close', 0); await tick();
  desk = r.brain.desk({});
  assert.equal(desk.states[said.saidId], 'done');
  const reply = desk.turns.find(x => x.kind === 'reply' && x.saidId === said.saidId);
  assert.equal(reply.text, 'A real answer.'); assert.equal(reply.footer.helm, 'codex'); assert.equal(reply.footer.costUsdTurn, null);
  assert.equal(r.frames.some(f => f.frame === 'op.hasit'), false);
});

test('9.2: configuration listing is not a door proof; wrong native settings and incomplete exits fail closed', async t => {
  for (const scenario of ['no-door', 'wrong-model', 'no-record', 'nonzero', 'no-completion']) {
    await t.test(scenario, async t => {
      const r = rig(t);
      if (scenario === 'wrong-model') r.native({ model: 'wrong' });
      if (scenario === 'no-record') r.native({ ok: false, reason: 'native record absent' });
      assert.equal((await r.brain.start({ helm: 'codex' })).ok, true);
      assert.equal((await r.brain.say({ selfCheck: true, clientMsgId: 'check' })).ok, true);
      await r.complete({ calls: scenario !== 'no-door', code: scenario === 'nonzero' ? 1 : 0, completed: scenario !== 'no-completion' });
      assert.equal(r.brain.status().selfCheck.ok, false);
      assert.equal(r.brain.status().state, 'stopped-by-selfcheck');
      assert.equal((await r.brain.say({ text: 'do work', clientMsgId: 'work' })).status, 'refused');
      assert.deepEqual(r.brain._state().lastSelfCheck, r.legacy.lastSelfCheck);
    });
  }
});

test('Codex upgrade resumes the same native thread without mistaking its birth version for the running executable',async t=>{
  const r=rig(t);r.probe.exe.version='codex-cli 0.162.0-alpha.17.2';fs.writeFileSync(r.probeFile,JSON.stringify(r.probe));
  const start=await r.brain.start({helm:'codex',resume:true});assert.equal(start.ok,true);assert.equal(start.selfCheckCarriedOver,false);
  assert.equal((await r.brain.say({selfCheck:true,clientMsgId:'upgrade-check'})).ok,true);await r.complete();
  const verdict=r.brain._verdict();assert.equal(verdict.ok,true,JSON.stringify(verdict));
  assert.equal(verdict.record.cliVersion,'0.162.0-alpha.2');assert.equal(verdict.launch.cliVersion,'0.162.0-alpha.17.2');assert.equal(verdict.launch.executableVerified,true);
  assert.equal(r.brain._state().helms.codex.selfCheck.cliVersion,'0.162.0-alpha.17.2');
  r.brain.stop();const n=r.launches.length;assert.equal((await r.brain.start({helm:'codex',resume:true})).selfCheckCarriedOver,true);assert.equal(r.launches.length,n);
});

test('Codex version evidence still rejects mismatched new sessions and executable changes during a resumed turn',async t=>{
  for(const scenario of ['new-session','exe-changed'])await t.test(scenario,async t=>{
    const r=rig(t);r.probe.exe.version='codex-cli 0.162.0-alpha.17.2';fs.writeFileSync(r.probeFile,JSON.stringify(r.probe));
    assert.equal((await r.brain.start({helm:'codex',resume:scenario==='exe-changed'})).ok,true);
    assert.equal((await r.brain.say({selfCheck:true,clientMsgId:scenario})).ok,true);
    if(scenario==='exe-changed')r.brain.configure({statFile:()=>({isFile:()=>true,size:11,mtimeMs:21})});
    await r.complete();assert.equal(r.brain.status().selfCheck.ok,false);
    assert.ok(r.brain._verdict().failures.some(f=>f.check===(scenario==='new-session'?'version':'executable')));
  });
});

test('9.2: API auth, moved exe, stale probe and non-limited launches cannot receive a prompt', async t => {
  for (const scenario of ['key', 'moved', 'probe', 'launch']) await t.test(scenario, async t => {
    const r = rig(t, scenario === 'launch' ? { receipt: { elevationType: 'default' } } : {});
    if (scenario === 'key') r.auth.OPENAI_API_KEY = 'fixture';
    if (scenario === 'moved') r.brain.configure({ statFile: () => ({ isFile: () => true, size: 11, mtimeMs: 20 }) });
    if (scenario === 'probe') fs.writeFileSync(r.probeFile, JSON.stringify({ ...r.probe, ok: false }));
    const s = await r.brain.start({ helm: 'codex' });
    if (scenario === 'launch') {
      assert.equal(s.ok, true); assert.equal((await r.brain.say({ selfCheck: true })).ok, false);
      assert.equal(r.child.text, ''); assert.equal(r.kills(), 1);
    } else { assert.equal(s.ok, false, scenario); assert.equal(r.launches.length, 0); }
  });
});

test('busy Codex queues a second send; Stop kills only its child and never invents interrupt acknowledgement', async t => {
  const r = rig(t);
  await r.brain.start({ helm: 'codex' }); await r.brain.say({ selfCheck: true }); await r.complete();
  const msg = await r.brain.say({ text: 'work', clientMsgId: 'first' }); r.begin();
  const again = await r.brain.say({ text: 'steer', clientMsgId: 'second' });
  assert.equal(again.queued, true); assert.equal(r.brain.desk({}).states[again.saidId], 'queued');
  assert.equal((await r.brain.interrupt({})).acked, false);
  assert.deepEqual(r.brain.pids(), [4242, 4141]);
  assert.equal(r.brain.stop().how, 'kill-own-turn'); assert.equal(r.kills(), 1);
  assert.equal(r.brain.desk({}).states[msg.saidId], 'stopped'); assert.equal(r.brain.status().state, 'off');
  assert.equal(r.brain.desk({}).states[again.saidId], 'stopped');
  assert.deepEqual(r.brain.pids(), []);
  // Late events cannot resurrect the stopped message or make CARL idle.
  r.out({ type: 'turn.completed' }); r.child.emit('close', 0);
  assert.equal(r.brain.status().state, 'off');
});

test('9.2: native evidence reads only this thread and a fresh turn; secrets are reduced to booleans', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'sessions', '2026', '10', '09'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-test-${SID}.jsonl`);
  const rows = [ { type: 'session_meta', payload: { id: SID, cli_version: '0.162.0-alpha.2', model_provider: 'openai', secret: 'not-returned' } },
    { type: 'turn_context', timestamp: new Date(NOW).toISOString(), payload: { model: 'gpt-6-astra', cwd: 'C:\\desk', approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' }, turn_id: 't' } } ];
  fs.writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  const r = turn.readRecord({ home: root, threadId: SID, sentAt: NOW });
  assert.equal(r.ok, true); assert.equal(r.model, 'gpt-6-astra'); assert.equal(JSON.stringify(r).includes('not-returned'), false);
  assert.equal(turn.readRecord({ home: root, threadId: SID, sentAt: NOW + 10000 }).ok, false);
  assert.equal(turn.findRecord(root, '../bad'), null);
  assert.equal(turn.authProof(root, () => '{"auth_mode":"api_key","OPENAI_API_KEY":"fixture"}').ok, false);
  const args = turn.argsFor({ threadId: SID, nodeExe: 'C:\\node.exe', serverPath: 'C:\\door.mjs' });
  for (const f of turn.DISABLED) assert.ok(args.includes(f));
  assert.equal(args.includes('browser_use'), false); assert.equal(args.includes('computer_use'), false);
  assert.ok(args.includes("mcp_servers.mothership.env_vars=['MOTHERSHIP_OP_TOKEN']"));
  assert.ok(args.includes('--ignore-user-config')); assert.ok(args.includes('--ignore-rules'));
});

test('9.2: Stop wins a pending launch, with no stdin and no resurrected process', async t => {
  const r = rig(t);
  await r.brain.start({ helm: 'codex' });
  let release, called = false, killed = 0;
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  let text = ''; child.stdin = new Writable({ write(c, enc, cb) { text += c; cb(); } });
  r.brain.configure({ launchHeld: () => { called = true; return new Promise(resolve => { release = resolve; }); } });
  const pending = r.brain.say({ selfCheck: true, clientMsgId: 'pending' });
  for (let n = 0; !called && n < 10; n++) await tick();
  assert.equal(called, true);
  r.brain.stop();
  release({ ok: true, child, receipt: RC, kill: () => { killed++; } });
  assert.equal((await pending).ok, false);
  assert.equal(killed, 1); assert.equal(text, ''); assert.deepEqual(r.brain.pids(), []);
  assert.equal(r.brain._held.status().state, 'off');
});

test('9.2: simultaneous messages, a running probe and an untrusted MCP ancestry cannot race a live turn', async t => {
  const r = rig(t);
  await r.brain.start({ helm: 'codex' });
  const first = r.brain.say({ selfCheck: true, clientMsgId: 'first' });
  const second = await r.brain.say({ selfCheck: true, clientMsgId: 'second' });
  assert.equal(second.status, 'busy'); assert.equal((await first).ok, true);
  assert.equal((await r.brain.start({ helm: 'codex', probe: true })).status, 'busy');
  assert.equal(r.launches.length, 1);
  r.brain.configure({ processTree: async () => [{ pid: 33, name: 'node.exe', ppid: RC.childPid }] });
  assert.equal((await r.seams[0].opts.verifyPid({ pid: 33 })).ok, true);
  r.brain.configure({ processTree: async () => [{ pid: 33, name: 'node.exe', ppid: 999 }] });
  assert.equal((await r.seams[0].opts.verifyPid({ pid: 33 })).ok, false);
  await r.complete();
  assert.equal(r.brain.status().selfCheck.ok, true);
});

test('9.2: the desk rejects an invented start or mismatched reply receipt', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-said-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const desk = createDesk({ dataDir: dir }); t.after(() => desk.close());
  const id = desk.claimClientDoor().say({ text: 'x', clientMsgId: 'y' }).saidId;
  assert.equal(desk.mark(id, 'started', { threadId: SID, sendId: 's' }).ok, false);
  desk.mark(id, 'sent'); assert.equal(desk.mark(id, 'done', { resultId: 'r' }).ok, false);
  assert.equal(desk.mark(id, 'started', { threadId: SID, sendId: 's' }).ok, true);
  assert.equal(desk.mark(id, 'replying', { threadId: SID, sendId: 'different' }).ok, false);
  assert.equal(desk.mark(id, 'done', { resultId: 'r' }).ok, true);
});
