const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ms = require('./ms-sweep.js');

const { planSweep, isAppSessionKey, verdictForWrap } = ms;

/* ---------------------------------------------------------------------------
 * "Save and archive everything" puts several of Lenny's chats away in one tap.
 * Each test here stands for a way that could put away something that was never
 * saved, or something that should never have been touched at all.
 * ------------------------------------------------------------------------ */

/* -- what counts as a chat ------------------------------------------------- */

test('sub-app desks are not chats and are never swept', () => {
  // Todo Desk, Journal, Gym Coach and the Harvest runs spin up real bridge
  // sessions so their chat works. Archiving one takes a FEATURE offline — it
  // does not tidy a conversation.
  ['todo-desk', 'journal-desk', 'gym-coach-desk', 'hv-ask-abc', 'harvestor-harry-2'].forEach((k) => {
    assert.equal(isAppSessionKey(k), true, k);
  });
  ['agenthub', 'rir-desk', 'my-notes', ''].forEach((k) => {
    assert.equal(isAppSessionKey(k), false, k);
  });
});

test('app desks are dropped entirely, not listed as skipped', () => {
  // They were never candidates, so naming them would just be noise in a report
  // whose whole job is to be readable.
  const { targets, skipped } = planSweep([{ key: 'todo-desk', name: 'To-Do' }]);
  assert.equal(targets.length, 0);
  assert.equal(skipped.length, 0);
});

test('an already-archived chat is left out', () => {
  const { targets } = planSweep([{ key: 'old', name: 'Old', archived: true }]);
  assert.equal(targets.length, 0);
});

test('a BUSY chat is skipped OUT LOUD — including the one asking', () => {
  // Tapping the button happens inside a live chat. A chat left running with no
  // explanation looks exactly like one the sweep forgot.
  const { targets, skipped } = planSweep(
    [{ key: 'a', name: 'talking' }, { key: 'b', name: 'idle' }],
    { isBusy: (k) => k === 'a' },
  );
  assert.deepEqual(targets.map((t) => t.key), ['b']);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].why, /still working/);
});

test('an idle work chat is a target', () => {
  const { targets } = planSweep([{ key: 'agenthub', name: 'AgentHub desk' }]);
  assert.deepEqual(targets, [{ key: 'agenthub', name: 'AgentHub desk' }]);
});

/* -- proof, on a real filesystem ------------------------------------------- */

test('a cheerful reply that names no file is NOT a save', async () => {
  // The failure the whole rebuild exists for. The turn completed, the model
  // sounded pleased, and nothing reached the vault.
  const v = await verdictForWrap('All wrapped up! Everything is saved.', Date.now() - 1000);
  assert.equal(v.state, 'unverified');
});

test('files named but not on disk is NOT a save', async () => {
  const v = await verdictForWrap('WRAPPED wiki/chats/never-written.md', Date.now() - 1000);
  assert.equal(v.state, 'unverified');
  assert.match(v.reason, /not on disk/);
});

test('a file confirmed on disk IS a save', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mssweep-'));
  const f = path.join(dir, 'real.md');
  fs.writeFileSync(f, '# a real page');
  const v = await verdictForWrap(`done\nWRAPPED ${f}`, Date.now() - 1000);
  assert.equal(v.state, 'saved');
  assert.equal(v.artifacts.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an explicitly empty wrap is a real outcome, not a failure', async () => {
  const v = await verdictForWrap('Nothing durable in this one.\nWRAPPED nothing', Date.now() - 1000);
  assert.equal(v.state, 'empty');
});

/* -- the gate -------------------------------------------------------------- */

test('only proven saves are archived; everything else stays put', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mssweeprun-'));
  const page = path.join(dir, 'saved.md');
  fs.writeFileSync(page, '# saved');

  const archived = [];
  ms.configure({
    dataDir: dir,
    getSessions: () => ({
      good: { key: 'good', name: 'saved fine' },
      bad: { key: 'bad', name: 'said nothing' },
      busy: { key: 'busy', name: 'mid reply' },
      app: { key: 'todo-desk', name: 'To-Do' },
    }),
    saveSessions: () => {},
    isSessionBusy: (k) => k === 'busy',
    archiveSession: (key, cb) => { archived.push(key); cb({ ok: true }); },
    wrapSession: (key, done) => setTimeout(() => done({
      ok: true,
      text: key === 'good' ? `WRAPPED ${page}` : 'I had a look and it all seems fine!',
    }), 5),
  });

  await new Promise((resolve) => {
    ms.startSweep({ archive: true }, (r) => {
      assert.equal(r.started, true);
      const poll = setInterval(() => {
        const st = ms.sweepStatus();
        if (st.state !== 'running') { clearInterval(poll); resolve(st); }
      }, 10);
    });
  });

  const st = ms.sweepStatus();
  assert.deepEqual(archived, ['good'], 'ONLY the proven save was archived');
  const bad = st.items.find((i) => i.key === 'bad');
  assert.equal(bad.state, 'unverified');
  assert.equal(bad.archived, false, 'an unproven chat is left exactly where it was');
  assert.equal(st.skipped.length, 1);
  assert.equal(st.skipped[0].key, 'busy');
  assert.ok(!st.items.some((i) => i.key === 'todo-desk'), 'the app desk was never a candidate');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('a hand-picked selection sweeps only those chats', () => {
  // The multi-select "Wrap" button routes through the same sweep rather than
  // firing one request per tick. Anything else is a second, unqueued and
  // unverified way to do the same job.
  const { targets } = planSweep(
    [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }, { key: 'c', name: 'C' }],
    { only: ['a', 'c'] },
  );
  assert.deepEqual(targets.map((t) => t.key), ['a', 'c']);
});

test('a picked chat that is busy is still refused', () => {
  const { targets, skipped } = planSweep(
    [{ key: 'a', name: 'A' }],
    { only: ['a'], isBusy: () => true },
  );
  assert.equal(targets.length, 0);
  assert.match(skipped[0].why, /still working/);
});
