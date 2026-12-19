'use strict';
// D2 (slice 5): LOOP auto-continue's cap decision, pulled out of bridge.js's
// armLoopContinue so it's testable without a live session/socket.
//
// The bug: hitting LOOP_CONTINUE_MAX set nothing but a notify — `_loopContinues`
// stayed pinned at the cap and `_loopStopped` (the ONE flag the real-user-
// message handler checks to re-arm the loop) stayed false. So the pause
// notify's own "send any message to resume" was a lie: the next real user
// send found `_loopStopped` false, skipped the reset block entirely, left
// `_loopContinues` at the cap, and the very next successful turn computed
// n = cap + 1 again and paused a second time instead of continuing.
//
// Fix: hitting the cap sets `_loopStopped` too — the SAME flag a manual ◼
// stop sets, and the SAME flag the real-user-message handler already resets
// (`_loopStopped = false; _loopContinues = 0;`). One re-arm path, not two.

// Pure decision: given the session's current loop fields and the configured
// cap, should this auto-continue attempt fire, and what should the session's
// loop fields become?
function nextLoopContinue(s, max) {
  const n = (s._loopContinues || 0) + 1;
  if (n > max) {
    return { allow: false, patch: { _loopStopped: true, _loopContinues: s._loopContinues || 0, _loopAfterBg: false } };
  }
  return { allow: true, n, patch: { _loopContinues: n, _loopAfterBg: false } };
}

// Pure decision: a real (non-system-prefixed) user send re-arms the loop
// after either a manual stop OR a cap pause — both are recorded the same way
// now (`_loopStopped`), so one reset clears both.
function reArmOnUserSend(s, isSystemPrompt) {
  if (isSystemPrompt) return null;
  if (!s._loopStopped) return null;
  return { _loopStopped: false, _loopContinues: 0 };
}

module.exports = { nextLoopContinue, reArmOnUserSend };
