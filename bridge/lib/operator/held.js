// Slice 4.1 — held.js: the stream runner for the held OPERATOR claude.
//
// A PURE runner over an injected child. It owns the process state machine
// (off → starting → idle → busy → dead), parses the CLI's stream-json NDJSON,
// keeps one record per stdin send, and emits the desk frames:
//
//   op.state   process state changed            {state, prev, at, reason?, coldMs?}
//   op.sent    the line reached claude's stdin  {id, saidId, sentAt, ackMs}
//   op.hasit   the replay echo matched a send   {id, saidId, uuid, echoAt, echoMs, matchedBy, weak, late}
//   op.event   everything else, by `kind`       (replying, text, init, peer, notice, delivery-notice,
//                                                ratelimit, tooluse, toolresult, busy, command,
//                                                control, interrupted, noack, hold, unknown, …)
//   op.done    a result landed                  {ids, saidIds, held, stopped, failed, trigger, cost…}
//
// Send states are said.js's states, one to one (saidMarks() below maps every
// frame to the desk mark): sent · has-it · replying · done, plus pending-hold
// ("still with the brain"), stopped, failed, and noack ("brain did not
// acknowledge" — NOT final: a late echo revives it).
//
// Receipts follow tech-design D6 and fail closed:
//   - has-it = the replay echo. It is matched to a send by exact text (brief.js
//     makes every text unique), falling back to the oldest outstanding send;
//     its CLI-assigned `uuid` then keys the send. A fallback (fifo) match, or an
//     echo with no uuid, is WEAK: it can never prove a send answered — at the
//     result it is pending-hold, never done. A uuid-less echo whose text is a
//     send already echoed is a repeat, not a new match.
//   - replying = the first model output of a NEW model request after the echo:
//     a top-level `stream_event message_start` must follow the echo. Deltas of
//     a message that was already streaming when the echo landed belong to the
//     earlier request, so they prove nothing (Q-b5: an echo mid-reply).
//   - done = a `result` closes a send of its turn only when that send is
//     provable: echoed with a uuid by text, a new request started after the
//     echo, alone at its request (two echoes before one message_start = Q-b6,
//     unmeasured), and — when the result says `queued_turn_count > 0` — it is
//     the send that opened the turn. Everything else at a result is
//     pending-hold, never done. `trustMerged: true` lets a group close once the
//     4.4 live gate has measured Q-b6.
//   - A pending-hold send that WAS echoed closes later only on a uuid-keyed
//     signal: a later `command_lifecycle started` (or a re-echo) carrying its
//     echo uuid, then a new model request, then that turn's result. Without one
//     it stays pending-hold; `status().held` counts it.
//
// The 10 s no-echo rule runs only from an idle point: from the write when the
// process was not busy, else from the next tool_result/result (G1). A clock
// that runs out while a tool is still running waits for the next boundary;
// for a send written while busy, ANY model step still running defers it the
// same way (the boundary it was waiting for passed without injecting it, so it
// goes in at the next one). An idle send's own request is what is running, so
// that clock never waits on it.
//
// Per-turn cost is the delta of the cumulative `total_cost_usd` (D9). A new
// process (result_index 0) starts at 0; the first result seen mid-process
// (result_index > 0) has no baseline, so its turn cost is null, never the
// whole cumulative total. `rate_limit_event` is kept latest-seen with its age,
// its 0–1 utilization ×100 and its unix-seconds resetsAt ×1000.
//
// Tool previews and digests are oplog.js's (one masker, one digest for the
// desk and the action log).
//
// Nothing here spawns a real process or kills by pid: `spawn` and `kill` are
// injected (the real launch arrives in 4.3, through operator-launch.exe), and
// the default kill only calls the child object's own kill(). Not wired into
// bridge.js. Peer messages, notices and the CLI can never mint a saidId: only
// write() carries one (G5).
//
// Cross-session notices arrive in two forms (CLI 2.1.295, slice-5 live proof):
//   - `notice`: the system/informational stream line ("Cross-session message
//     held by the receiving session (recipient: @handle). …") — no msg_id;
//   - `delivery-notice`: the model-facing user message "[Cross-session
//     delivery notice] … (recipient: <pipe>; msg_id: <id>) …" → {text (capped
//     4 KB), msgId, recipient}. It is DATA for tell.js: never the echo of a
//     send (a replay of it is never fifo-matched), never a receipt, never a
//     saidId. It is the only form that reaches an idle CARL (it starts his
//     turn by itself), so a turn it opens reads trigger `notice`, not `stdin`.
// A stream notice labels only the turn it started: it speaks for the first
// turn opened after it lands (the NEXT turn when it lands mid-turn) and
// expires at that turn's result, used or not — a stale one never labels a
// later turn.

const { EventEmitter } = require('events');
const { StringDecoder } = require('string_decoder');
const { previewOf, digestOf } = require('./oplog');

const FRAMES = ['op.state', 'op.sent', 'op.hasit', 'op.event', 'op.done'];
const NO_ECHO_MS = 10_000;
const INTERRUPT_ACK_MS = 5_000;
const UPDATE_CAP_MS = 2_000;
const KNOWN_SYSTEM = new Set(['init', 'status', 'hook_started', 'hook_response', 'hook_progress',
  'session_title_changed', 'informational', 'thinking_tokens', 'task_started', 'task_notification']);
const KNOWN_TYPES = new Set(['system', 'user', 'assistant', 'stream_event', 'result', 'rate_limit_event',
  'control_response', 'command_lifecycle']);
const OPEN = new Set(['sent', 'has-it', 'replying', 'pending-hold']);
const DELIVERY_NOTICE_RE = /^\s*\[Cross-session delivery notice\]/;
const NOTICE_TEXT_CAP = 4096;                       // a delivery-notice's text on its frame (chars)

const round7 = (n) => Math.round(n * 1e7) / 1e7;
const pct = (u) => (typeof u === 'number' ? Math.round(u * 10000) / 100 : null);
const secToMs = (s) => (typeof s === 'number' ? s * 1000 : null);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('');
}

/**
 * The CLI's model-facing "[Cross-session delivery notice] … (recipient: <pipe>;
 * msg_id: <id>) …" → {msgId, recipient} (each null when the text names none),
 * or null when the text does not BEGIN with that tag (a `<cross-session-message>`
 * wrapper is a peer; a tool_result or reply that quotes the tag is not one). Pure.
 */
function parseDeliveryNotice(text) {
  if (typeof text !== 'string' || !DELIVERY_NOTICE_RE.test(text)) return null;
  const id = /\bmsg_id:\s*([\w-]{6,})/i.exec(text);
  const to = /\brecipients?:\s*([^;)]+)/i.exec(text);
  return { msgId: id ? id[1] : null, recipient: to ? to[1].trim() : null };
}

/** Capped, masked one-line preview of a tool input — oplog's, so desk and log agree. */
const preview = (input) => previewOf(input);

function createHeld(initial = {}) {
  let deps = {
    spawn: null,                                    // ({model, resume, sessionId}) -> child {pid?, stdin.write(line, cb), stdout 'data', on('exit')}
    kill: (child) => { if (child && typeof child.kill === 'function') child.kill(); },   // never a pid-based kill
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t),
    log: () => {},
    onEvent: null,                                  // (frameName, payload) — bridge hook, 4.3+
    noEchoMs: NO_ECHO_MS,
    interruptAckMs: INTERRUPT_ACK_MS,
    updateCapMs: UPDATE_CAP_MS,
    trustMerged: false,                             // flip only after the 4.4 Q-b6 gate
    ...initial,
  };
  const em = new EventEmitter();
  let s;

  function reset() {
    s = {
      state: 'off', since: deps.now(), child: null, pid: null, sessionId: null, resumed: false,
      spawnAt: null, coldMs: null, lastInit: null, rateLimit: null, busy: null,
      buf: '', decoder: new StringDecoder('utf8'), seq: 0, sends: [], byUuid: new Map(), turn: null, turnSeq: 0,
      pendingNotices: [], prevCost: null, unknown: {}, unparsed: 0,
      turns: { stdin: 0, peer: 0, notice: 0, unknown: 0 }, interrupts: new Map(), intSeq: 0,
      tools: new Map(), partialText: '', stopping: null, idleWaiters: [],
    };
  }
  reset();

  function emit(name, payload) {
    em.emit(name, payload);
    em.emit('frame', name, payload);
    if (typeof deps.onEvent === 'function') { try { deps.onEvent(name, payload); } catch (e) { deps.log(`[held] onEvent threw: ${e.message}`); } }
  }
  const event = (kind, extra = {}) => emit('op.event', { kind, at: deps.now(), ...extra });
  const pub = (r) => ({ id: r.id, saidId: r.saidId, text: r.text, sentAt: r.sentAt, echoAt: r.echoAt, uuid: r.uuid,
    replyingAt: r.replyingAt, doneAt: r.doneAt, resultId: r.resultId, status: r.status,
    ...(r.failReason ? { failReason: r.failReason } : {}), ...(r.matchedBy ? { matchedBy: r.matchedBy } : {}),
    ...(r.weak ? { weak: true } : {}), ...(r.followUp ? { followUp: true } : {}) });

  function setState(next, reason) {
    if (s.state === next) return;
    const prev = s.state;
    s.state = next; s.since = deps.now();
    emit('op.state', { state: next, prev, at: s.since, ...(reason ? { reason } : {}), ...(s.coldMs != null ? { coldMs: s.coldMs } : {}) });
    if (next !== 'busy') { const w = s.idleWaiters; s.idleWaiters = []; w.forEach((fn) => fn()); }
  }

  // ---- the 10 s no-echo clock (G1) ----
  function arm(r) {
    disarm(r);
    r.awaitBoundary = false;
    r.timer = deps.setTimer(() => {
      r.timer = null;
      if (r.echoAt != null || !OPEN.has(r.status)) return;
      // Mid-step: a running tool always defers; for a send written while busy,
      // any model step still running defers too. It goes in at the next boundary.
      if (s.busy && (s.busy.step === 'tool' || r.writtenBusy)) { r.awaitBoundary = true; return; }
      r.status = 'noack';
      event('noack', { id: r.id, saidId: r.saidId, sentAt: r.sentAt });     // desk: "brain did not acknowledge"
    }, deps.noEchoMs);
  }
  function disarm(r) { if (r.timer) { deps.clearTimer(r.timer); r.timer = null; } }
  function boundary() { for (const r of s.sends) if (r.awaitBoundary && r.echoAt == null && OPEN.has(r.status)) arm(r); }

  // ---- turns ----
  function openTurn(trigger) {
    s.turn = { n: ++s.turnSeq, trigger, startedAt: deps.now(), sends: [], peers: [], notices: [], interrupted: false,
      opener: null, requests: 0, followUps: [], noticeStart: null };
    s.partialText = '';
    if (s.state === 'idle' || s.state === 'starting') setState('busy', trigger ? `turn:${trigger}` : 'turn');
  }

  // ---- public: lifecycle ----
  function start({ model, resume, sessionId } = {}) {
    if (s.state !== 'off' && s.state !== 'dead') return { ok: false, reason: `already ${s.state}` };
    if (typeof deps.spawn !== 'function') return { ok: false, reason: 'no spawn injected (the real launch is 4.3)' };
    const keepSession = resume ? (sessionId || s.sessionId) : (sessionId || null);
    reset();
    s.resumed = !!resume; s.sessionId = keepSession; s.spawnAt = deps.now();
    setState('starting', resume ? 'resume' : 'spawn');
    let child;
    try { child = deps.spawn({ model, resume: !!resume, sessionId: keepSession }); } catch (e) {
      setState('dead', `spawn failed: ${e.message}`);
      return { ok: false, reason: `spawn failed: ${e.message}` };
    }
    if (!child || !child.stdin) { setState('dead', 'spawn returned no child'); return { ok: false, reason: 'spawn returned no child' }; }
    s.child = child; s.pid = Number.isInteger(child.pid) ? child.pid : null;
    if (child.stdout) child.stdout.on('data', data => { if (s.child === child) onData(data); });
    if (typeof child.on === 'function') {
      child.on('exit', (code, signal) => { if (s.child === child) onExit(code, signal); });
      child.on('error', (e) => deps.log(`[held] child error: ${e && e.message}`));
    }
    return { ok: true, pid: s.pid, sessionId: s.sessionId, resumed: s.resumed, spawnAt: s.spawnAt };
  }

  function onExit(code, signal) {
    for (const r of s.sends) {
      disarm(r);
      if (OPEN.has(r.status) || r.status === 'noack') { r.status = 'failed'; r.failReason = 'died'; event('failed', { id: r.id, saidId: r.saidId, reason: 'died' }); }
    }
    for (const [, p] of s.interrupts) p.finish({ acked: false, reason: 'exited' });
    const off = s.stopping && s.stopping.off;
    s.child = null; s.turn = null; s.busy = null;
    setState(off ? 'off' : 'dead', `exit ${code == null ? signal : code}`);
  }

  function stop({ off = true } = {}) {
    if (!s.child) { setState('off', 'stop'); return { how: 'none', partialText: s.partialText }; }
    s.stopping = { off };
    try { deps.kill(s.child); } catch (e) { deps.log(`[held] kill threw: ${e.message}`); }
    return { how: 'kill', partialText: s.partialText };
  }

  const lastSaidId = () => { for (let i = s.sends.length - 1; i >= 0; i--) if (s.sends[i].saidId) return s.sends[i].saidId; return null; };

  /**
   * D7 graceful path (bridge.update only): idle → resolves at once. Busy → sends
   * the interrupt control frame and waits at most `updateCapMs` (2 s) for the
   * turn to end. Resolves {how:'idle'|'result'|'timeout', partial, interrupted,
   * lastSaidId, partialText}; persisting {lastSaidId, partial:true} is the
   * bridge's job (4.3). `interrupted` is null when no control_response came yet.
   */
  function prepareForUpdate({ capMs } = {}) {
    if (s.state !== 'busy') return Promise.resolve({ how: 'idle', partial: false, interrupted: false, lastSaidId: lastSaidId(), partialText: '' });
    let acked = null;
    sendInterrupt((a) => { acked = !!a.acked; });
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (how) => {
        if (done) return;
        done = true;
        if (timer) deps.clearTimer(timer);
        const i = s.idleWaiters.indexOf(onIdle);
        if (i >= 0) s.idleWaiters.splice(i, 1);
        resolve({ how, partial: true, interrupted: acked, lastSaidId: lastSaidId(), partialText: s.partialText });
      };
      const onIdle = () => finish('result');
      s.idleWaiters.push(onIdle);
      timer = deps.setTimer(() => finish('timeout'), capMs == null ? deps.updateCapMs : capMs);
    });
  }

  // ---- public: the one logical stdin writer ----
  function write(saidId, text) {
    if (!s.child || s.state === 'off' || s.state === 'dead') return Promise.resolve({ sent: false, error: `not running (${s.state})` });
    if (typeof text !== 'string' || !text) return Promise.resolve({ sent: false, error: 'empty text' });
    const wasBusy = s.state === 'busy';
    const r = { id: `s${++s.seq}`, saidId: saidId || null, text, sentAt: deps.now(), echoAt: null, uuid: null,
      requestAt: null, replyingAt: null, doneAt: null, resultId: null, status: 'sent', timer: null, awaitBoundary: false,
      writtenBusy: wasBusy, turnN: null, group: 0, weak: false, followUp: false };
    s.sends.push(r);
    if (!s.turn) openTurn('stdin');
    if (wasBusy) r.awaitBoundary = true; else arm(r);
    const line = `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null })}\n`;
    return new Promise((resolve) => {
      try {
        s.child.stdin.write(line, (err) => {
          if (err) {
            disarm(r); r.status = 'failed'; r.failReason = 'write-error';
            event('failed', { id: r.id, saidId: r.saidId, reason: 'write-error', error: err.message });
            return resolve({ sent: false, id: r.id, error: err.message });
          }
          const ackMs = deps.now() - r.sentAt;
          emit('op.sent', { id: r.id, saidId: r.saidId, sentAt: r.sentAt, ackMs });
          resolve({ sent: true, id: r.id, sentAt: r.sentAt, ackMs });
        });
      } catch (e) {
        disarm(r); r.status = 'failed'; r.failReason = 'write-error';
        event('failed', { id: r.id, saidId: r.saidId, reason: 'write-error', error: e.message });
        resolve({ sent: false, id: r.id, error: e.message });
      }
    });
  }

  /** E9 control frame. Resolves {acked, ms, stillQueued} on the control_response. */
  function interrupt() {
    if (!s.child || s.state !== 'busy') return Promise.resolve({ acked: false, reason: `not busy (${s.state})` });
    return new Promise((resolve) => sendInterrupt(resolve));
  }
  // Writes the control frame; `done` is called synchronously when it settles.
  function sendInterrupt(done) {
    const requestId = `op-int-${++s.intSeq}`;
    const at = deps.now();
    if (s.turn) s.turn.interrupted = true;
    const p = { at, finish: null, timer: null };
    p.finish = (r) => { if (p.timer) deps.clearTimer(p.timer); s.interrupts.delete(requestId); done({ requestId, ...r }); };
    p.timer = deps.setTimer(() => p.finish({ acked: false, reason: 'no control_response' }), deps.interruptAckMs);
    s.interrupts.set(requestId, p);
    try {
      s.child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } })}\n`);
    } catch (e) { p.finish({ acked: false, reason: `write failed: ${e.message}` }); }
  }

  // ---- stdout ----
  function onData(chunk) {
    // R4: decode through a StringDecoder so a multi-byte char split across two
    // pipe reads (an em dash, an emoji) is reassembled, not turned into U+FFFD.
    s.buf += typeof chunk === 'string' ? chunk : s.decoder.write(chunk);
    let i;
    while ((i = s.buf.indexOf('\n')) >= 0) {
      const line = s.buf.slice(0, i).replace(/\r$/, '');
      s.buf = s.buf.slice(i + 1);
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { s.unparsed++; deps.log(`[held] unparsed stdout line (${line.length} chars)`); continue; }
      try { handle(ev); } catch (e) { deps.log(`[held] handler threw on ${ev && ev.type}: ${e.stack || e.message}`); }
    }
  }

  function countUnknown(name) {
    s.unknown[name] = (s.unknown[name] || 0) + 1;
    if (s.unknown[name] === 1) { deps.log(`[held] unknown stream event ${name} (ignored)`); event('unknown', { name }); }
  }

  function learnSession(ev) { if (ev && ev.session_id && !s.sessionId) s.sessionId = ev.session_id; }

  // A top-level message_start = a NEW model request. Echoed sends that had no
  // request after their echo get one now; sends that get theirs on the same
  // request shared one boundary (their group size decides D6 ambiguity). A held
  // send whose uuid this turn re-announced gets its follow-up request here.
  function newRequest() {
    const t = s.turn;
    t.requests++;
    const at = deps.now();
    const fresh = t.sends.filter((r) => r.echoAt != null && r.requestAt == null && OPEN.has(r.status));
    for (const r of fresh) { r.requestAt = at; r.group = fresh.length; }
    for (const r of t.followUps) if (r.followUpRequestAt == null) r.followUpRequestAt = at;
  }

  // Model output of a request that started after the echo = "replying".
  function modelOutput() {
    if (!s.turn) return;
    const at = deps.now();
    for (const r of s.turn.sends) {
      if (r.requestAt == null || r.replyingAt != null || !OPEN.has(r.status)) continue;
      r.replyingAt = at;
      if (r.status === 'has-it') r.status = 'replying';
      event('replying', { id: r.id, saidId: r.saidId, uuid: r.uuid, replyingAt: at, replyingMs: at - r.sentAt });
    }
  }

  // A later uuid-keyed signal for a send left pending-hold after its echo.
  function followUp(uuid, via) {
    const r = uuid ? s.byUuid.get(uuid) : null;
    if (!r || r.status !== 'pending-hold' || r.echoAt == null || r.weak) return false;
    if (!s.turn) openTurn(null);
    if (!s.turn.followUps.includes(r)) {
      r.followUpRequestAt = null;
      s.turn.followUps.push(r);
      if (s.turn.trigger == null) s.turn.trigger = 'stdin';
      event('followup', { id: r.id, saidId: r.saidId, uuid, via });
    }
    return true;
  }

  function handle(ev) {
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') { countUnknown('(no type)'); return; }
    learnSession(ev);
    if (!KNOWN_TYPES.has(ev.type)) { countUnknown(ev.type); return; }
    const top = !ev.parent_tool_use_id;
    switch (ev.type) {
      case 'system': return onSystem(ev);
      case 'user': return onUser(ev);
      case 'stream_event': {
        if (!s.turn) openTurn(null);
        const e = ev.event || {};
        if (top && e.type === 'message_start') newRequest();
        if (e.type === 'content_block_delta' && top) {
          modelOutput();
          if (e.delta && e.delta.type === 'text_delta') { s.partialText += e.delta.text || ''; event('text', { delta: e.delta.text || '' }); }
        }
        return;
      }
      case 'assistant': {
        if (!s.turn) openTurn(null);
        if (top) modelOutput();
        const blocks = (ev.message && Array.isArray(ev.message.content)) ? ev.message.content : [];
        for (const b of blocks) {
          if (b && b.type === 'tool_use') {
            s.tools.set(b.id, { name: b.name, at: deps.now() });
            s.busy = { step: 'tool', tool: b.name, since: deps.now() };
            event('tooluse', { toolUseId: b.id, name: b.name, preview: preview(b.input), digest: digestOf(b.input), parentToolUseId: ev.parent_tool_use_id || null });
            event('busy', { ...s.busy });
          }
        }
        return;
      }
      case 'rate_limit_event': return onRateLimit(ev);
      case 'result': return onResult(ev);
      case 'control_response': {
        const r = ev.response || {};
        const p = s.interrupts.get(r.request_id);
        const stillQueued = (r.response && Array.isArray(r.response.still_queued)) ? r.response.still_queued : null;
        event('control', { requestId: r.request_id, subtype: r.subtype, stillQueued, matched: !!p });
        if (p) p.finish({ acked: r.subtype === 'success', ms: deps.now() - p.at, stillQueued, ...(r.error ? { error: r.error } : {}) });
        return;
      }
      case 'command_lifecycle': {
        if (ev.state === 'started') {
          if (!s.turn) openTurn(null);
          followUp(ev.command_uuid, 'command');
          if (!s.busy) { s.busy = { step: 'command', tool: null, since: deps.now() }; event('busy', { ...s.busy }); }
        } else if (ev.state === 'completed' && s.turn && s.busy && s.busy.step === 'command') {
          s.busy = { step: 'between', tool: null, since: deps.now() };
          event('busy', { ...s.busy });
        }
        event('command', { commandUuid: ev.command_uuid, state: ev.state, id: (s.byUuid.get(ev.command_uuid) || {}).id || null });
        return;
      }
      default: return undefined;
    }
  }

  function onSystem(ev) {
    const sub = ev.subtype;
    if (!KNOWN_SYSTEM.has(sub)) { countUnknown(`system/${sub}`); return; }
    if (sub === 'session_title_changed') {
      if (s.coldMs == null && s.spawnAt != null) s.coldMs = deps.now() - s.spawnAt;
      if (s.state === 'starting') setState('idle', 'title');
      event('title', { title: ev.title, coldMs: s.coldMs });
    } else if (sub === 'init') {
      if (!s.turn) openTurn(null);
      s.lastInit = { model: ev.model, tools: ev.tools || [], mcp: ev.mcp_servers || [], permissionMode: ev.permissionMode,
        apiKeySource: ev.apiKeySource, capabilities: ev.capabilities || [], cliVersion: ev.claude_code_version, at: deps.now() };
      event('init', { ...s.lastInit, tools: s.lastInit.tools.length });
    } else if (sub === 'status') {
      if (!s.turn) openTurn(null);
      if (ev.status === 'requesting') { s.busy = { step: 'requesting', tool: null, since: deps.now() }; event('busy', { ...s.busy }); }
    } else if (sub === 'informational') {
      // seq = the turns opened so far: it speaks for the first turn numbered above it (see onResult).
      const n = { content: ev.content, level: ev.level, at: deps.now(), seq: s.turnSeq };
      s.pendingNotices.push(n);
      if (s.turn) s.turn.notices.push(n);
      event('notice', { content: ev.content, level: ev.level });
    }
    // hooks, thinking_tokens, task_* are known and quiet: they never open a turn.
  }

  function onUser(ev) {
    const msg = ev.message || {};
    const content = msg.content;
    if (ev.isReplay) {
      if (ev.origin) {                                    // a peer (or other origin): DATA, never a receipt (G5)
        if (!s.turn) openTurn(null);
        const o = ev.origin;
        const peer = { kind: o.kind, name: o.name || null, fromMode: o.fromMode || null, from: o.from || null, body: o.body };
        if (s.turn.trigger == null) s.turn.trigger = o.kind === 'peer' ? 'peer' : `origin:${o.kind}`;
        s.turn.peers.push(peer);
        event(o.kind === 'peer' ? 'peer' : 'origin', { ...peer, uuid: ev.uuid });
        return;
      }
      return onEcho(ev, textOf(content));
    }
    if (Array.isArray(content) && content.some((b) => b && b.type === 'tool_result')) {
      for (const b of content) {
        if (!b || b.type !== 'tool_result') continue;
        const t = s.tools.get(b.tool_use_id);
        event('toolresult', { toolUseId: b.tool_use_id, isError: !!b.is_error, ms: t ? deps.now() - t.at : null });
        s.tools.delete(b.tool_use_id);
      }
      if (!ev.parent_tool_use_id) { s.busy = { step: 'between', tool: null, since: deps.now() }; event('busy', { ...s.busy }); boundary(); }
      return;
    }
    const text = textOf(content);
    if (/^\[Request interrupted by user/.test(text)) event('interrupted', { text });
    else event('user_other', { length: text.length });
    const dn = parseDeliveryNotice(text);
    if (dn) onDeliveryNotice(ev, text, dn);
  }

  function onEcho(ev, text) {
    if (ev.uuid && s.byUuid.has(ev.uuid)) { followUp(ev.uuid, 'echo'); return; }   // a repeated echo of a send we already hold
    if (!ev.uuid && s.sends.some((r) => r.echoAt != null && r.text === text)) {   // a uuid-less copy of an echo we already matched
      event('repeat_echo', { length: text.length });
      return;
    }
    if (!s.turn) openTurn(null);
    const cands = s.sends.filter((r) => r.echoAt == null && (OPEN.has(r.status) || r.status === 'noack'));
    let r = cands.find((c) => c.text === text);
    let matchedBy = 'text';
    // The CLI's delivery notice, replayed: not our send (no send has its text),
    // so it is never fifo-matched to one — data for tell.js, never a has-it.
    const dn = r ? null : parseDeliveryNotice(text);
    if (dn) { event('orphan_echo', { uuid: ev.uuid, length: text.length }); onDeliveryNotice(ev, text, dn); return; }
    if (!r && cands.length) { r = cands[0]; matchedBy = 'fifo'; }
    if (!r) { event('orphan_echo', { uuid: ev.uuid, length: text.length }); return; }
    disarm(r);
    r.awaitBoundary = false;
    const late = r.status === 'noack';
    r.echoAt = deps.now(); r.uuid = ev.uuid || null; r.matchedBy = matchedBy; r.status = 'has-it';
    r.weak = matchedBy !== 'text' || !r.uuid;          // never provable: it closes as pending-hold
    r.turnN = s.turn.n;
    if (r.uuid) s.byUuid.set(r.uuid, r);
    if (!s.turn.sends.length && !s.turn.peers.length && !s.turn.noticeStart) s.turn.opener = r.id;
    s.turn.sends.push(r);
    if (s.turn.trigger == null) s.turn.trigger = 'stdin';
    emit('op.hasit', { id: r.id, saidId: r.saidId, uuid: r.uuid, echoAt: r.echoAt, echoMs: r.echoAt - r.sentAt, matchedBy, weak: r.weak, late });
  }

  // A "[Cross-session delivery notice]" user message (held / dropped / expired
  // / released …): one `delivery-notice` frame for tell.js and the desk. No
  // send, no receipt, no saidId. An idle CARL gets it as the prompt that starts
  // his turn, so a turn it opens (or one still unlabelled) reads `notice`; one
  // landing mid-turn leaves that turn's trigger alone.
  function onDeliveryNotice(ev, text, dn) {
    const capped = text.length > NOTICE_TEXT_CAP;
    const p = { text: capped ? text.slice(0, NOTICE_TEXT_CAP) : text, msgId: dn.msgId, recipient: dn.recipient,
      uuid: ev.uuid || null, replay: !!ev.isReplay, ...(capped ? { truncated: true } : {}) };
    if (!s.turn) openTurn(null);
    if (s.turn.trigger == null) { s.turn.trigger = 'notice'; s.turn.noticeStart = p; }
    event('delivery-notice', p);
  }

  function onRateLimit(ev) {
    const i = ev.rate_limit_info || {};
    const w = i.unifiedWindows || {};
    const fh = w.five_hour || {}; const sd = w.seven_day || {};
    s.rateLimit = { status: i.status || null, type: i.rateLimitType || null, pct5h: pct(fh.utilization), pct7d: pct(sd.utilization),
      resetsAt5h: secToMs(fh.resetsAt), resetsAt7d: secToMs(sd.resetsAt), resetsAt: secToMs(i.resetsAt),
      overage: i.overageStatus || null, at: deps.now() };
    event('ratelimit', { ...s.rateLimit });
  }

  function onResult(ev) {
    const at = deps.now();
    const turn = s.turn || { n: ++s.turnSeq, trigger: null, startedAt: at, sends: [], peers: [], notices: [], interrupted: false, opener: null, requests: 0, followUps: [], noticeStart: null };
    const stopped = turn.interrupted && ev.subtype === 'error_during_execution';
    const queued = typeof ev.queued_turn_count === 'number' ? ev.queued_turn_count : 0;
    const ids = []; const held = []; const stoppedIds = []; const failed = []; const merged = []; const followUps = [];
    const close = (r, list) => { r.doneAt = at; r.resultId = ev.uuid || null; list.push(r.id); };
    for (const r of turn.sends) {
      if (!OPEN.has(r.status)) continue;
      const provable = r.requestAt != null && !r.weak && (r.group <= 1 || deps.trustMerged) && (queued === 0 || r.id === turn.opener);
      if (stopped) { r.status = 'stopped'; close(r, stoppedIds); }
      else if (!provable) { r.status = 'pending-hold'; held.push(r.id); }
      else if (ev.is_error) { r.status = 'failed'; r.failReason = ev.subtype || 'error'; close(r, failed); }
      else { r.status = 'done'; close(r, ids); if (r.group > 1) merged.push(r.id); }
    }
    for (const r of turn.followUps) {                       // a held send, re-announced by its uuid this turn
      if (r.status !== 'pending-hold') continue;
      if (r.followUpRequestAt == null || queued > 0 || stopped || ev.is_error) continue;   // not provable: stays held
      r.status = 'done'; r.followUp = true; close(r, ids); followUps.push(r.id);
    }
    for (const r of s.sends) {                               // sent but never echoed: still with the brain
      if (r.echoAt == null && (r.status === 'sent' || r.status === 'pending-hold')) {
        if (r.status === 'sent') { r.status = 'pending-hold'; held.push(r.id); }
        if (r.awaitBoundary || !r.timer) arm(r);           // the result is an idle point (G1); a running clock keeps its start
      }
    }
    let trigger = turn.trigger;
    let startedBy = null;
    // A stream notice speaks only for its own turn — the first one opened after
    // it landed (the next turn, when it landed mid-turn) — and expires at that
    // turn's result, used or not: a stale notice never labels a later turn.
    const own = s.pendingNotices.filter((n) => n.seq < turn.n);
    s.pendingNotices = s.pendingNotices.filter((n) => n.seq >= turn.n);
    if (trigger == null) {
      if (own.length) { trigger = 'notice'; startedBy = { notice: own[0].content, level: own[0].level }; }
      else trigger = 'unknown';
    } else if (trigger === 'peer' && turn.peers[0]) startedBy = { name: turn.peers[0].name, fromMode: turn.peers[0].fromMode };
    else if (trigger === 'notice' && turn.noticeStart) {
      const dn = turn.noticeStart;
      startedBy = { notice: dn.text, msgId: dn.msgId, recipient: dn.recipient };
    }
    const key = trigger.startsWith('origin:') ? 'unknown' : trigger;
    s.turns[key] = (s.turns[key] || 0) + 1;

    // D9: per-turn cost = delta of the cumulative total. A new process starts at
    // 0 (result_index 0); a first result seen mid-process has no baseline.
    const cum = typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : null;
    const ri = typeof ev.result_index === 'number' ? ev.result_index : 0;
    let costUsdTurn = null;
    if (cum != null) {
      if (s.prevCost == null) costUsdTurn = ri > 0 ? null : round7(cum);
      else if (cum >= s.prevCost) costUsdTurn = round7(cum - s.prevCost);
      else deps.log(`[held] cumulative total_cost_usd went backwards (${s.prevCost} → ${cum})`);
      s.prevCost = cum;
    }
    const byId = (list) => list.map((id) => s.sends.find((r) => r.id === id).saidId).filter(Boolean);
    const payload = {
      at, resultId: ev.uuid || null, status: stopped ? 'stopped' : ev.subtype, isError: !!ev.is_error, terminalReason: ev.terminal_reason || null,
      trigger, startedBy, turnMs: at - turn.startedAt, durationMs: ev.duration_ms ?? null,
      ids, saidIds: byId(ids), held, heldSaidIds: byId(held), stopped: stoppedIds, stoppedSaidIds: byId(stoppedIds),
      failed, failedSaidIds: byId(failed), merged, mergedSaidIds: byId(merged), followUps,
      numTurns: ev.num_turns ?? null, queuedTurnCount: ev.queued_turn_count ?? null, resultIndex: ev.result_index ?? null,
      costUsdTurn, costUsdCumulative: cum, usage: ev.usage || null, text: typeof ev.result === 'string' ? ev.result : null,
    };
    s.turn = null; s.busy = null;
    if (held.length) event('hold', { ids: held, saidIds: payload.heldSaidIds });
    emit('op.done', payload);
    if (s.state === 'busy') setState('idle', 'result');
  }

  function status() {
    const now = deps.now();
    return {
      state: s.state, since: s.since, pid: s.pid, sessionId: s.sessionId, resumed: s.resumed, coldMs: s.coldMs,
      lastInit: s.lastInit, busy: s.busy ? { ...s.busy, forMs: now - s.busy.since } : null,
      rateLimit: s.rateLimit ? { ...s.rateLimit, ageMs: now - s.rateLimit.at } : null,
      turns: { ...s.turns }, unknown: { ...s.unknown }, unparsed: s.unparsed,
      outstanding: s.sends.filter((r) => OPEN.has(r.status)).length,
      held: s.sends.filter((r) => r.status === 'pending-hold').length,
      pendingNotices: s.pendingNotices.length,
    };
  }

  return {
    configure: (d) => { deps = { ...deps, ...d }; },
    start, write, interrupt, stop, prepareForUpdate, status,
    sends: () => s.sends.map(pub),
    send: (id) => { const r = s.sends.find((x) => x.id === id || (x.saidId && x.saidId === id)); return r ? pub(r) : null; },
    on: (name, cb) => { em.on(name, cb); return () => em.off(name, cb); },
    _reset: () => { for (const r of s.sends) disarm(r); reset(); },
  };
}

/**
 * The said.js marks one held frame stands for (D6), in order: [{saidId, state,
 * extra}]. 4.3 calls desk.mark(saidId, state, extra) for each. A frame for a
 * send with no saidId, and a has-it/replying with no echo uuid (a weak echo),
 * maps to nothing: said.js keys has-it on the uuid, and a weak send never
 * reaches done anyway. noack maps to said's noack (not final), so a late echo
 * can still revive the desk row.
 */
function saidMarks(name, p = {}) {
  const one = (saidId, state, extra = {}) => (saidId ? [{ saidId, state, extra }] : []);
  if (name === 'op.sent') return one(p.saidId, 'sent');
  const nativeStart = (p.helm === 'codex' && p.receiptBasis === 'codex-turn.started') || (p.helm === 'grok' && p.receiptBasis === 'grok-agent-activity') || (p.helm === 'antigravity' && p.receiptBasis === 'antigravity-agent-activity') || (p.helm === 'opencode' && p.receiptBasis === 'opencode-agent-activity') || (p.helm === 'muse' && p.receiptBasis === 'muse-run.lifecycle.started');
  if (name === 'op.started' && nativeStart) return one(p.saidId, 'started', { threadId: p.threadId, sendId: p.sendId, receiptBasis: p.receiptBasis });
  if (name === 'op.hasit') return p.uuid ? one(p.saidId, 'has-it', { echoUuid: p.uuid }) : [];
  if (name === 'op.event') {
    if (p.kind === 'queued') return one(p.saidId, 'queued');
    if (p.kind === 'replying') return p.uuid ? one(p.saidId, 'replying')
      : nativeStart ? one(p.saidId, 'replying', { threadId: p.threadId, sendId: p.sendId, receiptBasis: p.receiptBasis }) : [];
    if (p.kind === 'noack') return one(p.saidId, 'noack');
    if (p.kind === 'failed') return one(p.saidId, 'failed', { reason: p.reason });
    return [];
  }
  if (name === 'op.done') {
    const out = [];
    const r = p.resultId || undefined;
    const mergedSaid = new Set(p.mergedSaidIds || []);
    for (const id of p.saidIds || []) out.push({ saidId: id, state: 'done', extra: { resultId: r, ...(mergedSaid.has(id) ? { merged: true } : {}) } });
    for (const id of p.heldSaidIds || []) out.push({ saidId: id, state: 'pending-hold', extra: { resultId: r, reason: 'not provably answered by this result' } });
    for (const id of p.stoppedSaidIds || []) out.push({ saidId: id, state: 'stopped', extra: {} });
    for (const id of p.failedSaidIds || []) out.push({ saidId: id, state: 'failed', extra: { reason: p.status } });
    return out;
  }
  return [];
}

// The default instance — the shape §2.1 names (configure/start/write/…/on).
const held = createHeld();
module.exports = { createHeld, saidMarks, parseDeliveryNotice, FRAMES, NO_ECHO_MS, NOTICE_TEXT_CAP, preview, ...held };
