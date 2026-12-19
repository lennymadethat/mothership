'use strict';
// D4 + D5 (slice 5): two small pure decisions the hang watchdog's onEvent
// path made inline in bridge.js.

// D5 — which live event kinds prove the run is still alive and reset the
// quiet clock. Antigravity's periodic `{kind:'activity'}` heartbeat fires on
// a fixed timer REGARDLESS of whether the run is actually doing anything
// (agy-cli.js emits it from its own idle poll), so treating it as proof of
// life let a truly stuck agy turn keep resetting the watchdog forever.
// Real text (delta), a tool call, or a result (done/init carry the model's
// own signal) still count; a bare activity ping does not.
function isHangResetKind(kind) {
  return kind === 'init' || kind === 'delta' || kind === 'tool' || kind === 'tool_input'
    || kind === 'thought' || kind === 'thinking' || kind === 'reasoning';
}

// D4 — a `done` the hang watchdog owns (it killed a quiet runner and is
// swallowing the close as soft, see bridge.js's `_hangKill`) must never
// carry `failoverTo`: since v1.9.28 a hang NEVER changes the helm (recovery
// is always same-provider re-prime — see the comment on `next = null;
// canFailover = false;` at the top of the watchdog), so a failoverTo here
// would paint a "↻ <helm>…" handoff chip on the phone for a handoff that
// never happens. A real cap/error handoff is decided separately, further
// down the same onEvent handler, and only runs when hangKill is false — this
// decorator leaves that event untouched.
function decorateHangOwnedDone(ev, hangKill) {
  if (!hangKill) return ev;
  ev.soft = true;
  ev.ok = false;
  ev._hangOwned = true;
  delete ev.failoverTo;
  return ev;
}

module.exports = { isHangResetKind, decorateHangOwnedDone };
