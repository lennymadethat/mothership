'use strict';
// 1.9.127: a reply that carries its own "In plain English" block is its own
// recap — no model call, and never a cut-off tail with quote marks or a fence.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const runners = require('./index');

const reply = [
  'Built the thing.', '', '> > Not working on: other stuff.', '',
  'In plain English:', '', '```', 'The Jobs tab is done on the test site. It needs your OK before it goes live.', '```',
].join('\n');

test('plainEnglishOf reads the house block and the legacy in-fence label', () => {
  assert.equal(runners.plainEnglishOf(reply), 'The Jobs tab is done on the test site. It needs your OK before it goes live.');
  assert.equal(runners.plainEnglishOf('x\n```\nPLAIN ENGLISH: Old style summary goes here fine.\n```'), 'Old style summary goes here fine.');
  assert.equal(runners.plainEnglishOf('no summary here at all'), null);
});

test('recap uses the reply\'s own summary synchronously, with no model call', () => {
  let got = null;
  runners.recap(reply, (p) => { got = p; }, { provider: 'anthropic' });
  assert.ok(got, 'answered without spawning anything');
  assert.equal(got.walk, 'The Jobs tab is done on the test site. It needs your OK before it goes live.');
  assert.doesNotMatch(got.walk + got.glance, /```|>\s*>/);
});
