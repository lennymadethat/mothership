const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { collect, references, remoteRef } = require('./chat-media');
test('explicit output links parse spaces and parentheses, not examples', () => {
  const refs = references('![Render](<C:/My Room/scene (1).png>)\n[Clip](outputs/clip.mp4)\n```md\n![No](secret.png)\n```\n`[No](example.png)`');
  assert.deepEqual(refs.map(r => r.target), ['C:/My Room/scene (1).png', 'outputs/clip.mp4']);
});
test('remote media refuses credentials, signed URLs, local hosts and active content', () => {
  for (const u of ['javascript:alert(1)', 'https://u:p@example.com/a.png', 'https://example.com/a.png?token=secret', 'https://127.0.0.1/a.png', 'https://example.com/a.svg']) assert.equal(remoteRef(u), null);
  assert.equal(remoteRef('https://example.com/a.mp4').kind, 'video');
});
test('linked files are preserved, deduplicated, scoped and reloadable', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mothership-media-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project'); await fs.mkdir(root);
  const file = path.join(root, 'scene (1).png'); await fs.writeFile(file, 'original image');
  await fs.writeFile(path.join(dir, 'outside.png'), 'private');
  await fs.writeFile(path.join(root, 'active.svg'), '<svg/>');
  const options = { cwd: root, roots: [root], machine: 'workstation', dataDir: path.join(dir, 'data'), runId: 'run-1', archive: false };
  const first = await collect('[Scene](<scene (1).png>) [Again](<scene (1).png>) [Outside](../outside.png) [Active](active.svg) [Missing](missing.mp4)', options);
  assert.equal(first.length, 1); assert.equal(first[0].machine, 'workstation');
  assert.equal(await fs.readFile(first[0].path, 'utf8'), 'original image');
  await fs.writeFile(file, 'revised image');
  const next = await collect('[Scene](<scene (1).png>)', options);
  assert.notEqual(next[0].id, first[0].id);
  assert.equal(await fs.readFile(first[0].path, 'utf8'), 'original image');
  assert.deepEqual(JSON.parse(JSON.stringify(first)), first);
  const retry = await collect('[Scene](<scene (1).png>)', options);
  assert.equal(retry[0].id, next[0].id);
});
test('audio stays local; shelf references need no file', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mothership-media-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'voice.wav'), 'audio');
  const rows = await collect(`[Voice](voice.wav) [Art](shelf:${'a'.repeat(64)}.png)`, { cwd: dir, roots: [dir], dataDir: path.join(dir, 'data'), machine: 'desk', hubUrl: 'https://invalid.example', token: 'unused' });
  assert.equal(rows[0].kind, 'audio'); assert.equal(rows[0].storage, 'local'); assert.equal(rows[1].storage, 'shelf');
});

test('archive failure retains the local image, successful archive verifies its hash', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mothership-media-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'image.png'), 'fixture');
  const options = { cwd: dir, roots: [dir], dataDir: path.join(dir, 'data'), machine: 'desk', hubUrl: 'https://hub.example', token: 'fixture-only' };
  t.mock.method(global, 'fetch', async () => { throw new Error('offline'); });
  const [local] = await collect('[Image](image.png)', options);
  assert.equal(local.storage, 'local');
  global.fetch = async () => Response.json({ sha256: local.id });
  const [saved] = await collect('[Image](image.png)', options);
  assert.equal(saved.shelf, local.id); assert.equal(saved.storage, 'shelf');
  global.fetch = async () => Response.json({ sha256: '0'.repeat(64) });
  const [wrong] = await collect('[Image](image.png)', options);
  assert.equal(wrong.storage, 'local');
});
