// W1 — authed() no longer accepts the literal 'lenny'.
// Proof: Bearer lenny and ?token=lenny return 401, the real token returns 200.
// Tested through default.fetch (authed() itself is not exported) per docs/loop-facts.md.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { makeEnv } from './_stub-env.mjs';

const URL_BASE = 'https://hub.example/api/machines';

test('Bearer lenny is rejected (401)', async () => {
  const env = makeEnv();
  const req = new Request(URL_BASE, { headers: { Authorization: 'Bearer lenny' } });
  const res = await worker.fetch(req, env, {});
  assert.equal(res.status, 401);
});

test('?token=lenny is rejected (401)', async () => {
  const env = makeEnv();
  const req = new Request(`${URL_BASE}?token=lenny`);
  const res = await worker.fetch(req, env, {});
  assert.equal(res.status, 401);
});

test('Bearer <real HUB_TOKEN> is accepted (200)', async () => {
  const env = makeEnv();
  const req = new Request(URL_BASE, { headers: { Authorization: `Bearer ${env.HUB_TOKEN}` } });
  const res = await worker.fetch(req, env, {});
  assert.equal(res.status, 200);
});

test('?token=<real HUB_TOKEN> is accepted (200)', async () => {
  const env = makeEnv();
  const req = new Request(`${URL_BASE}?token=${env.HUB_TOKEN}`);
  const res = await worker.fetch(req, env, {});
  assert.equal(res.status, 200);
});

test('a wrong non-lenny token is still rejected (401)', async () => {
  const env = makeEnv();
  const req = new Request(URL_BASE, { headers: { Authorization: 'Bearer totally-wrong' } });
  const res = await worker.fetch(req, env, {});
  assert.equal(res.status, 401);
});
