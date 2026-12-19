'use strict';
// CARL's close and card_model (2026-10-22). Every side effect is a fake: the
// cards, the native closer, the desk verifier and the kill are injected.
// Nothing here archives a real card, signals a process or spawns claude. The
// action log and the ownership ledger are the real files on a temp folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOperatorCloser, SKIP_WRAP_RE } = require('./operator-close.js');
const { createCarlWorkers, idOf } = require('./carl-workers.js');
const { createSpawner } = require('./spawn.js');
const { createOplog } = require('../operator/oplog.js');
const verbs = require('../operator/verbs.js');

const NOW = 1_760_000_000_000;
const MIN = 60_000;
const SID = 'bbbb2222-3333-4444-5555-666677778888';

function rig(o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opclose-test-'));
  let clock = NOW;
  const oplog = createOplog({ dataDir: dir, now: () => clock });
  const cards = {
    'fleet-count': { key: 'fleet-count', name: 'count', created: 11, busy: false, archived: false, lastUsed: NOW - 30 * MIN, wrapState: null, wrapVerdict: null, lastTalkTs: NOW - 30 * MIN },
    'lenny-chat': { key: 'lenny-chat', name: 'rir desk', created: 12, busy: false, archived: false, lastUsed: NOW - 30 * MIN, wrapState: null, wrapVerdict: null, lastTalkTs: NOW - 30 * MIN },
    ...(o.cards || {}),
  };
  // The real ledger, bound to each card's created stamp like the bridge wires it;
  // record() here stamps a card entry the way the spawner does.
  const ledger = createCarlWorkers({ file: path.join(dir, 'fleet', 'carl-workers.json'), now: () => clock,
    instanceOf: (id) => (id.lane === 'card' && cards[id.key] ? cards[id.key].created : null) });
  const carl = { ...ledger, record: (id, f = {}) => ledger.record(id, { ...f, ...(id.lane === 'card' && cards[id.key] ? { instance: cards[id.key].created } : {}) }) };
  const calls = { wraps: [], archives: [], native: [], verify: [], used: [] };
  const natives = o.natives || [{ sessionId: SID, short: 'bbbb2222', name: 'scratch-peer', interactive: true, idleMin: 40, status: 'idle' }];
  const saids = o.saids || {};   // saidId -> text Lenny wrote (newest, verified)
  const consent = {
    async verify({ params }) {
      calls.verify.push(params);
      const text = saids[params.saidId];
      if (!text) return { ok: false, reason: 'no Lenny receipt (no desk message has that saidId)' };
      if (params.latestOnly !== true) return { ok: false, reason: 'latestOnly was not asked' };
      const name = String(params.name || '').toLowerCase();
      if (!name || !text.toLowerCase().includes(name)) return { ok: false, reason: `receipt does not name ${params.name}` };
      // Like the real judge: the clause (split at , ; . but then) that names it.
      const clause = text.toLowerCase().split(/[;,.]|but|then/).find((c) => c.includes(name)) || '';
      return { ok: true, saidId: params.saidId, ts: NOW, text, clause };
    },
    async markUsed(a) { calls.used.push(a); },
  };
  const closer = {
    async close(p) { calls.native.push(p); return o.nativeResult || { ok: true, status: 'done', reason: null, killed: { pid: 1 }, verifiedGone: true }; },
  };
  const oc = createOperatorCloser({
    closer, consent, carlWorkers: carl, oplog, now: () => clock,
    resolve: async ({ sessionId, name }) => {
      const hits = natives.filter((r) => (sessionId && (r.sessionId === sessionId || r.short === sessionId)) || (!sessionId && name && r.name === name));
      return hits.length === 1 ? { ok: true, row: hits[0] } : { ok: false, reason: `unknown session ${sessionId || name}` };
    },
    cards: {
      get: (k) => (cards[k] ? { ...cards[k] } : null),
      findByName: (nm) => Object.values(cards).filter((c) => !c.archived && (c.name === nm || c.key === nm)).map((c) => c.key),
      startWrap: async (k) => { calls.wraps.push(k); cards[k].wrapState = 'wrapping'; return o.wrapStart || { ok: true, started: true }; },
      archive: async (k) => { calls.archives.push(k); cards[k].archived = true; return { ok: true }; },
    },
  });
  const finishWrap = (k, state = 'saved') => {
    cards[k].wrapState = state === 'error' ? 'error' : 'done';
    cards[k].wrapVerdict = { state, reason: state === 'error' ? 'no WRAPPED line' : '1 page', at: clock, artifacts: state === 'saved' ? ['wiki/chats/x.md'] : [] };
  };
  const opRows = () => {
    const f = path.join(dir, 'actions.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { oc, carl, cards, calls, finishWrap, opRows, tick: (ms) => { clock += ms; }, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

let n = 0;
const op = () => `op-oc-${++n}`;

/* ---------------------------------------------------------- the ledger --- */

test('carl-workers: records a card by key and a bg worker by sessionId; an unreadable file owns nothing (fail closed)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carlw-'));
  try {
    const file = path.join(dir, 'fleet', 'carl-workers.json');
    const w = createCarlWorkers({ file, now: () => NOW, instanceOf: () => 7 });
    assert.equal(w.owns({ lane: 'card', key: 'fleet-x' }), false);
    assert.equal(w.record({ lane: 'card', key: 'fleet-z' }, { name: 'z' }), true);
    assert.equal(w.owns({ lane: 'card', key: 'fleet-z' }), false, 'a card entry without its created stamp owns nothing (fail closed)');
    assert.equal(w.record({ lane: 'card', key: 'fleet-x' }, { name: 'x', repo: 'C:\\r', provider: 'anthropic', opId: 'o1', instance: 7 }), true);
    assert.equal(w.record({ lane: 'bg', sessionId: SID }, { name: 'y' }), true);
    assert.equal(w.owns({ lane: 'card', key: 'fleet-x' }), true);
    assert.equal(w.owns({ lane: 'bg', sessionId: SID }), true, 'a bg sessionId is a unique UUID: no stamp needed');
    assert.equal(w.owns({ lane: 'card', key: SID }), false, 'a card key and a session id never cross');
    assert.equal(w.get({ lane: 'card', key: 'fleet-x' }).opId, 'o1');
    assert.equal(w.markClosed({ lane: 'card', key: 'fleet-x' }, { how: 'archived' }), true);
    assert.equal(w.get({ lane: 'card', key: 'fleet-x' }).closeHow, 'archived');
    assert.equal(idOf({ lane: 'card', key: '../etc' }), null, 'a key outside the safe shape is never recorded');
    // A closed entry owns nothing (the key may be reused later).
    assert.equal(w.owns({ lane: 'card', key: 'fleet-x' }), false);
    // A card entry is bound to that card instance's created stamp.
    let live = 111;
    const w2 = createCarlWorkers({ file: path.join(dir, 'w2.json'), instanceOf: () => live });
    w2.record({ lane: 'card', key: 'fleet-y' }, { instance: 111 });
    assert.equal(w2.owns({ lane: 'card', key: 'fleet-y' }), true);
    live = 222;   // deleted on the phone and re-made under the same key
    assert.equal(w2.owns({ lane: 'card', key: 'fleet-y' }), false);
    live = null;
    assert.equal(w2.owns({ lane: 'card', key: 'fleet-y' }), false, 'no live card: owns nothing');
    const w3 = createCarlWorkers({ file: path.join(dir, 'w2.json') });
    assert.equal(w3.owns({ lane: 'card', key: 'fleet-y' }), false, 'a stamped entry with no instance reader owns nothing');
    fs.writeFileSync(file, '{not json');
    assert.equal(w.owns({ lane: 'card', key: 'fleet-x' }), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('spawn: a worker spawned by caller operator is recorded as CARL\'s; one spawned from the phone is not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carlw-spawn-'));
  try {
    const w = createCarlWorkers({ file: path.join(dir, 'cw.json'), instanceOf: () => 4242 });
    const sp = createSpawner({
      headroom: { verdict: async () => ({ ok: true, verdict: 'go' }) },
      createCard: async (a) => ({ ok: true, key: a.key, session: { key: a.key, provider: a.provider, repo: a.repo, created: 4242 } }),
      sendCard: async () => ({ ok: true, runId: 'r' }),
      registry: { list: async () => ({ ok: true, peers: [], cards: [] }) },
      oplog: createOplog({ dataDir: dir }),
      isDir: async () => ({ ok: true }), realpath: async (p) => p, roots: ['C:\\Users\\operator'],
      carlWorkers: w,
    });
    const repo = 'C:\\Users\\operator\\Documents\\x';
    assert.equal((await sp.spawn({ repo, name: 'mine', task: 't', opId: 'a', caller: 'operator' })).ok, true);
    assert.equal((await sp.spawn({ repo, name: 'his', task: 't', opId: 'b', caller: 'phone' })).ok, true);
    assert.equal(w.owns({ lane: 'card', key: 'fleet-mine' }), true);
    assert.equal(w.owns({ lane: 'card', key: 'fleet-his' }), false);
    assert.equal(w.get({ lane: 'card', key: 'fleet-mine' }).instance, '4242', 'bound to that card instance');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ------------------------------------------------- CARL's own worker card --- */

test('his own idle card: the first close starts its wrap (partial, nothing archived); after the save it archives — no words from Lenny needed', async () => {
  const r = rig();
  try {
    r.carl.record({ lane: 'card', key: 'fleet-count' }, { name: 'count' });
    const a = await r.oc.close({ key: 'fleet-count', reason: 'its count is done', opId: op() });
    assert.equal(a.ok, true, a.reason);
    assert.equal(a.status, 'partial');
    assert.match(a.reason, /wrapping count to the vault/);
    assert.deepEqual(r.calls.wraps, ['fleet-count']);
    assert.deepEqual(r.calls.archives, []);
    const b = await r.oc.close({ key: 'fleet-count', reason: 'its count is done', opId: op() });
    assert.equal(b.status, 'partial');
    assert.match(b.reason, /still wrapping/);
    assert.equal(r.calls.wraps.length, 1, 'a wrap in progress is not started twice');
    r.tick(MIN); r.finishWrap('fleet-count');
    const c = await r.oc.close({ key: 'fleet-count', reason: 'its count is done', opId: op() });
    assert.equal(c.status, 'done', c.reason);
    assert.equal(c.closed, 'archived');
    assert.match(c.undo, /Unarchive/);
    assert.deepEqual(c.wrapped, ['wiki/chats/x.md']);
    assert.deepEqual(r.calls.archives, ['fleet-count']);
    assert.equal(r.calls.verify.length, 0, 'no desk receipt was looked for');
    assert.equal(r.carl.get({ lane: 'card', key: 'fleet-count' }).closeHow, 'archived');
    const row = r.opRows().filter((x) => x.verb === 'fleet.close').pop();
    assert.equal(row.caller, 'operator');
    assert.equal(row.args.askedBy, 'carl');
    assert.equal(row.args.why, 'its count is done');
    assert.equal(row.args.carlOwned, true);
  } finally { r.cleanup(); }
});

test('his own card: talked since the save → wrapped again; a wrap that did not save refuses; busy refuses; archived is already closed', async () => {
  const r = rig();
  try {
    r.carl.record({ lane: 'card', key: 'fleet-count' }, {});
    r.finishWrap('fleet-count');
    r.cards['fleet-count'].lastTalkTs = NOW + MIN;   // a turn after the save
    const a = await r.oc.close({ key: 'fleet-count', reason: 'done', opId: op() });
    assert.equal(a.status, 'partial');
    assert.deepEqual(r.calls.wraps, ['fleet-count']);
    r.tick(2 * MIN); r.finishWrap('fleet-count', 'error');
    const b = await r.oc.close({ key: 'fleet-count', reason: 'done', opId: op() });
    assert.equal(b.status, 'refused');
    assert.match(b.reason, /did not save \(no WRAPPED line\)/);
    assert.deepEqual(r.calls.archives, []);
    r.cards['fleet-count'].busy = true;
    const c = await r.oc.close({ key: 'fleet-count', reason: 'done', opId: op() });
    assert.equal(c.status, 'busy');
    r.cards['fleet-count'].busy = false; r.cards['fleet-count'].archived = true;
    assert.match((await r.oc.close({ key: 'fleet-count', reason: 'done', opId: op() })).reason, /already closed/);
  } finally { r.cleanup(); }
});

test('a reason and an opId are required, and each refusal is a row in the log', async () => {
  const r = rig();
  try {
    assert.match((await r.oc.close({ key: 'fleet-count', opId: op() })).reason, /^reason required/);
    assert.match((await r.oc.close({ key: 'fleet-count', reason: 'x' })).reason, /^opId required/);
    assert.match((await r.oc.close({ key: 'nope', reason: 'x', opId: op() })).reason, /unknown card nope/);
    const refusals = r.opRows().filter((x) => x.kind === 'finding' && x.type === 'refusal' && x.verb === 'fleet.close');
    assert.equal(refusals.length, 3);
    assert.ok(refusals.every((x) => x.caller === 'operator'));
  } finally { r.cleanup(); }
});

/* ------------------------------------------- a card that is not CARL's --- */

test('Lenny\'s card: refused without his newest message; refused while he is working in it; archived once his words name it', async () => {
  const r = rig({ saids: { 'said-1': 'close rir desk please' } });
  try {
    const a = await r.oc.close({ key: 'lenny-chat', reason: 'he asked', opId: op() });
    assert.equal(a.status, 'refused');
    assert.match(a.reason, /no Lenny receipt/);
    assert.deepEqual(r.calls.wraps, []);
    r.cards['lenny-chat'].lastUsed = NOW - 2 * MIN;
    const b = await r.oc.close({ key: 'lenny-chat', reason: 'he asked', saidId: 'said-1', opId: op() });
    assert.match(b.reason, /Lenny is working in rir desk \(last used 2 min ago\)/);
    r.cards['lenny-chat'].lastUsed = NOW - 30 * MIN;
    r.finishWrap('lenny-chat');
    const c = await r.oc.close({ key: 'lenny-chat', reason: 'he asked', saidId: 'said-1', opId: op() });
    assert.equal(c.status, 'done', c.reason);
    assert.equal(r.calls.verify.at(-1).latestOnly, true, 'only his newest message counts');
    assert.equal(r.calls.used.length, 1, 'the receipt is spent');
    assert.equal(r.opRows().filter((x) => x.verb === 'fleet.close').pop().args.askedBy, 'lenny');
  } finally { r.cleanup(); }
});

test('skipWrap: refused unless Lenny\'s own message says not to wrap; with those words the card is archived unwrapped', async () => {
  const r = rig({ saids: { 'said-a': 'close count', 'said-b': 'close count without wrapping', 'said-c': 'close rir desk without wrapping, close count', 'said-d': 'close count, no wrap' } });
  try {
    r.carl.record({ lane: 'card', key: 'fleet-count' }, {});
    const a = await r.oc.close({ key: 'fleet-count', reason: 'r', skipWrap: true, opId: op() });
    assert.match(a.reason, /skipWrap needs Lenny's own words/);
    const b = await r.oc.close({ key: 'fleet-count', reason: 'r', skipWrap: true, saidId: 'said-a', opId: op() });
    assert.match(b.reason, /does not say not to wrap/);
    // The skip must sit in the clause that closes THIS session.
    assert.match((await r.oc.close({ key: 'fleet-count', reason: 'r', skipWrap: true, saidId: 'said-c', opId: op() })).reason, /does not say not to wrap/);
    assert.match((await r.oc.close({ key: 'fleet-count', reason: 'r', skipWrap: true, saidId: 'said-d', opId: op() })).reason, /does not say not to wrap/, 'a skip in its own clause fails safe');
    assert.deepEqual(r.calls.archives, []);
    const c = await r.oc.close({ key: 'fleet-count', reason: 'r', skipWrap: true, saidId: 'said-b', opId: op() });
    assert.equal(c.status, 'done', c.reason);
    assert.deepEqual(r.calls.wraps, [], 'no wrap ran');
    assert.match(c.wrapped, /skipped on Lenny's word/);
    for (const t of ['no wrap', "don't wrap it", 'skip the wrap', 'close it without wrapping up']) assert.ok(SKIP_WRAP_RE.test(t), t);
    for (const t of ['wrap it first', 'close it after the wrap']) assert.equal(SKIP_WRAP_RE.test(t), false, t);
  } finally { r.cleanup(); }
});

/* ------------------------------------------------------ native sessions --- */

test('a native session: needs his words, goes to the closer with requireSaved (never a harvest inside the door) and the reason', async () => {
  const r = rig({ saids: { 'said-n': 'close scratch-peer' } });
  try {
    assert.match((await r.oc.close({ name: 'scratch-peer', reason: 'done', opId: op() })).reason, /no Lenny receipt/);
    assert.equal(r.calls.native.length, 0);
    const ok = await r.oc.close({ name: 'scratch-peer', reason: 'he asked', saidId: 'said-n', opId: op() });
    assert.equal(ok.status, 'done');
    assert.equal(r.calls.native.length, 1);
    const p = r.calls.native[0];
    assert.equal(p.sessionId, SID);
    assert.equal(p.caller, 'operator');
    assert.equal(p.requireSaved, true);
    assert.equal(p.skipHarvest, false);
    assert.equal(p.askedBy, 'lenny');
    assert.equal(p.reason, 'he asked');
    assert.equal(r.calls.used.length, 1);
  } finally { r.cleanup(); }
});

test('a native session Lenny is working in (interactive, active minutes ago) is refused even with his words; his own bg worker needs none', async () => {
  const BG = 'cccc3333-4444-5555-6666-777788889999';
  const r = rig({
    saids: { 'said-n': 'close scratch-peer' },
    natives: [{ sessionId: SID, short: 'bbbb2222', name: 'scratch-peer', interactive: true, idleMin: 2, status: 'idle' },
      { sessionId: BG, short: 'cccc3333', name: 'bg-worker', interactive: false, idleMin: 1, status: 'idle' }],
  });
  try {
    const a = await r.oc.close({ name: 'scratch-peer', reason: 'x', saidId: 'said-n', opId: op() });
    assert.match(a.reason, /Lenny is working in scratch-peer/);
    assert.equal(r.calls.native.length, 0);
    r.carl.record({ lane: 'bg', sessionId: BG }, {});
    const b = await r.oc.close({ sessionId: BG, reason: 'job done', opId: op() });
    assert.equal(b.status, 'done', b.reason);
    assert.equal(r.calls.native[0].askedBy, 'carl');
    assert.equal(r.calls.native[0].saidId, null);
    assert.equal(r.carl.get({ lane: 'bg', sessionId: BG }).closeHow, 'killed');
  } finally { r.cleanup(); }
});

test('a name that is both a session and a card is refused as ambiguous', async () => {
  const r = rig({ cards: { 'fleet-sp': { key: 'fleet-sp', name: 'scratch-peer', busy: false, archived: false, lastUsed: 0, lastTalkTs: 0 } } });
  try {
    assert.match((await r.oc.close({ name: 'scratch-peer', reason: 'x', opId: op() })).reason, /name ambiguous/);
  } finally { r.cleanup(); }
});

/* ------------------------------------------------- the desk verifier --- */

test('latestOnly: Lenny\'s message counts only while it is his newest; the result carries his words', async () => {
  let clock = NOW;
  const rows = [];
  const say = (text) => { const id = `said-${rows.length + 1}`; rows.push({ kind: 'said', saidId: id, client: 'phone', ts: clock, text }); return id; };
  const v = verbs.createDeskVerifier({ readDesk: () => ({ ok: true, turns: rows }), resolve: async () => ({ ok: false }), now: () => clock });
  const first = say('close count');
  const a = await v.verify({ verb: 'fleet.close', params: { name: 'count', saidId: first, latestOnly: true } });
  assert.deepEqual(a, { ok: true, saidId: first, ts: NOW, text: 'close count', clause: 'close count' });
  clock += 1000; say('thanks, what else is running?');
  const b = await v.verify({ verb: 'fleet.close', params: { name: 'count', saidId: first, latestOnly: true } });
  assert.equal(b.ok, false);
  assert.match(b.reason, /not Lenny's newest message/);
  assert.equal((await v.verify({ verb: 'fleet.close', params: { name: 'count', saidId: first } })).ok, true, 'the phone path keeps its 10-minute window');
});

/* --------------------------------------------------------- card.model --- */

test('card.model: through the door only on a card CARL spawned; the phone may set any card; empty asks are refused', async () => {
  const set = [];
  const owned = new Set(['fleet-count']);
  verbs.setFleetOps({
    carlWorkers: { owns: ({ key }) => owned.has(key) },
    setCardModel: async (p) => { set.push(p); return { ok: true, status: 'done', reason: null, key: p.key, model: p.model || null, effort: p.effort || null }; },
  });
  try {
    const a = await verbs.dispatch('card.model', { key: 'lenny-chat', model: 'claude-opus-5-5', caller: 'operator' });
    assert.equal(a.status, 'refused');
    assert.match(a.reason, /not a worker you spawned/);
    const b = await verbs.dispatch('card.model', { key: 'fleet-count', model: 'claude-opus-5-5', effort: 'high', caller: 'operator' });
    assert.equal(b.ok, true);
    assert.deepEqual(set[0], { key: 'fleet-count', model: 'claude-opus-5-5', provider: undefined, effort: 'high', caller: 'operator' });
    assert.equal((await verbs.dispatch('card.model', { key: 'lenny-chat', effort: 'low' })).ok, true, 'the phone is not limited to CARL\'s cards');
    assert.match((await verbs.dispatch('card.model', { key: 'fleet-count', caller: 'operator' })).reason, /needs a model, a provider or an effort/);
    assert.match((await verbs.dispatch('card.model', { model: 'x' })).reason, /needs a key/);
  } finally { verbs.setFleetOps(null); }
  const off = await verbs.dispatch('card.model', { key: 'k', model: 'm' });
  assert.match(off.reason, /^card\.model: card hands is not running/);
});

test("his own card that Lenny typed into minutes ago is refused (his words, not CARL's turns, are the signal)", async () => {
  const r = rig();
  try {
    r.carl.record({ lane: 'card', key: 'fleet-count' }, {});
    r.finishWrap('fleet-count');
    r.cards['fleet-count'].lastUsed = NOW;            // CARL's own turn just now: not a reason to wait
    r.cards['fleet-count'].lastLennyTs = NOW - 2 * MIN; // but Lenny typed into it two minutes ago
    const a = await r.oc.close({ key: 'fleet-count', reason: 'done', opId: op() });
    assert.match(a.reason, /Lenny is working in count \(last used 2 min ago\)/);
    r.cards['fleet-count'].lastLennyTs = NOW - 20 * MIN;
    assert.equal((await r.oc.close({ key: 'fleet-count', reason: 'done', opId: op() })).status, 'done');
  } finally { r.cleanup(); }
});

test('a card whose display name another card or session also carries can be named only by its key', async () => {
  const r = rig({
    saids: { 'said-name': 'close rir desk', 'said-key': 'close lenny-chat' },
    cards: { 'other-rir': { key: 'other-rir', name: 'rir desk', created: 13, busy: false, archived: false, lastUsed: 0, lastTalkTs: 0 } },
  });
  try {
    r.finishWrap('lenny-chat');
    const a = await r.oc.close({ key: 'lenny-chat', reason: 'he asked', saidId: 'said-name', opId: op() });
    assert.equal(a.status, 'refused');
    assert.match(a.reason, /does not name lenny-chat/);
    assert.deepEqual(r.calls.verify.map((v) => v.name), ['lenny-chat'], 'the shared name was never tried');
    const b = await r.oc.close({ key: 'lenny-chat', reason: 'he asked', saidId: 'said-key', opId: op() });
    assert.equal(b.status, 'done', b.reason);
  } finally { r.cleanup(); }
});
