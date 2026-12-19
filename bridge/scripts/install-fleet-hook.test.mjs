// Tests for install-fleet-hook.mjs. Every run works on a TEMP copy of a
// settings file shaped like Lenny's real ~/.claude/settings.json (three
// existing hook groups with powershell commands, enabledPlugins,
// modelSettings …). The real file is hashed before and after to prove no test
// ever touched it; USERPROFILE/HOME point at the temp dir so no default path
// can land in the real home either.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { unifiedDiff, planUninstall, isOurs, backupIsClean, EVENTS } from './install-fleet-hook.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'install-fleet-hook.mjs');
const REAL = path.join(os.homedir(), '.claude', 'settings.json');
const sha = (f) => { try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return 'absent'; } };
const realBefore = sha(REAL);
const realReceipt = path.join(os.homedir(), '.mothership', 'fleet-hook-install.json');
const realReceiptBefore = sha(realReceipt);

// Same shape (and same LF, 2-space, trailing-newline style) as the real file.
const FIXTURE = {
  cleanupPeriodDays: 90,
  env: { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' },
  model: 'opus',
  hooks: {
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'powershell -ExecutionPolicy Bypass -NoProfile -File "C:/Users/x/.claude/hooks/toolbelt-radar.ps1"' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'powershell -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:/Users/x/.claude/hooks/claude-notify.ps1" -Status done' }] }],
    Notification: [{ hooks: [{ type: 'command', command: 'powershell -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:/Users/x/.claude/hooks/claude-notify.ps1" -Status input' }] }],
  },
  enabledPlugins: { 'stripe@claude-plugins-official': true, 'github@claude-plugins-official': false },
  extraKnownMarketplaces: { 'claude-for-legal': { source: { source: 'github', repo: 'anthropics/claude-for-legal' } } },
  modelSettings: { 'claude-opus-5': { effortLevel: 'high' }, 'claude-haiku-4-5': { effortLevel: 'medium' } },
  autoUpdatesChannel: 'latest',
  tui: 'fullscreen',
  theme: 'dark',
  switchModelsOnFlag: false,
};
const FIXTURE_TEXT = JSON.stringify(FIXTURE, null, 2) + '\n';

const roots = [];
function sandbox(text = FIXTURE_TEXT) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-hook-install-'));
  roots.push(dir);
  const settings = path.join(dir, 'settings.json');
  fs.writeFileSync(settings, text);
  const receipt = path.join(dir, 'mothership', 'fleet-hook-install.json');
  // runRaw passes only what it is given (plus --receipt), so the default
  // --node/--script can be checked; run pins both for stable fixtures.
  const runRaw = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, '--receipt', receipt, ...args],
      { encoding: 'utf8', env: { ...process.env, USERPROFILE: dir, HOME: dir } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const run = (...extra) => runRaw('--settings', settings,
    '--node', 'C:/Program Files/nodejs/node.exe', '--script', 'C:/repo/bridge/scripts/fleet-event-hook.mjs', ...extra);
  const backups = () => fs.readdirSync(dir).filter((n) => n.startsWith('settings.json.bak-'));
  return { dir, settings, receipt, run, runRaw, backups };
}
const OURS = { hooks: [{ type: 'command', command: 'C:/Program Files/nodejs/node.exe', args: ['C:/repo/bridge/scripts/fleet-event-hook.mjs'], async: true, timeout: 5 }] };

after(() => {
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
  assert.equal(sha(REAL), realBefore, 'the REAL ~/.claude/settings.json was never touched');
  assert.equal(sha(realReceipt), realReceiptBefore, 'the REAL install receipt was never touched');
});

test('install adds 6 new groups at the end and leaves the existing groups identical', () => {
  const s = sandbox();
  const r = s.run();
  assert.equal(r.code, 0, r.err);
  for (const ev of EVENTS) assert.match(r.out, new RegExp(`^${ev}: added$`, 'm'));
  assert.match(r.out, /^backup: .*settings\.json\.bak-\d{8}-\d{6}/m);
  const now = JSON.parse(fs.readFileSync(s.settings, 'utf8'));
  // Existing groups: same position, same JSON.
  for (const ev of ['UserPromptSubmit', 'Stop', 'Notification']) {
    assert.equal(now.hooks[ev].length, 2, `${ev}: one old group + ours`);
    assert.equal(JSON.stringify(now.hooks[ev][0]), JSON.stringify(FIXTURE.hooks[ev][0]), `${ev}: old group untouched`);
  }
  for (const ev of ['StopFailure', 'SessionStart', 'SessionEnd']) assert.equal(now.hooks[ev].length, 1);
  let ours = 0;
  for (const ev of EVENTS) {
    const g = now.hooks[ev].at(-1);
    assert.deepEqual(g, { hooks: [{ type: 'command', command: 'C:/Program Files/nodejs/node.exe', args: ['C:/repo/bridge/scripts/fleet-event-hook.mjs'], async: true, timeout: 5 }] });
    ours++;
  }
  assert.equal(ours, 6);
  // Everything outside hooks is unchanged, key order included.
  const strip = (o) => JSON.stringify({ ...o, hooks: undefined });
  assert.equal(strip(now), strip(FIXTURE));
  // Backup is the original bytes; receipt records the written hash.
  assert.equal(s.backups().length, 1);
  assert.ok(fs.readFileSync(path.join(s.dir, s.backups()[0])).equals(Buffer.from(FIXTURE_TEXT)));
  const rc = JSON.parse(fs.readFileSync(s.receipt, 'utf8'));
  assert.equal(rc.writtenSha256, sha(s.settings));
  assert.deepEqual(rc.events, EVENTS);
  assert.equal(rc.script, 'C:/repo/bridge/scripts/fleet-event-hook.mjs');
  assert.ok(rc.at && rc.backup && rc.node && rc.settings);
  // File style kept: 2-space, LF, trailing newline.
  const text = fs.readFileSync(s.settings, 'utf8');
  assert.ok(!text.includes('\r'));
  assert.ok(text.endsWith('}\n'));
  assert.equal(text, JSON.stringify(now, null, 2) + '\n');
});

test('install twice: no change, "already installed" ×6, no second backup', () => {
  const s = sandbox();
  assert.equal(s.run().code, 0);
  const bytes = fs.readFileSync(s.settings);
  const rc = fs.readFileSync(s.receipt);
  const r = s.run();
  assert.equal(r.code, 0, r.err);
  assert.equal((r.out.match(/: already installed$/gm) || []).length, 6);
  assert.match(r.out, /nothing to write — no backup taken/);
  assert.ok(fs.readFileSync(s.settings).equals(bytes), 'settings bytes unchanged');
  assert.ok(fs.readFileSync(s.receipt).equals(rc), 'receipt unchanged');
  assert.equal(s.backups().length, 1);
});

test('--dry-run writes nothing and prints a unified diff naming the hook script', () => {
  const s = sandbox();
  const r = s.run('--dry-run');
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.readFileSync(s.settings).equals(Buffer.from(FIXTURE_TEXT)), 'settings untouched');
  assert.equal(s.backups().length, 0, 'no backup');
  assert.equal(fs.existsSync(s.receipt), false, 'no receipt');
  assert.match(r.out, /^--- /m);
  assert.match(r.out, /^\+\+\+ /m);
  assert.match(r.out, /^@@ -\d+,\d+ \+\d+,\d+ @@$/m);
  assert.match(r.out, /^\+.*fleet-event-hook\.mjs/m);
  assert.match(r.out, /would back up to .*settings\.json\.bak-\d{8}-\d{6}/);
  // No existing line is removed except a closing brace gaining a comma.
  const minus = r.out.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
  for (const l of minus) assert.match(l, /^-\s*[}\]]$/, `only bracket lines change: ${l}`);
});

test('--uninstall right after install restores the ORIGINAL bytes and removes the receipt', () => {
  const s = sandbox();
  assert.equal(s.run().code, 0);
  assert.notEqual(fs.readFileSync(s.settings, 'utf8'), FIXTURE_TEXT);
  const r = s.run('--uninstall');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /restored .* byte for byte/);
  assert.ok(fs.readFileSync(s.settings).equals(Buffer.from(FIXTURE_TEXT)), 'original bytes exactly');
  assert.equal(fs.existsSync(s.receipt), false, 'receipt removed');
});

test('--uninstall after an unrelated edit removes only our hook objects and keeps the edit', () => {
  const s = sandbox();
  assert.equal(s.run().code, 0);
  const edited = JSON.parse(fs.readFileSync(s.settings, 'utf8'));
  edited.theme = 'light';
  edited.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo mine' }] });
  // A mixed group: our object beside someone else's must leave theirs behind.
  edited.hooks.SessionStart[0].hooks.push({ type: 'command', command: 'echo also-mine' });
  fs.writeFileSync(s.settings, JSON.stringify(edited, null, 2) + '\n');
  const r = s.run('--uninstall');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /settings changed since install — removed the fleet hook objects only \(6\); backup kept at .*\.bak-/);
  const now = JSON.parse(fs.readFileSync(s.settings, 'utf8'));
  assert.equal(now.theme, 'light');
  assert.ok(!JSON.stringify(now).includes('fleet-event-hook.mjs'));
  assert.deepEqual(now.hooks.Stop, [FIXTURE.hooks.Stop[0], { hooks: [{ type: 'command', command: 'echo mine' }] }]);
  assert.deepEqual(now.hooks.SessionStart, [{ hooks: [{ type: 'command', command: 'echo also-mine' }] }]);
  for (const ev of ['StopFailure', 'SessionEnd']) assert.equal(now.hooks[ev], undefined, `${ev}: emptied group dropped`);
  assert.deepEqual(now.hooks.UserPromptSubmit, FIXTURE.hooks.UserPromptSubmit);
  assert.deepEqual(now.hooks.Notification, FIXTURE.hooks.Notification);
  assert.equal(fs.existsSync(s.receipt), false);
  assert.equal(s.backups().length, 1, 'backup kept');
});

test('--uninstall with nothing installed changes nothing; --dry-run --uninstall writes nothing', () => {
  const s = sandbox();
  const r = s.run('--uninstall');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /nothing to uninstall/);
  assert.ok(fs.readFileSync(s.settings).equals(Buffer.from(FIXTURE_TEXT)));
  assert.equal(s.run().code, 0);
  const bytes = fs.readFileSync(s.settings);
  const d = s.run('--dry-run', '--uninstall');
  assert.equal(d.code, 0, d.err);
  assert.match(d.out, /would restore .* byte for byte/);
  assert.ok(fs.readFileSync(s.settings).equals(bytes), 'dry-run uninstall wrote nothing');
  assert.equal(fs.existsSync(s.receipt), true);
});

test('a settings file that does not parse is refused by name and left alone', () => {
  const s = sandbox();
  fs.writeFileSync(s.settings, '{ "hooks": { oops ');
  const r = s.run();
  assert.equal(r.code, 2);
  assert.match(r.err, /refused: settings\.json does not parse/);
  assert.equal(r.out, '');
  assert.equal(fs.readFileSync(s.settings, 'utf8'), '{ "hooks": { oops ');
  assert.equal(s.backups().length, 0);
  const bad = sandbox();
  fs.writeFileSync(bad.settings, JSON.stringify({ hooks: { Stop: { not: 'an array' } } }, null, 2) + '\n');
  const r2 = bad.run();
  assert.equal(r2.code, 2);
  assert.match(r2.err, /hooks\.Stop is not an array/);
  const missing = sandbox();
  fs.rmSync(missing.settings);
  const r3 = missing.run();
  assert.equal(r3.code, 2);
  assert.match(r3.err, /settings file unreadable/);
  assert.equal(fs.existsSync(missing.settings), false, 'a missing file is not created');
});

test('helpers: isOurs matches args or command; diff is empty for equal text', () => {
  assert.equal(isOurs({ command: 'node', args: ['C:/x/fleet-event-hook.mjs'] }), true);
  assert.equal(isOurs({ command: 'node C:/x/fleet-event-hook.mjs' }), true);
  assert.equal(isOurs({ command: 'powershell -File claude-notify.ps1' }), false);
  assert.equal(unifiedDiff('a\nb\n', 'a\nb\n'), '');
  const d = unifiedDiff('a\nb\nc\n', 'a\nB\nc\n', { from: 'x', to: 'y' });
  assert.equal(d, '--- x\n+++ y\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n');
  assert.equal(planUninstall({ model: 'opus' }).removed, 0);
});

test('a permissions rule naming the hook script does not block the byte-for-byte restore', () => {
  const text = JSON.stringify({ permissions: { allow: ['Bash(node C:/x/fleet-event-hook.mjs:*)'] } }, null, 2) + '\n';
  const s = sandbox(text);
  assert.equal(s.run().code, 0);
  const r = s.run('--uninstall');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /restored .* byte for byte/);
  assert.ok(fs.readFileSync(s.settings).equals(Buffer.from(text)), 'original bytes exactly, no "hooks": {} left behind');
  assert.equal(fs.existsSync(s.receipt), false);
});

test('partial uninstall keeps pre-existing empty arrays and drops only what install created', () => {
  // With a receipt (settings edited since install): SessionEnd/PreToolUse were
  // [] before install, so both stay []; the arrays install created go.
  const pre = { hooks: { SessionEnd: [], PreToolUse: [] } };
  const a = sandbox(JSON.stringify(pre, null, 2) + '\n');
  assert.equal(a.run().code, 0);
  const ed = JSON.parse(fs.readFileSync(a.settings, 'utf8')); ed.theme = 'light';
  fs.writeFileSync(a.settings, JSON.stringify(ed, null, 2) + '\n');
  assert.equal(a.run('--uninstall').code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(a.settings, 'utf8')), { ...pre, theme: 'light' });
  // No receipt: an array we emptied goes (unknowable), an untouched [] stays.
  const b = sandbox(JSON.stringify(pre, null, 2) + '\n');
  assert.equal(b.run().code, 0);
  fs.rmSync(b.receipt);
  const r = b.run('--uninstall');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^no install receipt — removed the fleet hook objects only \(6\); \(no backup on record\)$/m);
  assert.deepEqual(JSON.parse(fs.readFileSync(b.settings, 'utf8')), { hooks: { PreToolUse: [] } });
  // No hooks key before install + an edit since: the hooks object install made goes too.
  const c = sandbox(JSON.stringify({ model: 'opus' }, null, 2) + '\n');
  assert.equal(c.run().code, 0);
  const ec = JSON.parse(fs.readFileSync(c.settings, 'utf8')); ec.theme = 'light';
  fs.writeFileSync(c.settings, JSON.stringify(ec, null, 2) + '\n');
  assert.equal(c.run('--uninstall').code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.settings, 'utf8')), { model: 'opus', theme: 'light' });
});

test('uninstall with the backup deleted says "backup missing" and names no file as kept', () => {
  const s = sandbox();
  assert.equal(s.run().code, 0);
  const bk = path.join(s.dir, s.backups()[0]);
  fs.rmSync(bk);
  const r = s.run('--uninstall');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^backup missing — removed the fleet hook objects only \(6\); \(backup missing: .*\.bak-.*\)$/m);
  assert.doesNotMatch(r.out, /backup kept at/);
  // created + hadHooks in the receipt make the surgical path land on the original too.
  assert.ok(fs.readFileSync(s.settings).equals(Buffer.from(FIXTURE_TEXT)), 'original bytes');
  assert.equal(fs.existsSync(s.receipt), false);
});

test('a receipt for another settings file is neither used nor removed', () => {
  const s = sandbox();
  assert.equal(s.run().code, 0);
  const other = path.join(s.dir, 'other.json');
  fs.copyFileSync(s.settings, other);
  const r = s.runRaw('--settings', other, '--uninstall');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^the install receipt is for .*settings\.json — removed the fleet hook objects only \(6\)/m);
  assert.ok(!fs.readFileSync(other, 'utf8').includes('fleet-event-hook.mjs'));
  assert.equal(fs.existsSync(s.receipt), true, 'receipt for settings.json kept');
  const r2 = s.run('--uninstall');
  assert.match(r2.out, /restored .* byte for byte/);
  assert.ok(fs.readFileSync(s.settings).equals(Buffer.from(FIXTURE_TEXT)));
});

test('default --node/--script: this node, an absolute forward-slash path to the repo hook', () => {
  const s = sandbox();
  const r = s.runRaw('--settings', s.settings);
  assert.equal(r.code, 0, r.err);
  const g = JSON.parse(fs.readFileSync(s.settings, 'utf8')).hooks.Stop.at(-1).hooks[0];
  assert.equal(g.command, process.execPath);
  assert.equal(g.args.length, 1);
  assert.ok(path.isAbsolute(g.args[0]), g.args[0]);
  assert.ok(!g.args[0].includes('\\'), `no backslash: ${g.args[0]}`);
  assert.match(g.args[0], /\/bridge\/scripts\/fleet-event-hook\.mjs$/);
  assert.equal(g.args[0], path.join(HERE, 'fleet-event-hook.mjs').replace(/\\/g, '/'));
});

test('install over a partial install, then uninstall: no fleet hook left, other groups kept', () => {
  const pre = structuredClone(FIXTURE);
  pre.hooks.Stop.push(structuredClone(OURS));
  const text = JSON.stringify(pre, null, 2) + '\n';
  const s = sandbox(text);
  const r = s.run();
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Stop: already installed$/m);
  assert.equal((r.out.match(/: added$/gm) || []).length, 5);
  const u = s.run('--uninstall');
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /^the backup already held fleet hooks — removed the fleet hook objects only \(6\); backup kept at /m);
  const now = JSON.parse(fs.readFileSync(s.settings, 'utf8'));
  assert.ok(!JSON.stringify(now).includes('fleet-event-hook.mjs'));
  assert.deepEqual(now, FIXTURE, 'the three original groups kept, everything else intact');
  assert.equal(s.backups().length, 1);
  assert.ok(fs.readFileSync(path.join(s.dir, s.backups()[0])).equals(Buffer.from(text)), 'backup = the partial file');
});

test('BOM + CRLF are preserved through install and restored byte for byte', () => {
  const text = '\uFEFF' + FIXTURE_TEXT.replace(/\n/g, '\r\n');
  const s = sandbox(text);
  assert.equal(s.run().code, 0);
  const buf = fs.readFileSync(s.settings);
  assert.ok(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'BOM kept');
  const t = buf.toString('utf8');
  assert.ok(t.includes('fleet-event-hook.mjs'));
  assert.equal(t.replace(/\r\n/g, '').includes('\n'), false, 'no bare LF');
  assert.ok(t.endsWith('}\r\n'));
  const r = s.run('--uninstall');
  assert.match(r.out, /restored .* byte for byte/);
  assert.ok(fs.readFileSync(s.settings).equals(Buffer.from(text, 'utf8')), 'BOM + CRLF original exactly');
});

test('two installs in the same second get a -2 backup instead of overwriting', () => {
  const s = sandbox();
  assert.equal(s.run().code, 0);
  assert.equal(s.run('--uninstall').code, 0);
  assert.equal(s.run().code, 0);
  const names = s.backups().sort();
  assert.equal(names.length, 2);
  // Same second → base + base-2; a second boundary in between → two stamps.
  if (names[0].length !== names[1].length) assert.equal(names[1], names[0] + '-2');
  for (const n of names) assert.ok(fs.readFileSync(path.join(s.dir, n)).equals(Buffer.from(FIXTURE_TEXT)));
});

test('backupIsClean looks at hook objects, not text', () => {
  assert.equal(backupIsClean(Buffer.from(JSON.stringify({ permissions: { allow: ['Bash(node fleet-event-hook.mjs)'] } }))), true);
  assert.equal(backupIsClean(Buffer.from(JSON.stringify({ hooks: { Stop: [OURS] } }))), false);
  assert.equal(backupIsClean(Buffer.from('\uFEFF' + JSON.stringify({ hooks: {} }))), true);
  assert.equal(backupIsClean(Buffer.from('{ nope')), false);
});
