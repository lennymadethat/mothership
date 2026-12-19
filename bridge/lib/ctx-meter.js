// Context meter — conversation fill, not harness cache, and NOT turn spend.
//
// v1.8.17 capped rollover at rolloverTokenCap (default 160k) so 1M-window
// models would not sit at 640k and bill long-context rates. The cap was
// correct. The measurement was not: computeCtx summed
//   input + cache_read + cache_creation + output
// against that 160k. Every agentic CLI caches a skill/tool catalog on turn 1
// (Grok observed 500k–780k cache_read of ~501 SKILL.md files). That baseline
// is not conversation, but it blew the cap, painted 100%, and auto-rolled
// after every reply — wrap-it-up + drop native id + full-archive re-prime.
//
// v1.9.10 subtracted a calibrated harness floor. That fixed a CONSTANT. It did
// not fix the MULTIPLIER, which is the real bug:
//
//   The `result` event's usage is CUMULATIVE SPEND FOR THE WHOLE TURN — every
//   internal API call of the agentic loop summed together. The conversation
//   prefix is re-sent on every one of those calls. A turn that reads six files
//   and greps twice reports the conversation ~10 times over.
//
// Measured on a live session transcript (2026-08-28):
//   true context fill (last API call): 207,940 tokens
//   sum across the file's 188 calls:   27,856,241 tokens   (134x)
// Across 714 ledger turns, 551 (77%) reported >= the entire 160k cap on that
// single turn. Antigravity was worst — it reports cache_read: 0, so the v1.9.10
// floor had nothing to subtract and every turn read raw spend. Sessions rolled
// every 3-4 turns: a wrap-it-up burn, the native session dropped, and the real
// conversation replaced by a lossy <state> summary. That is the "one or two
// replies and it's gone" bug.
//
// Fix: stop inferring size from spend. Measure it.
//   1. readNativeFill() reads the CLI's own session jsonl and takes the LAST
//      API call's input + cache_read + cache_creation. That is exactly what
//      /context shows, and it includes tool output (the real consumer).
//      The FIRST call in the same file is the harness+prime floor.
//   2. The caller may instead supply a transcript-derived estimate. Both are
//      sizes, so both may trigger a rollover.
//   3. With neither, we fall back to the old spend heuristic FOR DISPLAY ONLY.
//      shouldRollover refuses to fire on it — spend is not a size, and the
//      CLI's own auto-compact is a safer backstop than a false teardown.
//   4. Still never auto-roll turn 1 of a part or the first turn after a helm
//      change — that turn is the prime + catalog load.
//
// v1.9.18: Grok (and any helm that publishes ONE occupancy number, used===total)
// has no first-vs-last-call floor the way Claude's jsonl does. 1.9.17 started
// reading Grok's exact `contextTokensUsed` and then priced that WHOLE number
// against the 160k conversation cap. Live cards on 2026-09-01, first turn of a
// fresh part, cwd home: session-1by0 used=155183 source=native:grok pct=97;
// session-2ncl used=195574 pct=100. That is the catalog + restart prompt, not
// the chat. Lenny was right: the gauge fills on reply 1. The "3 or 4 messages"
// figure was when a rollover fired; the bar was already full.
// Fix: if a native/calls reading has no distinct floor (used === total), the
// first reading of the part IS the harness+prime floor. Conversation is growth
// after that. Prefer the helm's own window (Grok signals.json = 500k, not the
// runner's hardcoded 256k) so occupancy/window is 31% of 500k, not 97% of 160k.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_WINDOW = 200_000;
const DEFAULT_CAP = 160_000;
const MIN_CAP = 60_000;
const DEFAULT_ROLLOVER_PCT = 92;

// Tail slice of the native jsonl. A single entry is comfortably under this; we
// never read a multi-MB transcript whole just to price a turn.
const TAIL_BYTES = 1_048_576;
// The floor scans FORWARD in chunks: Claude Code's opening user message (system
// reminders, CLAUDE.md, memory) can be hundreds of KB on its own, so a fixed
// head slice found no usage entry at all and silently returned floor 0 — which
// counts the harness as conversation and rolls ~25% early. Read once per
// session (measureNative caches it), bounded.
const HEAD_CHUNK = 524_288;
const HEAD_MAX = 8_388_608;

// v1.9.19 (fresh-eyes #2): the cap is PER HELM. A metered helm keeps the 160k
// economics cap (opts omitted = metered, so every legacy caller is unchanged).
// A flat-rate helm rolls relative to its OWN window instead: Grok's 500k window
// used to roll after ~147k of growth — every 2.2 user turns, 879 rollovers in
// 113 sessions — because 160k was applied to every helm. An explicit
// rolloverTokenCap in config.json overrides both branches.
const WINDOW_CAP_PCT = 92;
function rolloverCap(cfgCap, opts) {
  const n = Number(cfgCap);
  if (n > 0) return Math.max(MIN_CAP, n);
  const o = opts || {};
  const window = Number(o.window);
  if (o.metered === false && window > 0) {
    return Math.max(MIN_CAP, Math.round(window * WINDOW_CAP_PCT / 100));
  }
  return DEFAULT_CAP;
}

function cacheTokens(u) {
  return (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
}

// Total context the model actually saw on one API call.
function fillOf(u) {
  if (!u) return 0;
  return (u.input_tokens || 0) + cacheTokens(u);
}

function windowLimit(ev) {
  let limit = DEFAULT_WINDOW;
  const entries = ev.modelUsage ? Object.values(ev.modelUsage) : [];
  const main = entries.sort((a, b) =>
    ((b.inputTokens || 0) + (b.cacheReadInputTokens || 0))
    - ((a.inputTokens || 0) + (a.cacheReadInputTokens || 0)))[0];
  if (main && main.contextWindow) limit = main.contextWindow;
  return limit;
}

/* ---- native fill: read the CLI's own session transcript ---- */

// Claude Code stores sessions at ~/.claude/projects/<cwd-slug>/<uuid>.jsonl.
// Same slug rule beam.js uses to find the live session.
function projectSlug(cwd) {
  return String(cwd || '').replace(/[:\\/.]/g, '-');
}

function nativeSessionPath(sessionId, cwd, homeDir) {
  if (!sessionId || !cwd) return null;
  return path.join(homeDir || os.homedir(), '.claude', 'projects', projectSlug(cwd), `${sessionId}.jsonl`);
}

// Read up to `bytes` from either end of a file without loading the whole thing.
function readSlice(file, bytes, fromEnd) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const start = fromEnd ? size - len : 0;
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, start);
    return { text: buf.toString('utf8'), partialEdge: len < size };
  } finally {
    fs.closeSync(fd);
  }
}

// First API call's context total: the harness + prime floor for this session.
// Scans forward in chunks because entry 1 can be very large.
function readHeadFloor(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let offset = 0;
    let carry = '';
    while (offset < size && offset < HEAD_MAX) {
      const len = Math.min(HEAD_CHUNK, size - offset);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, offset);
      offset += len;
      const lines = (carry + buf.toString('utf8')).split('\n');
      // Last element is an incomplete line unless we just read to EOF.
      carry = offset < size ? lines.pop() : '';
      const found = usageFromLines(lines);
      if (found.length) return fillOf(found[0]);
    }
    return 0;
  } finally {
    fs.closeSync(fd);
  }
}

function usageFromLines(lines) {
  const out = [];
  for (const line of lines) {
    if (!line || line.indexOf('"usage"') === -1) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const u = (e && e.message && e.message.usage) || (e && e.usage) || null;
    if (u && fillOf(u) > 0) out.push(u);
  }
  return out;
}

// { fill, floor } in tokens, or null when the file isn't there / has no usage.
// fill  = last API call's total context (what /context shows)
// floor = first API call's total context (system + tools + CLAUDE.md + prime)
function readNativeFill(sessionId, cwd, homeDir, knownFloor) {
  const file = nativeSessionPath(sessionId, cwd, homeDir);
  if (!file) return null;
  let tail;
  try { tail = readSlice(file, TAIL_BYTES, true); } catch { return null; }
  const tailLines = tail.text.split('\n');
  // A tail slice can start mid-line; that fragment never parses, but drop it
  // explicitly so a truncated JSON prefix can't be mistaken for an entry.
  if (tail.partialEdge) tailLines.shift();
  const tailUsage = usageFromLines(tailLines);
  if (!tailUsage.length) return null;
  const fill = fillOf(tailUsage[tailUsage.length - 1]);

  let floor = 0;
  if (knownFloor != null) {
    floor = knownFloor;
  } else {
    try { floor = readHeadFloor(file); }
    catch { /* floor is optional — 0 just counts the harness as conversation */ }
  }

  // Degenerate: a session that shrank or was rewritten. Never go negative.
  if (floor > fill) floor = 0;
  return { fill, floor };
}

// Measured fill for a session, or null. The floor never changes for a given
// native session, so it is read once and cached on the session.
function measureNative(session, ev, opts) {
  const o = opts || {};
  const sessionId = (ev && ev.sessionId) || o.sessionId || (session && session.claudeSessionId);
  const cwd = o.cwd || (session && session.repo);
  const s = session || {};
  const cached = s._ctxNativeFloorId === sessionId ? s._ctxNativeFloor : null;
  const read = readNativeFill(sessionId, cwd, o.homeDir, cached);
  if (!read) return null;
  if (s._ctxNativeFloorId !== sessionId && read.floor > 0) {
    s._ctxNativeFloorId = sessionId;
    s._ctxNativeFloor = read.floor;
  }
  return { used: Math.max(0, read.fill - read.floor), total: read.fill, source: 'native' };
}

/* ---- fallback size: estimate from OUR transcript ---- */

// For helms that keep no readable native session file (Grok, antigravity,
// opencode, REST), estimate the conversation from the Mothership transcript.
const CHARS_PER_TOKEN = 4;
// Tool OUTPUT is what actually fills an agentic context, and we do not store it
// - but we do store each turn's tool list, and a count is a real signal.
// Calibrated 2026-08-28 against six sessions whose true fill was read from the
// native file: chat text alone accounted for only ~16% of real context, and the
// implied cost per tool call was 379-2,316 tokens (median 1,247). We use 800
// deliberately - below the median, so the estimate leans low. Under-counting
// only means we skip a rollover the helm's own compaction will handle;
// over-counting is what tore sessions down every 3-4 turns.
const TOKENS_PER_TOOL_CALL = 800;

// `turns` = newest-last transcript entries. Counts the CURRENT part only: a
// rollover started a new context, so anything before it is not in this one.
// `primedChars` = the re-prime preamble this part opened with (real occupancy).
function estimateFill(turns, primedChars) {
  if (!Array.isArray(turns)) return null;
  let chars = 0;
  let toolCalls = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (!t) continue;
    if (t.role === 'rollover') break;
    if ((t.role === 'user' || t.role === 'assistant') && t.text) chars += String(t.text).length;
    if (Array.isArray(t.tools)) toolCalls += t.tools.length;
  }
  if (!chars && !toolCalls) return null;
  const primed = Number(primedChars) || 0;
  const used = Math.round((chars + primed) / CHARS_PER_TOKEN) + (toolCalls * TOKENS_PER_TOOL_CALL);
  return { used, total: used, source: 'transcript' };
}

/* ---- part / helm lifecycle ---- */

function resetPart(session) {
  if (!session) return;
  session._ctxHarness = null;
  session._partTurns = 0;
  // A new part starts cold: the previous part's hot turns must not carry over
  // and roll the fresh context on its first hot reading.
  session._ctxHotStreak = 0;
  session._ctxJustCalibrated = false;
  // New part = new context. The next re-prime sets its own carried preamble.
  session._ctxPrimedChars = 0;
}

function resetHelm(session) {
  resetPart(session);
}

function noteOkTurn(session) {
  if (!session) return;
  session._partTurns = (session._partTurns || 0) + 1;
}

/* ---- the meter ---- */

// opts.fill — a MEASURED size: { used, total, source }.
//   used   conversation tokens (fill minus the harness/prime floor)
//   total  full context occupancy, checked against the model's real window
//   source 'native' (CLI transcript) or 'transcript' (mothership estimate)
// Omit it and we fall back to the legacy spend heuristic, marked
// source:'spend' / estimated:true, which shouldRollover will not act on.
function computeCtx(ev, session, opts) {
  const u = ev && ev.usage;
  if (!u) return null;
  const input = u.input_tokens || 0;
  const output = u.output_tokens || 0;
  const cache = cacheTokens(u);
  if (!(input || output || cache)) return null;

  const window = windowLimit(ev);
  const s = session || {};
  const measured = opts && opts.fill && Number(opts.fill.used) >= 0 ? opts.fill : null;
  // Per-helm cap (v1.9.19): prefer the helm's own window when the native probe
  // carried one (Grok publishes 500k; the runner used to hardcode 256k and the
  // 160k cap then won the max() and painted 97% on turn 1).
  const probeWindow = measured ? Number(measured.window) : 0;
  const helmWindow = probeWindow > 0 ? probeWindow : window;
  const cap = rolloverCap(opts && opts.rolloverTokenCap, { metered: opts ? opts.metered : undefined, window: helmWindow });
  const limit = Math.min(helmWindow, cap);

  if (measured) {
    // A real size. Two ceilings: the per-helm cap on conversation, and the
    // model's actual window (so we still roll before the CLI auto-compacts).
    const win = helmWindow;
    let occupancy = Math.max(0, Math.round(measured.total || measured.used || 0));
    let used = Math.max(0, Math.round(measured.used));
    occupancy = Math.max(occupancy, used);

    if (needsOccupancyFloor(measured.source, used, occupancy)) {
      if (s._ctxHarness == null) {
        s._ctxHarness = occupancy;
        s._ctxJustCalibrated = true;
        used = 0;
      } else {
        s._ctxJustCalibrated = false;
        used = Math.max(0, occupancy - s._ctxHarness);
      }
    }

    const pct = Math.min(100, Math.round(Math.max(used / cap, occupancy / win) * 100));
    return {
      used, total: occupancy, limit, window: win, pct,
      source: measured.source || 'measured',
      // Spend for the same turn, kept alongside so the Usage view and any
      // debugging still see what the turn actually cost.
      spend: input + output + cache,
      harness: s._ctxHarness || 0, cache, input, output,
    };
  }

  // Legacy spend heuristic — display only.
  let calibratedThisTurn = false;
  if (s._ctxHarness == null && cache > 0) {
    s._ctxHarness = cache;
    s._ctxJustCalibrated = true;
    calibratedThisTurn = true;
  } else if (s) {
    s._ctxJustCalibrated = false;
  }

  const harness = s._ctxHarness || 0;
  const conversationCache = Math.max(0, cache - harness);
  const used = input + output + conversationCache;
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;

  return {
    used, total: used, limit, window, pct,
    source: 'spend', estimated: true,
    spend: input + output + cache,
    harness, cache, input, output, calibratedThisTurn,
  };
}

// Sources that are a direct reading of the conversation — the helm's own
// number, or a runner reporting a size rather than a sum. These are trusted on
// sight. Everything else is derived, and a derived reading has to say the same
// thing twice before we tear a live session down.
function isDirectReading(source) {
  const s = String(source || '');
  return s === 'native' || s === 'exact' || s.startsWith('native:');
}

// Helms that publish a single occupancy number (Grok's contextTokensUsed,
// opencode's latest input, calls-average) cannot subtract a harness floor
// themselves. used === total means "this IS the whole context", catalog
// included. REST `exact` and the transcript estimate are already conversation
// and must not be zeroed on turn 1.
function needsOccupancyFloor(source, used, total) {
  if (!(used > 0) || used !== total) return false;
  const s = String(source || '');
  if (s === 'exact' || s === 'transcript') return false;
  return s === 'native' || s === 'calls' || s.startsWith('native:');
}

function shouldRollover(ctx, session, opts) {
  if (!ctx) return false;
  // Spend is not a size. Rolling on it is what tore sessions down every 3-4
  // turns; the CLI's own auto-compact is the backstop when we can't measure.
  if (ctx.source === 'spend' || ctx.estimated) return false;
  const s = session || {};
  if ((s._partTurns || 0) <= 1) return false;
  if (s._ctxJustCalibrated || ctx.calibratedThisTurn) return false;
  const pct = (opts && opts.rolloverPct) || DEFAULT_ROLLOVER_PCT;
  const hot = ctx.pct >= pct;
  if (!hot) { s._ctxHotStreak = 0; return false; }
  if (isDirectReading(ctx.source)) return true;
  // Derived tiers ('calls', 'transcript') are accurate in the median but not
  // in the tail: measured over 228 real turns, sum/apiCalls sat at 1.00x truth
  // at both the median and p90, yet one single turn read 2.11x. Demanding two
  // consecutive hot turns costs one turn of headroom and removes exactly that
  // class of one-off spike, which is the only way this tier could manufacture
  // the teardown loop we just spent a release removing.
  s._ctxHotStreak = (s._ctxHotStreak || 0) + 1;
  return s._ctxHotStreak >= 2;
}

module.exports = {
  DEFAULT_WINDOW,
  DEFAULT_CAP,
  DEFAULT_ROLLOVER_PCT,
  rolloverCap,
  computeCtx,
  shouldRollover,
  needsOccupancyFloor,
  resetPart,
  resetHelm,
  noteOkTurn,
  readNativeFill,
  nativeSessionPath,
  measureNative,
  estimateFill,
  // The model's real window for this turn. lib/ctx-sources.js needs it to
  // discard any reading that exceeds it as a mis-parsed dialect.
  windowLimit,
  CHARS_PER_TOKEN,
  TOKENS_PER_TOOL_CALL,
  projectSlug,
  nativeSessionPath,
};
