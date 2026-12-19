'use strict';
// Faked ACP only: these tests never launch OpenCode, open a real native
// database or send a model prompt.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const { createBrain, OPERATOR_CLAUDE_MD } = require('./brain');
const oc = require('./opencode-helm');
const setup = require('./opencode-setup');
const codex = require('./codex-turn');
const { createOcHeld } = require('./opencode-held');
const SID = 'ses_ed8467f79ffe4YLZLntLqIdU1B';
const CID = '00000000-0000-4000-8000-000000000001';
const XID = '00000000-0000-4000-8000-000000000002';
const EXE = 'C:\\fake\\opencode.exe', XEXE = 'C:\\fake\\codex.exe';
const RC = { childPid: 4242, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited' };
const NOW = Date.UTC(2026, 9, 10, 23);
const tick = () => new Promise(r => setImmediate(r));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const WITNESS = `CARL_CONTEXT: ${oc.PROFILE_RECEIPT}\nCARL_RULES: ${oc.RULES_RECEIPT}`;
const doorTools = () => [{ tool: 'mothership_helm_status', status: 'completed', error: null }, { tool: 'mothership_fleet_list', status: 'completed', error: null }];
const configOptions = (model, mode) => [{ id: 'model', currentValue: model }, { id: 'mode', currentValue: mode }];

function rig(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carl-oc-helm-'));
  const dataDir = path.join(root, 'data'), cwd = path.join(root, 'desk'), houseRules = path.join(root, 'house.md'), ocRoot = path.join(cwd, '.carl-opencode');
  for (const d of [dataDir, cwd, ocRoot]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(houseRules, 'House rules fixture.\n');
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), OPERATOR_CLAUDE_MD);
  const serverPath = path.join(__dirname, 'mcp-server.mjs');
  const hash = setup.fingerprint({ root: ocRoot, cwd, houseRules, nodeExe: process.execPath, serverPath });
  const probe = { ok: true, at: NOW, turns: 0, setupOnly: true, cwd, model: setup.MODEL, exe: { path: EXE, size: 10, mtimeMs: 20 }, cliVersion: setup.VERSION, env: { clean: true },
    launch: { mediumLimited: true }, door: { configured: true, setupConnectionVerified: true, toolCalls: 0, executionVerified: false },
    resume: { ok: true, sessionId: 'ses_setup0000000000000000000000' }, launchHash: hash, failures: [] };
  fs.writeFileSync(path.join(dataDir, 'opencode-probe.json'), JSON.stringify(probe));
  fs.writeFileSync(path.join(dataDir, 'codex-probe.json'), JSON.stringify({ ok: true, cwd, model: 'gpt-6-astra', exe: { path: XEXE, size: 10, mtimeMs: 20, version: 'codex-cli 0.162.0-alpha.2' }, env: { clean: true }, launch: { mediumLimited: true }, login: { mode: 'chatgpt' }, door: { mounted: true } }));
  const proof = { ok: true, at: NOW, threadId: SID, launchHash: hash, cliVersion: setup.VERSION, cliStamp: probe.exe };
  const legacy = { sessionId: CID, model: 'sonnet', lastSelfCheck: { ok: true, at: 111, sessionId: CID }, helms: { codex: { threadId: XID, model: 'gpt-6-astra' }, antigravity: { threadId: '00000000-0000-4000-8000-000000000003' } } };
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ ...legacy, ...(options.state ? options.state(proof) : {}) }));
  let settings = {}, now = NOW, xp = 8, refreshes = [], child, ledgerReads = [];
  const launches = [], seams = [], frames = [];
  const ledger = exclude => {
    ledgerReads.push(exclude || null);
    if (settings.ledgerThrows) throw Error('native database locked');
    if (!exclude) return { readOnly: true, sessionId: SID, directory: cwd, ids: ['msg_before'], user: 0, assistant: 0, completed: 0, agents: [], models: [], error: null, tools: [], cost: 0 };
    return { readOnly: true, sessionId: SID, directory: settings.nativeElsewhere ? root : cwd, ids: ['msg_before', 'msg_user', 'msg_assistant'], user: 1, assistant: 1,
      completed: settings.nativeIncomplete ? 0 : 1, agents: [settings.nativeAgent || setup.AGENT], models: [setup.MODEL], error: settings.nativeError || null,
      tools: settings.nativeTools || doorTools(), cost: 0 };
  };
  const brain = createBrain({ dataDir, operatorDir: cwd, houseRules, codexHome: path.join(root, 'codex'), cfg: { operator: { enabled: true } }, log: () => {}, now: () => now, send: f => frames.push(f),
    bridgeToken: cb => cb({ il: 'High', elevated: true }), resolveOpencode: () => EXE, resolveCodex: () => XEXE, statFile: () => ({ isFile: () => true, size: 10, mtimeMs: 20 }),
    readTextFile: f => path.basename(f) === 'auth.json' ? JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture' } }) : fs.readFileSync(f, 'utf8'),
    readOpencodeLedger: (dir, id, opts) => { assert.equal(path.resolve(dir), path.resolve(ocRoot)); assert.equal(id, SID); return ledger(opts?.exclude); },
    usageMeter: () => ({ pct5h: 100, pct7d: 100, capped: true, checkedAt: now }), refreshUsage: async vendor => refreshes.push(vendor),
    codexMeter: () => ({ pct7d: xp, capped: xp >= 97, checkedAt: now }), refreshCodexUsage: async () => refreshes.push('codex'), helmHeadroom: async () => ({ verdict: 'tight' }),
    createSeam: opts => { const s = { opts, stopped: false, start: async () => { if (!settings.noDoor) opts.onState({ state: 'connected' }); return { ok: !settings.noDoor }; }, stop: () => { s.stopped = true; }, status: () => ({ state: s.stopped ? 'stopped' : settings.noDoor ? 'dialling' : 'connected' }) }; seams.push(s); return s; },
    dispatch: async () => ({ ok: true, status: 'done', peers: [] }),
    launchHeld: async a => {
      child = new EventEmitter(); child.pid = 4141; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.requests = [];
      const c = child, l = { ok: true, args: a, child: c, receipt: { ...RC, ...settings.receipt }, killed: 0, kill() { this.killed++; } };
      launches.push(l);
      const reply = (id, result) => c.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
      c.stdin = new Writable({ write(b, e, cb) {
        if (a.exe === XEXE) { c.prompt = (c.prompt || '') + String(b); cb(); return; }
        const q = JSON.parse(String(b)); c.requests.push(q);
        const opts = configOptions(settings.badModel ? 'opencode/paid' : setup.MODEL, settings.badMode ? 'build' : setup.AGENT);
        const results = { initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'OpenCode', version: settings.version || setup.VERSION } },
          'session/new': { sessionId: SID, configOptions: opts }, 'session/load': { configOptions: opts }, 'session/set_config_option': { configOptions: opts } };
        if (q.method === 'session/load') c.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD REPLAY' } } } }) + '\n');
        cb();
        if (settings.holdInit && q.method === 'initialize') return;
        if (q.method in results) setImmediate(() => { reply(q.id, results[q.method]); if (settings.noDoor && q.method === 'session/set_config_option' && q.params.configId === 'mode') c.emit('close', 1); });
      } });
      return l;
    }, ...options.deps });
  const out = v => child.stdout.write(JSON.stringify(v) + '\n');
  const activity = (text = 'An actual answer.') => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  const toolCall = (title, kind = 'other') => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'tool_call', toolCallId: `call-${title}`, title, kind, status: 'pending' } } });
  const settle = async () => { for (let i = 0; i < 1200 && brain._held.status().held; i++) await sleep(5); await tick(); await tick(); };
  async function complete({ calls = true, stopReason = 'end_turn', error, active = true, witness = true } = {}) {
    if (calls) for (const v of ['op.status', 'fleet.list']) await seams.at(-1).opts.dispatch(v, {});
    if (active) activity(witness ? `An actual answer.\n${WITNESS}\n` : 'An actual answer without its witnesses.');
    const q = child.requests.find(x => x.method === 'session/prompt');
    out(error ? { jsonrpc: '2.0', id: q.id, error: { code: -1, message: error } } : { jsonrpc: '2.0', id: q.id, result: { stopReason } });
    await settle();
  }
  function proveOc() { brain._state().helms.opencode = { threadId: SID, model: setup.MODEL, selfCheck: proof }; }
  function proveCodex() { brain._state().helms.codex.selfCheck = { ok: true, at: NOW, threadId: XID, launchHash: codex.launchHash({ cwd, model: 'gpt-6-astra', effort: 'medium', nodeExe: process.execPath, serverPath }), cliVersion: '0.162.0-alpha.2', cliStamp: { path: XEXE, size: 10, mtimeMs: 20 } }; }
  t.after(() => { brain.stop(); assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep)); fs.rmSync(root, { recursive: true, force: true }); });
  return { brain, root, cwd, houseRules, probe, proof, hash, legacy, frames, seams, launches, ledgerReads, activity, toolCall, complete, settle, proveOc, proveCodex, refreshes,
    setup: s => { settings = s; }, xp: p => { xp = p; }, advance: ms => { now += ms; }, get child() { return child; } };
}

test('OpenCode: an explicit start selects the built helm with zero turns; the checked turn keeps other conversations and later turns load the native session without replaying it', async t => {
  const r = rig(t); const s = await r.brain.start({ helm: 'opencode' }); assert.equal(s.ok, true, s.reason); assert.equal(s.turns, 0); assert.equal(r.launches.length, 0);
  assert.match(s.note, /required self-check/); assert.equal(r.brain.status().helm, 'opencode'); assert.equal(r.brain.status().helms.opencode.built, true);
  assert.equal(r.brain.status().usage.source, 'unverified'); assert.match(r.brain.status().usage.note, /No zero-model quota reader/); assert.deepEqual(r.brain.status().capabilities, oc.CAPABILITIES);
  assert.equal((await r.brain.say({ text: 'work', clientMsgId: 'blocked' })).ok, false);
  assert.equal((await r.brain.say({ selfCheck: true, clientMsgId: 'check' })).ok, true); await r.complete();
  assert.equal(r.brain.status().selfCheck.ok, true, JSON.stringify(r.brain._verdict())); assert.equal(r.brain.status().state, 'idle'); assert.deepEqual(r.brain.pids(), []);
  assert.ok(r.child.requests.some(q => q.method === 'session/new')); assert.equal(r.launches[0].killed, 1); assert.deepEqual(r.ledgerReads, [null, ['msg_before']]);
  assert.equal(r.brain._state().sessionId, CID); assert.deepEqual(r.brain._state().lastSelfCheck, r.legacy.lastSelfCheck); assert.equal(r.brain._state().helms.codex.threadId, XID);
  assert.equal(r.brain._state().helms.opencode.threadId, SID); const saved = JSON.parse(fs.readFileSync(path.join(r.root, 'data', 'opencode-selfcheck.json'), 'utf8'));
  assert.equal(saved.ok, true); assert.equal(saved.threadId, SID); assert.equal(saved.launchHash, r.hash); assert.equal(saved.record.contextReceipt, oc.PROFILE_RECEIPT); assert.equal(saved.record.rulesReceipt, oc.RULES_RECEIPT);
  const said = await r.brain.say({ text: 'next', clientMsgId: 'next' }); assert.equal(said.ok, true, said.reason);
  assert.ok(r.child.requests.some(q => q.method === 'session/load' && q.params.sessionId === SID)); assert.equal(r.frames.some(f => f.delta === 'OLD REPLAY'), false);
  const order = r.child.requests.map(q => q.method); assert.ok(order.indexOf('session/set_config_option') < order.indexOf('session/prompt'));
  assert.equal(r.brain.desk({}).states[said.saidId], 'sent'); r.activity(); await tick(); assert.equal(r.brain.desk({}).states[said.saidId], 'replying');
  r.toolCall('mothership_helm_status'); await r.complete(); assert.equal(r.brain.desk({}).states[said.saidId], 'done');
  const rows = r.brain.desk({}).turns; assert.ok(rows.some(x => x.state === 'started' && x.receiptBasis === 'opencode-agent-activity')); assert.equal(rows.some(x => x.echoUuid), false);
  assert.equal(rows.find(x => x.kind === 'reply' && x.saidId === said.saidId).footer.helm, 'opencode');
  const done = r.frames.filter(f => f.kind === 'done').at(-1); assert.equal(done.isError, false); assert.deepEqual(done.proof.activity.streamTools, ['mothership_helm_status']);
  assert.deepEqual(r.refreshes, []); assert.equal(r.brain.status().lastInit.tools, null); assert.equal(r.brain.status().lastInit.apiKeySource, 'none');
});

test('OpenCode: version, model, mode, launch, door and native-record failures never receive a prompt', async t => {
  for (const bad of [{ version: '1.18.3' }, { badModel: true }, { badMode: true }, { receipt: { elevationType: 'default' } }, { noDoor: true }, { ledgerThrows: true }]) await t.test(JSON.stringify(bad), async t => {
    const r = rig(t); await r.brain.start({ helm: 'opencode' }); r.setup(bad); assert.equal((await r.brain.say({ selfCheck: true })).ok, false);
    assert.equal(r.child.requests.some(q => q.method === 'session/prompt'), false); assert.ok(r.launches.every(l => l.killed === 1));
    // A launch refused during the required check is a failed check: CARL stops rather than idling unproven.
    assert.equal(r.brain.status().helm, 'opencode'); assert.equal(r.brain.status().state, 'stopped-by-selfcheck'); assert.equal(r.brain.status().selfCheck.ok, false);
  });
});

test('OpenCode: the self-check requires actual door calls, both witnesses, a clean native tool ledger and a completed native turn', async t => {
  const cases = [['calls', { calls: false }, /op\.status/], ['cancelled', { stopReason: 'cancelled' }, /cancelled/], ['rpc-error', { error: 'request failed' }, /request failed/],
    ['no-witness', { witness: false }, /receipt code/], ['native-tool', {}, /context-tools/, { nativeTools: [...doorTools(), { tool: 'read', status: 'completed', error: null }] }],
    ['provider', {}, /ApiError: 429 too many requests/, { nativeError: { name: 'ApiError', message: '429 too many requests' } }],
    ['incomplete', {}, /native-turn/, { nativeIncomplete: true }], ['foreign-agent', {}, /native-agent/, { nativeAgent: 'build' }], ['elsewhere', {}, /native-desk/, { nativeElsewhere: true }]];
  for (const [name, done, why, native] of cases) await t.test(name, async t => {
    const r = rig(t); await r.brain.start({ helm: 'opencode' }); if (native) r.setup(native);
    assert.equal((await r.brain.say({ selfCheck: true })).ok, true); await r.complete(done);
    assert.equal(r.brain.status().selfCheck.ok, false); assert.match(JSON.stringify(r.brain.status().selfCheck.failures), why);
    assert.equal(r.brain.status().state, 'stopped-by-selfcheck'); assert.equal((await r.brain.say({ text: 'work', clientMsgId: 'refused' })).ok, false);
    assert.equal(r.launches.length, 1); assert.equal(r.launches[0].killed, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(r.root, 'data', 'opencode-selfcheck.json'), 'utf8')); assert.equal(saved.ok, false);
  });
});

test('OpenCode: a provider error in the native record fails an ordinary turn honestly and withdraws the pass', async t => {
  const r = rig(t); r.proveOc(); assert.equal((await r.brain.start({ helm: 'opencode', resume: true })).selfCheckCarriedOver, true);
  r.setup({ nativeError: { name: 'ApiError', message: 'Zen refused: Bearer private-fixture-token' } });
  const a = await r.brain.say({ text: 'work', clientMsgId: 'a' }); assert.equal(a.ok, true, a.reason); await r.complete();
  const done = r.frames.filter(f => f.kind === 'done').at(-1); assert.equal(done.isError, true); assert.match(done.terminalReason, /provider: ApiError: Zen refused: Bearer \*\*\*/);
  assert.equal(JSON.stringify(done).includes('private-fixture-token'), false); assert.equal(r.brain.desk({}).states[a.saidId], 'failed');
  assert.equal(r.brain.status().selfCheck.ok, false); assert.equal(r.brain._state().helms.opencode.selfCheck.ok, false);
});

test('OpenCode: busy queues a second message, Stop owns its process, and resume carries only an unchanged check', async t => {
  const r = rig(t); r.proveOc(); assert.equal((await r.brain.start({ helm: 'opencode', resume: true })).selfCheckCarriedOver, true);
  const a = await r.brain.say({ text: 'work', clientMsgId: 'a' }); r.activity(); await tick(); const b = await r.brain.say({ text: 'other', clientMsgId: 'b' }); assert.equal(b.queued, true);
  assert.equal(r.brain.desk({}).states[b.saidId], 'queued'); assert.equal((await r.brain.interrupt({})).acked, false);
  assert.equal(r.brain.stop().how, 'kill-own-turn'); assert.equal(r.launches[0].killed, 1); assert.equal(r.brain.desk({}).states[a.saidId], 'stopped');
  assert.equal(r.brain.desk({}).states[b.saidId], 'stopped');
  r.activity('late'); assert.equal(r.brain.status().state, 'off'); assert.equal((await r.brain.start({ resume: true })).selfCheckCarriedOver, true);
  r.brain.stop(); fs.appendFileSync(r.houseRules, '# changed\n'); const no = await r.brain.start({ resume: true }); assert.equal(no.ok, false); assert.match(no.reason, /no longer matches/);
});

test('OpenCode: Stop ends its owned process while the session is opening, before a prompt', async t => {
  const r = rig(t); await r.brain.start({ helm: 'opencode' }); r.setup({ holdInit: true });
  const pending = r.brain.say({ selfCheck: true });
  for (let i = 0; i < 100 && !r.child?.requests.some(q => q.method === 'initialize'); i++) await tick();
  assert.ok(r.child.requests.some(q => q.method === 'initialize')); assert.deepEqual(r.brain.pids(), [4242, 4141]);
  r.brain.stop(); assert.equal((await pending).ok, false); assert.equal(r.launches[0].killed, 1);
  assert.equal(r.child.requests.some(q => q.method === 'session/prompt'), false); assert.deepEqual(r.brain.pids(), []);
  assert.equal(r.brain._held.status().state, 'off');
});

test('OpenCode: an unproven backup is skipped; a proved backup catches a Codex cap; manual pinning prevents walk-up', async t => {
  const r = rig(t); r.proveCodex(); r.xp(100);
  const no = await r.brain.start({ helm: 'codex', resume: true }); assert.equal(no.ok, false); assert.equal(r.launches.length, 0);
  r.proveOc(); const yes = await r.brain.start({ helm: 'codex', resume: true }); assert.equal(yes.ok, true, yes.reason);
  assert.equal(r.brain.status().helm, 'opencode'); assert.equal(r.brain.status().helmReason, 'cap'); assert.equal(r.launches.length, 0);
  for (const caller of ['operator', 'telegram']) assert.equal((await r.brain.start({ helm: 'opencode', caller })).ok, false);
  r.brain.stop(); await r.brain.start({ helm: 'opencode', resume: true }); r.xp(8);
  assert.equal((await r.brain.say({ text: 'keep OpenCode', clientMsgId: 'pin' })).ok, true); assert.equal(r.brain.status().helm, 'opencode'); await r.complete();
});

test('OpenCode: automatic fallback walks back to proved Codex when Claude remains unavailable', async t => {
  const r = rig(t); r.proveCodex(); r.proveOc(); r.xp(100);
  assert.equal((await r.brain.start({ helm: 'codex', resume: true })).ok, true); assert.equal(r.brain.status().helm, 'opencode');
  r.xp(8); const a = await r.brain.say({ text: 'back to the preferred available helm', clientMsgId: 'back' });
  assert.equal(a.ok, true, a.reason); assert.equal(r.brain.status().helm, 'codex'); assert.equal(r.brain.status().helmReason, 'walk-up');
  assert.match(r.child.prompt, /back to the preferred available helm/); assert.equal(r.launches.length, 1);
});

test('OpenCode: an actual Codex cap replays the same message once on the proved backup', async t => {
  const r = rig(t); r.proveCodex(); r.proveOc(); await r.brain.start({ helm: 'codex', resume: true });
  const a = await r.brain.say({ text: 'preserve this request', clientMsgId: 'cap' }); r.xp(100);
  const c = r.child; c.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: XID }) + '\n');
  c.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your limit" } }) + '\n'); c.emit('close', 1);
  for (let i = 0; i < 100 && !r.child.requests?.some(q => q.method === 'session/prompt'); i++) await tick();
  assert.equal(r.brain.status().helm, 'opencode'); assert.ok(r.child.requests.some(q => q.method === 'session/prompt'));
  assert.equal(r.brain.desk({}).turns.filter(x => x.kind === 'said').length, 1); assert.equal(r.brain.desk({}).states[a.saidId], 'sent');
  await r.complete(); assert.equal(r.brain.desk({}).states[a.saidId], 'done'); assert.equal(r.brain._state().recoveryQueue.length, 0);
  assert.equal(r.frames.some(f => f.kind === 'failed' || (f.helm === 'opencode' && f.state === 'dead')), false);
});

test('OpenCode: a bridge restart reports the saved helm honestly and an explicit resume carries its check without a launch', async t => {
  const r = rig(t, { state: proof => ({ helm: 'opencode', helmReason: 'cap', helmSince: NOW - 1000, helms: { codex: { threadId: XID, model: 'gpt-6-astra' }, opencode: { threadId: SID, model: setup.MODEL, selfCheck: proof } } }) });
  assert.equal(r.brain.status().helm, 'opencode'); assert.equal(r.brain.status().state, 'off'); assert.equal(r.brain.status().helms.opencode.threadId, SID);
  const s = await r.brain.start({ resume: true }); assert.equal(s.ok, true, s.reason); assert.equal(s.selfCheckCarriedOver, true); assert.equal(r.launches.length, 0);
  assert.equal(r.brain.status().helmReason, 'cap'); assert.equal(r.brain.status().selfCheck.carriedOver, true);
});

test('OpenCode: replay cannot start a message, fast live activity stays after the stdin receipt, and a Stop during verification wins', async () => {
  const events = []; let notify, finish, kill = 0, verifying;
  const h = createOcHeld({ onEvent: (n, p) => events.push([n, p]), verifyTurn: () => new Promise(r => { verifying = r; }), launchTurn: async ({ onUpdate }) => {
    notify = onUpdate; onUpdate('session/update', { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replay' } } });
    return { ok: true, session: { sessionId: SID, model: setup.MODEL, cliVersion: setup.VERSION }, kill: () => kill++, rpc: { close() {}, call(method, p, ms, onSent) { notify('session/update', { sessionId: SID, update: { sessionUpdate: 'agent_thought_chunk' } }); onSent(); return new Promise(r => { finish = r; }); } } };
  } });
  h.start({ model: setup.MODEL }); assert.equal((await h.write('said', 'hello')).sent, true);
  assert.ok(events.findIndex(([n]) => n === 'op.sent') < events.findIndex(([n]) => n === 'op.started')); assert.equal(events.some(([, p]) => p.delta === 'replay'), false);
  finish({ stopReason: 'end_turn' }); await tick(); assert.equal(typeof verifying, 'function'); assert.equal(h.status().state, 'busy');
  assert.equal(h.stop().how, 'kill-own-turn'); verifying({ ok: true }); await tick();
  const done = events.filter(([n]) => n === 'op.done'); assert.equal(done.length, 1); assert.equal(done[0][1].status, 'stopped'); assert.equal(kill, 1); assert.equal(h.status().state, 'off');
  notify('session/update', { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } } });
  assert.equal(events.filter(([n]) => n === 'op.done').length, 1);
});

test('OpenCode: the self-check names the real door tools as 1.18.34 exposes them (<server>_<tool>) and nothing else passes its scope', async () => {
  const { TOOLS, SERVER_NAME } = await import('./mcp-server.mjs');
  const cfg = setup.configuration({ cwd: '/desk', houseRules: '/house.md', nodeExe: 'node', serverPath: '/s.mjs' }, () => 'fixture');
  assert.deepEqual(Object.keys(cfg.mcp), ['mothership']); assert.equal(SERVER_NAME, 'mothership'); // the prefix OpenCode gives the model
  const names = TOOLS.map(t => t.name);
  for (const name of ['helm_status', 'fleet_list']) {
    assert.ok(names.includes(name), `${name} must be a real door tool`);
    assert.ok(oc.DOOR_TOOL.test(name) && oc.DOOR_TOOL.test(`mothership_${name}`), name);
    assert.ok(oc.SELF_CHECK.includes(`mothership_${name}`), `the check must name mothership_${name}`);
    assert.equal(TOOLS.find(t => t.name === name).inputSchema.required?.length || 0, 0, 'empty arguments must remain valid');
  }
  for (const name of names.filter(n => !['helm_status', 'fleet_list'].includes(n))) assert.equal(oc.DOOR_TOOL.test(`mothership_${name}`), false, `${name} must not pass the self-check scope`);
});

test('OpenCode: the turn transport refuses foreign and client-side requests, and the helpers fail closed', async () => {
  const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); const written = []; c.stdin = new Writable({ write(b, e, cb) { written.push(JSON.parse(String(b))); cb(); } });
  const rpc = oc.createRpc(c); await assert.rejects(rpc.call('session/cancel', {}), /forbids/); await assert.rejects(rpc.call('fs/read_text_file', {}), /forbids/);
  assert.equal(rpc.notify('session/cancel', { sessionId: SID }), true); assert.equal(rpc.notify('session/prompt', {}), false);
  c.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'agent-1', method: 'session/request_permission', params: {} }) + '\n'); await tick();
  assert.deepEqual(written.at(-1).error.code, -32601); assert.equal(written.at(-1).id, 'agent-1');
  const pending = rpc.call('initialize', {}); c.stdout.write('not json\n'); await assert.rejects(pending, /invalid protocol JSON/); assert.equal(rpc.closed, true);
  assert.throws(() => oc.argsFor('relative'), /absolute/); assert.deepEqual(oc.argsFor(path.resolve('/desk')), ['acp', '--cwd', path.resolve('/desk'), '--pure']);
  const ready = { hash: 'h', version: setup.VERSION, exe: { path: EXE, size: 10, mtimeMs: 20 } }, saved = { ok: true, at: NOW, threadId: SID, launchHash: 'h', cliVersion: setup.VERSION, cliStamp: ready.exe };
  assert.equal(oc.carry(saved, ready, SID).ok, true); assert.equal(oc.carry({ ...saved, launchHash: 'x' }, ready, SID).ok, false); assert.equal(oc.carry(saved, ready, 'ses_other0000000000000000000').ok, false);
  assert.equal(oc.carry({ ...saved, cliStamp: { ...ready.exe, size: 11 } }, ready, SID).ok, false);
  for (const name of ['helm_status', 'mothership_helm_status', 'mothership_fleet_list']) assert.ok(oc.DOOR_TOOL.test(name), name);
  for (const name of ['read', 'bash', 'mothership_fleet_close', 'other_helm_status']) assert.equal(oc.DOOR_TOOL.test(name), false, name);
  const base = { receipt: RC, envClean: true, privateRoot: true, cwd: '/desk', doorVerified: true, doorCalls: [{ verb: 'op.status', ok: true }, { verb: 'fleet.list', ok: true }],
    session: { sessionId: SID, model: setup.MODEL, agent: setup.AGENT, cliVersion: setup.VERSION } };
  const native = { readOnly: true, sessionId: SID, directory: '/desk', user: 1, assistant: 1, completed: 1, agents: [setup.AGENT], models: [setup.MODEL], error: null, tools: doorTools(), cost: 0 };
  assert.equal(oc.judge({ ...base, ledger: native }, { selfCheck: true, response: WITNESS }).ok, true);
  assert.match(JSON.stringify(oc.judge({ ...base, ledger: { reason: 'locked' } }).failures), /could not be read: locked/);
  assert.match(JSON.stringify(oc.judge({ ...base, ledger: { ...native, tools: [{ tool: 'bash' }] } }, { selfCheck: true, response: WITNESS }).failures), /context-tools.*bash/);
  assert.match(JSON.stringify(oc.judge({ ...base, doorCalls: [...base.doorCalls, { verb: 'fleet.close', ok: true }], ledger: native }, { selfCheck: true, response: WITNESS }).failures), /check-scope/);
  assert.equal(oc.judge({ ...base, ledger: native }, { selfCheck: false, response: '' }).ok, true);
  assert.match(oc.SELF_CHECK, /mothership_helm_status/); assert.equal(oc.SELF_CHECK.includes(oc.PROFILE_RECEIPT), false); assert.equal(oc.SELF_CHECK.includes(oc.RULES_RECEIPT), false);
  const cfg = setup.configuration({ cwd: '/desk', houseRules: '/house.md', nodeExe: 'node', serverPath: '/s.mjs' }, () => 'fixture');
  assert.ok(cfg.agent[setup.AGENT].prompt.startsWith(`You are CARL, the Mothership desk operator. Native delegation is disabled; use the mothership door for fleet operations.\nYour CARL OpenCode profile receipt is ${oc.PROFILE_RECEIPT}.`));
  assert.ok(cfg.agent[setup.AGENT].prompt.endsWith(`Your attached CARL and house rules receipt is ${oc.RULES_RECEIPT}.\n`));
});
