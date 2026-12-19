'use strict';
// tell-any.js — fleet.tellAny: CARL sends ONE turn into one of Lenny's NON-Claude
// CLI conversations (Codex, Grok Build, Antigravity, opencode, Muse) by resuming
// it headless with that CLI's own resume flag, through the bridge's own runners
// (lib/runners/*: codex `exec resume <thread> -`, grok `--resume`, agy
// `--conversation`, opencode `-s`, muse `--session-id`).
//
// What is possible and what is not:
//   - These CLIs have no peer-messaging into a RUNNING terminal. So this never
//     types into a window and never injects into a live process: it opens the
//     CONVERSATION on disk, headless, the way a card run would. Resuming a
//     conversation that a terminal has open can corrupt or race it, so a session
//     that looks live is REFUSED, by name, with the evidence. Idle or closed is
//     allowed. "Looks live" is decided conservatively in other-clis.js.
//   - The message is labelled as Carl's, never Lenny's.
//   - Subscription logins only: the runners ride each CLI's own OAuth login, and
//     the metered vendor keys are removed from the environment for the instant
//     the runner spawns (the runners scrub only OPENAI_API_KEY themselves).
//   - One run per conversation at a time (refused while one is going), a bounded
//     run time, the answer returned as data. Every call writes one oplog row
//     (args and result masked and capped by oplog.js), refusals included.
// Pure over injected `other` (lookup/markOwn), `runners` ({run, stop}), `oplog`,
// `now`, `env`: a test spawns no CLI and touches no store.
const scanLib = require('./other-clis-scan');

const { LABEL } = scanLib;
const FROM_CARL = "[Carl, Lenny's operator agent, via the Mothership]: ";
const TEXT_MAX = 12_000;
const WAIT_DEFAULT_MS = 60_000;
const WAIT_MAX_MS = 90_000;
const RUN_MAX_MS = 10 * 60_000;
const ANSWER_MAX = 12_000;
const SAFE_ID = /^[A-Za-z0-9_-]{6,80}$/;
// Never let a pay-per-token key reach a resumed CLI: the subscription login is the only lane.
const METERED_ENV = Object.freeze([
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'OPENCODE_API_KEY',
]);
const PROVIDER = Object.freeze({ codex: 'codex', grok: 'grok', antigravity: 'antigravity', opencode: 'opencode', muse: 'muse' });
// A model id each runner would accept; anything else leaves the runner on its own default.
const MODEL_OK = Object.freeze({
  codex: /^[a-zA-Z0-9._/-]{1,64}$/, grok: /^grok[a-z0-9._-]*$/i, antigravity: /^[A-Za-z0-9 ._()/-]{1,64}$/,
  opencode: /^[a-zA-Z0-9._/:-]{1,80}$/, muse: /^muse-[a-z0-9][a-z0-9._-]{0,58}$/i,
});

const cap = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/** Run fn() with the metered keys absent from `env`, then put them back. fn must spawn synchronously. */
function withScrubbedEnv(env, fn) {
  const saved = {};
  for (const k of METERED_ENV) if (Object.prototype.hasOwnProperty.call(env, k)) { saved[k] = env[k]; delete env[k]; }
  try { return fn(); } finally { for (const k of Object.keys(saved)) env[k] = saved[k]; }
}

function createTellAny({
  other, runners, oplog = null, now = Date.now, env = process.env, runMaxMs = RUN_MAX_MS,
  setTimer = setTimeout, clearTimer = clearTimeout, log = () => {},
} = {}) {
  const inflight = new Map();   // "cli:id" -> { startedAt, state }

  function record(args, result, caller, sessionId) {
    if (!oplog || typeof oplog.record !== 'function') return;
    try { oplog.record({ verb: 'fleet.tellAny', caller: caller || 'phone', helm: 'carl', sessionId: sessionId || null, args }, result); } catch { /* the answer stands without its row */ }
  }
  const refuse = (reason, extra = {}) => ({ ok: false, status: 'refused', reason, ...extra });

  async function tell({ cli, sessionId, text, waitMs, caller } = {}) {
    const c = scanLib.normCli(cli);
    const idRaw = String(sessionId == null ? '' : sessionId).trim();
    const id = idRaw.includes(':') ? idRaw.slice(idRaw.indexOf(':') + 1) : idRaw;
    const args = { cli: c || cap(cli, 30), sessionId: cap(idRaw, 90), waitMs: waitMs == null ? null : Number(waitMs) || 0, textChars: typeof text === 'string' ? text.length : 0, text: typeof text === 'string' ? text : '' };
    const fin = (r) => { record(args, r, caller, c ? `${c}:${id}` : null); return r; };

    if (!c) return fin(refuse(`session_tell: unknown CLI "${cap(cli, 30)}" — codex, grok, antigravity, opencode or muse (Claude sessions use SendMessage)`));
    if (idRaw.includes(':') && scanLib.normCli(idRaw.slice(0, idRaw.indexOf(':'))) !== c) return fin(refuse(`session_tell: the session id "${cap(idRaw, 40)}" names a different CLI than "${c}"`));
    if (!SAFE_ID.test(id)) return fin(refuse('session_tell: sessionId must be the conversation id (6-80 letters, digits, - or _)'));
    if (typeof text !== 'string' || !text.trim()) return fin(refuse('session_tell: text required'));
    if (text.length > TEXT_MAX) return fin(refuse(`session_tell: text is ${text.length} characters (limit ${TEXT_MAX})`));
    const wait = waitMs === undefined || waitMs === null || waitMs === '' || !Number.isFinite(Number(waitMs)) ? WAIT_DEFAULT_MS : Math.max(0, Math.min(WAIT_MAX_MS, Math.round(Number(waitMs))));
    if (!other || typeof other.lookup !== 'function') return fin(refuse('session_tell: the other-CLI reader is not running (CARL is OFF: it is built only when the operator is enabled)'));
    if (!runners || typeof runners.run !== 'function') return fin(refuse('session_tell: the runners are not available'));

    const key = `${c}:${id}`;
    // One run per conversation: the slot is taken before any await so two calls cannot both pass the check.
    if (inflight.has(key)) {
      const f = inflight.get(key);
      return fin({ ok: false, status: 'busy', reason: `busy: a ${LABEL[c]} run on ${key.slice(0, 20)}… is already going (started ${Math.round((now() - f.startedAt) / 1000)} s ago) — one run per session, never queued; fleet_peek it for the answer`, state: f.state });
    }
    inflight.set(key, { startedAt: now(), state: 'checking' });
    let released = false;
    const release = () => { if (!released) { released = true; inflight.delete(key); } };

    let l;
    try { l = await other.lookup({ cli: c, sessionId: id }); } catch (e) { l = { ok: false, row: null, reason: `lookup threw: ${cap(e && e.message, 80)}` }; }
    if (!l || l.ok === false) { release(); return fin({ ok: false, status: 'error', reason: `session_tell: could not read the ${LABEL[c]} session: ${(l && l.reason) || 'no answer'}` }); }
    const row = l.row;
    if (!row) { release(); return fin(refuse(`session_tell: ${(l && l.reason) || `no ${LABEL[c]} session ${id.slice(0, 12)} on this machine`} (nothing guessed, nothing sent)`)); }
    const name = `${LABEL[c]} session ${row.title ? `"${cap(row.title, 40)}"` : id.slice(0, 8)}${row.cwd ? ` in ${cap(row.cwd, 60)}` : ''}`;
    if (!row.tellable) { release(); return fin(refuse(`session_tell: refused — ${name}: ${row.tellableWhy || 'not messageable'}`, { cli: c, sessionId: key, live: !!row.live, liveState: row.liveState, liveBasis: row.liveBasis })); }

    // Re-read it just before the send: the lookup above can be seconds old on a loaded box.
    // (lookup already reads the process table and stores fresh; nothing below waits on anything slow.)
    const prompt = `${FROM_CARL}${text.trim()}`;
    const model = row.model && MODEL_OK[c].test(String(row.model)) ? String(row.model) : undefined;
    const startedAt = now();
    const runKey = `tellany:${key}`;
    let resolveDone;
    const finished = new Promise((res) => { resolveDone = res; });
    let streamed = '';
    let doneEv = null;
    let hardTimer = null;
    const onEvent = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.kind === 'delta' && typeof ev.text === 'string') streamed += ev.text;
      else if (ev.kind === 'done' && !doneEv) { doneEv = ev; resolveDone(ev); }
    };

    try {
      withScrubbedEnv(env, () => runners.run({
        provider: PROVIDER[c], key: runKey, prompt, cwd: row.cwd || undefined, resumeSessionId: row.nativeSessionId,
        model, onEvent,
      }));
    } catch (e) {
      release();
      return fin({ ok: false, status: /busy/i.test(String(e && e.message)) ? 'busy' : 'error', reason: `session_tell: the ${LABEL[c]} run did not start: ${cap(e && e.message, 120)}`, cli: c, sessionId: key });
    }
    inflight.get(key).state = 'running';
    hardTimer = setTimer(() => {
      if (doneEv) return;
      try { if (typeof runners.stop === 'function') runners.stop(runKey); } catch { /* it ends on its own */ }
      doneEv = { kind: 'done', ok: false, error: `timed out after ${Math.round(runMaxMs / 60000)} min and was stopped`, text: streamed };
      resolveDone(doneEv);
    }, runMaxMs);
    if (hardTimer && hardTimer.unref) hardTimer.unref();

    const answerOf = (ev) => {
      const t = cap((ev && typeof ev.text === 'string' && ev.text.trim() ? ev.text : streamed).trim(), ANSWER_MAX);
      return { text: t, ts: new Date(now()).toISOString() };
    };
    const base = { cli: c, label: LABEL[c], sessionId: key, nativeSessionId: row.nativeSessionId, cwd: row.cwd || null, title: row.title || null, runKey };
    const settle = (ev) => {
      if (hardTimer) clearTimer(hardTimer);
      release();
      try { if (typeof other.markOwn === 'function') other.markOwn(c, id); if (typeof other.invalidate === 'function') other.invalidate(); } catch { /* cosmetic */ }
      const tookMs = now() - startedAt;
      if (ev && ev.ok === false) return { ok: false, status: 'error', reason: `the ${LABEL[c]} run failed: ${cap(ev.error || 'no reason given', 200)}`, ...base, state: 'failed', tookMs };
      return { ok: true, status: 'done', reason: null, ...base, state: 'answered', answer: answerOf(ev), tookMs };
    };
    // When a run outlives waitMs, its end is a second row in the log: the first said "running".
    let waited = false;
    const settled = finished.then((ev) => settle(ev));
    settled.then((r) => { if (waited) record({ ...args, phase: 'finished' }, r, caller, key); }).catch(() => {});

    if (wait === 0) { waited = true; return fin({ ok: true, status: 'done', reason: null, ...base, state: 'started', note: 'sent; not waiting — fleet_peek it for the answer' }); }
    const timeout = new Promise((res) => { const t = setTimer(() => res(null), wait); if (t && t.unref) t.unref(); });
    const r = await Promise.race([settled, timeout]);
    if (r) return fin(r);
    waited = true;
    return fin({ ok: true, status: 'partial', reason: `still running after ${Math.round(wait / 1000)} s — one run per session; its answer lands in the session's own store: fleet_peek it later`, ...base, state: 'running' });
  }

  return { tell, inflight: () => [...inflight.keys()], FROM_CARL };
}

module.exports = { createTellAny, withScrubbedEnv, FROM_CARL, METERED_ENV, TEXT_MAX, WAIT_DEFAULT_MS, WAIT_MAX_MS, RUN_MAX_MS, PROVIDER };
