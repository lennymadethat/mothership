#!/usr/bin/env node
// smoke.mjs — standalone, offline smoke test for the ported engine. See
// SMOKE.md for what this proves and does not prove.
//
// Runs entirely against the mock adapter (adapters/mock.mjs, $0, no
// network, no CLI spawns) into a fresh temp directory under the OS tmp root
// — NEVER bridge/data — so this is safe to run at any time, including while
// the live bridge has open sessions. It exercises the exact store/engine/
// compactor/recall code the production runner (bridge/lib/runners/forever.js)
// wires up, just with the mock adapter standing in for claude-sub/grok-sub/
// llm-gate, matching the prototype's own run-demo.mjs pattern (fewer
// turns: 30 instead of 600, since this is a landing smoke test, not the
// original confrontation-artifact demo).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Store } from './store.mjs';
import { ForeverSession } from './engine.mjs';
import { mock } from './adapters/mock.mjs';

const TOTAL_TURNS = 30;
const SESSION_ID = 'smoke';
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-forever-smoke-'));
const SESSION_DIR = path.join(TMP_ROOT, SESSION_ID);

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exitCode = 1;
}

function scriptedMessage(turn) {
  if (turn === 5) return "By the way, my name is Riff. Let's keep going.";
  if (turn === 10) return 'decision: we ship the forever runner registry-only, inert, no traffic yet.';
  if (turn === 28) return "What's my name again? Just checking you remember.";
  return `Turn ${turn}: quick status check on the smoke run, nothing special, just padding the conversation so the hot window and ladder actually engage across several segments the way a real long session would.`;
}

async function main() {
  console.log(`[smoke] session dir: ${SESSION_DIR} (temp, not bridge/data)`);
  const store = new Store(SESSION_DIR);
  const session = new ForeverSession({
    id: SESSION_ID,
    dir: SESSION_DIR,
    adapter: mock,
    store,
    config: {}, // all defaults from engine.mjs DEFAULTS (12k ceiling)
  });

  const receipts = [];
  let lastReply = null;
  for (let turn = 1; turn <= TOTAL_TURNS; turn += 1) {
    const userText = scriptedMessage(turn);
    // eslint-disable-next-line no-await-in-loop
    const { reply, receipt } = await session.turn(userText);
    lastReply = reply;
    receipts.push({ turn, receipt });
  }
  await session.wrapUp();

  // ---- assertions -----------------------------------------------------
  let allPass = true;

  // 1. A reply comes back on every turn, and is non-empty.
  const missingReply = receipts.length !== TOTAL_TURNS;
  if (missingReply || !lastReply || !String(lastReply).trim()) {
    fail(`expected ${TOTAL_TURNS} replies with the last one non-empty; got ${receipts.length} turns, lastReply=${JSON.stringify(lastReply)}`);
    allPass = false;
  } else {
    console.log(`PASS: reply comes back on all ${TOTAL_TURNS} turns (last: "${String(lastReply).slice(0, 60)}...")`);
  }

  // 2. Receipts are written to disk — one line per turn in receipts.jsonl.
  const receiptsPath = path.join(SESSION_DIR, 'receipts.jsonl');
  const onDisk = fs.existsSync(receiptsPath)
    ? fs.readFileSync(receiptsPath, 'utf8').trim().split('\n').filter(Boolean)
    : [];
  if (onDisk.length !== TOTAL_TURNS) {
    fail(`expected ${TOTAL_TURNS} receipt lines on disk at ${receiptsPath}, found ${onDisk.length}`);
    allPass = false;
  } else {
    console.log(`PASS: ${onDisk.length} receipts written to ${receiptsPath}`);
  }

  // 3. Context total never exceeds the ceiling, on any turn.
  const ceiling = receipts[0]?.receipt?.ceiling ?? 12000;
  const overCeiling = receipts.filter((r) => r.receipt.total > r.receipt.ceiling);
  if (overCeiling.length) {
    fail(`${overCeiling.length} turn(s) exceeded the ceiling (${ceiling}); worst: turn ${overCeiling[0].turn} total=${overCeiling[0].receipt.total}`);
    allPass = false;
  } else {
    const maxTotal = Math.max(...receipts.map((r) => r.receipt.total));
    console.log(`PASS: context total <= ceiling on every turn (max ${maxTotal} <= ${ceiling})`);
  }

  // 4. Bonus (not required by the landing brief, cheap to check here since
  // the mock adapter already implements PIN extraction): the segment-12
  // compaction actually ran and produced at least one summary — proves the
  // Compactor path (not just the four-layer context assembly) executed
  // during this smoke run.
  const summaries = store.getSummaries();
  if (!summaries.entries.length) {
    fail('expected at least one compactor summary after 30 turns (segmentSize=12) — compaction path did not run');
    allPass = false;
  } else {
    console.log(`PASS: compaction ran — ${summaries.entries.length} summary entrie(s) on the ladder`);
  }

  console.log(allPass ? '\nSMOKE: ALL CHECKS PASSED' : '\nSMOKE: FAILED');
  process.exit(allPass ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
