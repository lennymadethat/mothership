'use strict';
// Slice 6 — fleet.spawn. These stand for: every refusal names its reason; the
// headroom verdict comes first and a 'stop' refuses with the binding limit;
// the card lane passes an ABSOLUTE repo and provider 'anthropic' explicitly;
// the bg lane is refused until bg-lane.json says probe:true, and a proven bg
// spawn sets the cwd on the spawn with the prompt positional (never -p); the
// probe is never run by spawn(); a repeated opId returns the first receipt.
// Nothing here spawns a real process: every lane is injected.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createSpawner, makeSpawnBg, buildBgArgs, cardKeyFor, isAbsoluteRepo, allowedRoots, underRoot, BG_ARG_SHAPE, CARD_PROMPT_MAX } = require('./spawn.js');
const { createOplog } = require('../operator/oplog.js');

const REPO = 'C:\\Users\\operator\\Documents\\agenthub-hub';
// The harness's one allowed root (injected: the real one is lib/paths.js's).
const HOME = 'C:\\Users\\operator';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetspawn-'));

const GO = { ok: true, status: 'done', reason: null, verdict: 'go', binding: null, sentence: 'Go: …' };

function harness(o = {}) {
  const dir = tmp();
  const calls = { createCard: [], sendCard: [], spawnBg: [], probe: [], verdict: 0 };
  const probeStep = (nm) => async (a) => { calls.probe.push(nm); return o.probeSteps && o.probeSteps[nm] ? o.probeSteps[nm](a) : { ok: true }; };
  const sp = createSpawner({
    headroom: { verdict: async (a) => { calls.verdict += 1; calls.verdictArgs = a; return o.verdict || GO; } },
    createCard: async (a) => { calls.createCard.push(a); return o.createCard ? o.createCard(a) : { ok: true, key: a.key, session: { key: a.key, provider: a.provider, repo: a.repo, model: a.model || 'claude-sonnet-5' } }; },
    deleteCard: o.noDelete ? undefined : async (a) => { (calls.deleteCard = calls.deleteCard || []).push(a); return o.deleteCard ? o.deleteCard(a) : { ok: true }; },
    providers: o.providers || null,
    sendCard: async (a) => { calls.sendCard.push(a); return o.sendCard ? o.sendCard(a) : { ok: true, runId: 'run-1' }; },
    spawnBg: async (a) => { calls.spawnBg.push(a); return o.spawnBg ? o.spawnBg(a) : { ok: true, sessionId: 'aaaaaaaa-1111-4111-8111-111111111111', pid: 4242 }; },
    bgProbe: { spawn: probeStep('spawn'), listed: probeStep('listed'), resume: probeStep('resume'), stop: probeStep('stop'), rm: probeStep('rm') },
    registry: { list: async () => (o.list || { ok: true, peers: [], cards: [] }) },
    oplog: o.noOplog ? null : createOplog({ dataDir: dir }),
    // realFs: the spawner's own safe-fs stat + realpath (the junction test).
    isDir: o.realFs ? undefined : async (p) => { (calls.isDir = calls.isDir || []).push(p); return o.isDir ? o.isDir(p) : { ok: true }; },
    realpath: o.realFs ? undefined : async (p) => { (calls.realpath = calls.realpath || []).push(p); return o.realpath ? o.realpath(p) : p; },
    // defaultRoots: lib/paths.js's roots, as the bridge wires it.
    roots: o.defaultRoots ? undefined : (o.roots || [HOME]),
    bgLaneFile: path.join(dir, 'fleet', 'bg-lane.json'),
    now: () => 1000,
  });
  return { sp, calls, dir, laneFile: path.join(dir, 'fleet', 'bg-lane.json') };
}

const base = (o = {}) => ({ repo: REPO, name: 'readme-count', task: 'Count the lines in README.md and say the number.', opId: 'op-a', ...o });

/* -- the card lane --------------------------------------------------------- */

test('card lane: absolute repo + provider anthropic passed EXPLICITLY, then the task via sendCard noQueue', async () => {
  const { sp, calls } = harness();
  const r = await sp.spawn(base());
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.status, 'done');
  assert.equal(r.lane, 'card');
  assert.equal(r.drivable, true);
  assert.equal(r.sessionKey, 'fleet-readme-count');
  assert.equal(r.headroom.verdict, 'go', 'the verdict rides the answer');
  assert.equal(calls.createCard.length, 1);
  assert.equal(calls.createCard[0].provider, 'anthropic');
  assert.equal(calls.createCard[0].repo, REPO);
  assert.equal(calls.createCard[0].name, 'readme-count', 'the name exactly as given, no fleet: prefix');
  assert.equal(r.name, 'readme-count');
  assert.deepEqual(calls.sendCard[0], { key: 'fleet-readme-count', text: base().task, noQueue: true });
  assert.deepEqual(calls.verdictArgs, { provider: 'anthropic' });
  assert.ok(r.opId, 'logged through oplog.act');
});

test('card lane: a provider given is passed through, and headroom is read for THAT provider', async () => {
  const { sp, calls } = harness();
  const r = await sp.spawn(base({ provider: 'codex', model: 'gpt-6-astra' }));
  assert.equal(r.ok, true);
  assert.equal(calls.createCard[0].provider, 'codex');
  assert.equal(calls.createCard[0].model, 'gpt-6-astra');
  assert.deepEqual(calls.verdictArgs, { provider: 'codex' });
});

test('card lane: a card that fell back to another helm is reported, and the task is NOT sent', async () => {
  const { sp, calls } = harness({ createCard: (a) => ({ ok: true, key: a.key, session: { provider: 'codex', repo: a.repo } }) });
  const r = await sp.spawn(base());
  assert.equal(r.ok, false);
  assert.equal(r.status, 'error');
  assert.match(r.reason, /created on codex, not anthropic — the task was NOT sent/);
  assert.equal(calls.sendCard.length, 0);
});

test('card lane: a card that landed in another folder (normalizeRepo fallback) is reported, task not sent', async () => {
  const { sp, calls } = harness({ createCard: (a) => ({ ok: true, key: a.key, session: { provider: 'anthropic', repo: 'C:\\Users\\operator' } }) });
  const r = await sp.spawn(base());
  assert.equal(r.status, 'error');
  assert.match(r.reason, /landed in C:\\Users\\operator, not/);
  assert.equal(calls.sendCard.length, 0);
});

test('card lane: created but the task did not start → partial, never an empty success', async () => {
  const { sp } = harness({ sendCard: () => ({ error: 'unknown session' }) });
  const r = await sp.spawn(base());
  assert.equal(r.ok, false);
  assert.equal(r.status, 'partial');
  assert.match(r.reason, /created; the task did not start: unknown session/);
});

test('card lane: createCard failing is an error by name', async () => {
  const { sp } = harness({ createCard: () => ({ error: 'key exists' }) });
  const r = await sp.spawn(base());
  assert.equal(r.status, 'error');
  assert.match(r.reason, /^card not created: key exists/);
});

/* -- refusals, each by name ------------------------------------------------ */

test('refused: repo not absolute (relative, rooted-without-drive, empty)', async () => {
  const { sp, calls } = harness();
  for (const repo of ['agenthub-hub', '.\\x', '\\Users\\operator', '']) {
    const r = await sp.spawn(base({ repo, opId: `op-${repo}` }));
    assert.equal(r.status, 'refused');
    assert.match(r.reason, /^repo not absolute/);
  }
  assert.equal(calls.createCard.length, 0);
  assert.equal(calls.verdict, 0, 'refused before any machine read');
});

test('refused: repo missing (the fs check)', async () => {
  const { sp } = harness({ isDir: () => ({ ok: false, why: 'not found' }) });
  const r = await sp.spawn(base());
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, `repo missing: ${REPO} (not found)`);
});

/* -- the repo: local drives, the bridge's own roots, the real path ----------- */

const writeProvenLane = (laneFile) => {
  fs.mkdirSync(path.dirname(laneFile), { recursive: true });
  fs.writeFileSync(laneFile, JSON.stringify({ probe: true, at: 5, facts: { argShape: BG_ARG_SHAPE, workerFlags: [] } }));
};

test('refused: UNC shares and \\\\?\\ / \\\\.\\ forms, by name, before any disk read — on both lanes', async () => {
  const { sp, calls, laneFile } = harness();
  writeProvenLane(laneFile);
  const UNC = ['\\\\server\\share\\repo', '//server/share/repo', '\\\\workstation\\c$\\Users\\operator\\Documents\\agenthub-hub'];
  const DEV = ['\\\\?\\C:\\Users\\operator\\Documents\\agenthub-hub', '\\\\.\\C:\\Users\\operator\\x', '//?/C:/Users/operator/x', '\\\\?\\UNC\\server\\share\\repo', '\\\\.\\pipe\\x'];
  let n = 0;
  for (const lane of ['card', 'bg']) {
    for (const repo of UNC) {
      const r = await sp.spawn(base({ lane, repo, opId: `op-u${n++}` }));
      assert.equal(r.status, 'refused');
      assert.equal(r.reason, `UNC repos are not allowed: workers run on local drives — "${repo}"`);
    }
    for (const repo of DEV) {
      const r = await sp.spawn(base({ lane, repo, opId: `op-d${n++}` }));
      assert.equal(r.status, 'refused');
      assert.equal(r.reason, `\\\\?\\ and \\\\.\\ repos are not allowed: workers run on local drives — "${repo}"`);
    }
  }
  assert.equal(calls.isDir, undefined, 'no disk read for a share or a device path');
  assert.equal(calls.realpath, undefined);
  assert.deepEqual([calls.createCard.length, calls.spawnBg.length, calls.verdict], [0, 0, 0]);
});

test('refused: a repo outside the allowed roots never reaches createCard or spawnBg (by its spelling, no disk read)', async () => {
  const { sp, calls, laneFile } = harness();
  writeProvenLane(laneFile);
  let n = 0;
  for (const lane of ['card', 'bg']) {
    for (const repo of ['D:\\work\\repo', 'C:\\Windows\\Temp', 'C:\\Users\\operator-other\\x', 'C:\\Users\\operator\\..\\Public\\x']) {
      const r = await sp.spawn(base({ lane, repo, opId: `op-o${n++}` }));
      assert.equal(r.status, 'refused');
      assert.equal(r.reason, `repo outside the allowed roots (${HOME}) — ${repo}`);
    }
  }
  assert.equal(calls.isDir, undefined);
  assert.deepEqual([calls.createCard.length, calls.spawnBg.length, calls.verdict], [0, 0, 0]);
});

test('refused: a link under the root that RESOLVES outside it (or to a share), by its real path — nothing created', async () => {
  const link = `${HOME}\\Documents\\linked`;
  const map = {
    [link]: 'D:\\elsewhere\\repo',
    [`${HOME}\\Documents\\mapped`]: '\\\\nas\\share\\repo',
    [`${HOME}\\Documents\\device`]: '\\\\?\\Volume{0000}\\repo',
    [`${HOME}\\Documents\\gone`]: null,
  };
  const { sp, calls, laneFile } = harness({ realpath: (p) => (p in map ? map[p] : p) });
  writeProvenLane(laneFile);
  const want = {
    [link]: `repo outside the allowed roots (${HOME}) — ${link} resolves to D:\\elsewhere\\repo`,
    [`${HOME}\\Documents\\mapped`]: `UNC repos are not allowed: workers run on local drives — ${HOME}\\Documents\\mapped resolves to \\\\nas\\share\\repo`,
    [`${HOME}\\Documents\\device`]: `\\\\?\\ and \\\\.\\ repos are not allowed: workers run on local drives — ${HOME}\\Documents\\device resolves to \\\\?\\Volume{0000}\\repo`,
    [`${HOME}\\Documents\\gone`]: `repo unresolved: ${HOME}\\Documents\\gone (its real path could not be read, or the volume did not answer)`,
  };
  let n = 0;
  for (const lane of ['card', 'bg']) {
    for (const [repo, reason] of Object.entries(want)) {
      const r = await sp.spawn(base({ lane, repo, opId: `op-l${n++}` }));
      assert.equal(r.status, 'refused');
      assert.equal(r.reason, reason);
    }
  }
  assert.deepEqual([calls.createCard.length, calls.spawnBg.length, calls.verdict], [0, 0, 0]);
  const thrower = harness({ realpath: () => { throw new Error('EACCES: permission denied'); } });
  const t = await thrower.sp.spawn(base());
  assert.equal(t.reason, `repo unresolved: ${REPO} (EACCES: permission denied)`);
  assert.equal(thrower.calls.createCard.length, 0);
});

test('refused: a REAL junction under the root pointing outside it (the spawner\'s own safe-fs stat + realpath)', { skip: process.platform !== 'win32' && 'junctions are a Windows test' }, async () => {
  // Both folders are temp dirs; the root is the first one's real path (a CI
  // TEMP can be an 8.3 short name), the junction lives inside it, its target
  // is the second. Nothing is spawned: createCard/spawnBg are fakes.
  const inside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetroot-')));
  const out = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetout-')));
  const link = path.join(inside, 'link');
  const real = path.join(inside, 'real');
  fs.mkdirSync(real);
  fs.symlinkSync(out, link, 'junction');
  try {
    const { sp, calls } = harness({ realFs: true, roots: [inside] });
    const r = await sp.spawn(base({ repo: link, opId: 'op-j1' }));
    assert.equal(r.status, 'refused');
    assert.equal(r.reason, `repo outside the allowed roots (${inside}) — ${link} resolves to ${out}`);
    assert.equal(calls.createCard.length, 0);
    const ok = await sp.spawn(base({ repo: real, opId: 'op-j2' }));
    assert.equal(ok.ok, true, ok.reason);
    assert.equal(calls.createCard[0].repo, real, 'a real folder under the root is allowed');
  } finally {
    try { fs.unlinkSync(link); } catch { /* already gone */ }
    fs.rmSync(inside, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('an allowed repo: the RESOLVED real path is what the card, the "landed in" check and the bg worker get', async () => {
  const typed = 'c:\\Users\\operator\\documents\\agenthub-HUB';
  const { sp, calls, laneFile } = harness({ realpath: (p) => (p === typed ? REPO : p) });
  const r = await sp.spawn(base({ repo: typed }));
  assert.equal(r.ok, true, r.reason);
  assert.equal(calls.createCard[0].repo, REPO);
  assert.equal(r.repo, REPO);
  assert.deepEqual(calls.realpath, [typed]);
  writeProvenLane(laneFile);
  const b = await sp.spawn(base({ lane: 'bg', repo: typed, name: 'bg-one', opId: 'op-bg1' }));
  assert.equal(b.ok, true, b.reason);
  assert.equal(calls.spawnBg[0].cwd, REPO, 'the bg worker runs in the resolved folder');
});

test('fail closed: no allowed roots (empty, or none usable) refuses every spawn before anything is read', async () => {
  for (const roots of [[], ['relative\\path', '\\\\server\\share', 42, null]]) {
    const { sp, calls } = harness({ roots });
    const r = await sp.spawn(base());
    assert.equal(r.status, 'refused');
    assert.equal(r.reason, 'no allowed roots configured — not spawning');
    assert.equal(calls.isDir, undefined);
    assert.deepEqual([calls.createCard.length, calls.verdict], [0, 0]);
  }
});

test('the default roots are lib/paths.js\'s (home, this repo, the vault), each named once in the refusal', async () => {
  const paths = require('../paths.js');
  const roots = allowedRoots();
  assert.ok(roots.includes(path.win32.resolve(paths.homeDir)), 'the home folder');
  assert.ok(roots.includes(path.win32.resolve(paths.vaultRoot)), 'the vault');
  assert.ok(roots.some((r) => underRoot(paths.repoRoot, r)), 'this repo sits under a root');
  assert.equal(new Set(roots.map((r) => r.toLowerCase())).size, roots.length, 'no root twice');
  for (const r of roots) assert.equal(roots.some((o) => o !== r && underRoot(r, o)), false, `${r} is not inside another root`);
  const { sp, calls } = harness({ defaultRoots: true });
  const r = await sp.spawn(base({ repo: 'Q:\\nowhere\\repo' }));
  assert.equal(r.reason, `repo outside the allowed roots (${roots.join(', ')}) — Q:\\nowhere\\repo`);
  assert.equal(calls.createCard.length, 0);
});

test('refused: name taken by an older worker that still carries the fleet: prefix', async () => {
  const { sp, calls } = harness({ list: { ok: true, peers: [{ name: 'fleet:readme-count', short: 'abcd1234', sessionId: 'abcd1234-x', status: 'idle' }], cards: [] } });
  const r = await sp.spawn(base());
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'name taken by abcd1234');
  assert.equal(calls.createCard.length, 0);
});

test('an ended session does not hold the name', async () => {
  const { sp } = harness({ list: { ok: true, peers: [{ name: 'fleet:readme-count', short: 'abcd1234', status: 'ended' }], cards: [] } });
  assert.equal((await sp.spawn(base())).ok, true);
});

test('refused: name taken by an existing card (an older, prefixed one)', async () => {
  const { sp } = harness({ list: { ok: true, peers: [], cards: [{ key: 'fleet-readme-count', name: 'fleet:readme-count' }] } });
  const r = await sp.spawn(base());
  assert.equal(r.reason, 'name taken by card fleet-readme-count');
});

test('refused: name taken by a live session with exactly that name (no prefix)', async () => {
  const { sp, calls } = harness({ list: { ok: true, peers: [{ name: 'readme-count', short: 'beef1234', sessionId: 'beef1234-x', status: 'idle' }], cards: [] } });
  const r = await sp.spawn(base());
  assert.equal(r.reason, 'name taken by beef1234');
  assert.equal(calls.createCard.length, 0);
});

test('refused: name taken by a new-style card of that name (case-insensitive)', async () => {
  const { sp } = harness({ list: { ok: true, peers: [], cards: [{ key: 'some-other-key', name: 'README-COUNT' }] } });
  const r = await sp.spawn(base());
  assert.equal(r.reason, 'name taken by card some-other-key');
});

test('the name keeps its case on the card and the answer; only the card key is lower-case', async () => {
  const { sp, calls } = harness();
  const r = await sp.spawn(base({ name: 'SPAWN-TEST' }));
  assert.equal(r.ok, true, r.reason);
  assert.equal(calls.createCard[0].name, 'SPAWN-TEST');
  assert.equal(r.name, 'SPAWN-TEST');
  assert.equal(r.sessionKey, 'fleet-spawn-test', 'the card key is unchanged: fleet-<name>');
});

test('refused: a registry that cannot be read cannot vouch for the name', async () => {
  const { sp } = harness({ list: { ok: false, reason: 'agents --json failed' } });
  const r = await sp.spawn(base());
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /^registry unread: agents --json failed — not spawning a possible duplicate/);
});

test('refused: headroom stop → "headroom: <binding>, <value>, read <age>", verdict attached', async () => {
  const v = { ok: true, status: 'done', verdict: 'stop', binding: '5-hour window', bindingValue: '91%', bindingAge: 'read 4m ago', sentence: 'Stop: …' };
  const { sp, calls } = harness({ verdict: v });
  const r = await sp.spawn(base());
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'headroom: 5-hour window, 91%, read 4m ago');
  assert.equal(r.headroom.verdict, 'stop');
  assert.equal(calls.createCard.length, 0);
});

test('refused: subswitch off, by its own name', async () => {
  const { sp } = harness({ verdict: { ok: true, verdict: 'stop', binding: 'subswitch off', bindingValue: 'on', bindingAge: 'read now' } });
  const r = await sp.spawn(base());
  assert.equal(r.reason, 'subswitch off');
});

test('a tight verdict still spawns, and says so on the answer', async () => {
  const { sp } = harness({ verdict: { ok: true, verdict: 'tight', binding: 'meter unread', bindingValue: '?', sentence: 'Tight: …' } });
  const r = await sp.spawn(base());
  assert.equal(r.ok, true);
  assert.equal(r.headroom.binding, 'meter unread');
});

test('refused: an unread verdict is not a go', async () => {
  const { sp, calls } = harness({ verdict: { ok: false, reason: 'overview threw' } });
  const r = await sp.spawn(base());
  assert.equal(r.reason, 'headroom unread: overview threw');
  assert.equal(calls.createCard.length, 0);
});

test('refused: opId, lane, name and task are required, by name', async () => {
  const { sp } = harness();
  assert.match((await sp.spawn(base({ opId: null }))).reason, /^opId required/);
  assert.match((await sp.spawn(base({ lane: 'tmux' }))).reason, /^lane must be card or bg \(got tmux\)/);
  assert.equal((await sp.spawn(base({ name: '' }))).reason, 'name required');
  assert.match((await sp.spawn(base({ name: 'has space' }))).reason, /^name not usable/);
  assert.match((await sp.spawn(base({ task: '  ' }))).reason, /^task required/);
});

/* -- opId idempotency -------------------------------------------------------- */

test('a repeated opId returns the first receipt and starts nothing new', async () => {
  const { sp, calls } = harness();
  const a = await sp.spawn(base({ opId: 'op-same' }));
  const b = await sp.spawn(base({ opId: 'op-same' }));
  assert.equal(a.ok, true);
  assert.equal(b.repeat, true);
  assert.equal(b.sessionKey, a.sessionKey);
  assert.equal(calls.createCard.length, 1, 'one card, not two');
  assert.equal(calls.sendCard.length, 1);
});

test('a refusal is not a receipt: the same opId runs once the reason clears', async () => {
  let missing = true;
  const { sp, calls } = harness({ isDir: () => (missing ? { ok: false, why: 'not found' } : { ok: true }) });
  assert.equal((await sp.spawn(base({ opId: 'op-retry' }))).status, 'refused');
  missing = false;
  assert.equal((await sp.spawn(base({ opId: 'op-retry' }))).ok, true);
  assert.equal(calls.createCard.length, 1);
});

test('one spawn per name at a time: a concurrent second spawn of that name is refused', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { sp } = harness({ createCard: async (a) => { await gate; return { ok: true, key: a.key, session: { provider: a.provider, repo: a.repo } }; } });
  const first = sp.spawn(base({ opId: 'op-1' }));
  await new Promise((r) => setImmediate(r));
  const second = await sp.spawn(base({ opId: 'op-2' }));
  assert.equal(second.status, 'refused');
  assert.match(second.reason, /^name taken by a spawn in flight \(op-1\)/);
  release();
  assert.equal((await first).ok, true);
});

/* -- the bg lane ------------------------------------------------------------- */

test('bg lane: refused "bg lane not proven" while bg-lane.json is absent — and the probe is NOT run', async () => {
  const { sp, calls } = harness();
  const r = await sp.spawn(base({ lane: 'bg' }));
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /^bg lane not proven: no probe has run/);
  assert.equal(calls.spawnBg.length, 0);
  assert.deepEqual(calls.probe, [], 'spawn() never calls the probe');
});

test('bg lane: refused while bg-lane.json says probe:false', async () => {
  const { sp, calls, laneFile } = harness();
  fs.mkdirSync(path.dirname(laneFile), { recursive: true });
  fs.writeFileSync(laneFile, JSON.stringify({ probe: false, at: 5, facts: { failed: 'resume: exit 0, documented 1' } }));
  const r = await sp.spawn(base({ lane: 'bg' }));
  assert.match(r.reason, /^bg lane not proven: the probe at .* did not pass: resume: exit 0, documented 1/);
  assert.equal(calls.spawnBg.length, 0);
  assert.deepEqual(calls.probe, []);
});

test('bg lane: proven → cwd = the repo, the REAL -n name keeps the fleet: namespace (the SendMessage gate registry), the brief as the prompt, drivable:false', async () => {
  const { sp, calls, laneFile } = harness();
  fs.mkdirSync(path.dirname(laneFile), { recursive: true });
  fs.writeFileSync(laneFile, JSON.stringify({ probe: true, at: 5, facts: { argShape: BG_ARG_SHAPE, workerFlags: ['--dangerously-skip-permissions'] } }));
  const r = await sp.spawn(base({ lane: 'bg' }));
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.lane, 'bg');
  assert.equal(r.drivable, false);
  assert.equal(r.sessionId, 'aaaaaaaa-1111-4111-8111-111111111111');
  assert.equal(r.pid, 4242);
  assert.match(r.followUp, /SendMessage .* Stop hook/);
  // The native CLI session name (what really lands in ~/.claude/sessions)
  // keeps the fleet: prefix, so a bg worker can never register under a name
  // identical to one of Lenny's own allow-listed human session names.
  assert.deepEqual(calls.spawnBg[0], { cwd: REPO, name: 'fleet:readme-count', prompt: base().task, flags: ['--dangerously-skip-permissions'] });
  assert.equal(r.name, 'readme-count', 'the returned/display name still matches the card lane (unprefixed)');
  assert.deepEqual(calls.probe, []);
});

test('bg lane: a spawn that printed no id is partial, never a made-up id', async () => {
  const { sp, laneFile } = harness({ spawnBg: () => ({ ok: true, sessionId: null, pid: 7 }) });
  fs.mkdirSync(path.dirname(laneFile), { recursive: true });
  fs.writeFileSync(laneFile, JSON.stringify({ probe: true, at: 5, facts: { argShape: BG_ARG_SHAPE } }));
  const r = await sp.spawn(base({ lane: 'bg' }));
  assert.equal(r.status, 'partial');
  assert.match(r.reason, /no session id was printed/);
});

test('bg lane: a probe that proved another argument shape does not open the lane', async () => {
  const { sp, calls, laneFile } = harness();
  fs.mkdirSync(path.dirname(laneFile), { recursive: true });
  fs.writeFileSync(laneFile, JSON.stringify({ probe: true, at: 5, facts: { workerFlags: [] } }));
  const r = await sp.spawn(base({ lane: 'bg' }));
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /^bg lane not proven: the probe at .* proved the argument shape "\?", not "bg -n <name> \[flags\] -- <prompt>"/);
  assert.equal(calls.spawnBg.length, 0);
});

test('bg lane: a non-Claude provider is refused by name', async () => {
  const { sp } = harness();
  const r = await sp.spawn(base({ lane: 'bg', provider: 'codex' }));
  assert.match(r.reason, /^bg lane needs the Claude CLI/);
});

test('buildBgArgs: --bg -n <name>, the prompt LAST and positional after --, never -p', () => {
  const a = buildBgArgs({ name: 'fleet:x', prompt: 'do "the" thing', flags: ['--dangerously-skip-permissions'] });
  assert.deepEqual(a, ['--bg', '-n', 'fleet:x', '--dangerously-skip-permissions', '--', 'do "the" thing']);
  assert.ok(!a.includes('-p') && !a.includes('--print'));
  // A brief that opens with a markdown bullet sits after --, never read as an option.
  const b = buildBgArgs({ name: 'fleet:x', prompt: '- fix the bug\n- add tests' });
  assert.deepEqual(b.slice(-2), ['--', '- fix the bug\n- add tests']);
});

test('makeSpawnBg: hidden, piped, no shell, cwd on the spawn, the printed id parsed (fake spawn, no claude)', async () => {
  const seen = [];
  const fakeSpawn = (cmd, args, opts) => {
    seen.push({ cmd, args, opts });
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 999; c.kill = () => {};
    setImmediate(() => { c.stdout.emit('data', 'Started background session bbbbbbbb-2222-4222-8222-222222222222\n'); c.emit('close', 0); });
    return c;
  };
  const spawnBg = makeSpawnBg({ cli: 'C:\\fake\\claude.exe', spawnFn: fakeSpawn, env: { X: '1' } });
  const r = await spawnBg({ cwd: REPO, name: 'fleet:y', prompt: 'brief', flags: [] });
  assert.equal(r.ok, true);
  assert.equal(r.sessionId, 'bbbbbbbb-2222-4222-8222-222222222222');
  assert.equal(seen[0].cmd, 'C:\\fake\\claude.exe');
  assert.deepEqual(seen[0].args, ['--bg', '-n', 'fleet:y', '--', 'brief']);
  assert.equal(seen[0].opts.cwd, REPO);
  assert.equal(seen[0].opts.windowsHide, true);
  assert.equal(seen[0].opts.shell, false);
  assert.deepEqual(seen[0].opts.stdio, ['ignore', 'pipe', 'pipe']);
});

/* -- the probe gate ---------------------------------------------------------- */

const okSteps = {
  spawn: () => ({ ok: true, sessionId: 'cccccccc-3333-4333-8333-333333333333', flagArgs: ['--dangerously-skip-permissions', '--mcp-config', 'm.json', '--append-system-prompt-file', 'a.md'] }),
  listed: () => ({ ok: true, kind: 'background' }),
  resume: () => ({ ok: true, code: 1 }),
  stop: () => ({ ok: true }),
  rm: () => ({ ok: true }),
};

test('probeBg: every step passes → bg-lane.json probe:true with the facts, and the lane opens', async () => {
  const { sp, laneFile, calls } = harness({ probeSteps: okSteps });
  const r = await sp.probeBg({ cwd: 'C:\\probe', opId: 'probe-1' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.probe, true);
  assert.equal(r.facts.argShape, BG_ARG_SHAPE, 'the proven argv shape is recorded');
  assert.deepEqual(calls.probe, ['spawn', 'listed', 'resume', 'stop', 'rm']);
  const j = JSON.parse(fs.readFileSync(laneFile, 'utf8'));
  assert.equal(j.probe, true);
  assert.deepEqual(j.facts.flags.accepted, ['--dangerously-skip-permissions', '--mcp-config', '--append-system-prompt-file']);
  assert.deepEqual(j.facts.workerFlags, ['--dangerously-skip-permissions']);
  assert.equal(sp.bgLane().proven, true);
});

test('probeBg: a resume that does NOT exit 1 fails the gate by name, and still stops + rms the worker', async () => {
  const { sp, laneFile, calls } = harness({ probeSteps: { ...okSteps, resume: () => ({ ok: true, code: 0 }) } });
  const r = await sp.probeBg({ opId: 'probe-2' });
  assert.equal(r.probe, false);
  assert.match(r.reason, /resume: exit 0, documented 1; the bg lane stays off/);
  assert.ok(calls.probe.includes('stop') && calls.probe.includes('rm'), 'cleanup ran after the failure');
  assert.equal(JSON.parse(fs.readFileSync(laneFile, 'utf8')).probe, false);
  assert.equal(sp.bgLane().proven, false);
});

test('probeBg: listed as anything but background fails', async () => {
  const { sp } = harness({ probeSteps: { ...okSteps, listed: () => ({ ok: true, kind: 'interactive' }) } });
  const r = await sp.probeBg({ opId: 'probe-3' });
  assert.equal(r.probe, false);
  assert.match(r.reason, /listed as kind interactive, not background/);
});

test('probeBg: a flag the probe never passed is "untested", not accepted — the gate fails', async () => {
  const { sp } = harness({ probeSteps: { ...okSteps, spawn: () => ({ ok: true, sessionId: 'cccccccc-3333-4333-8333-333333333333', flagArgs: ['--dangerously-skip-permissions'] }) } });
  const r = await sp.probeBg({ opId: 'probe-4' });
  assert.equal(r.probe, false);
  assert.match(r.reason, /flags: not tested on --bg: --mcp-config, --append-system-prompt-file/);
});

test('probeBg: a step that is not wired is default FAIL', async () => {
  const dir = tmp();
  const sp = createSpawner({ bgProbe: {}, bgLaneFile: path.join(dir, 'bg-lane.json'), now: () => 1 });
  const r = await sp.probeBg();
  assert.equal(r.probe, false);
  assert.match(r.reason, /spawn: not wired/);
});

test('probeBg: an opId is required with the log wired, a repeat returns the first receipt, and a second probe while one runs is refused', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { sp, calls } = harness({ probeSteps: { ...okSteps, spawn: async () => { await gate; return okSteps.spawn(); } } });
  const none = await sp.probeBg();
  assert.equal(none.status, 'refused');
  assert.match(none.reason, /^opId required: without one a double tap runs two probes/);
  const first = sp.probeBg({ opId: 'probe-a' });
  await new Promise((r) => setImmediate(r));
  const second = await sp.probeBg({ opId: 'probe-b' });
  assert.equal(second.status, 'refused');
  assert.match(second.reason, /^a bg probe is already running \(probe-a\)/);
  release();
  const a = await first;
  assert.equal(a.ok, true, a.reason);
  const again = await sp.probeBg({ opId: 'probe-a' });
  assert.equal(again.repeat, true, 'a retried frame returns the first receipt');
  assert.equal(calls.probe.filter((s) => s === 'spawn').length, 1, 'one probe spawn, never two');
});

/* -- review fixes: provider, card brief length, one key in flight ------------- */

test('provider: lower-cased, an unknown one refused by name before anything; an unavailable one refused before the card', async () => {
  const providers = { known: () => ['anthropic', 'codex', 'grok'], available: (id) => id !== 'grok' };
  const { sp, calls } = harness({ providers });
  const u = await sp.spawn(base({ provider: 'Claude' }));
  assert.equal(u.status, 'refused');
  assert.equal(u.reason, 'provider unknown: Claude (known: anthropic, codex, grok)');
  assert.equal(calls.verdict, 0, 'refused before the headroom read');
  assert.equal(calls.createCard.length, 0);
  const c = await sp.spawn(base({ provider: 'Codex', opId: 'op-codex' }));
  assert.equal(c.ok, true, c.reason);
  assert.equal(calls.createCard[0].provider, 'codex');
  const g = await sp.spawn(base({ provider: 'grok', opId: 'op-grok' }));
  assert.equal(g.status, 'refused');
  assert.match(g.reason, /^provider unavailable: grok cannot take a turn right now — no card was made/);
  assert.equal(g.headroom.verdict, 'go', 'the verdict rides it');
  assert.equal(calls.createCard.length, 1);
});

test('a card that landed on another helm is deleted (or named as left behind), never orphaned silently', async () => {
  const wrong = (a) => ({ ok: true, key: a.key, session: { provider: 'codex', repo: a.repo } });
  const { sp, calls } = harness({ createCard: wrong });
  const r = await sp.spawn(base());
  assert.equal(r.status, 'error');
  assert.match(r.reason, /created on codex, not anthropic — the task was NOT sent; card fleet-readme-count was deleted$/);
  assert.deepEqual(calls.deleteCard, [{ key: 'fleet-readme-count' }]);
  const left = harness({ createCard: wrong, deleteCard: () => ({ error: 'unknown session' }) });
  const r2 = await left.sp.spawn(base());
  assert.match(r2.reason, /card fleet-readme-count was left behind \(delete failed: unknown session\) — delete it on the phone$/);
});

test('card lane: a brief over the card cap is refused by name, never cut silently', async () => {
  const { sp, calls } = harness();
  const r = await sp.spawn(base({ task: 'x'.repeat(CARD_PROMPT_MAX + 1) }));
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, `task too long for a card turn (${CARD_PROMPT_MAX + 1} chars, limit ${CARD_PROMPT_MAX}) — the card would keep only the first ${CARD_PROMPT_MAX}`);
  assert.equal(calls.createCard.length, 0);
  assert.equal((await sp.spawn(base({ task: 'x'.repeat(CARD_PROMPT_MAX), opId: 'op-max' }))).ok, true, 'exactly the cap passes');
});

test('two names that map to one card key are one spawn in flight', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { sp, calls } = harness({ createCard: async (a) => { await gate; return { ok: true, key: a.key, session: { provider: a.provider, repo: a.repo } }; } });
  const first = sp.spawn(base({ name: 'a.b', opId: 'op-dot' }));
  await new Promise((r) => setImmediate(r));
  const second = await sp.spawn(base({ name: 'a_b', opId: 'op-under' }));
  assert.equal(second.status, 'refused');
  assert.equal(second.reason, 'name taken by a spawn in flight (op-dot)');
  release();
  assert.equal((await first).ok, true);
  assert.equal(calls.createCard.length, 1);
});

/* -- helpers ------------------------------------------------------------------ */

test('isAbsoluteRepo and cardKeyFor', () => {
  assert.equal(isAbsoluteRepo('C:\\x'), true);
  assert.equal(isAbsoluteRepo('C:/MothershipVault'), true);
  assert.equal(isAbsoluteRepo('\\\\server\\share\\x'), false, 'a share is not a local drive');
  assert.equal(isAbsoluteRepo('\\\\?\\C:\\x'), false, 'a device form is not a plain drive path');
  assert.equal(isAbsoluteRepo('\\x'), false);
  assert.equal(isAbsoluteRepo('x'), false);
  assert.equal(cardKeyFor('Readme_Count.v2'), 'fleet-readme-count-v2');
});
