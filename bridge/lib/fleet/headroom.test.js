'use strict';
// Slice 6 — fleet.headroom. These stand for: the verdict names the ONE limit
// that binds and says it in a sentence; an unread meter is '?' and 'tight',
// never 0 and never 'go'; nothing here reads the real machine (every input is
// injected).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHeadroom, ageWords } = require('./headroom.js');

const NOW = Date.parse('2026-10-08T18:00:00Z');
const GB = 1e9;

function make({ ram = 60, totalGb = 64, cpu = 10, plantUp = true, meter = { pct5h: 20, pct7d: 40, resetsAt: NOW + 3600e3, checkedAt: NOW - 240e3 }, runs = 2, subOff = false, overviewError = null, plant } = {}) {
  const overview = (cb) => {
    if (overviewError) return cb({ error: overviewError });
    const total = totalGb * GB;
    cb({ ts: NOW - 5000, ram: { pct: ram, used: total * (ram / 100), total }, cpu, plant: plantUp == null ? undefined : { up: plantUp } });
  };
  return createHeadroom({
    overview,
    usage: { lastFor: (p) => (p === 'anthropic' ? meter : null) },
    runCount: () => runs,
    subswitch: { isOff: () => subOff },
    plant,
    now: () => NOW,
  });
}

test('go: every limit clear → verdict go, no binding, a sentence with the facts', async () => {
  const r = await make().verdict();
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.equal(r.reason, null);
  assert.equal(r.verdict, 'go');
  assert.equal(r.binding, null);
  assert.equal(r.ramPct, 60);
  assert.equal(r.freeGb, 25.6);
  assert.equal(r.pct5h, 20);
  assert.equal(r.pct7d, 40);
  assert.equal(r.readAgeS, 240);
  assert.equal(r.activeRuns, 2);
  assert.equal(r.plant, 'up');
  assert.match(r.sentence, /^Go: RAM 60% \(25\.6 GB free\), CPU 10%, Claude 5h 20% \/ 7d 40% \(read 4m ago\), 2 runs live, voice plant up\.$/);
});

test('tight: RAM ≥ 82 binds RAM and says it will work but not fast', async () => {
  const r = await make({ ram: 85 }).verdict();
  assert.equal(r.verdict, 'tight');
  assert.equal(r.binding, 'RAM');
  assert.equal(r.bindingValue, '85%');
  assert.match(r.sentence, /^Tight: memory is 85% full/);
});

test('tight: the 5-hour window ≥ 70 binds and carries its read age and reset clock', async () => {
  const r = await make({ meter: { pct5h: 72, pct7d: 10, resetsAt: NOW + 3600e3, checkedAt: NOW - 60e3 } }).verdict();
  assert.equal(r.verdict, 'tight');
  assert.equal(r.binding, '5-hour window');
  assert.equal(r.bindingAge, 'read 60s ago');
  assert.match(r.sentence, /5-hour window is at 72% \(read 60s ago, resets \d\d:\d\d\)/);
});

test('tight: six live runs bind as "active runs"', async () => {
  const r = await make({ runs: 6 }).verdict();
  assert.equal(r.verdict, 'tight');
  assert.equal(r.binding, 'active runs');
  assert.equal(r.bindingValue, '6');
});

test('tight: CPU ≥ 80 (overview.js\'s own busy line) binds as CPU', async () => {
  const r = await make({ cpu: 91 }).verdict();
  assert.equal(r.verdict, 'tight');
  assert.equal(r.binding, 'CPU');
});

test('stop: RAM ≥ 92 binds RAM', async () => {
  const r = await make({ ram: 93 }).verdict();
  assert.equal(r.verdict, 'stop');
  assert.equal(r.binding, 'RAM');
  assert.match(r.sentence, /^Stop: memory is 93% full .* Nothing new should start until that clears/);
});

test('stop: a window ≥ 85 binds, with the value and read age the spawn refusal quotes', async () => {
  const r = await make({ meter: { pct5h: 30, pct7d: 88, resetsAt: null, checkedAt: NOW - 120e3 } }).verdict();
  assert.equal(r.verdict, 'stop');
  assert.equal(r.binding, '7-day window');
  assert.equal(r.bindingValue, '88%');
  assert.equal(r.bindingAge, 'read 2m ago');
});

test('stop: the Claude subswitch off binds first, by name', async () => {
  const r = await make({ subOff: true, ram: 93 }).verdict();
  assert.equal(r.verdict, 'stop');
  assert.equal(r.binding, 'subswitch off');
  assert.ok(r.also.includes('RAM'), 'the other limit hit is still named in `also`');
});

test('the subswitch does not stop a Codex verdict', async () => {
  const h = createHeadroom({
    overview: (cb) => cb({ ts: NOW, ram: { pct: 50, used: 32 * GB, total: 64 * GB }, cpu: 5, plant: { up: true } }),
    usage: { lastFor: () => ({ pct5h: 10, pct7d: 10, checkedAt: NOW }) },
    runCount: () => 0, subswitch: { isOff: () => true }, now: () => NOW,
  });
  const r = await h.verdict({ provider: 'codex' });
  assert.equal(r.verdict, 'go');
  assert.match(r.sentence, /Codex 5h 10%/);
});

// Slice 9.0: Lenny's Codex plan has ONE weekly window (usage-check files it as
// pct7d and names it in `windows`). That is "no 5-hour window on this plan",
// never "meter unread" — and the week still binds at 70 / 85.
test('9.0: a Codex meter with one weekly window reads 5h none / 7d N%, is not "unread", and the week still binds', async () => {
  const codex = (meter) => createHeadroom({
    overview: (cb) => cb({ ts: NOW, ram: { pct: 50, used: 32 * GB, total: 64 * GB }, cpu: 5, plant: { up: true } }),
    usage: { lastFor: (p) => (p === 'codex' ? meter : null) },
    runCount: () => 0, subswitch: { isOff: () => false }, now: () => NOW,
  });
  const weekly = (pct) => ({ pct5h: null, pct7d: pct, resetsAt: null, checkedAt: NOW - 60e3, error: null, windows: [{ slot: 'primary', mins: 10080, pct, resetsAt: NOW + 4 * 86400e3 }] });
  const r = await codex(weekly(6)).verdict({ provider: 'codex' });
  assert.equal(r.verdict, 'go', r.sentence);
  assert.equal(r.pct5h, 'none', 'a window the plan does not have is "none", not "?"');
  assert.equal(r.pct7d, 6);
  assert.equal(r.binding, null);
  assert.match(r.sentence, /Codex 7d 6% \(read 60s ago; no 5-hour window on this plan\)/);
  assert.doesNotMatch(r.sentence, /5h \?|unread/);
  const tight = await codex(weekly(72)).verdict({ provider: 'codex' });
  assert.deepEqual([tight.verdict, tight.binding, tight.bindingValue], ['tight', '7-day window', '72%']);
  const stop = await codex(weekly(91)).verdict({ provider: 'codex' });
  assert.deepEqual([stop.verdict, stop.binding], ['stop', '7-day window']);
  // A failed read is still unread, windows or not; no window list at all is the old reading.
  const failed = await codex({ ...weekly(6), pct7d: null, error: 'codex app-server timed out' }).verdict({ provider: 'codex' });
  assert.deepEqual([failed.pct5h, failed.pct7d, failed.binding], ['?', '?', 'meter unread']);
  const legacy = await codex({ pct5h: null, pct7d: 6, checkedAt: NOW }).verdict({ provider: 'codex' });
  assert.deepEqual([legacy.pct5h, legacy.binding], ['?', 'meter unread']);
});

test('stop: the voice plant down binds as "voice plant down"', async () => {
  const r = await make({ plantUp: false }).verdict();
  assert.equal(r.verdict, 'stop');
  assert.equal(r.binding, 'voice plant down');
});

test('an injected plant reader wins over the overview copy', async () => {
  const r = await make({ plantUp: true, plant: async () => ({ up: false }) }).verdict();
  assert.equal(r.plant, 'down');
  assert.equal(r.verdict, 'stop');
});

test('a voice plant that did not answer in time, or answered garbage, is "?" and tight — never down, never a stop', async () => {
  for (const p of [{ up: false, unread: true, why: '/health did not answer in 2 s' }, { up: false, unread: true, why: 'its /health answer was not JSON' }]) {
    const h = createHeadroom({
      overview: (cb) => cb({ ts: NOW, ram: { pct: 50, used: 32 * GB, total: 64 * GB }, cpu: 5, plant: p }),
      usage: { lastFor: () => ({ pct5h: 10, pct7d: 10, checkedAt: NOW }) },
      runCount: () => 0, subswitch: { isOff: () => false }, now: () => NOW,
    });
    const r = await h.verdict();
    assert.equal(r.plant, '?', p.why);
    assert.equal(r.verdict, 'tight', p.why);
    assert.equal(r.binding, 'voice plant unread');
    assert.match(r.sentence, new RegExp(`voice plant \\(Workstation-Voice-Factory\\) is unread \\(${p.why.replace(/[()/]/g, '\\$&')}\\) — up or down is unknown, not down`));
    assert.match(r.sentence, /voice plant \?\.$/);
  }
  // An injected reader that errors is unread too; one that says up:false is down.
  const e = await make({ plant: async () => ({ error: 'ECONNRESET' }) }).verdict();
  assert.equal(e.plant, '?');
  assert.equal(e.binding, 'voice plant unread');
  assert.equal((await make({ plantUp: false }).verdict()).binding, 'voice plant down', 'a refused connection is still down');
});

test('unread meter: pct is "?" never 0, verdict tight with binding "meter unread", never go', async () => {
  const r = await make({ meter: null }).verdict();
  assert.equal(r.pct5h, '?');
  assert.equal(r.pct7d, '?');
  assert.equal(r.readAgeS, '?');
  assert.notEqual(r.pct5h, 0);
  assert.equal(r.verdict, 'tight');
  assert.equal(r.binding, 'meter unread');
  assert.match(r.sentence, /usage meter is unread — the window is unknown, not 0/);
  assert.match(r.sentence, /5h \? \/ 7d \? \(read never\)/);
});

test('a meter read that failed (pct null) is unread, not zero', async () => {
  const r = await make({ meter: { pct5h: null, pct7d: null, error: 'HTTP 401', checkedAt: NOW - 30e3 } }).verdict();
  assert.equal(r.pct5h, '?');
  assert.equal(r.verdict, 'tight');
  assert.equal(r.binding, 'meter unread');
});

test('a stop still beats an unread meter', async () => {
  const r = await make({ meter: null, ram: 95 }).verdict();
  assert.equal(r.verdict, 'stop');
  assert.equal(r.binding, 'RAM');
  assert.ok(r.also.includes('meter unread'));
});

test('a failed machine read leaves RAM/CPU "?" and is tight, never go', async () => {
  const r = await make({ overviewError: 'powershell timed out' }).verdict();
  assert.equal(r.ramPct, '?');
  assert.equal(r.freeGb, '?');
  assert.equal(r.cpuPct, '?');
  assert.equal(r.plant, '?');
  assert.equal(r.verdict, 'tight');
  assert.equal(r.binding, 'machine unread');
  assert.match(r.sentence, /powershell timed out/);
});

test('a run counter that throws is "?" runs, not 0', async () => {
  const h = createHeadroom({
    overview: (cb) => cb({ ts: NOW, ram: { pct: 50, used: 32 * GB, total: 64 * GB }, cpu: 5, plant: { up: true } }),
    usage: { lastFor: () => ({ pct5h: 10, pct7d: 10, checkedAt: NOW }) },
    runCount: () => { throw new Error('boom'); }, subswitch: { isOff: () => false }, now: () => NOW,
  });
  const r = await h.verdict();
  assert.equal(r.activeRuns, '?');
  assert.match(r.sentence, /\? runs live/);
});

test('a promise-returning overview works the same as a callback one', async () => {
  const h = createHeadroom({
    overview: async () => ({ ts: NOW, ram: { pct: 83, used: 53 * GB, total: 64 * GB }, cpu: 5, plant: { up: true } }),
    usage: { lastFor: () => ({ pct5h: 10, pct7d: 10, checkedAt: NOW }) },
    runCount: () => 0, subswitch: { isOff: () => false }, now: () => NOW,
  });
  const r = await h.verdict();
  assert.equal(r.verdict, 'tight');
  assert.equal(r.binding, 'RAM');
});

test('ageWords: seconds, minutes, hours, never', () => {
  assert.equal(ageWords(35), '35s ago');
  assert.equal(ageWords(240), '4m ago');
  assert.equal(ageWords(7200), '2h ago');
  assert.equal(ageWords('?'), 'never');
});

test('headroom refreshes before reading, returns errors, and preserves native window resets',async()=>{
  let meter=null,reads=0;
  const r=createHeadroom({overview:cb=>cb({ts:NOW,ram:{pct:10,total:64e9,used:6e9},cpu:1,plant:{up:true}}),
    refreshUsage:async p=>{assert.equal(p,'grok');reads++;meter={pct7d:13,checkedAt:NOW,source:'grok-native-billing',windowsComplete:false,windows:[{mins:10080,pct:13,resetsAt:NOW+1000}]};},
    usage:{lastFor:()=>meter},runCount:()=>0,now:()=>NOW});
  const out=await r.verdict({provider:'grok'});assert.equal(reads,1);assert.equal(out.pct5h,'?');assert.equal(out.pct7d,13);assert.equal(out.verdict,'tight');assert.equal(out.windows[0].resetsAt,NOW+1000);
});
test('old Muse observations and failed meter reads cannot yield go',async()=>{
  for(const meter of [{pct5h:0,pct7d:0,checkedAt:NOW,observedAt:NOW-700000},{pct5h:0,pct7d:0,checkedAt:NOW,error:'bad reader'}]) {
    const out=await make({meter}).verdict();assert.equal(out.verdict,'tight');assert.equal(out.binding,'meter unread');assert.ok(out.error);
  }
});
