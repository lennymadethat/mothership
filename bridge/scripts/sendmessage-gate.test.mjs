// Tests for sendmessage-gate.mjs (slice 5). Every registry and policy is a
// fixture in a temp folder; the real ~/.claude/sessions and the real
// bridge/data/operator are never read or written (--data / --sessions). The
// hook runs as `node <gate>` with stdin, exactly as Claude Code runs it — no
// claude.exe, no live session, no message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { decide, resolveTarget, readPolicy, recipientOf, run, REASONS, DATA_DIR, BRIDGE_ROOT } from './sendmessage-gate.mjs';

const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sendmessage-gate.mjs');
const NOW = Date.parse('2026-10-08T18:00:00Z');
const CARL = '00000000-0000-4000-8000-0000000000ca';

const rec = (o) => ({ pid: 100, sessionId: 'x', cwd: 'C:\\w', status: 'idle', entrypoint: 'cli', name: 'n', nameSource: 'user', messagingSocketPath: null, ...o });
const REG = [
  rec({ pid: 11, sessionId: 'aaaaaaaa-1111-4000-8000-000000000001', name: 'scratch-peer', messagingSocketPath: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-aaa' }),
  rec({ pid: 12, sessionId: 'bbbbbbbb-2222-4000-8000-000000000002', name: 'scratch-prompting', status: 'busy' }),
  rec({ pid: 13, sessionId: 'cccccccc-3333-4000-8000-000000000003', name: 'lenny-8a' }),
  rec({ pid: 14, sessionId: 'dddddddd-4444-4000-8000-000000000004', name: 'lenny-8a' }),
  rec({ pid: 15, sessionId: 'eeeeeeee-5555-4000-8000-000000000005', name: 'intake-77', entrypoint: 'sdk-cli' }),
  rec({ pid: 16, sessionId: 'ffffffff-6666-4000-8000-000000000006', name: 'COACH WORK' }),
  rec({ pid: 17, sessionId: '99999999-7777-4000-8000-000000000007', name: 'desk-app', entrypoint: 'claude-desktop' }),
  rec({ pid: 18, sessionId: CARL, name: 'OPERATOR', entrypoint: 'sdk-cli' }),
];
const POLICY = { allow: ['scratch-peer', 'scratch-prompting'], proven: false, now: {}, updatedAt: '2026-10-08T17:00:00Z' };
const input = (to, message = 'print today\'s date') => ({ to, message, summary: 's', type: 'message', recipient: to, content: message.slice(0, 50) });

function fixture({ policy = POLICY, registry = REG } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-gate-'));
  const data = path.join(root, 'data', 'operator');
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  if (policy !== null) { fs.mkdirSync(data, { recursive: true }); fs.writeFileSync(path.join(data, 'tell-policy.json'), JSON.stringify(policy)); }
  for (const r of registry) fs.writeFileSync(path.join(sessions, `${r.pid}.json`), JSON.stringify(r));
  fs.writeFileSync(path.join(sessions, '11.deadbeef.key'), 'not a record');
  const ledger = () => { const f = path.join(data, 'tell.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; };
  const hook = (payload) => spawnSync(process.execPath, [GATE, '--data', data, '--sessions', sessions], { input: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  return { root, data, sessions, ledger, hook, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const payload = (toolInput, o = {}) => ({ hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: toolInput, session_id: CARL, cwd: 'C:\\op', ...o });

test('the gate resolves its own bridge root from its path, never from the cwd', () => {
  assert.equal(BRIDGE_ROOT, path.resolve(path.dirname(GATE), '..'));
  assert.equal(DATA_DIR, path.join(BRIDGE_ROOT, 'data', 'operator'));
});

test('recipientOf reads to | recipient | name | agent, in that order (the measured shape carries to + recipient)', () => {
  assert.equal(recipientOf({ to: 'peer-one', recipient: 'other' }), 'peer-one');
  assert.equal(recipientOf({ recipient: 'r' }), 'r');
  assert.equal(recipientOf({ name: 'n' }), 'n');
  assert.equal(recipientOf({ agent: 'a' }), 'a');
  assert.equal(recipientOf({ to: '   ' }), null);
  assert.equal(recipientOf(null), null);
});

test('resolveTarget: sessionId, pipe address, unique name, short id; ambiguity and absence by kind', () => {
  assert.equal(resolveTarget(REG, 'aaaaaaaa-1111-4000-8000-000000000001').by, 'sessionId');
  const sock = resolveTarget(REG, 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-aaa');
  assert.equal(sock.by, 'socket');
  assert.equal(sock.record.name, 'scratch-peer');
  assert.equal(resolveTarget(REG, 'scratch-peer').by, 'name');
  assert.equal(resolveTarget(REG, 'ffffffff').by, 'short');
  assert.deepEqual(resolveTarget(REG, 'lenny-8a'), { ok: false, kind: 'ambiguous', count: 2 });
  assert.deepEqual(resolveTarget(REG, 'nobody'), { ok: false, kind: 'gone', count: 0 });
  assert.equal(resolveTarget(REG, 'Scratch-Peer').ok, false, 'a name is matched exactly');
});

test('decide: every refusal by its own sentence, and the allows', () => {
  const d = (to, policy = POLICY, now = NOW) => decide(policy, REG, input(to), now, { from: CARL });
  const cases = [
    ['unique allow-listed idle name', d('scratch-peer'), 'allow', /^allowed: on the allow-list$/],
    ['ambiguous name', d('lenny-8a'), 'block', /^name ambiguous: lenny-8a matches 2 sessions — ask Lenny which one he means \(fleet_list shows them\)$/],
    ['gone', d('nobody'), 'block', /^peer gone: nobody is not on this box$/],
    ['sdk-cli walled (no ppid in the registry: fail closed)', d('intake-77'), 'block', /^owner-agent-bridge: never message agent-bridge peers \(walled repo\)$/],
    ['not allowed', d('COACH WORK'), 'block', /^not on Lenny's allow-list \(slice 5: scratch-peer and scratch-prompting until he says proven\)$/],
    ['busy without now', d('scratch-prompting'), 'block', /^scratch-prompting is mid-turn \(busy\) — wait for idle \(fleet_await\) or Lenny says now$/],
    ['busy with a live now', d('scratch-prompting', { ...POLICY, now: { 'scratch-prompting': NOW + 60_000 } }), 'allow', /^allowed: on the allow-list; busy, Lenny said now \(until 2026-10-08T18:01:00\.000Z\)/],
    ['busy with an expired now', d('scratch-prompting', { ...POLICY, now: { 'scratch-prompting': NOW - 1 } }), 'block', /mid-turn \(busy\)/],
    ['proven allows any of Lenny\'s cli sessions', d('COACH WORK', { ...POLICY, proven: true }), 'allow', /^allowed: proven: one of Lenny's terminal sessions$/],
    ['proven never reaches a non-cli session', d('desk-app', { ...POLICY, proven: true }), 'block', /^desk-app is not one of Lenny's terminal sessions \(entrypoint claude-desktop\): proven covers cli sessions only$/],
    ['proven never reaches a walled peer', d('intake-77', { ...POLICY, proven: true }), 'block', /owner-agent-bridge/],
    ['by sessionId on the allow-list', decide({ ...POLICY, allow: ['ffffffff-6666-4000-8000-000000000006'] }, REG, input('ffffffff-6666-4000-8000-000000000006'), NOW, {}), 'allow', /allow-list/],
    ['by pipe address (how a reply addresses)', d('uds:\\\\.\\pipe\\LOCAL\\cc-msg-aaa'), 'allow', /allow-list/],
    ['himself', decide({ ...POLICY, allow: ['OPERATOR'] }, REG, input('OPERATOR'), NOW, { from: CARL }), 'block', /^OPERATOR is CARL himself/],
    ['broadcast', d('*'), 'block', /^broadcast refused/],
    ['no recipient', decide(POLICY, REG, { message: 'hi' }, NOW, {}), 'block', /^no recipient/],
    ['policy with no allow list', d('scratch-peer', { proven: false }), 'block', /not on Lenny's allow-list/],
  ];
  for (const [name, r, decision, re] of cases) {
    assert.equal(r.decision, decision, name);
    assert.match(r.reason, re, name);
  }
  const ok = d('scratch-peer');
  assert.equal(ok.toSessionId, 'aaaaaaaa-1111-4000-8000-000000000001');
  assert.equal(ok.chars, "print today's date".length);
  assert.equal(ok.to, 'scratch-peer');
});

test('an allow-listed NAME held by two live sessions picks neither: no retry by sessionId, pipe or short id gets through, and a name-keyed now grant does not count', () => {
  const A = rec({ pid: 21, sessionId: 'a1a1a1a1-1111-4000-8000-0000000000a1', name: 'scratch-peer', messagingSocketPath: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-a1' });
  const B = rec({ pid: 22, sessionId: 'b2b2b2b2-2222-4000-8000-0000000000b2', name: 'scratch-peer', entrypoint: 'claude-desktop', messagingSocketPath: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-b2' });
  const reg = [A, B, REG[7]];
  const pol = { allow: ['scratch-peer'], proven: false, now: {} };
  assert.match(decide(pol, reg, input('scratch-peer'), NOW, { from: CARL }).reason, /^name ambiguous: scratch-peer matches 2 sessions/);
  for (const to of [B.sessionId, 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-b2', 'b2b2b2b2', A.sessionId]) {
    const r = decide(pol, reg, input(to), NOW, { from: CARL });
    assert.equal(r.decision, 'block', to);
    assert.equal(r.reason, REASONS.sharedName('scratch-peer', 2), to);
  }
  const bySid = decide({ ...pol, allow: [A.sessionId] }, reg, input(A.sessionId), NOW, { from: CARL });
  assert.deepEqual([bySid.decision, bySid.toSessionId], ['allow', A.sessionId], 'Lenny allowing the sessionId picks one');
  const busyA = { ...A, status: 'busy' };
  const g = (now) => decide({ allow: [A.sessionId], proven: false, now }, [busyA, B], input(A.sessionId), NOW, { from: CARL });
  assert.equal(g({ 'scratch-peer': NOW + 60_000 }).decision, 'block', 'a now grant keyed by a shared name covers nobody');
  assert.equal(g({ [A.sessionId]: NOW + 60_000 }).decision, 'allow', 'a sessionId grant does');
  assert.equal(decide({ ...pol, proven: true }, reg, input(A.sessionId), NOW, { from: CARL }).decision, 'allow', 'proven covers every cli session, shared name or not');
  assert.equal(decide({ ...pol, proven: true }, reg, input(B.sessionId), NOW, { from: CARL }).decision, 'block', 'proven still never reaches the desktop session');
});

test('only status idle passes without a grant: no status, shell, waiting or anything new fails closed', () => {
  for (const status of [undefined, 'shell', 'waiting', 'compacting']) {
    const r0 = rec({ pid: 31, sessionId: 'c3c3c3c3-3333-4000-8000-0000000000c3', name: 'scratch-peer', status });
    const r = decide(POLICY, [r0], input('scratch-peer'), NOW, { from: CARL });
    assert.equal(r.decision, 'block', String(status));
    assert.equal(r.reason, REASONS.notIdle('scratch-peer', status || null), String(status));
    const g = decide({ ...POLICY, now: { 'scratch-peer': NOW + 60_000 } }, [r0], input('scratch-peer'), NOW, { from: CARL });
    assert.equal(g.decision, 'allow', `${status} with Lenny's now`);
    assert.match(g.reason, new RegExp(`status ${status || 'unknown'}, Lenny said now`));
  }
});

test('recipient fields that disagree, and any send type but "message", are refused (fail closed on who)', () => {
  const d = (ti) => decide(POLICY, REG, ti, NOW, { from: CARL });
  assert.equal(d({ ...input('scratch-peer'), recipient: 'COACH WORK' }).reason, REASONS.fieldsDisagree(['scratch-peer', 'COACH WORK']));
  assert.equal(d({ to: 'scratch-peer', agent: 'other', message: 'x' }).decision, 'block');
  assert.match(d({ ...input('scratch-peer'), type: 'broadcast' }).reason, /^broadcast refused/);
  assert.equal(d({ ...input('scratch-peer'), type: 'shutdown_request' }).reason, REASONS.unsupportedType('shutdown_request'));
  assert.equal(d({ to: 'scratch-peer', message: 'x' }).decision, 'allow', 'no type and one field is a plain send');
  assert.equal(d(input('scratch-peer')).decision, 'allow', 'the measured shape (to + recipient equal, type message) passes');
});

test('every refusal sentence the gate can write is one tell.js and brain.js recognise as the gate (one regex)', () => {
  const require = createRequire(import.meta.url);
  const { GATE_WORDS_RE } = require('../lib/operator/tell.js');
  const sentences = [REASONS.noRecipient, REASONS.broadcast, REASONS.gone('x'), REASONS.ambiguous('x', 2), REASONS.sharedName('x', 2),
    REASONS.fieldsDisagree(['a', 'b']), REASONS.unsupportedType('t'), REASONS.self('x'), REASONS.walled, REASONS.notAllowed,
    REASONS.notTerminal('x', 'claude-desktop'), REASONS.busy('x'), REASONS.notIdle('x', 'shell'), REASONS.notIdle('x', null), 'gate error: anything'];
  assert.equal(sentences.length, Object.keys(REASONS).length + 2, 'every REASONS entry is listed here');
  for (const s of sentences) assert.match(s, GATE_WORDS_RE, s);
  for (const s of ['PreToolUse:SendMessage hook error: another hook exited 1', 'hook timed out']) assert.doesNotMatch(s, GATE_WORDS_RE, s);
});

test('hook: allowed idle → exit 0, NOTHING on stdout or stderr, one ledger line', () => {
  const f = fixture();
  try {
    const r = f.hook(payload(input('scratch-peer')));
    assert.equal(r.status, 0);
    assert.equal(r.stdout.length, 0, 'never stdout');
    assert.equal(r.stderr.length, 0);
    const rows = f.ledger();
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.deepEqual(Object.keys(row).sort(), ['chars', 'decision', 'from', 'kind', 'reason', 'to', 'toSessionId', 'toolUseId', 'ts']);
    assert.equal(row.toolUseId, null, 'no tool_use_id in this payload');
    f.hook(payload(input('scratch-peer'), { tool_use_id: 'toolu_42' }));
    assert.equal(f.ledger()[1].toolUseId, 'toolu_42', 'tell.js ties its send to this row by it');
    assert.equal(row.kind, 'gate');
    assert.equal(row.from, CARL);
    assert.equal(row.to, 'scratch-peer');
    assert.equal(row.toSessionId, 'aaaaaaaa-1111-4000-8000-000000000001');
    assert.equal(row.decision, 'allow');
    assert.ok(Math.abs(row.ts - Date.now()) < 60_000);
  } finally { f.done(); }
});

test('hook: every block is exit 2 with the reason on stderr (shown to the model), stdout empty, one ledger line each', () => {
  const f = fixture();
  try {
    const want = [
      ['lenny-8a', REASONS.ambiguous('lenny-8a', 2)],
      ['nobody', REASONS.gone('nobody')],
      ['intake-77', REASONS.walled],
      ['COACH WORK', REASONS.notAllowed],
      ['scratch-prompting', REASONS.busy('scratch-prompting')],
    ];
    for (const [to, reason] of want) {
      const r = f.hook(payload(input(to)));
      assert.equal(r.status, 2, to);
      assert.equal(r.stdout.length, 0, `${to}: never stdout`);
      assert.equal(r.stderr.toString('utf8').trim(), reason, to);
    }
    const rows = f.ledger();
    assert.equal(rows.length, want.length, 'one ledger line per decision');
    assert.ok(rows.every((x) => x.kind === 'gate' && x.decision === 'block'));
    assert.deepEqual(rows.map((x) => x.reason), want.map((w) => w[1]));
  } finally { f.done(); }
});

test('hook: a busy target passes only on a live now grant; proven:true opens any lenny-owned cli session', () => {
  const f = fixture({ policy: { ...POLICY, now: { 'scratch-prompting': Date.now() + 120_000 } } });
  try {
    const r = f.hook(payload(input('scratch-prompting')));
    assert.equal(r.status, 0, r.stderr.toString());
    assert.match(f.ledger()[0].reason, /busy, Lenny said now/);
  } finally { f.done(); }
  const g = fixture({ policy: { allow: [], proven: true, now: {} } });
  try {
    assert.equal(g.hook(payload(input('COACH WORK'))).status, 0);
    assert.equal(g.hook(payload(input('intake-77'))).status, 2, 'proven never opens the walled repo');
    assert.equal(g.hook(payload(input('desk-app'))).status, 2, 'proven covers cli sessions only');
  } finally { g.done(); }
});

test('hook fails CLOSED: malformed stdin → exit 2 gate error; a missing policy → exit 2 gate error; stdout always empty', () => {
  const f = fixture();
  try {
    for (const bad of ['not json at all', '', '[1,2]', '{"tool_input":{}}']) {
      const r = f.hook(bad);
      assert.equal(r.status, 2, JSON.stringify(bad));
      assert.equal(r.stdout.length, 0);
      assert.match(r.stderr.toString('utf8'), /^gate error: /, JSON.stringify(bad));
    }
  } finally { f.done(); }
  const g = fixture({ policy: null });
  try {
    const r = g.hook(payload(input('scratch-peer')));
    assert.equal(r.status, 2);
    assert.equal(r.stdout.length, 0);
    assert.match(r.stderr.toString('utf8'), /^gate error: policy unreadable: ENOENT/);
    const rows = g.ledger();
    assert.equal(rows.length, 1, 'the refusal is still a ledger line');
    assert.equal(rows[0].decision, 'block');
    assert.match(rows[0].reason, /^gate error: policy unreadable/);
  } finally { g.done(); }
  const h = fixture();
  try {
    fs.writeFileSync(path.join(h.data, 'tell-policy.json'), '{ not json');
    const r = h.hook(payload(input('scratch-peer')));
    assert.equal(r.status, 2);
    assert.match(r.stderr.toString('utf8'), /^gate error: policy is not JSON/);
  } finally { h.done(); }
});

test('run(): a registry that cannot be read and a ledger that cannot be written both refuse (an unlogged send never goes)', () => {
  const f = fixture();
  try {
    const gone = run({ input: JSON.stringify(payload(input('scratch-peer'))), dataDir: f.data, sessionsDir: path.join(f.root, 'no-such-dir'), nowMs: NOW });
    assert.equal(gone.exit, 2);
    assert.match(gone.stderr, /^gate error: registry unreadable: ENOENT/);
    const noLedger = run({ input: JSON.stringify(payload(input('scratch-peer'))), dataDir: f.data, sessionsDir: f.sessions, nowMs: NOW });
    assert.equal(noLedger.exit, 0, 'control: the normal ledger works');
    // A ledger path that is a folder cannot be appended to: the allow becomes a refusal.
    fs.rmSync(path.join(f.data, 'tell.jsonl'));
    fs.mkdirSync(path.join(f.data, 'tell.jsonl'));
    const blocked = run({ input: JSON.stringify(payload(input('scratch-peer'))), dataDir: f.data, sessionsDir: f.sessions, nowMs: NOW });
    assert.equal(blocked.exit, 2);
    assert.match(blocked.stderr, /^gate error: /);
  } finally { f.done(); }
});

test('a tool that is not SendMessage is not this gate\'s business: exit 0, no ledger line', () => {
  const f = fixture();
  try {
    const r = f.hook(payload({ command: 'ls' }, { tool_name: 'Bash' }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout.length, 0);
    assert.equal(f.ledger().length, 0);
  } finally { f.done(); }
});

test('readPolicy throws by name; the hook answers in well under the 10 s hook timeout', () => {
  assert.throws(() => readPolicy(path.join(os.tmpdir(), `no-gate-${process.pid}`)), /policy unreadable: ENOENT/);
  const f = fixture();
  try {
    const t0 = Date.now();
    const r = f.hook(payload(input('scratch-peer')));
    const ms = Date.now() - t0;
    assert.equal(r.status, 0);
    assert.ok(ms < 2000, `one hook run took ${ms} ms (node start included; the gate's own work is a few ms)`);
    const t1 = process.hrtime.bigint();
    for (let i = 0; i < 20; i++) run({ input: JSON.stringify(payload(input('scratch-peer'))), dataDir: f.data, sessionsDir: f.sessions, nowMs: NOW });
    const perRun = Number(process.hrtime.bigint() - t1) / 1e6 / 20;
    assert.ok(perRun < 100, `the decision itself takes ${perRun.toFixed(1)} ms (< 100 ms)`);
  } finally { f.done(); }
});
