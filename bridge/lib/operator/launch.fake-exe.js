#!/usr/bin/env node
// A FAKE operator-launch.exe for lib/operator/launch.test.js — a node script
// that prints the probe JSON document lib/operator/launch.js expects, steered by
// the FAKE_OP_LAUNCH env var (JSON), exactly the lib/hand.fake-exe.js pattern.
// It is injected via configure({ spawn }); the tests never run the real exe,
// never fetch a real token, never launch a real child, never kill a real pid.
//
// FAKE_OP_LAUNCH knobs (all optional):
//   candidates: [ {...} ]   the candidates[] array to emit verbatim (default [])
//   host: {...}             the host block (default: High, session 1, SeTcb false)
//   exeSha256, at           passed through into the document
//   badJson: true           write non-JSON to stdout then exit 0 (tests the parse guard)
//   empty: true             write nothing, exit 0 (tests the no-output guard)
//   hang: true              write nothing, never exit (tests the cap — the real
//                           test prefers an injected non-closing child so no node
//                           process is left to kill)
//   exitCode: n             process exit code (default 0)
//   mode: 'selfcheck'       print only the host block (mirrors the exe's --selfcheck)

// A FAKE operator-launch.exe --launch for lib/operator/launch.test.js. It never
// launches a real child; it prints the ONE `RECEIPT {json}` line launchHeld
// reads, optionally glues the first stream bytes onto that same write (R8),
// then emits streamLines and either stays open or exits. FAKE_OP_LAUNCH knobs:
//   receipt: {...}        the receipt object (default a Medium/limited b3 row)
//   glued: "..."          bytes written in the SAME chunk right after the \n
//   streamLines: ["..."]  lines written after the receipt (each + "\n")
//   launchRefuse: {...}   write a {launchError} line to stderr and exit nonzero
//   noReceiptBytes: n     write n bytes with NO newline, then stay open (cap test)
//   stayOpen: true        never exit (so launchHeld's kill is exercised)
function launchSim(cfg) {
  if (cfg.launchRefuse) {
    const e = cfg.launchRefuse || {};
    process.stderr.write(`${JSON.stringify({ launchError: { api: e.api || 'receipt-gate', code: e.code || null, message: e.message || 'child did not de-elevate' } })}\n`);
    process.exit(typeof cfg.exitCode === 'number' ? cfg.exitCode : 9);
  }
  if (cfg.silent) { setInterval(() => {}, 1 << 30); return; }   // write nothing, never exit (timeout test)
  if (typeof cfg.noReceiptBytes === 'number') {
    process.stdout.write('x'.repeat(cfg.noReceiptBytes));
    setInterval(() => {}, 1 << 30);
    return;
  }
  const receipt = cfg.receipt || {
    route: 'b3', childPid: 4242, parentPid: 4141, sessionId: 1, hostSessionId: 1,
    integrity: 'Medium', elevationType: 'limited', logonLuid: '0x1', exeSha256: 'fakesha', launchMs: 7, at: new Date().toISOString(),
  };
  process.stdout.write(`RECEIPT ${JSON.stringify(receipt)}\n${cfg.glued || ''}`);
  for (const line of cfg.streamLines || []) process.stdout.write(`${line}\n`);
  if (cfg.stayOpen) { setInterval(() => {}, 1 << 30); return; }
  process.exit(typeof cfg.exitCode === 'number' ? cfg.exitCode : 0);
}

function main() {
  let cfg = {};
  try { cfg = JSON.parse(process.env.FAKE_OP_LAUNCH || '{}'); } catch { cfg = {}; }

  if (process.argv.includes('--launch')) { launchSim(cfg); return; }

  if (cfg.hang) { setInterval(() => {}, 1 << 30); return; }   // never print, never exit

  const code = typeof cfg.exitCode === 'number' ? cfg.exitCode : 0;
  if (cfg.empty) { process.exit(code); }
  if (cfg.badJson) { process.stdout.write('this is not json\n'); process.exit(code); }

  const host = cfg.host || {
    pid: 4242, il: 'High', sessionId: 1,
    privileges: { SeImpersonate: true, SeIncreaseQuota: true, SeAssignPrimaryToken: true, SeTcb: false },
  };

  const selfcheck = process.argv.includes('--selfcheck') || cfg.mode === 'selfcheck';
  if (selfcheck) { process.stdout.write(JSON.stringify({ host })); process.exit(code); }

  const doc = {
    candidates: Array.isArray(cfg.candidates) ? cfg.candidates : [],
    host,
    exeSha256: cfg.exeSha256 || 'fakesha256',
    at: cfg.at || new Date().toISOString(),
  };
  process.stdout.write(JSON.stringify(doc));
  process.exit(code);
}

main();
