'use strict';
// GPT parity: ~/.codex/AGENTS.md must carry the same house rules as CLAUDE.md,
// without ever eating the hand-written Codex notes underneath.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sync = require('./agents-md-sync');

function freshHome({ claudeMd = null, agentsMd = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agsync-'));
  if (claudeMd != null) {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), claudeMd);
  }
  if (agentsMd != null) {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), agentsMd);
  }
  return home;
}
const readAgents = (home) => fs.readFileSync(sync.agentsMdPath(home), 'utf8');

test('mirrors CLAUDE.md and keeps a pre-existing hand-written file', async () => {
  const home = freshHome({ claudeMd: '# Rules\n\nAlways end in plain English.\n', agentsMd: '# Vault memory\n\nHand-written note.\n' });
  const r = await sync.sync({ home });
  assert.strictEqual(r.wrote, true);
  const out = readAgents(home);
  assert.match(out, /Always end in plain English\./);
  assert.match(out, /Hand-written note\./);
});

test('is a no-op when already current', async () => {
  const home = freshHome({ claudeMd: '# Rules\n\nOne rule.\n' });
  await sync.sync({ home });
  assert.strictEqual((await sync.sync({ home })).wrote, false);
});

test('a changed CLAUDE.md replaces the mirror and never duplicates local notes', async () => {
  const home = freshHome({ claudeMd: '# Rules\n\nOld rule.\n', agentsMd: 'Hand-written note.\n' });
  await sync.sync({ home });
  fs.writeFileSync(sync.claudeMdPath(home), '# Rules\n\nNew rule.\n');
  assert.strictEqual((await sync.sync({ home })).wrote, true);
  const out = readAgents(home);
  assert.match(out, /New rule\./);
  assert.doesNotMatch(out, /Old rule\./, 'stale mirror must be replaced, not appended');
  assert.strictEqual((out.match(/Hand-written note\./g) || []).length, 1);
});

test('no CLAUDE.md writes nothing at all', async () => {
  const home = freshHome({});
  const r = await sync.sync({ home });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fs.existsSync(sync.agentsMdPath(home)), false);
});

test('an empty CLAUDE.md never blanks an existing AGENTS.md', async () => {
  const home = freshHome({ claudeMd: '   \n', agentsMd: 'Hand-written note.\n' });
  const r = await sync.sync({ home });
  assert.strictEqual(r.wrote, false);
  assert.match(readAgents(home), /Hand-written note\./);
});
