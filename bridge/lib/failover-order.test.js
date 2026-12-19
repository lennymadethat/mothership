'use strict';
// C2 (slice 9): one failover order. Before this pass there were FOUR
// separately hand-typed copies of the same list (docs/loop-facts.md:
// "failover order (4 places)") that could silently drift apart:
//   - bridge.js's own FAILOVER_ORDER default
//   - bridge/lib/provider-policy.js's SUB_ORDER
//   - web/js/views/sessions.js's FREE_FALLBACK_IDS
//   - config.example.json's failoverOrder
// This proves the first three now trace back to bridge/lib/failover-order.js,
// the one shared default, instead of each spelling the array out again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { DEFAULT_FAILOVER_ORDER } = require('./failover-order');
const providerPolicy = require('./provider-policy');

test('C2: DEFAULT_FAILOVER_ORDER is the free/flat chain — no anthropic, no paid provider', () => {
  assert.deepEqual(DEFAULT_FAILOVER_ORDER, ['codex', 'muse', 'grok', 'antigravity', 'opencode']);
});

test('C2: provider-policy.SUB_ORDER is anthropic + the one shared default (a real object, not a value that merely happens to match)', () => {
  assert.deepEqual(providerPolicy.SUB_ORDER, ['anthropic', ...DEFAULT_FAILOVER_ORDER]);
  // RED on the old code: provider-policy.js used to hand-type its own copy
  // of the whole list as a literal — that literal is gone from the source.
  const src = fs.readFileSync(path.join(__dirname, 'provider-policy.js'), 'utf8');
  assert.doesNotMatch(
    src,
    /SUB_ORDER\s*=\s*\[\s*'anthropic'\s*,\s*'codex'\s*,\s*'grok'\s*,\s*'antigravity'\s*,\s*'opencode'\s*\]/,
    'SUB_ORDER must derive from failover-order.js, not spell the list out again',
  );
  assert.match(src, /SUB_ORDER\s*=\s*\[\s*'anthropic'\s*,\s*\.\.\.DEFAULT_FAILOVER_ORDER\s*\]/);
});

test('C2: bridge.js\'s FAILOVER_ORDER default reads the shared module, not a fourth hand-typed copy', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  // RED on the old code: the default used to be the literal array inline.
  assert.doesNotMatch(
    src,
    /:\s*\[\s*'codex'\s*,\s*'grok'\s*,\s*'antigravity'\s*,\s*'opencode'\s*\]\s*;/,
    'FAILOVER_ORDER default must come from bridge/lib/failover-order.js, not an inline literal',
  );
  assert.match(src, /require\('\.\/lib\/failover-order'\)\.DEFAULT_FAILOVER_ORDER/);
  // The bridge serves it to every client — hello and client.hello's snapshot
  // reply both send info(), so one field covers both per the spec.
  assert.match(src, /failoverOrder:\s*FAILOVER_ORDER/);
});

test('C2: the phone\'s FREE_FALLBACK_IDS is the same values as the shared default (it cannot literally import bridge/lib — it is a browser module — so this is the drift guard) and is read only as a fallback, not directly', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', '..', 'web', 'js', 'views', 'sessions.js'),
    'utf8',
  );
  const m = src.match(/const FREE_FALLBACK_IDS = (\[[^\]]*\]);/);
  assert.ok(m, 'FREE_FALLBACK_IDS literal not found in sessions.js');
  const ids = JSON.parse(m[1].replace(/'/g, '"'));
  assert.deepEqual(ids, DEFAULT_FAILOVER_ORDER);
  // RED on the old code: FREE_FALLBACK_IDS used to be read directly by
  // sessionMenu()'s freeOpts build; now a failoverOrder() helper (server
  // value first, this array only as its fallback) sits in between.
  assert.match(src, /function failoverOrder\(\)/);
  assert.match(src, /S\.info\?\.failoverOrder/);
  assert.doesNotMatch(
    src,
    /\.\.\.FREE_FALLBACK_IDS\.map/,
    'the picker must read failoverOrder(), not FREE_FALLBACK_IDS directly',
  );
});
