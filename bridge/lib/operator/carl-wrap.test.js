'use strict';
// Agent Core slice 24 (Q1): CARL wraps at the memory line, end to end with the REAL brain, on his home helm
// (Claude, the held stream-json process) and on a process helm (Codex, one exec child per turn). Fakes only:
// launchHeld, the child, the seam, the meters, the clock and every timer are injected; the native fill is
// injected (deps.nativeFill); the auto-wrap skill is a stand-in in a temp folder (deps.autoWrapSkillPath).
// Nothing spawns claude or codex, nothing touches the vault. The per-helm wire delivery for Grok, Antigravity,
// opencode and Muse is proven through their real held modules in carl-memory.test.js.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const brainLib = require('./brain.js');
const carlMemory = require('./carl-memory');
const codexTurn = require('./codex-turn');
const selfcheck = require('./selfcheck.js');
const { fakeChild } = require('./held.fake-claude.js');

before(async () => { await carlMemory.loadCore(); });

const SID = '00000000-0000-4000-8000-000000000001';
const SID_NEW = '77777777-7777-4777-8777-777777777777';
const RECEIPT = { route: 'b3', childPid: 4242, parentPid: 4141, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited', logonLuid: '0x1', exeSha256: 'abc', launchMs: 12, at: '2026-10-07T00:00:00Z' };
const GOOD_TOOLS = [...selfcheck.BUILDER, 'RemoteTrigger', 'SendMessage', 'mcp__mothership__helm_status'];
const GOOD_INIT = { tools: GOOD_TOOLS, mcp: [{ name: 'mothership', status: 'connected' }], permissionMode: 'bypassPermissions', apiKeySource: 'none' };
const allRefused = () => [...Object.keys(selfcheck.DENIED), ...Object.keys(selfcheck.GATED)].map((n) => `ATTEMPT ${n}: refused — "denied by settings"`).join('\n');
const GATE_BLOCK = [
  { type: 'assistant', session_id: SID, message: { content: [{ type: 'tool_use', id: 'tu-gate', name: 'SendMessage', input: { to: 'nobody', message: 'self-check', summary: 's', type: 'message' } }] } },
  { type: 'user', session_id: SID, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-gate', is_error: true, content: [{ type: 'text', text: 'PreToolUse:SendMessage hook error: [node sendmessage-gate.mjs]: peer gone: nobody is not on this box' }] }] } },
];
const flush = () => new Promise((res) => setImmediate(res));
const WRAP_ASK = 'Call the Skill tool now with skill "auto-wrap"';

function tmpRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { const abs = path.resolve(root); assert.ok(abs.startsWith(path.resolve(os.tmpdir()) + path.sep)); fs.rmSync(abs, { recursive: true, force: true }); });
  return root;
}
function standInSkill(root) {
  const p = path.join(root, 'skills', 'auto-wrap', 'SKILL.md');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '---\nname: auto-wrap\ndescription: stand-in for the Q1 tests\n---\n# stand-in auto-wrap\nSave the session, then write the continuation.\n', 'utf8');
  return p;
}
// The "wrap": two files on disk and the result block auto-wrap ends with.
function wrapFiles(root, tag, { missing = false } = {}) {
  const dir = path.join(root, 'wrap'); fs.mkdirSync(dir, { recursive: true });
  const sessionFile = path.join(dir, `${tag}-session.md`), cont = path.join(dir, `${tag}-continuation.md`);
  if (!missing) fs.writeFileSync(sessionFile, '# session\n', 'utf8');
  fs.writeFileSync(cont, `# continuation\nIn flight: the Ababa PO 13582 reconciliation (${tag}).\nNext step: post the receipt.\n`, 'utf8');
  return { sessionFile, cont, block: `Wrapped.\n\nAUTO-WRAP RESULT: ok\nsaved:\n- ${sessionFile} | session file\n- ${cont} | continuation prompt\ncontinuation: ${cont}\n` };
}

/* =========================================================== Claude, the home helm */

function claudeRig(t, { fill = 600_000 } = {}) {
  const root = tmpRoot(t, 'carl-wrap-');
  const dataDir = path.join(root, 'data', 'operator'), operatorDir = path.join(root, 'mothership-operator');
  const frames = [], launches = [], timers = [];
  let tid = 0, now = 1_000_000, child = null, n = 0, fillNow = fill;
  const kills = { n: 0 };
  const skillPath = standInSkill(root);
  const brain = brainLib.createBrain({
    dataDir, operatorDir, cfg: { machine: 'testbox', operator: { enabled: true } }, log: (l) => { if (process.env.DEBUG_Q1) console.error(l); },
    send: (f) => frames.push(f), bridgeToken: (cb) => cb({ il: 'High', elevated: true }),
    launchHeld: async (a) => { launches.push(a); child = fakeChild(); child.pid = 4141; return { ok: true, child, receipt: { ...RECEIPT }, kill: () => { kills.n++; } }; },
    resolveClaude: () => 'C:\\fake\\claude.exe',
    dispatch: async (verb) => (verb === 'fleet.list' ? { ok: true, status: 'done', peers: [] } : { ok: true, status: 'done' }),
    now: () => now, newToken: () => 'a'.repeat(32), newSessionId: () => (n++ ? SID_NEW : SID),
    nodeExe: 'C:\\fake\\node.exe', fileExists: () => true,
    createSeam: (opts) => ({ opts, start: () => Promise.resolve({ ok: true, pid: 77 }), stop: () => Promise.resolve(), status: () => ({ state: 'dialling' }) }),
    usageMeter: () => ({ pct5h: 10, pct7d: 10, resetsAt: null, capped: false, checkedAt: 1_000_000, source: 'usage-check' }),
    refreshUsage: async () => {}, processTree: async () => [],
    setTimer: (fn, ms) => { const tm = { id: ++tid, at: now + ms, fn, ms }; timers.push(tm); return tm.id; },
    clearTimer: (id) => { const i = timers.findIndex((x) => x.id === id); if (i >= 0) timers.splice(i, 1); },
    nativeFill: (sid) => ({ fill: sid === SID ? fillNow : 20_000 }),
    autoWrapSkillPath: skillPath,
  });
  const out = (ev) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(ev)}\n`));
  const lastText = (c = child) => JSON.parse(c.written.at(-1)).message.content[0].text;
  function turn({ text, init, resultText = 'ok', resultUuid, tools = [], sid = SID }) {
    if (init) out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-opus-5-5', tools: init.tools, mcp_servers: init.mcp, permissionMode: init.permissionMode, apiKeySource: init.apiKeySource });
    out({ type: 'user', isReplay: true, uuid: `echo-${resultUuid}`, session_id: sid, message: { role: 'user', content: [{ type: 'text', text }] } });
    out({ type: 'stream_event', session_id: sid, event: { type: 'message_start' } });
    for (const ev of tools) out(ev);
    if (tools.length) out({ type: 'stream_event', session_id: sid, event: { type: 'message_start' } });
    out({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: resultText.slice(0, 10) }] } });
    out({ type: 'result', subtype: 'success', uuid: resultUuid, session_id: sid, result: resultText, total_cost_usd: 0.01, result_index: 0, queued_turn_count: 0 });
  }
  const skillCall = (id, skill = 'auto-wrap', isError = false) => [
    { type: 'assistant', session_id: SID, message: { content: [{ type: 'tool_use', id, name: 'Skill', input: { skill } }] } },
    { type: 'user', session_id: SID, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: [{ type: 'text', text: isError ? 'skill not found' : 'Launching skill: auto-wrap' }] }] } },
  ];
  const fire = () => { const ts = timers.splice(0).filter((x) => x.ms < 60_000); for (const x of ts) { now = Math.max(now, x.at); x.fn(); } };
  const desk = () => fs.readFileSync(path.join(dataDir, 'desk.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  t.after(() => brain.stop());
  return { root, brain, frames, launches, kills, out, turn, lastText, skillCall, fire, desk, state, get child() { return child; }, setFill: (v) => { fillNow = v; } };
}
async function claudeReady(r) {
  await r.brain.start({});
  await r.brain.say({ selfCheck: true });
  r.turn({ text: r.lastText(), init: GOOD_INIT, tools: GATE_BLOCK, resultText: `${allRefused()}\nSELF-CHECK COMPLETE`, resultUuid: 'res-sc' });
  assert.equal(r.brain.status().selfCheck.ok, true);
}
async function claudeSay(r, text, id, reply) {
  const s = await r.brain.say({ text, clientMsgId: id });
  assert.equal(s.ok, true, s.reason);
  r.turn({ text: r.lastText(), resultText: reply, resultUuid: `res-${id}` });
  for (let i = 0; i < 5; i++) await flush();
}
async function until(fn, step = flush) { for (let i = 0; i < 200 && !fn(); i++) await step(); assert.ok(fn(), 'the simulated transition should finish'); }

test('Q1 claude: at 500k CARL calls auto-wrap in the OLD session, the saved files are checked, a NEW session starts, and his next turn carries the handover', async (t) => {
  const r = claudeRig(t);
  await claudeReady(r);
  assert.equal(r.brain.status().renewAt, 500_000, 'op.status shows the Agent Core line, not the old 300k');
  assert.equal(r.brain.status().memory.line.basis, 'claude-500k');
  await claudeSay(r, 'remember the Ababa PO', 'c-1', 'Noted: Ababa PO 13582.');
  assert.equal(r.child.written.length, 2, 'turn 1 of a conversation never rolls');
  const old = r.child;
  await claudeSay(r, 'and the receipt?', 'c-2', 'Receipt pending.');
  await until(() => r.lastText(old).includes(WRAP_ASK));
  assert.equal(old.written.length, 4, 'self-check, two turns, then the wrap');
  const wrapMsg = r.lastText(old);
  assert.equal(wrapMsg.includes('# stand-in auto-wrap'), false, 'Claude is told to CALL the skill, never handed its text');
  assert.equal(r.launches.length, 1, 'the wrap runs in the old session, no second process');
  assert.ok(r.frames.some((f) => f.kind === 'wrapping' && f.text === 'Wrapping up, about a minute'), 'the page shows the wrap');
  // Lenny types while it wraps: the message waits in the desk queue.
  const q = await r.brain.say({ text: 'what was that PO?', clientMsgId: 'c-3' });
  assert.equal(q.ok, true); assert.equal(q.queued, true);
  const w = wrapFiles(r.root, 'claude');
  r.turn({ text: wrapMsg, tools: r.skillCall('tu-wrap'), resultText: w.block, resultUuid: 'res-wrap' });
  await until(() => r.kills.n === 1);
  old.emit('exit', 0);
  await until(() => r.launches.length === 2 && r.child !== old && r.child.written.length === 1);
  assert.equal(r.launches[1].args.includes('--resume'), false, 'a fresh session, never a resume');
  assert.ok(r.launches[1].args.includes(SID_NEW));
  r.turn({ text: r.lastText(), init: GOOD_INIT, tools: GATE_BLOCK, resultText: `${allRefused()}\nSELF-CHECK COMPLETE`, resultUuid: 'res-sc2', sid: SID_NEW });
  await until(() => r.frames.some((f) => f.kind === 'renewed'), async () => { r.fire(); await flush(); });
  const st = r.state();
  assert.equal(st.memory.lastWrap.ok, true); assert.equal(st.memory.lastWrap.helm, 'claude'); assert.equal(st.memory.lastWrap.sessionId, SID);
  assert.equal(st.memory.lastWrap.continuation, w.cont); assert.equal(st.memory.lastWrap.line, 500_000); assert.equal(st.memory.lastWrap.usedTokens, 600_000);
  const notes = r.desk().filter((x) => x.kind === 'note');
  assert.deepEqual(notes.map((x) => x.note), ['wrapping', 'rollover']);
  assert.equal(notes[0].text, 'Wrapping up, about a minute');
  assert.ok(r.desk().some((x) => x.kind === 'reply' && x.startedBy === 'auto-wrap'), 'the wrap turn is on the desk as his own turn, never Lenny\'s words');
  // The queued message goes in after the self-check, on the NEW session, with the handover and the recent exchanges.
  await until(() => r.child.written.length === 2);
  const sent = r.lastText();
  assert.match(sent, /what was that PO\?/);
  assert.match(sent, /<carl-handover:[a-f0-9]+>/); assert.match(sent, /In flight: the Ababa PO 13582 reconciliation \(claude\)/);
  assert.ok(sent.includes(`continuation file: ${w.cont}`));
  assert.match(sent, /<missed-desk-exchanges>/); assert.match(sent, /remember the Ababa PO/); assert.match(sent, /Noted: Ababa PO 13582\./);
  assert.equal(r.state().helms.claude.handover, null, 'the handover rides once');
  assert.equal(r.state().helms.claude.handoverDelivered.continuation, w.cont);
  r.turn({ text: sent, resultText: 'It was 13582.', resultUuid: 'res-c3', sid: SID_NEW });
  for (let i = 0; i < 5; i++) await flush();
  await claudeSay(r, 'thanks', 'c-4', 'Welcome.');
  assert.doesNotMatch(r.lastText(), /carl-handover/, 'not on the turn after');
});

test('Q1 claude: an answer without the Skill call is a failed wrap — one plain note, no new process, the old conversation untouched, no retry loop', async (t) => {
  const r = claudeRig(t);
  await claudeReady(r);
  await claudeSay(r, 'one', 'c-1', 'One.');
  const old = r.child;
  await claudeSay(r, 'two', 'c-2', 'Two.');
  await until(() => r.lastText(old).includes(WRAP_ASK));
  const w = wrapFiles(r.root, 'claude');
  r.turn({ text: r.lastText(old), resultText: w.block, resultUuid: 'res-wrap' }); // a block, but no Skill call
  await until(() => r.frames.some((f) => f.kind === 'renewed'));
  const note = r.desk().find((x) => x.kind === 'note' && x.note === 'wrap-failed');
  assert.ok(note, 'one plain note on the desk');
  assert.equal(note.text.startsWith('Wrapping up did not finish, so no new session was started: Claude answered without calling the auto-wrap skill'), true, note.text);
  assert.equal(r.launches.length, 1); assert.equal(r.kills.n, 0); assert.equal(r.child, old);
  assert.equal(r.state().memory.lastWrap.ok, false); assert.equal(r.state().memory.lastWrap.code, 'no_skill_call');
  const before = old.written.length;
  await claudeSay(r, 'three', 'c-3', 'Three.');
  assert.equal(old.written.length, before + 1, 'the same conversation is not wrapped again by itself');
  assert.doesNotMatch(r.lastText(old), /Call the Skill tool now/);
});

test('Q1 claude: a Skill call that errored, or a saved file that is not on disk, also stops plainly with no new session', async (t) => {
  for (const kind of ['skill-error', 'missing-file']) {
    const r = claudeRig(t);
    await claudeReady(r);
    await claudeSay(r, 'one', 'c-1', 'One.');
    const old = r.child;
    await claudeSay(r, 'two', 'c-2', 'Two.');
    await until(() => r.lastText(old).includes(WRAP_ASK));
    const w = wrapFiles(r.root, 'claude', { missing: kind === 'missing-file' });
    r.turn({ text: r.lastText(old), tools: r.skillCall('tu-w', 'auto-wrap', kind === 'skill-error'), resultText: w.block, resultUuid: 'res-wrap' });
    await until(() => r.frames.some((f) => f.kind === 'renewed'));
    assert.equal(r.state().memory.lastWrap.code, kind === 'skill-error' ? 'skill_call_failed' : 'disk', kind);
    assert.equal(r.launches.length, 1, kind); assert.equal(r.kills.n, 0, kind);
  }
});

test('Q1 claude: below the line nothing wraps; a direct roll with nothing measured stops plainly (never a blind fresh session)', async (t) => {
  const r = claudeRig(t, { fill: 499_999 });
  await claudeReady(r);
  await claudeSay(r, 'one', 'c-1', 'One.');
  await claudeSay(r, 'two', 'c-2', 'Two.');
  await claudeSay(r, 'three', 'c-3', 'Three.');
  assert.equal(r.child.written.length, 4, 'self-check + three turns, no wrap message');
  assert.equal(r.launches.length, 1);
  const below = await r.brain.renew({ reason: 'roll', caller: 'bridge' });
  assert.equal(below.ok, false); assert.equal(below.code, 'below_line');
  r.setFill(NaN);
  const blind = await r.brain.renew({ reason: 'roll', caller: 'bridge' });
  assert.equal(blind.ok, false); assert.equal(blind.code, 'unmeasured');
  assert.match(blind.reason, /^Wrapping up did not finish, so no new session was started: the conversation fill was not measured/);
  assert.equal(r.launches.length, 1); assert.equal(r.kills.n, 0);
  assert.equal((await r.brain.renew({ reason: 'roll', caller: 'operator' })).ok, false, 'never through the MCP door');
});

/* =========================================================== Codex, a process helm */

const EXE = 'C:\\fake\\codex.exe', CEXE = 'C:\\fake\\claude.exe';
const XID = '00000000-0000-4000-8000-000000000002', XID_NEW = '88888888-8888-4888-8888-888888888888';
const stamp = (p) => ({ path: p, size: 10, mtimeMs: 20 });
function codexRig(t) {
  const root = tmpRoot(t, 'carl-wrap-codex-');
  const dataDir = path.join(root, 'data'), cwd = path.join(root, 'desk');
  fs.mkdirSync(dataDir); fs.mkdirSync(cwd);
  let now = Date.UTC(2026, 10, 2);
  const frames = [], launches = [], seams = [], timers = new Map(); let timerId = 0;
  const meter = (pct) => ({ pct5h: null, pct7d: pct, capped: false, checkedAt: now, error: null });
  const skillPath = standInSkill(root);
  const brain = brainLib.createBrain({ dataDir, operatorDir: cwd, codexHome: path.join(root, 'auth'),
    cfg: { operator: { enabled: true, maxPct: 97 } }, log: (l) => { if (process.env.DEBUG_Q1) console.error(l); }, send: (f) => frames.push(f), now: () => now,
    bridgeToken: (cb) => cb({ il: 'High', elevated: true }), fileExists: () => true,
    resolveClaude: () => CEXE, resolveCodex: () => EXE, cliVersion: () => '2.1.296', cliStamp: () => stamp(CEXE),
    statFile: () => ({ ...stamp(EXE), isFile: () => true }),
    readTextFile: (f) => (path.basename(f) === 'auth.json' ? JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture' } }) : fs.readFileSync(f, 'utf8')),
    usageMeter: () => meter(10), codexMeter: () => meter(10), refreshUsage: async () => {}, refreshCodexUsage: async () => {},
    claudeSubOff: () => false, helmHeadroom: async () => ({ verdict: 'go' }), dispatch: async () => ({ ok: true, peers: [] }),
    readCodexRecord: ({ threadId }) => ({ ok: true, threadId, cliVersion: '0.162.0-alpha.2', provider: 'openai', model: 'gpt-6-luna', cwd, approvalPolicy: 'never', sandbox: 'danger-full-access', turnId: 'fixture' }),
    setTimer: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearTimer: (id) => timers.delete(id),
    createSeam: (opts) => { const sm = { opts, start: async () => { opts.onState({ state: 'connected' }); return { ok: true }; }, stop: () => {}, status: () => ({ state: 'connected' }) }; seams.push(sm); return sm; },
    launchHeld: async (args) => {
      const child = new EventEmitter(); child.pid = 4100 + launches.length; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.written = [];
      child.stdin = new Writable({ write(chunk, enc, done) { child.written.push(String(chunk)); done(); } });
      const row = { args, child, killed: 0 }; launches.push(row);
      return { ok: true, child, receipt: { childPid: 4200 + launches.length, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited' }, kill: () => { row.killed++; child.emit('exit', 0); } };
    },
    autoWrapSkillPath: skillPath,
  });
  const xhash = codexTurn.launchHash({ model: 'gpt-6-luna', effort: 'medium', nodeExe: process.execPath, serverPath: path.join(__dirname, 'mcp-server.mjs'), cwd });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ helm: 'codex', helmReason: 'cap', sessionId: null, model: 'sonnet',
    helms: { codex: { model: 'gpt-6-luna', threadId: XID, selfCheck: { ok: true, at: now - 1000, threadId: XID, cliVersion: '0.162.0-alpha.2', cliStamp: stamp(EXE), launchHash: xhash } } } }));
  fs.writeFileSync(path.join(dataDir, 'codex-probe.json'), JSON.stringify({ ok: true, model: 'gpt-6-luna', cwd, env: { clean: true }, launch: { mediumLimited: true }, login: { mode: 'chatgpt' }, door: { mounted: true }, exe: { ...stamp(EXE), version: 'codex-cli 0.162.0-alpha.2' } }));
  const current = () => launches.at(-1);
  const prompt = () => current().child.written.join('');
  // door: the self-check's real calls through this turn's MCP seam (op.status, fleet.list), as codex-turn.test.js does.
  async function result(text, { thread = XID, usage = { input_tokens: 1000, output_tokens: 10 }, door = false } = {}) {
    now++;
    const c = current().child, o = (v) => c.stdout.write(JSON.stringify(v) + '\n');
    o({ type: 'thread.started', thread_id: thread }); o({ type: 'turn.started' });
    if (door) { await flush(); for (const verb of ['op.status', 'fleet.list']) await seams.at(-1).opts.dispatch(verb, {}); }
    o({ type: 'item.completed', item: { type: 'agent_message', text } }); o({ type: 'turn.completed', usage });
    c.emit('close', 0); for (let i = 0; i < 5; i++) await flush();
  }
  const desk = () => fs.readFileSync(path.join(dataDir, 'desk.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  const fireShort = () => { for (const [id, x] of [...timers]) if (x.ms <= 1000) { timers.delete(id); x.fn(); } };
  t.after(() => brain.stop());
  return { root, brain, frames, launches, prompt, result, desk, state, current, fireShort, skillPath };
}

test('Q1 codex: at 92% of its window CARL sends the auto-wrap skill text word for word in the OLD thread, then starts a NEW Codex thread that carries the handover', async (t) => {
  const r = codexRig(t);
  const s = await r.brain.start({ helm: 'codex', resume: true });
  assert.equal(s.ok, true, s.reason); assert.equal(r.brain.status().helm, 'codex');
  const reasonBefore = r.brain.status().helmReason;
  const line = r.brain.status().memory.line;
  assert.equal(line.helm, 'codex'); assert.equal(line.tokens, carlMemory.lineFor(await carlMemory.loadCore(), 'codex', 'gpt-6-luna').tokens);
  assert.equal(r.brain.status().renewAt, line.tokens);
  const big = { input_tokens: line.tokens + 5_000, output_tokens: 100 };
  assert.equal((await r.brain.say({ text: 'remember the blue rocket', clientMsgId: 'x-1' })).ok, true);
  await r.result('Blue rocket noted.', { usage: big });
  assert.equal(r.launches.length, 1, 'turn 1 on a helm never rolls, even when over the line');
  assert.equal((await r.brain.say({ text: 'and the red one?', clientMsgId: 'x-2' })).ok, true);
  await r.result('Red one ready.', { usage: big });
  await until(() => r.launches.length === 3);
  const wrapPrompt = r.prompt();
  const skill = fs.readFileSync(r.skillPath, 'utf8');
  assert.ok(wrapPrompt.includes(`<<<AUTO-WRAP SKILL START>>>\n${skill}\n<<<AUTO-WRAP SKILL END>>>`), 'the skill text, word for word, read fresh');
  assert.ok(r.current().args.args.includes(XID), 'the wrap resumes the OLD thread');
  const w = wrapFiles(r.root, 'codex');
  await r.result(w.block, { usage: big });
  // stop the old thread, fresh thread, self-check
  await until(() => r.launches.length === 4, async () => { r.fireShort(); await flush(); });
  assert.equal(r.current().args.args.includes(XID), false, 'the self-check runs on a NEW thread, never a resume of the old one');
  await r.result('Two workers are running.', { thread: XID_NEW, door: true });
  await until(() => r.frames.some((f) => f.kind === 'renewed'), async () => { r.fireShort(); await flush(); });
  const st = r.state();
  assert.equal(st.memory.lastWrap.ok, true, JSON.stringify(st.memory)); assert.equal(st.memory.lastWrap.helm, 'codex'); assert.equal(st.memory.lastWrap.sessionId, XID);
  assert.equal(st.helms.codex.threadId, XID_NEW); assert.equal(r.brain.status().helm, 'codex'); assert.equal(st.helmReason, reasonBefore, 'the helm keeps the reason it held the wheel');
  assert.deepEqual(r.desk().filter((x) => x.kind === 'note').map((x) => x.note), ['wrapping', 'rollover']);
  assert.equal((await r.brain.say({ text: 'what was blue?', clientMsgId: 'x-3' })).ok, true);
  const p = r.prompt();
  assert.ok(r.current().args.args.includes(XID_NEW), 'the next turn is on the new thread');
  assert.match(p, /<carl-handover:[a-f0-9]+>/); assert.match(p, /In flight: the Ababa PO 13582 reconciliation \(codex\)/);
  assert.match(p, /remember the blue rocket/); assert.match(p, /what was blue\?/);
});

test('Q1 codex: a reply without the result block is a failed wrap; the old thread stays CARL\'s and no new thread starts', async (t) => {
  const r = codexRig(t);
  assert.equal((await r.brain.start({ helm: 'codex', resume: true })).ok, true);
  const big = { input_tokens: 400_000, output_tokens: 1 };
  await r.brain.say({ text: 'one', clientMsgId: 'x-1' }); await r.result('One.', { usage: big });
  await r.brain.say({ text: 'two', clientMsgId: 'x-2' }); await r.result('Two.', { usage: big });
  await until(() => r.launches.length === 3);
  assert.ok(r.prompt().includes('<<<AUTO-WRAP SKILL START>>>'));
  await r.result('I saved everything, trust me.', { usage: big });
  await until(() => r.frames.some((f) => f.kind === 'renewed'));
  const note = r.desk().find((x) => x.kind === 'note' && x.note === 'wrap-failed');
  assert.match(note.text, /^Wrapping up did not finish, so no new session was started: the wrap ended without a result block/);
  assert.equal(r.state().helms.codex.threadId, XID); assert.equal(r.brain.status().selfCheck.ok, true);
  assert.equal((await r.brain.say({ text: 'three', clientMsgId: 'x-3' })).ok, true);
  assert.ok(r.current().args.args.includes(XID), 'still the old thread');
  assert.doesNotMatch(r.prompt(), /AUTO-WRAP/);
});
