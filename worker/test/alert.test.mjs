// W4 — POST /api/alert responds {ok, sent, failed, subscribers} from
// sendPushToAll's real result; sendPushToAll returns counts and logs each
// failure. A stub push fails once (subscriber "dead") and succeeds once
// (subscriber "live") to prove the counts are real, not a hardcoded {ok:true}.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { sendPushToAll } from '../src/index.js';
import { makeEnv } from './_stub-env.mjs';

async function vapidKeyPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return JSON.stringify(jwk);
}

function envWithTwoSubs(vapidJwk) {
  const env = makeEnv({
    VAPID_PRIVATE_JWK: vapidJwk,
    VAPID_PUBLIC_KEY: 'test-pub-key',
    VAPID_SUBJECT: 'mailto:test@example.com',
  });
  env.HUB_KV._store.set('push:sub:dead', JSON.stringify({ endpoint: 'https://push.example/dead' }));
  env.HUB_KV._store.set('push:sub:live', JSON.stringify({ endpoint: 'https://push.example/live' }));
  return env;
}

test('sendPushToAll: one failing subscriber + one succeeding -> real counts, no throw', async () => {
  const vapidJwk = await vapidKeyPair();
  const env = envWithTwoSubs(vapidJwk);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/dead')) return new Response('', { status: 500 });
    if (s.includes('/live')) return new Response('', { status: 201 });
    return realFetch(url);
  };
  const origError = console.error;
  const loggedErrors = [];
  console.error = (...args) => loggedErrors.push(args);
  try {
    const result = await sendPushToAll(env);
    assert.equal(result.subscribers, 2);
    assert.equal(result.sent, 1);
    assert.equal(result.failed, 1);
    assert.ok(loggedErrors.length >= 1, 'sendPushToAll must log each failure');
  } finally {
    globalThis.fetch = realFetch;
    console.error = origError;
  }
});

test('POST /api/alert returns {ok, sent, failed, subscribers} from the real push result', async () => {
  const vapidJwk = await vapidKeyPair();
  const env = envWithTwoSubs(vapidJwk);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/dead')) return new Response('', { status: 500 });
    if (s.includes('/live')) return new Response('', { status: 201 });
    return realFetch(url);
  };
  const origError = console.error;
  console.error = () => {};
  try {
    const req = new Request('https://hub.example/api/alert', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.HUB_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'test alert', body: 'body text', machine: 'workstation' }),
    });
    const res = await worker.fetch(req, env, {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.subscribers, 2);
    assert.equal(body.sent, 1);
    assert.equal(body.failed, 1);
  } finally {
    globalThis.fetch = realFetch;
    console.error = origError;
  }
});

test('POST /api/alert with no subscribers -> {ok:true, sent:0, failed:0, subscribers:0}', async () => {
  const vapidJwk = await vapidKeyPair();
  const env = makeEnv({ VAPID_PRIVATE_JWK: vapidJwk, VAPID_PUBLIC_KEY: 'k', VAPID_SUBJECT: 'mailto:x@x.com' });
  const req = new Request('https://hub.example/api/alert', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.HUB_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'test alert' }),
  });
  const res = await worker.fetch(req, env, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { ok: true, sent: 0, failed: 0, subscribers: 0 });
});
