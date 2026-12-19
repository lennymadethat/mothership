'use strict';
// Slice 6 — fleet.close and fleet.wrap: harvest a session to the vault, then
// end it, proving at every step that the process we end is the session we
// meant (plan §3 lib/fleet/close.js, §4 slice 6, verb table fleet.close).
//
// Today's claude.procs.kill checks nothing: any pid the phone names is
// taskkilled. This module is the one close path that checks identity, and it
// never reuses that case.
//
// close({sessionId | name | pid, saidId, opId}) — the ORDER is the contract,
// and every refusal names its reason:
//   1. resolve           'unknown session …' / 'name ambiguous …' (a pid that is
//                        not a session is classified first: the desktop app,
//                        an unregistered claude.exe)
//   2. owner             'owner-agent-bridge: …' (Lenny's other bridge owns it);
//                        CARL's own row → 'that is CARL himself …'
//   3. desktop           'that is the desktop app, not a session'
//   4. unregistered      'unregistered claude.exe: not closeable …'
//   5. state             an ALLOW-list: idle, or waiting on idle_prompt (a
//                        finished turn). Everything else is refused by name:
//                        'busy: <name> is mid-turn', 'shell: <name> …',
//                        'waiting: <name> is asking (<type>) …', and a status
//                        no source carried is 'status unknown: … (?)', never idle.
//   6. harvest FIRST     lib/wrap.js wrapSession (alreadySaved inside it); any
//                        failure → 'harvest failed — not closing: …'. A save
//                        that is out of date (the session talked since) or a
//                        verdict from an older record is a failure too. A
//                        harvest failure kills nothing.
//   7. identity          re-read the registry AND the process table: the pid
//                        and procStart must equal what step 1 saw, and the live
//                        process must match procStart EXACTLY at GetProcessTimes
//                        precision. A CIM-only (microsecond) match is not
//                        proof → 'pid reused: …'. Busy again → 'busy: …'.
//   8. kill              right before it, wrap.alreadySaved must still hold
//                        (saved, nothing said since); then the injected
//                        killPid (taskkill /t /f in production)
//   9. verify            re-read both until gone; still there →
//                        'still listed after kill' with verifiedGone:false. A
//                        session list that cannot be read is not "gone": the
//                        answer is partial, verifiedGone:false.
// One close per sessionId at a time; every outcome goes through oplog.act, so
// a repeated opId returns the first receipt and runs nothing (a refusal is not
// a receipt: the same call may run once its reason clears).
//
// Consent is NOT checked here: the verb table's needsSaid verifier runs before
// this module is ever called (lib/operator/verbs.js, D10), and the operator
// caller can never pass it (D3).
//
// Every side effect is injected: registry {resolveTarget, list}, procs
// {claudeProcs, procStartMatch}, killPid, wrap {wrapSession, alreadySaved,
// wrapStatus}, oplog {act}. Requiring this file starts nothing.

const DESKTOP_RE = /[\\/]AnthropicClaude[\\/]/i;
const HARVEST_OK = new Set(['saved', 'empty']);
const HARVEST_BAD = new Set(['error', 'unverified']);

const short = (id) => String(id == null ? '' : id).slice(0, 8);
const label = (row) => (row && (row.name || row.short || short(row.sessionId))) || 'that session';
const msg = (e) => (e && e.message ? e.message : String(e));

function createCloser({
  registry, procs, killPid, wrap, oplog,
  now = Date.now, log = () => {}, bridgePid = null, desktopPids = null, machineId = null,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  harvestPollMs = 2000, harvestTimeoutMs = 16 * 60_000,
  goneWaitMs = 4000, gonePollMs = 500,
} = {}) {
  const inflight = new Set();   // sessionIds with a close running

  /* ------------------------------------------------------------ readers --- */

  const readProcs = () => new Promise((resolve) => {
    if (!procs || typeof procs.claudeProcs !== 'function') return resolve({ error: 'process table reader not wired', procs: [] });
    let done = false;
    const fin = (r) => { if (!done) { done = true; resolve(r && typeof r === 'object' ? r : { error: 'no answer', procs: [] }); } };
    try { procs.claudeProcs(fin); } catch (e) { fin({ error: msg(e), procs: [] }); }
  });

  async function resolveRow(p, fresh = true) {
    if (!registry || typeof registry.resolveTarget !== 'function') return { ok: false, reason: 'the session registry is not wired' };
    try {
      const t = await registry.resolveTarget({ sessionId: p.sessionId, name: p.name }, { fresh });
      return t && typeof t === 'object' ? t : { ok: false, reason: 'the registry gave no answer' };
    } catch (e) { return { ok: false, reason: `the registry read threw: ${msg(e)}` }; }
  }

  function isDesktopPid(pid) {
    if (pid == null) return false;
    try {
      const d = typeof desktopPids === 'function' ? desktopPids() : desktopPids;
      return Array.isArray(d) && d.map(Number).includes(Number(pid));
    } catch { return false; }
  }
  const isDesktopProc = (proc) => !!proc && (proc.kind === 'desktop' || DESKTOP_RE.test(proc.exe || '') || DESKTOP_RE.test(proc.cmd || ''));

  // The exact identity proof for one live process against the procStart the
  // session recorded. -> null when proven, else the 'pid reused: …' reason.
  function identityProblem(proc, procStart, pid) {
    if (!proc) return `pid reused: pid ${pid} is not in the process table any more`;
    if (!procStart) return `pid reused: no recorded procStart to prove pid ${pid} is that session`;
    // A reader that carries GetProcessTimes' own value: compare it directly.
    if (proc.startFt != null && procs && typeof procs.procStartMatch === 'function') {
      const m = procs.procStartMatch(procStart, proc.startFt, null);
      return m && m.match && m.precision === 'exact' ? null : `pid reused: ${(m && m.why) || 'start time differs'} (pid ${pid})`;
    }
    // lib/system.js claudeProcs: kind 'cli' + precision 'exact' means the
    // classifier compared GetProcessTimes' start with the record.
    if (proc.kind !== 'cli') return `pid reused: pid ${pid} is ${proc.kind || 'unclassified'} now${proc.why ? ` (${proc.why})` : ''}`;
    if (proc.precision !== 'exact') {
      return `pid reused: pid ${pid}'s start time matched only at ${proc.precision || 'unknown'} precision (CIM); closing needs an exact GetProcessTimes match`;
    }
    if (String(proc.procStart) !== String(procStart)) return `pid reused: pid ${pid} started at ${proc.procStart}, the session recorded ${procStart}`;
    return null;
  }

  /* ------------------------------------------------------------ harvest --- */

  const startWrap = (row, force) => new Promise((resolve) => {
    let done = false;
    const fin = (r) => { if (!done) { done = true; resolve(r && typeof r === 'object' ? r : { error: 'wrapSession gave no answer' }); } };
    try { wrap.wrapSession({ pid: row.pid, sessionId: row.sessionId, cwd: row.cwd, name: row.name, force: !!force }, fin); } catch (e) { fin({ error: msg(e) }); }
  });

  const statusOf = (sessionId) => {
    try { return (wrap && typeof wrap.wrapStatus === 'function' && wrap.wrapStatus(sessionId)) || { state: 'none' }; } catch (e) { return { state: 'error', error: msg(e) }; }
  };

  const harvestedOf = (st, alreadySaved) => {
    const paths = Array.isArray(st.artifacts) ? st.artifacts.map((a) => (a && typeof a === 'object' ? a.path : a)).filter(Boolean) : [];
    return { state: st.state, path: paths[0] || null, paths, alreadySaved: !!alreadySaved, reason: st.reason || null };
  };

  // Harvest one session and wait for the verdict.
  // -> {ok:true, harvested} | {ok:false, reason, state, pending?}
  // A finished verdict counts only when it is THIS harvest's and still
  // current: a 'saved' record the session has talked past (stale) is out of
  // date, and a record that started before this harvest was asked for is the
  // previous one (the harvester never got as far as writing its own).
  async function harvest(row, { waitMs = harvestTimeoutMs, force = false } = {}) {
    if (!wrap || typeof wrap.wrapSession !== 'function') return { ok: false, reason: 'the harvester (lib/wrap.js) is not wired' };
    const askedAt = now();
    const r = await startWrap(row, force);
    if (r.error) return { ok: false, reason: String(r.error), state: 'error' };
    // wrapSession's own alreadySaved guard: saved, nothing said since.
    if (r.already && HARVEST_OK.has(r.state) && r.stale !== true) return { ok: true, harvested: harvestedOf(r, true) };
    const until = now() + Math.max(0, waitMs);
    let st = r.already ? r : statusOf(row.sessionId);
    for (;;) {
      if (HARVEST_OK.has(st.state)) {
        if (st.stale === true) return { ok: false, reason: `harvest out of date: ${label(row)} talked since the save`, state: 'stale' };
        if (!r.already && !(Number(st.startedAt) >= askedAt)) {
          const when = Number.isFinite(Number(st.startedAt)) && st.startedAt != null ? new Date(Number(st.startedAt)).toISOString() : '?';
          return { ok: false, reason: `the ${st.state} verdict is an older record (started ${when}), not this harvest — the harvester did not record a run`, state: 'error' };
        }
        return { ok: true, harvested: harvestedOf(st, false) };
      }
      if (HARVEST_BAD.has(st.state)) return { ok: false, reason: `${st.state}: ${st.reason || st.error || 'no reason given'}`, state: st.state };
      if (now() >= until) return { ok: false, reason: `still ${st.state || 'unknown'} after ${Math.round(waitMs / 1000)} s`, state: st.state, pending: true };
      await sleep(harvestPollMs);
      st = statusOf(row.sessionId);
    }
  }

  /* ------------------------------------------------------------- shared --- */

  const refused = (reason, extra = {}) => ({ ok: false, status: 'refused', reason, harvested: null, killed: null, verifiedGone: false, ...extra });

  // Step 5 and the step-7 re-read: an allow-list. -> null when closeable, else
  // the refusal (busy keeps status 'busy').
  function stateProblem(row, base, extra = {}, when = '') {
    const who = label(row);
    if (row.status === 'idle') return null;
    if (row.status === 'waiting' && row.waitingType === 'idle_prompt') return null;
    if (row.status === 'busy') return { ...refused(`busy: ${who} is mid-turn${when}`, { ...base, ...extra }), status: 'busy' };
    if (row.status === 'shell') return refused(`shell: ${who} dropped to a shell — not closed`, { ...base, ...extra });
    if (row.status === 'waiting') return refused(`waiting: ${who} is asking (${row.waitingType || '?'}) — not closed`, { ...base, ...extra });
    if (!row.status || row.status === 'unknown') return refused(`status unknown: ${who}'s state is unread (?) — not closed`, { ...base, ...extra });
    return refused(`status ${row.status}: ${who} is not idle — not closed`, { ...base, ...extra });
  }

  // Steps 1-5, for close and fleet.wrap alike. -> {row} | {refusal}
  async function target(p, { forClose }) {
    // A bare pid (the phone's Machine tab): classify the process first, so the
    // desktop app and an unregistered claude.exe are refused by what they are.
    if (p.pid != null && !p.sessionId && !p.name) {
      const pid = Number(p.pid);
      if (!Number.isInteger(pid) || pid <= 4) return { refusal: refused(`unknown session: ${String(p.pid).slice(0, 12)} is not a pid`) };
      if (isDesktopPid(pid)) return { refusal: refused('that is the desktop app, not a session', { pid }) };
      const t = await readProcs();
      const proc = (t.procs || []).find((x) => Number(x.pid) === pid);
      if (!proc) return { refusal: refused(`unknown session: no claude.exe with pid ${pid}${t.error ? ` (process table: ${t.error})` : ''}`, { pid }) };
      if (isDesktopProc(proc)) return { refusal: refused('that is the desktop app, not a session', { pid }) };
      if (proc.kind !== 'cli' || !proc.session || !proc.session.id) {
        return { refusal: refused(`unregistered claude.exe: not closeable (pid ${pid}: ${proc.why || 'no matching session record'})`, { pid }) };
      }
      p = { ...p, sessionId: proc.session.id };
    }
    if (!p.sessionId && !p.name) return { refusal: refused('unknown session: sessionId required (or a unique name, or a pid)') };
    const t = await resolveRow(p, true);
    if (!t.ok) {
      const why = String(t.reason || 'no reason given');
      return { refusal: refused(/^(unknown|name ambiguous)/.test(why) ? why : `unknown session: ${why}`) };
    }
    const row = t.row;
    const base = { sessionId: row.sessionId, name: row.name || null };
    if (row.owner === 'agent-bridge') return { refusal: refused(`owner-agent-bridge: ${label(row)} belongs to agent-bridge (Lenny's other bridge), not closeable from here`, base) };
    if (row.role === 'operator') return { refusal: refused(`that is CARL himself (${label(row)}): op.stop ends CARL, not fleet.close`, base) };
    if (bridgePid != null && Number(row.pid) === Number(bridgePid)) return { refusal: refused('that is this bridge, not a session', base) };
    if (row.kind === 'desktop' || row.entrypoint === 'claude-desktop' || isDesktopPid(row.pid)) return { refusal: refused('that is the desktop app, not a session', base) };
    if (!forClose) return { row };
    if (row.kind === 'cli-unregistered' || row.registry === false || !row.procStart || !row.pid) {
      const why = !row.procStart ? 'no recorded procStart' : !row.pid ? 'no pid' : (row.kindBasis || 'no session record for this pid');
      return { refusal: refused(`unregistered claude.exe: not closeable (${label(row)}: ${why})`, base) };
    }
    const sp = stateProblem(row, base);
    if (sp) return { refusal: sp };
    return { row };
  }

  /* -------------------------------------------------------------- close --- */

  async function runClose(p) {
    const tg = await target(p, { forClose: true });
    if (tg.refusal) return tg.refusal;
    const row = tg.row;
    const base = { sessionId: row.sessionId, name: row.name || null };
    if (inflight.has(row.sessionId)) return { ...refused(`busy: a close of ${label(row)} is already running (one close per session at a time)`, base), status: 'busy' };
    inflight.add(row.sessionId);
    try {
      // 6. Harvest FIRST. Nothing past this line runs on a failed harvest.
      //    The operator path (lib/fleet/operator-close.js) never starts a
      //    harvest inside a door call (it can run for minutes): requireSaved
      //    refuses until fleet_wrap has saved it, and skipHarvest is set only
      //    when Lenny's own words said not to wrap.
      let harvested;
      if (p.skipHarvest === true) {
        harvested = { state: 'skipped', path: null, paths: [], alreadySaved: false, reason: 'Lenny said not to wrap it' };
      } else if (p.requireSaved === true) {
        let sv = null;
        try { sv = typeof wrap.alreadySaved === 'function' ? wrap.alreadySaved(row.sessionId) : null; } catch { sv = null; }
        if (!sv) return refused(`not wrapped yet: call fleet_wrap for ${label(row)} first (it saves the work to the vault), then close it again; nothing was killed`, base);
        harvested = harvestedOf({ ...statusOf(row.sessionId), state: sv.state || 'saved' }, true);
      } else {
        const h = await harvest(row);
        if (!h.ok) return refused(`harvest failed — not closing: ${h.reason}`, base);
        harvested = h.harvested;
      }

      // 7. Identity, re-read after the harvest (it can take minutes).
      const t2 = await resolveRow({ sessionId: row.sessionId }, true);
      if (!t2.ok) return refused(`not closing: ${label(row)} is no longer listed (${t2.reason || 'gone'}); nothing was killed`, { ...base, harvested });
      const r2 = t2.row;
      if (Number(r2.pid) !== Number(row.pid)) return refused(`pid reused: the registry now says pid ${r2.pid}, not ${row.pid}`, { ...base, harvested });
      if (String(r2.procStart) !== String(row.procStart)) return refused(`pid reused: procStart changed from ${row.procStart} to ${r2.procStart}`, { ...base, harvested });
      const sp2 = stateProblem(r2, base, { harvested }, ' (it started during the harvest)');
      if (sp2) return sp2;
      const pt = await readProcs();
      if (pt.error && !(pt.procs || []).length) return refused(`pid reused: the process table could not be read (${pt.error}), so the pid cannot be proven`, { ...base, harvested });
      const proc = (pt.procs || []).find((x) => Number(x.pid) === Number(row.pid));
      if (isDesktopProc(proc)) return refused('that is the desktop app, not a session', { ...base, harvested });
      const idp = identityProblem(proc, row.procStart, row.pid);
      if (idp) return refused(idp, { ...base, harvested });

      // 8. The save must still be current at the moment of the kill: the
      //    session may have talked between the verdict and here.
      let saved = p.skipHarvest === true ? { state: 'skipped' } : null;
      let savedWhy = null;
      if (!saved) try { saved = typeof wrap.alreadySaved === 'function' ? wrap.alreadySaved(row.sessionId) : null; } catch (e) { savedWhy = msg(e); }
      if (!saved) {
        const why = savedWhy ? `the save could not be read (${savedWhy})` : typeof wrap.alreadySaved !== 'function' ? 'the harvester cannot say whether the save is current (alreadySaved not wired)' : `${label(row)} talked since the save`;
        return refused(`harvest out of date — not closing: ${why}; nothing was killed`, { ...base, harvested });
      }

      // Kill.
      const killed = { pid: Number(row.pid), procStart: String(row.procStart) };
      const k = await new Promise((resolve) => {
        let done = false;
        const fin = (r) => { if (!done) { done = true; resolve(r && typeof r === 'object' ? r : { error: 'killPid gave no answer' }); } };
        try { killPid(Number(row.pid), fin); } catch (e) { fin({ error: msg(e) }); }
      });
      if (k.error || k.ok === false) return { ok: false, status: 'error', reason: `kill failed: ${k.error || 'no reason given'}`, ...base, harvested, killed: null, verifiedGone: false };
      log(`[fleet.close] killed ${label(row)} pid ${killed.pid} procStart ${killed.procStart} after harvest (${harvested.state}${harvested.path ? `: ${harvested.path}` : ''})`);

      // 9. Verify: the process (same pid AND same start) and the record are gone.
      const until = now() + goneWaitMs;
      let why = null;
      let unreadOnly = false;
      for (;;) {
        const pt3 = await readProcs();
        const still = (pt3.procs || []).find((x) => Number(x.pid) === killed.pid && (x.procStart == null ? x.kind === 'cli' : String(x.procStart) === killed.procStart));
        const t3 = await resolveRow({ sessionId: row.sessionId }, true);
        const listed = t3.ok && t3.row && Number(t3.row.pid) === killed.pid;
        // Only the registry's own "unknown sessionId" means the record is
        // gone; a read that threw or timed out proves nothing.
        const unread = !t3.ok && !/^unknown session/i.test(String(t3.reason || ''));
        unreadOnly = !still && !listed && !pt3.error && unread;
        why = still ? `pid ${killed.pid} is still running` : listed ? `${label(row)} is still in the session list` : pt3.error ? `the process table could not be read (${pt3.error})` : unread ? `the session list could not be read (${t3.reason || 'no reason given'})` : null;
        if (!why) return { ok: true, status: 'done', reason: null, ...base, harvested, killed, verifiedGone: true };
        if (now() >= until) break;
        await sleep(gonePollMs);
      }
      if (unreadOnly) {
        return { ok: false, status: 'partial', reason: `killed, gone from the process table, but ${why} — not verified gone`, ...base, harvested, killed, verifiedGone: false };
      }
      return { ok: false, status: 'error', reason: `still listed after kill: ${why}`, ...base, harvested, killed, verifiedGone: false };
    } finally {
      inflight.delete(row.sessionId);
    }
  }

  async function close(p = {}) {
    const caller = p.caller || 'phone';
    const args = { sessionId: p.sessionId || null, name: p.name || null, pid: p.pid == null ? null : Number(p.pid), saidId: p.saidId || null,
      ...(p.askedBy ? { askedBy: String(p.askedBy) } : {}), ...(p.reason ? { why: String(p.reason).slice(0, 300) } : {}),
      ...(p.skipHarvest === true ? { skipWrap: true } : {}) };
    if (typeof p.opId !== 'string' || !p.opId.trim()) {
      const reason = 'opId required (a repeat returns the first receipt)';
      // Outside act(), so the refusal is written here: an attempt still leaves a row.
      if (oplog && typeof oplog.finding === 'function') { try { oplog.finding({ type: 'refusal', verb: 'fleet.close', caller, reason, args }); } catch { /* the refusal stands */ } }
      return refused(reason);
    }
    if (!oplog || typeof oplog.act !== 'function') return refused('the action log is not wired: no close without a receipt');
    return oplog.act({ verb: 'fleet.close', caller, machineId, sessionId: args.sessionId, nonce: p.opId, args },
      () => runClose(p).catch((e) => ({ ok: false, status: 'error', reason: `close threw: ${msg(e)}`, harvested: null, killed: null, verifiedGone: false })));
  }

  /* --------------------------------------------------------------- wrap --- */

  // fleet.wrap: the harvest alone, never a kill. Waits up to waitMs (default
  // 25 s, under the MCP door's 30 s cap); a harvest still running comes back
  // as 'partial' with its state — ask again with a new opId to read it.
  async function runWrap(p) {
    const tg = await target(p, { forClose: false });
    if (tg.refusal) {
      const { harvested, killed, verifiedGone, ...r } = tg.refusal;   // eslint-disable-line no-unused-vars
      return r;
    }
    const row = tg.row;
    const base = { sessionId: row.sessionId, name: row.name || null };
    let saved = null;
    try { saved = typeof wrap.alreadySaved === 'function' ? wrap.alreadySaved(row.sessionId) : null; } catch { saved = null; }
    if (saved && !p.force) {
      const st = statusOf(row.sessionId);
      const hv = harvestedOf({ ...st, state: st.state && st.state !== 'none' ? st.state : saved.state }, true);
      return { ok: false, status: 'refused', reason: 'already harvested, nothing said since (pass force to save again)', ...base, state: hv.state, artifacts: hv.paths, alreadySaved: true };
    }
    const waitMs = Math.max(0, Math.min(25_000, p.waitMs == null ? 25_000 : Number(p.waitMs) || 0));
    const h = await harvest(row, { waitMs, force: !!p.force });
    if (h.ok) return { ok: true, status: 'done', reason: null, ...base, state: h.harvested.state, artifacts: h.harvested.paths, alreadySaved: h.harvested.alreadySaved };
    if (h.pending) {
      return { ok: true, status: 'partial', reason: `harvest ${h.state || 'running'}: not finished within ${Math.round(waitMs / 1000)} s — ask again (a new opId) to read the verdict`, ...base, state: h.state || 'running', artifacts: [], alreadySaved: false };
    }
    return { ok: false, status: 'error', reason: `harvest failed: ${h.reason}`, ...base, state: h.state || 'error', artifacts: [], alreadySaved: false };
  }

  async function wrapOne(p = {}) {
    const caller = p.caller || 'phone';
    if (typeof p.opId !== 'string' || !p.opId.trim()) return { ok: false, status: 'refused', reason: 'opId required (a repeat returns the first receipt)' };
    if (!wrap || typeof wrap.wrapSession !== 'function') return { ok: false, status: 'refused', reason: 'the harvester (lib/wrap.js) is not wired' };
    const args = { sessionId: p.sessionId || null, name: p.name || null, pid: p.pid == null ? null : Number(p.pid), force: !!p.force };
    const run = () => runWrap(p).catch((e) => ({ ok: false, status: 'error', reason: `wrap threw: ${msg(e)}` }));
    if (!oplog || typeof oplog.act !== 'function') return { ok: false, status: 'refused', reason: 'the action log is not wired: no wrap without a receipt' };
    return oplog.act({ verb: 'fleet.wrap', caller, machineId, sessionId: args.sessionId, nonce: p.opId, args }, run);
  }

  return { close, wrap: wrapOne, closing: () => [...inflight] };
}

module.exports = { createCloser, HARVEST_OK, HARVEST_BAD };
