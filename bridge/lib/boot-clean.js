'use strict';
/* ---- boot: wipe markers that only mean something inside a LIVE process ----

   Process restart = every child runner is dead. Ghost _active* / hang flags from
   a prior process (or a mid-turn kill) would lie to the UI and burn the hang
   ladder before the next real quiet stretch.

   S3 (assessment 2026-09-23): three more flags are persisted to sessions.json
   but only a live process can ever clear them, so a restart used to strand the
   card forever:
     _bgFollowUp       — isSessionBusy() returned true for good (the poll timer
                         that clears it died with the process): card busy, sends
                         queued, never drained.
     wrapState:'wrapping' — wrapMothershipSession() answered `already` to every
                         new wrap; the phone showed "saving…" indefinitely. It
                         becomes 'error' with a reason: the wrap never finished,
                         and the phone renders that as "save failed" + retry.
     rolling:true      — rollover refused to run again for that card.

   Returns how many cards changed; the caller saves + logs when n > 0. */

const INTERRUPTED = 'interrupted by a bridge restart before the save could be proven';

function cleanBootMarkers(sessions) {
  let n = 0;
  for (const s of Object.values(sessions || {})) {
    if (!s || typeof s !== 'object') continue;
    let dirty = false;
    if (s._activePrompt != null) { s._activePrompt = null; dirty = true; }
    if (s._activeProvider != null) { s._activeProvider = null; dirty = true; }
    if (s._activeRunId != null) { s._activeRunId = null; dirty = true; }
    if (s._hangKill) { s._hangKill = false; dirty = true; }
    if (s._hangRetried) { s._hangRetried = false; dirty = true; }
    if (s._hangEscalated) { s._hangEscalated = false; dirty = true; }
    if (s._bgFollowUp) { s._bgFollowUp = false; dirty = true; }
    if (s.wrapState === 'wrapping') { s.wrapState = 'error'; s.wrapError = INTERRUPTED; dirty = true; }
    if (s.rolling) { s.rolling = false; dirty = true; }
    // R3 (1.9.100): the background vault close-out of a closed part died with
    // the process; the roll itself already carried the state and brief.
    if (s.closeout && s.closeout.state === 'running') {
      s.closeout = { ...s.closeout, state: 'error', at: Date.now(), reason: INTERRUPTED, error: INTERRUPTED };
      dirty = true;
    }
    if (dirty) n++;
  }
  return n;
}

module.exports = { cleanBootMarkers, INTERRUPTED };
