const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildWrapPrompt } = require('./system.js');

// The wrap prompt IS the safety mechanism. The Machine tab can fire it at a
// session that last did anything WEEKS ago, and the wrap-it-up skill is blunt
// about the one way that does damage:
//
//   "This is the only way this skill can do damage: a HARVEST that writes
//    current-state rewinds the project to the past."
//
// So these are not style tests. Each one stands for a way old work could
// silently destroy newer work.

const DAY = 86_400_000;
const NOW = Date.parse('2026-08-22T12:00:00Z');
const build = (ageMs, extra = {}) => buildWrapPrompt({
  transcript: 'C:/t/x.jsonl', name: 'a session', lastActivity: NOW - ageMs, now: NOW, ...extra,
});

test('a session from today is LIVE and may rewrite state-of-play', () => {
  const p = build(3 * 3600_000);
  assert.match(p, /MODE: LIVE/);
  assert.match(p, /may take the state-of-play step/);
  assert.doesNotMatch(p, /Do NOT rewrite/);
});

test('a three-week-old session is HARVEST and is BLOCKED from state-of-play', () => {
  // The headline risk: state-of-play holds ONLY current state, so rewriting it
  // from a three-week-old transcript rewinds the project and destroys
  // everything learned since.
  const p = build(21 * DAY);
  assert.match(p, /MODE: HARVEST/);
  assert.match(p, /21 day\(s\) old/);
  assert.match(p, /Do NOT rewrite wiki\/projects\/state-of-play/);
  assert.doesNotMatch(p, /may take the state-of-play step/);
});

test('HARVEST protects the sections that speak for the present', () => {
  const p = build(21 * DAY);
  assert.match(p, /Do NOT touch "## Status"/);
  assert.match(p, /## Open items/);
  assert.match(p, /Append ONLY to the decisions\/history section/);
});

test('yesterday is already a HARVEST — the boundary is the DATE, not a duration', () => {
  // A session that ran late last night is still history: anything written to
  // current-state today would be wrong by a day.
  const p = buildWrapPrompt({
    transcript: 'C:/t/x.jsonl', lastActivity: Date.parse('2026-08-21T23:50:00Z'), now: NOW,
  });
  assert.match(p, /MODE: HARVEST/);
  assert.match(p, /Do NOT rewrite/);
});

test('the work date comes from the session, never from today', () => {
  const p = build(21 * DAY);
  assert.match(p, /WORK DATE: 2026-08-01/);
  assert.match(p, /HARVESTED: 2026-08-22/);
  assert.match(p, /do NOT re-derive it from today's date/);
  // The dual stamp is what tells every future reader this is history, not news.
  assert.match(p, /\*\*Work date:\*\* 2026-08-01/);
  assert.match(p, /\*\*Harvested:\*\* 2026-08-22/);
});

test('the non-destructive laws hold in BOTH modes', () => {
  for (const p of [build(2 * 3600_000), build(21 * DAY)]) {
    assert.match(p, /never rewrite an existing page in full/);   // the hard law
    assert.match(p, /Never delete a page/);
    assert.match(p, /Never edit or remove a prior entry/);
    assert.match(p, /add -b, then -c/);                          // collision, never overwrite
    assert.match(p, /never merge two unrelated sessions/);
    assert.match(p, /NEVER edit wiki\/log\.md/);                 // the collector owns log.md
    assert.match(p, /search the vault for this session/);        // don't duplicate what landed
    assert.match(p, /skills[\\/]wrap-it-up[\\/]SKILL\.md/);      // follow the real skill
    assert.match(p, /paste-ready continuation prompt/);          // next session can pick up
  }
});

test('it can never touch the session it is harvesting, or any repo', () => {
  for (const p of [build(2 * 3600_000), build(21 * DAY)]) {
    assert.match(p, /Do not modify, signal, resume or close the other session/);
    assert.match(p, /Do not touch any repo working tree, run git, or change code/);
    assert.match(p, /If the transcript shows nothing worth recording, write nothing/);
  }
});

/* -- classifyClaudeProc: which claude.exe is a session ---------------------
 *
 * Observed broken 2026-10-01 and 10-02: 0 of 23 live CLI command lines contain
 * "ClaudeCode", so every session classified `other`, the Machine tab showed
 * "0 Claude Code sessions" and SAVE AND CLOSE found nothing. The new rule keys
 * on the session's own record plus a process-start match, never on one
 * install path. */
const { classifyClaudeProc, procStartMatch, installPathOf } = require('./system.js');

// Any user's home — the classifier keys on the path's TAIL, never on whose
// profile it sits in (and the C3 guard in paths.test.js forbids the literal).
const HOME = 'C:\\Users\\someone';
const LOCAL = HOME + '\\.local\\bin\\claude.exe';
const WINGET = HOME + '\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe';
const DESKTOP = HOME + '\\AppData\\Local\\AnthropicClaude\\app-2.19675.0\\claude.exe';
const FT = '134352505038638558';   // a real procStart from the registry, 100-ns FILETIME

test('the desktop app is `desktop` by path, helpers included', () => {
  assert.equal(classifyClaudeProc({ exe: DESKTOP, cmd: `"${DESKTOP}"` }).kind, 'desktop');
  const h = classifyClaudeProc({ exe: DESKTOP, cmd: `"${DESKTOP}" --type=gpu-process` });
  assert.equal(h.kind, 'desktop');
  assert.equal(h.helper, true);
});

test('a claude.exe with a record AND an exact procStart match is `cli` — no "ClaudeCode" string needed', () => {
  const c = classifyClaudeProc({ exe: LOCAL, cmd: `"${LOCAL}" --dangerously-skip-permissions`, record: { id: 's1', procStart: FT }, startFt: FT });
  assert.equal(c.kind, 'cli');
  assert.equal(c.precision, 'exact');
  assert.equal(c.installPath, 'local-bin');
});

test('a WinGet-path CLI classifies the same way — the install path is a label, not the key', () => {
  const c = classifyClaudeProc({ exe: WINGET, cmd: `"${WINGET}"`, record: { id: 's2', procStart: FT }, startFt: FT });
  assert.equal(c.kind, 'cli');
  assert.equal(c.installPath, 'winget');
});

test('no session record → `cli-unregistered`, shown with the reason, never closeable', () => {
  const c = classifyClaudeProc({ exe: LOCAL, cmd: `"${LOCAL}"`, record: null, startFt: FT });
  assert.equal(c.kind, 'cli-unregistered');
  assert.match(c.why, /no session record/);
});

test('a record whose procStart does not match the live process is NOT that session (pid reused)', () => {
  const c = classifyClaudeProc({ exe: LOCAL, cmd: `"${LOCAL}"`, record: { id: 's3', procStart: FT }, startFt: '134352505038999999' });
  assert.equal(c.kind, 'cli-unregistered');
  assert.match(c.why, /procStart mismatch/);
});

test('precision: CIM carries microseconds only, so the fallback compares floor(/10) and says so', () => {
  // Measured 2026-10-02: Get-Process StartTime.ToFileTimeUtc() = the registry
  // exactly (…638558); CIM CreationDate.ToFileTimeUtc() = …638550.
  const micro = procStartMatch(FT, null, '134352505038638550');
  assert.deepEqual(micro, { match: true, precision: 'micro', why: null });
  const c = classifyClaudeProc({ exe: LOCAL, cmd: '', record: { id: 's4', procStart: FT }, startFt: null, creationFt: '134352505038638550' });
  assert.equal(c.kind, 'cli');
  assert.equal(c.precision, 'micro');
  assert.equal(procStartMatch(FT, null, '134352505038638560').match, false);
  assert.equal(procStartMatch(FT, '134352505038638558', '134352505038638550').precision, 'exact', 'the exact source wins when present');
  assert.equal(procStartMatch(FT, null, null).match, false);
  assert.equal(procStartMatch(null, FT, null).match, false);
});

test('headless runs are detected from the command line; other exes are `other`', () => {
  assert.equal(classifyClaudeProc({ exe: LOCAL, cmd: `${LOCAL} -p --input-format stream-json`, record: { id: 's5', procStart: FT }, startFt: FT }).headless, true);
  assert.equal(classifyClaudeProc({ exe: 'C:\\x\\node.exe', cmd: 'node x' }).kind, 'other');
  assert.equal(installPathOf('C:\\somewhere\\claude.exe'), 'other');
});
