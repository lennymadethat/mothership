'use strict';
// Slice 6 — fleet.headroom: is there room to start one more worker, and if
// not, WHICH limit binds? A verdict, never a cap (plan §5: a fixed worker cap
// was rejected, T24). The verdict names the one limit that binds and says it in
// a sentence Lenny can read on the phone.
//
// Inputs, every one injected (nothing here reads the machine by itself):
//   overview   lib/overview.js overview(cb, opts) → {ts, ram:{pct,used,total}, cpu, plant}
//              (cb-style or a promise). RAM thresholds are overview.js's own:
//              82 tight, 92 critical (buildVerdict).
//   usage      lib/usage-check.js — lastFor(provider) → {pct5h, pct7d, resetsAt, checkedAt, error}
//   runCount   () → number (lib/run-count.js countActiveRuns over the bridge's keys)
//   subswitch  lib/claude-sub-switch.js — isOff()
//   plant      optional: (cb) | async () → {up} | {unread, why} | {error}. When
//              absent, overview's plant is used ({up:false, unread:true} when
//              /health timed out or answered garbage — lib/overview.js).
//   now        () → ms
//
// Rules (the agreed slice-6 interface):
//   stop   RAM ≥ 92, or a usage window ≥ 85, or the Claude subswitch is off,
//          or the voice plant is down (it refused the connection, or said
//          it is not ok)
//   tight  RAM ≥ 82, or a window ≥ 70, or ≥ 6 runs live, or CPU ≥ 80
//          (overview.js's own "busy" line), or the meter is unread, or the
//          voice plant is unread (a slow or garbled /health is '?', never down)
//   go     none of the above
// A meter that was never read is '?' — never 0, never 'go'. A number the
// answer did not carry is '?'.
// Slice 9.0: a window the PLAN does not have is 'none', never '?': when the
// meter was read and named its windows (usage-check's `windows`, Codex) and
// none of them is a 5-hour (≤ 300 min) or a 7-day (≥ 10080 min) window, that
// figure is absent by design (Lenny's Codex plan has one weekly window) — it
// is not "unread", and it does not hold the verdict at tight.

const RAM_TIGHT = 82;
const RAM_STOP = 92;
const WIN_TIGHT = 70;
const WIN_STOP = 85;
const RUNS_TIGHT = 6;
const CPU_TIGHT = 80;

const UNKNOWN = '?';
const NONE = 'none';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const known = (v) => v !== UNKNOWN && v !== NONE && v != null;

// 9.0: does the meter's own window list say the plan has no window of this kind?
// Only a read meter (no error) that names its windows can say so.
function planLacks(meter, kind) {
  if (!meter || meter.error || meter.windowsComplete === false || !Array.isArray(meter.windows) || !meter.windows.length) return false;
  const is = (w) => {
    const mins = w && num(w.mins);
    if (mins == null) return kind === (w && w.slot === 'primary' ? '5h' : '7d');
    return kind === '5h' ? mins <= 300 : mins >= 10080;
  };
  return !meter.windows.some(is);
}

// "4m ago", "35s ago", "2h ago" — or "never" when there is no read.
function ageWords(s) {
  if (!known(s)) return 'never';
  if (s < 90) return `${Math.max(0, Math.round(s))}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

function clock(ms) {
  if (!num(ms)) return null;
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Call a cb-style or promise-returning reader; always resolve, never throw.
function callReader(fn, ...args) {
  return new Promise((resolve) => {
    if (typeof fn !== 'function') return resolve({ error: 'not wired' });
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const r = fn(...args, done);
      if (r && typeof r.then === 'function') r.then(done, (e) => done({ error: e && e.message ? e.message : String(e) }));
    } catch (e) { done({ error: e && e.message ? e.message : String(e) }); }
  });
}

const PROVIDER_WORDS = { anthropic: 'Claude', codex: 'Codex' };

function createHeadroom({ overview, usage, refreshUsage, runCount, subswitch, plant, now = Date.now } = {}) {
  async function readMachine() {
    // overview(cb, opts): the reader's signature puts the callback FIRST.
    if (typeof overview !== 'function') return { error: 'overview not wired' };
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v || { error: 'overview returned nothing' }); } };
      try {
        const r = overview(done, {});
        if (r && typeof r.then === 'function') r.then(done, (e) => done({ error: e && e.message ? e.message : String(e) }));
      } catch (e) { done({ error: e && e.message ? e.message : String(e) }); }
    });
  }

  async function verdict({ provider = 'anthropic' } = {}) {
    let refreshError = null;
    try { if (typeof refreshUsage === 'function') await refreshUsage(provider); } catch { refreshError = 'Quota refresh failed'; }
    const t = now();
    const m = await readMachine();
    const machineOk = m && !m.error && m.ram;

    const ramPct = machineOk && num(m.ram.pct) != null ? Math.round(m.ram.pct) : UNKNOWN;
    const freeGb = machineOk && num(m.ram.total) != null && num(m.ram.used) != null
      ? Math.round(((m.ram.total - m.ram.used) / 1e9) * 10) / 10 : UNKNOWN;
    const cpuPct = machineOk && num(m.cpu) != null ? Math.round(m.cpu) : UNKNOWN;
    const machineAgeS = machineOk && num(m.ts) != null ? Math.max(0, Math.round((t - m.ts) / 1000)) : UNKNOWN;

    // up / down / '?'. Only a plant that answered (or refused the connection)
    // is down; a timeout or a garbled answer is unread.
    let plantState = UNKNOWN;
    let plantWhy = null;
    const readPlant = (p) => {
      if (!p || p.error || p.unread === true || typeof p.up !== 'boolean') {
        plantWhy = (p && (p.why || p.error)) || 'no answer';
        return UNKNOWN;
      }
      return p.up ? 'up' : 'down';
    };
    if (typeof plant === 'function') plantState = readPlant(await callReader(plant));
    else if (machineOk && m.plant) plantState = readPlant(m.plant);
    else if (machineOk) plantWhy = 'the machine read carried no plant';
    else plantWhy = 'the machine read failed';

    let meter = null;
    try { meter = usage && typeof usage.lastFor === 'function' ? usage.lastFor(provider) : null; } catch { meter = null; }
    const pct5h = meter && num(meter.pct5h) != null ? Math.round(meter.pct5h) : (planLacks(meter, '5h') ? NONE : UNKNOWN);
    const pct7d = meter && num(meter.pct7d) != null ? Math.round(meter.pct7d) : (planLacks(meter, '7d') ? NONE : UNKNOWN);
    const resetsAt = meter && num(meter.resetsAt) != null ? meter.resetsAt : null;
    const observedAt = meter && ('observedAt' in meter ? meter.observedAt : meter.checkedAt);
    const readAgeS = meter && num(observedAt) != null ? Math.max(0, Math.round((t - observedAt) / 1000)) : UNKNOWN;
    const meterStale = known(readAgeS) && readAgeS > 600;
    const meterUnread = !!refreshError || !!meter?.error || meterStale || (!known(pct5h) && pct5h !== NONE) || (!known(pct7d) && pct7d !== NONE) || (pct5h === NONE && pct7d === NONE);

    let activeRuns = UNKNOWN;
    try {
      const n = typeof runCount === 'function' ? runCount() : null;
      if (num(n) != null) activeRuns = n;
    } catch { activeRuns = UNKNOWN; }

    let subOff = null;
    try { subOff = subswitch && typeof subswitch.isOff === 'function' ? !!subswitch.isOff() : null; } catch { subOff = null; }

    const who = PROVIDER_WORDS[provider] || provider;
    const meterAge = `read ${ageWords(readAgeS)}`;
    const machineAge = `read ${ageWords(machineAgeS)}`;
    const resetWords = resetsAt ? `, resets ${clock(resetsAt)}` : '';

    // Every limit that is hit, most severe first. The first one binds.
    const stops = [];
    const tights = [];
    if (provider === 'anthropic' && subOff === true) {
      stops.push({ binding: 'subswitch off', value: 'on', age: 'read now', words: 'the Claude subscription switch is OFF — no Claude worker can start' });
    }
    if (known(ramPct) && ramPct >= RAM_STOP) {
      stops.push({ binding: 'RAM', value: `${ramPct}%`, age: machineAge, words: `memory is ${ramPct}% full (${freeGb} GB free) — a new worker will crawl or fail` });
    }
    if (known(pct5h) && pct5h >= WIN_STOP) {
      stops.push({ binding: '5-hour window', value: `${pct5h}%`, age: meterAge, words: `the ${who} 5-hour window is at ${pct5h}% (${meterAge}${resetWords})` });
    }
    if (known(pct7d) && pct7d >= WIN_STOP) {
      stops.push({ binding: '7-day window', value: `${pct7d}%`, age: meterAge, words: `the ${who} 7-day window is at ${pct7d}% (${meterAge}${resetWords})` });
    }
    if (plantState === 'down') {
      stops.push({ binding: 'voice plant down', value: 'down', age: machineAge, words: 'the voice plant (Workstation-Voice-Factory) is not answering' });
    }
    if (!machineOk) {
      tights.push({ binding: 'machine unread', value: UNKNOWN, age: 'never', words: `the machine read failed (${(m && m.error) || 'no answer'}) — RAM and CPU are unknown` });
    }
    if (known(ramPct) && ramPct >= RAM_TIGHT && ramPct < RAM_STOP) {
      tights.push({ binding: 'RAM', value: `${ramPct}%`, age: machineAge, words: `memory is ${ramPct}% full (${freeGb} GB free) — it will work, but not fast` });
    }
    if (known(pct5h) && pct5h >= WIN_TIGHT && pct5h < WIN_STOP) {
      tights.push({ binding: '5-hour window', value: `${pct5h}%`, age: meterAge, words: `the ${who} 5-hour window is at ${pct5h}% (${meterAge}${resetWords})` });
    }
    if (known(pct7d) && pct7d >= WIN_TIGHT && pct7d < WIN_STOP) {
      tights.push({ binding: '7-day window', value: `${pct7d}%`, age: meterAge, words: `the ${who} 7-day window is at ${pct7d}% (${meterAge}${resetWords})` });
    }
    if (meterUnread) {
      tights.push({ binding: 'meter unread', value: UNKNOWN, age: meterAge, words: `the ${who} usage meter is unread — the window is unknown, not 0` });
    }
    if (!known(plantState)) {
      tights.push({ binding: 'voice plant unread', value: UNKNOWN, age: machineAge, words: `the voice plant (Workstation-Voice-Factory) is unread (${plantWhy}) — up or down is unknown, not down` });
    }
    if (known(activeRuns) && activeRuns >= RUNS_TIGHT) {
      tights.push({ binding: 'active runs', value: String(activeRuns), age: 'read now', words: `${activeRuns} runs are live on this bridge` });
    }
    if (known(cpuPct) && cpuPct >= CPU_TIGHT) {
      tights.push({ binding: 'CPU', value: `${cpuPct}%`, age: machineAge, words: `CPU is at ${cpuPct}% — something heavy is already running` });
    }

    let v = 'go';
    let bind = null;
    if (stops.length) { v = 'stop'; bind = stops[0]; } else if (tights.length) { v = 'tight'; bind = tights[0]; }

    // 9.0: a window the plan does not have is left out and said once.
    const winFact = (label, v) => (v === NONE ? null : `${label} ${known(v) ? `${v}%` : '?'}`);
    const lacks = [pct5h === NONE ? 'no 5-hour window' : null, pct7d === NONE ? 'no 7-day window' : null].filter(Boolean);
    const facts = [
      `RAM ${known(ramPct) ? `${ramPct}%` : '?'} (${known(freeGb) ? `${freeGb} GB free` : '? GB free'})`,
      `CPU ${known(cpuPct) ? `${cpuPct}%` : '?'}`,
      `${who} ${[winFact('5h', pct5h), winFact('7d', pct7d)].filter(Boolean).join(' / ') || 'no window'} (${meterAge}${lacks.length ? `; ${lacks.join(', ')} on this plan` : ''})`,
      `${known(activeRuns) ? activeRuns : '?'} runs live`,
      `voice plant ${plantState}`,
    ].join(', ');
    let sentence;
    if (v === 'go') sentence = `Go: ${facts}.`;
    else if (v === 'tight') sentence = `Tight: ${bind.words}. It can start; ${facts}.`;
    else sentence = `Stop: ${bind.words}. Nothing new should start until that clears; ${facts}.`;
    const also = [...stops, ...tights].slice(1).map((x) => x.binding);

    return {
      ok: true, status: 'done', reason: null,
      provider,
      ramPct, freeGb, cpuPct, plant: plantState,
      pct5h, pct7d, resetsAt, readAgeS,
      source: meter?.source || 'unread', error: refreshError || meter?.error || (meterStale ? 'Quota observation is stale' : null), windows: meter?.windows || null, checkedAt: meter?.checkedAt || null,
      activeRuns,
      verdict: v,
      binding: bind ? bind.binding : null,
      bindingValue: bind ? bind.value : null,
      bindingAge: bind ? bind.age : null,
      also,
      sentence,
      asOf: t,
    };
  }

  return { verdict };
}

module.exports = { createHeadroom, ageWords, RAM_TIGHT, RAM_STOP, WIN_TIGHT, WIN_STOP, RUNS_TIGHT, CPU_TIGHT };
