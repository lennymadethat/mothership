// W2 — GET /api/status is token-free and returns
// {machine, online, lastSeenAgeSec, bridgeVersion} from KV, 200 even when the
// row is missing (online:false), and no other field.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { makeEnv } from './_stub-env.mjs';

const STATUS_URL = 'https://hub.example/api/status';

test('no Authorization header, no ?token — still 200 (token-free)', async () => {
  const env = makeEnv();
  const req = new Request(STATUS_URL);
  const res = await worker.fetch(req, env, {});
  assert.equal(res.status, 200);
});

test('missing KV row -> online:false, 200, exact shape', async () => {
  const env = makeEnv();
  const req = new Request(STATUS_URL);
  const res = await worker.fetch(req, env, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.online, false);
  assert.deepEqual(Object.keys(body).sort(), ['bridgeVersion', 'lastSeenAgeSec', 'machine', 'online']);
});

test('present, fresh KV row -> online:true, real fields', async () => {
  const env = makeEnv();
  const now = Date.now();
  await env.HUB_KV.put('machines:workstation', JSON.stringify({
    name: 'workstation',
    online: true,
    lastSeen: now - 5000,
    info: { bridgeVersion: '1.9.29' },
  }));
  const req = new Request(STATUS_URL);
  const res = await worker.fetch(req, env, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.machine, 'workstation');
  assert.equal(body.online, true);
  assert.equal(body.bridgeVersion, '1.9.29');
  assert.equal(typeof body.lastSeenAgeSec, 'number');
  assert.ok(body.lastSeenAgeSec >= 4 && body.lastSeenAgeSec <= 10);
  assert.deepEqual(Object.keys(body).sort(), ['bridgeVersion', 'lastSeenAgeSec', 'machine', 'online']);
});

test('present but stale KV row (>150s) -> online:false even though row.online was true', async () => {
  const env = makeEnv();
  const now = Date.now();
  await env.HUB_KV.put('machines:workstation', JSON.stringify({
    name: 'workstation',
    online: true,
    lastSeen: now - 200_000,
    info: { bridgeVersion: '1.9.29' },
  }));
  const req = new Request(STATUS_URL);
  const res = await worker.fetch(req, env, {});
  const body = await res.json();
  assert.equal(body.online, false);
});
