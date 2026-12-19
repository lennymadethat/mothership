'use strict';
// CARL keep-alive (2026-10-23). Lenny, after CARL sat off from 03:19 to 08:55
// because the watchdog recycled a stalled bridge: "carl is offline, why? n how
// can we prevent this in the future" -> "yes".
//
// Before this, CARL never came back by himself: op.start was Lenny's tap only,
// so every bridge restart (watchdog recycle, 04:00 recycle, Update tap) and
// every crash left him off until Lenny opened the desk.
//
// The rule now: CARL is brought back when he went down WITHOUT Lenny asking.
// brain.js keeps `keepUp` in state.json: true after any successful start,
// false after op.stop from the desk and after a failed self-check. So:
//   - Lenny's Stop          -> keepUp false -> he stays off (as before)
//   - failed self-check     -> keepUp false -> he stays off (as before)
//   - bridge restart / crash with keepUp true -> resume the same conversation,
//     run the self-check only when the carried one no longer matches.
// A few tries spaced out (a stalled machine needs minutes), then ONE alert to
// the phone and Telegram naming why, with a link to his chat. Never a loop:
// at most MAX_TRIES per outage and MAX_PER_HOUR restarts after deaths.
//
// Pure: brain / notify / timers / now / newId are injected.

const NEEDS_START = new Set(['off', 'dead']);
const RETRY_MS = [0, 60_000, 5 * 60_000, 15 * 60_000];   // first try, then 1, 5, 15 min
const VERDICT_WAIT_MS = 4 * 60_000;
const DEATH_SETTLE_MS = 30_000;                         // a death is re-read after this, never acted on at once
const MAX_PER_HOUR = 3;
const SC_REFUSAL = /has not passed the self-check/;

function createKeepAlive(d = {}) {
  const deps = {
    log: () => {},
    notify: () => {},
    now: () => Date.now(),
    newId: () => require('crypto').randomUUID(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t),
    retryMs: RETRY_MS,
    verdictWaitMs: VERDICT_WAIT_MS,
    deathSettleMs: DEATH_SETTLE_MS,
    maxPerHour: MAX_PER_HOUR,
    ...d,
  };
  const brain = deps.brain;
  let running = null;            // the in-flight outage handling (one at a time)
  let timer = null;
  let stopped = false;
  const restarts = [];           // timestamps of restarts after a death (rate cap)
  const verdictWaiters = new Set();

  const say = (line) => { try { deps.log(`[keepalive] ${line}`); } catch { /* ignore */ } };
  const status = () => { try { return brain.status(); } catch (e) { return { error: e.message }; } };

  function onFrame(f) {
    if (!f || typeof f !== 'object' || stopped) return;
    if (f.frame === 'op.event' && f.kind === 'selfcheck') {
      for (const w of [...verdictWaiters]) w(f.verdict || null);
      return;
    }
    if (f.frame === 'op.state' && (f.state === 'dead' || f.state === 'off')) {
      // Re-read after a settle: a renew, a helm change or Lenny's Stop all
      // pass through here and must not look like a death.
      schedule(deps.deathSettleMs, 'died');
    }
  }

  function schedule(ms, why) {
    if (stopped || running || timer) return;
    timer = deps.setTimeout(() => { timer = null; resume(why).catch((e) => say(`threw: ${e.message}`)); }, ms);
  }

  function waitVerdict(ms) {
    let fn = null; let t = null;
    const promise = new Promise((resolve) => {
      fn = (v) => { deps.clearTimeout(t); verdictWaiters.delete(fn); resolve(v ? { verdict: v } : { reason: 'no verdict in the frame' }); };
      verdictWaiters.add(fn);
      t = deps.setTimeout(() => { verdictWaiters.delete(fn); resolve({ reason: `no self-check verdict within ${Math.round(ms / 60_000)} min` }); }, ms);
    });
    return { promise, cancel: () => { deps.clearTimeout(t); verdictWaiters.delete(fn); } };
  }

  // One attempt. -> {ok, done?, reason}
  async function attempt() {
    const st = status();
    if (st.error) return { ok: false, reason: `status unreadable: ${st.error}` };
    if (!st.enabled) return { ok: true, done: true, reason: 'CARL is OFF in config' };
    if (!st.keepUp) return { ok: true, done: true, reason: 'he was stopped from the desk (or never started) — staying off' };
    if (!NEEDS_START.has(st.state)) return { ok: true, done: true, reason: `already ${st.state}` };
    const r = await brain.start({ resume: !!st.sessionId, caller: 'bridge' });
    if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || 'start refused with no reason' };
    const after = status();
    if (after.selfCheckPassed) return { ok: true, done: true, reason: 'back, self-check carried over (no turn spent)' };
    const w = waitVerdict(deps.verdictWaitMs);
    const sc = await brain.say({ selfCheck: true, clientMsgId: `check-keepalive-${deps.newId()}`, caller: 'bridge' });
    if (!sc || !sc.ok) {
      w.cancel();
      if (sc && SC_REFUSAL.test(String(sc.reason || ''))) return { ok: false, reason: sc.reason };
      return { ok: false, reason: `self-check did not go in: ${(sc && sc.reason) || 'no reason'}` };
    }
    const v = await w.promise;
    if (!v.verdict) return { ok: false, reason: v.reason };
    if (v.verdict.ok !== true) {
      // The brain stopped him and wrote keepUp:false — never retried.
      const f = Array.isArray(v.verdict.failures) ? v.verdict.failures.length : 0;
      return { ok: false, final: true, reason: `he failed his self-check (${f} failure${f === 1 ? '' : 's'}) and was stopped` };
    }
    return { ok: true, done: true, reason: 'back, self-check passed' };
  }

  async function resume(why = 'boot') {
    if (stopped || running) return running;
    if (why === 'died') {
      const st = status();
      if (!st.keepUp || !NEEDS_START.has(st.state)) return { ok: true, reason: 'not a death to act on' };
      const hourAgo = deps.now() - 3_600_000;
      while (restarts.length && restarts[0] < hourAgo) restarts.shift();
      if (restarts.length >= deps.maxPerHour) {
        say(`CARL died again; ${restarts.length} restarts in the last hour — not trying again this hour`);
        alert(`CARL keeps dying (${restarts.length + 1} times within an hour), so the bridge stopped bringing him back. Open his chat to start him.`);
        return { ok: false, reason: 'rate cap' };
      }
      restarts.push(deps.now());
    }
    running = (async () => {
      let last = null;
      for (let i = 0; i < deps.retryMs.length; i++) {
        if (stopped) return { ok: false, reason: 'keep-alive stopped' };
        if (deps.retryMs[i]) await new Promise((res) => deps.setTimeout(res, deps.retryMs[i]));
        if (stopped) return { ok: false, reason: 'keep-alive stopped' };
        let r;
        try { r = await attempt(); } catch (e) { r = { ok: false, reason: e.message }; }
        if (r.ok) { say(`${why}: ${r.reason}${i ? ` (try ${i + 1})` : ''}`); return r; }
        last = r;
        say(`${why}: try ${i + 1}/${deps.retryMs.length} failed: ${r.reason}`);
        if (r.final) break;
      }
      alert(`CARL went down (${why === 'boot' ? 'the bridge restarted' : 'his process ended'}) and didn't come back by himself: ${last ? last.reason : 'unknown'}. Open his chat to bring him back.`);
      return { ok: false, reason: last ? last.reason : 'unknown' };
    })();
    try { return await running; } finally { running = null; }
  }

  function alert(text) {
    try { deps.notify(text); } catch (e) { say(`alert not sent: ${e.message}`); }
  }

  function stop() {
    stopped = true;
    if (timer) { deps.clearTimeout(timer); timer = null; }
    for (const w of [...verdictWaiters]) w(null);
  }

  return { resume, onFrame, stop, _attempt: attempt };
}

module.exports = { createKeepAlive, RETRY_MS };
