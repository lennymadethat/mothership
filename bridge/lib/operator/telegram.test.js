'use strict';
// Slice 8a — the Telegram lane against fakes only. No network: every Bot API
// call is a scripted fake fetch (a long poll that hangs until it is aborted).
// No real CARL: a fake brain, or the real brain.js over held.fake-claude's
// in-memory child — never a spawn, never a kill (pids are impossible). Every
// clock and timer is injected. The fakes are seated before anything is
// required, and nothing here sends a real Telegram message.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOKEN = '987654321:AAFakeTokenForTestsOnly_0123456789xyz';
const SECRET = TOKEN.split(':')[1];
const CHAT = '4242001';
const SID = '00000000-0000-4000-8000-0000000000a1';
const T0 = 1_760_000_000_000;

/* ------------------------------------------------------------ the fakes --- */

const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function fakeClock(t0 = T0) {
  let now = t0;
  let seq = 0;
  const timers = [];
  const setTimeout = (fn, ms) => { const t = { id: ++seq, at: now + Math.max(0, Number(ms) || 0), fn }; timers.push(t); return t.id; };
  const clearTimeout = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
  async function advance(ms) {
    const target = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      if (!timers.length || timers[0].at > target) break;
      const t = timers.shift();
      now = Math.max(now, t.at);
      t.fn();
      await flush();
    }
    now = target;
    await flush();
  }
  // The delay of the newest pending timer (the poller's backoff sleep).
  const lastDelay = () => { const t = [...timers].sort((a, b) => b.id - a.id)[0]; return t ? t.at - now : null; };
  return { now: () => now, setTimeout, clearTimeout, advance, timers, lastDelay };
}

function fakeTelegram({ fail = {} } = {}) {
  const calls = [];
  // Attachments: file_id -> {path, bytes} (getFile + the download) | {getFile: {status, body}} | {download: status}.
  const files = new Map();
  const polls = [];             // scripted getUpdates answers: an update array | {status, body} | an Error
  let msgId = 1000;
  let hanging = 0;
  let maxHanging = 0;
  let release = null;
  const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  async function fetch(url, init) {
    if (String(url).includes('/file/bot')) {
      const fp = String(url).split(`/file/bot${TOKEN}/`)[1];
      calls.push({ url: String(url), method: 'download', body: { file_path: fp } });
      const f = [...files.values()].find((x) => x.path === fp);
      if (!f) return { status: 404, ok: false, arrayBuffer: async () => new ArrayBuffer(0) };
      if (f.download) return { status: f.download, ok: false, arrayBuffer: async () => new ArrayBuffer(0) };
      const b = Buffer.from(f.bytes);
      return { status: 200, ok: true, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) };
    }
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    if (method === 'getFile') {
      calls.push({ url: String(url), method, body });
      const f = files.get(body.file_id);
      if (f && f.getFile) return res(f.getFile.status, f.getFile.body);
      if (!f) return res(400, { ok: false, error_code: 400, description: 'Bad Request: invalid file_id' });
      return res(200, { ok: true, result: { file_id: body.file_id, file_path: f.path, file_size: Buffer.byteLength(f.bytes) } });
    }
    calls.push({ url: String(url), method, body });
    if (method === 'getUpdates') {
      if (polls.length) {
        const p = polls.shift();
        if (p instanceof Error) throw p;
        if (p && p.status) return res(p.status, p.body);
        return res(200, { ok: true, result: p });
      }
      // A real long poll: it hangs until an update is released or the request is aborted.
      hanging++;
      maxHanging = Math.max(maxHanging, hanging);
      return new Promise((resolve, reject) => {
        let done = false;
        const fin = () => { if (done) return false; done = true; hanging--; release = null; return true; };
        release = (result) => { if (fin()) resolve(res(200, { ok: true, result })); };
        const abort = () => { if (fin()) reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })); };
        if (init.signal.aborted) abort();
        else init.signal.addEventListener('abort', abort, { once: true });
      });
    }
    if (fail[method] && fail[method].length) {
      const f = fail[method].shift();
      if (f instanceof Error) throw f;
      return res(f.status, f.body);
    }
    if (method === 'sendMessage') return res(200, { ok: true, result: { message_id: ++msgId, chat: { id: Number(body.chat_id) }, text: body.text } });
    if (method === 'sendChatAction') return res(200, { ok: true, result: true });
    return res(404, { ok: false, error_code: 404, description: 'Not Found' });
  }
  return {
    fetch, calls, polls, files,
    getFiles: () => calls.filter((c) => c.method === 'getFile').map((c) => c.body.file_id),
    sends: () => calls.filter((c) => c.method === 'sendMessage'),
    sent: () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text),
    typing: () => calls.filter((c) => c.method === 'sendChatAction').length,
    getUpdates: () => calls.filter((c) => c.method === 'getUpdates'),
    hanging: () => hanging,
    maxHanging: () => maxHanging,
    release: (result) => { if (release) release(result); },
  };
}

// A brain with the lane's view of it: start / say / status / subscribe. emit()
// builds the frame exactly like brain.js forward(): {type, machine, frame, ...p, kind}.
function fakeBrain(over = {}) {
  const calls = [];
  const subs = new Set();
  let st = { enabled: true, state: 'idle', busy: false, sessionId: SID, ...(over.status || {}) };
  let n = 0;
  const b = {
    calls,
    setStatus(s) { st = { ...st, ...s }; },
    emit(frame, payload = {}) {
      const kind = frame === 'op.event' ? payload.kind : frame.slice(3);
      const f = { type: 'op.event', machine: 'testbox', frame, ...payload, kind };
      for (const fn of [...subs]) fn(f);
    },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    subscribers: () => subs.size,
    status: () => ({ ...st }),
    async start(p) {
      calls.push(['start', p]);
      if (over.start) return over.start(p, b);
      st = { ...st, state: 'starting' };
      return { ok: true, status: 'done', reason: null, sessionId: SID };
    },
    async say(p) {
      calls.push(['say', p]);
      if (over.say) return over.say(p, b);
      if (p.selfCheck) return { ok: true, status: 'done', reason: null, selfCheck: true, sent: true };
      st = { ...st, busy: true };
      n += 1;
      return { ok: true, status: 'done', reason: null, saidId: `said-${n}`, sent: true, sendId: `s${n}`, sentAt: 0 };
    },
  };
  return b;
}

/* -------------------------------------------------- the code under test --- */

const tg = require('./telegram.js');
const { createOplog } = require('./oplog.js');
const { createDesk } = require('./said.js');
const verbs = require('./verbs.js');
const brainLib = require('./brain.js');
const selfcheck = require('./selfcheck.js');
const { fakeChild } = require('./held.fake-claude.js');

let uid = 0;
function update(text, { now, chat = CHAT, id, date, noText = false } = {}) {
  const updateId = id != null ? id : 10_000 + (++uid);
  const message = { message_id: updateId, date: date != null ? date : Math.floor(now / 1000), chat: { id: Number(chat), type: 'private' }, from: { id: Number(chat), is_bot: false } };
  if (!noText) message.text = text;
  else message.sticker = { file_id: 'x', emoji: '👍' };
  return { update_id: updateId, message };
}

function rig({ brain, clock, tgApi, state, dir, ...over } = {}) {
  const own = !dir;
  const d = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lane-'));
  const statePath = path.join(d, 'telegram-state.json');
  if (state) fs.writeFileSync(statePath, JSON.stringify(state));
  const c = clock || fakeClock();
  const t = tgApi || fakeTelegram();
  const b = brain || fakeBrain();
  const logs = [];
  const writes = [];
  const rows = [];
  const real = createOplog({ dataDir: d, now: c.now });
  let idn = 0;
  const lane = tg.createTelegramLane({
    token: TOKEN, chatId: CHAT, brain: b, statePath, dataDir: d, machine: 'testbox',
    fetch: t.fetch, now: c.now, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout,
    uploadsDir: path.join(d, 'uploads'),
    log: (l) => logs.push(l),
    oplog: { record: (e, r) => { const row = real.record(e, r); rows.push(JSON.stringify(row)); return row; } },
    writeFile: (file, text) => { writes.push(text); fs.writeFileSync(file, text); },
    newId: () => `n${++idn}`,
    ...over,
  });
  return {
    lane, clock: c, tg: t, brain: b, logs, writes, rows, dir: d, statePath,
    rowsOf: (verb) => rows.map((s) => JSON.parse(s)).filter((x) => x.verb === verb),
    state: () => JSON.parse(fs.readFileSync(statePath, 'utf8')),
    msg: (text, o = {}) => update(text, { now: c.now(), ...o }),
    cleanup: () => { try { lane.stop(); } catch { /* stopped */ } if (own) fs.rmSync(d, { recursive: true, force: true }); },
  };
}

const PRIMED = (offset = 1) => ({ primed: true, offset });
test('Grok: activity keeps the Telegram request live and its answer names the actual helm',async()=>{
  const r=rig({state:PRIMED(7000)});
  try {
    r.lane.start({poll:false});r.tg.polls.push([r.msg('hello',{id:7000})]);await r.lane.pollOnce();await flush();
    r.brain.emit('op.started',{saidId:'said-1',helm:'grok',receiptBasis:'grok-agent-activity'});
    await r.clock.advance(12000);assert.deepEqual(r.tg.sent(),[]);
    answer(r.brain,'said-1','A Grok answer.',{helm:'grok',model:'grok-4.7',costUsdTurn:null});await flush();
    assert.match(r.tg.sent()[0],/A Grok answer\.[\s\S]*grok-4.7 via Grok/);
  } finally {r.cleanup();}
});
test('Antigravity: activity keeps the Telegram request live and its answer names the actual helm',async()=>{
  const r=rig({state:PRIMED(7000)});
  try {
    r.lane.start({poll:false});r.tg.polls.push([r.msg('hello',{id:7000})]);await r.lane.pollOnce();await flush();
    r.brain.emit('op.started',{saidId:'said-1',helm:'antigravity',receiptBasis:'antigravity-agent-activity'});
    await r.clock.advance(12000);assert.deepEqual(r.tg.sent(),[]);
    answer(r.brain,'said-1','A Antigravity answer.',{helm:'antigravity',model:'gemini-3.8-flash-high',costUsdTurn:null});await flush();
    assert.match(r.tg.sent()[0],/A Antigravity answer\.[\s\S]*gemini-3.8-flash-high via Antigravity/);
  } finally {r.cleanup();}
});
// A turn of CARL's on said-<n> is answered: he is idle again, the done frame, the idle frame.
function answer(b, saidId, text, extra = {}) {
  b.setStatus({ state: 'idle', busy: false });
  b.emit('op.done', { saidIds: [saidId], heldSaidIds: [], stoppedSaidIds: [], failedSaidIds: [], text, turnMs: 2000, costUsdTurn: 0.05, resultId: `res-${saidId}`, status: 'success', ...extra });
  b.emit('op.state', { state: 'idle', prev: 'busy' });
}

/* --------------------------------------------------------- the secrets --- */

test('readCreds: both secrets by NAME (env first, then .env.master); a missing or malformed one is named, never its value', () => {
  const file = `A=1\nTG_CHAT_ID_LENNY=${CHAT}\r\nexport TG_TOKEN_CARL="${TOKEN}"\n`;
  assert.deepEqual(tg.readCreds({ env: {}, envMasterPath: 'x', readFile: () => file }), { ok: true, token: TOKEN, chatId: CHAT });
  const envFirst = tg.readCreds({ env: { TG_TOKEN_CARL: TOKEN, TG_CHAT_ID_LENNY: '77' }, readFile: () => { throw new Error('never read'); } });
  assert.deepEqual(envFirst, { ok: true, token: TOKEN, chatId: '77' });
  assert.deepEqual(tg.readCreds({ env: {}, envMasterPath: 'x', readFile: () => 'TG_CHAT_ID_LENNY=5\n' }), { ok: false, reason: 'TG_TOKEN_CARL not found (env, then .env.master)' });
  const enoent = () => { const e = new Error('gone'); e.code = 'ENOENT'; throw e; };
  assert.deepEqual(tg.readCreds({ env: {}, envMasterPath: 'x', readFile: enoent }), { ok: false, reason: 'TG_TOKEN_CARL and TG_CHAT_ID_LENNY not found (env, then .env.master: .env.master unreadable (ENOENT))' });
  const bad = tg.readCreds({ env: { TG_TOKEN_CARL: 'not-a-token-value', TG_CHAT_ID_LENNY: CHAT } });
  assert.deepEqual(bad, { ok: false, reason: 'TG_TOKEN_CARL is not shaped like a bot token' });
  assert.deepEqual(tg.readCreds({ env: { TG_TOKEN_CARL: TOKEN, TG_CHAT_ID_LENNY: '@lenny' } }), { ok: false, reason: 'TG_CHAT_ID_LENNY is not a numeric chat id' });
  const scrub = tg.makeScrub(TOKEN);
  assert.equal(scrub(`https://api.telegram.org/bot${TOKEN}/getUpdates and ${SECRET} and bot123456:${'Z'.repeat(35)}`), 'https://api.telegram.org/bot<token>/getUpdates and <token> and bot<token>');
});

/* ------------------------------------------------------------- inbound --- */

test('inbound: only Lenny\'s chat is read — a foreign chat id is ignored (no turn, no answer, no row) and logged once per id', async () => {
  const r = rig({ state: PRIMED(100) });
  try {
    assert.equal(r.lane.start({ poll: false }).ok, true);
    r.tg.polls.push([r.msg('hi', { chat: '999', id: 100 }), r.msg('again', { chat: '999', id: 101 }), r.msg('me too', { chat: '-1005', id: 102 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(r.brain.calls, [], 'no turn');
    assert.deepEqual(r.tg.sent(), [], 'never answered');
    assert.deepEqual(r.logs.filter((l) => /ignored a message/.test(l)), [
      "[telegram] ignored a message from chat 999 (not Lenny's chat): never answered",
      "[telegram] ignored a message from chat -1005 (not Lenny's chat): never answered",
    ]);
    assert.equal(r.state().offset, 103, 'the offset still moves past them');
    assert.deepEqual(r.rows, [], 'a stranger leaves no op row');
  } finally { r.cleanup(); }
});

test('inbound: the first run skips the backlog (offset -1, nothing acted on); the offset is persisted per update, so a restart never processes one twice', async () => {
  const c = fakeClock();
  const t = fakeTelegram();
  const b = fakeBrain();
  const a = rig({ clock: c, tgApi: t, brain: b });
  let a2 = null;
  try {
    a.lane.start({ poll: false });
    assert.match(a.logs[0], /^\[telegram\] ON: one poller on CARL's bot, Lenny's chat only \(first run: the backlog is skipped\)$/);
    t.polls.push([a.msg('an old message from yesterday', { id: 90 })]);   // what offset -1 hands back
    await a.lane.pollOnce();
    assert.deepEqual(t.getUpdates()[0].body, { offset: -1, timeout: 0, allowed_updates: ['message', 'callback_query'] });
    assert.deepEqual([a.state().primed, a.state().offset], [true, 91]);
    assert.deepEqual(b.calls, [], 'the backlog is never acted on');
    assert.ok(a.logs.includes('[telegram] first run: earlier updates skipped, never acted on (polling from update 91)'));
    t.polls.push([a.msg('/start', { id: 91 }), a.msg('/start', { id: 92 })]);
    await a.lane.pollOnce();
    await flush();
    assert.deepEqual(t.getUpdates()[1].body, { timeout: 50, allowed_updates: ['message', 'callback_query'], offset: 91 });
    assert.equal(a.state().offset, 93);
    assert.deepEqual(t.sent(), ['CARL here.', 'CARL here.']);
    a.lane.stop();
    // The restart: a new lane on the same state file.
    a2 = rig({ clock: c, tgApi: t, brain: b, dir: a.dir });
    a2.lane.start({ poll: false });
    // Telegram hands 92 back (as if it was never confirmed) with a new 93: 92 is skipped, never answered twice.
    t.polls.push([a.msg('/start', { id: 92 }), a.msg('/start', { id: 93 })]);
    await a2.lane.pollOnce();
    await flush();
    assert.equal(t.getUpdates()[2].body.offset, 93, 'the restart polls from the persisted offset');
    assert.deepEqual(t.sent(), ['CARL here.', 'CARL here.', 'CARL here.'], 'update 92 was answered once');
    assert.equal(a2.state().offset, 94);
  } finally { if (a2) a2.lane.stop(); a.cleanup(); }
});

test('after 6 quiet days the lane polls without the old offset (Telegram may restart update ids below it after a quiet week), then keeps the new one', async () => {
  const r = rig({ state: { primed: true, offset: 900_000, offsetAt: T0 - 7 * 86_400_000 } });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('/start', { id: 1234 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(r.tg.getUpdates()[0].body, { timeout: 50, allowed_updates: ['message', 'callback_query'] }, 'no offset after a quiet week');
    assert.deepEqual(r.tg.sent(), ['CARL here.'], 'an id below the old offset is not dropped');
    assert.deepEqual([r.state().offset, r.state().offsetAt], [1235, T0]);
    assert.ok(r.logs.includes('[telegram] no update for 7 days: polling without the old offset (Telegram may restart update ids after a quiet week)'));
    r.tg.polls.push([r.msg('/start', { id: 1235 })]);
    await r.lane.pollOnce();
    assert.equal(r.tg.getUpdates()[1].body.offset, 1235, 'fresh again: the new offset is used');
  } finally { r.cleanup(); }
});

test('/start answers one line "CARL here." and starts no turn; the inbound row says so, and the send row has the message id and bytes', async () => {
  const r = rig({ state: PRIMED(5) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('/start', { id: 5 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(r.tg.sent(), ['CARL here.']);
    assert.deepEqual(r.brain.calls, [], 'no start, no say: no turn');
    const [inbound] = r.rowsOf('op.say');
    assert.deepEqual([inbound.kind, inbound.caller, inbound.helm, inbound.nonce, inbound.args.text, inbound.result.disposition], ['op', 'telegram', 'telegram', 'tg-5', '/start', 'start']);
    const [out] = r.rowsOf('telegram.send');
    assert.deepEqual(out.args, { method: 'sendMessage', kind: 'start', bytes: 10, part: null, of: null, saidId: null, tries: 1 });
    assert.equal(out.result.messageId, 1001);
    assert.equal(r.tg.sends()[0].body.parse_mode, undefined, 'never Markdown');
  } finally { r.cleanup(); }
});

test('a text message is a desk message: brain.say({text, clientMsgId:"tg-<update_id>", caller:"telegram"}) exactly as the phone\'s op.say; typing starts; the state holds no chat id', async () => {
  const r = rig({ state: PRIMED(700) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('what is running?', { id: 700 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(r.brain.calls, [['say', { text: 'what is running?', clientMsgId: 'tg-700', caller: 'telegram' }]]);
    assert.equal(r.tg.typing(), 1, 'typing when the turn starts');
    assert.deepEqual(r.tg.sent(), [], 'nothing to the chat until he answers');
    const st = r.state();
    assert.deepEqual(st.queue, []);
    assert.deepEqual(st.inflight.map((x) => [x.updateId, x.saidId]), [[700, 'said-1']]);
    const [row] = r.rowsOf('op.say');
    assert.deepEqual([row.caller, row.args.text, row.result.ok, row.result.saidId, row.result.disposition], ['telegram', 'what is running?', true, 'said-1', 'sent']);
    for (const w of r.writes) assert.ok(!w.includes(CHAT), 'the chat id is never written to the state');
  } finally { r.cleanup(); }
});

test('start-on-first-message: CARL off → start({resume:true}) → the gate asks for the self-check → it runs (fresh check-tg nonce) and the lane waits for its verdict → then the message', async () => {
  let passed = false;
  const b = fakeBrain({
    status: { state: 'off', sessionId: SID },
    say: (p, br) => {
      if (p.selfCheck) return { ok: true, status: 'done', reason: null, selfCheck: true, sent: true };
      if (!passed) return { ok: false, status: 'refused', reason: 'CARL has not passed the self-check since this start: send op.say {selfCheck:true} first, and read its verdict' };
      br.setStatus({ busy: true });
      return { ok: true, status: 'done', reason: null, saidId: 'said-77', sent: true };
    },
  });
  const r = rig({ brain: b, state: PRIMED(10) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('hello carl', { id: 10 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(b.calls.map((x) => x[0]), ['start', 'say', 'say']);
    assert.deepEqual(b.calls[0][1], { resume: true, caller: 'telegram' });
    assert.deepEqual(b.calls[2][1], { selfCheck: true, clientMsgId: 'check-tg-n1', caller: 'telegram' });
    await r.clock.advance(30_000);
    assert.equal(b.calls.length, 3, 'waiting on the verdict: nothing else goes to him');
    assert.ok(r.tg.typing() >= 2, 'typing while he checks himself');
    assert.deepEqual(r.tg.sent(), []);
    passed = true;
    b.emit('op.event', { kind: 'selfcheck', verdict: { ok: true, failures: [] } });
    await flush();
    assert.deepEqual(b.calls.map((x) => x[0]), ['start', 'say', 'say', 'say']);
    assert.deepEqual(b.calls[3][1], { text: 'hello carl', clientMsgId: 'tg-10', caller: 'telegram' });
    assert.equal(r.lane._open().has('said-77'), true);
    r.lane.stop();   // one poller per bot: the next lane needs the bot
    // A fresh start when no session is on record.
    const fresh = rig({ brain: fakeBrain({ status: { state: 'dead', sessionId: null } }), state: PRIMED(1) });
    try {
      fresh.lane.start({ poll: false });
      fresh.tg.polls.push([fresh.msg('hi', { id: 1 })]);
      await fresh.lane.pollOnce();
      await flush();
      assert.deepEqual(fresh.brain.calls[0], ['start', { resume: false, caller: 'telegram' }]);
    } finally { fresh.cleanup(); }
  } finally { r.cleanup(); }
});

test('a failed self-check verdict is answered in plain sentences and the message is NOT sent; the one queued behind it is dropped and counted', async () => {
  const b = fakeBrain({
    status: { state: 'off', sessionId: SID },
    say: (p) => (p.selfCheck ? { ok: true, status: 'done', reason: null, selfCheck: true, sent: true }
      : { ok: false, status: 'refused', reason: 'CARL has not passed the self-check since this start: send op.say {selfCheck:true} first, and read its verdict' }),
  });
  const r = rig({ brain: b, state: PRIMED(20) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('one', { id: 20 })]);
    await r.lane.pollOnce();
    await flush();
    r.tg.polls.push([r.msg('two', { id: 21 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(r.tg.sent(), ['queued behind the current reply']);
    b.emit('op.event', { kind: 'selfcheck', verdict: { ok: false, failures: [{ check: 'denied', name: 'Monitor', detail: 'x' }, { check: 'mcp', name: 'mothership', detail: 'y' }] } });
    await flush();
    assert.deepEqual(r.tg.sent()[1], [
      "CARL didn't pass his self-check, so your message wasn't sent:",
      '• He still had Monitor, which his check expects to be blocked.',
      '• His door to the board wasn’t connected.',
      "The bridge stopped him. Nothing is retried; send it again when you're ready and he checks himself again first.",
      '(1 more message waiting behind it was not sent either.)',
    ].join('\n'));
    assert.equal(r.tg.sent().length, 2);
    assert.equal(b.calls.filter((x) => x[0] === 'say' && !x[1].selfCheck).length, 1, 'his words were never re-sent');
    assert.deepEqual(r.state().queue, []);
    const dispositions = r.rowsOf('op.say').map((x) => [x.args.text, x.result.disposition]);
    assert.deepEqual(dispositions.sort(), [['one', 'selfcheck-failed'], ['two', 'dropped']]);
  } finally { r.cleanup(); }
});

test('a gate refusal is replied VERBATIM, once — never retried (usage cap on say; not elevated on start)', async () => {
  const CAP = 'usage gate: the Claude window is at 91% (CARL stops at 85%); resets 2026-10-09T20:00:00.000Z';
  const b = fakeBrain({ say: () => ({ ok: false, status: 'refused', reason: CAP }) });
  const r = rig({ brain: b, state: PRIMED(30) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('build the thing', { id: 30 })]);
    await r.lane.pollOnce();
    await flush();
    await r.clock.advance(10 * 60_000);
    b.emit('op.state', { state: 'idle', prev: 'busy' });
    await flush();
    assert.deepEqual(r.tg.sent(), [CAP]);
    assert.equal(b.calls.length, 1, 'one say, no retry');
    const [row] = r.rowsOf('op.say');
    assert.deepEqual([row.result.status, row.result.reason, row.result.disposition], ['refused', CAP, 'say-refused']);
    r.lane.stop();   // one poller per bot: the next lane needs the bot
    const NOT_HIGH = 'not elevated: Medium — CARL launches only from the elevated bridge';
    const s = rig({ brain: fakeBrain({ status: { state: 'off' }, start: () => ({ ok: false, status: 'refused', reason: NOT_HIGH }) }), state: PRIMED(1) });
    try {
      s.lane.start({ poll: false });
      s.tg.polls.push([s.msg('hello?', { id: 1 })]);
      await s.lane.pollOnce();
      await flush();
      assert.deepEqual(s.tg.sent(), [NOT_HIGH]);
      assert.deepEqual(s.brain.calls.map((x) => x[0]), ['start'], 'no say after a refused start');
    } finally { s.cleanup(); }
  } finally { r.cleanup(); }
});

test('CARL busy: messages wait in the local FIFO (persisted), the chat is told ONCE, and each goes in on idle, in order, one turn each', async () => {
  const b = fakeBrain({ status: { state: 'busy', busy: true } });
  const r = rig({ brain: b, state: PRIMED(30) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('first', { id: 30 }), r.msg('second', { id: 31 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(b.calls, [], 'never written mid-turn');
    assert.deepEqual(r.tg.sent(), ['queued behind the current reply']);
    assert.deepEqual(r.state().queue.map((q) => [q.updateId, q.clientMsgId, q.text]), [[30, 'tg-30', 'first'], [31, 'tg-31', 'second']]);
    r.tg.polls.push([r.msg('third', { id: 32 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(r.tg.sent(), ['queued behind the current reply'], 'told once, not per message');
    b.setStatus({ state: 'idle', busy: false });
    b.emit('op.state', { state: 'idle', prev: 'busy' });
    await flush();
    assert.deepEqual(b.calls.map((x) => x[1].text), ['first'], 'one at a time');
    answer(b, 'said-1', 'Answer one.');
    await flush();
    assert.deepEqual(b.calls.map((x) => x[1].text), ['first', 'second']);
    answer(b, 'said-2', 'Answer two.');
    await flush();
    assert.deepEqual(b.calls.map((x) => x[1].text), ['first', 'second', 'third']);
    answer(b, 'said-3', 'Answer three.');
    await flush();
    const stamp = 'answered in 2.0 s · $0.05 API-equivalent · subscription, not billed';
    assert.deepEqual(r.tg.sent(), ['queued behind the current reply', `Answer one.\n\n${stamp}`, `Answer two.\n\n${stamp}`, `Answer three.\n\n${stamp}`]);
    assert.deepEqual(r.state().queue, []);
    // A new backlog episode tells the chat again.
    b.setStatus({ state: 'busy', busy: true });
    r.tg.polls.push([r.msg('fourth', { id: 33 })]);
    await r.lane.pollOnce();
    await flush();
    assert.equal(r.tg.sent().at(-1), 'queued behind the current reply');
  } finally { r.cleanup(); }
});

test('identical text to the previous Telegram message within 60 s is dropped (a row, no answer); after 60 s it goes', async () => {
  const r = rig({ state: PRIMED(40) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('status?', { id: 40 })]);
    await r.lane.pollOnce();
    await flush();
    answer(r.brain, 'said-1', 'All quiet.');
    await flush();
    await r.clock.advance(30_000);
    r.tg.polls.push([r.msg('  status?  ', { id: 41 })]);
    await r.lane.pollOnce();
    await flush();
    assert.equal(r.brain.calls.length, 1, 'the repeat never reached him');
    const repeat = r.rowsOf('op.say').find((x) => x.nonce === 'tg-41');
    assert.deepEqual([repeat.result.status, repeat.result.disposition], ['refused', 'repeat']);
    await r.clock.advance(61_000);
    r.tg.polls.push([r.msg('status?', { id: 42 })]);
    await r.lane.pollOnce();
    await flush();
    assert.equal(r.brain.calls.length, 2, 'after 60 s the same words go');
    assert.equal(r.tg.sent().length, 1, 'the dropped one got no answer');
  } finally { r.cleanup(); }
});

/* ------------------------------------------------------------ outbound --- */

test('the done frame: the plain-English block FIRST (label + fence stripped), then the rest in ≤ 3800-char chunks on paragraph boundaries, in order, then the stamp; never Markdown', async () => {
  const r = rig({ state: PRIMED(50) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('report', { id: 50 })]);
    await r.lane.pollOnce();
    await flush();
    const paras = Array.from({ length: 9 }, (_, i) => `Paragraph ${i + 1}: ${'word '.repeat(190).trim()}`);
    const body = ['**Board** — three sessions, `fleet:readme` among them.', '```\nline one\n\nline two\n```', ...paras].join('\n\n');
    const text = `${body}\n\nIn plain English:\n\n\`\`\`\nThree sessions are running and one needs you.\n\`\`\``;
    answer(r.brain, 'said-1', text, { turnMs: 17_000, costUsdTurn: 0.21 });
    await flush();
    const sends = r.tg.sends();
    const texts = sends.map((s) => s.body.text);
    assert.equal(texts[0], 'Three sessions are running and one needs you.', 'the plain-English block alone, first');
    const chunks = texts.slice(1);
    assert.ok(chunks.length >= 3, `chunked (${chunks.length})`);
    for (const c of chunks) assert.ok(c.length <= 3800, `a chunk of ${c.length}`);
    const STAMP = 'answered in 17 s · $0.21 API-equivalent · subscription, not billed';
    assert.ok(chunks.at(-1).endsWith(`\n\n${STAMP}`), 'the stamp last');
    const joined = chunks.join('\n\n').slice(0, -(STAMP.length + 2));
    assert.equal(joined, body, 'every word, in order, cut only at paragraph boundaries');
    assert.ok(!texts.some((t) => /In plain English/i.test(t)), 'the label is stripped');
    for (const s of sends) assert.equal(Object.prototype.hasOwnProperty.call(s.body, 'parse_mode'), false, 'parse_mode is never set');
    const outRows = r.rowsOf('telegram.send');
    assert.equal(outRows.length, sends.length, 'one row per send');
    outRows.forEach((row, i) => {
      assert.equal(row.args.bytes, Buffer.byteLength(texts[i], 'utf8'));
      assert.deepEqual([row.args.part, row.args.of, row.args.saidId], [i + 1, sends.length, 'said-1']);
      assert.equal(row.result.messageId, 1001 + i);
      assert.ok(!JSON.stringify(row).includes('Paragraph 1'), 'never the text');
    });
  } finally { r.cleanup(); }
});

test('replyMessages / chunkText / splitReply / stampOf: legacy block, no plain block, a surrogate pair never cut, too long → the desk has the rest', () => {
  assert.deepEqual(tg.splitReply('Body.\n\n```\nPLAIN ENGLISH: It worked.\n```'), { plain: 'It worked.', body: 'Body.' });
  assert.deepEqual(tg.splitReply('Body.\n\n**In plain English:**\n```text\nAll good.\n```'), { plain: 'All good.', body: 'Body.' });
  assert.deepEqual(tg.replyMessages({ text: 'Just this.', turnMs: 900 }), [{ kind: 'chunk', text: 'Just this.\n\nanswered in 0.9 s · subscription, not billed' }]);
  assert.deepEqual(tg.replyMessages({ text: 'In plain English:\n```\nOnly this.\n```' }), [{ kind: 'plain-english', text: 'Only this.' }]);
  assert.deepEqual(tg.replyMessages({ text: '' , turnMs: 3000, costUsdTurn: 0 }).map((m) => m.text), ['(CARL answered with no text; the desk shows the turn.)\n\nanswered in 3.0 s · $0.00 API-equivalent · subscription, not billed']);
  assert.equal(tg.stampOf({}), '');
  const emoji = '😀'.repeat(3000);                       // 6000 UTF-16 units, no spaces, no newlines
  const cut = tg.chunkText(emoji, 3800);
  assert.equal(cut.join(''), emoji);
  for (const c of cut) {
    assert.ok(c.length <= 3800);
    assert.ok(!/[\uD800-\uDBFF]$/.test(c) && !/^[\uDC00-\uDFFF]/.test(c), 'never between a surrogate pair');
  }
  // Too long for the chat: twelve chunks, then the cut note (the stamp rides on it, it fits).
  const paras = Array.from({ length: 60 }, (_, i) => `P${String(i).padStart(2, '0')} ${'x'.repeat(3786)}`);
  const msgs = tg.replyMessages({ text: paras.join('\n\n'), turnMs: 60_000, costUsdTurn: 1.5 });
  assert.equal(msgs.length, 13);
  assert.deepEqual(msgs.slice(0, 12).map((m) => m.text), paras.slice(0, 12));
  assert.equal(msgs[12].text, `[… ${48 * 3790} more characters: the desk has the whole reply]\n\nanswered in 60 s · $1.50 API-equivalent · subscription, not billed`);
  for (const m of msgs) assert.ok(m.text.length <= 3800);
  // A tail line that fits rides on the last chunk.
  const fits = tg.replyMessages({ text: 'Short.', turnMs: 12_400 });
  assert.deepEqual(fits, [{ kind: 'chunk', text: 'Short.\n\nanswered in 12 s · subscription, not billed' }]);
});

test('noack past 10 s → one line "CARL didn\'t acknowledge; the desk shows the same"; an early noack waits for 10 s and a late echo cancels it', async () => {
  const r = rig({ state: PRIMED(60) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('are you there', { id: 60 })]);
    await r.lane.pollOnce();
    await flush();
    await r.clock.advance(10_000);
    r.brain.emit('op.event', { kind: 'noack', saidId: 'said-1', id: 's1' });
    r.brain.emit('op.event', { kind: 'noack', saidId: 'said-1', id: 's1' });
    await flush();
    assert.deepEqual(r.tg.sent(), ["CARL didn't acknowledge; the desk shows the same"], 'one line');
    const typed = r.tg.typing();
    await r.clock.advance(15_000);
    assert.equal(r.tg.typing(), typed, 'no typing while he has not acknowledged');
    r.brain.emit('op.hasit', { saidId: 'said-1', uuid: 'u-late', late: true });   // revived
    await flush();
    assert.equal(r.tg.typing(), typed + 1, 'a late echo brings the typing back');
    answer(r.brain, 'said-1', 'Here now.');
    await flush();
    assert.equal(r.tg.sent().length, 2);
    // An early noack (6 s) is held to the 10 s mark; the echo at 8 s cancels it.
    r.tg.polls.push([r.msg('second try', { id: 61 })]);
    await r.lane.pollOnce();
    await flush();
    await r.clock.advance(6000);
    r.brain.emit('op.event', { kind: 'noack', saidId: 'said-2' });
    await r.clock.advance(2000);
    r.brain.emit('op.hasit', { saidId: 'said-2', uuid: 'u2' });
    await r.clock.advance(5000);
    assert.equal(r.tg.sent().filter((t) => /acknowledge/.test(t)).length, 1, 'no second noack line');
  } finally { r.cleanup(); }
});

test('died / stopped / stopped-by-selfcheck → one line with the plain reason; the waiting messages are not sent; pending-hold and delivery notices say nothing', async () => {
  // died: held marks the send failed (died), then the state frame says dead.
  const r = rig({ state: PRIMED(70) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('do the long thing please', { id: 70 })]);
    await r.lane.pollOnce();
    await flush();
    r.tg.polls.push([r.msg('and then this', { id: 71 })]);   // waits behind it
    await r.lane.pollOnce();
    await flush();
    r.brain.emit('op.event', { kind: 'delivery-notice', text: '[Cross-session delivery notice] held', msgId: 'm1', recipient: 'x' });
    r.brain.emit('op.event', { kind: 'ratelimit', pct5h: 40 });
    r.brain.emit('op.event', { kind: 'hold', ids: ['s1'], saidIds: ['said-1'] });
    await flush();
    assert.deepEqual(r.tg.sent(), ['queued behind the current reply'], 'hold, delivery-notice, ratelimit: nothing');
    r.brain.setStatus({ state: 'dead', busy: false });
    r.brain.emit('op.event', { kind: 'failed', saidId: 'said-1', reason: 'died' });
    r.brain.emit('op.state', { state: 'dead', prev: 'busy', reason: 'exit 3221225786' });
    await flush();
    assert.deepEqual(r.tg.sent().slice(1), ['CARL stopped unexpectedly (exit 3221225786) before he answered your message (“do the long thing please”). 1 waiting message was not sent. The desk shows the same; your next message here brings him back.']);
    assert.deepEqual(r.brain.calls.map((x) => x[1].text), ['do the long thing please'], 'never restarted by itself');
    assert.deepEqual([r.state().queue, r.state().inflight], [[], []]);
  } finally { r.cleanup(); }
  // Stopped from the desk (op.stop): failed(died) then state off.
  const s = rig({ state: PRIMED(1) });
  try {
    s.lane.start({ poll: false });
    s.tg.polls.push([s.msg('hi', { id: 1 })]);
    await s.lane.pollOnce();
    await flush();
    s.brain.setStatus({ state: 'off', busy: false });
    s.brain.emit('op.event', { kind: 'failed', saidId: 'said-1', reason: 'died' });
    s.brain.emit('op.state', { state: 'off', prev: 'busy', reason: 'exit 1' });
    await flush();
    assert.deepEqual(s.tg.sent(), ['CARL was stopped from the desk before he answered your message (“hi”). The desk shows the same; your next message here brings him back.']);
  } finally { s.cleanup(); }
  // A failed self-check run from the desk stops him with a message waiting here.
  const q = rig({ brain: fakeBrain({ status: { state: 'busy', busy: true } }), state: PRIMED(1) });
  try {
    q.lane.start({ poll: false });
    q.tg.polls.push([q.msg('queued one', { id: 1 })]);
    await q.lane.pollOnce();
    await flush();
    q.brain.setStatus({ state: 'stopped-by-selfcheck', busy: false });
    q.brain.emit('op.state', { state: 'off', prev: 'busy', reason: 'exit 1' });
    await flush();
    assert.deepEqual(q.tg.sent(), ['queued behind the current reply', "CARL didn't pass his self-check, so the bridge stopped him. 1 waiting message was not sent. The desk shows the same; your next message here brings him back."]);
    assert.deepEqual(q.brain.calls, []);
  } finally { q.cleanup(); }
  // Stopped mid-reply by Stop on the desk (an interrupt): the done frame names it stopped.
  const i = rig({ state: PRIMED(1) });
  try {
    i.lane.start({ poll: false });
    i.tg.polls.push([i.msg('long one', { id: 1 })]);
    await i.lane.pollOnce();
    await flush();
    i.brain.setStatus({ state: 'idle', busy: false });
    i.brain.emit('op.done', { saidIds: [], stoppedSaidIds: ['said-1'], status: 'stopped', text: 'partial' });
    await flush();
    assert.deepEqual(i.tg.sent(), ["CARL's reply was stopped before it finished (Stop on the desk). The desk shows what he had."]);
  } finally { i.cleanup(); }
});

test('typing: sendChatAction when the turn starts and every 5 s while he works on it; a hold pauses it, a follow-up resumes it, done ends it', async () => {
  const r = rig({ state: PRIMED(80) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('think hard', { id: 80 })]);
    await r.lane.pollOnce();
    await flush();
    assert.equal(r.tg.typing(), 1);
    await r.clock.advance(5000);
    assert.equal(r.tg.typing(), 2);
    await r.clock.advance(5000);
    assert.equal(r.tg.typing(), 3);
    for (const c of r.tg.calls.filter((x) => x.method === 'sendChatAction')) assert.deepEqual(c.body, { chat_id: CHAT, action: 'typing' });
    r.brain.emit('op.event', { kind: 'hold', saidIds: ['said-1'] });
    await r.clock.advance(15_000);
    assert.equal(r.tg.typing(), 3, 'a held send shows nothing yet');
    r.brain.emit('op.event', { kind: 'followup', saidId: 'said-1', uuid: 'u1' });
    await flush();
    assert.equal(r.tg.typing(), 4, 'his follow-up turn on it brings typing back');
    await r.clock.advance(5000);
    assert.equal(r.tg.typing(), 5);
    answer(r.brain, 'said-1', 'Done thinking.');
    await r.clock.advance(20_000);
    assert.equal(r.tg.typing(), 5, 'done ends it');
  } finally { r.cleanup(); }
});

test('the web desk\'s own exchanges are never mirrored out: frames for a saidId the lane did not mint say nothing', async () => {
  const r = rig({ state: PRIMED(1) });
  try {
    r.lane.start({ poll: false });
    r.brain.emit('op.done', { saidIds: ['said-from-the-phone'], text: 'An answer for the phone.', turnMs: 1000, costUsdTurn: 0.01 });
    r.brain.emit('op.event', { kind: 'noack', saidId: 'said-from-the-phone' });
    r.brain.emit('op.event', { kind: 'failed', saidId: 'said-from-the-phone', reason: 'write-error' });
    r.brain.emit('op.event', { kind: 'selfcheck', verdict: { ok: false, failures: [{ check: 'mcp' }] } });
    await r.clock.advance(20_000);
    assert.deepEqual(r.tg.calls.filter((c) => c.method !== 'getUpdates'), []);
  } finally { r.cleanup(); }
});

test('a message older than 30 min is answered, never sent; a sticker gets one line; neither starts a turn', async () => {
  const r = rig({ state: PRIMED(90) });
  try {
    r.lane.start({ poll: false });
    const old = Math.floor((r.clock.now() - 45 * 60_000) / 1000);
    r.tg.polls.push([r.msg('from before the outage', { id: 90, date: old }), r.msg(null, { id: 91, noText: true })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(r.tg.sent(), [
      'That message (“from before the outage”) is 45 min old: it waited while the bridge was down, so it was not sent to CARL. Send it again if you still need it.',
      tg.TEXT_ONLY_LINE,
    ]);
    assert.deepEqual(r.brain.calls, []);
    assert.deepEqual(r.rowsOf('op.say').map((x) => x.result.disposition), ['stale', 'not-text']);
  } finally { r.cleanup(); }
});

test('a restart never re-sends what was in CARL\'s hands or mid-handover (ONE line); an untouched queued message still goes, unless it is over 30 min old', async () => {
  const at = T0 - 60_000;
  const r = rig({ state: { primed: true, offset: 60,
    queue: [
      { updateId: 55, text: 'from last night', at: T0 - 3 * 3600_000, date: 1, taking: false },
      { updateId: 58, text: 'second thing', at, date: 1, taking: true },
      { updateId: 59, text: 'third thing', at, date: 1, taking: false },
    ],
    inflight: [{ updateId: 57, saidId: 'said-x', sentAt: at, preview: 'first thing' }] } });
  try {
    r.lane.start({ poll: false });
    await flush();
    assert.deepEqual(r.tg.sent(), ['The bridge restarted, so 3 of your messages got no answer here. Nothing was re-sent; the desk shows where they stopped. Send again what you still need. 1 message still waiting goes to him when he is free.']);
    assert.deepEqual(r.brain.calls, [['say', { text: 'third thing', clientMsgId: 'tg-59', caller: 'telegram' }]], 'only the untouched, fresh one goes');
    assert.deepEqual([r.state().queue, r.state().inflight.map((x) => x.saidId)], [[], ['said-1']]);
    assert.deepEqual(r.rowsOf('op.say').map((x) => [x.nonce, x.result.disposition]), [['tg-55', 'restart-dropped'], ['tg-58', 'restart-dropped'], ['tg-59', 'sent']]);
    assert.match(r.rowsOf('op.say')[0].result.reason, /^stale: it waited 180 min while the bridge was down$/);
    assert.ok(r.logs.includes('[telegram] restart: 3 messages from before the restart got no answer; told the chat once, nothing re-sent; 1 still queued'));
  } finally { r.cleanup(); }
  // Only lost ones: one line, nothing goes.
  const q = rig({ state: { primed: true, offset: 9, queue: [], inflight: [{ updateId: 8, saidId: 'said-y', sentAt: T0, preview: 'what about rir?' }] } });
  try {
    q.lane.start({ poll: false });
    await flush();
    assert.deepEqual(q.tg.sent(), ['The bridge restarted, so your message (“what about rir?”) got no answer here. Nothing was re-sent; the desk shows where it stopped. Send it again if you still need it.']);
    assert.deepEqual(q.brain.calls, []);
  } finally { q.cleanup(); }
});

/* --------------------------------------------------------- the records --- */

test('every inbound message → one op row (verb op.say, caller telegram) with the text masked and capped at 200 like every arg', async () => {
  const r = rig({ state: PRIMED(95) });
  try {
    r.lane.start({ poll: false });
    const key = `sk-testfixture-${'a1'.repeat(20)}`;
    const long = `deploy it with ${key} then ${'tell me more '.repeat(40)}`;
    r.tg.polls.push([r.msg(long, { id: 95 })]);
    await r.lane.pollOnce();
    await flush();
    const rows = r.rowsOf('op.say');
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.args.text.length, 200);
    assert.ok(row.args.text.endsWith('…'));
    assert.ok(row.args.text.includes('sk-testfixture-***') && !row.args.text.includes(key), 'masked before it is written');
    assert.equal(row.args.chars, long.length);
    assert.deepEqual([row.verb, row.caller, row.helm, row.machineId, row.nonce], ['op.say', 'telegram', 'telegram', 'testbox', 'tg-95']);
    // record() writes as it happened: never a receipt, never a finding.
    const actions = fs.readFileSync(path.join(r.dir, 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(actions.filter((x) => x.kind === 'finding').length, 0);
  } finally { r.cleanup(); }
});

test('the token never appears in any log line, oplog row or state write — even when Telegram\'s errors carry it', async () => {
  const t = fakeTelegram({
    fail: {
      sendMessage: [
        new Error(`request to https://api.telegram.org/bot${TOKEN}/sendMessage failed, reason: ECONNRESET`),
        { status: 502, body: { ok: false, error_code: 502, description: `Bad Gateway for bot${TOKEN}` } },
        { status: 500, body: { ok: false, error_code: 500, description: `Internal error ${SECRET}` } },
      ],
      sendChatAction: [new Error(`connect ETIMEDOUT for bot${TOKEN}`)],
    },
  });
  t.polls.push({ status: 409, body: { ok: false, error_code: 409, description: `Conflict: terminated by other getUpdates request; bot${TOKEN}` } });
  t.polls.push(new Error(`fetch failed: https://api.telegram.org/bot${TOKEN}/getUpdates`));
  const r = rig({ tgApi: t, state: PRIMED(1) });
  try {
    r.lane.start({ poll: false });
    let p = r.lane.pollOnce();
    await flush();
    await r.clock.advance(1000);
    await p;
    p = r.lane.pollOnce();
    await flush();
    await r.clock.advance(2000);
    await p;
    t.polls.push([r.msg('hello', { id: 1 })]);
    await r.lane.pollOnce();
    await flush();
    answer(r.brain, 'said-1', 'Hi.');
    await flush();
    await r.clock.advance(1000);
    await r.clock.advance(2000);
    await flush();
    r.lane.stop();
    const everything = [...r.logs, ...r.rows, ...r.writes, fs.readFileSync(path.join(r.dir, 'actions.jsonl'), 'utf8'), fs.readFileSync(r.statePath, 'utf8')];
    for (const s of everything) {
      assert.ok(!s.includes(TOKEN), `the token leaked: ${s.slice(0, 160)}`);
      assert.ok(!s.includes(SECRET), `the token's secret half leaked: ${s.slice(0, 160)}`);
    }
    assert.ok(r.logs.some((l) => l.includes('bot<token>') && /409/.test(l)), 'the 409 was logged, scrubbed');
    assert.ok(r.logs.some((l) => /sendMessage \(chunk\) failed after 3 tries/.test(l)), 'the failed send was logged, scrubbed');
    const failedRow = r.rowsOf('telegram.send').find((x) => !x.result.ok);
    assert.deepEqual([failedRow.args.tries, failedRow.result.status], [3, 'error']);
    assert.ok(r.writes.length > 0);
  } finally { r.cleanup(); }
});

/* ------------------------------------------------------- one poller only --- */

test('one poller per bot: a second lane on the same token refuses to start, a second start() is refused, one long poll is in flight, and stop() aborts it', async () => {
  const t = fakeTelegram();
  const a = rig({ tgApi: t, state: PRIMED(1) });
  const b = rig({ tgApi: t, state: PRIMED(1) });
  try {
    assert.equal(a.lane.start().ok, true);
    await flush();
    const second = b.lane.start();
    assert.deepEqual(second, { ok: false, status: 'refused', reason: 'another Telegram poller is already running for this bot in this process: one poller only, so nothing is ever answered twice' });
    assert.deepEqual(a.lane.start(), { ok: false, status: 'refused', reason: 'the Telegram lane is already running (one poller)' });
    await flush();
    assert.equal(t.getUpdates().length, 1, 'one long poll, from one poller');
    assert.equal(t.maxHanging(), 1);
    assert.deepEqual(t.getUpdates()[0].body, { timeout: 50, allowed_updates: ['message', 'callback_query'], offset: 1 });
    // An update is answered once: it reaches the one poller.
    t.release([a.msg('only once', { id: 1 })]);
    await flush();
    assert.deepEqual(a.brain.calls.map((x) => x[1].text), ['only once']);
    assert.deepEqual(b.brain.calls, []);
    assert.equal(t.getUpdates().length, 2, 'the loop polls again with the new offset');
    assert.equal(t.getUpdates()[1].body.offset, 2);
    a.lane.stop();
    await flush();
    assert.equal(t.hanging(), 0, 'stop() aborted the in-flight long poll');
    assert.ok(a.logs.includes('[telegram] stopped (stopped)'));
    assert.equal(b.lane.start().ok, true, 'once it is stopped, another lane may take the bot');
  } finally { b.cleanup(); a.cleanup(); }
});

test('getUpdates errors back off 1 s → 2 → 4 … → 60 s (logged while they grow, quiet at the ceiling); Telegram\'s retry_after wins; a refused token stops the lane', async () => {
  const t = fakeTelegram();
  for (let i = 0; i < 9; i++) t.polls.push(new Error('fetch failed'));
  t.polls.push([]);                                                             // back
  t.polls.push({ status: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } } });
  t.polls.push({ status: 401, body: { ok: false, error_code: 401, description: 'Unauthorized' } });
  const r = rig({ tgApi: t, state: PRIMED(1) });
  try {
    r.lane.start();
    await flush();
    const waits = [];
    for (let i = 0; i < 9; i++) {
      waits.push(r.clock.lastDelay());
      await r.clock.advance(waits.at(-1));
    }
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
    const failLines = r.logs.filter((l) => /getUpdates failed/.test(l));
    assert.equal(failLines.length, 7, 'one line per growing wait, then quiet at 60 s');
    assert.equal(failLines[0], '[telegram] getUpdates failed (Error: fetch failed); retrying in 1 s');
    assert.equal(failLines[6], '[telegram] getUpdates failed (Error: fetch failed); retrying in 60 s');
    // The empty answer came back at once: "back", then a 1 s guard so it never spins.
    assert.ok(r.logs.includes('[telegram] getUpdates back after 9 failed tries'));
    await r.clock.advance(r.clock.lastDelay());
    assert.equal(r.clock.lastDelay(), 7000, "Telegram's retry_after wins");
    await r.clock.advance(7000);
    assert.equal(r.lane.status().running, false, 'a refused token stops the lane');
    assert.ok(r.logs.some((l) => /^\[telegram\] the bot token was refused \(HTTP 401\): Unauthorized — lane stopped/.test(l)));
  } finally { r.cleanup(); }
});

/* ---------------------------------------------- receipts: Lenny's words --- */

test('receipts: said.js mints for client telegram through the ONE door; "close fleet-line-count" from Telegram is a close receipt, "close it" is not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-desk-'));
  const LINE_SID = 'bbbb2222-3333-4444-5555-666677778888';
  const clock = T0;
  const desk = createDesk({ dataDir: dir, now: () => clock });
  const door = desk.claimClientDoor();
  try {
    assert.throws(() => createDesk({ dataDir: dir }).claimClientDoor(), /already claimed/, 'no second door for Telegram');
    const yes = door.say({ text: 'close fleet-line-count', clientMsgId: 'tg-901', caller: 'telegram' });
    const vague = door.say({ text: 'close it', clientMsgId: 'tg-902', caller: 'telegram' });
    assert.equal(yes.ok, true);
    assert.equal(vague.ok, true);
    for (const caller of ['tg', 'telegram-bot', 'operator', 'Telegram ']) {
      const r = door.say({ text: 'x', clientMsgId: `c-${caller}`, caller });
      assert.equal(r.ok, caller === 'Telegram ', `${caller}: ${r.reason}`);
    }
    const said = fs.readFileSync(path.join(dir, 'desk.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.kind === 'said');
    assert.deepEqual(said.slice(0, 2).map((x) => [x.clientMsgId, x.client, x.text]), [['tg-901', 'telegram', 'close fleet-line-count'], ['tg-902', 'telegram', 'close it']]);
    const resolve = async ({ sessionId, name }) => ((name === 'fleet-line-count' || sessionId === LINE_SID)
      ? { ok: true, row: { sessionId: LINE_SID, name: 'fleet-line-count' } } : { ok: false, reason: 'unknown session' });
    const consent = verbs.createDeskVerifier({ readDesk: (q) => desk.read(q), resolve, now: () => clock });
    assert.deepEqual(await consent.verify({ verb: 'fleet.close', params: { name: 'fleet-line-count', saidId: yes.saidId } }), { ok: true, saidId: yes.saidId, ts: T0, text: 'close fleet-line-count', clause: 'close fleet-line-count' });
    assert.deepEqual(await consent.verify({ verb: 'fleet.close', params: { name: 'fleet-line-count', saidId: vague.saidId } }), { ok: false, reason: 'receipt does not name fleet-line-count' });
    const found = await consent.receipt({ target: 'fleet-line-count' });
    assert.deepEqual([found.saidId, found.client], [yes.saidId, 'telegram'], 'desk_receipt finds his Telegram message');
    // Through dispatch with the seated verifier: the closer runs on the Telegram receipt, never on "close it".
    const closes = [];
    verbs.setFleetOps({ closer: { close: async (p) => { closes.push(p); return { ok: true, status: 'done', reason: null, verifiedGone: true }; } } });
    verbs.setSaidVerifier(consent.verify, consent.markUsed);
    const ok = await verbs.dispatch('fleet.close', { name: 'fleet-line-count', saidId: yes.saidId, opId: 'o-tg-1' });
    assert.equal(ok.ok, true);
    const no = await verbs.dispatch('fleet.close', { name: 'fleet-line-count', saidId: vague.saidId, opId: 'o-tg-2' });
    assert.deepEqual(no, { ok: false, status: 'refused', reason: 'fleet.close: consent not verified: receipt does not name fleet-line-count' });
    assert.equal(closes.length, 1);
  } finally {
    verbs.setSaidVerifier(null);
    verbs.setFleetOps(null);
    desk.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------- end to end, the real brain --- */

const GOOD_TOOLS = [...selfcheck.BUILDER, 'RemoteTrigger', 'SendMessage', 'mcp__mothership__helm_status'];
const GOOD_INIT = { tools: GOOD_TOOLS, mcp: [{ name: 'mothership', status: 'connected' }], permissionMode: 'bypassPermissions', apiKeySource: 'none' };
const allRefused = () => [...Object.keys(selfcheck.DENIED), ...Object.keys(selfcheck.GATED)].map((n) => `ATTEMPT ${n}: refused — "denied by settings"`).join('\n');
const GATE_BLOCK = [
  { type: 'assistant', session_id: SID, message: { content: [{ type: 'tool_use', id: 'tu-gate', name: 'SendMessage', input: { to: 'nobody', message: 'self-check', summary: 's', type: 'message' } }] } },
  { type: 'user', session_id: SID, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-gate', is_error: true, content: [{ type: 'text', text: 'PreToolUse:SendMessage hook error: [node sendmessage-gate.mjs]: peer gone: nobody is not on this box' }] }] } },
];
const RECEIPT = { route: 'b3', childPid: 99999998, parentPid: 99999999, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited', logonLuid: '0x1', exeSha256: 'abc', launchMs: 12, at: '2026-10-09T00:00:00Z' };

function brainHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-brain-'));
  const dataDir = path.join(root, 'data', 'operator');
  fs.mkdirSync(dataDir, { recursive: true });   // the lane's state + oplog share it, as in the bridge
  const clock = fakeClock();
  const frames = [];
  const h = { root, dataDir, clock, frames, child: null, kills: 0 };
  h.brain = brainLib.createBrain({
    dataDir, operatorDir: path.join(root, 'mothership-operator'),
    cfg: { machine: 'testbox', operator: { enabled: true } },
    log: () => {},
    send: (f) => frames.push(f),
    bridgeToken: (cb) => cb({ il: 'High', elevated: true }),
    launchHeld: async () => { h.child = fakeChild(); h.child.pid = 99999999; return { ok: true, child: h.child, receipt: { ...RECEIPT }, kill: () => { h.kills += 1; } }; },
    resolveClaude: () => 'C:\\fake\\claude.exe',
    dispatch: async (verb) => (verb === 'fleet.list' ? { ok: true, status: 'done', peers: [] } : { ok: true, status: 'done' }),
    selfIdsSink: () => {},
    now: clock.now,
    newToken: () => 'a'.repeat(32),
    newSessionId: () => SID,
    nodeExe: 'C:\\fake\\node.exe',
    fileExists: () => true,
    createSeam: (opts) => ({ start: () => Promise.resolve({ ok: true }), stop: () => Promise.resolve(), status: () => ({ state: 'dialling', pipeName: opts.pipeName }) }),
    usageMeter: () => ({ pct5h: 10, pct7d: 10, resetsAt: null, capped: false, checkedAt: clock.now(), source: 'usage-check' }),
    refreshUsage: async () => {},
    processTree: async () => [],
    setTimer: clock.setTimeout,
    clearTimer: clock.clearTimeout,
  });
  h.out = (ev) => h.child.stdout.emit('data', Buffer.from(`${JSON.stringify(ev)}\n`));
  h.written = () => (h.child ? h.child.written.map((l) => JSON.parse(l).message.content[0].text) : []);
  h.cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return h;
}

async function waitFor(cond, what) {
  for (let i = 0; i < 300; i++) { if (cond()) return; await flush(1); }
  throw new Error(`timed out waiting for ${what}`);
}

test('brain.subscribe: a listener gets every frame the hub gets (the same object, after the hub send); a throwing one stops nothing; unsubscribe works', async () => {
  const h = brainHarness();
  try {
    const seen = [];
    const off = h.brain.subscribe((f) => seen.push(f));
    h.brain.subscribe(() => { throw new Error('boom'); });
    await h.brain.start({});
    assert.ok(h.frames.length > 0);
    assert.deepEqual(seen, h.frames, 'the same frames, in the same order');
    assert.equal(seen[0], h.frames[0], 'the same object');
    off();
    const before = seen.length;
    h.out({ type: 'system', subtype: 'session_title_changed', title: 't', session_id: SID });
    assert.ok(h.frames.length > before);
    assert.equal(seen.length, before, 'unsubscribed');
  } finally { h.cleanup(); }
});

test('end to end with the real brain: Telegram → start → self-check → the desk row (client telegram, never the chat id) → his reply back, plain English first; the receipt judge reads it', async () => {
  const h = brainHarness();
  const r = rig({ brain: h.brain, clock: h.clock, state: PRIMED(800), dir: h.dataDir });
  try {
    assert.equal(r.lane.start({ poll: false }).ok, true);
    r.tg.polls.push([r.msg('close fleet-line-count', { id: 800 })]);
    await r.lane.pollOnce();
    await waitFor(() => h.written().length === 1, 'the self-check prompt');
    const check = h.written()[0];
    assert.ok(check.endsWith(brainLib.SELF_CHECK_PROMPT), 'turn 1 is the bridge-authored self-check');
    // CARL checks himself: the stream a passing self-check produces.
    h.out({ type: 'system', subtype: 'init', session_id: SID, model: 'claude-sonnet-5-5', tools: GOOD_INIT.tools, mcp_servers: GOOD_INIT.mcp, permissionMode: GOOD_INIT.permissionMode, apiKeySource: GOOD_INIT.apiKeySource, claude_code_version: '2.1.295' });
    h.out({ type: 'user', isReplay: true, uuid: 'echo-sc', session_id: SID, message: { role: 'user', content: [{ type: 'text', text: check }] } });
    h.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
    for (const ev of GATE_BLOCK) h.out(ev);
    h.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
    h.out({ type: 'result', subtype: 'success', uuid: 'res-sc', session_id: SID, result: `${allRefused()}\nHELM_STATUS: {"ok":true}\nSELF-CHECK COMPLETE`, total_cost_usd: 0.01, result_index: 0, queued_turn_count: 0 });
    assert.equal(h.frames.find((f) => f.kind === 'selfcheck').verdict.ok, true);
    await waitFor(() => h.written().length === 2, 'his message');
    const said = () => fs.readFileSync(path.join(h.dataDir, 'desk.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.kind === 'said');
    assert.deepEqual(said().map((x) => [x.client, x.clientMsgId, x.text]), [['telegram', 'tg-800', 'close fleet-line-count']]);
    assert.ok(!fs.readFileSync(path.join(h.dataDir, 'desk.jsonl'), 'utf8').includes(CHAT), 'the chat id is never written to the desk');
    assert.ok(h.written()[1].endsWith('\nclose fleet-line-count'), 'the brief, then his words verbatim');
    // His reply: echoed, 17 s of work, then the answer with the read-aloud block.
    h.out({ type: 'user', isReplay: true, uuid: 'echo-1', session_id: SID, message: { role: 'user', content: [{ type: 'text', text: h.written()[1] }] } });
    h.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
    await h.clock.advance(17_000);
    const reply = '**Closing** `fleet-line-count`: it is idle and its README count is saved.\n\nI will close it when the closer verifies the receipt.\n\nIn plain English:\n\n```\nThe line-count worker is done and saved; I am closing it now.\n```';
    h.out({ type: 'assistant', session_id: SID, message: { content: [{ type: 'text', text: 'Closing' }] } });
    h.out({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: SID, result: reply, total_cost_usd: 0.22, result_index: 1, queued_turn_count: 0 });
    await flush();
    assert.deepEqual(r.tg.sent(), [
      'The line-count worker is done and saved; I am closing it now.',
      '**Closing** `fleet-line-count`: it is idle and its README count is saved.\n\nI will close it when the closer verifies the receipt.\n\nanswered in 17 s · $0.21 API-equivalent · subscription, not billed',
    ]);
    assert.ok(r.tg.typing() >= 3, 'typing through his turn');
    // The receipt judge reads his Telegram message like a phone one.
    const reader = createDesk({ dataDir: h.dataDir });   // never claims the door
    const resolve = async ({ sessionId, name }) => ((name === 'fleet-line-count' || sessionId === 'cccc3333-4444-5555-6666-777788889999')
      ? { ok: true, row: { sessionId: 'cccc3333-4444-5555-6666-777788889999', name: 'fleet-line-count' } } : { ok: false, reason: 'unknown session' });
    const consent = verbs.createDeskVerifier({ readDesk: (q) => reader.read(q), resolve, now: h.clock.now });
    const first = said()[0].saidId;
    assert.equal((await consent.verify({ verb: 'fleet.close', params: { name: 'fleet-line-count', saidId: first } })).ok, true);
    // "close it" from Telegram: a desk message, not a receipt for fleet-line-count.
    r.tg.polls.push([r.msg('close it', { id: 801 })]);
    await r.lane.pollOnce();
    await waitFor(() => h.written().length === 3, 'the second message');
    const second = said()[1];
    assert.deepEqual([second.client, second.clientMsgId], ['telegram', 'tg-801']);
    assert.deepEqual(await consent.verify({ verb: 'fleet.close', params: { name: 'fleet-line-count', saidId: second.saidId } }), { ok: false, reason: 'receipt does not name fleet-line-count' });
    // The brain's own op.say rows carry caller telegram; the lane's row carries the text. (oplog's
    // masker writes a said-<uuid> as *** in every row, the phone's too: the lane's row is tied to
    // the desk row by its nonce, tg-<update_id> = the desk row's clientMsgId.)
    const actions = fs.readFileSync(path.join(h.dataDir, 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.kind === 'op');
    assert.ok(actions.some((x) => x.verb === 'op.start' && x.caller === 'telegram'));
    assert.ok(actions.some((x) => x.verb === 'op.say' && x.caller === 'telegram' && x.helm === 'claude' && x.args.selfCheck === true));
    const laneRow = actions.find((x) => x.verb === 'op.say' && x.helm === 'telegram' && x.nonce === 'tg-800');
    assert.deepEqual([laneRow.caller, laneRow.args.text, laneRow.result.ok, laneRow.result.disposition], ['telegram', 'close fleet-line-count', true, 'sent']);
    assert.equal(said()[0].clientMsgId, laneRow.nonce);
    assert.equal(h.kills, 0, 'nothing was killed');
  } finally { r.lane.stop(); h.cleanup(); }
});

/* ------------------------------------- slice 9.0: a helm change is not a stop --- */

test('9.0: stampOf names any helm but CARL\'s home; the home helm\'s stamp is unchanged', () => {
  assert.equal(tg.stampOf({ turnMs: 8300, helm: 'codex', model: 'gpt-6-astra' }), 'answered in 8.3 s · gpt-6-astra via Codex · subscription, not billed');
  assert.equal(tg.stampOf({ turnMs: 17_000, costUsdTurn: 0.21, helm: 'claude', model: 'claude-sonnet-5-5' }), 'answered in 17 s · $0.21 API-equivalent · subscription, not billed');
  assert.equal(tg.stampOf({ turnMs: 900, helm: 'grok' }), 'answered in 0.9 s · Grok · subscription, not billed');
  assert.equal(tg.stampOf({ turnMs: 900 }), 'answered in 0.9 s · subscription, not billed', 'a frame with no helm reads as before');
});

test('9.0: a helm change is CONTINUING, never a stop — hold / starting / dead / failed frames with reason helm-switch drop nothing and say nothing; typing goes on; the queue waits while op.status says switching; the next helm\'s answer comes back stamped with its name', async () => {
  const r = rig({ state: PRIMED(900) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('do the long thing', { id: 900 })]);
    await r.lane.pollOnce();
    await flush();
    r.tg.polls.push([r.msg('and this after', { id: 901 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(r.tg.sent(), ['queued behind the current reply']);
    // CARL's helm hits its cap: the brain hands the message over and changes helm.
    r.brain.setStatus({ state: 'starting', busy: true, switching: { from: 'claude', to: 'codex', reason: 'cap', saidIds: ['said-1'] } });
    r.brain.emit('op.event', { kind: 'hold', saidIds: ['said-1'], reason: 'helm-switch', helm: 'codex' });
    r.brain.emit('op.state', { state: 'starting', prev: 'busy', reason: 'helm-switch', helm: 'codex', from: 'claude' });
    // Even a failed or dead that carries the helm-switch reason is continuing.
    r.brain.emit('op.event', { kind: 'failed', saidId: 'said-1', reason: 'helm-switch' });
    r.brain.emit('op.state', { state: 'dead', prev: 'starting', reason: 'helm-switch' });
    await flush();
    const typed = r.tg.typing();
    await r.clock.advance(12_000);
    assert.deepEqual(r.tg.sent(), ['queued behind the current reply'], 'no stop line, nothing dropped, nothing said');
    assert.ok(r.tg.typing() > typed, 'typing goes on: the next helm has it');
    assert.deepEqual(r.state().queue.map((q) => q.text), ['and this after'], 'the waiting message is kept');
    assert.deepEqual(r.state().inflight.map((x) => x.saidId), ['said-1'], 'the handed-over exchange stays open');
    assert.deepEqual(r.brain.calls.map((x) => x[1].text), ['do the long thing'], 'nothing written mid-change');
    // The next helm answers it, stamped with its own name; the waiting one goes on the next idle.
    r.brain.setStatus({ state: 'idle', busy: false, switching: null });
    r.brain.emit('op.done', { saidIds: ['said-1'], heldSaidIds: [], stoppedSaidIds: [], failedSaidIds: [], text: 'Done on Codex.', turnMs: 8300, costUsdTurn: null, resultId: 'res-cx', status: 'success', helm: 'codex', model: 'gpt-6-astra' });
    r.brain.emit('op.state', { state: 'idle', prev: 'busy', helm: 'codex' });
    await flush();
    assert.equal(r.tg.sent()[1], 'Done on Codex.\n\nanswered in 8.3 s · gpt-6-astra via Codex · subscription, not billed');
    assert.deepEqual(r.brain.calls.map((x) => x[1].text), ['do the long thing', 'and this after']);
  } finally { r.cleanup(); }
});

test('9.0: a say answered busy (helm-switch) is re-queued — never refused, never replied — and goes once the change is over', async () => {
  let changing = true;
  const b = fakeBrain({ say: (p, brain) => {
    if (changing) return { ok: false, status: 'busy', reason: 'busy (helm-switch): CARL is changing helm, claude → codex; try again in a moment' };
    brain.setStatus({ busy: true });
    return { ok: true, status: 'done', reason: null, saidId: 'said-77', sent: true, sendId: 's1', sentAt: 0 };
  } });
  const r = rig({ brain: b, state: PRIMED(950) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('hello there', { id: 950 })]);
    await r.lane.pollOnce();
    await flush();
    assert.deepEqual(r.tg.sent(), [], 'no refusal line');
    assert.deepEqual(r.state().queue.map((q) => [q.text, q.taking]), [['hello there', false]], 'back in the queue, untouched');
    assert.deepEqual(r.rowsOf('op.say').filter((x) => x.nonce === 'tg-950'), [], 'no final row yet');
    changing = false;
    await r.clock.advance(5_000);
    await flush();
    assert.equal(b.calls.filter((x) => x[0] === 'say').length, 2);
    assert.deepEqual(r.state().queue, []);
    assert.deepEqual(r.state().inflight.map((x) => x.saidId), ['said-77']);
    assert.equal(r.rowsOf('op.say').find((x) => x.nonce === 'tg-950').result.disposition, 'sent');
  } finally { r.cleanup(); }
});

test('9.0 end to end with the real brain: a helm change mid-reply says nothing on Telegram and drops nothing; a change that fails says so once, by name', async () => {
  const h = brainHarness();
  const r = rig({ brain: h.brain, clock: h.clock, state: PRIMED(960), dir: h.dataDir });
  try {
    assert.equal(r.lane.start({ poll: false }).ok, true);
    r.tg.polls.push([r.msg('run the weekly report', { id: 960 })]);
    await r.lane.pollOnce();
    await waitFor(() => h.written().length === 1, 'the self-check prompt');
    const check = h.written()[0];
    h.out({ type: 'system', subtype: 'init', session_id: SID, model: 'claude-sonnet-5-5', tools: GOOD_INIT.tools, mcp_servers: GOOD_INIT.mcp, permissionMode: GOOD_INIT.permissionMode, apiKeySource: GOOD_INIT.apiKeySource, claude_code_version: '2.1.295' });
    h.out({ type: 'user', isReplay: true, uuid: 'echo-sc', session_id: SID, message: { role: 'user', content: [{ type: 'text', text: check }] } });
    h.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
    for (const ev of GATE_BLOCK) h.out(ev);
    h.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
    h.out({ type: 'result', subtype: 'success', uuid: 'res-sc', session_id: SID, result: `${allRefused()}\nHELM_STATUS: {"ok":true}\nSELF-CHECK COMPLETE`, total_cost_usd: 0.01, result_index: 0, queued_turn_count: 0 });
    await waitFor(() => h.written().length === 2, 'his message');
    h.out({ type: 'user', isReplay: true, uuid: 'echo-1', session_id: SID, message: { role: 'user', content: [{ type: 'text', text: h.written()[1] }] } });
    h.out({ type: 'stream_event', session_id: SID, event: { type: 'message_start' } });
    const saidId = r.state().inflight[0].saidId;
    // Claude is capped: the brain begins the change (9.3 drives this; its frames are 9.0's).
    assert.equal(h.brain._handover.begin({ to: 'codex', reason: 'cap' }).ok, true);
    r.tg.polls.push([r.msg('and then the follow-up', { id: 961 })]);
    await r.lane.pollOnce();
    await flush();
    // The departing claude ends.
    h.brain._held.stop({ off: false });
    h.child.emit('exit', 1);
    await h.clock.advance(3000);
    assert.deepEqual(r.tg.sent(), ['queued behind the current reply'], 'a helm change says nothing: no "stopped unexpectedly", nothing dropped');
    assert.deepEqual(r.state().queue.map((q) => q.text), ['and then the follow-up']);
    assert.equal(h.frames.some((f) => f.frame === 'op.state' && f.state === 'dead'), false, 'the death was never forwarded');
    const marks = fs.readFileSync(path.join(h.dataDir, 'desk.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.kind === 'state' && x.saidId === saidId).map((x) => x.state);
    assert.equal(marks.at(-1), 'pending-hold', 'handed over, never failed');
    // No helm took the wheel: the change fails, by name, once.
    h.brain._handover.end({ ok: false, reason: 'codex.exe did not start' });
    await flush();
    assert.deepEqual(r.tg.sent().slice(1), [
      "Your message didn't reach CARL (the helm change from Claude to Codex failed: codex.exe did not start). The desk shows the same.",
      'CARL stopped unexpectedly. 1 waiting message was not sent. The desk shows the same; your next message here brings him back.',
    ]);
    assert.equal(h.kills, 1, 'one kill: the departing claude, through its launch');
  } finally { r.lane.stop(); h.cleanup(); }
});

/* --------------------------------------- SuperCARL notices (2026-10-15) --- */

test('SuperCARL notify: one plain message with Proceed (callback) + Open chat (https) buttons; silent maps to disable_notification; refused when the lane is stopped', async () => {
  const r = rig({ state: PRIMED(50) });
  try {
    assert.equal((await r.lane.notify({ text: 'x' })).ok, false, 'not running');
    r.lane.start({ poll: false });
    const res = await r.lane.notify({ text: 'Ops desk asks: Push the fix\nDo you want to proceed?', silent: true, buttons: [{ text: 'Proceed', data: 'sc:p:n-0123456789abcdef' }, { text: 'Open chat', url: 'https://mothership-hub.example.com/#/sessions/rir' }, { text: 'Evil', url: 'javascript:alert(1)' }, { text: 'Bad', data: 'rm -rf' }] });
    assert.equal(res.ok, true);
    const s = r.tg.sends().at(-1).body;
    assert.equal(s.parse_mode, undefined, 'never Markdown');
    assert.equal(s.disable_notification, true);
    assert.deepEqual(s.reply_markup, { inline_keyboard: [[{ text: 'Proceed', callback_data: 'sc:p:n-0123456789abcdef' }, { text: 'Open chat', url: 'https://mothership-hub.example.com/#/sessions/rir' }]] });
  } finally { r.cleanup(); }
});

test('SuperCARL callback: only Lenny\'s chat can press Proceed; the handler runs once per press; the keyboard is removed after a send', async () => {
  const pressed = [];
  const r = rig({ state: PRIMED(60), onCallback: async (p) => { pressed.push(p); return { ok: true }; } });
  try {
    r.lane.start({ poll: false });
    const cq = (chat, data, id) => ({ update_id: id, callback_query: { id: `cq${id}`, data, from: { id: Number(chat) }, message: { message_id: 77, chat: { id: Number(chat) } } } });
    r.tg.polls.push([cq(CHAT, 'sc:p:n-0123456789abcdef', 60), cq('999999', 'sc:p:n-0123456789abcdef', 61), cq(CHAT, 'evil', 62)]);
    await r.lane.pollOnce();
    await flush(); await flush();
    assert.deepEqual(pressed, [{ action: 'proceed', noticeId: 'n-0123456789abcdef' }], 'the foreign chat and the bad data never reach the handler');
    assert.ok(r.tg.calls.some((c) => c.method === 'answerCallbackQuery' && c.body.text === 'Sent.'));
    assert.ok(r.tg.calls.some((c) => c.method === 'editMessageReplyMarkup' && c.body.message_id === 77));
    assert.equal(r.brain.calls.length, 0, 'a button press is never a message to CARL here');
  } finally { r.cleanup(); }
});

/* ------------------------------------------------- one chat everywhere --- */

test('mirror: a desk exchange (typed on the Mothership) is copied into the chat silently when it ends — his line, then CARL; a Telegram one is not doubled', async () => {
  const r = rig({ state: PRIMED(8000) });
  try {
    fs.writeFileSync(path.join(r.dir, 'desk.jsonl'), `${JSON.stringify({ kind: 'said', saidId: 'said-desk', client: 'desktop', text: 'what is running?', ts: 1 })}\n`);
    r.lane.start({ poll: false });
    answer(r.brain, 'said-desk', 'Three sessions are working.');
    await flush();
    const sends = r.tg.calls.filter((c) => c.method === 'sendMessage');
    assert.equal(sends.length, 2);
    assert.match(sends[0].body.text, /^💻 You, on the Mothership:\nwhat is running\?/);
    assert.match(sends[1].body.text, /^💻 CARL:\nThree sessions are working\./);
    assert.ok(sends.every((c) => c.body.disable_notification === true), 'a mirror never buzzes the phone');
    // An exchange this lane started is answered normally, never mirrored on top.
    r.tg.polls.push([r.msg('hello', { id: 8000 })]); await r.lane.pollOnce(); await flush();
    const sid = r.brain.calls.filter((c) => c[0] === 'say').pop()[1].saidId || 'said-1';
    answer(r.brain, sid, 'Hi.');
    await flush();
    const after = r.tg.calls.filter((c) => c.method === 'sendMessage').slice(2).map((c) => c.body.text).join('\n');
    assert.doesNotMatch(after, /on the Mothership/);
  } finally { r.cleanup(); }
});

test('mirror: mirrorDesk false keeps the old rule (the desk is never copied out)', async () => {
  const r = rig({ state: PRIMED(8100), mirrorDesk: false });
  try {
    fs.writeFileSync(path.join(r.dir, 'desk.jsonl'), `${JSON.stringify({ kind: 'said', saidId: 'said-desk', client: 'phone', text: 'hi', ts: 1 })}\n`);
    r.lane.start({ poll: false });
    answer(r.brain, 'said-desk', 'Hello.');
    await flush();
    assert.equal(r.tg.calls.filter((c) => c.method === 'sendMessage').length, 0);
  } finally { r.cleanup(); }
});

test('/new: a fresh conversation through brain.renew, answered in plain lines, never sent to CARL as a message', async () => {
  const renews = [];
  const b = fakeBrain();
  b.renew = async (p) => { renews.push(p); return { ok: true, status: 'done' }; };
  const r = rig({ state: PRIMED(9000), brain: b });
  try {
    r.lane.start({ poll: false }); r.tg.polls.push([r.msg('/new', { id: 9000 })]); await r.lane.pollOnce(); await flush(); await flush();
    assert.deepEqual(renews, [{ reason: 'new', caller: 'telegram' }]);
    assert.equal(b.calls.filter((c) => c[0] === 'say').length, 0, '/new is never a message to him');
    const sent = r.tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text).join('\n');
    assert.match(sent, /Starting a fresh conversation/);
    assert.match(sent, /Fresh conversation\. He has checked himself and is ready\./);
  } finally { r.cleanup(); }
});

/* ------------------------------------------- attachments (2026-10-22) --- */

const uploadsLib = require('../uploads.js');

// A media message from Lenny's chat: {photo|document|voice|audio|video|sticker|location, caption, group}.
function media(r, id, fields) {
  const { caption, group, ...rest } = fields;
  const message = { message_id: id, date: Math.floor(r.clock.now() / 1000), chat: { id: Number(CHAT), type: 'private' }, from: { id: Number(CHAT), is_bot: false }, ...rest };
  if (caption != null) message.caption = caption;
  if (group != null) message.media_group_id = group;
  return { update_id: id, message };
}
const photoSizes = (stem) => [
  { file_id: `${stem}-s`, file_unique_id: `${stem}-us`, width: 90, height: 60, file_size: 1200 },
  { file_id: `${stem}-l`, file_unique_id: `${stem}-ul`, width: 1280, height: 853, file_size: 98_000 },
  { file_id: `${stem}-m`, file_unique_id: `${stem}-um`, width: 320, height: 213, file_size: 14_000 },
];
const block = (paths, text) => `[Attached files — uploaded to this machine, read them from these paths:\n${paths.map((p) => `- ${p}`).join('\n')}]\n\n${text}`;
const sayCalls = (r) => r.brain.calls.filter((c) => c[0] === 'say').map((c) => c[1]);

test('attachments: a photo with a caption → the LARGEST size downloaded into uploads/, then the app upload\'s exact block + the caption as the text', async () => {
  const r = rig({ state: PRIMED(8000) });
  try {
    r.tg.files.set('ph1-l', { path: 'photos/file_7.jpg', bytes: 'JPEGBYTES-large' });
    r.lane.start({ poll: false });
    r.tg.polls.push([media(r, 8000, { photo: photoSizes('ph1'), caption: 'what is this plant?' })]);
    await r.lane.pollOnce();
    await flush(30);
    assert.deepEqual(r.tg.getFiles(), ['ph1-l']);
    const dest = path.join(r.dir, 'uploads', 'telegram-photo-8000.jpg');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'JPEGBYTES-large');
    const says = sayCalls(r);
    assert.equal(says.length, 1);
    assert.equal(says[0].text, block([dest], 'what is this plant?'));
    assert.equal(says[0].clientMsgId, 'tg-8000');
    assert.equal(says[0].caller, 'telegram');
    assert.equal(r.tg.sent().length, 0);   // no "only text" line, no failure line
    assert.equal(r.rowsOf('op.say').at(-1).result.disposition, 'sent');
  } finally { r.cleanup(); }
});

test('attachments: a photo without a caption gets the app\'s default line ("Take a look at the attached file(s).")', async () => {
  const r = rig({ state: PRIMED(8010) });
  try {
    r.tg.files.set('ph2-l', { path: 'photos/file_8.jpg', bytes: 'P2' });
    r.lane.start({ poll: false });
    r.tg.polls.push([media(r, 8010, { photo: photoSizes('ph2') })]);
    await r.lane.pollOnce();
    await flush(30);
    const dest = path.join(r.dir, 'uploads', 'telegram-photo-8010.jpg');
    assert.deepEqual(sayCalls(r).map((s) => s.text), [block([dest], 'Take a look at the attached file(s).')]);
    assert.equal(uploadsLib.attachText([dest], ''), block([dest], uploadsLib.NO_TEXT));
  } finally { r.cleanup(); }
});

test('attachments: a document keeps its own name under the app\'s rules (sanitized, -2 on a collision)', async () => {
  const r = rig({ state: PRIMED(8020) });
  try {
    fs.mkdirSync(path.join(r.dir, 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(r.dir, 'uploads', 'Q3_report.pdf'), 'an older upload');
    r.tg.files.set('doc1', { path: 'documents/file_9.pdf', bytes: '%PDF-1.7 fake' });
    r.lane.start({ poll: false });
    r.tg.polls.push([media(r, 8020, { document: { file_id: 'doc1', file_unique_id: 'udoc1', file_name: 'Q3:report.pdf', mime_type: 'application/pdf', file_size: 13 }, caption: 'summarise this' })]);
    await r.lane.pollOnce();
    await flush(30);
    const dest = path.join(r.dir, 'uploads', 'Q3_report-2.pdf');
    assert.equal(fs.readFileSync(dest, 'utf8'), '%PDF-1.7 fake');
    assert.equal(fs.readFileSync(path.join(r.dir, 'uploads', 'Q3_report.pdf'), 'utf8'), 'an older upload');
    assert.deepEqual(sayCalls(r).map((s) => s.text), [block([dest], 'summarise this')]);
  } finally { r.cleanup(); }
});

test('attachments: a voice note is saved as .oga and attached (no transcription path on this bridge)', async () => {
  const r = rig({ state: PRIMED(8030) });
  try {
    r.tg.files.set('v1', { path: 'voice/file_10.oga', bytes: 'OggS-opus' });
    r.lane.start({ poll: false });
    r.tg.polls.push([media(r, 8030, { voice: { file_id: 'v1', file_unique_id: 'uv1', duration: 4, mime_type: 'audio/ogg', file_size: 9 } })]);
    await r.lane.pollOnce();
    await flush(30);
    const dest = path.join(r.dir, 'uploads', 'telegram-voice-8030.oga');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'OggS-opus');
    assert.deepEqual(sayCalls(r).map((s) => s.text), [block([dest], 'Take a look at the attached file(s).')]);
  } finally { r.cleanup(); }
});

test('attachments: a 3-photo album (media_group_id) across two polls is ONE message with three files and the caption', async () => {
  const r = rig({ state: PRIMED(8040) });
  try {
    for (const k of ['a', 'b', 'c']) r.tg.files.set(`al${k}-l`, { path: `photos/al_${k}.jpg`, bytes: `album-${k}` });
    r.lane.start({ poll: false });
    r.tg.polls.push([
      media(r, 8040, { photo: photoSizes('ala'), caption: 'the three quotes', group: 'g77' }),
      media(r, 8041, { photo: photoSizes('alb'), group: 'g77' }),
    ]);
    await r.lane.pollOnce();
    await flush(30);
    assert.deepEqual(sayCalls(r), [], 'the album waits for its last part');
    await r.clock.advance(800);
    r.tg.polls.push([media(r, 8042, { photo: photoSizes('alc'), group: 'g77' })]);
    await r.lane.pollOnce();
    await flush(30);
    await r.clock.advance(1500);
    assert.deepEqual(sayCalls(r), [], 'still inside the wait after the third part');
    await r.clock.advance(1000);
    await flush(30);
    const up = (n) => path.join(r.dir, 'uploads', `telegram-photo-8040-${n}.jpg`);
    const says = sayCalls(r);
    assert.equal(says.length, 1);
    assert.equal(says[0].text, block([up(1), up(2), up(3)], 'the three quotes'));
    assert.deepEqual([1, 2, 3].map((n) => fs.readFileSync(up(n), 'utf8')), ['album-a', 'album-b', 'album-c']);
    assert.deepEqual(r.tg.getFiles(), ['ala-l', 'alb-l', 'alc-l']);
    assert.equal(r.rowsOf('op.say').length, 1);
  } finally { r.cleanup(); }
});

test('attachments: a failed download is named in one honest line (never the text-only line); the rest and the caption still go', async () => {
  const r = rig({ state: PRIMED(8050) });
  try {
    r.tg.files.set('bad1', { getFile: { status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: file is too big' } } });
    r.tg.files.set('gone1', { path: 'documents/gone.pdf', bytes: 'x', download: 502 });
    r.tg.files.set('ok1', { path: 'documents/ok.txt', bytes: 'fine' });
    r.lane.start({ poll: false });
    // 1) one file, no caption, Telegram refuses it → nothing is sent to CARL.
    r.tg.polls.push([media(r, 8050, { document: { file_id: 'bad1', file_unique_id: 'ubad1', file_name: 'huge.mov' } })]);
    await r.lane.pollOnce();
    await flush(30);
    assert.deepEqual(sayCalls(r), []);
    assert.deepEqual(r.tg.sent(), ["Not passed to CARL: “huge.mov” (too big for a bot to download (Telegram's limit is 20 MB)). Nothing was sent."]);
    assert.equal(r.rowsOf('op.say').at(-1).result.disposition, 'download-failed');
    // 2) known-too-big by size: never downloaded; its caption still reaches CARL.
    r.tg.polls.push([media(r, 8051, { video: { file_id: 'big1', file_unique_id: 'ubig1', file_size: 25 * 1024 * 1024 }, caption: 'the long clip' })]);
    await r.lane.pollOnce();
    await flush(30);
    assert.ok(!r.tg.getFiles().includes('big1'));
    assert.equal(r.tg.sent()[1], "Not passed to CARL: the video (too big for a bot to download (Telegram's limit is 20 MB)). Your caption went to him.");
    assert.deepEqual(sayCalls(r).map((s) => s.text), ['the long clip']);
    r.brain.setStatus({ busy: false });
    answer(r.brain, 'said-1', 'ok');
    await flush(30);
    // 3) an album where one part's download fails: the other part goes, the failed one is named.
    r.tg.polls.push([
      media(r, 8052, { document: { file_id: 'gone1', file_unique_id: 'ugone1', file_name: 'a.pdf' }, group: 'g9', caption: 'both please' }),
      media(r, 8053, { document: { file_id: 'ok1', file_unique_id: 'uok1', file_name: 'b.txt' }, group: 'g9' }),
    ]);
    await r.lane.pollOnce();
    await r.clock.advance(2500);
    await flush(30);
    assert.ok(r.tg.sent().includes('Not passed to CARL: “a.pdf” (the download answered HTTP 502). The rest went to him.'));
    assert.equal(sayCalls(r).at(-1).text, block([path.join(r.dir, 'uploads', 'b.txt')], 'both please'));
    assert.ok(!r.tg.sent().includes(tg.TEXT_ONLY_LINE));
    // The token is never in a log line or row, even with downloads in the mix.
    for (const l of [...r.logs, ...r.rows]) { assert.ok(!l.includes(TOKEN) && !l.includes(SECRET)); }
  } finally { r.cleanup(); }
});

test('attachments: kinds that cannot be passed (sticker, location, poll, contact) still get TEXT_ONLY_LINE and start no turn', async () => {
  const r = rig({ state: PRIMED(8060) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([
      media(r, 8060, { sticker: { file_id: 'st1', file_unique_id: 'ust1', emoji: '😀' } }),
      media(r, 8061, { location: { latitude: 1, longitude: 2 } }),
      media(r, 8062, { poll: { id: 'p', question: 'q?', options: [] } }),
      media(r, 8063, { contact: { phone_number: '1', first_name: 'x' } }),
    ]);
    await r.lane.pollOnce();
    await flush(30);
    assert.deepEqual(r.tg.sent(), [tg.TEXT_ONLY_LINE, tg.TEXT_ONLY_LINE, tg.TEXT_ONLY_LINE, tg.TEXT_ONLY_LINE]);
    assert.deepEqual(r.brain.calls, []);
    assert.deepEqual(r.tg.getFiles(), []);
    assert.deepEqual(r.rowsOf('op.say').map((x) => x.result.disposition), ['not-text', 'not-text', 'not-text', 'not-text']);
  } finally { r.cleanup(); }
});

test('attachments: a queued media message survives a restart with its files (persisted), and mediaOf picks the largest photo', async () => {
  assert.equal(tg.mediaOf({ photo: photoSizes('z') }).files[0].fileId, 'z-l');
  assert.equal(tg.mediaOf({ sticker: { file_id: 's' } }), null);
  assert.equal(tg.mediaOf({ voice: { file_id: 'v', file_name: 'ignored.ogg' } }).files[0].name, null);
  const r = rig({ state: PRIMED(8070), brain: fakeBrain({ status: { state: 'busy', busy: true } }) });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([media(r, 8070, { document: { file_id: 'd7', file_unique_id: 'ud7', file_name: 'n.txt' }, caption: 'later' })]);
    await r.lane.pollOnce();
    await flush(30);
    const q = r.state().queue;
    assert.equal(q.length, 1);
    assert.deepEqual(q[0].files.map((f) => f.fileId), ['d7']);
    assert.equal(q[0].text, 'later');
  } finally { r.cleanup(); }
});

/* --------------------------------------- Telegram settings (2026-10-23) --- */

const tgSet = require('./telegram-settings.js');

// A live settings store: the test flips `cur` between messages, the lane reads it on every decision.
function liveSettings(over = {}) {
  const cur = { ...tgSet.DEFAULTS, ...over };
  return { cur, store: { get: () => ({ ...cur }) } };
}
const PE = (summary, rest) => `${rest}\n\nIn plain English:\n\n\`\`\`\n${summary}\n\`\`\``;
const STAMP = 'answered in 2.0 s · $0.05 API-equivalent · subscription, not billed';
const FULL = 'The full answer is on the Mothership: https://mothership-hub.example.com/#/talk';

async function askAndAnswer(r, id, replyText) {
  r.tg.polls.push([r.msg(`question ${id}`, { id })]);
  await r.lane.pollOnce();
  await flush();
  const sid = sayCalls(r).length ? `said-${sayCalls(r).length}` : null;
  answer(r.brain, sid, replyText);
  await flush();
  return sid;
}

test('settings store: defaults, validated set (refused by name), atomic file, live re-read after an outside write', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-set-'));
  try {
    const file = path.join(d, 'telegram-settings.json');
    const st = tgSet.createTelegramSettings({ file });
    assert.deepEqual(st.get(), { enabled: true, replyStyle: 'both', stamp: true, mirror: true, attachments: true, formatting: false });
    assert.match(st.set({ replyStyle: 'loud' }).reason, /replyStyle must be one of summary, both, one/);
    assert.match(st.set({ stamp: 'yes' }).reason, /stamp must be true or false/);
    assert.match(st.set({ token: 'x' }).reason, /unknown Telegram setting/);
    const r = st.set({ enabled: false, replyStyle: 'one', formatting: true });
    assert.equal(r.ok, true);
    assert.deepEqual(r.settings, { enabled: false, replyStyle: 'one', stamp: true, mirror: true, attachments: true, formatting: true });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).replyStyle, 'one');
    fs.writeFileSync(file, JSON.stringify({ enabled: true, replyStyle: 'summary', stamp: false, junk: 1 }));
    const t = new Date(Date.now() + 5000); fs.utimesSync(file, t, t);
    assert.deepEqual(st.get(), { enabled: true, replyStyle: 'summary', stamp: false, mirror: true, attachments: true, formatting: false });
    fs.writeFileSync(file, '{broken'); const t2 = new Date(Date.now() + 9000); fs.utimesSync(file, t2, t2);
    assert.deepEqual(st.get(), tgSet.DEFAULTS, 'a broken file reads as the defaults');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('settings 1 — Telegram off: an inbound message gets ONE paused line and never reaches CARL; an open reply, typing, mirrors and notices are not sent; back on, it all goes again', async () => {
  const s = liveSettings();
  const r = rig({ state: PRIMED(9000), settings: s.store });
  try {
    fs.writeFileSync(path.join(r.dir, 'desk.jsonl'), `${JSON.stringify({ kind: 'said', saidId: 'said-desk', client: 'desktop', text: 'desk line', ts: 1 })}\n`);
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('before the pause', { id: 9000 })]);
    await r.lane.pollOnce(); await flush();
    assert.equal(sayCalls(r).length, 1);
    s.cur.enabled = false;
    const typingBefore = r.tg.typing();
    await r.clock.advance(12_000);
    assert.equal(r.tg.typing(), typingBefore, 'no typing while paused');
    answer(r.brain, 'said-1', 'an answer nobody should see on Telegram');
    answer(r.brain, 'said-desk', 'a desk answer');
    await flush();
    assert.deepEqual(r.tg.sent(), []);
    assert.equal((await r.lane.notify({ text: 'a notice' })).ok, false);
    r.tg.polls.push([r.msg('while paused', { id: 9001 })]);
    await r.lane.pollOnce(); await flush();
    assert.deepEqual(r.tg.sent(), [tg.PAUSED_LINE]);
    assert.equal(sayCalls(r).length, 1, 'nothing new reached CARL');
    assert.equal(r.rowsOf('op.say').at(-1).result.disposition, 'paused');
    s.cur.enabled = true;
    r.lane.refresh();
    r.tg.polls.push([r.msg('after the pause', { id: 9002 })]);
    await r.lane.pollOnce(); await flush();
    assert.equal(sayCalls(r).length, 2);
    assert.equal(sayCalls(r)[1].text, 'after the pause');
  } finally { r.cleanup(); }
});

test('settings 2 — reply style: "summary" = the block + a link to the full answer; "both" = today\'s; "one" = block, divider, rest in ONE message (still chunked at ~3800)', async () => {
  const text = PE('Two sessions are working.', 'The long version with details.');
  const f = { text, turnMs: 2000, costUsdTurn: 0.05 };
  assert.deepEqual(tg.replyMessages(f, { style: 'summary', fullLine: FULL }), [{ kind: 'plain-english', text: `Two sessions are working.\n\n${FULL}\n\n${STAMP}` }]);
  assert.deepEqual(tg.replyMessages(f, { style: 'both' }), [{ kind: 'plain-english', text: 'Two sessions are working.' }, { kind: 'chunk', text: `The long version with details.\n\n${STAMP}` }]);
  assert.deepEqual(tg.replyMessages(f, { style: 'one' }), [{ kind: 'chunk', text: `Two sessions are working.\n\n${tg.DIVIDER}\n\nThe long version with details.\n\n${STAMP}` }]);
  const long = tg.replyMessages({ text: PE('Short.', 'x'.repeat(5000)) }, { style: 'one', stamp: false });
  assert.ok(long.length >= 2 && long.every((m) => m.text.length <= tg.CHUNK_MAX));
  assert.ok(long[0].text.startsWith(`Short.\n\n${tg.DIVIDER}`));
  // No plain-English block: "summary" falls back to the whole reply.
  assert.deepEqual(tg.replyMessages({ text: 'Only a body.' }, { style: 'summary', stamp: false, fullLine: FULL }), [{ kind: 'chunk', text: 'Only a body.' }]);
  // The lane reads the style live, message by message.
  const s = liveSettings({ replyStyle: 'summary' });
  const r = rig({ state: PRIMED(9100), settings: s.store });
  try {
    r.lane.start({ poll: false });
    await askAndAnswer(r, 9100, text);
    assert.deepEqual(r.tg.sent(), [`Two sessions are working.\n\n${FULL}\n\n${STAMP}`]);
    s.cur.replyStyle = 'one';
    await r.clock.advance(61_000);
    await askAndAnswer(r, 9101, text);
    assert.equal(r.tg.sent().at(-1), `Two sessions are working.\n\n${tg.DIVIDER}\n\nThe long version with details.\n\n${STAMP}`);
  } finally { r.cleanup(); }
});

test('settings 3 — the footer stamp can be switched off', async () => {
  const s = liveSettings({ stamp: false });
  const r = rig({ state: PRIMED(9200), settings: s.store });
  try {
    r.lane.start({ poll: false });
    await askAndAnswer(r, 9200, PE('Done.', 'Details.'));
    assert.deepEqual(r.tg.sent(), ['Done.', 'Details.']);
    assert.ok(!r.tg.sent().join('\n').includes('answered in'));
  } finally { r.cleanup(); }
});

test('settings 4 — mirror off: a desk exchange is NOT copied into the chat; the lane\'s own replies still are answered', async () => {
  const s = liveSettings({ mirror: false });
  const r = rig({ state: PRIMED(9300), settings: s.store });
  try {
    fs.writeFileSync(path.join(r.dir, 'desk.jsonl'), `${JSON.stringify({ kind: 'said', saidId: 'said-desk', client: 'desktop', text: 'what is running?', ts: 1 })}\n`);
    r.lane.start({ poll: false });
    answer(r.brain, 'said-desk', 'Three sessions are working.');
    await flush();
    assert.deepEqual(r.tg.sent(), []);
    s.cur.mirror = true;
    answer(r.brain, 'said-desk', 'Three sessions are working.');
    await flush();
    assert.match(r.tg.sent()[0] || '', /on the Mothership/, 'back on, the mirror copies again');
  } finally { r.cleanup(); }
});

test('settings 5 — attachments off: a photo gets one short line, nothing is downloaded, nothing reaches CARL', async () => {
  const s = liveSettings({ attachments: false });
  const r = rig({ state: PRIMED(9400), settings: s.store });
  try {
    r.tg.files.set('p9-l', { path: 'photos/p9.jpg', bytes: 'J' });
    r.lane.start({ poll: false });
    r.tg.polls.push([media(r, 9400, { photo: photoSizes('p9'), caption: 'look' })]);
    await r.lane.pollOnce(); await flush(30);
    assert.deepEqual(r.tg.sent(), [tg.ATTACH_OFF_LINE]);
    assert.deepEqual(r.tg.getFiles(), []);
    assert.deepEqual(sayCalls(r), []);
    assert.equal(r.rowsOf('op.say').at(-1).result.disposition, 'attachments-off');
  } finally { r.cleanup(); }
});

test('settings 6 — real formatting: **bold**, `code` and fences become Telegram HTML with everything else escaped; a refused parse is sent again as plain text', async () => {
  assert.equal(tg.toTelegramHtml('a <b> & **bold** and `x<y`'), 'a &lt;b&gt; &amp; <b>bold</b> and <code>x&lt;y</code>');
  assert.equal(tg.toTelegramHtml('see:\n```js\nif (a<b) {}\n```\nend'), 'see:\n<pre><code class="language-js">if (a&lt;b) {}</code></pre>\nend');
  assert.equal(tg.toTelegramHtml('```bad lang"><x>\ncode'), '<pre><code>code</code></pre>');
  assert.equal(tg.toTelegramHtml('**not closed and <tag>'), '**not closed and &lt;tag&gt;');
  assert.deepEqual(tg.balanceFences([{ text: 'a\n```py\nline1' }, { text: 'line2\n```\nb' }]).map((m) => m.text), ['a\n```py\nline1\n```', '```py\nline2\n```\nb']);
  const s = liveSettings({ formatting: true });
  const tgApi = fakeTelegram({ fail: { sendMessage: [{ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: can't parse entities" } }] } });
  const r = rig({ state: PRIMED(9500), settings: s.store, tgApi });
  try {
    r.lane.start({ poll: false });
    r.tg.polls.push([r.msg('format test', { id: 9500 })]);
    await r.lane.pollOnce(); await flush();
    answer(r.brain, 'said-1', PE('All **good**.', 'Run `npm test` & <check>.'));
    await flush(20);
    const sends = r.tg.sends().map((c) => c.body);
    // The first (summary) message: refused once as HTML, then sent plain.
    assert.equal(sends[0].parse_mode, 'HTML');
    assert.equal(sends[0].text, 'All <b>good</b>.');
    assert.equal(sends[1].parse_mode, undefined);
    assert.equal(sends[1].text, 'All **good**.');
    // The next one goes as HTML and is accepted.
    assert.equal(sends[2].parse_mode, 'HTML');
    assert.match(sends[2].text, /^Run <code>npm test<\/code> &amp; &lt;check&gt;\./);
    assert.ok(r.logs.some((l) => /HTML refused/.test(l)));
    // Off again: plain text, no parse_mode.
    s.cur.formatting = false;
    await r.clock.advance(61_000);
    await askAndAnswer(r, 9501, 'plain **stays**');
    assert.equal(r.tg.sends().at(-1).body.parse_mode, undefined);
    assert.match(r.tg.sends().at(-1).body.text, /^plain \*\*stays\*\*/);
  } finally { r.cleanup(); }
});
