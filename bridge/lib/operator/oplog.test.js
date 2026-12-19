const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const oplog = require('./oplog.js');

/* Slice 4.1 — oplog.js, the append-only action log (§2.8). Every test writes
 * to its own temp folder. The verbs here are stubs that only count their runs;
 * nothing is spawned, signalled or killed. Key-shaped strings are synthetic. */

const FIXTURES = path.join(__dirname, 'fixtures');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opoplog-'));
  let t = 2_000_000;
  const mk = () => oplog.createOplog({ dataDir: dir, now: () => ++t });
  return { dir, file: path.join(dir, 'actions.jsonl'), mk, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const rowsOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const call = (o = {}) => ({ verb: 'op.say', machineId: 'fx-machine', sessionId: 'sid-1', targetStamp: 'u-41', args: { text: 'hi', clientMsgId: 'c-1' }, caller: 'phone', helm: 'claude', model: 'claude-sonnet-5-5', ...o });

test('opId = hash(verb, machineId, sessionId, target stamp, args): stable under key order, changes with any part', () => {
  const a = oplog.opIdOf(call());
  assert.match(a, /^op-[0-9a-f]{24}$/);
  assert.equal(oplog.opIdOf(call({ args: { clientMsgId: 'c-1', text: 'hi' } })), a);
  for (const o of [{ verb: 'op.stop' }, { machineId: 'fx-2' }, { sessionId: 'sid-2' }, { targetStamp: 1024 }, { args: { text: 'hi!', clientMsgId: 'c-1' } }]) {
    assert.notEqual(oplog.opIdOf(call(o)), a, JSON.stringify(o));
  }
  // caller / helm / model are logged, not hashed: the same act from another helm is the same act.
  assert.equal(oplog.opIdOf(call({ caller: 'operator', helm: 'codex', model: 'gpt-6-astra' })), a);
});

test('a repeat returns the first receipt and runs nothing — also after a bridge restart', async () => {
  const s = setup();
  try {
    let runs = 0;
    const verb = () => { runs++; return { ok: true, status: 'done', reason: null, saidId: `said-${runs}` }; };
    const log = s.mk();
    const first = await log.act(call(), verb);
    assert.equal(first.ok, true);
    assert.equal(first.saidId, 'said-1');
    assert.match(first.opId, /^op-/);
    const second = await log.act(call(), verb);
    assert.equal(runs, 1);
    assert.equal(second.repeat, true);
    assert.equal(second.saidId, 'said-1');
    assert.equal(second.opId, first.opId);
    const restarted = await s.mk().act(call(), verb);
    assert.equal(runs, 1);
    assert.equal(restarted.repeat, true);
    assert.equal(restarted.saidId, 'said-1');
    const rows = rowsOf(s.file);
    assert.equal(rows.length, 1, 'a repeat appended a row');
    assert.deepEqual(
      { kind: rows[0].kind, caller: rows[0].caller, helm: rows[0].helm, model: rows[0].model, verb: rows[0].verb, status: rows[0].result.status },
      { kind: 'op', caller: 'phone', helm: 'claude', model: 'claude-sonnet-5-5', verb: 'op.say', status: 'done' },
    );
  } finally { s.cleanup(); }
});

test('two concurrent calls with one opId run the verb once', async () => {
  const s = setup();
  try {
    let runs = 0;
    const log = s.mk();
    const slow = () => new Promise((res) => setImmediate(() => { runs++; res({ ok: true, status: 'done', reason: null }); }));
    const [a, b] = await Promise.all([log.act(call(), slow), log.act(call(), slow)]);
    assert.equal(runs, 1);
    assert.equal(a.opId, b.opId);
    assert.equal(b.repeat, true);
  } finally { s.cleanup(); }
});

test('a refusal is logged as a finding and is not a receipt: the same call runs once the reason clears', async () => {
  const s = setup();
  try {
    let open = false;
    let runs = 0;
    const verb = () => { runs++; return open ? { ok: true, status: 'done', reason: null } : { ok: false, status: 'refused', reason: '5h window at 91%, resets 06:00' }; };
    const log = s.mk();
    const r1 = await log.act(call({ verb: 'op.start', args: {} }), verb);
    assert.equal(r1.status, 'refused');
    const rows = rowsOf(s.file);
    assert.deepEqual(rows.map((r) => r.kind), ['op', 'finding']);
    assert.deepEqual({ type: rows[1].type, verb: rows[1].verb, caller: rows[1].caller, opId: rows[1].opId, reason: rows[1].reason },
      { type: 'refusal', verb: 'op.start', caller: 'phone', opId: r1.opId, reason: '5h window at 91%, resets 06:00' });
    open = true;
    const r2 = await log.act(call({ verb: 'op.start', args: {} }), verb);
    assert.equal(runs, 2);
    assert.equal(r2.status, 'done');
    assert.ok(!r2.repeat);
  } finally { s.cleanup(); }
});

test('a verb that throws is an error receipt, never an empty success', async () => {
  const s = setup();
  try {
    const log = s.mk();
    const r = await log.act(call(), () => { throw new Error('seam down'); });
    assert.deepEqual([r.ok, r.status], [false, 'error']);
    assert.match(r.reason, /verb threw: seam down/);
    assert.equal(rowsOf(s.file)[0].result.status, 'error');
    const none = await log.act(call({ verb: 'op.status' }), () => undefined);
    assert.equal(none.status, 'error');
  } finally { s.cleanup(); }
});

test('native tool calls: one row per tool_use with a capped, masked preview and a digest; tool_result appends the close', () => {
  const s = setup();
  try {
    const log = s.mk();
    // Built at run time so no key-shaped literal sits in the (public) source.
    const secret = ['sk', 'ant', 'api03', 'FXFAKEFAKEFAKEFAKEFAKEFAKE0000'].join('-');
    const gh = ['ghp', 'FXFAKEFAKEFAKEFAKEFAKEFAKE00'].join('_');
    const opaque = 'Zq8Yv3Wn5Xt7Ur9Ss1Rp2Oo4Nm6Lk8Jj0Ih2Gg4Ff6Ee8';
    const input = { command: `curl -H "Authorization: Bearer ${opaque}" -H "x-api-key: ${secret}" https://example.invalid/?token=${gh} && echo PASSWORD=hunter2hunter2 ${'x'.repeat(400)}`, description: 'fx' };
    const row = log.toolUse({ toolUseId: 'toolu_fx0001', name: 'Bash', input, saidId: 'said-fx-1' });
    const back = log.toolResult({ toolUseId: 'toolu_fx0001', isError: false, ms: 1234 });
    const raw = fs.readFileSync(s.file, 'utf8');
    for (const v of [secret, gh, opaque, 'hunter2hunter2']) assert.ok(!raw.includes(v), `${v.slice(0, 12)}… reached actions.jsonl`);
    assert.ok(row.preview.length <= 200, `preview ${row.preview.length} chars`);
    assert.match(row.preview, /^command: curl -H "Authorization: [^"]*\*\*\*" -H "x-api-key: \*\*\*"/);
    assert.equal(row.digest, oplog.digestOf(input));
    assert.notEqual(row.digest, oplog.digestOf({ ...input, description: 'fy' }));
    const rows = rowsOf(s.file);
    assert.deepEqual(rows.map((r) => [r.kind, r.toolUseId]), [['tool', 'toolu_fx0001'], ['tool-result', 'toolu_fx0001']]);
    assert.equal(rows[0].saidId, 'said-fx-1');
    assert.deepEqual([back.isError, back.ms], [false, 1234]);
    // A plain uuid and a path stay readable; only key-shaped values are masked.
    assert.equal(oplog.mask('resume 00000000-0000-4000-8000-000000000005 in C:/fixture/repo/lib'), 'resume 00000000-0000-4000-8000-000000000005 in C:/fixture/repo/lib');
    assert.equal(oplog.previewOf({ file_path: 'C:/fixture/a.js', old_string: 'x' }), 'file_path: C:/fixture/a.js');
  } finally { s.cleanup(); }
});

test('every tool_use in the recorded stream becomes an oplog row, closed by its tool_result', { skip: !fs.existsSync(FIXTURES) && 'no fixtures folder' }, () => {
  const s = setup();
  try {
    const log = s.mk();
    const uses = [];
    const results = [];
    for (const f of fs.readdirSync(FIXTURES).filter((x) => x.endsWith('.jsonl'))) {
      for (const line of fs.readFileSync(path.join(FIXTURES, f), 'utf8').split(/\r?\n/).filter(Boolean)) {
        const r = JSON.parse(line);
        if (r.dir !== 'out' || !r.ev || !r.ev.message || !Array.isArray(r.ev.message.content)) continue;
        for (const block of r.ev.message.content) {
          if (r.ev.type === 'assistant' && block.type === 'tool_use') {
            uses.push(block.id);
            log.toolUse({ toolUseId: block.id, name: block.name, input: block.input, parentToolUseId: r.ev.parent_tool_use_id });
          }
          if (r.ev.type === 'user' && block.type === 'tool_result') {
            results.push(block.tool_use_id);
            log.toolResult({ toolUseId: block.tool_use_id, isError: !!block.is_error, ms: null });
          }
        }
      }
    }
    assert.ok(uses.length >= 3, `only ${uses.length} tool_use blocks in the fixtures`);
    const rows = rowsOf(s.file);
    const toolRows = rows.filter((r) => r.kind === 'tool');
    assert.deepEqual(toolRows.map((r) => r.toolUseId), uses);
    for (const r of toolRows) {
      assert.ok(r.name && r.preview && /^sha256:[0-9a-f]{32}$/.test(r.digest), JSON.stringify(r));
      assert.ok(r.preview.length <= 200);
    }
    const closed = new Set(rows.filter((r) => r.kind === 'tool-result').map((r) => r.toolUseId));
    for (const id of results) assert.ok(uses.includes(id), `tool_result ${id} has no tool_use`);
    assert.ok(uses.filter((id) => closed.has(id)).length >= 1);
    assert.ok(rows.some((r) => r.kind === 'tool-result' && r.isError === true), 'the interrupt fixture\'s rejected tool_result is an error close');
  } finally { s.cleanup(); }
});

test('findings fold: counted by type since the last delivered brief; op.log reads rows back', async () => {
  const s = setup();
  try {
    const log = s.mk();
    log.finding({ type: 'orders-tripwire', rev: '3', expectedHash: 'a'.repeat(64), foundHash: 'b'.repeat(64) });
    await log.act(call({ verb: 'op.orders.set', caller: 'operator', args: { text: 'x', baseRev: '3' } }), () => ({ ok: false, status: 'refused', reason: "orders are Lenny's: set only from his client" }));
    const f = log.fold();
    assert.equal(f.count, 2);
    assert.deepEqual(f.byKind, { 'orders-tripwire': 1, refusal: 1 });
    assert.deepEqual(log.fold().byKind, f.byKind, 'an undelivered fold must not advance');
    log.commitFold(f);
    assert.equal(log.fold().count, 0);
    log.finding({ type: 'refusal', verb: 'op.say', reason: 'operator not running' });
    assert.deepEqual(log.fold().byKind, { refusal: 1 });

    const all = log.read();
    assert.equal(all.ok, true);
    assert.deepEqual(all.rows.map((r) => r.kind), ['finding', 'op', 'finding', 'finding']);
    assert.equal(log.read({ verb: 'op.orders.set' }).rows.length, 2);
    assert.equal(log.read({ caller: 'operator', kind: 'op' }).rows.length, 1);
    assert.deepEqual(s.mk().read({ verb: 'op.nothing' }).rows, []);
    // A new process continues the finding sequence instead of restarting it.
    const next = s.mk().finding({ type: 'note' });
    assert.equal(next.seq, 4);
  } finally { s.cleanup(); }
});

test('a repeat never swallows a new call: op.start → op.stop → op.start with a fresh nonce runs; with no stamp and no nonce it is refused', async () => {
  const s = setup();
  try {
    const log = s.mk();
    let starts = 0;
    const e = (verb, o = {}) => ({ verb, machineId: 'fx-machine', sessionId: 'sid-1', targetStamp: null, args: {}, caller: 'phone', ...o });
    const start = () => { starts++; return { ok: true, status: 'done', reason: null }; };
    const a = await log.act(e('op.start', { nonce: 'req-1' }), start);
    await log.act(e('op.stop', { nonce: 'req-2' }), () => ({ ok: true, status: 'done', reason: null }));
    const b = await log.act(e('op.start', { nonce: 'req-3' }), start);
    assert.equal(starts, 2, 'the second op.start ran');
    assert.ok(!b.repeat);
    assert.notEqual(a.opId, b.opId);
    // The SAME request retried (same nonce) is a repeat — the network retry case.
    const retry = await log.act(e('op.start', { nonce: 'req-3' }), start);
    assert.deepEqual([starts, retry.repeat, retry.opId], [2, true, b.opId]);
    // Neither a stamp nor a nonce: refused, logged as a finding, nothing ran.
    const bare = await log.act(e('op.start'), start);
    assert.deepEqual([bare.status, starts], ['refused', 2]);
    assert.match(bare.reason, /targetStamp or a nonce/);
    assert.ok(rowsOf(s.file).some((r) => r.kind === 'finding' && r.opId === bare.opId));
    assert.equal(rowsOf(s.file).find((r) => r.opId === b.opId).nonce, 'req-3');
    // A nonce leaves the old key alone: no nonce hashes exactly as before.
    assert.equal(oplog.opIdOf(call()), oplog.opIdOf({ ...call(), nonce: undefined }));
    assert.notEqual(oplog.opIdOf(call()), oplog.opIdOf({ ...call(), nonce: 'x' }));
  } finally { s.cleanup(); }
});

test('a read verb ({read:true}) runs every time, is logged, and never returns an earlier status — also after a restart', async () => {
  const s = setup();
  try {
    let state = 'idle';
    const e = { verb: 'op.status', machineId: 'fx-machine', sessionId: 'sid-1', targetStamp: null, args: {}, caller: 'phone', read: true };
    const status = () => ({ ok: true, status: 'done', reason: null, state });
    const log = s.mk();
    assert.equal((await log.act(e, status)).state, 'idle');
    state = 'busy';
    const second = await log.act(e, status);
    assert.deepEqual([second.state, second.repeat], ['busy', undefined]);
    state = 'off';
    assert.equal((await s.mk().act(e, status)).state, 'off', 'a restarted log still runs the read');
    const rows = rowsOf(s.file);
    assert.deepEqual(rows.map((r) => [r.kind, r.read, r.result.state]), [['op', true, 'idle'], ['op', true, 'busy'], ['op', true, 'off']]);
  } finally { s.cleanup(); }
});

test('masking: URL userinfo and curl -u / --user passwords never reach the log', () => {
  const pw = ['Sup3r', 'S3cret', 'Pw'].join('');
  assert.equal(oplog.mask(`psql postgres://admin:${pw}@db.example.invalid/app`), 'psql postgres://admin:***@db.example.invalid/app');
  assert.equal(oplog.mask(`curl -u admin:${pw} https://x.invalid`), 'curl -u admin:*** https://x.invalid');
  assert.equal(oplog.mask(`curl --user=admin:${pw} https://x.invalid`), 'curl --user=admin:*** https://x.invalid');
  assert.ok(!oplog.mask('Authorization: Bearer abc.def').includes('abc.def'), 'a short bearer token is masked too');
  // Ordinary text with colons and @ survives.
  assert.equal(oplog.mask('see https://example.invalid/a:b and mail fx@example.invalid at 10:30'), 'see https://example.invalid/a:b and mail fx@example.invalid at 10:30');
});
