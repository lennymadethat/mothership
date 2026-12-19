const { test } = require('node:test');
const assert = require('node:assert/strict');
const tellLib = require('./tell-any.js');

/* What these stand for (the reach build, 2026-10-20):
 *  - fleet.tellAny sends ONE turn into a Codex / Grok / Antigravity / opencode / Muse conversation
 *    by resuming it through the bridge's runners — and refuses, by name and with the evidence, a
 *    session that looks live, a card's, another system's, an unknown one or a nonsense id
 *  - the message is labelled as Carl's, never Lenny's
 *  - the metered vendor keys are gone from the environment at the instant the runner spawns, and
 *    back afterwards; one run per conversation; a bounded run time
 *  - every call writes one oplog row (refusals too); a run that outlives waitMs writes a second
 *  - NOTHING here spawns a CLI or touches a store: `other`, `runners` and the timers are fakes */

const ID = '01a13697-92a5-76e2-9f6c-d940b94907c6';
const NOW = Date.parse('2026-10-20T20:00:00Z');

const goodRow = (o = {}) => ({
  sessionId: `codex:${ID}`, nativeSessionId: ID, cli: 'codex', label: 'Codex', title: 'Fix the login', cwd: 'C:\\Users\\operator\\Documents\\app', model: 'gpt-6-astra',
  live: false, liveState: 'idle', liveBasis: 'quiet', tellable: true, tellableWhy: null, owner: 'lenny', ...o,
});
function fakeOther(rowOrFn = goodRow()) {
  const calls = { lookup: [], markOwn: [], invalidate: 0 };
  return {
    calls,
    lookup: async (q) => { calls.lookup.push(q); const r = typeof rowOrFn === 'function' ? rowOrFn(q) : rowOrFn; return r && r.ok === false ? r : { ok: true, row: r }; },
    markOwn: (c, id) => calls.markOwn.push([c, id]),
    invalidate: () => { calls.invalidate++; },
  };
}
// A runner that records the call, snapshots the env at spawn time, and lets the test finish the run by hand.
function fakeRunners(opts = {}) {
  const calls = []; const stopped = [];
  const api = {
    calls, stopped, emit: null, envAtSpawn: null,
    run(args) {
      calls.push(args);
      api.envAtSpawn = { ...opts.env };
      if (opts.throws) throw new Error(opts.throws);
      api.emit = args.onEvent;
      if (opts.autoDone) setImmediate(() => { args.onEvent({ kind: 'delta', text: 'partial ' }); args.onEvent({ kind: 'done', ok: true, text: opts.autoDone, sessionId: ID }); });
      return 'run-1';
    },
    stop(key) { stopped.push(key); return true; },
  };
  return api;
}
const fakeOplog = () => { const rows = []; return { rows, record: (e, r) => rows.push({ e, r }) }; };
const fakeTimers = () => {
  const t = []; let id = 0;
  return { set: (fn, ms) => { const h = { id: ++id, fn, ms, unref() {} }; t.push(h); return h; }, clear: (h) => { const i = t.indexOf(h); if (i >= 0) t.splice(i, 1); }, pending: t, fire: (h) => { const i = t.indexOf(h); if (i >= 0) t.splice(i, 1); h.fn(); } };
};
const mk = (o = {}) => {
  const env = o.env || { PATH: 'p', OPENAI_API_KEY: 'sk-live-openai', XAI_API_KEY: 'xai-live', HOME_X: 'h' };
  const runners = o.runners || fakeRunners({ env, autoDone: 'I fixed it.' });
  const other = o.other || fakeOther();
  const oplog = fakeOplog();
  const timers = o.timers;
  const ta = tellLib.createTellAny({ other, runners, oplog, now: () => NOW, env, runMaxMs: o.runMaxMs, setTimer: timers ? timers.set : undefined, clearTimer: timers ? timers.clear : undefined });
  return { ta, other, runners, oplog, env, timers };
};

test('a tell to an idle Codex session resumes THAT conversation in ITS folder through the codex runner, labelled as Carl, and returns the answer as data', async () => {
  const m = mk();
  const r = await m.ta.tell({ cli: 'codex', sessionId: `codex:${ID}`, text: 'what did you change?', caller: 'operator' });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.equal(r.state, 'answered');
  assert.equal(r.answer.text, 'I fixed it.');
  assert.equal(r.sessionId, `codex:${ID}`);
  assert.equal(r.cwd, 'C:\\Users\\operator\\Documents\\app');
  const c = m.runners.calls[0];
  assert.equal(c.provider, 'codex');
  assert.equal(c.resumeSessionId, ID);
  assert.equal(c.cwd, 'C:\\Users\\operator\\Documents\\app');
  assert.equal(c.model, 'gpt-6-astra');
  assert.equal(c.key, `tellany:codex:${ID}`);
  assert.equal(c.prompt, "[Carl, Lenny's operator agent, via the Mothership]: what did you change?");
  assert.ok(!/lenny:/i.test(c.prompt.split(']:')[0].replace("Lenny's", '')), 'never from Lenny');
  assert.deepEqual(m.other.calls.markOwn, [['codex', ID]], 'its own write is not "someone else using it" afterwards');
  assert.equal(m.other.calls.invalidate, 1);
  assert.deepEqual(m.ta.inflight(), [], 'the slot is released');
});

test('each CLI goes to its own runner with its own id; agy is an alias; a cli:id for another CLI is refused', async () => {
  for (const [cli, provider] of [['grok', 'grok'], ['agy', 'antigravity'], ['antigravity', 'antigravity'], ['opencode', 'opencode'], ['muse', 'muse']]) {
    const canon = provider;
    const m = mk({ other: fakeOther(goodRow({ cli: canon, nativeSessionId: ID, sessionId: `${canon}:${ID}`, model: null })) });
    const r = await m.ta.tell({ cli, sessionId: ID, text: 'hi' });
    assert.equal(r.ok, true, cli);
    assert.equal(m.runners.calls[0].provider, provider, cli);
    assert.equal(m.runners.calls[0].resumeSessionId, ID);
    assert.equal(m.runners.calls[0].model, undefined, 'no recorded model: the runner keeps its own default');
  }
  const m = mk();
  const r = await m.ta.tell({ cli: 'codex', sessionId: `grok:${ID}`, text: 'hi' });
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /different CLI/);
  assert.equal(m.runners.calls.length, 0);
});

test('a recorded model the runner would not accept is dropped, not forwarded', async () => {
  const m = mk({ other: fakeOther(goodRow({ cli: 'grok', model: 'gpt-6-astra; rm -rf' })) });
  await m.ta.tell({ cli: 'grok', sessionId: ID, text: 'hi' });
  assert.equal(m.runners.calls[0].model, undefined);
});

test('refused, by name and with the evidence: a session that looks live is never resumed', async () => {
  const live = goodRow({ tellable: false, live: true, liveState: 'live', liveBasis: 'a Codex terminal has it open (pid 100)', tellableWhy: 'looks live: a Codex terminal has it open (pid 100)' });
  const m = mk({ other: fakeOther(live) });
  const r = await m.ta.tell({ cli: 'codex', sessionId: ID, text: 'hello' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /refused — Codex session "Fix the login" in C:\\Users\\operator\\Documents\\app: looks live: a Codex terminal has it open/);
  assert.equal(r.liveState, 'live');
  assert.equal(m.runners.calls.length, 0, 'nothing was spawned');
  assert.deepEqual(m.ta.inflight(), []);
});

test('refused: a card\'s conversation, another system\'s, and an id nothing has — nothing guessed, nothing sent', async () => {
  const card = mk({ other: fakeOther(goodRow({ tellable: false, tellableWhy: 'a Mothership card holds this conversation (key fleet-count): use card_send, never a second run beside it' })) });
  assert.match((await card.ta.tell({ cli: 'codex', sessionId: ID, text: 'x' })).reason, /card_send/);
  const none = mk({ other: fakeOther(() => null) });
  const n = await none.ta.tell({ cli: 'codex', sessionId: ID, text: 'x' });
  assert.equal(n.status, 'refused');
  assert.match(n.reason, /nothing guessed, nothing sent/);
  assert.equal(card.runners.calls.length + none.runners.calls.length, 0);
});

test('a failed read of the store is an error that says so, never a send', async () => {
  const m = mk({ other: fakeOther({ ok: false, row: null, reason: 'the session scan timed out after 25 s' }) });
  const r = await m.ta.tell({ cli: 'codex', sessionId: ID, text: 'x' });
  assert.equal(r.status, 'error');
  assert.match(r.reason, /could not read the Codex session: the session scan timed out/);
  assert.equal(m.runners.calls.length, 0);
  const thrower = mk({ other: { lookup: async () => { throw new Error('kaboom'); } } });
  assert.match((await thrower.ta.tell({ cli: 'codex', sessionId: ID, text: 'x' })).reason, /kaboom/);
});

test('input is validated before anything is read: unknown CLI (Claude included), bad id, empty or over-long text', async () => {
  const m = mk();
  const ref = async (a) => (await m.ta.tell(a));
  assert.match((await ref({ cli: 'claude', sessionId: ID, text: 'x' })).reason, /unknown CLI "claude".*SendMessage/);
  assert.match((await ref({ cli: 'codex', sessionId: '../../etc', text: 'x' })).reason, /conversation id/);
  assert.match((await ref({ cli: 'codex', sessionId: ID })).reason, /text required/);
  assert.match((await ref({ cli: 'codex', sessionId: ID, text: '   ' })).reason, /text required/);
  assert.match((await ref({ cli: 'codex', sessionId: ID, text: 'x'.repeat(12_001) })).reason, /limit 12000/);
  assert.equal(m.other.calls.lookup.length, 0, 'no store was read for a malformed call');
  assert.equal(m.runners.calls.length, 0);
  const off = tellLib.createTellAny({ other: null, runners: fakeRunners() });
  assert.match((await off.tell({ cli: 'codex', sessionId: ID, text: 'x' })).reason, /other-CLI reader is not running/);
});

test('the metered vendor keys are absent from the environment at spawn and restored after, even when the runner throws', async () => {
  const env = { PATH: 'p', OPENAI_API_KEY: 'sk-1', CODEX_API_KEY: 'c', XAI_API_KEY: 'x', GEMINI_API_KEY: 'g', ANTHROPIC_API_KEY: 'a', OPENROUTER_API_KEY: 'o', KEEP_ME: 'k' };
  const runners = fakeRunners({ env, autoDone: 'ok' });
  const m = mk({ env, runners });
  await m.ta.tell({ cli: 'codex', sessionId: ID, text: 'x' });
  assert.deepEqual(runners.envAtSpawn, { PATH: 'p', KEEP_ME: 'k' }, 'only the non-metered variables were visible to the spawn');
  assert.equal(env.OPENAI_API_KEY, 'sk-1', 'restored');
  assert.equal(env.XAI_API_KEY, 'x');
  const env2 = { OPENAI_API_KEY: 'sk-2', PATH: 'p' };
  const bad = mk({ env: env2, runners: fakeRunners({ env: env2, throws: 'spawn EACCES' }) });
  const r = await bad.ta.tell({ cli: 'codex', sessionId: ID, text: 'x' });
  assert.equal(r.status, 'error');
  assert.match(r.reason, /did not start: spawn EACCES/);
  assert.equal(env2.OPENAI_API_KEY, 'sk-2', 'restored after a throw');
  assert.deepEqual(bad.ta.inflight(), [], 'a failed start frees the slot');
});

test('one run per conversation: a second tell while one is going is busy (never queued), and a different conversation is unaffected', async () => {
  const runners = fakeRunners({ env: {} });
  const m = mk({ runners, env: {} });
  const first = m.ta.tell({ cli: 'codex', sessionId: ID, text: 'one', waitMs: 5000 });
  await new Promise((r) => setImmediate(r));
  const emitFirst = runners.emit;
  assert.deepEqual(m.ta.inflight(), [`codex:${ID}`]);
  const second = await m.ta.tell({ cli: 'codex', sessionId: ID, text: 'two' });
  assert.equal(second.status, 'busy');
  assert.match(second.reason, /already going.*one run per session, never queued/);
  assert.equal(runners.calls.length, 1);
  const other = '01a13697-0000-76e2-9f6c-d940b94907c6';
  const third = m.ta.tell({ cli: 'codex', sessionId: other, text: 'three', waitMs: 10 });
  await new Promise((r) => setImmediate(r));
  assert.equal(runners.calls.length, 2, 'another conversation runs at once');
  emitFirst({ kind: 'done', ok: true, text: 'done one' });
  assert.equal((await first).status, 'done');
  assert.equal((await third).status, 'partial');
});

test('two calls racing on the same conversation cannot both pass the check', async () => {
  const runners = fakeRunners({ env: {}, autoDone: 'ok' });
  const m = mk({ runners, env: {} });
  const [a, b] = await Promise.all([
    m.ta.tell({ cli: 'codex', sessionId: ID, text: 'a' }),
    m.ta.tell({ cli: 'codex', sessionId: ID, text: 'b' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), ['busy', 'done']);
  assert.equal(runners.calls.length, 1);
});

test('a run that outlives waitMs answers partial/running and its end is a second oplog row; the slot stays held until it ends', async () => {
  const timers = fakeTimers();
  const runners = fakeRunners({ env: {} });
  const m = mk({ runners, env: {}, timers });
  const p = m.ta.tell({ cli: 'codex', sessionId: ID, text: 'slow one', waitMs: 5000, caller: 'operator' });
  await new Promise((r) => setImmediate(r));
  const waitTimer = timers.pending.find((t) => t.ms === 5000);
  assert.ok(waitTimer, 'the wait is bounded by waitMs');
  timers.fire(waitTimer);
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(r.status, 'partial');
  assert.equal(r.state, 'running');
  assert.match(r.reason, /still running after 5 s.*fleet_peek/);
  assert.deepEqual(m.ta.inflight(), [`codex:${ID}`], 'the conversation is still held');
  assert.equal(m.oplog.rows.length, 1);
  runners.emit({ kind: 'delta', text: 'late ' });
  runners.emit({ kind: 'done', ok: true, text: '' });
  await new Promise((r2) => setImmediate(r2));
  assert.deepEqual(m.ta.inflight(), []);
  assert.equal(m.oplog.rows.length, 2, 'the finish is logged too');
  assert.equal(m.oplog.rows[1].e.args.phase, 'finished');
  assert.equal(m.oplog.rows[1].r.answer.text, 'late', 'with no done.text the streamed words are the answer');
});

test('waitMs 0 sends without waiting; waitMs is clamped to 90 s', async () => {
  const timers = fakeTimers();
  const runners = fakeRunners({ env: {} });
  const m = mk({ runners, env: {}, timers });
  const r = await m.ta.tell({ cli: 'codex', sessionId: ID, text: 'fire and forget', waitMs: 0 });
  assert.equal(r.status, 'done');
  assert.equal(r.state, 'started');
  assert.match(r.note, /fleet_peek/);
  runners.emit({ kind: 'done', ok: true, text: 'x' });
  await new Promise((r2) => setImmediate(r2));
  assert.equal(m.oplog.rows.length, 2, 'started row + finished row');
  const m2 = mk({ runners: fakeRunners({ env: {} }), env: {}, timers: fakeTimers() });
  const p = m2.ta.tell({ cli: 'codex', sessionId: ID, text: 'x', waitMs: 9_999_999 });
  await new Promise((r2) => setImmediate(r2));
  assert.ok(m2.timers.pending.some((t) => t.ms === tellLib.WAIT_MAX_MS), 'clamped to 90 s');
  m2.runners.emit({ kind: 'done', ok: true, text: 'x' });
  await p;
});

test('a run that never ends is stopped at the hard cap and reported as failed', async () => {
  const timers = fakeTimers();
  const runners = fakeRunners({ env: {} });
  const m = mk({ runners, env: {}, timers, runMaxMs: 600_000 });
  const p = m.ta.tell({ cli: 'codex', sessionId: ID, text: 'x', waitMs: 90_000 });
  await new Promise((r) => setImmediate(r));
  const hard = timers.pending.find((t) => t.ms === 600_000);
  assert.ok(hard, 'a bounded run time is armed');
  timers.fire(hard);
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.state, 'failed');
  assert.match(r.reason, /timed out after 10 min and was stopped/);
  assert.deepEqual(runners.stopped, [`tellany:codex:${ID}`]);
  assert.deepEqual(m.ta.inflight(), []);
});

test('a failed run is an error with the CLI\'s own reason, never a success', async () => {
  const runners = fakeRunners({ env: {} });
  const m = mk({ runners, env: {} });
  const p = m.ta.tell({ cli: 'grok', sessionId: ID, text: 'x', waitMs: 1000 });
  await new Promise((r) => setImmediate(r));
  runners.emit({ kind: 'done', ok: false, error: 'grok: 402 usage balance' });
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /the Grok Build run failed: grok: 402 usage balance/);
});

test('every call writes ONE oplog row: sent, refused and busy alike, with verb, caller and the conversation', async () => {
  const m = mk();
  await m.ta.tell({ cli: 'codex', sessionId: ID, text: 'hello there', caller: 'operator' });
  await m.ta.tell({ cli: 'claude', sessionId: ID, text: 'x', caller: 'operator' });
  const live = mk({ other: fakeOther(goodRow({ tellable: false, tellableWhy: 'looks live: x' })) });
  await live.ta.tell({ cli: 'codex', sessionId: ID, text: 'y', caller: 'phone' });
  assert.equal(m.oplog.rows.length, 2);
  assert.equal(m.oplog.rows[0].e.verb, 'fleet.tellAny');
  assert.equal(m.oplog.rows[0].e.caller, 'operator');
  assert.equal(m.oplog.rows[0].e.sessionId, `codex:${ID}`);
  assert.equal(m.oplog.rows[0].e.args.text, 'hello there', 'oplog.js masks and caps it');
  assert.equal(m.oplog.rows[0].r.status, 'done');
  assert.equal(m.oplog.rows[1].r.status, 'refused');
  assert.equal(live.oplog.rows.length, 1);
  assert.equal(live.oplog.rows[0].e.caller, 'phone');
  // a log that throws never costs the answer
  const boom = tellLib.createTellAny({ other: fakeOther(), runners: fakeRunners({ env: {}, autoDone: 'ok' }), oplog: { record: () => { throw new Error('disk full'); } }, env: {} });
  assert.equal((await boom.tell({ cli: 'codex', sessionId: ID, text: 'x' })).status, 'done');
});

test('the real oplog masks a key in the message and caps the text in the row', async () => {
  const os = require('os'); const fs = require('fs'); const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellany-oplog-'));
  const oplog = require('../operator/oplog.js').createOplog({ dataDir: dir });
  const ta = tellLib.createTellAny({ other: fakeOther(), runners: fakeRunners({ env: {}, autoDone: 'ok' }), oplog, env: {} });
  await ta.tell({ cli: 'codex', sessionId: ID, text: `use sk-testfixture-api03-abcdefghijklmnop for it ${'z'.repeat(400)}`, caller: 'operator' });
  const rows = oplog.read({ verb: 'fleet.tellAny' }).rows;
  assert.equal(rows.length, 1);
  assert.ok(!/abcdefghijklmnop/.test(JSON.stringify(rows[0])), 'the key is masked');
  assert.ok(rows[0].args.text.length <= 200);
  assert.equal(rows[0].args.textChars > 400, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('withScrubbedEnv restores exactly what it took and leaves other variables alone', () => {
  const env = { A: '1', OPENAI_API_KEY: 'k', B: '2' };
  const seen = tellLib.withScrubbedEnv(env, () => ({ ...env }));
  assert.deepEqual(seen, { A: '1', B: '2' });
  assert.deepEqual(env, { A: '1', OPENAI_API_KEY: 'k', B: '2' });
  assert.throws(() => tellLib.withScrubbedEnv(env, () => { throw new Error('x'); }));
  assert.equal(env.OPENAI_API_KEY, 'k');
});
