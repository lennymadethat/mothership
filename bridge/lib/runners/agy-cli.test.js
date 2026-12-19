'use strict';
// Offline. Never spawns agy. A Flash display name and its slug must reach the
// CLI unchanged. The old 3.x reject rewrote both to Argon.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const agy = require('./agy-cli');
const mc = require('../model-catalog');

test('pickModel keeps Flash, Argon, Claude and GPT display names and slugs', () => {
  const cfg = { defaultModel: 'Gemini 3.8 Flash (High)' };
  for (const id of [
    'Gemini 3.8 Flash (High)', 'gemini-3.8-flash-high',
    'Gemini 3.7 Flash (Low)', 'gemini-3.1-pro-high',
    'Gemini 4 Argon (Medium)', 'gemini-4-argon-medium',
    'Claude Opus 4.6 (Thinking)', 'claude-opus-4-6-thinking',
    'GPT-OSS 120B (Medium)', 'gpt-oss-120b-medium',
  ]) {
    assert.equal(agy.pickModel(id, cfg), id);
  }
});

test('pickModel falls back to Flash when the name is not an Antigravity model', () => {
  assert.equal(agy.pickModel(null, { defaultModel: 'Gemini 3.8 Flash (High)' }), 'Gemini 3.8 Flash (High)');
  assert.equal(agy.pickModel('opus', null), agy.FLASH_HIGH);
  assert.equal(agy.pickModel('bad model!', { defaultModel: 'Gemini 3.8 Flash (High)' }), 'Gemini 3.8 Flash (High)');
  assert.equal(agy.pickModel(undefined, {}), agy.FLASH_HIGH);
});

test('every Antigravity catalog id survives pickModel and the runner default is Flash', () => {
  const cat = mc.catalog('antigravity');
  assert.equal(cat.default, 'Gemini 3.8 Flash (High)');
  for (const m of cat.models) {
    assert.equal(agy.pickModel(m.id, null), m.id, `catalog id ${m.id} rejected by pickModel`);
  }
  const src = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  const block = src.slice(src.indexOf('antigravity:'), src.indexOf('antigravity:') + 900);
  assert.match(block, /defaultModel: 'Gemini 3\.8 Flash \(High\)'/);
});

test('extractTranscriptEvents emits thinking, tool, and tool_input from Antigravity brain JSONL', () => {
  const chunk = [
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      thinking: 'Checking AgentHubApp.kt',
      tool_calls: [{ name: 'read_file', args: { Path: 'C:\\app\\AgentHubApp.kt' } }],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      content: 'Showing lines 1-100',
    }),
    '{"step_index":3,"type":"PLANNER_RES',
  ].join('\n');
  const res = agy.extractTranscriptEvents(chunk, '');
  assert.equal(res.carry, '{"step_index":3,"type":"PLANNER_RES');
  assert.deepEqual(res.events, [
    { kind: 'thinking' },
    { kind: 'tool', name: 'read_file' },
    { kind: 'tool_input', name: 'read_file', input: { Path: 'C:\\app\\AgentHubApp.kt' } },
    { kind: 'thinking' },
  ]);
});

test('findBrainTranscript locates primed transcript even when line 0 exceeds 16 KB', () => {
  const os = require('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-brain-'));
  try {
    const convDir = path.join(tmp, '358c3c65-3514-4b44-a65d-6a885c90e275', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    const promptArg = '[SEAMLESS CONTINUATION]\n' + 'A'.repeat(28000) + '\nfix agenthub';
    const tf = path.join(convDir, 'transcript.jsonl');
    const nowIso = new Date().toISOString();
    fs.writeFileSync(tf, JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: nowIso,
      content: `<ADDITIONAL_METADATA>${'B'.repeat(8000)}</ADDITIONAL_METADATA>\n<USER_REQUEST>${promptArg}</USER_REQUEST>`,
    }) + '\n', 'utf8');
    const found = agy.findBrainTranscript(tmp, Date.now() - 1000, promptArg);
    assert.equal(found, tf);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
