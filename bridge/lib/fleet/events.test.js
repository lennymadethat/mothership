const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ev = require('./events.js');

/* What these stand for:
 *  - events from bridge downtime are drained from the stored cursor, not lost,
 *    and what was read before the restart is rebuilt silently (no re-emit)
 *  - a half-written line waits for the rest; a corrupt line is counted
 *  - Stop text is kept verbatim; waiting is set by a permission prompt and
 *    cleared by the next prompt or Stop
 *  - `mixed` is true only when a human prompt landed while a send was pending
 *  - a session that leaves fleet.list without a SessionEnd is marked
 *    `ended-without-event` (Esc and kills fire no Stop) — and a FAILED or
 *    PARTIAL fleet read marks nothing, nor does a stopped bus
 *  - a heard, never-listed session is marked after the grace period, and
 *    the self-poke then goes quiet; a restart re-marks the dead SILENTLY
 *  - with no usable cursor nothing is emitted: the last week rebuilds silently
 *  - the cursor is written at most once a second; stop() flushes it
 *  - coverage basis strings are exact
 * Every test runs in a temp folder; the real ~/.mothership and
 * ~/.claude/settings.json are never touched. */

const SID_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const SID_B = 'bbbbbbbb-1111-2222-3333-444444444444';
const SID_SELF = 'ffffffff-1111-2222-3333-444444444444';

let clock = Date.parse('2026-10-02T18:00:00Z');
const tick = (ms = 1000) => { clock += ms; return clock; };

function rec(event, sessionId, payload = {}, ms = tick()) {
  return { v: 1, at: new Date(ms).toISOString(), ms, ppid: 5150, pid: 6160, event, sessionId, payload: { hook_event_name: event, session_id: sessionId, ...payload } };
}
const line = (r) => `${JSON.stringify(r)}\n`;

function setup(extra = {}) {
  ev._internals.reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-events-'));
  const dir = path.join(root, 'fleet-events');
  fs.mkdirSync(dir);
  const settingsPath = path.join(root, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ hooks: {} }));
  const emitted = [];
  const cfg = {
    dir, cursorPath: path.join(root, 'data', 'fleet-events-cursor.json'), settingsPath,
    now: () => clock, pollMs: 0, pokeMs: 0, cursorSaveMs: 0,
    emit: (e) => emitted.push(e),
    ...extra,
  };
  ev.configure(cfg);
  const file = path.join(dir, '2026-10-02.jsonl');
  return { root, dir, file, emitted, cfg, done: () => { ev.stop(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test('nothing runs at require() time', () => {
  ev._internals.reset();
  assert.equal(ev.active(), false);
  assert.equal(ev.list().bus.active, false);
  assert.equal(ev.list().bus.reason, 'not started');
});

test('drain from the cursor after "downtime": new lines emit, old lines rebuild silently', () => {
  const t = setup();
  fs.writeFileSync(t.file, line(rec('SessionStart', SID_A, { source: 'startup' })) + line(rec('Stop', SID_A, { last_assistant_message: 'first' })));
  const r1 = ev.start();
  assert.equal(r1.ok, true);
  assert.equal(r1.drained, 0, 'no cursor yet: nothing is emitted as live');
  assert.equal(r1.replayed, 2, 'no cursor yet: the file rebuilds state silently');
  assert.equal(r1.cursor, 'no cursor yet');
  assert.equal(t.emitted.length, 0);
  assert.equal(ev.overlayFor(SID_A).lastStop.text, 'first');
  ev.stop();

  // Bridge is down; the hook keeps writing.
  fs.appendFileSync(t.file, line(rec('UserPromptSubmit', SID_A, { source: 'user' })) + line(rec('Stop', SID_A, { last_assistant_message: 'second' })));
  t.emitted.length = 0;
  const r2 = ev.start();
  assert.equal(r2.ok, true);
  assert.equal(r2.drained, 2, 'only the two downtime records are drained');
  assert.equal(r2.replayed, 2, 'the two already-read records rebuild state silently');
  assert.deepEqual(t.emitted.map((e) => e.event), ['UserPromptSubmit', 'Stop'], 'replayed records are not emitted again');
  const o = ev.overlayFor(SID_A);
  assert.equal(o.lastStop.text, 'second');
  assert.equal(o.events.length, 4);
  assert.equal(o.events.filter((e) => e.replayed).length, 2);
  t.done();
});

test('a partial trailing line waits for the rest; the cursor never passes it', () => {
  const t = setup();
  ev.start();
  const full = line(rec('Stop', SID_A, { last_assistant_message: 'héllo — wörld ✓' }));
  const bytes = Buffer.from(full, 'utf8');
  // Cut inside a multi-byte character to prove lines split on the '\n' BYTE.
  const cut = bytes.indexOf(Buffer.from('ö', 'utf8')) + 1;
  fs.appendFileSync(t.file, bytes.subarray(0, cut));
  ev._internals.pass();
  assert.equal(ev.overlayFor(SID_A), null, 'nothing applied from half a line');
  assert.equal(ev._internals.state().files.get('2026-10-02.jsonl').offset, 0);
  fs.appendFileSync(t.file, bytes.subarray(cut));
  ev._internals.pass();
  assert.equal(ev.overlayFor(SID_A).lastStop.text, 'héllo — wörld ✓');
  assert.equal(ev._internals.state().files.get('2026-10-02.jsonl').offset, bytes.length);
  assert.equal(ev.list().files.badLines, 0);
  t.done();
});

test('a corrupt line is counted, never thrown; the lines around it still apply; a restart does not recount it', () => {
  const t = setup();
  ev.start();
  fs.appendFileSync(t.file, line(rec('SessionStart', SID_A)) + '{this is not json\n' + '[1,2]\n' + line(rec('Stop', SID_A, { last_assistant_message: 'ok' })));
  assert.equal(ev._internals.pass(), 2);
  assert.equal(ev.overlayFor(SID_A).lastStop.text, 'ok');
  assert.equal(ev.list().files.badLines, 2);
  ev.stop();
  const r = ev.start();
  assert.equal(r.replayed, 2);
  assert.equal(ev.list().files.badLines, 0, 'a replayed corrupt line is not counted again');
  assert.equal(ev.list().files.replayBadLines, 2, 'it is counted apart');
  fs.appendFileSync(t.file, '{nope\n');
  ev._internals.pass();
  assert.equal(ev.list().files.badLines, 1);
  // A hook record with no sessionId (garbage stdin → {raw}) is unattributed, not bad.
  fs.appendFileSync(t.file, line({ v: 1, at: new Date(tick()).toISOString(), ms: clock, event: null, sessionId: null, payload: { raw: '???' } }));
  ev._internals.pass();
  assert.equal(ev.list().files.unattributed, 1);
  assert.equal(ev.list().files.badLines, 1);
  t.done();
});

test('per-session state: Stop verbatim, waiting set/cleared, StopFailure, SessionEnd, SessionStart', () => {
  const t = setup();
  ev.start();
  const text = 'Line one.\n\n```\ncode {"x": 1}\n```\n— done ✓';
  const append = (...rs) => { fs.appendFileSync(t.file, rs.map(line).join('')); ev._internals.pass(); };

  append(rec('SessionStart', SID_A, { source: 'startup' }));
  let o = ev.overlayFor(SID_A);
  assert.equal(o.coverage, 'reported');
  assert.equal(o.ppid, 5150);
  assert.equal(o.events[0].source, 'startup');

  append(rec('Notification', SID_A, { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash', title: 'Permission' }));
  o = ev.overlayFor(SID_A);
  assert.equal(o.waiting.type, 'permission_prompt');
  assert.equal(o.waiting.message, 'Claude needs your permission to use Bash');
  assert.equal(o.waiting.title, 'Permission');

  append(rec('UserPromptSubmit', SID_A, { prompt: 'yes', source: 'user' }));
  o = ev.overlayFor(SID_A);
  assert.equal(o.waiting, null, 'a prompt clears waiting');
  assert.equal(o.promptsSinceLastStop, 1);
  assert.equal(o.lastPrompt.source, 'user');
  assert.equal(o.lastPrompt.prompt, undefined, 'prompt text is not kept');

  append(rec('Notification', SID_A, { notification_type: 'elicitation_dialog', message: 'pick one' }));
  assert.equal(ev.overlayFor(SID_A).waiting.type, 'elicitation_dialog');
  append(rec('Stop', SID_A, { last_assistant_message: text, stop_hook_active: false }));
  o = ev.overlayFor(SID_A);
  assert.equal(o.waiting, null, 'a Stop clears waiting');
  assert.equal(o.lastStop.text, text, 'Stop text verbatim, byte for byte');
  assert.equal(o.lastStop.truncated, false);
  assert.equal(o.lastStop.stopHookActive, false);
  assert.equal(o.promptsSinceLastStop, 0);
  assert.equal(o.mixed, false);

  append(rec('Notification', SID_A, { notification_type: 'agent_completed', message: 'done' }));
  assert.equal(ev.overlayFor(SID_A).waiting, null, 'agent_completed is an event only');
  append(rec('Stop', SID_A, { last_assistant_message: 'x'.repeat(10), last_assistant_message_truncated: true }));
  assert.equal(ev.overlayFor(SID_A).lastStop.truncated, true);

  append(rec('Notification', SID_A, { notification_type: 'idle_prompt', message: 'waiting' }));
  append(rec('StopFailure', SID_A, { error: 'rate_limit', error_details: '429', last_assistant_message: 'partial' }));
  o = ev.overlayFor(SID_A);
  assert.deepEqual(o.lastFailure, { at: o.lastEvent.at, error: 'rate_limit', errorDetails: '429', text: 'partial' });
  assert.equal(o.waiting, null);
  assert.equal(o.events[o.events.length - 1].reason, 'rate_limit');

  append(rec('SessionEnd', SID_A, { reason: 'prompt_input_exit' }));
  o = ev.overlayFor(SID_A);
  assert.equal(o.ended.reason, 'prompt_input_exit');
  append(rec('SessionStart', SID_A, { source: 'resume' }));
  assert.equal(ev.overlayFor(SID_A).ended, null, 'a resume clears ended');

  // Emitted summaries carry no Stop text.
  const stopEmit = t.emitted.find((e) => e.event === 'Stop');
  assert.equal(stopEmit.sessionId, SID_A);
  assert.equal(stopEmit.text, undefined);
  assert.ok(stopEmit.seq > 0);
  assert.equal(o.lastEvent.event, 'SessionEnd');
  t.done();
});

test('the per-session ring keeps the last 50', () => {
  const t = setup();
  ev.start();
  fs.appendFileSync(t.file, Array.from({ length: 60 }, () => line(rec('UserPromptSubmit', SID_A, { source: 'user' }))).join(''));
  ev._internals.pass();
  const o = ev.overlayFor(SID_A);
  assert.equal(o.events.length, 50);
  assert.equal(o.promptsSinceLastStop, 60);
  assert.equal(o.events[49].seq, 60);
  t.done();
});

test('mixed: true only for a human prompt between Stop boundaries while a send is pending', () => {
  let pending = false;
  const t = setup({ pendingSend: (sid) => pending && sid === SID_A });
  ev.start();
  const append = (...rs) => { fs.appendFileSync(t.file, rs.map(line).join('')); ev._internals.pass(); };

  append(rec('UserPromptSubmit', SID_A, { source: 'user' }), rec('Stop', SID_A, { last_assistant_message: 'a' }));
  assert.equal(ev.overlayFor(SID_A).mixed, false, 'a human prompt with nothing pending is not mixed');

  pending = true;
  append(rec('UserPromptSubmit', SID_A, { source: 'sdk' }), rec('Stop', SID_A, { last_assistant_message: 'b' }));
  assert.equal(ev.overlayFor(SID_A).mixed, false, 'an sdk prompt is not a human typing');

  append(rec('UserPromptSubmit', SID_A, {}));   // source absent = typed
  assert.equal(ev.overlayFor(SID_A).promptsSinceLastStop, 1);
  pending = false;                               // the send settles before the reply ends
  append(rec('Stop', SID_A, { last_assistant_message: 'c' }));
  let o = ev.overlayFor(SID_A);
  assert.equal(o.mixed, true, 'judged when the prompt landed, read off at the Stop');
  assert.equal(o.promptsSinceLastStop, 0);

  append(rec('Stop', SID_A, { last_assistant_message: 'd' }));
  assert.equal(ev.overlayFor(SID_A).mixed, false, 'the next clean turn is not mixed');

  pending = true;
  append(rec('UserPromptSubmit', SID_A, { source: 'user' }), rec('SessionStart', SID_A, { source: 'clear' }), rec('Stop', SID_A, { last_assistant_message: 'e' }));
  o = ev.overlayFor(SID_A);
  assert.equal(o.mixed, false, 'a SessionStart is a boundary');

  append(rec('UserPromptSubmit', SID_B, { source: 'user' }), rec('Stop', SID_B, { last_assistant_message: 'f' }));
  assert.equal(ev.overlayFor(SID_B).mixed, false, 'pendingSend is per session');
  t.done();
});

test('OPERATOR\'s own sessions are ignored', () => {
  const t = setup({ selfSessionIds: () => [SID_SELF] });
  ev.start();
  fs.writeFileSync(t.file, line(rec('Stop', SID_SELF, { last_assistant_message: 'me' })) + line(rec('Stop', SID_A, { last_assistant_message: 'them' })));
  ev._internals.pass();
  assert.equal(ev.overlayFor(SID_SELF), null);
  assert.equal(ev.overlayFor(SID_A).lastStop.text, 'them');
  assert.equal(ev.list().files.ignoredSelf, 1);
  assert.deepEqual(t.emitted.map((e) => e.sessionId), [SID_A]);
  t.done();
});

test('liveness backstop: a listed session that leaves the list is ended-without-event; a failed read marks nothing', async () => {
  let rows = [{ sessionId: SID_A }, { sessionId: SID_B }];
  let fail = false;
  const t = setup({ agentsList: async () => (fail ? { ok: false, reason: 'agents --json failed' } : { ok: true, peers: rows }) });
  ev.start();
  // B is brand new and racing its registry file: heard, never listed.
  const B_NEW = 'cccccccc-1111-2222-3333-444444444444';
  fs.appendFileSync(t.file, line(rec('UserPromptSubmit', SID_A, { source: 'user' })) + line(rec('SessionStart', B_NEW)));
  ev._internals.pass();

  let p = await ev.poke();
  assert.equal(p.ok, true);
  assert.equal(p.marked, 0, 'A is listed; the new session is left alone');

  rows = [];
  fail = true;
  p = await ev.poke();
  assert.equal(p.ok, false);
  assert.match(p.reason, /nothing marked/);
  assert.equal(ev.overlayFor(SID_A).ended, null, 'a failed read is not an empty fleet');

  fail = false;
  t.emitted.length = 0;
  p = await ev.poke();
  assert.equal(p.marked, 1);
  const o = ev.overlayFor(SID_A);
  assert.equal(o.ended.reason, 'ended-without-event', 'Esc/kill: no Stop, no SessionEnd — named, not an error');
  const last = o.events[o.events.length - 1];
  assert.equal(last.event, 'ended-without-event');
  assert.equal(last.synthetic, true);
  assert.equal(t.emitted[0].event, 'ended-without-event');
  assert.equal(ev.overlayFor(B_NEW).ended, null, 'never listed and heard after the bus started → not marked');

  p = await ev.poke();
  assert.equal(p.marked, 0, 'marked once');

  // A real event afterwards proves the session alive again.
  fs.appendFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'back' })));
  ev._internals.pass();
  assert.equal(ev.overlayFor(SID_A).ended, null);
  t.done();
});

test('backstop: a session heard before the bus started and not listed now is marked', async () => {
  const t = setup({ agentsList: async () => [] });
  const stop = rec('Stop', SID_A, { last_assistant_message: 'old' });
  fs.writeFileSync(t.file, line(stop));
  tick(60_000);
  ev.start();
  let p = await ev.poke();
  assert.equal(p.marked, 1);
  assert.equal(p.silent, 1);
  let o = ev.overlayFor(SID_A);
  assert.equal(o.ended.reason, 'ended-without-event');
  assert.equal(o.ended.basis, 'not listed after bridge restart');
  assert.equal(o.ended.at, stop.at, 'the end is dated by the last event, not by the boot clock');
  assert.equal(t.emitted.length, 0, 'a restart does not re-send stale ends to the phones');
  assert.equal(o.events[o.events.length - 1].replayed, true);

  // Synthetic ends are not persisted: the next boot re-marks it, silently again.
  ev.stop();
  tick(60_000);
  ev.start();
  p = await ev.poke();
  assert.equal(p.marked, 1);
  o = ev.overlayFor(SID_A);
  assert.equal(o.ended.at, stop.at);
  assert.equal(t.emitted.length, 0);
  t.done();
});

test('list: since paging, kinds, sessionId, cursor expired, cursor ahead', () => {
  const t = setup({ globalRing: 5 });
  ev.start();
  const rs = [];
  for (let i = 0; i < 4; i++) rs.push(rec('UserPromptSubmit', SID_A, { source: 'user' }), rec('Stop', SID_B, { last_assistant_message: String(i) }));
  fs.appendFileSync(t.file, rs.map(line).join(''));
  ev._internals.pass();

  let l = ev.list();
  assert.equal(l.ok, true);
  assert.equal(l.status, 'done');
  assert.equal(l.cursor, 8);
  assert.deepEqual(l.events.map((e) => e.seq), [4, 5, 6, 7, 8], 'the ring keeps the newest 5');
  assert.equal(l.folded, 0);
  assert.equal(l.bus.active, true);
  assert.equal(l.bus.reason, null);
  assert.equal(l.files.dir, t.dir);

  l = ev.list({ since: 5, limit: 2 });
  assert.deepEqual(l.events.map((e) => e.seq), [6, 7]);
  assert.equal(l.cursor, 7, 'a paged answer hands back the last seq it returned');
  assert.equal(l.truncated, 1);
  l = ev.list({ since: l.cursor });
  assert.deepEqual(l.events.map((e) => e.seq), [8]);
  assert.equal(l.cursor, 8);
  assert.deepEqual(ev.list({ since: 8 }).events, []);
  assert.equal(ev.list({ since: 3 }).ok, true, 'since = oldest-1 is still whole');

  l = ev.list({ kinds: 'Stop' });
  assert.ok(l.events.every((e) => e.event === 'Stop'));
  l = ev.list({ sessionId: SID_A.slice(0, 8) });
  assert.ok(l.events.length > 0 && l.events.every((e) => e.sessionId === SID_A));

  l = ev.list({ since: 1 });
  assert.equal(l.ok, false);
  assert.equal(l.status, 'refused');
  assert.match(l.reason, /^cursor expired/);
  l = ev.list({ since: 99 });
  assert.equal(l.ok, false);
  assert.match(l.reason, /cursor ahead of the bus/);
  assert.match(ev.list({ since: 'x' }).reason, /since must be a seq/);
  assert.match(ev.list({ since: 8, epoch: 1 }).reason, /earlier bridge run/);
  assert.equal(ev.list({ limit: 9999 }).events.length, 5);
  t.done();
});

test('coverageFor: exact basis strings', () => {
  const t = setup();
  fs.writeFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'x' })));
  ev.start();
  assert.equal(ev.coverageFor({ sessionId: SID_A, entrypoint: 'cli' }).state, 'reported');
  assert.deepEqual(ev.coverageFor({ sessionId: SID_B, entrypoint: 'claude-desktop' }),
    { state: 'no-hook-coverage', basis: 'entrypoint claude-desktop (not cli/sdk-cli)' });
  assert.deepEqual(ev.coverageFor({ sessionId: SID_B, entrypoint: 'sdk-cli', settingSourcesEmpty: true }),
    { state: 'no-hook-coverage', basis: 'bridge child started with --setting-sources ""' });
  assert.deepEqual(ev.coverageFor({ sessionId: SID_B, entrypoint: 'cli' }),
    { state: 'none-yet', basis: 'no event from this session yet — started before the hook was installed, or no turn finished since' });
  assert.deepEqual(ev.coverageFor({ sessionId: SID_B, entrypoint: null }).state, 'none-yet');

  fs.writeFileSync(t.cfg.settingsPath, JSON.stringify({ disableAllHooks: true }));
  tick(31_000);   // past the 30 s settings cache
  assert.deepEqual(ev.coverageFor({ sessionId: SID_B, entrypoint: 'cli' }),
    { state: 'no-hook-coverage', basis: 'disableAllHooks in settings' });
  assert.equal(ev.coverageFor({ sessionId: SID_A, entrypoint: 'cli' }).state, 'reported', 'heard beats the settings read');
  t.done();
});

test('list coverage counts come from the last fleet read', async () => {
  const t = setup({ agentsList: async () => ({ ok: true, peers: [
    { sessionId: SID_A, entrypoint: 'cli' }, { sessionId: SID_B, entrypoint: 'cli' }, { sessionId: 'x-desktop', entrypoint: 'claude-desktop' },
  ] }) });
  fs.writeFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'x' })));
  ev.start();
  assert.equal(ev.list().coverage.noneYet, null, 'no fleet read yet: no invented count');
  await ev.poke();
  const c = ev.list().coverage;
  assert.equal(c.reported, 1);
  assert.equal(c.noneYet, 1);
  assert.equal(c.noHook, 1);
  t.done();
});

test('the cursor file is written via tmp+rename, re-read, and a shrunk file re-reads from 0', () => {
  const t = setup();
  fs.writeFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'one' })));
  ev.start();
  ev.stop();
  const cur = JSON.parse(fs.readFileSync(t.cfg.cursorPath, 'utf8'));
  assert.equal(cur.v, 1);
  assert.equal(cur.files['2026-10-02.jsonl'].offset, fs.statSync(t.file).size);
  assert.deepEqual(fs.readdirSync(path.dirname(t.cfg.cursorPath)), ['fleet-events-cursor.json'], 'no tmp file left behind');
  assert.equal(ev._internals.readCursor().ok, true);

  // Re-read: nothing new, nothing drained.
  const r = ev.start();
  assert.equal(r.drained, 0);
  assert.equal(r.replayed, 1);

  // A file replaced by a shorter one is re-read from 0, counted.
  fs.writeFileSync(t.file, line(rec('Stop', SID_B, { last_assistant_message: 'b' })).slice(0, 5) + '\n');
  ev._internals.pass();
  assert.equal(ev._internals.state().resets, 1);
  t.done();
});

test('a corrupt cursor file is named and the bus still starts', () => {
  const t = setup();
  const logs = [];
  ev.configure({ log: (m) => logs.push(m) });
  fs.mkdirSync(path.dirname(t.cfg.cursorPath), { recursive: true });
  fs.writeFileSync(t.cfg.cursorPath, '{nope');
  fs.writeFileSync(t.file, Array.from({ length: 300 }, (_, i) => line(rec('Stop', SID_A, { last_assistant_message: `x${i}` }))).join(''));
  const r = ev.start();
  assert.equal(r.ok, true);
  assert.equal(r.drained, 0, 'a corrupt cursor re-emits nothing the phones may already have seen');
  assert.equal(r.replayed, 300);
  assert.equal(t.emitted.length, 0);
  assert.match(r.cursor, /^cursor unreadable/);
  assert.ok(logs.some((m) => /no usable cursor \(cursor unreadable.*rebuilt 300 records silently/.test(m)));
  assert.equal(ev.overlayFor(SID_A).lastStop.text, 'x299');
  t.done();
});

test('an old file with no cursor entry starts at its end (history the bus never promised)', () => {
  const t = setup();
  const old = path.join(t.dir, '2026-09-01.jsonl');
  fs.writeFileSync(old, line(rec('Stop', SID_B, { last_assistant_message: 'ancient' })));
  const past = new Date(clock - 3 * 24 * 3600_000);
  fs.utimesSync(old, past, past);
  fs.writeFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'today' })));
  const r = ev.start();
  assert.equal(r.drained, 0);
  assert.equal(r.replayed, 1);
  assert.equal(ev.overlayFor(SID_B), null);
  ev.stop();
  const cur = JSON.parse(fs.readFileSync(t.cfg.cursorPath, 'utf8'));
  assert.deepEqual(Object.keys(cur.files), ['2026-10-02.jsonl'], 'a day-file older than the replay window gets no cursor entry');
  t.done();
});

test('live: an append is picked up by the watch or the poll and emitted', async () => {
  const t = setup({ pollMs: 200 });
  const r = ev.start();
  assert.equal(r.ok, true);
  assert.equal(ev.active(), true);
  await new Promise((res) => setTimeout(res, 100));
  fs.appendFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'live' })));
  const t0 = Date.now();
  while (!t.emitted.length && Date.now() - t0 < 3000) await new Promise((res) => setTimeout(res, 25));
  assert.equal(t.emitted.length, 1);
  assert.equal(t.emitted[0].event, 'Stop');
  ev.stop();
  assert.equal(ev.active(), false);
  assert.equal(ev.list().bus.reason, 'stopped');
  assert.ok(fs.existsSync(t.cfg.cursorPath), 'stop flushes the cursor');
  t.done();
});

test('a missing event folder is created; an unusable one is refused by name', () => {
  const t = setup();
  fs.rmSync(t.dir, { recursive: true, force: true });
  assert.equal(ev.start().ok, true);
  assert.ok(fs.existsSync(t.dir));
  ev.stop();
  const blocker = path.join(t.root, 'blocker');
  fs.writeFileSync(blocker, 'a file, not a folder');
  ev.configure({ dir: path.join(blocker, 'sub') });
  const r = ev.start();
  assert.equal(r.ok, false);
  assert.match(r.reason, /event folder unusable/);
  assert.equal(ev.list().bus.active, false);
  assert.match(ev.list().bus.reason, /event folder unusable/);
  t.done();
});

test('backstop: a PARTIAL fleet read marks nothing (the registry fallback misses live sessions)', async () => {
  let partial = true;
  const t = setup({ agentsList: async () => (partial
    ? { ok: true, status: 'partial', reason: 'agents --json failed — registry fallback', peers: [] }
    : { ok: true, status: 'done', reason: null, peers: [] }) });
  fs.writeFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'alive' })));
  tick(60_000);
  ev.start();
  let p = await ev.poke();
  assert.equal(p.ok, false);
  assert.equal(p.status, 'refused');
  assert.equal(p.marked, 0);
  assert.equal(p.reason, 'fleet read partial: agents --json failed — registry fallback — nothing marked');
  assert.equal(ev.overlayFor(SID_A).ended, null);
  assert.equal(ev.list().coverage.noneYet, null, 'a partial read does not become the coverage basis');
  partial = false;
  p = await ev.poke();
  assert.equal(p.marked, 1, 'a complete read that lacks the session does mark it');
  t.done();
});

test('backstop: a heard, never-listed session is marked after the grace period, then the self-poke goes quiet', async () => {
  let calls = 0;
  const t = setup({ pokeMs: 30_000, graceMs: 120_000, agentsList: async () => { calls++; return { ok: true, status: 'done', peers: [] }; } });
  ev.start();
  // A -p child or a fast kill: heard once, gone before any poke saw it listed.
  fs.appendFileSync(t.file, line(rec('SessionStart', SID_B, { source: 'startup' })));
  ev._internals.pass();
  const settle = () => new Promise((res) => setImmediate(res));
  let markedAt = null;
  for (let i = 0; i < 100; i++) {   // 10 simulated minutes, one pass every 6 s
    tick(6000);
    ev._internals.pass();
    await settle();
    if (!markedAt && ev.overlayFor(SID_B).ended) markedAt = { i, calls };
  }
  assert.ok(markedAt, 'marked');
  assert.ok((markedAt.i + 1) * 6000 > 120_000, 'not before the grace period');
  const o = ev.overlayFor(SID_B);
  assert.equal(o.ended.reason, 'ended-without-event');
  assert.equal(o.ended.basis, 'never listed; nothing heard for 120 s');
  assert.equal(calls, markedAt.calls, 'no fleet read once nothing is left open');
  assert.ok(calls <= 7, `${calls} fleet reads in 10 minutes`);
  assert.ok(t.emitted.some((e) => e.event === 'ended-without-event' && e.sessionId === SID_B), 'heard this run: the end is emitted live');
  t.done();
});

test('mixed: a StopFailure ends the turn — its flag does not leak onto the next clean reply', () => {
  let pending = true;
  const t = setup({ pendingSend: () => pending });
  ev.start();
  const append = (...rs) => { fs.appendFileSync(t.file, rs.map(line).join('')); ev._internals.pass(); };
  append(rec('UserPromptSubmit', SID_A, { source: 'user' }), rec('StopFailure', SID_A, { error: 'rate_limit' }));
  append(rec('UserPromptSubmit', SID_A, { source: 'sdk' }), rec('Stop', SID_A, { last_assistant_message: 'clean' }));
  assert.equal(ev.overlayFor(SID_A).mixed, false);
  pending = false;
  t.done();
});

test('mixed: a prompt drained from downtime is not judged against a send pending now', () => {
  let asked = 0;
  const t = setup({ pendingSend: () => { asked++; return true; } });
  ev.start();
  ev.stop();
  fs.appendFileSync(t.file, line(rec('UserPromptSubmit', SID_A, { source: 'user' })));
  tick(5000);
  const r = ev.start();
  assert.equal(r.drained, 1, 'an empty first boot still leaves a cursor, so downtime drains');
  assert.equal(asked, 0);
  fs.appendFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'r' })));
  ev._internals.pass();
  assert.equal(ev.overlayFor(SID_A).mixed, false);
  t.done();
});

test('poke while the bus is stopped (or never started) is refused and marks nothing', async () => {
  let calls = 0;
  const t = setup({ agentsList: async () => { calls++; return []; } });
  fs.writeFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'x' })));
  tick(60_000);
  let p = await ev.poke();
  assert.equal(p.ok, false);
  assert.equal(p.status, 'refused');
  assert.equal(p.reason, 'event bus off: not started');
  ev.start();
  ev.stop();
  p = await ev.poke();
  assert.equal(p.status, 'refused');
  assert.equal(p.reason, 'event bus off: stopped');
  assert.equal(p.marked, 0);
  assert.equal(calls, 0, 'no fleet read from a bus that is off');
  assert.equal(ev.overlayFor(SID_A).ended, null);
  assert.equal(t.emitted.length, 0);
  t.done();
});

test('the cursor is written at most once a second; stop() flushes the rest', async () => {
  const t = setup({ cursorSaveMs: 1000 });
  let renames = 0;
  const real = fs.renameSync;
  fs.renameSync = (a, b) => { if (b === t.cfg.cursorPath) renames++; return real(a, b); };
  try {
    ev.start();
    assert.equal(renames, 1, 'start() leaves a cursor');
    for (let i = 0; i < 20; i++) {
      fs.appendFileSync(t.file, line(rec('UserPromptSubmit', SID_A, { source: 'user' }, clock)));
      ev._internals.pass();
    }
    assert.equal(renames, 1, 'no write inside the second');
    await new Promise((res) => setTimeout(res, 1150));
    assert.equal(renames, 2, 'one write when the second is up');
    fs.appendFileSync(t.file, line(rec('Stop', SID_A, { last_assistant_message: 'z' }, clock)));
    ev._internals.pass();
    assert.equal(renames, 2);
    ev.stop();
    assert.equal(renames, 3, 'stop() flushes');
    const cur = JSON.parse(fs.readFileSync(t.cfg.cursorPath, 'utf8'));
    assert.equal(cur.files['2026-10-02.jsonl'].offset, fs.statSync(t.file).size);
  } finally {
    fs.renameSync = real;
    t.done();
  }
});

test('a session last heard in a day-file untouched for 30 h is still known after a restart', () => {
  const t = setup();
  const y = path.join(t.dir, '2026-10-01.jsonl');
  fs.writeFileSync(y, line(rec('Stop', SID_B, { last_assistant_message: 'yesterday' })));
  const past = new Date(clock - 30 * 3600_000);
  fs.utimesSync(y, past, past);
  ev.start();
  assert.equal(ev.overlayFor(SID_B).lastStop.text, 'yesterday');
  ev.stop();
  ev.start();
  assert.equal(ev.overlayFor(SID_B).lastStop.text, 'yesterday', 'rebuilt from the cursor after a restart');
  assert.equal(ev.coverageFor({ sessionId: SID_B, entrypoint: 'cli' }).state, 'reported');
  t.done();
});

test('a full session map never evicts the newborn: ended sessions go first, then the quietest (1.9.43)', () => {
  // The live shape of 2026-10-05→07: 1,139 sessions replayed into a 1,000-slot
  // map (1,048 of them from one day of agent churn). The old prune sorted by
  // lastEvent.ms alone, and a newborn has none → it sorted FIRST and was
  // evicted on its own first record, every time; the ring (fleet.events)
  // still listed it, but every Operator row read "nothing heard yet".
  const SID_C = 'cccccccc-1111-2222-3333-444444444444';
  const SID_D = 'dddddddd-1111-2222-3333-444444444444';
  const SID_E = 'eeeeeeee-1111-2222-3333-444444444444';
  const t = setup({ maxSessions: 3 });
  fs.writeFileSync(t.file,
    line(rec('Stop', SID_A, { last_assistant_message: 'a' })) +
    line(rec('Stop', SID_B, { last_assistant_message: 'b' })) +
    line(rec('SessionEnd', SID_B)) +
    line(rec('Stop', SID_C, { last_assistant_message: 'c' })));
  ev.start();
  assert.equal(ev._internals.state().sessions.size, 3);

  // A 4th session's first record arrives live: the newborn stays, the ENDED one goes.
  fs.appendFileSync(t.file, line(rec('UserPromptSubmit', SID_D, { source: 'user' })));
  assert.equal(ev._internals.pass(), 1);
  assert.equal(ev._internals.state().sessions.size, 3);
  assert.equal(ev.coverageFor({ sessionId: SID_D, entrypoint: 'cli' }).state, 'reported', 'the newborn is kept');
  assert.equal(ev.coverageFor({ sessionId: SID_B, entrypoint: 'cli' }).state, 'none-yet', 'the ended session went first');
  assert.equal(ev.coverageFor({ sessionId: SID_A, entrypoint: 'cli' }).state, 'reported');
  assert.equal(ev.coverageFor({ sessionId: SID_C, entrypoint: 'cli' }).state, 'reported');
  assert.ok(ev.list().events.some((e) => e.sessionId === SID_D), 'the ring has it too');

  // Nobody ended: the quietest live session goes — still never the newborn.
  fs.appendFileSync(t.file, line(rec('Stop', SID_E, { last_assistant_message: 'e' })));
  assert.equal(ev._internals.pass(), 1);
  assert.equal(ev._internals.state().sessions.size, 3);
  assert.equal(ev.coverageFor({ sessionId: SID_E, entrypoint: 'cli' }).state, 'reported', 'the newborn is kept');
  assert.equal(ev.coverageFor({ sessionId: SID_A, entrypoint: 'cli' }).state, 'none-yet', 'the oldest activity went');
  assert.equal(ev.coverageFor({ sessionId: SID_C, entrypoint: 'cli' }).state, 'reported');
  assert.equal(ev.coverageFor({ sessionId: SID_D, entrypoint: 'cli' }).state, 'reported');
  t.done();
});

test('peerMessagesOf: the CLI\'s cross-session wrapper is a pickup (sender pipe + body hash, never the text); a typed prompt is not', () => {
  const pipe = 'uds:\\.\pipe\LOCAL\cc-msg-1ae888fc5e7e9c61d957e43cd53e2a09';
  const one = ev.peerMessagesOf(`<cross-session-message from="${pipe}" from-name="lenny-33" from-mode="bypass">\nPlease rebase "light-mode".\n</cross-session-message>`);
  assert.deepEqual(one, [{ from: pipe, fromName: 'lenny-33', bodySha: ev.bodySha('Please rebase "light-mode".'), bodyChars: 'Please rebase "light-mode".'.length }]);
  assert.equal(JSON.stringify(one).includes('rebase'), false, 'facts only');
  const prefixed = ev.peerMessagesOf(`Another Claude session sent a message:\n<cross-session-message from="fx-sock:sock-02" from-name="peer-one" from-mode="bypass">\ndone-b\n</cross-session-message>\n\nThis came from another Claude session`);
  assert.equal(prefixed[0].bodySha, ev.bodySha('done-b'));
  const cut = ev.peerMessagesOf(`<cross-session-message from="${pipe}" from-name="x">\n${'a'.repeat(50)}`);
  assert.deepEqual([cut.length, cut[0].bodySha, cut[0].from], [1, null, pipe], 'a body the 4 K cap cut has no hash');
  const two = ev.peerMessagesOf('<cross-session-message from="p1" from-name="a">\none\n</cross-session-message>\n<cross-session-message from="p2" from-name="b">\ntwo\n</cross-session-message>');
  assert.deepEqual(two.map((m) => m.from), ['p1', 'p2']);
  for (const typed of ['yes', 'please read <cross-session-message from="x"> later', '', null, undefined]) assert.equal(ev.peerMessagesOf(typed), null, String(typed));
});

test('mixed: a cross-session message (no source key, the real payload shape) is never counted as a person typing; it is kept as a pickup', () => {
  const t = setup({ pendingSend: (sid) => sid === SID_A });
  ev.start();
  const append = (...rs) => { fs.appendFileSync(t.file, rs.map(line).join('')); ev._internals.pass(); };
  append(rec('UserPromptSubmit', SID_A, { prompt: '<cross-session-message from="uds:p-carl" from-name="OPERATOR" from-mode="bypass">\nprint the date\n</cross-session-message>' }), rec('Stop', SID_A, { last_assistant_message: 'Thursday.' }));
  const o = ev.overlayFor(SID_A);
  assert.equal(o.mixed, false, 'CARL\'s own message is not a human prompt');
  assert.equal(o.peerPrompts.length, 1);
  assert.deepEqual([o.peerPrompts[0].from, o.peerPrompts[0].fromName, o.peerPrompts[0].bodySha], ['uds:p-carl', 'OPERATOR', ev.bodySha('print the date')]);
  assert.equal(o.lastPrompt.peer, true);
  append(rec('UserPromptSubmit', SID_A, { prompt: 'lenny typed this' }), rec('Stop', SID_A, { last_assistant_message: 'b' }));
  assert.equal(ev.overlayFor(SID_A).mixed, true, 'a typed prompt during the wait still is');
  t.done();
});
