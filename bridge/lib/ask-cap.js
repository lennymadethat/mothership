'use strict';
// D7 (slice 5): carl.ask's concurrency cap, pulled out so it's testable.
// Mirrors the AgentHub agent lane's own busy/409 pattern (bridge.js
// agent.session.ask: `agentInFlight.has(key) → { ok:false, status:'busy' }`)
// instead of spawning an unbounded `claude.exe` per ask — carl.ask is
// stateless/keyless (every call gets its own `carl:<id>` runner key), so
// nothing ever refused a second, third, Nth concurrent call.
const DEFAULT_CAP = 2;

function askCapExceeded(inFlightCount, max) {
  const cap = Math.max(1, Number(max) > 0 ? Number(max) : DEFAULT_CAP);
  return Number(inFlightCount) >= cap;
}

module.exports = { askCapExceeded, DEFAULT_CAP };
