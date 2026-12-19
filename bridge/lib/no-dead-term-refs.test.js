'use strict';
// X1 (slice 11, try 3): term.js and its require were deleted, but three live
// call sites survived — info()'s `pty: term.ptyAvailable()`, the
// 'client.gone' dispatch case (`term.closeOwnedBy(...)`), and the
// unconditional top-level boot log at the bottom of the file
// (`term.ptyAvailable()`). Since bridge.js has no `require.main` guard, that
// boot line runs the instant the file is required/executed as main — before
// any WS connects — so `term is not defined` crashed the bridge on boot.
//
// This test never spawns `node bridge.js` (forbidden by the loop's guard
// rails — it would dial the real hub). Instead it statically proves the
// dead identifier `term` is gone from the source, the same signal a
// ReferenceError would have caught at runtime.
//
// Proving the red: with the previous commit's bridge.js (dfe9f3a), the
// regex below matches three times — line ~1605 `pty: term.ptyAvailable()`,
// line ~4645 `return term.closeOwnedBy(msg.clientId);`, and line ~5796
// `console.log(... ${term.ptyAvailable()})`. This test, run against that
// content, fails. Against the fixed content in this commit, it passes
// (zero matches) — verified by hand before committing.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('bridge.js has no live reference to the deleted term.js module', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  // Matches `term.someMethod(` as a standalone identifier — not `sTermS.`,
  // not a comment mentioning "term" in prose, not the string 'term.js'.
  const matches = src.match(/(^|[^.\w])term\.[a-zA-Z]/g) || [];
  assert.strictEqual(
    matches.length,
    0,
    `found ${matches.length} live reference(s) to the removed 'term' module: ${JSON.stringify(matches)}`
  );
  // And the require is gone too (belt + suspenders — this is what X1 removed first).
  assert.ok(
    !/require\(['"]\.\/lib\/term['"]\)/.test(src),
    'bridge.js still requires the deleted ./lib/term module'
  );
});
