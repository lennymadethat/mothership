'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const t = require('./text');
const { decide, isRoutineSource, inQuietHours } = require('./relevance');
const settingsLib = require('./settings');

const PE = 'Did the work.\n\nIn plain English:\n\n```\nThe login page is fixed and live on the dev site. Next is the phone check.\n```\n';
const DEC = '```supercarl-decision\n{"proposedAction": "Push the fix to main", "whyNeeded": "It goes live for everyone."}\n```';

test('text: the labelled plain-English block wins; legacy in-block form too; the last one wins', () => {
  assert.equal(t.extractPlainEnglish(PE), 'The login page is fixed and live on the dev site. Next is the phone check.');
  assert.equal(t.extractPlainEnglish('x\n```\nPLAIN ENGLISH: Old style summary.\n```'), 'Old style summary.');
  assert.equal(t.extractPlainEnglish(`${PE}\nLater:\nIn plain English:\n\`\`\`\nSecond one.\n\`\`\``), 'Second one.');
  assert.equal(t.extractPlainEnglish('no summary here'), null);
  assert.equal(t.extractPlainEnglish(`In plain English:\n${DEC}`), null, 'a decision block is never the summary');
});

test('text: decisions parse only from well-formed JSON with a proposedAction', () => {
  assert.deepEqual(t.parseDecisions(`${PE}\n${DEC}`), [{ proposedAction: 'Push the fix to main', whyNeeded: 'It goes live for everyone.', requestId: null }]);
  assert.deepEqual(t.parseDecisions('```supercarl-decision\n{broken\n```'), []);
  assert.deepEqual(t.parseDecisions('```supercarl-decision\n{"whyNeeded":"x"}\n```'), []);
  assert.deepEqual(t.parseDecisions('```json\n{"proposedAction":"x"}\n```'), [], 'only the supercarl languages count');
});

test('text: summaries are plain prose, no markdown/paths/urls, whole sentences, bounded', () => {
  const s = t.summarize('## Done\n**Fixed** `web/js/app.js` at C:\\Users\\operator\\x.js see https://example.com/a. ' + 'More words here. '.repeat(40));
  assert.ok(!/[`*#]|https?:|C:\\/.test(s), s);
  assert.ok(s.length <= 220);
  assert.equal(t.summarize(`${PE}${DEC}`), 'The login page is fixed and live on the dev site. Next is the phone check.');
});

test('text: routine words are recognised, real work is not', () => {
  for (const r of ['Checked the queue. Nothing needed changing.', 'All clear, no action needed.', 'HEARTBEAT_OK', 'Routine check complete: no changes required.', 'No new messages.'])
    assert.equal(t.isRoutine(r), true, r);
  for (const r of [PE, 'Built the push sender and 40 tests pass.', 'The deploy failed: wrangler 401.'])
    assert.equal(t.isRoutine(r), false, r);
  assert.equal(t.needsYouText('Everything is staged. Ready to ship to main on your word.'), true);
  assert.equal(t.needsYouText('Waiting on your yes for the release.'), true);
  assert.equal(t.needsYouText('Shipped it.'), false);
});

const S = settingsLib.normalize({});
const NOW = Date.UTC(2026, 9, 15, 17, 0); // 10:00 PT
const card = (over = {}) => ({ type: 'card', id: 'k1', key: 'k1', name: 'Fix login', ...over });
const ctx = (over = {}) => ({ settings: S, now: NOW, touchedAt: null, last: null, summaryHash: 'h1', runSecs: 600, ...over });
const S_ALL = settingsLib.normalize({ chatMode: 'all' });

test('relevance: a decision always reaches him (even untouched), unless muted or switched off', () => {
  assert.equal(decide({ kind: 'decision', source: card(), text: DEC }, ctx()).notify, true);
  assert.equal(decide({ kind: 'decision', source: card({ id: 'agents:intake', key: 'agents:intake' }), text: DEC }, ctx()).notify, true, 'a decision even from automation');
  assert.equal(decide({ kind: 'decision', source: card(), text: DEC }, ctx({ settings: settingsLib.normalize({ muted: { k1: true } }) })).notify, false);
  assert.equal(decide({ kind: 'decision', source: card(), text: DEC }, ctx({ settings: settingsLib.normalize({ notify: { enabled: false } }) })).notify, false);
});

test('relevance: finished/failed only for sessions he messaged in the window or workers CARL spawned', () => {
  const fin = { kind: 'finished', source: card(), text: PE };
  assert.equal(decide(fin, ctx()).notify, false, 'untouched');
  assert.match(decide(fin, ctx()).reason, /not a session you are working with/);
  assert.equal(decide(fin, ctx({ settings: S_ALL, touchedAt: NOW - 3600_000 })).notify, true, 'touched an hour ago, chat mode all');
  assert.equal(decide(fin, ctx({ settings: S_ALL, touchedAt: NOW - 7 * 3600_000 })).notify, false, 'touched 7 h ago (window 6 h)');
  assert.equal(decide({ ...fin, source: card({ worker: true }) }, ctx()).notify, true, 'a fleet worker');
  assert.equal(decide({ kind: 'failed', source: card(), text: 'boom' }, ctx({ touchedAt: NOW - 60_000 })).notify, true);
});

test('relevance: routine sources and routine words are dropped; a failure is never "routine words"', () => {
  for (const id of ['agents:intake', 'hub-routine-sweep', 'frontier-watch', 'cron-nightly'])
    assert.equal(decide({ kind: 'finished', source: card({ id, key: id, worker: true }), text: PE }, ctx({ touchedAt: NOW })).notify, false, id);
  const cwdHub = { type: 'native', id: 's1', name: 'x', cwd: 'C:/Users/operator/mothership-agents/engine', owner: 'lenny' };
  assert.equal(decide({ kind: 'finished', source: cwdHub, text: PE }, ctx({ touchedAt: NOW })).notify, false);
  assert.equal(decide({ kind: 'finished', source: { type: 'native', id: 's2', owner: 'agent-bridge' }, text: PE }, ctx({ touchedAt: NOW })).notify, false, 'headless automation');
  assert.equal(decide({ kind: 'finished', source: card({ worker: true }), text: 'Nothing needed changing.' }, ctx()).notify, false);
  assert.equal(decide({ kind: 'failed', source: card({ worker: true }), text: 'Nothing needed changing before it crashed.' }, ctx()).notify, true);
  assert.equal(isRoutineSource({ id: 'fleet-supercarl-autonomy-opus', name: 'fleet:supercarl-autonomy-opus' }), false);
});

test('relevance: waiting = permission or question prompts only; idle nags are noise', () => {
  const nat = { type: 'native', id: 's9', name: 'desk', owner: 'lenny' };
  assert.equal(decide({ kind: 'waiting', source: nat, waitingType: 'permission_prompt' }, ctx()).notify, true);
  assert.equal(decide({ kind: 'waiting', source: nat, waitingType: 'elicitation_dialog' }, ctx()).notify, true);
  assert.equal(decide({ kind: 'waiting', source: nat, waitingType: 'idle_prompt' }, ctx()).notify, false);
  assert.equal(decide({ kind: 'waiting', source: { ...nat, owner: 'unknown' }, waitingType: 'permission_prompt' }, ctx()).notify, false, 'not his session, not touched');
});

test('relevance: "waiting on your yes" text from a working session is high priority; unchanged repeats are dropped', () => {
  const r = decide({ kind: 'finished', source: card({ worker: true }), text: 'Staged. Ready to ship to main on your word.' }, ctx());
  assert.equal(r.notify, true); assert.equal(r.priority, 'high');
  const again = decide({ kind: 'finished', source: card({ worker: true }), text: PE }, ctx({ last: { hash: 'h1', at: NOW - 600_000 } }));
  assert.equal(again.notify, false); assert.match(again.reason, /unchanged/);
  assert.equal(decide({ kind: 'finished', source: card({ worker: true }), text: PE }, ctx({ last: { hash: 'h1', at: NOW - 7 * 3600_000 } })).notify, true, 'outside the repeat window');
  assert.equal(decide({ kind: 'decision', source: card(), text: DEC }, ctx({ last: { hash: 'h1', at: NOW } })).notify, true, 'a decision is never deduplicated as "unchanged"');
});

test('relevance: quiet hours keep ordinary notices in the inbox, send decisions silently; wraps midnight', () => {
  const q = settingsLib.normalize({ quietHours: { enabled: true, start: 22, end: 7 } });
  const at23 = Date.UTC(2026, 9, 16, 6, 0); // 23:00 PT (UTC-7)
  assert.equal(inQuietHours(q, at23, 420), true);
  assert.equal(inQuietHours(q, NOW, 420), false);
  const fin = decide({ kind: 'finished', source: card({ worker: true }), text: PE }, ctx({ settings: q, now: at23, tzOffsetMin: 420 }));
  assert.equal(fin.notify, true); assert.equal(fin.deliver, 'inbox');
  const dec = decide({ kind: 'decision', source: card(), text: DEC }, ctx({ settings: q, now: at23, tzOffsetMin: 420 }));
  assert.equal(dec.deliver, 'push'); assert.equal(dec.silent, true);
  assert.equal(inQuietHours(settingsLib.normalize({}), at23, 420), false, 'off by default');
});

test('settings: defaults, clamps, unknown values rejected, mute patch add/remove', () => {
  assert.deepEqual(settingsLib.normalize(null).wake.maxPerHour, 6);
  const n = settingsLib.normalize({ wake: { maxPerHour: 999, enabled: false }, telegram: 'loud', touchHours: -4 });
  assert.equal(n.wake.maxPerHour, 30); assert.equal(n.wake.enabled, false); assert.equal(n.telegram, 'fallback'); assert.equal(n.touchHours, 1);
  const m = settingsLib.applyPatch(n, { muted: { a: true, b: 123 } });
  assert.deepEqual(m.muted, { a: true, b: 123 });
  assert.deepEqual(settingsLib.applyPatch(m, { muted: { a: null } }).muted, { b: 123 });
});
