// H2 (slice 6): post-turn git strip, repo.diff peek and the unstick
// PowerShell scan run async (execFile) with timeouts — git ≤4 s, PowerShell
// ≤20 s — and the git reads are skipped when the repo is on a non-system drive.
//
// Red on the old code: lib/async-exec.js did not exist, and bridge.js ran
// `execSync('git diff --name-status HEAD', …)` (+ --stat, status, --name-only)
// on the main thread after every ok turn and `execSync(\`powershell …\`)` on
// unstick — the source assertions at the bottom reject exactly that.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ax = require('./async-exec');

const WIN = { platform: 'win32', systemDrive: 'C:' };

// Fake execFile: answers from a table keyed by "file args…", async (setImmediate),
// and records every call.
function fakeExec(table = {}) {
  const calls = [];
  const execFile = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    const k = [file, ...args].join(' ');
    const hit = Object.keys(table).find((p) => k.startsWith(p));
    setImmediate(() => {
      if (!hit) return cb(new Error('no such command'), '', '');
      const v = table[hit];
      if (v instanceof Error) return cb(v, '', '');
      cb(null, v, '');
    });
  };
  return { execFile, calls };
}

test('H2: isSystemDrive — C: yes, G:/D:/UNC no, non-Windows always yes', () => {
  assert.equal(ax.isSystemDrive('C:\\Users\\operator\\Documents\\repo', WIN), true);
  assert.equal(ax.isSystemDrive('c:/Users/operator/repo', WIN), true);
  assert.equal(ax.isSystemDrive('C:\\MothershipVault', WIN), false);
  assert.equal(ax.isSystemDrive('D:\\work\\repo', WIN), false);
  assert.equal(ax.isSystemDrive('\\\\nas\\share\\repo', WIN), false);
  assert.equal(ax.isSystemDrive('D:\\work', { platform: 'win32', systemDrive: 'D:' }), true);
  assert.equal(ax.isSystemDrive('/home/x/repo', { platform: 'linux' }), true);
  assert.equal(ax.isSystemDrive('', WIN), false);
});

test('H2: post-turn strip on a G: repo is skipped — git never runs', async () => {
  const f = fakeExec({ git: 'x' });
  const r = await ax.repoPostTurnStrip('C:\\MothershipDrive\\repo', { ...WIN, execFile: f.execFile });
  assert.equal(f.calls.length, 0);
  assert.deepEqual(r, { diffStat: null, changedFiles: [], skipped: 'non-system-drive' });
});

test('H2: post-turn strip is async, every git call carries a ≤4 s timeout, output shape unchanged', async () => {
  const f = fakeExec({
    'git diff --name-status HEAD': 'M\tbridge.js\nA\tlib/x.js\n',
    'git diff --stat HEAD': ' bridge.js | 2 +-\n lib/x.js | 10 ++++\n',
    'git diff --name-only HEAD': 'bridge.js\nlib/x.js\n',
  });
  const p = ax.repoPostTurnStrip('C:\\repo', { ...WIN, execFile: f.execFile });
  assert.ok(p && typeof p.then === 'function', 'returns a promise');
  const r = await p;
  assert.equal(r.diffStat, 'M\tbridge.js\nA\tlib/x.js\nbridge.js | 2 +-\n lib/x.js | 10 ++++');
  assert.deepEqual(r.changedFiles, ['bridge.js', 'lib/x.js']);
  assert.equal(f.calls.length, 3);
  for (const c of f.calls) {
    assert.equal(c.file, 'git');
    assert.equal(c.opts.cwd, 'C:\\repo');
    assert.ok(c.opts.timeout > 0 && c.opts.timeout <= 4000, `git timeout ${c.opts.timeout} ≤ 4000`);
    assert.equal(c.opts.windowsHide, true);
  }
});

test('H2: empty diff falls back to `git status -sb --porcelain`; failures are silent', async () => {
  const f = fakeExec({
    'git diff --name-status HEAD': '',
    'git diff --stat HEAD': '',
    'git diff --name-only HEAD': '',
    'git status -sb --porcelain': '## main\n?? new.txt\n',
  });
  const r = await ax.repoPostTurnStrip('C:\\repo', { ...WIN, execFile: f.execFile });
  assert.equal(r.diffStat, '## main\n?? new.txt');
  assert.deepEqual(r.changedFiles, []);
  const st = f.calls.find((c) => c.args[0] === 'status');
  assert.ok(st && st.opts.timeout <= 4000);

  const dead = fakeExec({}); // every git call errors (not a repo / timed out)
  const r2 = await ax.repoPostTurnStrip('C:\\repo', { ...WIN, execFile: dead.execFile });
  assert.deepEqual(r2, { diffStat: null, changedFiles: [], skipped: null });
});

test('H2: repo.diff peek — argv (no shell), ≤4 s, skipped on G: (falls to the file read)', async () => {
  const f = fakeExec({ 'git -C': 'diff --git a/x b/x\n+hi\n' });
  const out = await ax.repoFileDiff('C:\\repo', 'x.txt', { ...WIN, execFile: f.execFile });
  assert.equal(out, 'diff --git a/x b/x\n+hi');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].args.slice(2), ['diff', 'HEAD', '--', 'x.txt']);
  assert.ok(f.calls[0].opts.timeout <= 4000);
  assert.equal(f.calls[0].opts.shell, undefined);

  const g = fakeExec({ 'git -C': 'nope' });
  const fakeFs = { existsSync: () => true, statSync: () => ({ isFile: () => true }), readFileSync: () => Buffer.from('plain text') };
  const out2 = await ax.repoFileDiff('C:\\MothershipDrive\\repo', 'x.txt', { ...WIN, execFile: g.execFile, fs: fakeFs });
  assert.equal(g.calls.length, 0, 'no git on a non-system drive');
  assert.equal(out2, 'plain text');

  assert.equal(await ax.repoFileDiff('C:\\repo', '..\\..\\Windows\\win.ini', { ...WIN, execFile: f.execFile }), null, 'containment kept');
});

test('H2: unstick orphan scan — async PowerShell ≤20 s, then taskkill each pid', async () => {
  const sid = 'abcdef12-3456-7890';
  const logs = [];
  const f = fakeExec({ powershell: '1234\r\n4\r\njunk\r\n5678\r\n', 'taskkill /pid 1234': '', 'taskkill /pid 5678': new Error('denied') });
  const p = ax.killOrphanCliForSession(sid, { execFile: f.execFile, log: (...a) => logs.push(a.join(' ')) });
  assert.ok(p && typeof p.then === 'function');
  const killed = await p;
  assert.deepEqual(killed, [1234]);
  const ps = f.calls[0];
  assert.equal(ps.file, 'powershell');
  assert.equal(ps.args[0], '-NoProfile');
  assert.ok(ps.args[2].includes(`*${sid}*`));
  assert.ok(ps.args[2].includes("'^(grok|claude|agy|node)\\.exe$'"), 'same process filter as before');
  assert.ok(ps.opts.timeout > 0 && ps.opts.timeout <= 20000, 'PowerShell ≤ 20 s');
  assert.deepEqual(f.calls.slice(1).map((c) => c.args), [['/pid', '1234', '/t', '/f'], ['/pid', '5678', '/t', '/f']]);
  assert.ok(logs.some((l) => l.includes('killed orphan pid 1234')));

  const none = fakeExec({});
  assert.deepEqual(await ax.killOrphanCliForSession('short', { execFile: none.execFile }), []);
  assert.equal(none.calls.length, 0, 'a too-short id never scans');
  const failing = fakeExec({});
  assert.deepEqual(await ax.killOrphanCliForSession(sid, { execFile: failing.execFile, log: () => {} }), [], 'scan failure → []');
});

test('H2: source — bridge.js has no execSync git and no execSync PowerShell; it uses the async helpers', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  assert.equal(/execSync\(\s*['"`]git/.test(src), false, "no execSync('git …') in bridge.js");
  assert.equal(/execSync\(\s*[\s\S]{0,4}['"`]powershell/.test(src), false, 'no execSync powershell in bridge.js');
  assert.ok(src.includes('asyncExec.repoPostTurnStrip('), 'post-turn strip goes through the async helper');
  assert.ok(src.includes('asyncExec.repoFileDiff('), 'repo.diff goes through the async helper');
  assert.ok(src.includes('await asyncExec.killOrphanCliForSession('), 'unstick awaits the async scan');
});
