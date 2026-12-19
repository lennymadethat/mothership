#!/usr/bin/env node
'use strict';
// Direct-invoke tester for lib/rgb-lights.js. Prints the exact effect URL
// each state sends, without touching the real lights unless --live is passed.
//
//   node bridge/scripts/rgb-lights-check.js --state working
//   node bridge/scripts/rgb-lights-check.js --state all          (prints every state)
//   node bridge/scripts/rgb-lights-check.js --state working --live   (actually launches it)
//   node bridge/scripts/rgb-lights-check.js --state working --at "2026-10-15T21:00:00"  (pretend it's 9pm)
//
// Default is dry-run: prints the URL, never calls explorer.exe. Pass --live
// to actually launch it (only sensible outside the 8pm-8am window).
const path = require('path');
const { createRgbLights } = require(path.join(__dirname, '..', 'lib', 'rgb-lights.js'));

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : dflt;
}
const live = process.argv.includes('--live');
const stateArg = arg('state', 'all');
const atArg = arg('at', null);
const at = atArg ? Date.parse(atArg) : Date.now();
if (atArg && Number.isNaN(at)) { console.error(`Could not parse --at "${atArg}"`); process.exit(1); }

const STATES = ['working', 'finished', 'decision', 'failure', 'release', 'idle'];
const EVENT_FOR = {
  working: { sessionId: 'check', event: 'UserPromptSubmit' },
  finished: { sessionId: 'check', event: 'Stop' },
  decision: { sessionId: 'check', event: 'Notification', type: 'permission_prompt' },
  failure: { sessionId: 'check', event: 'StopFailure' },
};

function runOne(stateName) {
  const rgb = createRgbLights({
    now: () => at,
    dryRun: !live,
    log: (line) => console.log(line),
  });
  if (stateName === 'release') rgb.announceRelease();
  else if (stateName === 'idle') { /* nothing active — settle() falls through to idle */ }
  else rgb.onFleetEvent(EVENT_FOR[stateName]);
  const r = rgb.settle();
  console.log(`[${stateName}] ${live ? 'LIVE launch' : 'dry-run'} -> ${r.url}`);
  return r;
}

console.log(`at = ${new Date(at).toString()}  (night window 8pm-8am: ${new Date(at).getHours() >= 20 || new Date(at).getHours() < 8})`);
if (stateArg === 'all') {
  for (const s of STATES) runOne(s);
} else if (STATES.includes(stateArg)) {
  runOne(stateArg);
} else {
  console.error(`Unknown --state "${stateArg}". Known: ${STATES.join(', ')}, or "all".`);
  process.exit(1);
}
