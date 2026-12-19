const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tt = require('./transcript-tail.js');

/* The transcript is an internal format. These tests pin the two promises the
 * module makes about it: it is LABELLED as a fallback, and it fails by name
 * ("format changed") rather than returning an empty success when nothing
 * parses. */

const row = (o) => JSON.stringify(o);
const A = (text, ts) => row({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const U = (text, ts) => row({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });
const AWAY = (text, ts) => row({ type: 'system', subtype: 'away_summary', timestamp: ts, content: text });
const TOOL = (ts) => row({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'tool_use', name: 'Bash', input: {} }] } });

function tmpProjects() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-projects-'));
  return root;
}
function writeTranscript(root, cwd, sid, lines) {
  const dir = path.join(root, tt.cwdSlug(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(f, lines.join('\n') + '\n');
  return f;
}

test('terminal titles prefer a renamed title, then a summary, then the first user message', async () => {
  const root = tmpProjects();
  const file = writeTranscript(root, 'C:\\x', 'title-test', [
    U('First user request', '1'),
    row({ type: 'summary', summary: 'Page and chief of staff chats' }),
    row({ type: 'custom-title', title: 'My renamed chat' }),
  ]);
  assert.equal(await tt.titleFor(file), 'My renamed chat');
  fs.writeFileSync(file, [U('First user request', '1'), row({ type: 'summary', summary: 'Page and chief of staff chats' })].join('\n') + '\n');
  assert.equal(await tt.titleFor(file), 'Page and chief of staff chats');
  fs.writeFileSync(file, U('Thirty-minute free limit rollout', '1') + '\n');
  assert.equal(await tt.titleFor(file), 'Thirty-minute free limit rollout');
  fs.rmSync(root, { recursive: true, force: true });
});

test('the cwd slug folds every non-alphanumeric to a dash, like Claude Code does', () => {
  assert.equal(tt.cwdSlug('C:\\Users\\operator'), 'C--Users-operator');
  assert.equal(tt.cwdSlug('C:\\Users\\operator\\mothership-agents\\intake'), 'C--Users-operator-mothership-agents-intake');
});

test('finds the transcript by cwd slug first, then by scanning', async () => {
  const root = tmpProjects();
  const sid = 'aaaaaaaa-1111-2222-3333-444444444444';
  const f = writeTranscript(root, 'C:\\x\\y', sid, [A('hi', '2026-10-02T00:00:00Z')]);
  assert.equal(await tt.findTranscript(sid, 'C:\\x\\y', { projectsDir: root }), f);
  assert.equal(await tt.findTranscript(sid, 'C:\\somewhere\\else', { projectsDir: root }), f, 'wrong cwd → scan finds it');
  assert.equal(await tt.findTranscript('bbbbbbbb-1111-2222-3333-444444444444', null, { projectsDir: root }), null);
  assert.equal(await tt.findTranscript('../../etc', null, { projectsDir: root }), null, 'not a session id → refused');
  fs.rmSync(root, { recursive: true, force: true });
});

test('tail is labelled as the fallback and counts parsed vs total', async () => {
  const root = tmpProjects();
  const sid = 'cccccccc-1111-2222-3333-444444444444';
  const f = writeTranscript(root, 'C:\\x', sid, [U('q', '1'), A('a1', '2'), 'this line is not json', A('a2', '3')]);
  const t = await tt.tail(f, { lines: 10 });
  assert.equal(t.ok, true);
  assert.equal(t.label, 'internal format, fallback');
  assert.equal(t.parsed, 3);
  assert.equal(t.total, 4);
  assert.deepEqual(t.lines.map((l) => l.text), ['q', 'a1', 'a2']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a file with lines and none parsing is "format changed", never an empty success', async () => {
  const root = tmpProjects();
  const f = path.join(root, 'junk.jsonl');
  fs.writeFileSync(f, 'not json\nstill not json\n');
  const t = await tt.tail(f);
  assert.equal(t.ok, false);
  assert.match(t.reason, /format changed: 0 lines parsed/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a 64 KB tail drops the partial first line and keeps the last N', async () => {
  const root = tmpProjects();
  const f = path.join(root, 'big.jsonl');
  const lines = [];
  for (let i = 0; i < 2000; i++) lines.push(A('x'.repeat(100) + i, String(i)));
  fs.writeFileSync(f, lines.join('\n') + '\n');
  const t = await tt.tail(f, { lines: 5 });
  assert.equal(t.ok, true);
  assert.equal(t.bytesRead, tt.TAIL_BYTES);
  assert.equal(t.lines.length, 5);
  assert.equal(t.lines[4].ts, '1999');
  assert.ok(t.parsed < 2000 && t.parsed > 100, 'only the tail was read');
  assert.ok(t.total === t.parsed, 'no half line was counted as a failed parse');
  fs.rmSync(root, { recursive: true, force: true });
});

test('last message prefers the away_summary, else the last real assistant text', () => {
  const rows = [
    tt.simplify(JSON.parse(A('first', '1'))),
    tt.simplify(JSON.parse(AWAY('We shipped the thing.', '2'))),
    tt.simplify(JSON.parse(A('later', '3'))),
    tt.simplify(JSON.parse(TOOL('4'))),
  ];
  assert.deepEqual(tt.lastMessageFrom(rows), { text: 'We shipped the thing.', ts: '2', source: 'away_summary' });
  const noAway = rows.filter((r) => r.subtype !== 'away_summary');
  assert.deepEqual(tt.lastMessageFrom(noAway), { text: 'later', ts: '3', source: 'assistant' });
  assert.equal(tt.lastMessageFrom([tt.simplify(JSON.parse(TOOL('5')))]), null, 'tool/thinking markers are activity, not words');
});

test('peek names a missing transcript', async () => {
  const root = tmpProjects();
  const r = await tt.peek('dddddddd-1111-2222-3333-444444444444', { projectsDir: root });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'transcript not found');
  fs.rmSync(root, { recursive: true, force: true });
});

test('long texts are capped, whitespace collapsed, tool rows marked', () => {
  const s = tt.simplify({ type: 'assistant', timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'a  b\n\nc' + 'z'.repeat(2000) }, { type: 'tool_use', name: 'Read' }] } });
  assert.ok(s.text.startsWith('a b c'));
  assert.ok(s.text.length <= 602);
  assert.ok(s.text.endsWith('…'));
  const s2 = tt.simplify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } });
  assert.equal(s2.text, '[tool result]');
});
