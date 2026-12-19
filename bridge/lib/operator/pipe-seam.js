// The bridge's end of the MCP door — slice 4.2 (tech-design D3, §2.3).
//
// The Medium mothership MCP server (lib/operator/mcp-server.mjs, a child of
// OPERATOR) SERVES \\.\pipe\mothership-op-<name>; this HIGH bridge DIALS it.
// High->Medium open is the proven-safe direction (slice-0 (i)). No TCP port,
// ever: the pipe name is checked against a strict pattern before any dial.
//
// The life of one connection:
//   1. dial with retry/backoff for up to 60 s (claude spawns the server lazily,
//      so "no pipe yet" is a soft wait, not a failure);
//   2. ask the OS who serves the pipe on THIS connected handle
//      (GetNamedPipeServerProcessId, read by a PowerShell child that inherits a
//      duplicate of the handle — once per connect, never per call), and check
//      that pid against `expectedServerPid` and the `verifyPid` hook. A wrong
//      pid is refused BY NAME before the token is ever sent;
//   3. send the token line {type:'auth', token};
//   4. the server answers {type:'hello', hello:'mothership-op', protocol, pid,
//      exeSha256} or {type:'refused', code}. The hello must name the protocol,
//      its pid must equal the OS pid, and its file hash must equal our own
//      mcp-server.mjs. A mismatch here is refused by name, and the server is
//      told why with a {type:'bye', reason} line before the pipe closes;
//   5. serve: each {type:'call', id, tool, args, deadline} -> verbs.dispatch(
//      <mapped verb>, {...args, caller:'operator'}) -> {type:'result', id,
//      result}. One call at a time per connection (the single writer), at most
//      `maxQueue` waiting; each call's cap is min(30 s, the server's deadline
//      less a reply margin) counted from when it can start, and a call that
//      waited past its deadline is answered "not run" without running;
//      {type:'cancel', id} drops a waiting call (a running verb cannot be
//      stopped; its answer is then not sent);
//   6. on a drop, a log line and a redial (same 60 s window). After 'lost' or
//      'refused' the seam dials again only on start(); `onState` tells the
//      caller (4.3 / D7) every state change, so it can relaunch OPERATOR.
//
// Why the OS pid (review F1, 2026-10-07): libuv serves the pipe name with
// unlimited instances and the default DACL, so a same-user process can add its
// own instance of the real name even after the real server is listening, and
// a client may land on it. A self-reported pid proves nothing. The pid from
// GetNamedPipeServerProcessId on the handle we are actually holding does. If
// that read fails, the seam refuses (fail closed). The remaining limit: the OS
// pid tells us WHICH process serves; `expectedServerPid` / `verifyPid` must
// say which process that ought to be (4.3: OPERATOR's claude -> its node child
// running mcp-server.mjs).
//
// The run token is a handshake against a cross-wire, not a boundary: OPERATOR
// runs as lenny and can read it from its own mcp config (D3, v3 honest note).
// So a same-user process can also dial the SERVER first and hold the door;
// this seam then gets 'busy' and refuses by name ("another client holds the
// mothership door") instead of waiting it out.
//
// Facts, not words (tech-design §2.4, v3 check finding 2; review F2): for the
// `operator` caller, fleet_list and fleet_events pass through an ALLOW-list
// shape: only named fields survive, a message body becomes {ts, source,
// chars}, a waiting sentence becomes `true`, a process command line becomes
// its program name, and every dropped key is listed by name in
// `operatorShape.withheldKeys`. fleet_peek is the one tool that returns a
// session's words; the server wraps them as quoted DATA. The phone's
// fleet.list keeps its full shape: the trim lives on this door only.
'use strict';

const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PIPE_PREFIX = '\\\\.\\pipe\\';
const PIPE_RE = /^\\\\\.\\pipe\\mothership-op-[A-Za-z0-9_-]{8,64}$/;
const SERVER_FILE = path.join(__dirname, 'mcp-server.mjs');
const PIPE_PROTOCOL = 1;
const DIAL_MS = 60_000;
const CALL_MS = 30_000;
const HANDSHAKE_MS = 5_000;
const PID_CHECK_MS = 10_000;
const BUSY_GRACE_MS = 2_500;
const REPLY_MARGIN_MS = 250;
const MAX_QUEUE = 16;
const BACKOFF_FIRST_MS = 50;
const BACKOFF_MAX_MS = 1_000;
const MAX_LINE = 8 * 1024 * 1024;
const MAX_ARG_STRING = 256;
const MAX_ARG_LIST = 32;
const SOFT_DIAL_ERRORS = new Set(['ENOENT', 'EBUSY', 'ECONNREFUSED', 'EPIPE', 'ECONNRESET', 'EAGAIN']);

/** MCP tool name -> the verbs.js row it reads. helm_status reads op.status like any other row. */
const TOOL_MAP = Object.freeze({
  fleet_list: 'fleet.list',
  fleet_peek: 'fleet.peek',
  fleet_events: 'fleet.events',
  helm_status: 'op.status',
  // Slice 5: the reply to a native SendMessage, read off the hook bus.
  fleet_await: 'fleet.await',
  // Slice 6: the hands. fleet_close maps to an irreversible verb; for the
  // operator caller verbs.dispatch runs its own operator path (operator-close.js).
  fleet_headroom: 'fleet.headroom',
  fleet_spawn: 'fleet.spawn',
  fleet_wrap: 'fleet.wrap',
  fleet_close: 'fleet.close',
  fleet_stop: 'fleet.stop',
  card_send: 'card.send',
  card_stop: 'card.stop',
  card_model: 'card.model',
  desk_receipt: 'desk.receipt',
  // Reach: one turn into a Codex / Grok / agy / opencode / Muse conversation (lib/fleet/tell-any.js).
  session_tell: 'fleet.tellAny',
  // Slice 8b: the Agent Hub's eight agents (lib/operator/hub.js).
  hub_agents: 'hub.agents',
  hub_ask: 'hub.ask',
  hub_thread: 'hub.thread',
  // Agent Core slice 25 (Q2): CARL's schedule and notify doors (lib/operator/doors.js).
  schedule_this: 'door.schedule',
  schedule_list: 'door.schedules',
  schedule_cancel: 'door.unschedule',
  notify_lenny: 'door.notify',
});

/** The only argument names each tool may pass down; everything else is dropped. */
const TOOL_ARGS = Object.freeze({
  fleet_list: ['fresh', 'light'],
  fleet_peek: ['sessionId', 'name', 'lines'],
  fleet_events: ['since', 'sessionId', 'kinds', 'limit', 'epoch'],
  helm_status: [],
  fleet_await: ['opId', 'toolUseId', 'to', 'waitMs'],
  fleet_headroom: ['provider'],
  fleet_spawn: ['repo', 'name', 'task', 'lane', 'provider', 'model', 'opId', 'saidId'],
  fleet_wrap: ['sessionId', 'name', 'opId', 'force', 'waitMs'],
  fleet_close: ['key', 'sessionId', 'name', 'saidId', 'reason', 'skipWrap', 'opId'],
  fleet_stop: ['sessionId', 'key'],
  card_send: ['key', 'text', 'noQueue', 'waitMs'],
  card_stop: ['key'],
  card_model: ['key', 'model', 'provider', 'effort'],
  desk_receipt: ['target'],
  session_tell: ['cli', 'sessionId', 'text', 'waitMs'],
  hub_agents: [],
  hub_ask: ['agent', 'text', 'waitMs', 'thread_id'],
  hub_thread: ['thread_id'],
  schedule_this: ['name', 'prompt', 'at', 'inMinutes', 'opId'],
  schedule_list: ['all'],
  schedule_cancel: ['id', 'opId'],
  notify_lenny: ['title', 'body', 'opId'],
});

/**
 * The few arguments that carry prose, not ids: a worker's brief, a card
 * message and a question to a Hub agent may be longer than MAX_ARG_STRING
 * (the server still caps the whole call at 16 KB of JSON).
 */
const LONG_ARGS = Object.freeze({ fleet_spawn: { task: 12_000 }, card_send: { text: 12_000 }, session_tell: { text: 12_000 }, hub_ask: { text: 7_500 },
  // Slice 25: a note to himself and the body of a push (doors.js holds the exact caps, 4000 and 600).
  schedule_this: { prompt: 4_000 }, notify_lenny: { body: 600 } });

/**
 * A tool whose verb waits by design gets more than the 30 s call cap: fleet_await
 * waits up to 60 s for the target's Stop. The server side (mcp-server.mjs
 * CALL_EXTRA_MS) widens its deadline by the same amount, so the cap still ends
 * at min(this, the frame's deadline less the reply margin). hub_ask (slice 8b)
 * waits for a Hub agent's turn: up to 240 s of polling after a first request
 * that may itself run for minutes, all under hub.js's own 285 s ceiling, so
 * 30 + 260 s here. The door serves one call at a time, so CARL's other tools
 * wait behind a hub_ask (a queued call past its deadline is answered "not run").
 */
const TOOL_EXTRA_MS = Object.freeze({ fleet_await: 35_000, card_send: 10_000, fleet_wrap: 10_000, fleet_close: 15_000, fleet_spawn: 15_000, session_tell: 70_000, hub_ask: 260_000 });

const CALLER = 'operator';

// Agent Core slice 25 (Q2): the seam GRANT. A door that must know a call came
// through CARL's authenticated MCP door (doors.js) cannot trust `caller`
// alone: any in-process path can write the string. So every call this seam
// dispatches runs inside an async context holding a frozen grant, minted only
// in attach() (after the OS-pid check and the hello) and revoked when that
// pipe closes. The params are untouched (no hidden key for a deep-equal to
// trip on, nothing an argument can name); the context follows the call through
// the brain's caller wrappers and every await below them. A phone frame is
// dispatched from the hub socket's own context and never holds one.
// grantOf() -> the grant while its connection is live, else null.
const { AsyncLocalStorage } = require('async_hooks');
const SEAM_CONTEXT = new AsyncLocalStorage();
const LIVE_GRANTS = new WeakSet();
function grantOf() {
  const g = SEAM_CONTEXT.getStore();
  return g && LIVE_GRANTS.has(g) ? g : null;
}

/** The key shape op.status keeps (ok, status, reason, state): a reference for verbs.test.js only. helm_status no longer answers with it; it dispatches op.status. */
function helmStatusStub() {
  return { ok: true, status: 'partial', reason: 'op.status is not built yet (slice 4.3); this is a stub', state: 'not started' };
}

/** Twin of mcp-server.mjs pipeNameFor: the pipe path a token implies. */
function pipeNameFor(token) {
  return `${PIPE_PREFIX}mothership-op-${crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 24)}`;
}

/** A bare name or a full path -> the full path, or null when it is not ours. */
function normalizePipe(v) {
  if (typeof v !== 'string' || !v) return null;
  const full = v.startsWith(PIPE_PREFIX) ? v : `${PIPE_PREFIX}${v}`;
  return PIPE_RE.test(full) ? full : null;
}

function pickArgs(tool, args) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const out = {};
  for (const k of TOOL_ARGS[tool] || []) if (a[k] !== undefined) out[k] = a[k];
  return out;
}

/** Size limits on what reaches a verb (review F9). -> a reason, or null. Pure. */
function argProblem(args, tool = null) {
  const long = (tool && LONG_ARGS[tool]) || {};
  for (const [k, v] of Object.entries(args)) {
    const cap = long[k] || MAX_ARG_STRING;
    if (typeof v === 'string' && v.length > cap) return `argument ${k} is ${v.length} characters; the cap is ${cap}`;
    if (Array.isArray(v)) {
      if (v.length > MAX_ARG_LIST) return `argument ${k} has ${v.length} entries; the cap is ${MAX_ARG_LIST}`;
      if (v.some((x) => typeof x !== 'string' || x.length > MAX_ARG_STRING)) return `argument ${k} must be short strings`;
    } else if (v && typeof v === 'object') {
      return `argument ${k} may not be an object`;
    }
  }
  return null;
}

// -- facts, not words ---------------------------------------------------------

const BODY_KEYS = new Set(['text', 'message', 'last_assistant_message', 'prompt', 'title', 'cmd', 'commandLine', 'CommandLine']);

function withheld(s) {
  return `[${s.length} chars withheld; fleet_peek returns a session's words as quoted data]`;
}

/**
 * The second layer: a deep copy with every message body replaced by its size.
 * `lastMessage` keeps {ts, source, chars, truncated}; a `waiting` sentence
 * becomes `true` (its kind stays in `waitingType`); any other body-named string
 * anywhere becomes a size note. Pure.
 */
function factsOnly(v, key) {
  if (Array.isArray(v)) return v.map((x) => factsOnly(x));
  if (!v || typeof v !== 'object') {
    if (typeof v === 'string' && key && BODY_KEYS.has(key)) return withheld(v);
    return v;
  }
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === 'lastMessage' && x && typeof x === 'object' && !Array.isArray(x)) {
      const lm = { ts: x.ts || null, source: x.source || null, chars: typeof x.text === 'string' ? x.text.length : 0 };
      if (x.truncated) lm.truncated = true;
      out[k] = lm;
    } else if (k === 'waiting' && typeof x === 'string') {
      out[k] = true;
    } else {
      out[k] = factsOnly(x, k);
    }
  }
  return out;
}

/** A command line -> its program's file name only ("claude.exe"). Pure. */
function programOf(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  const s = cmd.trim();
  const first = s.startsWith('"') ? s.slice(1, (s.indexOf('"', 1) + 1 || s.length + 1) - 1) : s.split(/\s+/)[0];
  const base = first.split(/[\\/]/).pop();
  return base ? base.slice(0, 64) : null;
}

// The allow-list (review F2). A key not named here never reaches OPERATOR;
// its name is reported in operatorShape.withheldKeys so the gap is visible.
const SHAPES = Object.freeze({
  fleet_list: {
    top: ['ok', 'status', 'reason', 'asOf', 'machineId', 'bridge', 'sources', 'counts', 'peers', 'unregistered', 'cards', 'otherCliSessions', 'selfCheckSummary'],
    peers: ['machineId', 'sessionId', 'short', 'name', 'nameSource', 'nameAmbiguous', 'owner', 'ownerBasis', 'kind', 'kindBasis',
      'entrypoint', 'interactive', 'status', 'statusAgeS', 'statusUpdatedAt', 'waiting', 'waitingType', 'hookCoverage', 'cwd',
      'pid', 'ppid', 'startedAt', 'sessionAgeS', 'updatedAt', 'idleMin', 'memMb', 'rcLinked', 'version', 'procStart', 'headless',
      'source', 'registry', 'wrap', 'lastMessage', 'transcript', 'transcriptBytes', 'lastMessageError', 'settingSourcesEmpty',
      'lastEvent', 'mixed', 'promptsSinceLastStop', 'ended'],
    unregistered: ['pid', 'ppid', 'memMb', 'started', 'why'],
    cards: ['key', 'name', 'provider', 'model', 'effort', 'busy', 'lastUsed', 'spawnedByCarl'],
    // Reach: Codex / Grok / Antigravity / opencode / Muse conversations. Facts only: the title is
    // the session's own words, so factsOnly() withholds it (fleet_peek returns it as quoted data).
    otherCliSessions: ['sessionId', 'nativeSessionId', 'cli', 'label', 'kind', 'title', 'cwd', 'model', 'lastActiveAt', 'lastActiveAgeS',
      'live', 'liveState', 'liveBasis', 'storeBusy', 'owner', 'tellable', 'tellableWhy', 'source'],
  },
  fleet_events: {
    top: ['ok', 'status', 'reason', 'cursor', 'events', 'folded', 'truncated', 'coverage', 'files', 'bus'],
    events: ['seq', 'at', 'sessionId', 'event', 'type', 'reason', 'source', 'synthetic', 'basis', 'replayed'],
  },
});

function pick(obj, keys, where, dropped) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  const allow = new Set(keys);
  for (const [k, v] of Object.entries(obj)) {
    if (allow.has(k)) out[k] = v;
    else dropped.add(`${where}${k}`);
  }
  return out;
}

/** The operator's shape of one fleet_list / fleet_events result. Pure; the input is not mutated. */
function allowOnly(tool, result) {
  const shape = SHAPES[tool];
  if (!shape || !result || typeof result !== 'object') return result;
  const dropped = new Set();
  const top = pick(result, shape.top, '', dropped);
  for (const list of Object.keys(shape)) {
    if (list === 'top' || !Array.isArray(top[list])) continue;
    top[list] = top[list].map((row) => {
      const r = pick(row, shape[list], `${list}[].`, dropped);
      if (tool === 'fleet_list' && list === 'unregistered' && row && typeof row === 'object') r.program = programOf(row.cmd);
      return r;
    });
  }
  const out = factsOnly(top);
  out.operatorShape = { allowList: true, withheldKeys: [...dropped].sort() };
  return out;
}

/** What the door hands back for one tool's verb result. */
function shapeForOperator(tool, result) {
  if (tool === 'fleet_list' || tool === 'fleet_events') return allowOnly(tool, result);
  return result;
}

// -- the OS pid of the pipe server on a connected handle -----------------------

const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const PID_PS = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -Namespace MothershipOp -Name PipePid -MemberDefinition '[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern bool GetNamedPipeServerProcessId(System.IntPtr h, out uint pid); [DllImport(\"kernel32.dll\")] public static extern System.IntPtr GetStdHandle(int n);'",
  '$h=[MothershipOp.PipePid]::GetStdHandle(-10); $id=[uint32]0',
  'if([MothershipOp.PipePid]::GetNamedPipeServerProcessId($h,[ref]$id)){ [Console]::Out.Write("pid=$id") } else { [Console]::Out.Write("err=" + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }',
].join('\n');
const PID_PS_B64 = Buffer.from(PID_PS, 'utf16le').toString('base64');

/**
 * The OS fact: which process serves the pipe on THIS connected socket. A
 * PowerShell child inherits a duplicate of the socket's handle as its stdin and
 * asks GetNamedPipeServerProcessId; it reads nothing from the pipe (the check
 * runs before the token line, when the server has nothing to say). The only
 * process this ever stops is that child, by its own handle, on its timeout.
 * -> {ok:true, pid} | {ok:false, reason}
 */
function osServerPid(sock, { timeoutMs = PID_CHECK_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', PID_PS_B64],
        { stdio: [sock, 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ ok: false, reason: `could not start powershell to read the pipe server's pid: ${e && e.message ? e.message : String(e)}` });
      return;
    }
    let out = '';
    let done = false;
    // Handing a socket to spawn() stops Node reading it (so parent and child
    // never both read); reading starts again here, once the child is done.
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); if (!sock.destroyed) sock.resume(); resolve(r); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ ok: false, reason: `reading the pipe server's pid from the OS took longer than ${Math.round(timeoutMs / 1000)} s` });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.resume();
    child.on('error', (e) => finish({ ok: false, reason: `powershell could not read the pipe server's pid: ${e.code || e.message}` }));
    child.on('close', () => {
      const m = /pid=(\d+)/.exec(out);
      if (m && Number(m[1]) > 0) { finish({ ok: true, pid: Number(m[1]) }); return; }
      const er = /err=(\d+)/.exec(out);
      finish({ ok: false, reason: er ? `GetNamedPipeServerProcessId failed (win32 error ${er[1]})` : `no pid from the OS check (${out.trim().slice(0, 120) || 'empty output'})` });
    });
  });
}

function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
}

/**
 * NDJSON reader over Buffers (twin of mcp-server.mjs): O(n) in the line length,
 * UTF-8 safe across chunk splits, a line over `max` bytes is skipped to its
 * newline (O(1) memory) and reported once. `feed.onLine` can be swapped while
 * a partial line is buffered — nothing is lost at a handoff (review F6).
 */
const EDGE = 1024;
function lineReader(onLine, { max = MAX_LINE, onOverflowStart = null, onOverflow = null } = {}) {
  let parts = [];
  let size = 0;
  let skipping = null;
  const feed = (chunk) => {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    let at = 0;
    while (at < b.length) {
      const nl = b.indexOf(0x0a, at);
      const piece = b.subarray(at, nl < 0 ? b.length : nl);
      if (skipping) {
        skipping.tail = Buffer.from(Buffer.concat([skipping.tail, piece]).subarray(-EDGE));
      } else {
        parts.push(piece);
        size += piece.length;
        if (size > max) {
          const all = Buffer.concat(parts);
          skipping = { head: Buffer.from(all.subarray(0, EDGE)), tail: Buffer.from(all.subarray(-EDGE)) };
          parts = [];
          size = 0;
          if (feed.onOverflowStart) feed.onOverflowStart();
        }
      }
      if (nl < 0) return;
      at = nl + 1;
      if (skipping) {
        const s = skipping;
        skipping = null;
        if (feed.onOverflow) feed.onOverflow({ head: s.head.toString('utf8'), tail: s.tail.toString('utf8') });
        continue;
      }
      const line = (parts.length === 1 ? parts[0] : Buffer.concat(parts)).toString('utf8').replace(/\r$/, '');
      parts = [];
      size = 0;
      if (line.trim()) feed.onLine(line);
    }
  };
  feed.onLine = onLine;
  feed.onOverflowStart = onOverflowStart;
  feed.onOverflow = onOverflow;
  return feed;
}

const refused = (reason, extra) => ({ ok: false, status: 'refused', reason, ...extra });

/**
 * One door. Options:
 *   pipeName           \\.\pipe\mothership-op-<name> (or the bare name)
 *   token              the run token the server expects on the first line
 *   expectedServerPid  the pid the launcher reported for the MCP child (optional)
 *   verifyPid          ({pid, pipeName, source:'os'}) -> {ok, reason} | Promise (optional)
 *                      — at least one of the two is required (fail closed);
 *                      `pid` is the OS's answer for the connected handle
 *   expectedExeSha256  the server file's hash; default = our own mcp-server.mjs
 *                      (null skips the check)
 *   dispatch           (verb, params) -> Promise<law-2>; default verbs.dispatch
 *   onState            (status) -> void, on every state change
 *   log, dialTimeoutMs (60 s), callTimeoutMs (30 s), handshakeMs (5 s),
 *   pidCheckMs (10 s), busyGraceMs (2.5 s), maxQueue (16),
 *   backoffFirstMs (50), backoffMaxMs (1000), reconnect (true)
 *   connect            (pipeName) -> net.Socket; default net.connect (tests only)
 *   serverPidOf        (sock) -> Promise<{ok, pid}|{ok:false, reason}>;
 *                      default osServerPid (tests only)
 */
function createSeam(opts = {}) {
  const pipeName = normalizePipe(opts.pipeName);
  const token = typeof opts.token === 'string' ? opts.token : '';
  const expectedServerPid = opts.expectedServerPid == null ? null : Number(opts.expectedServerPid);
  const verifyPid = typeof opts.verifyPid === 'function' ? opts.verifyPid : null;
  const expectedExeSha256 = opts.expectedExeSha256 === undefined ? undefined : opts.expectedExeSha256;
  const dispatch = typeof opts.dispatch === 'function' ? opts.dispatch : (verb, params) => require('./verbs').dispatch(verb, params);
  const log = typeof opts.log === 'function' ? opts.log : (l) => console.log(l);
  const onState = typeof opts.onState === 'function' ? opts.onState : null;
  const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
  const dialTimeoutMs = num(opts.dialTimeoutMs, DIAL_MS);
  const callTimeoutMs = num(opts.callTimeoutMs, CALL_MS);
  const handshakeMs = num(opts.handshakeMs, HANDSHAKE_MS);
  const pidCheckMs = num(opts.pidCheckMs, PID_CHECK_MS);
  const busyGraceMs = num(opts.busyGraceMs, BUSY_GRACE_MS);
  const maxQueue = num(opts.maxQueue, MAX_QUEUE);
  const backoffFirstMs = num(opts.backoffFirstMs, BACKOFF_FIRST_MS);
  const backoffMaxMs = num(opts.backoffMaxMs, BACKOFF_MAX_MS);
  const reconnect = opts.reconnect !== false;
  const connect = typeof opts.connect === 'function' ? opts.connect : (p) => net.connect(p);
  const serverPidOf = typeof opts.serverPidOf === 'function' ? opts.serverPidOf : (s) => osServerPid(s, { timeoutMs: pidCheckMs });

  const st = {
    state: 'idle',        // idle | dialling | connected | refused | lost | stopped
    reason: null,
    pid: null,
    connectedAt: null,
    attempts: 0,
    reconnects: 0,
    calls: 0,
    expired: 0,           // calls answered "not run" (waited past their deadline)
    queueFull: 0,
    cancelled: 0,
    inFlight: 0,
    maxInFlight: 0,
    heldBefore: false,
  };
  let sock = null;
  let liveGrant = null;   // slice 25: this connection's grant, revoked the moment the seam stops or the pipe closes
  let stopped = false;
  let sleeper = null;
  let current = null;

  const status = () => ({ ...st, pipeName });
  function setState(state, reason = null) {
    st.state = state;
    st.reason = reason;
    if (onState) { try { onState(status()); } catch { /* a listener's throw is not ours */ } }
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => { sleeper = null; resolve(); }, ms);
      sleeper = { t, resolve };
    });
  }

  async function checkPid(pid) {
    if (expectedServerPid != null && pid !== expectedServerPid) {
      return { ok: false, reason: `the OS says pid ${pid} serves the pipe, not the expected MCP child pid ${expectedServerPid}; refusing a squatted or stale pipe (the token was not sent)` };
    }
    if (verifyPid) {
      let v;
      try { v = await verifyPid({ pid, pipeName, source: 'os' }); } catch (e) { v = { ok: false, reason: `verifyPid threw: ${e && e.message ? e.message : String(e)}` }; }
      if (!v || v.ok !== true) return { ok: false, reason: `the pipe server pid ${pid} (from the OS) failed verification: ${(v && v.reason) || 'no reason given'} (the token was not sent)` };
    }
    return { ok: true };
  }

  function checkHello(m, osPid) {
    if (m.hello !== 'mothership-op' || m.protocol !== PIPE_PROTOCOL) {
      return `the pipe server's hello is not mothership-op protocol ${PIPE_PROTOCOL} (got ${String(m.hello).slice(0, 40)} / ${String(m.protocol).slice(0, 20)})`;
    }
    if (Number(m.pid) !== osPid) return `the pipe server says it is pid ${String(m.pid).slice(0, 20)}, but the OS says pid ${osPid} serves this pipe`;
    const want = expectedExeSha256 === undefined ? sha256File(SERVER_FILE) : expectedExeSha256;
    if (want && m.exeSha256 !== want) {
      return `the pipe server pid ${osPid} is not running this bridge's mcp-server.mjs (hash ${String(m.exeSha256).slice(0, 12)} is not ${String(want).slice(0, 12)}); OPERATOR needs a relaunch to pick up the new file`;
    }
    return null;
  }

  // One dial + OS pid check + handshake.
  // -> {ok:true, sock, reader, pid} | {soft:true, reason} | {busy:true} | {ok:false, reason}
  function attempt() {
    return new Promise((resolve) => {
      let s;
      try { s = connect(pipeName); } catch (e) { resolve({ soft: true, reason: e.code || e.message }); return; }
      let done = null;
      let hsTimer = null;
      let osPid = null;
      const extra = [];
      const finish = (r, bye) => {
        if (done) return;
        done = r;
        clearTimeout(hsTimer);
        if (r.ok) {
          s.pause();
          r.sock = s;
          r.reader = reader;
          r.extra = extra;
        } else if (bye) {
          // Tell the server why before the pipe closes, so OPERATOR's tools can quote it.
          reader.onLine = () => {};
          s.end(`${JSON.stringify({ type: 'bye', reason: bye })}\n`);
          setTimeout(() => s.destroy(), 200).unref();
        } else {
          reader.onLine = () => {};
          s.destroy();
        }
        resolve(r);
      };
      const reader = lineReader((line) => {
        if (done) { if (done.ok) extra.push(line); return; }
        if (osPid == null) { finish({ ok: false, reason: 'the pipe server spoke before the token line' }); return; }
        let m;
        try { m = JSON.parse(line); } catch { finish({ ok: false, reason: 'the pipe server answered with something that is not JSON' }); return; }
        if (m && m.type === 'refused' && m.code === 'busy') { finish({ busy: true }); return; }
        if (m && m.type === 'refused') { finish({ ok: false, reason: `the pipe server refused us: ${String(m.reason || 'no reason given').slice(0, 200)}` }); return; }
        if (m && m.type === 'hello') {
          const bad = checkHello(m, osPid);
          if (bad) { finish({ ok: false, reason: bad }, bad); return; }
          finish({ ok: true, pid: osPid });
          return;
        }
        finish({ ok: false, reason: 'the pipe server did not say hello' });
      }, { onOverflowStart: () => finish({ ok: false, reason: 'the handshake line is too long' }) });
      s.on('data', (c) => reader(c));
      s.on('error', (e) => finish({ soft: true, reason: e.code || e.message }));
      s.on('close', () => finish({ soft: true, reason: 'closed during the handshake' }));
      s.on('connect', async () => {
        let os;
        try { os = await serverPidOf(s); } catch (e) { os = { ok: false, reason: `the OS pid check threw: ${e && e.message ? e.message : String(e)}` }; }
        if (done) return;
        if (stopped) { finish({ soft: true, reason: 'stopped' }); return; }
        if (!os || os.ok !== true || !Number.isInteger(os.pid) || os.pid <= 0) {
          finish({ ok: false, reason: `could not read the pipe server's pid from the OS, so the door stays shut: ${(os && os.reason) || 'no pid'}` });
          return;
        }
        const v = await checkPid(os.pid);
        if (done) return;
        if (!v.ok) { finish({ ok: false, reason: v.reason, pid: os.pid }); return; }
        osPid = os.pid;
        hsTimer = setTimeout(() => finish({ ok: false, reason: `the pipe server did not answer the token line within ${handshakeMs} ms` }), handshakeMs);
        s.write(`${JSON.stringify({ type: 'auth', token })}\n`);
      });
    });
  }

  // Dial until a verified connection, a refusal, a stop or the window closes.
  async function dialLoop() {
    const t0 = Date.now();
    const deadline = t0 + dialTimeoutMs;
    let wait = backoffFirstMs;
    let lastSoft = null;
    let busySince = null;
    setState('dialling');
    for (;;) {
      if (stopped) return refused('the seam was stopped');
      st.attempts++;
      const r = await attempt();
      if (stopped) { if (r.sock) r.sock.destroy(); return refused('the seam was stopped'); }
      if (r.ok) {
        attach(r.sock, r.pid, r.reader, r.extra);
        return { ok: true, status: 'done', reason: null, pid: r.pid, attempts: st.attempts, ms: Date.now() - t0 };
      }
      if (r.busy) {
        // 'busy' = someone holds the door. Only our own just-dropped connection
        // earns a short wait (the server may not have seen the close yet).
        if (busySince == null) busySince = Date.now();
        if (!st.heldBefore || Date.now() - busySince >= busyGraceMs) {
          const reason = st.heldBefore
            ? `another client still holds the mothership door ${Math.round(busyGraceMs / 100) / 10} s after our connection dropped (a squat or a second bridge)`
            : 'another client holds the mothership door (a squat or a second bridge)';
          setState('refused', reason);
          log(`[operator] mcp door REFUSED: ${reason}`);
          return refused(reason);
        }
        lastSoft = 'the server still held our dropped connection';
      } else if (!r.soft) {
        setState('refused', r.reason);
        log(`[operator] mcp door REFUSED: ${r.reason}`);
        return refused(r.reason, r.pid ? { pid: r.pid } : undefined);
      } else {
        lastSoft = r.reason;
      }
      if (Date.now() + wait > deadline) {
        const reason = `no mcp server answered on ${pipeName} within ${Math.round(dialTimeoutMs / 100) / 10} s (last: ${lastSoft})`;
        setState('lost', reason);
        log(`[operator] mcp door: ${reason}`);
        return { ok: false, status: 'error', reason, attempts: st.attempts };
      }
      await sleep(wait);
      wait = Math.min(backoffMaxMs, wait * 2);
    }
  }

  function dial() {
    current = dialLoop();
    return current;
  }

  // -- serving -----------------------------------------------------------------

  async function runCall(tool, args, budgetMs, grant = null) {
    if (!Object.prototype.hasOwnProperty.call(TOOL_MAP, tool)) return refused(`unknown tool ${String(tool).slice(0, 80)}`);
    const verb = TOOL_MAP[tool];
    const picked = pickArgs(tool, args);
    const bad = argProblem(picked, tool);
    if (bad) return refused(`${verb}: ${bad}`);
    let timer = null;
    const cap = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, status: 'error', reason: `${verb} took longer than ${Math.round(budgetMs / 100) / 10} s; the bridge stopped waiting` }), budgetMs);
    });
    try {
      // caller goes LAST: no argument can claim to be someone else.
      // The verb runs inside this connection's grant context (slice 25; grantOf).
      const call = () => dispatch(verb, { ...picked, caller: CALLER });
      const work = Promise.resolve().then(() => (grant ? SEAM_CONTEXT.run(grant, call) : call()));
      const r = await Promise.race([work.catch((e) => ({ ok: false, status: 'error', reason: `${verb} threw: ${e && e.message ? e.message : String(e)}` })), cap]);
      if (!r || typeof r !== 'object' || typeof r.ok !== 'boolean') return { ok: false, status: 'error', reason: `${verb} returned an unshaped result` };
      return shapeForOperator(tool, r);
    } finally {
      clearTimeout(timer);
    }
  }

  function attach(s, pid, reader, extra) {
    sock = s;
    st.pid = pid;
    st.connectedAt = new Date().toISOString();
    st.heldBefore = true;
    setState('connected');
    log(`[operator] mcp door connected: ${pipeName} served by pid ${pid} (pid read from the OS)`);
    const grant = Object.freeze({ pipe: pipeName, pid, connectedAt: st.connectedAt });
    LIVE_GRANTS.add(grant);
    liveGrant = grant;
    const queue = [];
    let running = null;
    let busy = false;
    const reply = (id, result) => { if (!s.destroyed) s.write(`${JSON.stringify({ type: 'result', id, result })}\n`); };
    const pump = async () => {
      if (busy) return;
      busy = true;
      while (queue.length && !s.destroyed) {
        const m = queue.shift();
        const toolCap = callTimeoutMs + (TOOL_EXTRA_MS[m.tool] || 0);
        const budget = Number.isFinite(m.deadline) ? Math.min(toolCap, m.deadline - Date.now() - REPLY_MARGIN_MS) : toolCap;
        if (budget <= 0) {
          st.expired++;
          reply(m.id, refused(`${String(m.tool).slice(0, 40)} waited in the door's queue past its deadline; not run`));
          continue;
        }
        st.calls++;
        st.inFlight++;
        st.maxInFlight = Math.max(st.maxInFlight, st.inFlight);
        running = m;
        let result;
        try { result = await runCall(m.tool, m.args, budget, s.destroyed ? null : grant); } finally { st.inFlight--; running = null; }
        if (!m.cancelled) reply(m.id, result);
      }
      busy = false;
    };
    reader.onLine = (line) => {
      let m;
      try { m = JSON.parse(line); } catch { log('[operator] mcp door: dropped a line that is not JSON'); return; }
      if (!m || m.id == null) return;
      if (m.type === 'cancel') {
        const i = queue.findIndex((q) => q.id === m.id);
        if (i >= 0) { queue.splice(i, 1); st.cancelled++; } else if (running && running.id === m.id) { running.cancelled = true; st.cancelled++; }
        return;
      }
      if (m.type !== 'call') return;
      if (queue.length >= maxQueue) {
        st.queueFull++;
        reply(m.id, refused(`the door's queue is full (${maxQueue} calls waiting); not run`));
        return;
      }
      queue.push(m);
      pump();
    };
    reader.onOverflowStart = () => { log('[operator] mcp door: a line over 8 MiB; closing the pipe'); s.destroy(); };
    for (const line of extra) reader.onLine(line);
    s.resume();
    s.on('close', () => {
      LIVE_GRANTS.delete(grant);
      if (liveGrant === grant) liveGrant = null;
      if (sock === s) sock = null;
      queue.length = 0;
      if (stopped) return;
      setState('lost', 'the pipe dropped');
      if (!reconnect) { log(`[operator] mcp door: pipe dropped (pid ${pid}); not redialling`); return; }
      st.reconnects++;
      log(`[operator] mcp door: pipe dropped (pid ${pid}); redialling for up to ${Math.round(dialTimeoutMs / 1000)} s`);
      dial().then((r) => { if (r.ok) log(`[operator] mcp door reconnected (pid ${r.pid})`); });
    });
  }

  /** Dial (or report the dial in progress). After 'lost' or 'refused' it dials again. */
  function start() {
    if (stopped) return Promise.resolve(refused('the seam was stopped'));
    if (!pipeName) {
      setState('refused', `not a mothership-op named pipe: ${String(opts.pipeName).slice(0, 120)} (never a TCP port)`);
      return Promise.resolve(refused(st.reason));
    }
    if (!token) {
      setState('refused', 'no run token to send');
      return Promise.resolve(refused(st.reason));
    }
    if (expectedServerPid == null && !verifyPid) {
      setState('refused', 'no server pid to check against (expectedServerPid or verifyPid is required)');
      return Promise.resolve(refused(st.reason));
    }
    if (current && (st.state === 'dialling' || st.state === 'connected')) return current;
    return dial();
  }

  function stop() {
    stopped = true;
    if (liveGrant) { LIVE_GRANTS.delete(liveGrant); liveGrant = null; }
    setState('stopped');
    if (sleeper) { clearTimeout(sleeper.t); sleeper.resolve(); sleeper = null; }
    if (sock) { const s = sock; sock = null; s.destroy(); }
    return Promise.resolve();
  }

  /** Tests only: drop the live pipe as if the server went away. */
  function _drop() { if (sock) sock.destroy(); }

  return { start, stop, status, _drop };
}

module.exports = {
  createSeam, grantOf, pipeNameFor, normalizePipe, pickArgs, argProblem, factsOnly, allowOnly, programOf, shapeForOperator, helmStatusStub,
  osServerPid, lineReader,
  TOOL_MAP, TOOL_ARGS, TOOL_EXTRA_MS, LONG_ARGS, CALLER, SERVER_FILE, PIPE_PROTOCOL, DIAL_MS, CALL_MS, MAX_QUEUE, REPLY_MARGIN_MS,
};
