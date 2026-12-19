'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sentTo } = require('./sent-preview');

test('Carl sent lines include confirmed native sends, not refused or other sessions', () => {
  const rows = [
    { kind: 'send', toSessionId: 'target', toolUseId: 'a', preview: 'Review this', chars: 11, ts: 1 },
    { kind: 'result', toolUseId: 'a', state: 'queued' },
    { kind: 'send', toSessionId: 'target', toolUseId: 'b', preview: 'Not delivered', ts: 2 },
    { kind: 'result', toolUseId: 'b', state: 'refused' },
    { kind: 'send', toSessionId: 'another', toolUseId: 'c', preview: 'Other session', ts: 3 },
    { kind: 'result', toolUseId: 'c', state: 'queued' },
    { kind: 'send', toSessionId: 'target', toolUseId: 'd', preview: 'A long preview', chars: 80, ts: 4 },
    { kind: 'result', toolUseId: 'd', state: 'sent' },
  ];
  assert.deepEqual(sentTo(rows, 'target'), [
    { ts: 1, text: 'Review this', truncated: false, state: 'queued' },
    { ts: 4, text: 'A long preview', truncated: true, state: 'sent' },
  ]);
});
