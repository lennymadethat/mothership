'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sb = require('./status-board');
const { createTileMaker, REPLAN_COOLDOWN_MS } = require('./brief-tiles');

const set = { title: '', tiles: [{ label: 'Episode 4 is out', value: '', caption: 'Social campaign underway', status: 'good', icon: 'mic' }] };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tiles-test-'));

test('sanitizeTileSet caps sizes, strips urls, unknown icon/status fall back', () => {
  const s = sb.sanitizeTileSet({ title: 'Overnight and a very long heading indeed', tiles: [
    { label: 'Check https://evil.example now', value: '1234567890', caption: 'x'.repeat(200), status: 'weird', icon: 'rocketship' },
    ...Array.from({ length: 8 }, (_, i) => ({ label: `T${i}` })),
  ] });
  assert.ok(s.title.length <= 28);
  assert.doesNotMatch(s.tiles[0].label, /https?:/);
  assert.ok(s.tiles[0].value.length <= 8);
  assert.ok(s.tiles[0].caption.length <= 72);
  assert.equal(s.tiles[0].status, 'info');
  assert.equal(s.tiles[0].icon, 'dot');
  assert.equal(s.tiles.length, 6);
  assert.equal(sb.sanitizeTileSet({ tiles: [] }), null);
});

test('parseTilePlan pulls sets out of chatter', () => {
  const out = sb.parseTilePlan('ok {"sets":[{"para":1,"title":"Stores","tiles":[{"label":"Android test done","status":"good","icon":"store"}]},{"tiles":[]}]} done');
  assert.equal(out.length, 1);
  assert.equal(out[0].para, 1);
  assert.equal(out[0].set.tiles[0].icon, 'store');
  assert.deepEqual(sb.parseTilePlan('nothing'), []);
  assert.match(sb.tilePlanPrompt('X', 'a\n\nb', 3), /up to 3 sets/);
});

test('plans only when the news changed, after the cooldown; attach publishes the sets', async () => {
  let clock = 1_000_000, calls = 0;
  const m = createTileMaker({ dataDir: tmp(), plan: async () => { calls++; return [{ para: 0, set }]; }, log: () => {}, now: () => clock });
  const d = { projects: [{ name: 'Podcast Studio', brief: 'Episode four is out.', contentHash: 'aaa111' }, { name: 'Quiet', brief: null, contentHash: 'b' }] };
  assert.equal(m.due(d), 1);
  assert.equal(await m.run(d), 1);
  assert.equal(d.projects[0].tiles[0].tiles[0].label, 'Episode 4 is out');
  assert.deepEqual(d.projects[1].tiles, []);
  assert.equal(await m.run(d), 0, 'same news, no replan');
  d.projects[0].contentHash = 'bbb222';
  assert.equal(m.due(d), 0, 'inside the cooldown');
  m.attach(d);
  assert.equal(d.projects[0].tiles.length, 1, 'yesterday-ish tiles still show meanwhile');
  clock += REPLAN_COOLDOWN_MS;
  assert.equal(await m.run(d), 1);
  assert.equal(calls, 2);
});

test('long cards get sets placed by paragraph; a failed plan keeps the old tiles and waits', async () => {
  let clock = 5_000_000, fail = false;
  const plan = async (_n, _t, count) => (fail ? [] : [{ para: 0, set }, { para: 2, set: { ...set, title: 'Next up' } }].slice(0, count));
  const m = createTileMaker({ dataDir: tmp(), plan, log: () => {}, now: () => clock });
  const d = { projects: [{ name: 'AgentHub Platform', depth: 'long', brief: 'one\n\ntwo\n\nthree', contentHash: 'k1' }] };
  await m.run(d);
  const sets = d.projects[0].tiles;
  assert.equal(sets.length, 2);
  assert.equal(sets[0].at, 0);
  assert.ok(sets[1].at > 0.5 && sets[1].title === 'Next up');
  fail = true; clock += REPLAN_COOLDOWN_MS; d.projects[0].contentHash = 'k2';
  assert.equal(await m.run(d), 0);
  assert.equal(d.projects[0].tiles.length, 2, 'kept');
  assert.equal(m.due(d), 0, 'a failure waits out the cooldown');
});
