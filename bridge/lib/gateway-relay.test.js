'use strict';
// Agent Core slice 48 (CR1): the bridge's watcher over the gateway's cards folder.
//   node --test bridge/lib/gateway-relay.test.js
// Real: lib/gateway-relay.js, Agent Core's gateway and relay (agent-tools, AGENT_CORE_DIR), lib/fieldagent-thread.js on a
// temp folder. Fake: the Mothership (a fetch that records), the raise credential (a sentinel), every folder (temp).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { createGatewayRelay, HUB_THREAD_AGENTS } = require('./gateway-relay');
const { createThread } = require('./fieldagent-thread');

const CORE = process.env.AGENT_CORE_DIR || 'C:/Users/operator/Documents/agent-tools';
const RAISE = 'cr1-bridge-fake-raise-credential-' + 'b'.repeat(16);
const SHELL = (n) => ({ route: 'shell', command: `f=/tmp/n${n}; printf hi >> "$f"`, cwd: 'C:/agents/x' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(25); } return false; };

async function setup() {
  const gwmod = await import(pathToFileURL(path.join(CORE, 'src/core/gateway/index.js')).href);
  const relaymod = await import(pathToFileURL(path.join(CORE, 'src/core/gateway/relay.js')).href);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr1-bridge-')).replace(/\\/g, '/');
  const state = `${root}/gateway`; fs.mkdirSync(`${state}/cards`, { recursive: true });
  fs.writeFileSync(`${state}/raise.token`, RAISE + '\n', 'utf8'); fs.chmodSync(`${state}/raise.token`, 0o400);
  const sent = [];
  const fetchImpl = async (u, init) => {
    const body = JSON.parse(init.body);
    sent.push({ u: String(u), raise: init.headers['x-gateway-raise-token'], auth: init.headers.authorization, body });
    if (body.note) return new Response(JSON.stringify({ ok: true, delivered: true }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, id: body.card.id, state: 'pending' }), { status: 201 });
  };
  const fieldagent = createThread({ root: `${root}/fieldagent` });
  const relay = createGatewayRelay({ stateDir: state, marksDir: `${root}/marks`, coreDir: CORE, hubUrl: 'https://mothership-hub.example.com', machine: 'workstation', fetchImpl, larryThread: fieldagent, settleMs: 0, pollMs: 300, debounceMs: 30 });
  return { gwmod, relaymod, root, state, sent, fieldagent, relay, gate: (agent) => gwmod.createGateway({ agent, stateDir: state }) };
}

test('(cr1) a new card in the folder is seen by the watcher and raised once as a Workstation card with the raise credential', async () => {
  const s = await setup();
  s.relay.start();
  try {
    const card = s.gate('chief').preflight(SHELL(1)).card;
    assert.ok(await until(() => s.sent.some((x) => x.body.card && x.body.card.id === card.id)), 'raised');
    await sleep(700);
    const raises = s.sent.filter((x) => x.body.card && x.body.card.id === card.id);
    assert.equal(raises.length, 1, 'exactly once across watcher events and polls');
    assert.equal(raises[0].u, 'https://mothership-hub.example.com/api/gateway/cards');
    assert.equal(raises[0].raise, RAISE); assert.equal(raises[0].auth, undefined);
    assert.deepEqual(raises[0].body.source, { hub: 'workstation', machine: 'workstation', agent: 'chief', ref: 'gateway-card' });
    assert.equal(raises[0].body.card.decision.proposedAction, s.gwmod.signedWords(card).proposedAction);
    assert.ok(fs.existsSync(`${s.root}/marks/${card.id}.json`));
    assert.deepEqual(fs.readdirSync(`${s.state}/cards`), [`${card.id}.json`], 'nothing written next to the card');
    // Chief is a Hub agent: his asking line goes through the Worker (a note, no text of ours)
    assert.ok(await until(() => s.sent.some((x) => x.body.note && x.body.note.card_id === card.id && x.body.note.stage === 'asking')));
    s.gate('chief').deny(card.id);
    assert.ok(await until(() => s.sent.some((x) => x.body.note && x.body.note.stage === 'outcome')));
    assert.deepEqual(Object.keys(s.sent.find((x) => x.body.note).body), ['note']);
  } finally { s.relay.stop(); }
});

test('(cr1) Fieldagent\'s card: one asking line and one outcome line in his own thread file', async () => {
  const s = await setup();
  const card = s.gate('fieldagent').preflight(SHELL(2)).card;
  await s.relay.tick(); await s.relay.tick();
  s.gate('fieldagent').deny(card.id);
  await s.relay.tick(); await s.relay.tick();
  const rows = s.fieldagent.readRows().filter((r) => r.kind === 'gateway');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].text, s.relaymod.askingLine(card));
  assert.equal(rows[1].text, s.relaymod.outcomeLine(card, 'denied'));
  assert.ok(rows.every((r) => r.role === 'system' && r.channel === 'workstation'));
});

test('(cr1) a host agent (Coach) is raised here, but his lines are the agent host\'s; old cards are never raised', async () => {
  const s = await setup();
  const old = s.gate('ops').preflight(SHELL(3)).card; s.gate('ops').deny(old.id);
  const card = s.gate('coach').preflight(SHELL(4)).card;
  await s.relay.tick(); await s.relay.tick();
  assert.deepEqual(s.sent.filter((x) => x.body.card).map((x) => x.body.card.id), [card.id]);
  assert.equal(s.sent.filter((x) => x.body.note).length, 0);
  const m = JSON.parse(fs.readFileSync(`${s.root}/marks/${card.id}.json`, 'utf8'));
  assert.equal(m.lines.asking, 'elsewhere');
});

test('(cr1) the Hub agent list is the Worker\'s', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'worker', 'src', 'gateway-approvals.js'), 'utf8');
  const m = /HUB_THREAD_AGENTS = Object\.freeze\((\[[^\]]*\])\)/.exec(src);
  assert.deepEqual(JSON.parse(m[1].replace(/'/g, '"')), [...HUB_THREAD_AGENTS]);
});

test('(cr1) no Agent Core relay: nothing is raised and the bridge keeps running', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr1-bridge-nocore-'));
  const logs = [];
  const r = createGatewayRelay({ stateDir: root, marksDir: path.join(root, 'marks'), coreDir: path.join(root, 'no-core'), log: (l) => logs.push(l), fetchImpl: async () => { throw new Error('must not send'); } });
  assert.equal(await r.tick(), null);
  assert.ok(logs.some((l) => /relay not loaded/.test(l)));
});
