'use strict';
// T1: `require('./lib/runners')` must never start a CLI probe or schedule a
// timer by itself — `cd bridge && npm test` has to pass clean with PATH
// emptied (no CLI on the machine at all). The bridge is the only caller that
// wants live probes running, and it starts them explicitly via
// `claude.startProbes()` at real boot (see bridge.js's boot section).
//
// Proved the red: before this fix, `runners/index.js` called
// `startAvailabilityWarm()` unconditionally at module scope (old line ~237),
// which fired `setImmediate(warmAvailability)` synchronously during
// `require()` — this test's `setImmediate`/`setInterval` spy caught that call
// and failed with "require must not call setImmediate/setInterval". Restoring
// the fix (the call moved into an exported `startProbes()` the bridge invokes
// itself) makes the spy see zero calls during require, and it turns green.

const { test } = require('node:test');
const assert = require('node:assert');

test('requiring runners/index.js does not schedule any probe timer', () => {
  const modPath = require.resolve('./index.js');
  delete require.cache[modPath];

  const origSetImmediate = global.setImmediate;
  const origSetInterval = global.setInterval;
  const calls = [];
  global.setImmediate = (...args) => { calls.push('setImmediate'); return origSetImmediate(...args); };
  global.setInterval = (...args) => { calls.push('setInterval'); return origSetInterval(...args); };

  let mod;
  try {
    mod = require(modPath);
  } finally {
    global.setImmediate = origSetImmediate;
    global.setInterval = origSetInterval;
  }

  assert.deepStrictEqual(calls, [], 'require() must not call setImmediate/setInterval (that is what starts probes)');
  assert.strictEqual(typeof mod.startProbes, 'function', 'the bridge needs an explicit startProbes() to call at boot');

  // Calling it explicitly (what the bridge does) DOES schedule the warm —
  // proves this is a real, working seam and not just an unused export. Both
  // handles are cancelled immediately so the actual warm callback (which
  // would try to spawn CLIs) never fires during the test run.
  const origSetImmediate2 = global.setImmediate;
  const origSetInterval2 = global.setInterval;
  const scheduled = [];
  global.setImmediate = (...args) => { const h = origSetImmediate2(...args); scheduled.push(['immediate', h]); return h; };
  global.setInterval = (...args) => { const h = origSetInterval2(...args); scheduled.push(['interval', h]); return h; };
  try {
    mod.startProbes();
  } finally {
    global.setImmediate = origSetImmediate2;
    global.setInterval = origSetInterval2;
    for (const [kind, h] of scheduled) { try { (kind === 'immediate' ? clearImmediate : clearInterval)(h); } catch {} }
  }
  assert.deepStrictEqual(scheduled.map((s) => s[0]).sort(), ['immediate', 'interval'], 'startProbes() should schedule the warm cycle');

  delete require.cache[modPath];
});
