'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCardReader } = require('./cards');
const NOW = 1791594000000;
function setup() {
  const sessions = [{ key: 'fleet-count', name: 'fleet:count', repo: 'C:\\work', provider: 'codex', model: 'gpt-6-astra', claudeSessionId: 'native-1', lastUsed: NOW - 1000 },
    { key: 'archived', archived: true }, { key: 'fresh', provider: 'grok' }];
  const histories = { 'fleet-count': [{ role: 'user', text: 'count', ts: NOW - 2000 },
    { role: 'assistant', text: '42 lines.', provider: 'codex', model: 'gpt-6-astra', ts: NOW - 1000, secret: 'never copy' }], fresh: [] };
  let active = false, failure = false;
  const reads = [];
  const reader = createCardReader({ sessions: () => sessions, busy: () => active, machineId: 'test', now: () => NOW,
    readTranscript: (key, limit) => { reads.push({ key, limit }); if (failure) throw new Error('format changed'); return histories[key].slice(-limit); } });
  return { reader, reads, histories, sessions, setBusy: v => { active = v; }, breakRead: () => { failure = true; } };
}
test('cards expose stable identities and current runner state without a Claude process', () => {
  const h = setup(), rows = h.reader.list();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].sessionId, 'card:fleet-count');
  assert.equal(rows[0].nativeSessionId, 'native-1');
  assert.equal(rows[0].owner, 'bridge');
  assert.equal(rows[0].pid, null);
  assert.equal(rows[0].lastMessage.text, '42 lines.');
  assert.equal(rows[0].statusAgeS, 1);
  h.setBusy(true);
  assert.equal(h.reader.list()[0].status, 'busy');
});
test('light fleet reads spend no transcript reads; new prompts do not look like new replies', () => {
  const h = setup();
  h.reader.list({ light: true });
  assert.equal(h.reads.length, 0);
  h.histories['fleet-count'].push({ role: 'user', text: 'and words?', ts: NOW });
  const r = h.reader.list()[0];
  assert.equal(r.lastTurnRole, 'user');
  assert.equal(r.lastMessage.text, '42 lines.');
});
test('card peek preserves reply text and its own provider, without copying unrelated stored fields', () => {
  const h = setup();
  h.sessions[0].provider = 'grok';
  const r = h.reader.peek({ key: 'fleet-count' });
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'grok', 'current worker');
  assert.equal(r.tail.lines[1].provider, 'codex', 'historical answer');
  assert.equal(r.tail.lines[1].text, '42 lines.');
  assert.equal('secret' in r.tail.lines[1], false);
  assert.equal(r.sessionStatus, 'idle');
  assert.equal(r.status, 'done');
});
test('peek clamps its read and names truncation instead of inventing a total', () => {
  const h = setup();
  h.histories['fleet-count'] = Array.from({ length: 250 }, (_, i) => ({ role: 'assistant', text: String(i), ts: NOW - i }));
  const r = h.reader.peek({ key: 'fleet-count', lines: 999999 });
  assert.equal(h.reads.at(-1).limit, 201);
  assert.equal(r.tail.lines.length, 200);
  assert.equal(r.tail.hasMore, true);
  assert.equal(r.tail.total, null);
  assert.equal(r.tail.lines.at(-1).text, '249');
});
test('archived or deleted cards are refused, and reader failures are named', () => {
  const h = setup();
  for (const key of ['archived', 'gone']) assert.equal(h.reader.peek({ key }).status, 'refused');
  h.breakRead();
  assert.equal(h.reader.peek({ key: 'fleet-count' }).status, 'error');
  assert.match(h.reader.list()[0].lastMessageError, /format changed/);
});
test('board quotes are capped while peek remains verbatim; a new card has no fabricated reply', () => {
  const h = setup();
  h.histories['fleet-count'][1].text = 'x'.repeat(900);
  const rows = h.reader.list();
  assert.equal(rows[0].lastMessage.text.length, 601);
  assert.ok(rows[0].lastMessage.text.endsWith('…'));
  assert.equal(rows[0].lastMessage.truncated, true);
  assert.equal(rows[1].lastMessage, null);
  assert.equal(h.reader.peek({ key: 'fleet-count' }).tail.lines[1].text.length, 900);
  assert.deepEqual(h.reader.peek({ key: 'fresh' }).tail.lines, []);
});

test('failed card runs stay visible as failures, never a fabricated successful reply', () => {
  const h = setup();
  h.histories['fleet-count'][1] = { role: 'assistant', text: '', ts: NOW, ok: false, error: 'Usage cap' };
  const row = h.reader.list()[0];
  assert.equal(row.lastMessage, null);
  assert.equal(row.lastTurnRole, 'error');
  assert.equal(row.lastMessageError, 'Last run failed: Usage cap');
  assert.equal(h.reader.peek({ key: row.key }).tail.lines[1].error, 'Usage cap');
});
test('Fieldagent (the WORK agent) is a card row carrying his badge; ordinary cards carry none', () => {
  const sessions = [{ key: 'work-fieldagent', name: 'Fieldagent', repo: 'C:/work-agent', provider: 'anthropic', badge: 'WORK', agent: 'fieldagent', lastUsed: NOW - 500 }, { key: 'plain', provider: 'codex' }];
  const rows = createCardReader({ sessions: () => sessions, busy: () => false, machineId: 'test', now: () => NOW, readTranscript: () => [{ role: 'assistant', text: 'Two in transit.', ts: NOW - 500 }] }).list();
  assert.equal(rows[0].badge, 'WORK');
  assert.equal(rows[0].agent, 'fieldagent');
  assert.equal(rows[0].sessionId, 'card:work-fieldagent');
  assert.equal(rows[0].lastMessage.text, 'Two in transit.');
  assert.equal('badge' in rows[1], false);
});
