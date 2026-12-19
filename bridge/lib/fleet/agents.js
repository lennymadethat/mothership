// Fleet eyes — every Claude Code session on this machine, read-only.
//
// Three sources, joined, each one named in the answer:
//   1. `claude agents --json --all` — the SUPPORTED outside read (docs). Gives
//      {pid, cwd, kind, startedAt, sessionId, name, status}. Nothing else.
//   2. ~/.claude/sessions/<pid>.json — the session's own record: entrypoint,
//      nameSource, procStart, statusUpdatedAt, messagingSocketPath, the Remote
//      Control link. Written by the session; read defensively (mid-write, gone).
//   3. lib/system.js claudeProcs — the process table (memory, parent pid, exe
//      path) and the classifier verdict (cli / cli-unregistered / desktop).
// Slice 3 lays the hook event bus (lib/fleet/events.js, injected) over every
// answer: hook coverage, the Stop's text, waiting, mixed — see withEvents().
//
// Identity is (machineId, sessionId). A NAME IS A LABEL, NEVER A KEY: two live
// sessions were both `lenny-8a` on 2026-10-01 and again on 2026-10-02. Rows
// carry `nameAmbiguous` so every surface can say "same name — 2 sessions".
//
// Reads from an elevated bridge see every session; a Medium-integrity reader
// does not see elevated ones (slice 0, probe i). Each answer therefore says
// which reader produced it (`bridge.il`).
//
// No LLM, no process spawned beyond the CLI's own `agents` subcommand, no
// write anywhere. Counts move (18→23 overnight); every answer is stamped.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const tailer = require('./transcript-tail');

const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
const CACHE_MS = 2000;          // one shared read per 2 s; concurrent callers coalesce
const AGENTS_TIMEOUT_MS = 8000;

let deps = {
  machineId: 'unknown',
  resolveClaude: () => 'claude',
  claudeProcs: (cb) => cb({ error: 'claudeProcs not wired', procs: [] }),
  bridgeToken: (cb) => cb({ il: 'unknown', elevated: null }),
  wrapStatus: () => ({ state: 'none' }),
  cards: () => [],
  bridgePid: process.pid,
  sessionsDir: SESSIONS_DIR,      // injectable so tests never read the real registry
  projectsDir: undefined,         // undefined = transcript-tail's default
  // Slice 3: the event bus (lib/fleet/events.js), injected by bridge.js — null
  // here so a test (or a bridge whose bus failed to load) gets hookCoverage
  // null, never a guess. Read on every list(), never at require() time.
  events: null,
  // cmd.exe pids the bridge spawned `--setting-sources ""` children under
  // (lib/claude.js settingSourcesEmptyParents: pid -> spawn ms).
  settingSourcesEmptyParents: () => null,
  // Pids the bridge's own held operator (CARL) owns: its claude.exe plus any
  // known launcher pid. operator-launch.exe starts that claude through
  // CreateProcessWithTokenW, so its parent is the launcher/seclogon, never the
  // bridge pid, and without this the row reads agent-bridge. bridge.js passes
  //   operatorPids: () => (opBrain ? opBrain.pids() : [])
  // and brain.pids() is [claudePid, launcherPid] while CARL runs, [] while he
  // is off. Read on every list().
  operatorPids: () => [],
};
function configure(d) { deps = { ...deps, ...d }; }
function settings() { return { sessionsDir: deps.sessionsDir, projectsDir: deps.projectsDir, machineId: deps.machineId }; }

/* ------------------------------------------------------------ source 1 -- */

function readAgentsJson() {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let cmd;
    try { cmd = deps.resolveClaude(); } catch (e) { cmd = null; }
    if (!cmd) return resolve({ ok: false, error: 'cli binary not found', ms: 0, rows: [] });
    execFile(cmd, ['agents', '--json', '--all'], {
      encoding: 'utf8', timeout: AGENTS_TIMEOUT_MS, windowsHide: true,
      cwd: process.env.USERPROFILE || os.homedir(), maxBuffer: 8 * 1024 * 1024,
    }, (err, out, serr) => {
      const ms = Date.now() - t0;
      if (err) {
        const why = err.killed ? `timed out after ${AGENTS_TIMEOUT_MS} ms`
          : err.code === 'ENOENT' ? 'cli binary not found'
            : String((serr || '').trim() || err.message).slice(0, 300);
        return resolve({ ok: false, error: `agents --json failed: ${why}`, ms, rows: [] });
      }
      try {
        const j = JSON.parse(out || '[]');
        resolve({ ok: true, ms, rows: Array.isArray(j) ? j : [] });
      } catch (e) {
        resolve({ ok: false, error: `agents --json unparseable: ${e.message}`, ms, rows: [] });
      }
    });
  });
}

/* ------------------------------------------------------------ source 2 -- */

async function readRegistry() {
  const fsp = fs.promises;
  let names;
  const dir = deps.sessionsDir;
  try { names = await fsp.readdir(dir); } catch (e) {
    return { ok: false, error: `registry unreadable: ${e.code || e.message}`, records: [] };
  }
  const records = [];
  let unreadable = 0;
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;            // skip the sessions' .key files
    try {
      const d = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8'));
      if (d && d.sessionId && d.pid) records.push(d);
    } catch { unreadable++; }                          // mid-write or just exited
  }
  return { ok: true, records, unreadable };
}

/* ------------------------------------------------------------ source 3 -- */

function readProcs() {
  return new Promise((resolve) => {
    try { deps.claudeProcs((r) => resolve(r || { procs: [] })); } catch (e) { resolve({ error: e.message, procs: [] }); }
  });
}
function readToken() {
  return new Promise((resolve) => {
    try { deps.bridgeToken((t) => resolve(t || { il: 'unknown', elevated: null })); } catch (e) { resolve({ il: 'unknown', elevated: null, error: e.message }); }
  });
}

/* --------------------------------------------------------- last message -- */

// One transcript tail per session, re-read only when the file grew. The first
// list pays ~60 ms per session; every later list is a stat per row.
const lastCache = new Map();  // sessionId -> { size, mtimeMs, lastMessage, file }
async function lastMessageFor(sessionId, cwd) {
  const file = await tailer.findTranscript(sessionId, cwd, { projectsDir: deps.projectsDir });
  if (!file) return { lastMessage: null, transcript: null };
  let st;
  try { st = await fs.promises.stat(file); } catch { return { lastMessage: null, transcript: file }; }
  const c = lastCache.get(sessionId);
  if (c && c.file === file && c.size === st.size && c.mtimeMs === st.mtimeMs) {
    return { lastMessage: c.lastMessage, title: c.title, transcript: file, transcriptBytes: st.size };
  }
  const t = await tailer.tail(file, { lines: tailer.MAX_LINES });
  const lastMessage = t.ok ? tailer.lastMessageFrom(t.lines) : null;
  const title = await tailer.titleFor(file);
  lastCache.set(sessionId, { file, size: st.size, mtimeMs: st.mtimeMs, lastMessage, title });
  return { lastMessage, title, transcript: file, transcriptBytes: st.size, tailError: t.ok ? null : t.reason };
}

/* ------------------------------------------------------------------ join -- */

const ageS = (ms, now) => (ms ? Math.max(0, Math.round((now - ms) / 1000)) : null);

// Who holds this session. `cli` = a terminal a person opened. `sdk-cli` = a
// held `-p` process; the bridge's own children have the bridge as parent, and
// the only other holder of sdk-cli sessions on this box is agent-bridge
// (its Agent Hub agents). Said with its basis so nobody reads it as more.
// The one exception is CARL, the bridge's held operator: launched through
// operator-launch.exe, its parent is not the bridge, so it is matched by the
// pids the bridge reports for it (deps.operatorPids) and marked role operator.
function operatorPidSet() {
  let list = null;
  try { list = deps.operatorPids(); } catch { list = null; }
  if (!Array.isArray(list)) return null;
  const set = new Set(list.map(Number).filter((n) => Number.isFinite(n) && n > 0));
  return set.size ? set : null;
}
function ownerOf(rec, proc) {
  const ep = (rec && rec.entrypoint) || null;
  if (ep === 'cli') return { owner: 'lenny', ownerBasis: 'entrypoint cli' };
  if (ep === 'sdk-cli') {
    const ops = operatorPidSet();
    const pid = Number((rec && rec.pid) || (proc && proc.pid)) || null;
    if (ops && ((pid && ops.has(pid)) || (proc && ops.has(Number(proc.ppid))))) {
      return { owner: 'bridge', ownerBasis: 'entrypoint sdk-cli, CARL (the held operator)', role: 'operator' };
    }
    if (proc && proc.ppid === deps.bridgePid) return { owner: 'bridge', ownerBasis: 'entrypoint sdk-cli, parent is this bridge' };
    return { owner: 'agent-bridge', ownerBasis: proc ? `entrypoint sdk-cli, parent pid ${proc.ppid}` : 'entrypoint sdk-cli, parent unknown' };
  }
  return { owner: 'unknown', ownerBasis: ep ? `entrypoint ${ep}` : 'no registry record' };
}

// A bridge child started with `--setting-sources ""` runs no user hooks. The
// registry row is the claude.exe; lib/claude.js records the cmd.exe above it.
// Tied only when the process table gives this claude.exe a ppid in that map
// AND a start time at or after the spawn (2 s clock slack) — otherwise unset.
const SPAWN_SLACK_MS = 2000;
function taggedParents() {
  let m = null;
  try { m = deps.settingSourcesEmptyParents(); } catch { m = null; }
  return m && typeof m.get === 'function' ? m : null;
}
function settingSourcesEmptyOf(proc, tagged) {
  if (!tagged || !proc || !proc.ppid || !(proc.started > 0)) return false;
  const spawnedMs = tagged.get(proc.ppid);
  return Number.isFinite(spawnedMs) && proc.started >= spawnedMs - SPAWN_SLACK_MS;
}

function buildRows({ agents, registry, procs, now, light }) {
  const byPidRec = new Map(registry.records.map((r) => [r.pid, r]));
  const bySidRec = new Map(registry.records.map((r) => [r.sessionId, r]));
  const byPidProc = new Map((procs.procs || []).map((p) => [p.pid, p]));
  const tagged = taggedParents();

  const rows = [];
  const seen = new Set();

  const push = (a, rec, source) => {
    const sessionId = (a && a.sessionId) || (rec && rec.sessionId);
    if (!sessionId || seen.has(sessionId)) return;
    seen.add(sessionId);
    const pid = (a && a.pid) || (rec && rec.pid) || null;
    const proc = pid ? byPidProc.get(pid) : null;
    const name = (a && a.name) || (rec && rec.name) || null;
    const statusRaw = (rec && rec.status) || (a && a.status) || null;
    // `shell` is its own state (the session dropped to a shell); busy/idle/
    // waiting come from either source, the registry's wins because it carries
    // the time it changed.
    const status = statusRaw === 'shell' ? 'shell' : ((a && a.status) || statusRaw || 'unknown');
    // A tagged child's parent is the cmd.exe this bridge spawned (shell:true),
    // not the bridge, so ownerOf alone would call it agent-bridge.
    const ssEmpty = settingSourcesEmptyOf(proc, tagged);
    const own = ownerOf(rec, proc);
    const { owner, ownerBasis, role } = own.role !== 'operator' && ssEmpty && rec && rec.entrypoint === 'sdk-cli'
      ? { owner: 'bridge', ownerBasis: 'entrypoint sdk-cli, parent is a cmd.exe this bridge spawned (--setting-sources "")' }
      : own;
    const kind = proc ? proc.kind : (rec ? 'cli' : 'unknown');
    rows.push({
      machineId: deps.machineId,
      sessionId,
      short: String(sessionId).slice(0, 8),
      name,
      nameSource: (rec && rec.nameSource) || null,
      nameAmbiguous: false,                 // set below once every row is in
      owner, ownerBasis,
      ...(role ? { role } : {}),            // 'operator' = CARL, the bridge's held operator (show "CARL", not a peer)
      kind,                                 // cli | cli-unregistered | desktop | unknown (from the classifier)
      kindBasis: proc ? 'classifier' : (rec ? 'registry only (process table did not list this pid)' : 'agents --json only'),
      entrypoint: (rec && rec.entrypoint) || null,
      interactive: a ? a.kind === 'interactive' : (rec ? rec.kind === 'interactive' : null),
      status,
      statusAgeS: rec && rec.statusUpdatedAt ? ageS(rec.statusUpdatedAt, now) : null,
      statusUpdatedAt: (rec && rec.statusUpdatedAt) || null,  // ms; the event overlay compares against it
      waiting: (a && a.waitingFor) || null,
      hookCoverage: null,                   // filled by the event overlay in list(); null when no bus is wired
      cwd: (a && a.cwd) || (rec && rec.cwd) || null,
      pid,
      ppid: proc ? proc.ppid : null,
      startedAt: (a && a.startedAt) || (rec && rec.startedAt) || null,
      sessionAgeS: ageS((a && a.startedAt) || (rec && rec.startedAt), now),
      updatedAt: (rec && rec.updatedAt) || null,
      idleMin: rec && rec.updatedAt ? Math.round((now - rec.updatedAt) / 60000) : null,
      memMb: proc && proc.mem ? Math.round(proc.mem / 1048576) : null,
      rcLinked: !!(rec && rec.bridgeSessionId),
      version: (rec && rec.version) || null,
      procStart: (rec && rec.procStart) || null,
      headless: proc ? !!proc.headless : null,
      source,                               // which source(s) this row came from
      registry: !!rec,
      wrap: deps.wrapStatus(sessionId),
      lastMessage: null,
      ...(ssEmpty ? { settingSourcesEmpty: true } : {}),
    });
  };

  for (const a of agents.rows) push(a, bySidRec.get(a.sessionId) || byPidRec.get(a.pid), agents.ok ? 'agents+registry' : 'registry');
  // Registry records the CLI did not list: a session the CLI missed, or a
  // stale file from a pid that exited. Only pids the process table confirms
  // are listed; the rest are counted, not shown as live.
  let staleRegistry = 0;
  for (const rec of registry.records) {
    if (seen.has(rec.sessionId)) continue;
    const proc = byPidProc.get(rec.pid);
    if (proc && proc.kind === 'cli') push(null, rec, 'registry');
    else staleRegistry++;
  }

  const nameCount = new Map();
  for (const r of rows) if (r.name) nameCount.set(r.name, (nameCount.get(r.name) || 0) + 1);
  for (const r of rows) r.nameAmbiguous = !!(r.name && nameCount.get(r.name) > 1);

  // Processes the classifier could not tie to a session: shown, not closeable.
  const unregistered = (procs.procs || [])
    .filter((p) => p.kind === 'cli-unregistered')
    .map((p) => ({ pid: p.pid, ppid: p.ppid, memMb: Math.round((p.mem || 0) / 1048576), started: p.started, why: p.why || 'no matching session record', cmd: p.cmd }));
  const desktop = (procs.procs || []).filter((p) => p.kind === 'desktop');

  rows.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return { rows, staleRegistry, unregistered, desktop, nameCount };
}

/* ------------------------------------------------------------- event bus -- */

// Slice 3: the hook bus's per-session record (lib/fleet/events.js) laid over
// the joined rows on EVERY answer, cached ones included. The overlay lives in
// memory, so a Stop heard a moment ago shows even on a 2 s cached read, and
// the cache itself keeps the plain join (the overlay is never applied twice).
// No bus wired, or the bus OFF → hookCoverage stays null, the hook counts are
// null, and sources.events says why: null, never a guess.
const tsMs = (v) => (typeof v === 'number' ? v : (Date.parse(v || '') || 0));
// The board's quote is capped like the transcript tail's (transcript-tail.js
// TEXT_CAP): the hook keeps up to 16 KB of the reply, and fleet.list goes to
// the phone on every reload. The verbatim text is fleet.peek's `lastStop`,
// sent once per peek, never once per row per reload.
const STOP_QUOTE_CAP = 600;

// The one shape of a `fleet.event` frame. An event carries its own `type`
// (a Notification's notification_type), so it is renamed `notificationType`
// and the frame's own type and machine go LAST: no event field can override
// them (a permission_prompt went out as type 'permission_prompt' once, and
// no phone listens for that).
function eventFrame(ev, machine) {
  const { type: notificationType, ...rest } = ev || {};
  return { ...rest, ...(notificationType ? { notificationType } : {}), type: 'fleet.event', machine };
}

function busState(ev) {
  if (!ev) return { active: false, reason: 'event bus not wired' };
  if (ev.active()) return { active: true, reason: null };
  let reason = 'off';
  try { const l = ev.list({ limit: 1 }); reason = (l && l.bus && l.bus.reason) || reason; } catch (e) { reason = `events.list threw: ${e.message}`; }
  return { active: false, reason };
}

function overlayRow(row, ev) {
  const r = { ...row };
  r.hookCoverage = ev.coverageFor(r);
  const ov = ev.overlayFor(r.sessionId);
  if (!ov) return r;
  r.lastEvent = ov.lastEvent || null;
  // The Stop hook's text replaces the transcript tail's quote only when it is
  // newer (or the tail had none — light reads), capped like the tail's.
  const stop = ov.lastStop;
  if (stop && typeof stop.text === 'string' && stop.text && (!r.lastMessage || tsMs(stop.at) > tsMs(r.lastMessage.ts))) {
    const full = stop.text;
    r.lastMessage = { text: full.length > STOP_QUOTE_CAP ? `${full.slice(0, STOP_QUOTE_CAP)}…` : full, ts: stop.at, source: 'stop-hook' };
    if (stop.truncated || full.length > STOP_QUOTE_CAP) r.lastMessage.truncated = true;
  }
  if (ov.waiting) {
    // ANY registry status newer than the wait wins, and so does the row's own
    // `waiting`: an approved permission flips the registry to busy, an Esc at
    // the prompt flips it to idle — neither sends a Stop. The web buckets on
    // `waiting` too, so the text must go with the status. idle_prompt still
    // lands: it fires ~60 s after the idle flip, so the registry is older.
    const regNewer = r.statusUpdatedAt && r.statusUpdatedAt > tsMs(ov.waiting.at);
    if (!regNewer) {
      r.waiting = ov.waiting.message || ov.waiting.type;
      // The Notification TYPE rides beside its text (1.9.45): the board splits
      // a stalled ask (permission_prompt / elicitation_* / agent_needs_input)
      // from a finished turn (idle_prompt) by it, never by matching words.
      r.waitingType = ov.waiting.type || null;
      r.status = 'waiting';
    }
  }
  r.mixed = !!ov.mixed;
  r.promptsSinceLastStop = ov.promptsSinceLastStop || 0;
  r.ended = ov.ended || null;
  return r;
}

function withEvents(data) {
  if (!data || typeof data !== 'object') return data;
  const ev = deps.events;
  let bus;
  try { bus = busState(ev); } catch (e) { bus = { active: false, reason: `events threw: ${e.message}` }; }
  const sources = { ...(data.sources || {}), events: bus };
  if (!data.ok || !Array.isArray(data.peers)) return { ...data, sources };
  const hookNull = { hookReported: null, hookNoneYet: null, hookNoCoverage: null };
  if (!bus.active) return { ...data, sources, counts: { ...(data.counts || {}), ...hookNull } };
  let rows;
  try {
    rows = data.peers.map((r) => overlayRow(r, ev));
  } catch (e) {
    // A throwing bus never costs the fleet read: the plain join, the reason named.
    return { ...data, sources: { ...sources, events: { active: false, reason: `event overlay threw: ${e.message}` } }, counts: { ...(data.counts || {}), ...hookNull } };
  }
  const cov = (s) => rows.filter((r) => r.hookCoverage && r.hookCoverage.state === s).length;
  const counts = {
    ...(data.counts || {}),
    busy: rows.filter((r) => r.status === 'busy').length,
    idle: rows.filter((r) => r.status === 'idle').length,
    shell: rows.filter((r) => r.status === 'shell').length,
    waiting: rows.filter((r) => r.status === 'waiting' || r.waiting).length,
    hookReported: cov('reported'),
    hookNoneYet: cov('none-yet'),
    hookNoCoverage: cov('no-hook-coverage'),
  };
  return { ...data, peers: rows, counts, sources };
}

/* ------------------------------------------------------------------ list -- */

let cache = { at: 0, data: null };
let inflight = null;

async function listUncached({ light = false } = {}) {
  const now = Date.now();
  const readAt = new Date(now).toISOString();
  const [agents, registry, procs, token] = await Promise.all([readAgentsJson(), readRegistry(), readProcs(), readToken()]);

  if (!agents.ok && !registry.ok) {
    return {
      ok: false, status: 'error',
      reason: `${agents.error}; ${registry.error}`,
      asOf: readAt, bridge: token, peers: [], counts: {},
      sources: { agentsJson: { ok: false, error: agents.error, ms: agents.ms, readAt }, registry: { ok: false, error: registry.error, readAt }, procs: { ok: !procs.error, error: procs.error || null, count: (procs.procs || []).length, readAt } },
    };
  }

  const { rows, staleRegistry, unregistered, desktop, nameCount } = buildRows({ agents, registry, procs, now, light });

  if (!light) {
    await Promise.all(rows.map(async (r) => {
      const lm = await lastMessageFor(r.sessionId, r.cwd);
      r.lastMessage = lm.lastMessage;
      if (r.owner === 'lenny' && lm.title) { r.codeName = r.name; r.name = lm.title; r.nameSource = 'transcript title or first user message'; }
      r.transcript = lm.transcript;
      r.transcriptBytes = lm.transcriptBytes || null;
      if (lm.tailError) r.lastMessageError = lm.tailError;
    }));
  }

  const counts = {
    peers: rows.length,
    lenny: rows.filter((r) => r.owner === 'lenny').length,
    bridge: rows.filter((r) => r.owner === 'bridge').length,
    agentBridge: rows.filter((r) => r.owner === 'agent-bridge').length,
    busy: rows.filter((r) => r.status === 'busy').length,
    idle: rows.filter((r) => r.status === 'idle').length,
    shell: rows.filter((r) => r.status === 'shell').length,
    waiting: rows.filter((r) => r.status === 'waiting' || r.waiting).length,
    rcLinked: rows.filter((r) => r.rcLinked).length,
    ambiguousNames: [...nameCount.values()].filter((n) => n > 1).length,
    unregistered: unregistered.length,
    desktopProcs: desktop.length,
    desktopMemMb: Math.round(desktop.reduce((s, p) => s + (p.mem || 0), 0) / 1048576),
    cliMemMb: rows.reduce((s, r) => s + (r.memMb || 0), 0),
    agentsJson: agents.rows.length,
    registryFiles: registry.records.length,
    staleRegistry,
  };

  const fallback = !agents.ok;
  const procsFailed = !!procs.error;
  const partialWhy = [
    fallback ? `${agents.error} — registry fallback` : null,
    procsFailed ? `process table: ${procs.error} — kind/memory unknown` : null,
  ].filter(Boolean).join('; ');

  let cards = [];
  let cardsError = null;
  try { cards = deps.cards({ light }) || []; } catch (e) { cardsError = e.message || String(e); }
  const readProblem = [partialWhy, cardsError ? `cards: ${cardsError}` : null].filter(Boolean).join('; ');

  return {
    ok: true,
    status: readProblem ? 'partial' : 'done',
    reason: readProblem || null,
    asOf: readAt,
    machineId: deps.machineId,
    bridge: { il: token.il, elevated: token.elevated, pid: deps.bridgePid, reader: `bridge pid ${deps.bridgePid} at ${token.il || 'unknown'} integrity` },
    sources: {
      agentsJson: { ok: agents.ok, error: agents.error || null, ms: agents.ms, count: agents.rows.length, readAt },
      registry: { ok: registry.ok, error: registry.error || null, count: registry.records.length, unreadable: registry.unreadable || 0, readAt },
      procs: { ok: !procsFailed, error: procs.error || null, count: (procs.procs || []).length, readAt },
      lastMessage: light ? 'skipped (light)' : tailer.LABEL,
      cards: { ok: !cardsError, error: cardsError, count: cardsError ? null : cards.length, readAt },
    },
    peers: rows,
    unregistered,
    cards,
    counts,
  };
}

/**
 * fleet.list. `fresh:true` skips the 2 s cache; `light:true` skips the
 * transcript tails. Concurrent callers share one read in flight. The event
 * overlay (slice 3) is applied to every answer, after the cache.
 */
async function list(opts = {}) {
  const [data,native,other] = await Promise.all([listJoined(opts).then(withEvents),
    deps.nativeSessions ? Promise.resolve().then(()=>deps.nativeSessions()).catch(()=>({ok:false,rows:[],error:'Native discovery unavailable'})) : null,
    // Reach: Lenny's Codex / Grok / Antigravity / opencode / Muse sessions, read from their own stores.
    // Off for resolveTarget (process control never needs it) and when no reader is wired.
    deps.otherClis && !opts.noOther ? Promise.resolve().then(()=>deps.otherClis.list({fresh:!!opts.fresh})).catch((e)=>({ok:false,rows:[],error:`other-CLI discovery threw: ${e&&e.message?e.message:String(e)}`})) : null]);
  let out = data;
  if (native) {
    out = {...data,...(!data.ok&&native.rows?.length ? {ok:true,status:'partial'} : {}),externalSessions:native.rows||[],sources:{...data.sources,nativePrograms:{ok:native.ok,error:native.error||null,asOf:native.asOf||null,unresolvedPrograms:native.unresolvedPrograms||0}},
      ...(native.ok===false&&data.ok ? {status:'partial',reason:[data.reason,native.error].filter(Boolean).join('; ')} : {})};
  }
  if (other && out && typeof out === 'object') {
    // A separate key, never `peers`: the close / stop / wrap verbs treat peers as Claude processes.
    const errs = [].concat(other.errors || [], other.error ? [other.error] : []);
    out = {...out,...(!out.ok&&other.rows?.length ? {ok:true,status:'partial'} : {}),
      otherCliSessions: other.rows || [],
      sources:{...(out.sources||{}),otherClis:{ok:other.ok!==false&&!errs.length,error:errs.length?errs.join('; '):null,asOf:other.asOf||null,count:(other.rows||[]).length,skipped:other.skipped||{},absent:other.absent||[],processes:other.processes||null,codexLocks:other.codexLocks||null,supported:other.supported!==false}}};
    if (errs.length && out.ok) out = {...out,status:'partial',reason:[out.reason,`other CLIs: ${errs.join('; ')}`].filter(Boolean).join('; ')};
  }
  return out;
}

function listJoined(opts = {}) {
  const now = Date.now();
  if (!opts.fresh && cache.data && now - cache.at < CACHE_MS && !!cache.light === !!opts.light) {
    return Promise.resolve({ ...cache.data, cached: true });
  }
  if (inflight && !!inflight.light === !!opts.light) return inflight.p;
  const p = listUncached(opts).then((data) => {
    cache = { at: Date.now(), data, light: !!opts.light };
    return data;
  }).finally(() => { if (inflight && inflight.p === p) inflight = null; });
  inflight = { p, light: !!opts.light };
  return p;
}

/** Resolve a sessionId or a unique name to a row; ambiguity is refused by name. */
async function resolveTarget({ sessionId, name }, opts = {}) {
  const l = await list({ light: true, fresh: !!opts.fresh, noOther: true });
  if (!l.ok) return { ok: false, reason: l.reason };
  // Only read callers opt into cards. Process control keeps its native-only
  // identity checks; a card id must never masquerade as a Claude process.
  const cards = opts.includeCards ? (l.cards || []).filter(r => r.kind === 'card') : [];
  const nativeCards = new Set(cards.map(r => r.nativeSessionId).filter(Boolean));
  const rows = opts.includeCards ? [...l.peers.filter(r => !(r.owner === 'bridge' && r.role !== 'operator' && nativeCards.has(r.sessionId))), ...cards] : l.peers;
  if (sessionId) {
    let hits = rows.filter((r) => r.sessionId === sessionId || r.short === sessionId);
    // An older caller may still hold the native id hidden by deduplication.
    // Prefer a real peer match; otherwise its owning card can serve the read.
    if (!hits.length && opts.includeCards) hits = cards.filter(r => r.nativeSessionId === sessionId);
    if (hits.length > 1) return { ok: false, reason: `sessionId ambiguous: ${sessionId} — use the full id` };
    return hits.length ? { ok: true, row: hits[0], list: l } : { ok: false, reason: `unknown sessionId ${String(sessionId).slice(0, 12)}` };
  }
  if (name) {
    const hits = rows.filter((r) => r.name === name);
    if (hits.length === 1) return { ok: true, row: hits[0], list: l };
    if (hits.length > 1) return { ok: false, reason: `name ambiguous: ${hits.length} sessions are "${name}" — pick by id (${hits.map((h) => h.short).join(', ')})` };
    return { ok: false, reason: `unknown name "${name}"` };
  }
  return { ok: false, reason: 'sessionId or name required' };
}

function invalidate() { cache = { at: 0, data: null }; }

module.exports = {
  configure, settings, list, resolveTarget, invalidate, eventFrame,
  // exported for tests
  buildRows, ownerOf, readAgentsJson, readRegistry, withEvents, SESSIONS_DIR, CACHE_MS, STOP_QUOTE_CAP,
};
