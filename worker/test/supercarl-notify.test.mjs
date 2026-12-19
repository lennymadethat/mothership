// SuperCARL (2026-10-15): the hub side of a notice — the record keeps the
// notice's own fields, the push is skipped while an app window is focused,
// noPush never pushes, and the bridge hears how many phones took it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MachineRelay, superCarlFields } from '../src/index.js';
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


const ofType = (ws, type) => ws.sent.filter((m) => m.type === type);
const notes = (env) => JSON.parse(env.HUB_KV._store.get('notifications') || '[]');
const SC = { id: 'n-0123456789abcdef01', kind: 'decision', at: 1, path: '/#/sessions/rir-desk', canProceed: true, action: { proposedAction: 'Push the fix' }, source: { type: 'card', name: 'Ops desk' } };

async function withPushStub(fn) {
  const realFetch = globalThis.fetch;
  const pushes = [];
  globalThis.fetch = async (url) => { pushes.push(String(url)); return new Response('', { status: 201 }); };
  try { return await fn(pushes); } finally { globalThis.fetch = realFetch; }
}
async function vapid(env) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  env.VAPID_PRIVATE_JWK = JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey));
  env.VAPID_PUBLIC_KEY = 'pub';
  env.HUB_KV._store.set('push:sub:phone', JSON.stringify({ endpoint: 'https://push.example/phone' }));
}

test('superCarlFields: keeps only validated fields; a bad id, path or kind cannot reach the service worker', () => {
  assert.deepEqual(superCarlFields(SC).path, '/#/sessions/rir-desk');
  assert.equal(superCarlFields({ ...SC, id: 'x' }), null);
  assert.equal(superCarlFields({ ...SC, path: 'https://evil.example/' }).path, '/');
  assert.equal(superCarlFields({ ...SC, path: 'javascript:alert(1)' }).path, '/');
  assert.equal(superCarlFields({ ...SC, kind: 'finished' }).canProceed, false, 'only a decision can proceed');
  assert.equal(superCarlFields(null), null);
});

test('notify with supercarl: recorded with its fields; forced push goes out when no app is focused; the bridge gets notify.result', async () => {
  const { relay, env } = makeRelay();
  await vapid(env);
  const phone = await connect(relay, 'client');
  const bridge = await connect(relay, 'bridge');
  await withPushStub(async (pushes) => {
    await relay.webSocketMessage(bridge, JSON.stringify({ type: 'notify', id: 'scn-n-1', title: 'Ops desk asks: Push the fix', body: 'b', tag: 'sc-rir-desk', forcePush: true, supercarl: SC }));
    assert.equal(pushes.length, 1, 'pushed although a client socket is open (forced)');
  });
  assert.equal(notes(env)[0].sc.id, SC.id);
  assert.deepEqual(ofType(bridge, 'notify.result')[0], { type: 'notify.result', id: 'scn-n-1', sent: 1, failed: 0, subscribers: 1, skipped: null });
  assert.equal(ofType(phone, 'notification')[0].sc.kind, 'decision');
});

test('notify: skipped while an app window reported focus in the last 75 s (counted as delivered); noPush never pushes', async () => {
  const { relay, env } = makeRelay();
  await vapid(env);
  const phone = await connect(relay, 'client');
  const bridge = await connect(relay, 'bridge');
  await relay.webSocketMessage(phone, JSON.stringify({ type: 'client.presence', visible: true }));
  await withPushStub(async (pushes) => {
    await relay.webSocketMessage(bridge, JSON.stringify({ type: 'notify', id: 'scn-n-2', title: 't', forcePush: true, supercarl: SC }));
    assert.equal(pushes.length, 0);
    assert.equal(ofType(bridge, 'notify.result')[0].skipped, 'app focused');
    assert.equal(ofType(bridge, 'notify.result')[0].sent, 1, 'in the app counts as delivered (no Telegram fallback)');
    await relay.webSocketMessage(phone, JSON.stringify({ type: 'client.presence', visible: false }));
    await relay.webSocketMessage(bridge, JSON.stringify({ type: 'notify', id: 'scn-n-3', title: 't', forcePush: true, supercarl: SC }));
    assert.equal(pushes.length, 1, 'backgrounded: pushed');
    await relay.webSocketMessage(bridge, JSON.stringify({ type: 'notify', id: 'scn-n-4', title: 't', noPush: true }));
    assert.equal(pushes.length, 1, 'noPush');
  });
  assert.equal(notes(env)[0].push, false);
  assert.equal(ofType(bridge, 'client.presence').length, 0, 'presence stays in the hub, never relayed to the bridge');
});

test('notify: skipped while any device has that very chat on screen, even unfocused (2026-10-16); another chat on screen still pushes', async () => {
  const { relay, env } = makeRelay();
  await vapid(env);
  const desk = await connect(relay, 'client');
  const bridge = await connect(relay, 'bridge');
  // The desktop shows the Ops chat but the phone (elsewhere) has focus: not focused here.
  await relay.webSocketMessage(desk, JSON.stringify({ type: 'client.presence', visible: false, shown: true, view: '/#/sessions/rir-desk' }));
  await withPushStub(async (pushes) => {
    await relay.webSocketMessage(bridge, JSON.stringify({ type: 'notify', id: 'scn-v-1', title: 't', forcePush: true, supercarl: SC }));
    assert.equal(pushes.length, 0, 'the chat is on screen');
    const r = ofType(bridge, 'notify.result').at(-1);
    assert.deepEqual([r.skipped, r.sent], ['viewing', 1], 'counted as delivered, so no Telegram fallback');
    await relay.webSocketMessage(desk, JSON.stringify({ type: 'client.presence', visible: false, shown: true, view: '/#/sessions/other' }));
    await relay.webSocketMessage(bridge, JSON.stringify({ type: 'notify', id: 'scn-v-2', title: 't', forcePush: true, supercarl: SC }));
    assert.equal(pushes.length, 1, 'a different chat on screen');
    await relay.webSocketMessage(desk, JSON.stringify({ type: 'client.presence', visible: false, shown: false, view: '/#/sessions/rir-desk' }));
    await relay.webSocketMessage(bridge, JSON.stringify({ type: 'notify', id: 'scn-v-3', title: 't', forcePush: true, supercarl: SC }));
    assert.equal(pushes.length, 2, 'the tab is hidden');
  });
});
