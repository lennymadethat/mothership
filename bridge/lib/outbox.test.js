// H3 (slice 6): frames sent while the hub socket is closed are kept in a
// bounded ring (default 500) and flushed in order on reconnect; notify, done,
// agent.session.done and carl.ask replies (`res`) survive a drop; the ring
// never exceeds its cap.
//
// Red on the old code: bridge.js send() was
//   if (ws && ws.readyState === WebSocket.OPEN) { try { ws.send(...) } catch {} }
// — a frame sent while closed was simply gone. The "old send" shim below is
// that exact rule; the drop test proves it loses the done, and the source
// assertion rejects a send() that does not route through the outbox.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createOutbox, isCritical, DEFAULT_CAP } = require('./outbox');

function sock() {
  const s = { open: true, wire: [], failNext: 0 };
  s.isOpen = () => s.open;
  s.write = (data) => {
    if (!s.open) throw new Error('not open');
    if (s.failNext > 0) { s.failNext--; throw new Error('write failed'); }
    s.wire.push(JSON.parse(data));
  };
  return s;
}

const done = (key) => ({ type: 'claude.event', key, ev: { kind: 'done', ok: true, text: 'finished' } });
const delta = (i) => ({ type: 'claude.event', key: 'k', ev: { kind: 'delta', text: `t${i}` } });

test('H3: default cap is 500', () => {
  assert.equal(DEFAULT_CAP, 500);
  const s = sock();
  assert.equal(createOutbox({ isOpen: s.isOpen, write: s.write }).cap, 500);
});

test('H3: open socket → straight through, nothing kept', () => {
  const s = sock();
  const ob = createOutbox({ isOpen: s.isOpen, write: s.write });
  assert.equal(ob.send({ type: 'hello' }), 'sent');
  assert.equal(ob.send(done('a')), 'sent');
  assert.equal(ob.size(), 0);
  assert.deepEqual(s.wire.map((f) => f.type), ['hello', 'claude.event']);
});

test('H3: a drop keeps notify / done / agent.session.done / carl.ask res and flushes them in order', () => {
  const s = sock();
  const ob = createOutbox({ isOpen: s.isOpen, write: s.write });
  s.open = false;
  const frames = [
    delta(1),
    done('session-a'),
    { type: 'notify', title: 'x', body: 'y' },
    { type: 'agent.session.done', key: 'agents:vera', runId: 'r1', status: 'done' },
    { type: 'res', id: 'carl-1', clientId: 'c', text: 'carl answer' },
    { type: 'sessions', sessions: [] },
  ];
  for (const f of frames) assert.equal(ob.send(f), 'queued');
  assert.equal(s.wire.length, 0, 'nothing written while closed');
  assert.equal(ob.size(), frames.length);
  s.open = true;
  assert.equal(ob.flush(), frames.length);
  assert.deepEqual(s.wire, frames, 'every frame, in the order it was sent');
  assert.equal(ob.size(), 0);

  // The OLD send() rule on the same sequence: everything sent while closed is lost.
  const oldWire = [];
  let oldOpen = false;
  const oldSend = (obj) => { if (oldOpen) oldWire.push(obj); };
  for (const f of frames) oldSend(f);
  oldOpen = true;
  assert.equal(oldWire.length, 0, 'old code dropped the done/notify/res (the bug H3 fixes)');
});

test('H3: the ring never exceeds its cap; non-critical frames are evicted oldest-first', () => {
  const s = sock();
  const ob = createOutbox({ isOpen: s.isOpen, write: s.write });
  s.open = false;
  for (let i = 0; i < 1200; i++) {
    ob.send(delta(i));
    assert.ok(ob.size() <= 500, `size ${ob.size()} after ${i + 1} sends`);
  }
  assert.equal(ob.size(), 500);
  const kept = ob.peek();
  assert.equal(kept[0].ev.text, 't700');
  assert.equal(kept[499].ev.text, 't1199');
  assert.equal(ob.stats().evicted, 700);
});

test('H3: critical frames survive a flood that overflows the ring', () => {
  const s = sock();
  const ob = createOutbox({ isOpen: s.isOpen, write: s.write, cap: 50 });
  s.open = false;
  const crit = [
    done('a'),
    { type: 'notify', title: 'n' },
    { type: 'agent.session.done', key: 'agents:x', runId: 'r' },
    { type: 'res', id: 'carl-7', text: 'ok' },
  ];
  ob.send(delta(-1));
  ob.send(crit[0]);
  for (let i = 0; i < 100; i++) ob.send(delta(i));
  ob.send(crit[1]);
  for (let i = 100; i < 300; i++) ob.send(delta(i));
  ob.send(crit[2]);
  ob.send(crit[3]);
  for (let i = 300; i < 400; i++) ob.send(delta(i));
  assert.equal(ob.size(), 50);
  s.open = true;
  ob.flush();
  const got = s.wire.filter(isCritical);
  assert.deepEqual(got, crit, 'all four critical frames kept, in order');
  // Relative order of everything flushed is the send order.
  const idx = (f) => s.wire.indexOf(f);
  assert.ok(s.wire.findIndex((f) => f.type === 'notify') < s.wire.findIndex((f) => f.type === 'agent.session.done'));
  assert.equal(idx(s.wire[s.wire.length - 1]), s.wire.length - 1);
  assert.equal(s.wire[s.wire.length - 1].ev.text, 't399');
});

test('H3: a ring made only of critical frames still holds at the cap (oldest critical goes)', () => {
  const s = sock();
  const ob = createOutbox({ isOpen: s.isOpen, write: s.write, cap: 10 });
  s.open = false;
  for (let i = 0; i < 25; i++) ob.send({ type: 'notify', title: `n${i}` });
  assert.equal(ob.size(), 10);
  assert.deepEqual(ob.peek().map((f) => f.title), Array.from({ length: 10 }, (_, i) => `n${i + 15}`));
});

test('H3: while older frames wait, a new frame queues BEHIND them (order kept)', () => {
  const s = sock();
  const ob = createOutbox({ isOpen: s.isOpen, write: s.write });
  s.open = false;
  ob.send(delta(1));
  ob.send(delta(2));
  s.open = true; // reopened, but flush() not called yet
  ob.send(done('a'));
  assert.deepEqual(s.wire.map((f) => f.ev.kind + (f.ev.text || '')), ['deltat1', 'deltat2', 'donefinished']);
  assert.equal(ob.size(), 0);
});

test('H3: a failed write mid-flush keeps that frame at the head; nothing lost or reordered', () => {
  const s = sock();
  // first write goes through, second throws
  let n = 0;
  const realWrite = s.write;
  const ob2 = createOutbox({ isOpen: s.isOpen, write: (d) => { if (++n === 2) throw new Error('x'); realWrite(d); } });
  s.open = false;
  for (let i = 0; i < 5; i++) ob2.send(delta(i));
  s.open = true;
  assert.equal(ob2.flush(), 1);
  assert.equal(ob2.size(), 4);
  assert.equal(ob2.flush(), 4);
  assert.deepEqual(s.wire.map((f) => f.ev.text), ['t0', 't1', 't2', 't3', 't4']);
});

test('H3: frames are frozen at send time; the ping heartbeat is not kept while closed', () => {
  const s = sock();
  const ob = createOutbox({ isOpen: s.isOpen, write: s.write });
  s.open = false;
  const f = done('a');
  ob.send(f);
  f.ev.text = 'mutated later';
  assert.equal(ob.send({ type: 'ping', stats: {} }), 'dropped');
  s.open = true;
  ob.flush();
  assert.equal(s.wire.length, 1);
  assert.equal(s.wire[0].ev.text, 'finished');
});

test('H3: source — bridge.js send() routes every frame through the outbox; hello flushes it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  const m = /function send\(obj\) \{([\s\S]*?)\n\}/.exec(src);
  assert.ok(m, 'send() found');
  assert.ok(/outbox\.send\(obj\)/.test(m[1]), 'send() uses outbox.send');
  assert.equal(/ws\.send\(/.test(m[1]), false, 'send() no longer writes the socket directly');
  assert.equal((src.match(/\bws\.send\(/g) || []).length, 1, 'the only ws.send is the outbox writer');
  assert.ok(/function wsWrite\(data\) \{ ws\.send\(data\); \}/.test(src));
  assert.ok(/ws\.on\('open'[\s\S]{0,600}outbox\.flush\(\)/.test(src), 'reconnect flushes the ring');
});

test('Fieldagent\'s tab: a turn start and his reply are critical frames; his streaming deltas and tool chips are not', () => {
  assert.equal(isCritical({ type: 'fieldagent.event', kind: 'done' }), true);
  assert.equal(isCritical({ type: 'fieldagent.event', kind: 'start' }), true);
  assert.equal(isCritical({ type: 'fieldagent.event', kind: 'delta' }), false);
  assert.equal(isCritical({ type: 'fieldagent.event', kind: 'tool' }), false);
});
