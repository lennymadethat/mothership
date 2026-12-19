'use strict';
/* ---- how many runs are live, across EVERY key namespace ----

   S4 (assessment 2026-09-23): activeRunCount() only walked the phone-session
   keys, so a `carl:<id>` ask, a `agents:<slug>` agent turn, a second-brain
   or assist run were invisible — bridgeIdle() said "idle" while they ran and
   background one-shots (recap, digest pool) piled onto the same helms.

   The count is the size of the UNION of:
     - phone session keys that isSessionBusy() reports (live run, reserved
       inter-run slot, or waiting on background agents),
     - every key any runner currently holds a live process/request for
       (session, carl:, agents:, second-brain, assist — whatever the key),
     - agent-lane keys reserved in agentInFlight (held before the run starts).
   A key counted by two sources counts once. */

function activeRunKeys({ sessionKeys = [], isSessionBusy = () => false, runnerKeys = [], inFlightKeys = [] } = {}) {
  const live = new Set();
  for (const k of sessionKeys) if (isSessionBusy(k)) live.add(k);
  for (const k of runnerKeys) live.add(k);
  for (const k of inFlightKeys) live.add(k);
  return live;
}

function countActiveRuns(opts) { return activeRunKeys(opts).size; }

module.exports = { activeRunKeys, countActiveRuns };
