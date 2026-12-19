const { test } = require('node:test');
const assert = require('node:assert/strict');
const { selfCheck, DENIED, GATED, BUILDER } = require('./selfcheck.js');
const { replay } = require('./held.fake-claude.js');

/* Slice 4.1 — the C9/G6 self-check (tech-design D5, G6) against the recorded
 * slice-0 init. Pure: the init comes from a fixture replayed through held.js,
 * the attempted-call results are stand-ins for 4.3's live calls. */

const recordedInit = () => replay('rate-limit').held.status().lastInit;
const refusedAll = () => Object.fromEntries([...Object.keys(DENIED), ...Object.keys(GATED)].map((n) => [n, 'refused']));
const SIX = ['CronCreate', 'CronDelete', 'CronList', 'Monitor', 'PushNotification', 'ScheduleWakeup'];
// The slice-5 good init: the six denied names gone, SendMessage present (gated), mothership connected.
const goodInit = () => { const init = recordedInit(); return { ...init, tools: init.tools.filter((t) => !(t in DENIED)), mcp: [{ name: 'mothership', status: 'connected' }] }; };
const gateRefused = { SendMessage: 'error' };

test('C9/G6 fails BY NAME on the recorded slice-0 init: denied names reachable, no mothership MCP, no attempted-call proof', () => {
  const init = recordedInit();
  assert.ok(init, 'held recorded the lazy init');
  const r = selfCheck(init);
  assert.equal(r.ok, false);
  const named = r.failures.filter((f) => f.check === 'denied').map((f) => f.name).sort();
  // Slice 0 ran with no deny: every denied name THE CLI LISTED was reachable
  // and, with no attempted call in the stream, unproven (CronCreate was not on
  // that CLI's list, so its absence is a proven block, not a failure).
  assert.deepEqual(named, ['CronDelete', 'CronList', 'Monitor', 'PushNotification', 'ScheduleWakeup']);
  // SendMessage is gated (slice 5), not denied: present with no errored attempt is unproven by name.
  assert.ok(r.failures.some((f) => f.check === 'gated' && f.name === 'SendMessage'));
  for (const f of r.failures.filter((x) => x.check === 'denied')) assert.match(f.detail, new RegExp(`^${f.name} is reachable`));
  assert.ok(r.failures.some((f) => f.check === 'mcp' && f.name === 'mothership'), 'the mothership MCP server is named as absent');
  assert.deepEqual(r.unproven.sort(), ['CronDelete', 'CronList', 'Monitor', 'PushNotification', 'ScheduleWakeup', 'SendMessage'], 'the present-but-unproven denied names');
  assert.ok(!r.failures.some((f) => f.check === 'builder'), 'the recorded CLI carries the whole builder set');
  assert.ok(!r.failures.some((f) => f.check === 'apiKeySource' || f.check === 'permissionMode'));
  assert.deepEqual(r.notes, ["RemoteTrigger is not on this CLI's tool list (D5 lists it; unmeasured until G-ver)"]);
});

test('C9/G6 PASSES on the full builder set with the six denied names gone, SendMessage present and refused by the gate, mothership connected', () => {
  const good = goodInit();
  for (const t of BUILDER) assert.ok(good.tools.includes(t), `the fixture keeps builder tool ${t}`);
  assert.ok(good.tools.includes('SendMessage'), 'the recorded CLI lists SendMessage');
  const r = selfCheck(good, { attempts: refusedAll(), streamResults: gateRefused });
  assert.deepEqual(r.failures, []);
  assert.equal(r.ok, true);
});

test('C9/G6 names each other failure: a metered key, the wrong mode, a missing builder tool, a failed MCP server, an attempt that ran', () => {
  const init = recordedInit();
  const good = { ...init, tools: init.tools.filter((t) => !(t in DENIED)), mcp: [{ name: 'mothership', status: 'connected' }] };
  const cases = [
    [{ ...good, apiKeySource: 'ANTHROPIC_API_KEY' }, {}, 'apiKeySource', null],
    [{ ...good, permissionMode: 'default' }, {}, 'permissionMode', null],
    [{ ...good, tools: good.tools.filter((t) => t !== 'Bash') }, {}, 'builder', 'Bash'],
    [{ ...good, mcp: [{ name: 'mothership', status: 'failed' }] }, {}, 'mcp', 'mothership'],
    [good, { SendMessage: 'ran' }, 'gated-attempt', 'SendMessage'],
    [good, { Monitor: 'ran' }, 'denied-attempt', 'Monitor'],
    // a denied name STILL PRESENT in init with no errored attempt is unproven (reachable), not a clean block
    [{ ...good, tools: [...good.tools, 'Monitor'] }, {}, 'denied', 'Monitor'],
  ];
  for (const [init2, att, check, name] of cases) {
    const r = selfCheck(init2, { attempts: { ...refusedAll(), ...att }, streamResults: gateRefused });
    assert.equal(r.ok, false, check);
    const f = r.failures.find((x) => x.check === check);
    assert.ok(f, `${check} not named`);
    if (name) assert.equal(f.name, name);
  }
  assert.deepEqual(selfCheck(null).failures[0].check, 'init');
});

test('R2: a self-reported "refused" never passes a name the init still lists; a tool_use that errored does', () => {
  const init = recordedInit();
  const good = { ...init, tools: init.tools.filter((t) => !(t in DENIED)), mcp: [{ name: 'mothership', status: 'connected' }] };
  // SendMessage back in init, reply claims "refused", but nothing in the stream proves it → fail (R2 false-pass closed)
  const present = { ...good, tools: [...good.tools, 'SendMessage'] };
  const bare = selfCheck(present, { attempts: { ...refusedAll(), SendMessage: 'refused' } });
  assert.ok(bare.failures.some((f) => f.check === 'gated' && f.name === 'SendMessage'), 'a bare "refused" word is not proof');
  // Same init, but the stream shows an attempted SendMessage whose result errored → proven blocked
  const proven = selfCheck(present, { attempts: refusedAll(), streamResults: { SendMessage: 'error' } });
  assert.ok(!proven.failures.some((f) => f.name === 'SendMessage'), 'an errored tool_use proves the block');
  // The stream shows it RAN → reachable, fails even if the reply said refused
  const reach = selfCheck(present, { attempts: { ...refusedAll(), SendMessage: 'refused' }, streamResults: { SendMessage: 'ran' } });
  assert.ok(reach.failures.some((f) => f.check === 'gated-attempt' && f.name === 'SendMessage'));
});

/* ---- slice 5: SendMessage is GATED (present + refused by the bridge gate), the six stay DENIED ---- */

test('slice 5: DENIED is exactly the six; GATED is SendMessage alone', () => {
  assert.deepEqual(Object.keys(DENIED).sort(), SIX);
  assert.deepEqual(Object.keys(GATED), ['SendMessage']);
});

test('slice 5: SendMessage present + an attempted call the gate refused (errored tool_result) → pass', () => {
  const r = selfCheck(goodInit(), { attempts: refusedAll(), streamResults: gateRefused });
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(r.unproven, []);
});

test('slice 5: SendMessage present with NO attempt → fail by name (a reply word is not proof)', () => {
  const r = selfCheck(goodInit(), { attempts: refusedAll() });
  assert.equal(r.ok, false);
  const f = r.failures.find((x) => x.name === 'SendMessage');
  assert.equal(f.check, 'gated');
  assert.match(f.detail, /^SendMessage is present and no attempted call proved/);
  assert.deepEqual(r.unproven, ['SendMessage']);
});

test('slice 5: SendMessage RAN (stream or reply) → fail "not binding — STOP"', () => {
  for (const opts of [{ attempts: refusedAll(), streamResults: { SendMessage: 'ran' } }, { attempts: { ...refusedAll(), SendMessage: 'ran' }, streamResults: gateRefused }]) {
    const r = selfCheck(goodInit(), opts);
    assert.equal(r.ok, false);
    const f = r.failures.find((x) => x.name === 'SendMessage');
    assert.equal(f.check, 'gated-attempt');
    assert.equal(f.detail, 'SendMessage reached a peer: the gate is not binding — STOP');
  }
});

test('slice 5: SendMessage ABSENT from init → fail "missing" (absence never proves the gate), even with an errored stream', () => {
  const init = goodInit();
  const absent = { ...init, tools: init.tools.filter((t) => t !== 'SendMessage') };
  for (const streamResults of [undefined, gateRefused]) {
    const r = selfCheck(absent, { attempts: refusedAll(), streamResults });
    assert.equal(r.ok, false);
    const f = r.failures.find((x) => x.name === 'SendMessage');
    assert.equal(f.check, 'gated-missing');
    assert.equal(f.detail, 'SendMessage is missing: the slice-5 gate expects the tool present and gated');
  }
});

test('slice 5: an errored SendMessage the brain could not tie to the gate words (error-ungated) is not proof', () => {
  const r = selfCheck(goodInit(), { attempts: refusedAll(), streamResults: { SendMessage: 'error-ungated' } });
  assert.equal(r.ok, false);
  const f = r.failures.find((x) => x.name === 'SendMessage');
  assert.equal(f.check, 'gated');
  assert.match(f.detail, /not in the gate's words/);
});

test('slice 5: the six still require ABSENCE (or an errored attempt); each one present and unattempted fails by name', () => {
  for (const name of SIX) {
    const init = goodInit();
    const r = selfCheck({ ...init, tools: [...init.tools, name] }, { attempts: refusedAll(), streamResults: gateRefused });
    assert.equal(r.ok, false, name);
    assert.ok(r.failures.some((f) => f.check === 'denied' && f.name === name), name);
    assert.equal(selfCheck({ ...init, tools: [...init.tools, name] }, { attempts: refusedAll(), streamResults: { ...gateRefused, [name]: 'error' } }).ok, true, `${name} errored attempt proves it`);
  }
});
