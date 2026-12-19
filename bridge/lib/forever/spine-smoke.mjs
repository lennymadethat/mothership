#!/usr/bin/env node
// spine-smoke.mjs — standalone, offline smoke test for the forever-memory
// spine (bridge/lib/forever/spine.js). Writes a fixture transcript jsonl
// (same schema real bridge/data/transcripts/<key>.jsonl files use — see
// spine.js's mapRecord() header comment) into a TEMP directory (never
// bridge/data), boots the spine against it with the $0 mock adapter
// (adapters/mock.mjs) injected in place of the real compaction chain
// (claude-sub -> grok-sub -> llm-gate), and asserts:
//
//   1. Incremental ingest: appending more lines to the live transcript
//      file only ingests the NEW lines (ingestedSeq advances by exactly
//      the new event count — a from-scratch re-ingest bug would double
//      or triple it instead), and an idle tick with no growth is a
//      true no-op (ingestedSeq unchanged).
//   2. getBriefing() is non-null, <= the requested token budget (char
//      length <= budgetTokens*4, the same hard cap budget.mjs's
//      truncateToTokens() enforces), and — after the segment-12
//      compactor has fired — contains a fact planted in an EARLY turn
//      (proves the summary ladder, not just the raw verbatim tail, is
//      what's carrying old information forward).
//   3. Restart resumes from the persisted offset: the spine module is
//      dropped from node's require cache (simulating a process
//      restart — all in-memory state gone) and re-required fresh
//      against the SAME on-disk directories. After the "restart",
//      ingesting a further batch of new lines lands at
//      (pre-restart total) + (post-restart new count) — never double,
//      never zero — proving the on-disk offsets file + engine log.jsonl
//      are what carried the state across, not process memory.
//   4. getBriefing() on a key the spine has never seen returns null.
//
// No network, no real CLI spawns, no bridge/data/ writes — everything
// lives under a fresh os.tmpdir() directory, exactly like
// bridge/lib/forever/smoke.mjs (the engine-only smoke test this one
// complements: that one proves the ported engine's own mechanics: this
// one proves spine.js's transcript-watching + offset/restart plumbing on
// top of it).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { mock } from './adapters/mock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const requireFn = createRequire(import.meta.url);
const SPINE_PATH = path.join(__dirname, 'spine.js');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-forever-spine-smoke-'));
const TRANSCRIPTS_DIR = path.join(TMP_ROOT, 'transcripts');
const DATA_DIR = path.join(TMP_ROOT, 'forever');
fs.mkdirSync(TRANSCRIPTS_DIR, { recursive: true });

const KEY = 'spine-smoke-key';
const TRANSCRIPT_PATH = path.join(TRANSCRIPTS_DIR, `${KEY}.jsonl`);
const UNKNOWN_KEY = 'spine-smoke-never-touched';

let allPass = true;
function fail(msg) {
  console.error(`FAIL: ${msg}`);
  allPass = false;
}
function pass(msg) {
  console.log(`PASS: ${msg}`);
}

function loadFreshSpine() {
  let resolved;
  try { resolved = requireFn.resolve(SPINE_PATH); } catch { resolved = null; }
  if (resolved && requireFn.cache[resolved]) delete requireFn.cache[resolved];
  return requireFn(SPINE_PATH);
}

/* ---- fixture writer -----------------------------------------------------
   Mirrors the real record shapes bridge.js's appendTranscript() writes:
   role:'user'/'assistant' with text+ts (the only fields spine.js reads),
   plus a role:'user',system:true breadcrumb (loop-continue/rehydrate
   style) interspersed to prove mapRecord() excludes it from the count. */
let seq = 0;
let expectedIngested = 0; // real user+assistant events only, breadcrumbs excluded
function appendTurn(userText, assistantText) {
  seq += 1;
  fs.appendFileSync(TRANSCRIPT_PATH, `${JSON.stringify({ role: 'user', text: userText, ts: Date.now() })}\n`);
  fs.appendFileSync(TRANSCRIPT_PATH, `${JSON.stringify({ role: 'assistant', text: assistantText, ok: true, tools: [], ts: Date.now() })}\n`);
  expectedIngested += 2;
}
function appendBreadcrumb() {
  fs.appendFileSync(
    TRANSCRIPT_PATH,
    `${JSON.stringify({ role: 'user', text: '[system — operator unstuck: runner stopped, native resume cleared, re-priming]', system: true, ts: Date.now() })}\n`,
  );
  // deliberately NOT counted in expectedIngested — this is the assertion.
}

const EARLY_FACT = 'decision: ship the forever-memory spine as an inert background layer';

async function waitFor(cond, { timeoutMs = 15000, stepMs = 50, label = 'condition' } = {}) {
  const start = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (cond()) return true;
    if (Date.now() - start > timeoutMs) return false;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function main() {
  console.log(`[spine-smoke] tmp root: ${TMP_ROOT} (temp, not bridge/data)`);

  // ---- Phase A: boot + ingest + compaction ------------------------------
  let spine = loadFreshSpine();
  appendBreadcrumb();
  appendTurn(EARLY_FACT, 'Noted, shipping it inert first.');
  for (let i = 2; i <= 12; i += 1) {
    appendTurn(
      `Turn ${i}: quick status check, padding the conversation so the segment-12 compactor actually fires.`,
      `Ack turn ${i}, nothing to flag.`,
    );
  }
  appendBreadcrumb();

  spine.startSpine({
    transcriptsDir: TRANSCRIPTS_DIR,
    dataDir: DATA_DIR,
    keys: [KEY],
    pollMs: 150,
    compactAdapter: mock, // $0, no network, no CLI — see header comment
  });

  const gotFirstBatch = await waitFor(
    () => (spine.spineStatus()[KEY]?.ingestedSeq || 0) >= expectedIngested,
    { label: 'first batch ingested' },
  );
  const seqAfterA = spine.spineStatus()[KEY]?.ingestedSeq || 0;
  if (!gotFirstBatch || seqAfterA !== expectedIngested) {
    fail(`expected ingestedSeq===${expectedIngested} after first batch (breadcrumbs excluded), got ${seqAfterA}`);
  } else {
    pass(`first batch ingested — ${seqAfterA} events (2 breadcrumb lines correctly excluded)`);
  }

  const gotCompaction = await waitFor(
    () => (spine.spineStatus()[KEY]?.summaries || 0) > 0,
    { label: 'segment-12 compaction' },
  );
  if (!gotCompaction) {
    fail('expected at least one compactor summary after 12 turns (segmentSize=12) — compaction path did not run');
  } else {
    pass(`compaction ran — ${spine.spineStatus()[KEY].summaries} summary entrie(s) on the ladder`);
  }

  const briefing1 = spine.getBriefing(KEY);
  if (!briefing1) {
    fail('getBriefing() returned null after data + compaction — expected a non-null briefing');
  } else if (briefing1.length > 12000 * 4) {
    fail(`briefing exceeds the default 12,000-token budget: ${briefing1.length} chars > ${12000 * 4}`);
  } else {
    pass(`briefing non-null and within budget (${briefing1.length} chars <= ${12000 * 4})`);
  }
  if (briefing1 && !/decision:.*forever-memory spine|forever-memory spine.*inert/i.test(briefing1)) {
    fail('briefing does not contain the early-turn fact — summary ladder did not carry it forward');
  } else if (briefing1) {
    pass('briefing contains the early-turn fact (survived into the summary ladder / durable facts)');
  }

  // ---- Phase B: incremental ingest + idle no-op --------------------------
  const seqBeforeIdle = spine.spineStatus()[KEY].ingestedSeq;
  await new Promise((r) => setTimeout(r, 400)); // >= 2 idle poll cycles, no file growth
  const seqAfterIdle = spine.spineStatus()[KEY].ingestedSeq;
  if (seqAfterIdle !== seqBeforeIdle) {
    fail(`idle ticks changed ingestedSeq (${seqBeforeIdle} -> ${seqAfterIdle}) — should be a true no-op`);
  } else {
    pass(`idle ticks are a no-op (ingestedSeq stayed ${seqAfterIdle})`);
  }

  const beforeAppend = expectedIngested;
  appendTurn('One more real turn before we simulate a restart.', 'Got it.');
  appendTurn('And one after, still pre-restart.', 'Noted.');
  const gotIncremental = await waitFor(
    () => (spine.spineStatus()[KEY]?.ingestedSeq || 0) >= expectedIngested,
    { label: 'incremental batch ingested' },
  );
  const seqAfterIncremental = spine.spineStatus()[KEY]?.ingestedSeq || 0;
  if (!gotIncremental || seqAfterIncremental !== expectedIngested || seqAfterIncremental - beforeAppend !== 4) {
    fail(`expected exactly +4 events from the incremental append (${beforeAppend} -> ${expectedIngested}), got ${seqAfterIncremental}`);
  } else {
    pass(`incremental ingest picked up exactly the new turns (${beforeAppend} -> ${seqAfterIncremental})`);
  }

  // ---- Phase C: restart resumes from the persisted offset ----------------
  const totalBeforeRestart = expectedIngested;
  spine.stopSpine();
  spine = loadFreshSpine(); // simulates a process restart — in-memory state gone, disk state stays

  appendTurn('Post-restart turn one.', 'Still here.');
  appendTurn('Post-restart turn two.', 'Confirmed.');

  spine.startSpine({
    transcriptsDir: TRANSCRIPTS_DIR,
    dataDir: DATA_DIR,
    keys: [KEY],
    pollMs: 150,
    compactAdapter: mock,
  });

  const gotAfterRestart = await waitFor(
    () => (spine.spineStatus()[KEY]?.ingestedSeq || 0) >= expectedIngested,
    { label: 'post-restart batch ingested' },
  );
  const seqAfterRestart = spine.spineStatus()[KEY]?.ingestedSeq || 0;
  if (!gotAfterRestart || seqAfterRestart !== expectedIngested || seqAfterRestart - totalBeforeRestart !== 4) {
    fail(
      `restart did not resume cleanly: expected ${totalBeforeRestart} + 4 = ${expectedIngested}, got ${seqAfterRestart} `
      + '(too high = double-ingest from offset 0, too low/unchanged = new turns never picked up)',
    );
  } else {
    pass(`restart resumed from the persisted offset — no double-ingest (${totalBeforeRestart} -> ${seqAfterRestart})`);
  }

  // ---- Phase D: unknown key ------------------------------------------------
  const unknownBriefing = spine.getBriefing(UNKNOWN_KEY);
  if (unknownBriefing !== null) {
    fail(`getBriefing() on a never-seen key should be null, got ${JSON.stringify(unknownBriefing).slice(0, 100)}`);
  } else {
    pass('getBriefing() on an unknown key returns null');
  }

  spine.stopSpine();
  console.log(allPass ? '\nSMOKE: ALL CHECKS PASSED' : '\nSMOKE: FAILED');
  process.exit(allPass ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
