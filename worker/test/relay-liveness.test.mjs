// MachineRelay liveness — 2026-10-08 incident: after the bridge's self-update
// restart the superseded bridge socket's close marked machines:workstation
// online:false AFTER the new socket's hello, so the hub read offline (and
// phones painted "PC offline") while the bridge answered RPCs. These drive the
// real DO: sockets connect through MachineRelay.fetch (a tiny WebSocketPair
// fake; Node's Response refuses status 101, so it is swapped for the call),
// then hello / ping / close go through webSocketMessage / webSocketClose.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MachineRelay } from '../src/index.js';
import { makeEnv } from './_stub-env.mjs';

const KEY = 'machines:workstation';

function makeSocket() {
  return {
    readyState: 1,
    sent: [],
    att: null,
    serializeAttachment(a) { this.att = a; },
    deserializeAttachment() { return this.att; },
    send(s) { if (this.readyState !== 1) throw new Error('socket not open'); this.sent.push(JSON.parse(s)); },
    close(code, reason) { this.readyState = 2; this.closed = { code, reason }; },
  };
}

function makeCtx() {
  const accepted = [];
  const store = new Map();
  return {
    accepted,
    storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); } },
    acceptWebSocket(ws, tags) { accepted.push({ ws, tags }); },
    getWebSockets(tag) { return accepted.filter((a) => !tag || a.tags.includes(tag)).map((a) => a.ws); },
  };
}

function makeRelay(kvInit) {
  const env = makeEnv();
  if (kvInit) env.HUB_KV._store.set(KEY, JSON.stringify(kvInit));
  const ctx = makeCtx();
  return { relay: new MachineRelay(ctx, env), ctx, env };
}

// Connect a socket through the DO's own fetch (so the bridge-replacement loop
// is the real one). Returns the server-side socket the DO accepted.
async function connect(relay, role) {
  const RealResponse = globalThis.Response;
  const hadPair = 'WebSocketPair' in globalThis;
  let server;
  globalThis.WebSocketPair = function WebSocketPair() { this[0] = makeSocket(); this[1] = server = makeSocket(); };
  globalThis.Response = class { constructor(body, init = {}) { this.status = init.status; this.webSocket = init.webSocket; } };
  try {
    const req = new Request('https://hub.example/ws', {
      headers: { Upgrade: 'websocket', 'X-MS-Role': role, 'X-MS-Machine': 'workstation' },
    });
    const res = await relay.fetch(req);
    assert.equal(res.status, 101);
  } finally {
    globalThis.Response = RealResponse;
    if (!hadPair) delete globalThis.WebSocketPair;
  }
  return server;
}

const reg = (env) => JSON.parse(env.HUB_KV._store.get(KEY) || '{}');
const ofType = (ws, type) => ws.sent.filter((m) => m.type === type);
const hello = (relay, ws) => relay.webSocketMessage(ws, JSON.stringify({ type: 'hello', info: { bridgeVersion: '1.9.48' } }));
const ping = (relay, ws) => relay.webSocketMessage(ws, JSON.stringify({ type: 'ping' }));

test('superseded bridge socket closing after the new hello leaves the machine online, no machine.offline', async () => {
  const { relay, env } = makeRelay();
  const phone = await connect(relay, 'client');
  const oldBridge = await connect(relay, 'bridge');
  await hello(relay, oldBridge);
  assert.equal(reg(env).online, true);

  // Update restart: the new bridge connects (fetch closes the old socket with
  // 1012 'replaced'), says hello, and only THEN does the old socket's close land.
  const newBridge = await connect(relay, 'bridge');
  assert.deepEqual(oldBridge.closed, { code: 1012, reason: 'replaced' });
  await hello(relay, newBridge);
  phone.sent.length = 0;

  await relay.webSocketClose(oldBridge);
  assert.equal(reg(env).online, true, 'registry must still read online');
  assert.equal(ofType(phone, 'machine.offline').length, 0, 'no machine.offline broadcast');

  // A phone that reconnects now hears the truth.
  const phone2 = await connect(relay, 'client');
  assert.equal(ofType(phone2, 'hub.hello')[0].online, true);

  // webSocketError routes through the same close — same answer.
  await relay.webSocketError(oldBridge);
  assert.equal(reg(env).online, true);
  assert.equal(ofType(phone, 'machine.offline').length, 0);
});

test('closing the ONLY bridge socket still marks offline and broadcasts machine.offline', async () => {
  const { relay, env } = makeRelay();
  const phone = await connect(relay, 'client');
  const bridge = await connect(relay, 'bridge');
  await hello(relay, bridge);
  const seenAt = reg(env).lastSeen;
  phone.sent.length = 0;

  bridge.readyState = 3; // peer went away
  await relay.webSocketClose(bridge);
  assert.equal(reg(env).online, false);
  assert.equal(reg(env).lastSeen, seenAt, 'offline write keeps the real lastSeen');
  assert.equal(ofType(phone, 'machine.offline').length, 1);
});

test('replaced socket closing when the new socket is ALSO gone still marks offline', async () => {
  const { relay, env } = makeRelay();
  const phone = await connect(relay, 'client');
  const oldBridge = await connect(relay, 'bridge');
  await hello(relay, oldBridge);
  const newBridge = await connect(relay, 'bridge');
  await hello(relay, newBridge);
  newBridge.readyState = 3;
  phone.sent.length = 0;

  await relay.webSocketClose(oldBridge);
  assert.equal(reg(env).online, false);
  assert.equal(ofType(phone, 'machine.offline').length, 1);
});

test('ping while the registry says online:false heals it, machine.online exactly once', async () => {
  const { relay, env } = makeRelay({ name: 'workstation', online: false, lastSeen: Date.now() - 5000, info: { bridgeVersion: '1.9.48' } });
  const phone = await connect(relay, 'client');
  const bridge = await connect(relay, 'bridge');

  await ping(relay, bridge);
  assert.equal(reg(env).online, true);
  const ups = ofType(phone, 'machine.online');
  assert.equal(ups.length, 1);
  assert.deepEqual(ups[0], { type: 'machine.online', machine: 'workstation', info: { bridgeVersion: '1.9.48' } });
  assert.equal(ofType(bridge, 'pong').length, 1);

  await ping(relay, bridge);
  assert.equal(ofType(phone, 'machine.online').length, 1, 'second ping broadcasts nothing');
  assert.equal(reg(env).online, true);
  assert.equal(ofType(bridge, 'pong').length, 2);
});

test('ping heals within the plain-ping throttle window after an in-instance offline write', async () => {
  const { relay, env } = makeRelay();
  const phone = await connect(relay, 'client');
  const bridge = await connect(relay, 'bridge');
  await hello(relay, bridge);
  await ping(relay, bridge); // throttled plain ping (hello just wrote)
  // A stray offline write while this socket is still open (the race the
  // heal exists for), then a ping inside the 25 s throttle window.
  await relay.updateRegistry('workstation', { online: false });
  phone.sent.length = 0;

  await ping(relay, bridge);
  assert.equal(reg(env).online, true);
  assert.equal(ofType(phone, 'machine.online').length, 1);
});

test('fresh instance (after hibernation) pinging an already-online record broadcasts nothing', async () => {
  const { relay, env } = makeRelay({ name: 'workstation', online: true, lastSeen: Date.now() - 30_000, info: {} });
  const phone = await connect(relay, 'client');
  const bridge = await connect(relay, 'bridge');
  await ping(relay, bridge);
  assert.equal(reg(env).online, true);
  assert.equal(ofType(phone, 'machine.online').length, 0);
  assert.ok(Date.now() - reg(env).lastSeen < 5000, 'lastSeen refreshed');
});

test('a ping on a socket the hub already closed does not resurrect the machine', async () => {
  const { relay, env } = makeRelay();
  const phone = await connect(relay, 'client');
  const bridge = await connect(relay, 'bridge');
  await hello(relay, bridge);
  relay.kickBridge('admin kick');
  await relay.updateRegistry('workstation', { online: false });
  phone.sent.length = 0;

  await ping(relay, bridge); // still in flight when the kick landed
  assert.equal(reg(env).online, false);
  assert.equal(ofType(phone, 'machine.online').length, 0);
});
