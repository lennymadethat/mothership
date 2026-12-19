// Slice 4.1 — the fake-claude rig (tech-design §3): replays the sanitized
// slice-0 stream-json fixtures (lib/operator/fixtures, README there) through a
// held.js instance. The child is an in-memory fake: stdin is an array, stdout
// an EventEmitter, kill() a counter, pid null. The clock and the timers are a
// fake scheduler driven by each row's recorded `t`, so every receipt time is
// the recorded millisecond, not wall time. Nothing spawns, nothing kills,
// nothing touches the network: no fixture pid (always null) and no fake pid
// can reach a real kill. Test-only; never required by bridge.js.

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { createHeld } = require('./held.js');

const FX = path.join(__dirname, 'fixtures');
const FIXTURES = ['rate-limit', 'warm-turn', 'resume-cold-first-turn', 'mid-turn-merge', 'interrupt', 'peer-started-turn', 'hold-notice'];

function load(name) {
  const rows = fs.readFileSync(path.join(FX, `${name}.jsonl`), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  return { meta: rows[0], rows: rows.slice(1) };
}
const textOf = (frame) => frame.message.content.map((b) => b.text).join('');

function fakeChild() {
  const c = new EventEmitter();
  c.pid = null;
  c.written = [];
  c.kills = 0;
  c.writeError = null;
  c.stdin = { write: (line, cb) => { c.written.push(line); if (cb) cb(c.writeError); return true; } };
  c.stdout = new EventEmitter();
  c.kill = () => { c.kills++; };
  return c;
}

/** A held instance on a fake clock + fake child. Records every frame with its time. */
function rig(opts = {}) {
  let now = 0;
  let tid = 0;
  const timers = [];
  const child = fakeChild();
  const frames = [];
  const held = createHeld({
    spawn: (a) => { child.spawnArgs = a; return child; },
    kill: (c) => c.kill(),
    now: () => now,
    setTimer: (fn, ms) => { const t = { id: ++tid, at: now + ms, fn }; timers.push(t); return t.id; },
    clearTimer: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    log: () => {},
    ...opts,
  });
  held.on('frame', (name, p) => frames.push({ ...p, frame: name, t: now }));
  const advance = (t) => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      if (!timers.length || timers[0].at > t) break;
      const x = timers.shift();
      now = x.at;
      x.fn();
    }
    if (t > now) now = t;
  };
  const out = (ev, { split = false } = {}) => {
    const line = `${JSON.stringify(ev)}\r\n`;
    if (!split) return child.stdout.emit('data', Buffer.from(line));
    const a = Math.floor(line.length / 3); const b = Math.floor((2 * line.length) / 3);
    child.stdout.emit('data', line.slice(0, a)); child.stdout.emit('data', line.slice(a, b)); child.stdout.emit('data', line.slice(b));
    return undefined;
  };
  return { held, child, frames, advance, out, get now() { return now; }, timers };
}

/** Replay a fixture's rows through a rig. Sends get saidId `said-<seq>`. */
function replay(name, { rows: override, start = {}, split = false, tail = 20_000, ...ropts } = {}) {
  const fx = load(name);
  const rows = override ? override(fx.rows.map((r) => JSON.parse(JSON.stringify(r)))) : fx.rows;
  const r = rig(ropts);
  const bySeq = new Map();
  const reqMap = new Map();
  const interrupts = [];
  const notes = [];
  const hasSpawn = rows.some((x) => x.dir === 'spawn');
  if (!hasSpawn) assert.equal(r.held.start(start).ok, true);
  for (const row of rows) {
    r.advance(row.t);
    if (row.dir === 'spawn') {
      assert.equal(row.pid, null, 'a fixture never carries a pid');
      assert.equal(r.held.start(start).ok, true);
    } else if (row.dir === 'in' && row.frame.type === 'user') {
      const before = r.child.written.length;
      r.held.write(`said-${row.seq}`, textOf(row.frame));
      assert.deepEqual(JSON.parse(r.child.written[before]), row.frame, 'held writes the exact stdin frame the feeder wrote');
      bySeq.set(row.seq, r.held.sends().at(-1).id);
    } else if (row.dir === 'in' && row.frame.type === 'control_request') {
      const before = r.child.written.length;
      const p = r.held.interrupt();
      const sent = JSON.parse(r.child.written[before]);
      assert.equal(sent.type, 'control_request');
      assert.equal(sent.request.subtype, 'interrupt');
      reqMap.set(row.frame.request_id, sent.request_id);
      p.then((res) => interrupts.push({ t: r.now, ...res }));
      interrupts.pending = p;
    } else if (row.dir === 'out') {
      const ev = row.ev;
      if (ev.type === 'control_response' && reqMap.has(ev.response.request_id)) ev.response.request_id = reqMap.get(ev.response.request_id);
      r.out(ev, { split });
    } else if (row.dir === 'note') {
      notes.push(row);
    }
  }
  const end = rows.at(-1).t;
  r.advance(end + tail);
  const send = (seq) => r.held.send(bySeq.get(seq));
  const named = (n) => r.frames.filter((f) => f.frame === n);
  const kind = (k) => r.frames.filter((f) => f.frame === 'op.event' && f.kind === k);
  return { ...r, fx, rows, bySeq, send, notes, interrupts, named, kind };
}

module.exports = { FX, FIXTURES, load, textOf, fakeChild, rig, replay };
