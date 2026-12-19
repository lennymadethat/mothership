'use strict';
// D8 (slice 5): the unstuck-session tool's helm bounce plan.
//
// The point of the bounce is to force switchProvider's re-prime path (drop
// claudeSessionId, arm handoff) on a stuck card WITHOUT changing its home
// helm — away to a spare provider, then straight back.
//
// switchProvider (bridge.js) also stashes the DEPARTING helm's native session
// id in `s.nativeIds[from]` so a later return can cheaply RESUME it instead
// of paying a full re-prime. On a same-turn bounce that stash is exactly
// backwards: leg 1 (preferred -> bounceTo) stashes preferred's poisoned id;
// leg 2 (bounceTo -> preferred) finds that stash and resumes the SAME
// poisoned id the whole bounce exists to drop (docs/loop-facts.md: "A→B→A
// bounce restores the id via switchProvider"). The plan below inserts a
// `session.clearnativeid` step between the two legs so leg 2's stash lookup
// finds nothing and switchProvider takes its fresh-session branch instead.
const ALT = { antigravity: 'grok', grok: 'antigravity' };

function bounceTarget(preferred) {
  return ALT[preferred] || 'antigravity';
}

// Ordered list of bridge RPCs the tool sends for a given card's preferred
// (home) provider. `provider` on the clear step names the DEPARTING helm
// whose stash is being dropped — never the bounce-via one.
function computeBouncePlan(preferred) {
  const bounceTo = bounceTarget(preferred);
  return {
    bounceTo,
    steps: [
      { rpc: 'claude.stop' },
      { rpc: 'session.setprovider', provider: bounceTo },
      { rpc: 'session.clearnativeid', provider: preferred },
      { rpc: 'session.setprovider', provider: preferred },
    ],
  };
}

module.exports = { bounceTarget, computeBouncePlan };
