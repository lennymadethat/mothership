'use strict';
// One muse exec child per turn, one desk send per child. Logical CARL stays
// idle between children. The prompt rides --prompt-file (composed by the
// caller's launchTurn, which receives the text); stdin is closed, never
// written. A run.lifecycle.started receipt is the turn's proof of life —
// never presented as a replay echo.
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { CAPABILITIES, UUID_RE } = require('./muse-helm');
const CAP = 2 * 1024 * 1024;

function createMuseHeld({ launchTurn, verifyTurn, onEvent = () => {}, onRelease = () => {}, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let state = 'off', sessionId = null, model = null, run = null, lastInit = null, since = null;
  const emit = (name, p = {}) => onEvent(name, { ...p, helm: 'muse', model, at: now() });
  const setState = s => { state = s; since = now(); emit('op.state', { state: s }); };
  function start(p = {}) {
    if (!['off', 'dead'].includes(state)) return { ok: false, reason: 'Muse is already running' };
    model = p.model; sessionId = p.sessionId || null; lastInit = null;
    setState('idle');
    return { ok: true, sessionId };
  }
  function status() {
    return { state, sessionId, pid: run?.launch?.receipt?.childPid || null, since, lastInit,
      held: run ? 1 : 0, rateLimit: null };
  }
  function finish(r, code, forced) {
    if (r.finished) return;
    r.finished = true;
    if (r.grace) clearTimer(r.grace);
    if (r.noack) clearTimer(r.noack);
    const current = run === r;
    let proof = null;
    if (!forced && r.completed && code === 0 && !r.error) {
      try { proof = verifyTurn({ sessionId, sentAt: r.sentAt, launch: r.launch }); }
      catch (e) { proof = { ok: false, failures: [{ check: 'record', detail: e.message }] }; }
      if (!proof?.ok) r.error = (proof?.failures || []).map(f => `${f.check}: ${f.detail}`).join('; ') || 'Muse turn evidence missing';
      if (proof?.record?.ok) {
        const rec = proof.record;
        lastInit = { model: rec.model, cliVersion: rec.cliVersion, permissionMode: 'yolo (approval and sandbox off for this run)',
          apiKeySource: 'subscription', mcp: proof.door?.verified ? [{ name: 'mothership', status: 'verified-during-turn' }] : [], tools: null, proof: 'native-turn-context' };
        emit('op.event', { kind: 'init', ...lastInit, sessionId, capabilities: CAPABILITIES });
      }
    }
    const stopped = forced === 'stopped';
    const ok = !forced && r.started && r.completed && code === 0 && !r.error && proof?.ok === true;
    if (current) run = null;
    onRelease(r.launch);
    const ids = r.saidId ? [r.saidId] : [];
    emit('op.done', { resultId: `muse:${sessionId || 'unstarted'}:${r.id}`, sessionId,
      saidIds: ok ? ids : [], failedSaidIds: !ok && !stopped ? ids : [], stoppedSaidIds: stopped ? ids : [],
      text: r.text, isError: !ok && !stopped, status: stopped ? 'stopped' : ok ? 'success' : 'error',
      errors: ok || stopped ? [] : [r.error || (forced || `Muse exited ${code} without a complete turn`)],
      terminalReason: ok || stopped ? null : r.error || forced || `Muse exited ${code} without a complete turn`,
      costUsdTurn: null, turnMs: now() - r.sentAt, usage: r.usage || null, proof, receiptBasis: 'muse-run.lifecycle.started' });
    if (current && state !== 'off' && state !== 'dead') setState('idle');
  }
  function event(r, ev) {
    if (r.finished || run !== r || !ev || typeof ev !== 'object') return;
    const pt = typeof ev.payload_type === 'string' ? ev.payload_type : '';
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
    if (ev.stream && ev.stream.kind === 'session' && ev.stream.id) {
      const sid = String(ev.stream.id);
      if (!UUID_RE.test(sid) || (sessionId && sessionId !== sid)) { r.error = 'Muse reported an unexpected session id'; return; }
      if (!sessionId) { sessionId = sid; emit('op.event', { kind: 'thread', sessionId }); }
    }
    if (pt === 'run.lifecycle.started') {
      if (!sessionId) { r.error = 'Muse started without a session id'; return; }
      if (!r.started) {
        r.started = true;
        if (r.noack) clearTimer(r.noack);
        emit('op.started', { saidId: r.saidId, sendId: r.id, threadId: sessionId, receiptBasis: 'muse-run.lifecycle.started' });
      }
    } else if (pt === 'run.output.delta' && typeof p.text === 'string' && p.text) {
      if (!r.started) { r.error = 'Muse replied without a run-started receipt'; return; }
      if (!r.replying) { r.replying = true; emit('op.event', { kind: 'replying', saidId: r.saidId, sendId: r.id, threadId: sessionId, receiptBasis: 'muse-run.lifecycle.started' }); }
      const delta = p.text.slice(0, Math.max(0, CAP - r.text.length));
      r.text += delta;
      if (delta) emit('op.event', { kind: 'text', delta, saidId: r.saidId });
    } else if (pt === 'task.lifecycle.proposed') {
      const kind = p.event && typeof p.event.task_kind === 'string' ? p.event.task_kind : '';
      if (/^tool\./.test(kind)) {
        const name = kind.split('.').pop() || 'tool';
        const tid = p.task_id || (p.event && p.event.task_id) || `${name}-${r.tools.size}`;
        if (!r.tools.has(tid)) {
          r.tools.add(tid);
          emit('op.event', { kind: 'tooluse', name, toolUseId: tid, preview: '' });
        }
      }
    } else if (pt === 'task.lifecycle.completed' || pt === 'task.lifecycle.failed') {
      const tid = p.task_id || (p.event && p.event.task_id);
      if (tid && r.tools.has(tid)) emit('op.event', { kind: 'toolresult', toolUseId: tid, isError: pt.endsWith('failed'), ms: null });
    } else if (pt.startsWith('run.terminal')) {
      if (p.terminal === 'completed') {
        r.completed = true;
        if (!r.text && typeof p.text === 'string') r.text = p.text.slice(0, CAP);
        if (p.usage) r.usage = p.usage;
      } else if (p.terminal) {
        r.error = String(p.reason || p.text || `muse run ${p.terminal}`).slice(0, 2000);
      }
    }
  }
  async function write(saidId, text) {
    if (state !== 'idle' || run) return { sent: false, error: 'Muse is mid-turn; send after it finishes (no mid-turn queue)' };
    const r = { id: crypto.randomUUID(), saidId, sentAt: now(), launch: null, text: '', finished: false, started: false, completed: false, tools: new Set() };
    run = r; setState('busy');
    let l;
    try { l = await launchTurn({ threadId: sessionId, model, text, saidId }); } catch (e) { l = { ok: false, reason: e.message }; }
    if (r.finished || run !== r) { try { l?.kill?.(); } catch {} return { sent: false, error: 'Muse launch was stopped' }; }
    if (!l?.ok || !l.child?.stdout) { r.error = l?.reason || 'Muse launch supplied no stdout'; finish(r, null, 'launch-error'); return { sent: false, error: r.error }; }
    r.launch = l;
    const child = l.child, dec = new StringDecoder('utf8'); let buf = '';
    child.stdout.on('data', c => {
      buf += typeof c === 'string' ? c : dec.write(c);
      if (buf.length > CAP) { r.error = 'Muse stream line exceeds the cap'; try { l.kill(); } catch {} finish(r, null, 'stream-error'); return; }
      let n;
      while ((n = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, n); buf = buf.slice(n + 1);
        if (!line.trim()) continue;
        try { event(r, JSON.parse(line)); } catch { r.error = 'Muse emitted an invalid JSON event'; }
      }
    });
    child.stderr?.on('data', () => {}); // drain, never publish an inherited environment or token
    try { child.stdin?.end?.(); } catch {} // the prompt rides the file; nothing waits on stdin
    child.on('error', e => { r.error = e.message; finish(r, null, 'process-error'); });
    child.on('close', code => finish(r, code));
    child.on('exit', code => { r.grace = setTimer(() => finish(r, code), 500); });
    child.stdout.resume?.();
    if (child.exitCode != null || child.signalCode != null) { finish(r, child.exitCode, 'exited-before-send'); return { sent: false, error: 'Muse exited before the turn could start' }; }
    emit('op.sent', { saidId, id: r.id, sentAt: r.sentAt, ackMs: now() - r.sentAt });
    r.noack = setTimer(() => { if (!r.started && !r.finished) emit('op.event', { kind: 'noack', saidId }); }, 15000);
    return { sent: true, id: r.id, sentAt: r.sentAt, ackMs: now() - r.sentAt };
  }
  function stop({ off = true } = {}) {
    const r = run; state = off ? 'off' : 'dead';
    if (r) { try { r.launch?.kill?.(); } catch {} finish(r, null, 'stopped'); }
    setState(state);
    return { how: r ? 'kill-own-turn' : 'none', partialText: r?.text || '' };
  }
  return { start, status, write, stop,
    sends: () => run?.saidId ? [{ saidId: run.saidId, status: run.replying ? 'replying' : run.started ? 'started' : 'sent' }] : [],
    interrupt: async () => ({ acked: false, reason: 'Muse exec has no acknowledged interrupt; op.stop kills only its current child' }),
    prepareForUpdate: async () => { const partial = !!run; const lastSaidId = run?.saidId; return { ...stop({ off: false }), partial, lastSaidId }; } };
}
module.exports = { createMuseHeld };
