import { test } from 'node:test';
import assert from 'node:assert/strict';
import { archiveChatMedia } from '../src/chat-media.js';
import worker from '../src/index.js';
import { makeEnv } from './_stub-env.mjs';
test('media archive requires hub authentication', async () => {
  const r = await worker.fetch(new Request('https://hub.example/api/chat-media/archive', { method: 'POST', body: 'x' }), makeEnv());
  assert.equal(r.status, 401);
});
test('archive forwards only a bounded media upload to Shelf', async () => {
  let got;
  const env = { SHELF_TOKEN: 'private-value', SHELF: { fetch: async (url, init) => { got = { url, init }; return Response.json({ sha256: 'a'.repeat(64) }); } } };
  const r = await archiveChatMedia(new Request('https://hub.example/api/chat-media/archive', { method: 'POST', headers: { 'x-filename': 'scene.png', 'content-length': '4', 'content-type': 'image/png' }, body: '1234' }), env);
  assert.equal(r.status, 200); assert.equal(got.url, 'https://example.com');
  assert.equal(got.init.headers['x-origin'], 'mothership-chat');
  assert.equal((await r.text()).includes('private-value'), false);
  for (const [name, length, expected] of [['attack.html', '4', 415], ['clip.mp4', '90000000', 413], ['scene.png', '5', 400]]) {
    const response = await archiveChatMedia(new Request('https://hub.example', { method: 'POST', headers: { 'x-filename': name, 'content-length': length }, body: '1234' }), env);
    assert.equal(response.status, expected);
  }
});
