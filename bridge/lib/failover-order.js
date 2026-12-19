'use strict';
// C2 (slice 9): the ONE default ordered list of the free/flat auto-failover
// chain. Before this it was three separately hand-typed arrays that could
// (and did — docs/loop-facts.md) drift apart: bridge.js's own FAILOVER_ORDER,
// provider-policy.js's SUB_ORDER, and the phone's FREE_FALLBACK_IDS in
// web/js/views/sessions.js.
//
// This is the free chain ONLY — 'anthropic' (Claude) is the manual-pick /
// walk-up home, never entered by automatic failover, so it is deliberately
// NOT in this list. provider-policy.js's SUB_ORDER (which wants Claude
// first, for the UI's full provider order) derives from this by prepending
// it, rather than hand-typing its own copy.
//
// bridge.js's live FAILOVER_ORDER is this default, overridable via
// config.json.failoverOrder — and the bridge now SERVES that live value to
// every client (hello + client.hello's snapshot reply, `info.failoverOrder`)
// so the phone (web/js/views/sessions.js) reads the real order instead of
// keeping a second copy; its own hand-typed array is only the fallback
// default for a bridge/connection that predates the field.
const DEFAULT_FAILOVER_ORDER = ['codex', 'muse', 'grok', 'antigravity', 'opencode'];

module.exports = { DEFAULT_FAILOVER_ORDER };
