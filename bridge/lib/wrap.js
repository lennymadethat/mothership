// Wrap = save a Claude Code session's transcript into the vault, from outside.
// This module owns the whole lifecycle: the durable record, the queue that
// stops nine harvesters starting at once, the proof that files actually
// landed, and the sweep that closes only what it managed to save.
//
// Three rules earned the shape of this file:
//
//   1. A wrap record OUTLIVES the bridge. The bridge self-updates and restarts;
//      the old in-memory Map meant every saved session went back to looking
//      untouched, so you could never trust a green tick you did not personally
//      watch appear. Records live on disk.
//
//   2. The key is the sessionId, NEVER the pid. Windows reuses pids within
//      hours. Keying wrap state by pid means a brand-new session can inherit a
//      dead one's "saved" tick — a false green, which is worse than no tick.
//
//   3. "Exit code 0" is not "saved". `claude -p` exits 0 having refused, run
//      out of context, or written nothing. A wrap is only SAVED when the files
//      it claims to have written are confirmed on disk with fresh mtimes.
//      Nothing gets closed on the strength of an exit code.
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { sfStat, sfExists } = require('./safe-fs');
const paths = require('./paths');

// C3 (slice 9): the literal default now lives once, in bridge/lib/paths.js —
// this still honours VAULT_ROOT for anyone already overriding it.
const VAULT_ROOT = process.env.VAULT_ROOT || paths.vaultRoot;
// The harvester runs on the SAME CLI the bridge's Claude runner resolves
// (`where claude`, first hit — ~\.local\bin\claude.exe today).
// Until 2026-10-02 this was a hard-coded WinGet path: a Sep 1 binary, second
// on PATH, that no live session was launched from.
const { resolveClaude } = require('./claude');
const WRAPS_DIR = path.join(os.homedir(), '.claude', 'wraps');
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
// Where records and transcripts are read. The defaults ARE the live folders;
// configure({wrapsDir, projectsDir}) points a test at a temp folder so it can
// never touch Lenny's real _sweep.json or a real session's record.
const dirs = { wraps: WRAPS_DIR, projects: PROJECTS_DIR };
const sweepFile = () => path.join(dirs.wraps, '_sweep.json');

// Two at a time. Nine `claude -p` children at once — each loading the global
// CLAUDE.md and reading a transcript that can run to megabytes — is what made
// "Wrap all" unreliable on a box with under 2 GB free. Measured 2026-08-24.
const MAX_CONCURRENT = 2;
const WRAP_TIMEOUT_MS = 15 * 60_000;

// Injected by system.js at load time to keep these two files from requiring
// each other. See configure().
//
// Slice 6: the CLI, the spawner, the kill and the start-time comparison are
// deps too, so a test proves which binary the harvester runs and that the
// delayed sweep kill re-checks (pid, procStart) — without spawning claude or
// killing anything. procStartMatch is system.js's (exact at GetProcessTimes
// precision), read from the module cache and never require()d from here:
// system.js requires THIS file and configures it on load, so requiring it
// mid-sweep would swap in the real process table and the real kill under a
// caller's injected ones (it did, in this slice's first test run). system.js
// is always loaded in the bridge; if it is not, there is no comparison and
// the kill is refused.
let deps = {
  sessionRecord: () => null,
  claudeProcs: (cb) => cb({ procs: [] }),
  resolveClaude,
  spawn,
  killPid: null,   // null = this file's own taskkill (system.js passes the same one)
  procStartMatch: (...a) => {
    let sys = null;
    try { sys = require.cache[require.resolve('./system')]; } catch { sys = null; }
    if (!sys || !sys.exports || typeof sys.exports.procStartMatch !== 'function') {
      return { match: false, precision: null, why: 'system.js is not loaded: no start-time comparison' };
    }
    return sys.exports.procStartMatch(...a);
  },
};
function configure(d = {}) {
  const { wrapsDir, projectsDir, ...rest } = d;
  if (wrapsDir) { dirs.wraps = wrapsDir; sweep = null; }
  if (projectsDir) dirs.projects = projectsDir;
  deps = { ...deps, ...rest };
}

/* ------------------------------------------------------------------ store -- */

function ensureDir() {
  try { fs.mkdirSync(dirs.wraps, { recursive: true }); } catch { /* best effort */ }
}

// A sessionId is a uuid from Claude Code. Refuse anything else rather than let
// it become a path — this string is about to be a filename.
const SAFE_ID = /^[A-Za-z0-9._-]{6,120}$/;
function recordPath(sessionId) {
  if (!SAFE_ID.test(String(sessionId || ''))) return null;
  return path.join(dirs.wraps, `${sessionId}.json`);
}

function readRecord(sessionId) {
  const f = recordPath(sessionId);
  if (!f) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

function writeRecord(rec) {
  const f = recordPath(rec.sessionId);
  if (!f) return;
  ensureDir();
  try { fs.writeFileSync(f, JSON.stringify(rec, null, 2)); } catch { /* best effort */ }
}

/* ------------------------------------------------------- proof of a save -- */

// The harvester's last line is `WRAPPED <files>`. Pull the paths out of it.
//
// Returns null when there is no WRAPPED line at all — that is the "it stopped
// early and we have no idea what it did" case, and it must never be treated as
// success. Returns [] when the line exists but names no files, which is the
// legitimate "this transcript had nothing worth recording" outcome the prompt
// explicitly allows.
function parseWrapped(text) {
  const line = /^WRAPPED\b(.*)$/m.exec(String(text || ''));
  if (!line) return null;
  return line[1]
    .split(/[,\n]/)
    .map((s) => s.trim().replace(/^[`'"([]+|[`'")\].]+$/g, '').trim())
    // A path, not prose. The model writes "WRAPPED nothing — no durable
    // content" in the empty case, and none of those words survive this.
    .filter((s) => /[\\/]/.test(s) && /\.md$/i.test(s))
    .slice(0, 40);
}

function resolveVaultPath(p) {
  const s = String(p).replace(/\//g, path.sep);
  return path.isAbsolute(s) ? s : path.join(VAULT_ROOT, s);
}

// Confirm the claimed files exist AND were touched by this wrap. The vault sits
// on a Drive mount, so every stat goes through safe-fs — a wedged G:\ must not
// freeze the bridge mid-sweep.
//
// The freshness window is generous on purpose: Drive's reported mtimes drift,
// and a wrap that appends to a page an hour into a long sweep is still this
// wrap's work. What it rules out is the failure that matters — a model naming
// pages it never opened, all of them last modified days ago.
const FRESH_SKEW_MS = 5 * 60_000;
async function verifyArtifacts(names, startedAt) {
  const artifacts = [];
  const missing = [];
  for (const n of names) {
    const full = resolveVaultPath(n);
    const st = await sfStat(full);
    if (!st || !st.isFile || !st.isFile()) { missing.push(n); continue; }
    artifacts.push({
      path: n,
      bytes: st.size,
      mtimeMs: st.mtimeMs,
      fresh: st.mtimeMs >= startedAt - FRESH_SKEW_MS,
    });
  }
  return { artifacts, missing };
}

// The verdict. This is the function the close gate consults, so it is
// deliberately conservative: anything it cannot prove is `unverified`, and
// `unverified` never gets closed.
function verdictFor({ code, out, artifacts, missing }) {
  if (code !== 0) return { state: 'error', reason: `the harvester exited ${code}` };
  const claimed = parseWrapped(out);
  if (claimed === null) {
    return { state: 'unverified', reason: 'the harvester never reported what it wrote' };
  }
  if (claimed.length === 0) {
    return { state: 'empty', reason: 'nothing in this session was worth recording' };
  }
  const fresh = artifacts.filter((a) => a.fresh);
  if (!fresh.length) {
    return {
      state: 'unverified',
      reason: missing.length
        ? `claimed ${claimed.length} file(s), ${missing.length} are not on disk`
        : 'the files it named were not written by this wrap',
    };
  }
  return {
    state: 'saved',
    reason: `${fresh.length} page${fresh.length > 1 ? 's' : ''} in the vault`,
  };
}

/* ------------------------------------------------------------- transcript -- */

function transcriptFor(sessionId) {
  try {
    const root = dirs.projects;
    for (const dir of fs.readdirSync(root)) {
      const f = path.join(root, dir, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch { /* fall through */ }
  return null;
}

function transcriptStamp(file) {
  try {
    const st = fs.statSync(file);
    return { path: file, size: st.size, mtimeMs: st.mtimeMs };
  } catch { return { path: file, size: 0, mtimeMs: 0 }; }
}

// Did the session keep talking after we saved it? This is the state that makes
// a nine-session sweep trustworthy: without it, a wrap from this morning and a
// wrap from a minute ago look identical, and you close the wrong one.
function isStale(rec) {
  if (!rec || !rec.transcript || !rec.transcript.path) return false;
  const now = transcriptStamp(rec.transcript.path);
  return now.size > (rec.transcript.size || 0);
}

/* ------------------------------------------------------------------ prompt -- */

// The work date, in the timezone Lenny actually works in.
//
// This used to be `toISOString().slice(0,10)`, which is UTC. Transcript
// timestamps are UTC and Lenny works PT, so ANY session whose last activity
// falls after 17:00 PT carried the next day's date — and the prompt states that
// date as fact with an explicit instruction not to re-derive it.
//
// Two ways that bites, both recorded in the vault (2026-08-22 key-hunt harvest,
// 2026-08-23 lenny-aa): pages get stamped with a date that has not happened
// yet, and a session whose work was genuinely YESTERDAY arrives looking like
// today — which flips it from HARVEST to LIVE and unlocks the one write that
// can rewind a project, the state-of-play rewrite.
//
// The previous hardening pass moved this calculation into the bridge so the
// safety property would not depend on a model reading a timestamp correctly.
// That was right, and it moved the bug along with it. This is the actual fix.
function localDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function buildWrapPrompt({ transcript, name, lastActivity, now = Date.now() }) {
  const iso = localDate;
  const workDate = iso(lastActivity);
  const today = iso(now);
  const isHarvest = workDate !== today;
  const ageDays = Math.max(0, Math.round((now - lastActivity) / 86400000));
  const SKILL = path.join(os.homedir(), '.claude', 'skills', 'wrap-it-up', 'SKILL.md');

  return [
    'You are running the vault close-out for a DIFFERENT Claude Code session. You are not that session, and it may still be open in another terminal.',
    '',
    `FIRST: read ${SKILL} and follow it exactly. It is the authority; everything below only fills in what it tells you to determine.`,
    '',
    `TRANSCRIPT: ${transcript}`,
    name ? `SESSION NAME: ${name}` : '',
    `WORK DATE: ${workDate} (already determined from the session's last activity — do NOT re-derive it from today's date)`,
    `HARVESTED: ${today}`,
    `MODE: ${isHarvest ? `HARVEST — this work is ${ageDays} day(s) old` : 'LIVE — the work happened today'}`,
    '',
    isHarvest
      ? [
        'BECAUSE THIS IS A HARVEST, these are hard prohibitions, not preferences:',
        `- Do NOT rewrite wiki/projects/state-of-play/<project>.md. Skip that step entirely. That page exists to hold CURRENT state, and this transcript is not current — rewriting it would rewind the project to how things looked ${ageDays} day(s) ago and destroy everything learned since.`,
        '- Do NOT touch "## Status", "## Current state / what is shipped", or "## Open items" on any project page. Old work does not speak for the present.',
        '- Append ONLY to the decisions/history section, newest at top, visibly dated, so a future reader sees history rather than news.',
        '- Anything you would have written as current state goes in the session file instead, where its date stamp explains it.',
      ].join(String.fromCharCode(10))
      : 'BECAUSE THIS IS LIVE, you may take the state-of-play step (the one sanctioned full rewrite, under ~60 lines, current state only).',
    '',
    'THE HARD LAW, from the skill: never rewrite an existing page in full (state-of-play in LIVE mode is the single exception). Every other save is a NEW file or an APPEND. Never delete a page. Never edit or remove a prior entry. If a session file already exists at the path you want, add -b, then -c — never overwrite, and never merge two unrelated sessions into one file.',
    '',
    "Before writing anything, search the vault for this session's topic: the ingestor fleet writes silently and may already have captured it. Append to what exists rather than creating a near-duplicate.",
    '',
    'Write the session file with the dual date stamp the skill specifies, so work date vs harvest date is visible on the page:',
    `  **Work date:** ${workDate}`,
    `  **Harvested:** ${today}`,
    '',
    `Also required: the log entry as a NEW file in wiki/log-inbox/ named ${workDate}-HHMM-{project-slug}.md (NEVER edit wiki/log.md — the collector is its only writer), and any durable incident lesson as its own page under wiki/concepts/incidents/.`,
    'End the session file with a paste-ready continuation prompt for whoever picks this up next: what to read first, what we were working on, and what NOT to work on.',
    '',
    'SCOPE: this is a READ of a transcript and a WRITE to the vault. Do not modify, signal, resume or close the other session. Do not touch any repo working tree, run git, or change code. If the transcript shows nothing worth recording, write nothing and say so.',
    '',
    // This line is load-bearing, not decoration: it is the ONLY thing that
    // distinguishes a real save from a harvester that quietly did nothing, and
    // the Mothership will not close a session without it.
    'Finish with one line, exactly this shape, and nothing after it:',
    '  WRAPPED <comma-separated list of every file you created or appended to, as vault-relative paths>',
    'If you wrote nothing at all, the line is still required — write "WRAPPED nothing" and say why above it. A missing WRAPPED line is treated as a failed save.',
  ].filter(Boolean).join(String.fromCharCode(10));
}

/* ------------------------------------------------------------------- queue -- */

const running = new Map();   // sessionId -> { rec, child, out }
const queue = [];            // { args, cb }

// A wrap's own progress, before it has a durable record worth writing.
function liveState(sessionId) {
  const r = running.get(sessionId);
  if (!r) return null;
  // A slot is reserved synchronously by pump() before launch() has built its
  // record — see the note there. Until then there is no startedAt to report.
  if (!r.rec) return { state: 'running', startedAt: null, elapsedMs: 0 };
  return { state: 'running', startedAt: r.rec.startedAt, elapsedMs: Date.now() - r.rec.startedAt };
}

function isQueued(sessionId) {
  return queue.some((q) => q.args.sessionId === sessionId);
}

function pump() {
  while (running.size < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    // Reserve the slot BEFORE awaiting anything. launch() is async because it
    // must not make a sync fs call on the vault volume (a wedged G:\ freezes
    // the whole bridge — lib/safe-fs.js). Without a synchronous reservation
    // this while-loop would see running.size unchanged and start every queued
    // wrap at once: exactly the stampede the cap exists to prevent.
    running.set(job.args.sessionId, {});
    launch(job.args, job.cb).catch((e) => {
      running.delete(job.args.sessionId);
      // Every throw in launch() comes before the harvester is spawned, so
      // nothing ran: record that, or wrapStatus would read the PREVIOUS
      // record (a 'saved' from earlier) as this harvest's verdict.
      const why = String((e && e.message) || e);
      writeRecord({
        sessionId: job.args.sessionId, pid: job.args.pid, name: job.args.name || null, cwd: job.args.cwd || null,
        state: 'error', startedAt: Date.now(), endedAt: Date.now(),
        error: `the harvester did not start: ${why}`, reason: `the harvester did not start: ${why}`, artifacts: [],
      });
      if (job.cb) job.cb({ error: why });
      pump();
    });
  }
}

const PE_TRAILING = new RegExp(String.raw`\s*In plain English:\s*[\s\S]*?` + '```' + String.raw`[\s\S]*?` + '```' + String.raw`\s*$`, 'i');
const PE_LEGACY = new RegExp('\\s*```\\s*PLAIN ENGLISH:[\\s\\S]*?```\\s*$', 'i');
function stripPlainEnglish(text) {
  return String(text || '').replace(PE_TRAILING, '').replace(PE_LEGACY, '').trim();
}

async function launch(args, cb) {
  const { pid, sessionId, name, cwd } = args;
  const transcript = transcriptFor(sessionId);
  if (!transcript) {
    const rec = {
      sessionId, pid, name: name || null, cwd: cwd || null,
      state: 'error', startedAt: Date.now(), endedAt: Date.now(),
      error: 'no transcript on disk for this session — there is nothing to save',
      artifacts: [],
    };
    writeRecord(rec);
    running.delete(sessionId);   // release the slot pump() reserved
    pump();
    return cb && cb(rec);
  }

  const srec = deps.sessionRecord(pid);
  const lastActivity = (srec && srec.updatedAt) || transcriptStamp(transcript).mtimeMs || Date.now();
  const prompt = buildWrapPrompt({ transcript, name: name || (srec && srec.name), lastActivity });

  const rec = {
    sessionId,
    pid,
    name: name || (srec && srec.name) || null,
    cwd: cwd || (srec && srec.cwd) || null,
    state: 'running',
    startedAt: Date.now(),
    endedAt: null,
    error: null,
    artifacts: [],
    // Snapshotted BEFORE the harvester runs, so we can later tell whether the
    // session kept talking after we saved it.
    transcript: transcriptStamp(transcript),
  };
  writeRecord(rec);

  const CLAUDE_CLI = deps.resolveClaude();
  // `where claude` gave an absolute path that is not on disk any more, or
  // gave nothing and left the bare name — either way say which.
  if (!CLAUDE_CLI || (path.isAbsolute(CLAUDE_CLI) && !fs.existsSync(CLAUDE_CLI))) {   // local disk, never the vault volume
    rec.state = 'error';
    rec.error = `claude CLI not found (${CLAUDE_CLI || 'where claude returned nothing'})`;
    rec.endedAt = Date.now();
    writeRecord(rec);
    running.delete(sessionId);
    pump();
    return cb && cb(rec);
  }

  // The harvester runs IN the vault, not in the session's repo — starting it
  // inside a working tree is how "non-destructive" quietly stops being true.
  // This check used to be `fs.existsSync(VAULT_ROOT)`, a SYNC call on G:\,
  // which is precisely what froze the bridge on 2026-08-01 and again on
  // 2026-08-24. Deadlined and stall-cached now.
  const vaultCwd = (await sfExists(VAULT_ROOT)) ? VAULT_ROOT : os.homedir();

  const child = deps.spawn(CLAUDE_CLI, [
    '-p', prompt,
    '--dangerously-skip-permissions',
    // Read + vault-write only. It must not be able to run the machine.
    '--allowedTools', 'Read,Grep,Glob,Write,Edit',
  ], {
    windowsHide: true,
    cwd: vaultCwd,
  });

  const slot = { rec, child, out: '' };
  running.set(sessionId, slot);

  const timer = setTimeout(() => {
    slot.timedOut = true;
    try { child.kill(); } catch { /* ignore */ }
  }, WRAP_TIMEOUT_MS);

  child.stdout.on('data', (d) => { slot.out += d; });
  child.stderr.on('data', (d) => { slot.out += d; });

  const finish = async (code) => {
    clearTimeout(timer);
    running.delete(sessionId);
    const clean = stripPlainEnglish(slot.out);
    const claimed = parseWrapped(clean) || [];
    const { artifacts, missing } = await verifyArtifacts(claimed, rec.startedAt);
    const v = slot.timedOut
      ? { state: 'error', reason: `gave up after ${Math.round(WRAP_TIMEOUT_MS / 60000)} minutes` }
      : verdictFor({ code, out: clean, artifacts, missing });

    rec.endedAt = Date.now();
    rec.state = v.state;
    rec.reason = v.reason;
    rec.artifacts = artifacts;
    rec.missing = missing;
    rec.error = (v.state === 'error' || v.state === 'unverified') ? v.reason : null;
    rec.tail = clean.slice(-1200);
    writeRecord(rec);
    pump();
    cb && cb(rec);
  };

  child.on('error', (e) => {
    clearTimeout(timer);
    running.delete(sessionId);
    rec.state = 'error';
    rec.reason = String(e.message || e);
    rec.error = rec.reason;
    rec.endedAt = Date.now();
    writeRecord(rec);
    pump();
    cb && cb(rec);
  });
  child.on('close', (code) => { finish(code).catch(() => { /* record already written */ }); });
}

/** Start (or queue) a wrap. Never touches the session itself. */
function wrapSession({ pid, sessionId, cwd, name, force }, cb) {
  pid = Number(pid);
  if (!sessionId || !SAFE_ID.test(String(sessionId))) {
    return cb({ error: 'no session id for this process — there is nothing to save' });
  }
  if (running.has(sessionId) || isQueued(sessionId)) {
    return cb({ ok: true, already: true, ...wrapStatus(sessionId) });
  }
  // The 08-23 refire: a single Save on a session already saved with nothing
  // said since ran a second full harvest and wrote the near-duplicate page.
  // The sweep had this guard; the single button did not. `force` re-saves.
  const done = alreadySaved(sessionId);
  if (done && !force) {
    // The status spread carries its own (null) `reason`, so ours goes LAST.
    return cb({ ok: true, already: true, ...wrapStatus(sessionId), reason: 'already saved, nothing said since — pass force to save again' });
  }
  queue.push({ args: { pid, sessionId, cwd, name }, cb: null });
  pump();
  return cb({ ok: true, started: true, sessionId, queued: running.has(sessionId) ? 0 : queue.length });
}

/** The durable verdict for one session, plus whether it has drifted since. */
function wrapStatus(sessionId) {
  const live = liveState(sessionId);
  if (live) return live;
  if (isQueued(sessionId)) return { state: 'queued' };
  const rec = readRecord(sessionId);
  if (!rec) return { state: 'none' };
  return {
    state: rec.state,
    reason: rec.reason || null,
    startedAt: rec.startedAt,
    endedAt: rec.endedAt,
    elapsedMs: (rec.endedAt || Date.now()) - rec.startedAt,
    error: rec.error || null,
    artifacts: (rec.artifacts || []).map((a) => a.path),
    // Saved, but the session has said more since. Shown as its own state
    // because "saved this morning" and "saved a minute ago" must not look alike.
    stale: rec.state === 'saved' && isStale(rec),
    tail: rec.tail || null,
  };
}

// Saved, or genuinely had nothing to save. Everything else stays open.
const CLOSEABLE = new Set(['saved', 'empty']);

/**
 * Is this session already saved, with nothing said since?
 *
 * Six of Lenny's nine sessions were harvested earlier the same day. Without
 * this check the sweep would harvest all six a SECOND time — a full model run
 * each, and each one at risk of writing the near-duplicate page the wrap prompt
 * spends a paragraph trying to avoid. Already-saved and unchanged means close
 * it, not save it again.
 */
function alreadySaved(sessionId) {
  const rec = readRecord(sessionId);
  if (!rec || !CLOSEABLE.has(rec.state)) return null;
  if (isStale(rec)) return null;   // it has talked since — that save is out of date
  return rec;
}

/* ------------------------------------------------------------------ sweep -- */

let sweep = null;

function loadSweep() {
  if (sweep) return sweep;
  try { sweep = JSON.parse(fs.readFileSync(sweepFile(), 'utf8')); } catch { sweep = null; }
  // A sweep whose bridge restarted underneath it is not still running — but the
  // file on disk still says so, and the guard in startSweep would then refuse
  // every future sweep forever. Nothing survived the restart, so say so.
  if (sweep && sweep.state === 'running' && !running.size && !queue.length) {
    sweep.state = 'interrupted';
    sweep.endedAt = Date.now();
    for (const it of sweep.items) {
      if (it.state === 'queued' || it.state === 'running') {
        it.state = 'error';
        it.reason = 'the bridge restarted before this one was saved';
      }
    }
    saveSweep();
  }
  return sweep;
}
function saveSweep() {
  ensureDir();
  try { fs.writeFileSync(sweepFile(), JSON.stringify(sweep, null, 2)); } catch { /* best effort */ }
}

function killPid(pid, cb) {
  if (!Number.isInteger(pid) || pid <= 4) return cb({ error: 'bad pid' });
  execFile('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, (err, out, serr) =>
    cb(err ? { error: (serr || err.message).trim() } : { ok: true }));
}

// Which of the machine's Claude processes this sweep is allowed to touch, and
// why each of the rest is being left alone. Nothing is skipped silently — an
// untouched session that never appears in the report is exactly how "close
// everything" quietly means "close some things".
function planSweep(procs) {
  const targets = [];
  const skipped = [];
  for (const p of procs) {
    const s = p.session || {};
    if (p.kind === 'cli-unregistered') {
      // A claude.exe with no session record that matches its live start time.
      // Not a session we can name, so not ours to close — said out loud.
      skipped.push({ pid: p.pid, name: `pid ${p.pid}`, why: `claude.exe without a matching session record (${p.why || 'unregistered'}) — not closeable` });
      continue;
    }
    if (p.kind !== 'cli') continue;              // the desktop app is not a session
    if (p.helper) continue;                      // Electron helper, not a session
    if (p.headless) {
      skipped.push({ pid: p.pid, name: 'headless run', why: 'a background job, not a chat' });
      continue;
    }
    if (!s.id) {
      skipped.push({ pid: p.pid, name: `pid ${p.pid}`, why: 'no session record — nothing to save' });
      continue;
    }
    if (s.status === 'busy') {
      // Includes whichever session you are talking to right now. Killing a
      // session mid-turn is the one thing this button must never do.
      skipped.push({ pid: p.pid, sessionId: s.id, name: s.name || `pid ${p.pid}`, why: 'still working — left running' });
      continue;
    }
    // procStart rides along when the classifier matched it, so the close gate
    // can prove the pid still belongs to this session minutes later.
    targets.push({ pid: p.pid, sessionId: s.id, name: s.name || `pid ${p.pid}`, cwd: s.cwd || null, ...(p.procStart ? { procStart: p.procStart } : {}) });
  }
  return { targets, skipped };
}

// Is this pid STILL the session the sweep planned to close? A sweep runs for
// minutes; Windows reuses pids within hours. Re-read the record and require
// the same sessionId, and the same procStart when the plan carried one.
function stillSameSession(t) {
  const rec = deps.sessionRecord(t.pid);
  if (!rec || !rec.id) return { ok: false, why: 'no session record for that pid any more' };
  if (rec.id !== t.sessionId) return { ok: false, why: `pid ${t.pid} now belongs to session ${String(rec.id).slice(0, 8)}` };
  if (t.procStart && rec.procStart && String(rec.procStart) !== String(t.procStart)) {
    return { ok: false, why: 'pid reused: process start time changed' };
  }
  return { ok: true, why: null };
}

// The LIVE check, just before the delayed kill (slice 6). stillSameSession
// reads the session's own record, which can outlive its process; this re-reads
// the process table and requires the pid's live start time to equal the
// planned procStart at GetProcessTimes precision. claudeProcs carries a
// procStart only when the classifier matched it, and `precision` says how:
// 'exact' = Get-Process StartTime.ToFileTimeUtc(); 'micro' = CIM CreationDate,
// which is microseconds only and is NOT trusted for a kill.
function recheckLive(t, cb) {
  const same = stillSameSession(t);
  if (!same.ok) return cb(same);
  if (!t.procStart) return cb({ ok: false, why: 'no procStart in the plan — cannot prove the pid is still this session' });
  let answered = false;
  const once = (v) => { if (!answered) { answered = true; cb(v); } };
  try {
    deps.claudeProcs((r) => {
      if (!r || r.error) return once({ ok: false, why: `process table unread: ${(r && r.error) || 'no answer'}` });
      const p = (r.procs || []).find((x) => Number(x.pid) === Number(t.pid));
      if (!p) return once({ ok: false, why: 'the process is already gone' });
      if (p.kind !== 'cli') return once({ ok: false, why: `pid reused: pid ${t.pid} is now ${p.kind}${p.why ? ` (${p.why})` : ''}` });
      if (p.precision !== 'exact') {
        return once({ ok: false, why: `start time readable at ${p.precision || 'no'} precision only, not GetProcessTimes — not closing` });
      }
      const m = deps.procStartMatch(t.procStart, p.procStart, null);
      if (!m || !m.match) return once({ ok: false, why: `pid reused: ${(m && m.why) || 'procStart mismatch'}` });
      if (!p.session || p.session.id !== t.sessionId) {
        return once({ ok: false, why: `pid ${t.pid} now belongs to session ${String((p.session && p.session.id) || '?').slice(0, 8)}` });
      }
      return once({ ok: true, why: null });
    });
  } catch (e) { once({ ok: false, why: `process table threw: ${(e && e.message) || e}` }); }
}

function sweepStatus() {
  const s = loadSweep();
  if (!s) return { state: 'none' };
  return {
    ...s,
    items: s.items.map((it) => ({ ...it, ...(liveState(it.sessionId) ? { state: 'running' } : {}) })),
  };
}

/**
 * Save every idle session, then close only the ones whose save was proven.
 * `close: false` runs the save half alone.
 */
function startSweep({ close = true } = {}, cb) {
  const cur = loadSweep();
  if (cur && cur.state === 'running') return cb({ ok: true, already: true, ...sweepStatus() });
  sweep = null;   // a finished or interrupted sweep is history; this is a new one

  deps.claudeProcs((r) => {
    if (r.error) return cb({ error: r.error });
    let { targets, skipped } = planSweep(r.procs || []);
    const busyWrapping = targets.filter((t) => running.has(t.sessionId) || isQueued(t.sessionId));
    if (busyWrapping.length) {
      // Two harvesters on one transcript write the page twice. Leave it to the
      // save already in flight and say so, rather than racing it.
      targets = targets.filter((t) => !busyWrapping.includes(t));
      skipped = skipped.concat(busyWrapping.map((t) => ({ ...t, why: 'already saving' })));
    }
    if (!targets.length) {
      return cb({ error: 'nothing to save — every session is busy or has no transcript', skipped });
    }

    sweep = {
      state: 'running',
      close,
      startedAt: Date.now(),
      endedAt: null,
      skipped,
      items: targets.map((t) => ({ ...t, state: 'queued', closed: false, reason: null })),
    };
    saveSweep();

    let left = targets.length;
    const settle = (t, rec) => {
      const item = sweep.items.find((i) => i.sessionId === t.sessionId);
      if (item) {
        item.state = rec.state;
        item.reason = rec.reason || rec.error || null;
        item.artifacts = (rec.artifacts || []).map((a) => a.path);
      }
      saveSweep();
      const done = () => {
        if (--left === 0) { sweep.state = 'done'; sweep.endedAt = Date.now(); }
        saveSweep();
      };
      // The gate. A session is closed only because its save was proven, never
      // because a sweep was requested.
      if (sweep.close && CLOSEABLE.has(rec.state)) {
        return recheckLive(t, (same) => {
          if (!same.ok) {
            if (item) { item.closed = false; item.reason = `saved, but not closed: ${same.why}`; }
            return done();
          }
          const kill = typeof deps.killPid === 'function' ? deps.killPid : killPid;
          return kill(t.pid, (k) => {
            if (item) {
              item.closed = !!(k && k.ok);
              if (!(k && k.ok)) item.reason = `saved, but could not close: ${(k && k.error) || 'no answer'}`;
            }
            done();
          });
        });
      }
      done();
    };

    for (const t of targets) {
      const done = alreadySaved(t.sessionId);
      if (done) {
        // Nothing to run — go straight to the close gate with the save it
        // already has.
        settle(t, { ...done, reason: done.reason || 'already saved, nothing said since' });
        continue;
      }
      queue.push({
        args: t,
        cb: (rec) => settle(t, rec),
      });
    }
    pump();
    cb({ ok: true, started: true, ...sweepStatus() });
  });
}

module.exports = {
  configure,
  buildWrapPrompt, wrapSession, wrapStatus,
  startSweep, sweepStatus, planSweep,
  // exported for tests
  parseWrapped, verdictFor, verifyArtifacts, isStale, CLOSEABLE, alreadySaved, localDate, stillSameSession, recheckLive,
  VAULT_ROOT, WRAPS_DIR, MAX_CONCURRENT,
  wrapsDir: () => dirs.wraps,
};
