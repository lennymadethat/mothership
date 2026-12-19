// H3 (slice 6): the bridge's outbound frames survive a socket drop.
//
// Before this module, bridge.js `send()` wrote a frame only when the hub
// socket was OPEN and silently DROPPED it otherwise. A reconnect takes 1 s to
// 60 s (exponential backoff), so a turn that finished during a blip lost its
// `done` (the phone spun forever), a `notify` never became a push, a
// AgentHub `agent.session.done` never reached the hub, and a `carl.ask`
// reply (`type:'res'`) stranded its HTTP caller until its own timeout.
//
// Now every frame goes through a bounded ring:
//   - socket OPEN and nothing waiting → written straight through (as before);
//   - socket closed (or older frames still waiting) → serialised NOW (so a
//     caller mutating the object later cannot change what is sent) and kept;
//   - on reconnect `flush()` writes the kept frames oldest-first, in order;
//   - the ring never holds more than `cap` (default 500). Over the cap the
//     OLDEST NON-CRITICAL frame is evicted first (a streaming delta, a stale
//     sessions snapshot); only a ring made entirely of critical frames loses
//     its oldest critical one. Critical = notify, res (every RPC reply,
//     carl.ask included), agent.session.done, and a claude.event whose
//     ev.kind is 'done'.
//   - `ping` (the periodic stats heartbeat) is ephemeral: it is dropped while
//     closed exactly as before — a stale stats sample is worthless.
const DEFAULT_CAP = 500;
const EPHEMERAL_TYPES = new Set(['ping']);

function isCritical(frame) {
  if (!frame || typeof frame !== 'object') return false;
  const t = frame.type;
  if (t === 'notify' || t === 'res' || t === 'agent.session.done') return true;
  if (t === 'claude.event' && frame.ev && frame.ev.kind === 'done') return true;
  // R6: CARL's receipts (a turn's result, the self-check verdict) must survive a
  // flood of streaming text frames while the hub socket is closed — they still
  // reach disk, but the live hub copy was being evicted first.
  if (t === 'op.event' && (frame.kind === 'done' || frame.kind === 'selfcheck')) return true;
  // Fieldagent's tab (1.9.86): his reply and the start of a turn must outlive a flood of deltas.
  if (t === 'fieldagent.event' && (frame.kind === 'done' || frame.kind === 'start')) return true;
  return false;
}

function isEphemeral(frame) {
  return !!(frame && EPHEMERAL_TYPES.has(frame.type));
}

/**
 * @param {object} o
 * @param {() => boolean} o.isOpen   true when the socket can take a frame now
 * @param {(data: string) => void} o.write  writes one serialised frame (may throw)
 * @param {number} [o.cap=500]
 * @param {(info: {evicted: object, size: number}) => void} [o.onEvict]
 */
function createOutbox({ isOpen, write, cap = DEFAULT_CAP, onEvict } = {}) {
  if (typeof isOpen !== 'function' || typeof write !== 'function') throw new Error('outbox: isOpen and write required');
  const max = Math.max(1, Math.floor(Number(cap) || DEFAULT_CAP));
  const ring = []; // { data: string, critical: boolean, type: string }
  let evicted = 0;

  function tryWrite(data) {
    try { write(data); return true; } catch { return false; }
  }

  function enqueue(item) {
    ring.push(item);
    while (ring.length > max) {
      let i = ring.findIndex((x) => !x.critical);
      if (i < 0) i = 0;
      const [gone] = ring.splice(i, 1);
      evicted++;
      if (onEvict) { try { onEvict({ evicted: gone, size: ring.length }); } catch {} }
    }
  }

  // Returns 'sent' | 'queued' | 'dropped'.
  function send(frame) {
    let data;
    try { data = JSON.stringify(frame); } catch { return 'dropped'; }
    if (data === undefined) return 'dropped';
    const open = isOpen();
    if (open && ring.length === 0 && tryWrite(data)) return 'sent';
    if (isEphemeral(frame)) return 'dropped';
    enqueue({ data, critical: isCritical(frame), type: frame && frame.type });
    // Open but older frames still waiting: keep order — drain behind them.
    if (open) flush();
    return 'queued';
  }

  // Write the kept frames in order while the socket stays open. Stops (and
  // keeps the rest, the failed frame at the head) on the first failed write.
  function flush() {
    let n = 0;
    while (ring.length && isOpen()) {
      if (!tryWrite(ring[0].data)) break;
      ring.shift();
      n++;
    }
    return n;
  }

  return {
    send,
    flush,
    size: () => ring.length,
    cap: max,
    stats: () => ({ size: ring.length, cap: max, evicted, critical: ring.filter((x) => x.critical).length }),
    // For tests / diagnostics: the kept frames, parsed, oldest first.
    peek: () => ring.map((x) => JSON.parse(x.data)),
  };
}

module.exports = { createOutbox, isCritical, isEphemeral, DEFAULT_CAP };
