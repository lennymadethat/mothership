'use strict';
// Slice 6 — fleet.spawn: start a worker, on one of two lanes.
//
//   card  The lane the bridge can DRIVE. session.create with an ABSOLUTE repo
//         and provider passed explicitly ('anthropic' unless one is given —
//         session.create's own default is Codex, and normalizeRepo silently
//         falls back to the home folder for anything it does not like, so both
//         are decided HERE and checked before the card exists), then the task
//         goes in through runPrompt with noQueue. drivable:true — follow-ups
//         go through card_send.
//
//   bg    Fire and forget: `claude --bg -n fleet:<name> -- "<full brief>"`.
//         Unlike the card lane's display name (bridge-internal only), this
//         `-n` value becomes the REAL CLI process's own session name in
//         ~/.claude/sessions/<pid>.json — the exact registry the SendMessage
//         gate's allow-list (tell-policy.json) trusts by exact name match.
//         Keeping the fleet: prefix here stops a bg worker from ever
//         registering under a name identical to one of Lenny's own
//         allow-listed human session names (2026-10-22, after the card lane's
//         prefix was dropped — the result rides as `name`, unprefixed, same
//         as the card lane; only the native -n argument carries the prefix).
//         The prompt is POSITIONAL (`--bg` rejects -p) and comes after `--`, so a
//         brief that starts with '-' (a bullet list) is never read as an
//         option; the probe proves the CLI takes that exact shape (argShape in
//         bg-lane.json; a proof of any other shape does not open the lane).
//         The cwd is set on the
//         spawn because the main command has no --cwd. The bridge cannot hand
//         a running bg worker its next turn (`--resume <id> "x"` with piped
//         I/O exits 1, documented), so drivable:false: follow-ups only by
//         SendMessage from a Claude helm, answers through the Stop hook.
//         The lane stays OFF until data/fleet/bg-lane.json says probe:true —
//         and the probe is NEVER run by spawn(); it costs a turn, so it runs
//         only on Lenny's word (fleet.bgprobe).
//
// Every refusal names its reason. The cheap input checks run first (opId,
// lane, name, task, provider; then repo, the bg lane's gate, the name in the
// registry), then the headroom verdict — before anything is created — and from
// that read on, every answer carries the verdict. No count cap: headroom names
// the limit that binds. One spawn per card key at a time (two names that map
// to one key are one spawn). Every outcome goes through oplog.act, so a
// repeated opId returns the first receipt and runs nothing.
//
// Everything is injected; nothing here spawns a process unless the bridge
// wires the real spawnBg (makeSpawnBg) — the tests never do.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveTurnModel } = require('../turn-model');

const BG_LANE_FILE = path.join(__dirname, '..', '..', 'data', 'fleet', 'bg-lane.json');
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
// Workers carry the name exactly as given (Lenny, 2026-10-22). Until then the
// bridge stored `fleet:<name>`; nothing ever matched on it (the board tells a
// worker by kind 'card' / owner 'bridge' and the fleet-<name> card key, both
// unchanged). Workers spawned before the change keep their prefixed name, so
// the name check still counts `fleet:<name>` as taken: a new worker can never
// share a name with an old one. NAME_RE has no ':' so no new name has it.
const LEGACY_PREFIX = 'fleet:';
const LANES = new Set(['card', 'bg']);
// CreateProcess caps a command line at 32,767 chars; the prompt rides argv.
const BG_PROMPT_MAX = 30_000;
// The card lane's cap: bridge.js runPrompt keeps the first 100,000 chars of a
// prompt and drops the rest silently, so a longer brief is refused here.
const CARD_PROMPT_MAX = 100_000;
// The bg argv shape the probe proves; bump it whenever buildBgArgs changes.
const BG_ARG_SHAPE = 'bg -n <name> [flags] -- <prompt>';
const BG_FLAGS_WANTED = ['--dangerously-skip-permissions', '--mcp-config', '--append-system-prompt-file'];
const UUID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

const refused = (reason, extra = {}) => ({ ok: false, status: 'refused', reason, ...extra });
const errMsg = (e) => (e && e.message ? e.message : String(e));

// A Windows absolute path on a drive: a drive letter and a separator.
// path.isAbsolute alone accepts "\foo" (rooted on whatever drive the bridge is
// on). A UNC share is NOT one: workers run on local drives (below).
function isAbsoluteRepo(r) {
  return /^[A-Za-z]:[\\/]/.test(String(r || ''));
}

// Two leading separators: a network share (\\server\share, //server/share),
// or, with ? or . third, a Win32 device / long-path form (\\?\C:\x,
// \\.\C:\x, \\?\UNC\server\share) that skips the normal path rules. The
// spawner would make a worker on the far side of either, so both are refused
// by name before anything touches the disk.
const DEVICE_RE = /^[\\/]{2}[?.](?:[\\/]|$)/;
const UNC_RE = /^[\\/]{2}/;

// The local roots a worker may run under: the ones the bridge already knows
// (lib/paths.js — the home folder, this repo, the vault). A root that sits
// under another one is left out, so the refusal names each place once.
function allowedRoots(list) {
  // An unreadable paths.js gives no roots, and no roots refuses every spawn.
  const src = Array.isArray(list) ? list : (() => {
    try {
      const p = require('../paths');
      return [p.homeDir, p.repoRoot, p.vaultRoot];
    } catch { return []; }
  })();
  const clean = [];
  for (const r of src) {
    if (typeof r !== 'string' || !isAbsoluteRepo(r)) continue;
    if (!clean.some((c) => normPath(c) === normPath(r))) clean.push(path.win32.resolve(r));
  }
  return clean.filter((r) => !clean.some((o) => o !== r && underRoot(r, o)));
}

const normPath = (p) => path.win32.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();
// p is the root itself or sits inside it (case-insensitive, as Windows is).
function underRoot(p, root) {
  const a = normPath(p);
  const r = normPath(root);
  return a === r || a.startsWith(`${r}\\`);
}

// The shape checks, in order: a device form, a share, not on a drive.
function repoShapeRefusal(r) {
  if (DEVICE_RE.test(r)) return `\\\\?\\ and \\\\.\\ repos are not allowed: workers run on local drives — "${r}"`;
  if (UNC_RE.test(r)) return `UNC repos are not allowed: workers run on local drives — "${r}"`;
  if (!isAbsoluteRepo(r)) return `repo not absolute: "${r || '(empty)'}" — give the full folder path, starting with a drive letter (C:\\...)`;
  return null;
}

// The card key: fleet-<name>, lower-case, SAFE_KEY-shaped (bridge.js:1667).
function cardKeyFor(name) {
  return `fleet-${String(name).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`.slice(0, 48);
}

// `claude --bg -n <name> [proven flags...] -- "<prompt>"` — prompt LAST and
// positional after `--`, never -p. Exported so the shape is tested without a
// process.
function buildBgArgs({ name, prompt, flags = [] }) {
  return ['--bg', '-n', String(name), ...flags, '--', String(prompt)];
}

// Default directory check: async with a deadline, because a repo can live on
// G:\ and a sync stat there can freeze the bridge (lib/safe-fs.js).
async function defaultIsDir(p) {
  const { sfStat } = require('../safe-fs');
  const st = await sfStat(p);
  if (!st) return { ok: false, why: 'not found (or the volume did not answer)' };
  if (!st.isDirectory || !st.isDirectory()) return { ok: false, why: 'not a folder' };
  return { ok: true };
}

// Default real-path read: fs.promises.realpath through safe-fs (a deadline and
// the per-volume stall cache, so a wedged G:\ answers null instead of parking
// the bridge). A junction or symlink resolves to where it really points.
async function defaultRealpath(p) {
  const { sfRealpath } = require('../safe-fs');
  return sfRealpath(p);
}

function readBgLane(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * createSpawner(deps) → { spawn, probeBg, bgLane }
 *   headroom     { verdict({provider}) → law-2 row (lib/fleet/headroom.js) }
 *   createCard   async ({key, repo, name, provider, model}) → {ok, key, session} | {error}
 *   sendCard     async ({key, text, noQueue:true}) → {ok, runId} | {ok, queued} | {error}
 *   spawnBg      async ({cwd, name, prompt, flags}) → {ok, sessionId, pid, out} | {error}
 *   deleteCard   async ({key}) → {ok} | {error} — removes a card that landed
 *                on the wrong helm or folder (session.delete)
 *   bgProbe      { spawn, listed, resume, stop, rm } — probeBg's steps (makeBgProbeSteps)
 *   registry     { list({light, fresh}) } (lib/fleet/agents.js)
 *   oplog        createOplog(...) — act() gives opId idempotency
 *   carlWorkers  { record(id, facts) } (lib/fleet/carl-workers.js) — a worker
 *                spawned by caller 'operator' is recorded as CARL's own
 *   providers    { known() → ids, available(id) → bool } (lib/runners
 *                PROVIDERS / available). session.create falls back to its
 *                default helm for any id it does not know, so an unknown one
 *                is refused here by name. Absent: not checked.
 *   isDir        async (path) → {ok, why}   (default: safe-fs stat)
 *   realpath     async (path) → the real path | null   (default: safe-fs
 *                realpath). The resolved path is what the worker runs in.
 *   roots        the local roots a repo must sit under, before and after it
 *                is resolved (default: lib/paths.js homeDir, repoRoot,
 *                vaultRoot)
 *   bgLaneFile   path of bg-lane.json (default bridge/data/fleet/bg-lane.json)
 */
function createSpawner({
  headroom, createCard, sendCard, deleteCard, spawnBg, bgProbe, registry, oplog, providers = null,
  carlWorkers = null,
  isDir = defaultIsDir, realpath = defaultRealpath, roots = null,
  bgLaneFile = BG_LANE_FILE, now = Date.now, log = () => {},
} = {}) {
  const inflight = new Map();   // card key (cardKeyFor(name)) -> opId
  let probing = null;           // the opId of the bg probe running now, or null
  const ROOTS = allowedRoots(roots);
  const outside = (repo, real) => refused(`repo outside the allowed roots (${ROOTS.join(', ')}) — ${real && normPath(real) !== normPath(repo) ? `${repo} resolves to ${real}` : repo}`);
  const inRoots = (p) => ROOTS.some((r) => underRoot(p, r));
  // A worker CARL spawned (caller 'operator') goes in his ledger the moment it
  // exists (lib/fleet/carl-workers.js): he may close it, and change its model.
  const own = (p, id, facts) => {
    if (String(p.caller || '') !== 'operator' || !carlWorkers || typeof carlWorkers.record !== 'function') return;
    try { carlWorkers.record(id, { ...facts, opId: p.opId || null }); } catch (e) { log(`[fleet] carl-workers not recorded: ${errMsg(e)}`); }
  };

  // The repo, checked and resolved: its shape, the roots by its spelling (no
  // disk read for a path that is plainly elsewhere), a folder, its real path
  // (a junction or symlink is followed), and the roots again on THAT — a link
  // inside the home folder that points at a share or another drive is
  // refused. This is the ONLY way a repo reaches a spawn. → {repo: the real
  // path} | a refusal. No roots: every repo is refused (fail closed).
  async function resolveRepo(repo) {
    if (!ROOTS.length) return refused('no allowed roots configured — not spawning');
    const shape = repoShapeRefusal(repo);
    if (shape) return refused(shape);
    if (!inRoots(repo)) return outside(repo, null);
    let d;
    try { d = await isDir(repo); } catch (e) { d = { ok: false, why: errMsg(e) }; }
    if (!d || !d.ok) return refused(`repo missing: ${repo} (${(d && d.why) || 'unreadable'})`);
    let real;
    let why = null;
    try { real = await realpath(repo); } catch (e) { real = null; why = errMsg(e); }
    if (typeof real !== 'string' || !real) return refused(`repo unresolved: ${repo} (${why || 'its real path could not be read, or the volume did not answer'})`);
    // A mapped network drive resolves to its share: refused like the share.
    if (DEVICE_RE.test(real)) return refused(`\\\\?\\ and \\\\.\\ repos are not allowed: workers run on local drives — ${repo} resolves to ${real}`);
    if (UNC_RE.test(real)) return refused(`UNC repos are not allowed: workers run on local drives — ${repo} resolves to ${real}`);
    if (!isAbsoluteRepo(real)) return refused(`repo unresolved: ${repo} resolves to "${real}", not a folder on a drive`);
    if (!inRoots(real)) return outside(repo, real);
    return { ok: true, repo: real };
  }

  function bgLane() {
    const j = readBgLane(bgLaneFile);
    if (!j) return { proven: false, why: 'no probe has run (data/fleet/bg-lane.json absent) — fleet.bgprobe on Lenny\'s word' };
    if (j.probe !== true) {
      const failed = j.facts && j.facts.failed ? `: ${j.facts.failed}` : '';
      return { proven: false, why: `the probe at ${j.at ? new Date(j.at).toISOString() : '?'} did not pass${failed}`, lane: j };
    }
    const shape = j.facts && j.facts.argShape;
    if (shape !== BG_ARG_SHAPE) {
      return { proven: false, why: `the probe at ${j.at ? new Date(j.at).toISOString() : '?'} proved the argument shape "${shape || '?'}", not "${BG_ARG_SHAPE}" — fleet.bgprobe again on Lenny's word`, lane: j };
    }
    return { proven: true, why: null, lane: j };
  }

  // Remove a card that landed wrong, and say what became of it.
  async function dropCard(key) {
    if (typeof deleteCard !== 'function') return `card ${key} was left behind (no delete hand wired) — delete it on the phone`;
    let d;
    try { d = await deleteCard({ key }); } catch (e) { d = { error: errMsg(e) }; }
    if (d && d.ok) return `card ${key} was deleted`;
    return `card ${key} was left behind (delete failed: ${(d && (d.error || d.reason)) || 'no answer'}) — delete it on the phone`;
  }

  async function nameTaken(name, key) {
    if (!registry || typeof registry.list !== 'function') return { taken: null, why: 'registry not wired — cannot check the name' };
    let l;
    try { l = await registry.list({ light: true, fresh: true }); } catch (e) { return { taken: null, why: `registry threw: ${errMsg(e)}` }; }
    if (!l || !l.ok) return { taken: null, why: `registry unread: ${(l && l.reason) || 'no answer'}` };
    const names = new Set([name, `${LEGACY_PREFIX}${name}`].map((s) => s.toLowerCase()));
    const peer = (l.peers || []).find((r) => r && r.name && names.has(String(r.name).toLowerCase()) && r.status !== 'ended');
    if (peer) return { taken: `name taken by ${peer.short || String(peer.sessionId || '').slice(0, 8) || `pid ${peer.pid}`}` };
    const card = (l.cards || []).find((c) => c && (c.key === key || (c.name && names.has(String(c.name).toLowerCase()))));
    if (card) return { taken: `name taken by card ${card.key}` };
    return { taken: null };
  }

  async function run(p, lane, name, provider) {
    const task = String(p.task || '');
    const model = p.model ? String(p.model) : null;
    const key = cardKeyFor(name);

    // From here on the worker runs in the RESOLVED folder, so what was
    // checked against the roots is what it gets.
    const rr = await resolveRepo(String(p.repo || '').trim());
    if (!rr.ok) return rr;
    const repo = rr.repo;

    if (lane === 'bg') {
      if (provider !== 'anthropic') return refused(`bg lane needs the Claude CLI (asked for ${provider}) — use the card lane`);
      const bl = bgLane();
      if (!bl.proven) return refused(`bg lane not proven: ${bl.why}`);
      if (task.length > BG_PROMPT_MAX) return refused(`task too long for the bg lane's command line (${task.length} chars, limit ${BG_PROMPT_MAX}) — use the card lane`);
    } else if (task.length > CARD_PROMPT_MAX) {
      return refused(`task too long for a card turn (${task.length} chars, limit ${CARD_PROMPT_MAX}) — the card would keep only the first ${CARD_PROMPT_MAX}`);
    }

    const nt = await nameTaken(name, key);
    if (nt.taken) return refused(nt.taken);
    if (nt.taken === null && nt.why) return refused(`${nt.why} — not spawning a possible duplicate`);

    // The verdict comes before anything is created, and rides every answer
    // from here on.
    if (!headroom || typeof headroom.verdict !== 'function') return refused('headroom not wired — the verdict comes before any spawn');
    let h;
    try { h = await headroom.verdict({ provider }); } catch (e) { h = { ok: false, reason: errMsg(e) }; }
    if (!h || !h.ok) return refused(`headroom unread: ${(h && h.reason) || 'no answer'}`);
    if (h.verdict === 'stop') {
      if (h.binding === 'subswitch off') return refused('subswitch off', { headroom: h });
      return refused(`headroom: ${h.binding}, ${h.bindingValue}, ${h.bindingAge}`, { headroom: h });
    }

    if (lane === 'card') {
      if (typeof createCard !== 'function' || typeof sendCard !== 'function') return refused('card lane not wired (createCard/sendCard)', { headroom: h });
      // session.create would quietly put an unavailable helm's card on its
      // default helm: refuse instead of making a card to throw away.
      if (providers && typeof providers.available === 'function') {
        let up = null;
        try { up = !!providers.available(provider); } catch { up = null; }
        if (up === false) return refused(`provider unavailable: ${provider} cannot take a turn right now — no card was made`, { headroom: h });
      }
      let c;
      try { c = await createCard({ key, repo, name, provider, model }); } catch (e) { c = { error: errMsg(e) }; }
      if (!c || c.error || c.ok === false) {
        return { ok: false, status: 'error', reason: `card not created: ${(c && (c.error || c.reason)) || 'no answer'}`, lane, headroom: h };
      }
      const sessionKey = c.key || key;
      const s = c.session || {};
      if (s.provider && s.provider !== provider) {
        const left = await dropCard(sessionKey);
        return {
          ok: false, status: 'error', lane, sessionKey, headroom: h, drivable: false,
          reason: `card ${sessionKey} was created on ${s.provider}, not ${provider} — the task was NOT sent; ${left}`,
        };
      }
      if (s.repo && s.repo !== repo) {
        const left = await dropCard(sessionKey);
        return {
          ok: false, status: 'error', lane, sessionKey, headroom: h, drivable: false,
          reason: `card ${sessionKey} landed in ${s.repo}, not ${repo} — the task was NOT sent; ${left}`,
        };
      }
      own(p, { lane: 'card', key: sessionKey }, { name, repo, provider, instance: s.created != null ? s.created : null });
      if (model) {
        const expected = resolveTurnModel({ provider, requestedModel: model, explicit: true }).model;
        if (!expected || s.model !== expected) {
          return { ok: false, status: 'partial', lane, sessionKey, repo, name,
            provider, model: s.model || null, drivable: true, headroom: h,
            reason: `card ${sessionKey} did not retain requested model ${model}; the task was NOT sent` };
        }
      }
      let sent;
      try { sent = await sendCard({ key: sessionKey, text: task, noQueue: true }); } catch (e) { sent = { error: errMsg(e) }; }
      const base = { lane, sessionKey, repo, name, provider, model: s.model || null, drivable: true, headroom: h };
      if (!sent || sent.error || sent.ok === false) {
        return { ok: false, status: 'partial', reason: `card ${sessionKey} created; the task did not start: ${(sent && (sent.error || sent.reason)) || 'no answer'}`, ...base };
      }
      if (sent.queued) {
        return { ok: false, status: 'partial', reason: `card ${sessionKey} created; the task was queued, not started`, ...base };
      }
      log(`[fleet] spawn card ${sessionKey} in ${repo} on ${provider}`);
      return { ok: true, status: 'done', reason: null, ...base, runId: sent.runId || null };
    }

    // bg lane (proven above). The native -n name carries LEGACY_PREFIX —
    // see the file header: it is the real registry the SendMessage gate
    // trusts by exact name, so it must never equal a plain human name.
    const cliName = `${LEGACY_PREFIX}${name}`;
    if (typeof spawnBg !== 'function') return refused('bg lane not wired (spawnBg)', { headroom: h });
    const facts = (bgLane().lane || {}).facts || {};
    const flags = Array.isArray(facts.workerFlags) ? facts.workerFlags : [];
    let b;
    try { b = await spawnBg({ cwd: repo, name: cliName, prompt: task, flags }); } catch (e) { b = { error: errMsg(e) }; }
    const base = { lane, repo, name, provider, drivable: false, headroom: h,
      followUp: 'SendMessage from a Claude helm only; its answer arrives through the Stop hook' };
    if (!b || b.error || b.ok === false) {
      return { ok: false, status: 'error', reason: `bg spawn failed: ${(b && (b.error || b.reason)) || 'no answer'}`, ...base };
    }
    if (!b.sessionId) {
      return { ok: false, status: 'partial', reason: `spawned, but no session id was printed — look for ${cliName} in fleet_list`, ...base, pid: b.pid || null };
    }
    own(p, { lane: 'bg', sessionId: b.sessionId }, { name, repo, provider });
    log(`[fleet] spawn bg ${cliName} ${b.sessionId} in ${repo}`);
    return { ok: true, status: 'done', reason: null, ...base, sessionId: b.sessionId, pid: b.pid || null };
  }

  async function spawn(p = {}) {
    const lane = p.lane == null ? 'card' : String(p.lane);
    const name = String(p.name || '').trim();
    const askedProvider = p.provider ? String(p.provider).trim() : '';
    const provider = askedProvider ? askedProvider.toLowerCase() : 'anthropic';
    if (!p.opId) return refused('opId required: without one a repeat could start a second worker');
    if (!LANES.has(lane)) return refused(`lane must be card or bg (got ${lane})`);
    if (!name) return refused('name required');
    if (!NAME_RE.test(name)) return refused(`name not usable: "${name}" — letters, digits, . _ - only, at most 40`);
    if (!String(p.task || '').trim()) return refused('task required: the worker\'s full brief');
    if (providers && typeof providers.known === 'function') {
      let known = null;
      try { known = providers.known(); } catch { known = null; }
      if (!Array.isArray(known)) return refused('provider list unread — not spawning on a helm that may not exist');
      if (!known.includes(provider)) return refused(`provider unknown: ${askedProvider} (known: ${known.join(', ')})`);
    }

    const go = async () => {
      // Keyed by the card key: 'a.b' and 'a_b' are both fleet-a-b.
      const k = cardKeyFor(name);
      if (inflight.has(k)) return refused(`name taken by a spawn in flight (${inflight.get(k)})`);
      inflight.set(k, String(p.opId));
      try { return await run(p, lane, name, provider); } finally { inflight.delete(k); }
    };
    if (!oplog || typeof oplog.act !== 'function') return go();
    return oplog.act({
      verb: 'fleet.spawn', caller: p.caller || null, nonce: String(p.opId),
      args: { repo: p.repo || null, name, lane, provider, model: p.model || null, task: String(p.task || '') },
    }, go);
  }

  /**
   * The bg lane's probe gate (plan §4 slice 6). Costs a model turn, so it is
   * NEVER called by spawn(); fleet.bgprobe runs it on Lenny's word. Writes
   * bg-lane.json {probe, at, facts}; default FAIL — any missing or failed step
   * leaves probe:false and names the step. One probe at a time: a second call
   * while one runs is refused by name. With the action log wired an opId is
   * required and a repeat returns the first receipt.
   */
  async function probeBg({ cwd = os.tmpdir(), task = 'Reply with the single word PROBE-OK and nothing else.', opId = null, caller = null } = {}) {
    const hasLog = oplog && typeof oplog.act === 'function';
    if (hasLog && (typeof opId !== 'string' || !opId.trim())) return refused('opId required: without one a double tap runs two probes (two model turns)');
    const once = async () => {
      if (probing) return refused(`a bg probe is already running (${probing}) — one at a time; it writes bg-lane.json when done`);
      probing = opId || 'no opId';
      try { return await runProbe({ cwd, task }); } finally { probing = null; }
    };
    if (!hasLog) return once();
    return oplog.act({ verb: 'fleet.bgprobe', caller, nonce: String(opId), args: { cwd } }, once);
  }

  async function runProbe({ cwd, task }) {
    const steps = bgProbe || {};
    const facts = { cwd, argShape: BG_ARG_SHAPE, steps: {} };
    let failed = null;
    const fail = (why) => { if (!failed) failed = why; };
    const step = async (nm, fn) => {
      if (typeof steps[nm] !== 'function') { facts.steps[nm] = { ok: false, why: 'not wired' }; fail(`${nm}: not wired`); return null; }
      let r;
      try { r = await fn(steps[nm]); } catch (e) { r = { ok: false, why: errMsg(e) }; }
      facts.steps[nm] = r || { ok: false, why: 'no answer' };
      if (!r || !r.ok) fail(`${nm}: ${(r && (r.why || r.error)) || 'failed'}`);
      return r;
    };

    // 1. a hidden piped spawn with the cwd set, the three flags on it, and
    //    the printed id. The step reports the flag args it actually passed; a
    //    flag it did not pass is "untested", never "accepted".
    const sp = await step('spawn', (f) => f({ cwd, name: 'fleet:probe', prompt: task }));
    const sessionId = sp && sp.ok ? sp.sessionId : null;
    if (sp && sp.ok && !sessionId) { facts.steps.spawn.ok = false; fail('spawn: no session id printed'); }
    const passed = (sp && Array.isArray(sp.flagArgs)) ? sp.flagArgs : [];
    if (sp && sp.ok && sessionId) {
      const accepted = BG_FLAGS_WANTED.filter((fl) => passed.includes(fl));
      const untested = BG_FLAGS_WANTED.filter((fl) => !passed.includes(fl));
      facts.flags = { accepted, refused: [], untested };
      if (untested.length) fail(`flags: not tested on --bg: ${untested.join(', ')}`);
    } else {
      facts.flags = { accepted: [], refused: (sp && sp.refusedFlags) || [], untested: [], basis: 'the probe spawn did not start' };
    }
    // What a real worker carries: skip-permissions only, and only once proven
    // (the probe's own mcp-config / append file are probe fixtures).
    facts.workerFlags = facts.flags.accepted.includes('--dangerously-skip-permissions') ? ['--dangerously-skip-permissions'] : [];
    if (sessionId) {
      // 2. listed by agents --json as kind background.
      await step('listed', async (f) => {
        const r = await f({ sessionId });
        if (r && r.ok && r.kind !== 'background') return { ...r, ok: false, why: `listed as kind ${r.kind || '?'}, not background` };
        return r;
      });
      // 3. `claude --resume <id> "x"` from the bridge exits 1, as documented.
      await step('resume', async (f) => {
        const r = await f({ sessionId });
        const code = r ? r.code : null;
        return { ...(r || {}), ok: code === 1, why: code === 1 ? null : `exit ${code == null ? '?' : code}, documented 1` };
      });
      // 4. stop and rm it — always, even after a failed step.
      await step('stop', (f) => f({ sessionId }));
      await step('rm', (f) => f({ sessionId }));
    }
    facts.sessionId = sessionId;
    facts.failed = failed;
    const out = { probe: !failed, at: now(), facts };
    let wrote = true;
    try { writeJsonAtomic(bgLaneFile, out); } catch (e) { wrote = false; facts.writeError = errMsg(e); }
    return {
      ok: !failed && wrote,
      status: failed ? 'error' : (wrote ? 'done' : 'partial'),
      reason: failed ? `bg probe failed — ${failed}; the bg lane stays off` : (wrote ? null : `probe passed but bg-lane.json was not written: ${facts.writeError}`),
      ...out,
      file: bgLaneFile,
    };
  }

  return { spawn, probeBg, bgLane };
}

/* ------------------------------------------------- the real bg spawner -- */

// Run the Claude CLI once with piped stdio, hidden, never a shell. The prompt
// is an argv element, so node's quoting carries it whole.
function runCli({ cli, args, cwd, spawnFn, env, timeoutMs = 60_000 }) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawnFn(cli, args, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch (e) { return resolve({ ok: false, error: errMsg(e), code: null, out: '' }); }
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(t); resolve(r); } };
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish({ ok: false, error: `no exit in ${Math.round(timeoutMs / 1000)} s`, code: null, out, pid: child.pid }); }, timeoutMs);
    if (child.stdout) child.stdout.on('data', (b) => { out += b; if (out.length > 64 * 1024) out = out.slice(-64 * 1024); });
    if (child.stderr) child.stderr.on('data', (b) => { out += b; if (out.length > 64 * 1024) out = out.slice(-64 * 1024); });
    child.on('error', (e) => finish({ ok: false, error: errMsg(e), code: null, out, pid: child.pid }));
    child.on('close', (code) => finish({ ok: code === 0, code, out, pid: child.pid, error: code === 0 ? null : `exit ${code}: ${out.trim().slice(-300)}` }));
  });
}

/**
 * makeSpawnBg({cli?, spawnFn?, env?}) → spawnBg({cwd, name, prompt, flags}).
 * `--bg` returns at once having printed the new session's id; that id is the
 * answer. A missing id is said, never invented.
 */
function makeSpawnBg({ cli, spawnFn, env } = {}) {
  return async ({ cwd, name, prompt, flags = [] }) => {
    const claude = require('../claude');
    const bin = cli || claude.resolveClaude();
    const r = await runCli({
      cli: bin, args: buildBgArgs({ name, prompt, flags }), cwd,
      spawnFn: spawnFn || require('child_process').spawn,
      env: env || claude.buildChildEnv(),
    });
    if (!r.ok) {
      const refusedFlags = BG_FLAGS_WANTED.filter((f) => new RegExp(`(unknown|unexpected|invalid)[^\\n]*${f.replace(/[-]/g, '\\-')}`, 'i').test(r.out || ''));
      return { ok: false, error: r.error, refusedFlags, out: (r.out || '').slice(-2000) };
    }
    const m = UUID_RE.exec(r.out || '');
    return { ok: true, sessionId: m ? m[1] : null, pid: r.pid || null, out: (r.out || '').slice(-2000), flagArgs: flags };
  };
}

/**
 * makeBgProbeSteps({cli?, spawnFn?, listAgents, mcpConfigFile, appendFile})
 * → the probe's steps over the real CLI. listAgents() → rows of
 * `claude agents --json` ({sessionId, kind}). Only fleet.bgprobe uses these.
 */
function makeBgProbeSteps({ cli, spawnFn, env, listAgents, mcpConfigFile, appendFile } = {}) {
  const sp = makeSpawnBg({ cli, spawnFn, env });
  const raw = (args, cwd) => {
    const claude = require('../claude');
    return runCli({ cli: cli || claude.resolveClaude(), args, cwd: cwd || os.tmpdir(), spawnFn: spawnFn || require('child_process').spawn, env: env || claude.buildChildEnv() });
  };
  return {
    spawn: async ({ cwd, name, prompt }) => {
      const flagArgs = ['--dangerously-skip-permissions'];
      if (mcpConfigFile) flagArgs.push('--mcp-config', mcpConfigFile);
      if (appendFile) flagArgs.push('--append-system-prompt-file', appendFile);
      const r = await sp({ cwd, name, prompt, flags: flagArgs });
      return r.ok ? { ...r, flagArgs } : { ...r, why: r.error };
    },
    listed: async ({ sessionId }) => {
      if (typeof listAgents !== 'function') return { ok: false, why: 'listAgents not wired' };
      const rows = (await listAgents()) || [];
      const row = rows.find((r) => r && r.sessionId === sessionId);
      return row ? { ok: true, kind: row.kind || null } : { ok: false, why: 'not in agents --json' };
    },
    resume: async ({ sessionId }) => {
      const r = await raw(['--resume', sessionId, 'x']);
      return { ok: true, code: r.code, out: (r.out || '').slice(-500) };
    },
    stop: async ({ sessionId }) => { const r = await raw(['stop', sessionId]); return { ok: r.ok, code: r.code, why: r.error }; },
    rm: async ({ sessionId }) => { const r = await raw(['rm', sessionId]); return { ok: r.ok, code: r.code, why: r.error }; },
  };
}

module.exports = {
  createSpawner, makeSpawnBg, makeBgProbeSteps, buildBgArgs, cardKeyFor, isAbsoluteRepo,
  allowedRoots, underRoot, repoShapeRefusal,
  BG_LANE_FILE, BG_PROMPT_MAX, CARD_PROMPT_MAX, BG_ARG_SHAPE, BG_FLAGS_WANTED,
};
