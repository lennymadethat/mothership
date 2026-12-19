'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createKeepAlive } = require('./keep-alive');

// A fake brain: status() from a mutable object, start/say scripted.
function fakeBrain(st, { start, say } = {}) {
  const calls = { start: [], say: [] };
  return {
    calls,
    st,
    status: () => ({ ...st }),
    start: async (p) => { calls.start.push(p); return start ? start(p, st) : (st.state = 'idle', { ok: true }); },
    say: async (p) => { calls.say.push(p); return say ? say(p, st) : { ok: true }; },
  };
}
// Retry waits fire at once; the verdict clock (verdictWaitMs, huge) never does,
// so only a selfcheck frame can answer it.
const instant = { verdictWaitMs: 1e9, setTimeout: (fn, ms) => { if (ms < 1e9) Promise.resolve().then(fn); return 1; }, clearTimeout: () => {} };

test('boot: keepUp + off -> resumed, self-check carried over, no turn', async () => {
  const b = fakeBrain({ enabled: true, keepUp: true, state: 'off', sessionId: 's1' }, { start: (p, st) => { st.state = 'idle'; st.selfCheckPassed = true; return { ok: true }; } });
  const notes = [];
  const ka = createKeepAlive({ brain: b, notify: (t) => notes.push(t), ...instant });
  const r = await ka.resume('boot');
  assert.equal(r.ok, true);
  assert.deepEqual(b.calls.start, [{ resume: true, caller: 'bridge' }]);
  assert.equal(b.calls.say.length, 0);
  assert.equal(notes.length, 0);
});

test('boot: Lenny stopped him (keepUp false) -> stays off, nothing called', async () => {
  const b = fakeBrain({ enabled: true, keepUp: false, state: 'off', sessionId: 's1' });
  const ka = createKeepAlive({ brain: b, ...instant });
  const r = await ka.resume('boot');
  assert.equal(r.ok, true);
  assert.equal(b.calls.start.length, 0);
});

test('boot: already running -> nothing', async () => {
  const b = fakeBrain({ enabled: true, keepUp: true, state: 'idle', sessionId: 's1' });
  const ka = createKeepAlive({ brain: b, ...instant });
  await ka.resume('boot');
  assert.equal(b.calls.start.length, 0);
});

test('boot: check not carried -> runs the self-check and waits for its verdict', async () => {
  let ka;
  const b = fakeBrain({ enabled: true, keepUp: true, state: 'dead', sessionId: 's1' }, {
    say: (p) => { assert.ok(p.selfCheck); assert.match(p.clientMsgId, /^check-keepalive-/); Promise.resolve().then(() => ka.onFrame({ frame: 'op.event', kind: 'selfcheck', verdict: { ok: true, failures: [] } })); return { ok: true }; },
  });
  ka = createKeepAlive({ brain: b, ...instant });
  const r = await ka.resume('boot');
  assert.equal(r.ok, true);
  assert.equal(b.calls.say.length, 1);
});

test('failed self-check is final: one alert, no retries', async () => {
  let ka;
  const notes = [];
  const b = fakeBrain({ enabled: true, keepUp: true, state: 'off', sessionId: 's1' }, {
    say: () => { Promise.resolve().then(() => ka.onFrame({ frame: 'op.event', kind: 'selfcheck', verdict: { ok: false, failures: ['x'] } })); return { ok: true }; },
  });
  ka = createKeepAlive({ brain: b, notify: (t) => notes.push(t), ...instant });
  const r = await ka.resume('boot');
  assert.equal(r.ok, false);
  assert.equal(b.calls.start.length, 1);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /self-check/);
});

test('start keeps failing -> four tries, then exactly one alert naming the reason', async () => {
  const notes = [];
  const b = fakeBrain({ enabled: true, keepUp: true, state: 'off', sessionId: 's1' }, { start: () => ({ ok: false, reason: 'usage 97% >= 85%' }) });
  const ka = createKeepAlive({ brain: b, notify: (t) => notes.push(t), ...instant });
  const r = await ka.resume('boot');
  assert.equal(r.ok, false);
  assert.equal(b.calls.start.length, 4);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /usage 97%/);
  assert.match(notes[0], /bridge restarted/);
});

test('a death is re-read after the settle; Lenny-stop (keepUp false by then) is ignored', async () => {
  const st = { enabled: true, keepUp: true, state: 'dead', sessionId: 's1' };
  const b = fakeBrain(st);
  const timers = [];
  const ka = createKeepAlive({ brain: b, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} });
  ka.onFrame({ frame: 'op.state', state: 'off' });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 30_000);
  st.keepUp = false;            // brain.stop() wrote it before the settle ran
  timers[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(b.calls.start.length, 0);
});

test('deaths are capped per hour, then one alert', async () => {
  const notes = [];
  let t = 0;
  const st = { enabled: true, keepUp: true, state: 'dead', sessionId: 's1' };
  const b = fakeBrain(st, { start: (p, s) => { s.state = 'idle'; s.selfCheckPassed = true; return { ok: true }; } });
  const ka = createKeepAlive({ brain: b, notify: (x) => notes.push(x), now: () => t, maxPerHour: 2, ...instant });
  for (let i = 0; i < 3; i++) { st.state = 'dead'; t += 60_000; await ka.resume('died'); }
  assert.equal(b.calls.start.length, 2);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /keeps dying/);
});
