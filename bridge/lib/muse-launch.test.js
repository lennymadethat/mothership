'use strict';
// Offline integration: actual create/send/start functions, registry and Muse
// argv builder. Only process creation is replaced; no native CLI or model call.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const SOURCE = process.env.MUSE_REPAIR_SOURCE || __dirname;
const tm = require(path.join(SOURCE, 'turn-model'));
const { createCardReader } = require(path.join(SOURCE, 'fleet/cards'));
const queueDirs = [];
test.after(() => { for (const dir of queueDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function load(file, overrides) {
  const local = createRequire(file), module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    require: id => Object.hasOwn(overrides, id) ? overrides[id] : local(id),
    module, exports: module.exports, __dirname: path.dirname(file), __filename: file,
    process, console, Buffer, setTimeout, clearTimeout, setInterval, clearInterval,
  }, { filename: file });
  return module.exports;
}

function runners({ failSpawn = false } = {}) {
  const children = [], calls = [], events = [];
  const muse = load(path.join(SOURCE, 'runners/muse-cli.js'), {
    child_process: { execSync: () => 'C:\\fixture\\muse.exe', exec: () => { throw Error('no probes'); } },
    '../spawn-cli': {
      ...require('./spawn-cli'),
      spawnCli(cmd, args, opts) {
        calls.push({ cmd, args: Array.from(args), opts });
        if (failSpawn) throw Error('fixture CreateProcess EACCES');
        const child = new EventEmitter();
        Object.assign(child, { pid: 9000 + children.length, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
        children.push(child);
        return child;
      },
    },
  });
  const dummy = { isBusy: () => false, busyKeys: () => [], livePids: () => new Map(), stop: () => false };
  const other = {};
  for (const id of ['../claude', './grok-cli', './opencode', './gemini', './agy-cli', './codex-cli', './openai', './forever']) other[id] = { ...dummy };
  const registry = load(path.join(SOURCE, 'runners/index.js'), { ...other, './muse-cli': muse });
  registry._avail.set('muse', true);
  return { registry, muse, children, calls, events };
}

function bridge(r) {
  const src = fs.readFileSync(path.join(SOURCE, '../bridge.js'), 'utf8');
  const sessions = {}, rows = [], frames = [], saved = [], replies = [];
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'muse-queue-'));
  queueDirs.push(dir);
  const durableQueue = require('./durable-queue').openQueue(path.join(dir, 'jobs.json'));
  const context = {
    sessions, queues: durableQueue.queues, durableQueue, claude: r.registry, turnModel: tm, turnErrors: require('./turn-errors'),
    DEFAULT_PROVIDER: 'codex', DEFAULT_FALLBACK: 'codex', CLAUDE_DEFAULT_MODEL: 'claude-sonnet-5',
    SAFE_KEY: /^[a-z0-9-]+$/, normalizeRepo: x => x, console,
    RETIRED_DESK_KEYS: new Set(['todo-desk', 'journal-desk']),
    saveSessions: () => saved.push(JSON.parse(JSON.stringify(sessions))),
    sessionList: () => Object.values(sessions), send: x => frames.push(x), reply: (_msg, x) => { replies.push(x); return x; },
    appendTranscript: (key, row) => rows.push({ key, ...row }),
    clearHangWatch() {}, clearSlotReserve() {}, maybeLeaveBillable() {}, maybeWalkUp() {},
    turnTiming: { begin: () => ({}), onEvent() {} }, hasPrimableHistory: () => false,
    chatMedia: { promptHint: () => '' }, hangPolicy: { isHangResetKind: () => false },
    emitActivity() {}, armHangWatch: () => () => {},
    loopPolicy: { reArmOnUserSend: () => null }, isSessionBusy: key => r.registry.isBusy(key),
    newQueueId: () => require('node:crypto').randomUUID(), emitQueue() {},
    scheduleStart: (_key, _delay, _reason, fn) => fn(),
    // bridge.js defines gateSession() at module top level; the source slices
    // eval'd here don't include that definition, so the harness supplies the
    // UNGOVERNED surface (no session enrolled => every gate hook is a no-op).
    // These tests exercise the ungoverned policy path; governed behaviour is
    // covered by gate-session's own suite.
    gateSession: () => ({
      isGoverned: () => false, enrolKey: () => false,
      openSession: async () => null, poolForProvider: () => null,
      wrapReceipt: () => {}, secondOpinionReceipt: () => {},
      checkpoint: async () => null, sessionPosition: async () => null,
    }),

    setInterval: () => ({ unref() {} }),
  };
  vm.createContext(context);
  const createCase = src.slice(src.indexOf("    case 'session.create': {"), src.indexOf("    case 'session.adopt': {"));
  vm.runInContext(`function create(msg) { switch ('session.create') { ${createCase} } }`, context);
  vm.runInContext(src.slice(src.indexOf('function startRun('), src.indexOf('/* ---- self-update')), context);
  vm.runInContext(src.slice(src.indexOf('function runPrompt('), src.indexOf('/* ---------------- scheduler')), context);
  vm.runInContext(src.slice(src.indexOf('function finishQueuedWork('), src.indexOf('// ── STUCK-QUEUE RECOVERY')), context);
  // Completion parsing is tested separately below. Keep real init callbacks
  // so epoch fencing is exercised without invoking recap/failover side effects.
  const realRun = r.registry.run;
  r.registry.run = a => { r.callback = a.onEvent; return realRun({ ...a, onEvent: ev => {
    r.events.push(ev);
    if (ev.kind !== 'done') a.onEvent(ev);
  } }); };
  return { context, sessions, rows, frames, saved, replies };
}

test('retired app desk keys cannot be recreated through session.create', () => {
  const r = runners(), b = bridge(r);
  for (const key of ['todo-desk', 'journal-desk']) {
    const answer = b.context.create({ key, provider: 'antigravity', repo: 'C:\\fixture' });
    assert.match(answer.error, /retired/);
    assert.equal(b.sessions[key], undefined);
  }
  assert.equal(b.saved.length, 0);
});

test('shared session launches keep a healthy Muse selection and retain all-capped work', () => {
  const r = runners(), b = bridge(r), key = 'shared-muse';
  b.context.create({ key, provider: 'muse', model: 'muse-wonder-full-1.0', repo: 'C:\\fixture' });
  Object.assign(b.sessions[key], { sharedRouting: true, sharedDefaults: true,
    sharedPolicy: { rungs: [{ provider: 'muse' }] } });
  b.context.providerWalled = () => false;
  b.context.maybeWalkUp = () => { throw Error('legacy walk-up must not run'); };
  b.context.maybeLeaveBillable = () => { throw Error('legacy routing must not run'); };
  b.context.runPrompt({ sessionKey: key, prompt: 'shared routing proof', requestId: 'shared-request-001' });
  assert.equal(r.calls.length, 1);
  r.children[0].emit('close', 0);
  b.context.finishQueuedWork(key, 'completed');
  b.sessions[key]._sharedRoutingBlocked = 'No verified subscription capacity; request retained';
  const answer = b.context.runPrompt({ sessionKey: key, prompt: 'held work', requestId: 'shared-request-002' });
  assert.equal(answer.retained, true); assert.equal(answer.state, 'capacity');
  assert.equal(r.calls.length, 1);
  assert.equal(b.context.durableQueue.get(key, 'shared-request-002').prompt, 'held work');
});

test('all catalog Muse ids survive real session.create, storage reload, resolution and actual --model argv', () => {
  for (const m of require('./model-catalog').catalog('muse').models) {
    const r = runners(), b = bridge(r), key = 'muse-fixture';
    assert.equal(b.context.create({ key, provider: 'muse', model: m.id, repo: 'C:\\fixture' }).ok, true);
    b.sessions[key] = JSON.parse(JSON.stringify(b.saved.at(-1)[key]));
    assert.equal(b.sessions[key].model, m.id);
    b.context.runPrompt({ sessionKey: key, prompt: 'offline fixture', noQueue: true });
    const sent = b.replies.at(-1);
    assert.equal(sent.ok, true, sent.error);
    const call = r.calls[0];
    assert.equal(call.args[call.args.indexOf('--model') + 1], m.id);
    assert.equal(b.sessions[key]._spawnedModel, m.id);
    assert.equal(r.registry.isBusy(key), true);
    assert.ok(r.registry.busyKeys().includes(key));
    assert.equal(r.registry.livePids().get(r.children[0].pid), key);
    const epoch = b.sessions[key]._runEpoch;
    const refused = b.context.runPrompt({ sessionKey: key, prompt: 'second request', noQueue: true });
    assert.equal(refused.busy, true);
    assert.equal(b.rows.length, 1, 'busy refusal must not append a user message');
    assert.equal(b.sessions[key]._runEpoch, epoch);
    assert.throws(() => b.context.startRun(key, 'direct overlapping launch'), /session busy/);
    assert.equal(b.sessions[key]._runEpoch, epoch, 'direct launch must not invalidate original callbacks');
    r.callback({ kind: 'init', sessionId: 'native-fixture', model: m.id, runId: sent.runId });
    assert.equal(b.sessions[key].claudeSessionId, 'native-fixture', 'late original events still reach the card');
    assert.equal(r.calls.length, 1);
    r.children[0].emit('close', 0);
    assert.equal(r.registry.isBusy(key), false);
    assert.equal(r.registry.busyKeys().includes(key), false);
    assert.equal(r.registry.livePids().has(r.children[0].pid), false);
    assert.equal(fs.existsSync(call.args[call.args.indexOf('--prompt-file') + 1]), false);
  }
});

test('Muse follow-up queues and leaves the original callback epoch intact', () => {
  const r = runners(), b = bridge(r), key = 'muse-queue';
  b.context.create({ key, provider: 'muse', model: 'muse-wonder-1.0', repo: 'C:\\fixture' });
  b.context.runPrompt({ sessionKey: key, prompt: 'first' });
  const epoch = b.sessions[key]._runEpoch;
  assert.equal(b.context.runPrompt({ sessionKey: key, prompt: 'follow-up' }).queued, true);
  assert.equal(b.sessions[key]._runEpoch, epoch);
  assert.equal(b.context.queues[key][0].prompt, 'follow-up');
  assert.equal(r.calls.length, 1);
  r.children[0].emit('close', 0);
});

test('early launch failure is durable and visible through reloaded card list, peek, and live UI event', () => {
  const r = runners({ failSpawn: true }), b = bridge(r), key = 'muse-failed';
  b.context.create({ key, provider: 'muse', model: 'muse-wonder-1.0', repo: 'C:\\fixture' });
  const result = b.context.runPrompt({ sessionKey: key, prompt: 'original design task' });
  assert.match(result.error, /CreateProcess EACCES/);
  assert.equal(b.rows[0].text, 'original design task');
  assert.equal(b.rows[1].ok, false);
  assert.equal(b.rows[1].provider, 'muse');
  assert.equal(b.rows[1].model, 'muse-wonder-1.0');
  assert.equal(b.rows[1].phase, 'launch');
  const stored = JSON.parse(JSON.stringify(b.saved.at(-1)[key]));
  for (const field of ['_activePrompt', '_activeRunId', '_activeProvider', '_tRecv']) assert.equal(stored[field], null);
  assert.equal(stored.claudeSessionId, null);
  const history = JSON.parse(JSON.stringify(b.rows));
  const reader = createCardReader({ sessions: () => [stored], busy: () => false, readTranscript: () => history, machineId: 'fixture' });
  assert.match(reader.list()[0].lastMessageError, /CreateProcess EACCES/);
  const peek = reader.peek({ key });
  assert.equal(peek.lastTurnRole, 'error');
  assert.match(peek.lastMessageError, /CreateProcess EACCES/);
  assert.equal(peek.lastMessage, null);
  assert.match(peek.tail.lines.at(-1).error, /CreateProcess EACCES/);
  const done = b.frames.find(f => f.ev?.kind === 'done');
  assert.equal(done.ev.ok, false);
  assert.match(done.ev.error, /CreateProcess EACCES/);
  assert.equal(r.calls.length, 1, 'no automatic retry or provider substitution');
  assert.equal(r.registry.isBusy(key), false);
  const args = r.calls[0].args;
  assert.equal(fs.existsSync(args[args.indexOf('--prompt-file') + 1]), false);
});

test('asynchronous Muse spawn error emits exactly one failed completion and releases ownership', () => {
  const r = runners(), events = [];
  r.registry.run({ key: 'async-failure', provider: 'muse', model: 'muse-wonder-1.0', prompt: 'fixture', onEvent: ev => events.push(ev) });
  r.children[0].emit('error', Error('fixture ENOENT'));
  r.children[0].emit('close', -1);
  const done = events.filter(ev => ev.kind === 'done');
  assert.equal(done.length, 1);
  assert.equal(done[0].ok, false);
  assert.equal(done[0].error, 'fixture ENOENT');
  assert.equal(r.registry.isBusy('async-failure'), false);
});

test('Muse family does not change other providers or accept foreign models', () => {
  for (const provider of Object.keys(tm.FAMILY_FOR_PROVIDER)) {
    assert.equal(tm.fitsProvider('muse-wonder-1.0', provider), provider === 'muse');
  }
  for (const id of ['gpt-6-astra', 'claude-opus-5', 'grok-4.7', 'Gemini 3.8 Flash (High)', 'gemini-3.8-flash', 'opencode/big-pickle', 'muse-', 'muse-wonder 1.0']) {
    assert.equal(tm.fitsProvider(id, 'muse'), false, id);
  }
  assert.equal(tm.resolveTurnModel({ provider: 'muse', requestedModel: 'muse-wonder-1.0', explicit: true }).model, 'muse-wonder-1.0');
  assert.equal(tm.resolveTurnModel({ provider: 'muse', requestedModel: 'muse-wonder-1.0' }).model, null);
  assert.equal(tm.resolveTurnModel({ provider: 'muse', cardModel: 'muse-wonder-1.0', requestedModel: 'muse-spark-1.3', explicit: true }).model, 'muse-wonder-1.0');
});

test('fleet.spawn checks the stored model before sending and never reports an invented model', async () => {
  const { createSpawner } = require(path.join(SOURCE, 'fleet/spawn'));
  for (const discarded of [false, true]) {
    const r = runners(), b = bridge(r);
    const spawner = createSpawner({
      roots: ['C:\\fixture'], isDir: async () => ({ ok: true }), realpath: async p => p,
      registry: { list: async () => ({ ok: true, peers: [], cards: [] }) },
      headroom: { verdict: async () => ({ ok: true, verdict: 'go' }) },
      createCard: async a => {
        const result = b.context.create(a);
        if (discarded) result.session.model = null;
        return result;
      },
      sendCard: async a => { b.context.runPrompt({ sessionKey: a.key, prompt: a.text, noQueue: a.noQueue }); return b.replies.at(-1); },
    });
    const result = await spawner.spawn({ name: 'muse-spawn', repo: 'C:\\fixture', provider: 'muse', model: 'muse-wonder-1.0', task: 'offline design task', opId: 'fixture-only' });
    assert.equal(result.ok, !discarded, result.reason);
    assert.equal(result.model, discarded ? null : 'muse-wonder-1.0');
    assert.equal(r.calls.length, discarded ? 0 : 1);
    if (discarded) {
      assert.match(result.reason, /model.*task was NOT sent/);
      assert.equal(b.rows.length, 0);
    } else {
      assert.equal(b.rows[0].text, 'offline design task');
      r.children[0].emit('close', 0);
    }
  }
});
