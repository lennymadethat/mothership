'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isProgressOnly, followThroughPrompt } = require('./progress-only');

test('recognizes brief model status-only replies across common wording', () => {
  for (const text of [
    'I’m checking the actual request row before I call it a problem.',
    'I’m pulling the listener records and current activity now.',
    'I’m checking the queue. I’ll report what I find.',
    'Let me verify the row first.',
    'I will now inspect the follow queue.',
  ]) assert.equal(isProgressOnly(text), true, text);
});

test('does not classify answers, blockers, questions, or tool requests as progress-only', () => {
  for (const text of [
    'The request row is empty, so there is no pending signup.',
    'I’m checking the row now. The request is valid and waiting for approval.',
    'I cannot access the database because the bridge is offline.',
    'Can you tell me which date to check?',
    '<use_tool>{"tool":"search_memory"}</use_tool>',
    'I’m checking the records and here is the complete result with context that is longer than a status update.'.repeat(5),
  ]) assert.equal(isProgressOnly(text), false, text);
});

test('follow-through prompt retains request and exposes the prior status', () => {
  const prompt = followThroughPrompt('Check the queue.', 'I’m checking it now.');
  assert.match(prompt, /Check the queue\./);
  assert.match(prompt, /Do the requested work now/);
  assert.match(prompt, /I’m checking it now\./);
});
