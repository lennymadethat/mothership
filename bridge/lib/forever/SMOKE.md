# Forever runner — smoke test

`node bridge/lib/forever/smoke.mjs`

## What it proves

Runs 30 turns of a scripted conversation through the SAME store/engine/
compactor/recall code the production runner
(`bridge/lib/runners/forever.js`) wires up, using the mock adapter
(`adapters/mock.mjs`) instead of claude-sub/grok-sub/llm-gate. It
writes to a fresh temp directory under the OS temp root
(`fs.mkdtempSync(os.tmpdir())`) — **never** `bridge/data/` — so it is safe to
run at any time, including while the live bridge has open sessions, with
zero network calls and zero CLI spawns.

Asserts:
1. A non-empty reply comes back on every one of the 30 turns.
2. `receipts.jsonl` on disk has exactly 30 lines (the Receipt spine — see
   `budget.mjs`).
3. Every receipt's `total` stays `<= ceiling` (default 12,000 tokens) — the
   core promise of the engine (flat, bounded context regardless of session
   age).
4. Bonus: the segment-12 compactor actually fired at least once (proves the
   `Compactor` path executed, not just the four-layer context assembly).

Exit code is non-zero if any assertion fails (`process.exit(1)`).

## What it deliberately does NOT prove

- **Does not exercise `bridge/lib/runners/forever.js` (the CJS runner) at
  all.** That file hardcodes the production adapter chain
  (claude-sub → grok-sub → llm-gate), and none of those may be
  spawned/called from an automated smoke run — claude-sub and grok-sub
  spawn real CLIs against real subscription quota, and llm-gate makes a
  real network call against Lenny's gate worker. Proving the runner's own
  plumbing (run/stop/isBusy, event shapes, usage-ledger mapping) would
  require either mocking those four adapters inside forever.js (not wired
  as an injection seam today — a reasonable follow-up) or accepting a live
  spend/network dependency in a "smoke" test, which defeats the point of a
  smoke test. `node --check` on every file (including forever.js) is the
  syntax/load-time guarantee; this script is the *behavior* guarantee for
  the ported engine only.
- **Does not exercise the production adapters
  (claude-sub/grok-sub/llm-gate) at all** — see above. Their `available()`
  gates and error-classification (`WallError`) are unit-testable in
  isolation without spawning anything (mock `execSync`/`fetch`), but that
  is not what this file does; it is out of scope for "land it inert and
  prove the engine mechanics work," which is the brief this was built
  against.
- **Does not prove RECALL or CHARTER correctness** the way the original
  prototype's `demo/run-demo.mjs` did (a scripted 600-turn conversation with
  specific probe/control turns for the BM25 recall hit and the PIN→charter
  promotion — see the prototype's `SPEC.md` and `CONFRONTATION.md`). 30
  turns is too short to meaningfully separate HOT from WARM/RECALL (the
  whole conversation still fits inside the default `hotWindowCap`/
  `hotBudget`), so a recall/charter assertion here would not be testing
  anything the flatness assertion doesn't already cover. If a full
  confrontation-grade proof is wanted for the ported code, the original
  `demo/run-demo.mjs` + `demo/script.mjs` can be pointed at
  `bridge/lib/forever/` with a couple of import-path edits.
