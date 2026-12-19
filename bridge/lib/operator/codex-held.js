'use strict';
// One exec child per turn, one desk send per child. Logical CARL stays idle
// between children. A turn.started receipt is never presented as a replay echo.
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const CAP = 2 * 1024 * 1024;

function createCodexHeld({ launchTurn, verifyTurn, onEvent = () => {}, onRelease = () => {}, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let state = 'off', threadId = null, model = null, run = null, lastInit = null, since = null;
  const emit = (name, p = {}) => onEvent(name, { ...p, helm: 'codex', model, at: now() });
  const setState = s => { state = s; since = now(); emit('op.state', { state: s }); };
  function start(p = {}) {
    if (!['off', 'dead'].includes(state)) return { ok: false, reason: 'Codex is already running' };
    model = p.model; threadId = p.sessionId || null; lastInit = null;
    setState('idle');
    return { ok: true, sessionId: threadId };
  }
  function status() {
    return { state, sessionId: threadId, pid: run?.launch?.receipt?.childPid || null, since, lastInit,
      held: run ? 1 : 0, rateLimit: null };
  }
  function finish(r, code, forced) {
    if (r.finished) return;
    r.finished = true;
    if (r.timer) clearTimer(r.timer);
    if (r.grace) clearTimer(r.grace);
    if (r.noack) clearTimer(r.noack);
    if (!r.sent && r.answer) r.answer({ sent: false, error: r.error || 'Codex ended before stdin completed' });
    const current = run === r;
    let proof = null;
    if (!forced && r.completed && code === 0 && !r.error) {
      try { proof = verifyTurn({ threadId, sentAt: r.sentAt, launch: r.launch }); }
      catch (e) { proof = { ok: false, failures: [{ check: 'record', detail: e.message }] }; }
      if (!proof?.ok) r.error = (proof?.failures || []).map(f => `${f.check}: ${f.detail}`).join('; ') || 'Codex turn evidence missing';
      if (proof?.record?.ok) {
        const rec = proof.record;
        lastInit = { model: rec.model, cliVersion: rec.cliVersion, permissionMode: rec.sandbox,
          apiKeySource: 'chatgpt', mcp: proof.door?.verified ? [{ name: 'mothership', status: 'verified-during-turn' }] : [], tools: null, proof: 'native-turn-context' };
        emit('op.event', { kind: 'init', ...lastInit, sessionId: threadId, capabilities: { interrupt: false, steer: false } });
      }
    }
    const stopped = forced === 'stopped';
    const ok = !forced && r.started && r.completed && code === 0 && !r.error && proof?.ok === true;
    if (current) run = null;
    onRelease(r.launch);
    const ids = r.saidId ? [r.saidId] : [];
    emit('op.done', { resultId: `codex:${threadId || 'unstarted'}:${r.id}`, sessionId: threadId,
      saidIds: ok ? ids : [], failedSaidIds: !ok && !stopped ? ids : [], stoppedSaidIds: stopped ? ids : [],
      text: r.text, isError: !ok && !stopped, status: stopped ? 'stopped' : ok ? 'success' : 'error',
      errors: ok || stopped ? [] : [r.error || (forced || `Codex exited ${code} without a complete turn`)],
      terminalReason: ok || stopped ? null : r.error || forced || `Codex exited ${code} without a complete turn`,
      costUsdTurn: null, turnMs: now() - r.sentAt, usage: r.usage || null, proof, receiptBasis: 'codex-turn.started' });
    // A failed self-check may have stopped us synchronously in onEvent.
    if (current && state !== 'off' && state !== 'dead') setState('idle');
  }
  function event(r, ev) {
    if (r.finished || run !== r) return;
    if (!r.sent) { r.early.push(ev); if (r.early.length > 500) { r.error = 'Codex emitted too many events before stdin completed'; finish(r, null, 'stream-error'); } return; }
    if (ev.type === 'thread.started') {
      if (typeof ev.thread_id !== 'string' || !/^[a-f0-9-]{36}$/i.test(ev.thread_id) || (threadId && threadId !== ev.thread_id)) {
        r.error = 'Codex reported an unexpected thread id'; return;
      }
      threadId = ev.thread_id;
      emit('op.event', { kind: 'thread', sessionId: threadId });
    } else if (ev.type === 'turn.started') {
      if (!threadId) { r.error = 'Codex started without a thread id'; return; }
      r.started = true;
      if (r.noack) clearTimer(r.noack);
      emit('op.started', { saidId: r.saidId, sendId: r.id, threadId, receiptBasis: 'codex-turn.started' });
    } else if (ev.type === 'item.started' || ev.type === 'item.completed') {
      const it = ev.item || {};
      if (it.type === 'agent_message' && ev.type === 'item.completed' && typeof it.text === 'string') {
        if (!r.started) { r.error = 'Codex replied without a turn-start receipt'; return; }
        if (!r.replying) { r.replying = true; emit('op.event', { kind: 'replying', saidId: r.saidId, sendId: r.id, threadId, receiptBasis: 'codex-turn.started' }); }
        r.text = (r.text + (r.text ? '\n\n' : '') + it.text).slice(0, CAP);
        emit('op.event', { kind: 'text', delta: (r.text.length > it.text.length ? '\n\n' : '') + it.text.slice(0, CAP), saidId: r.saidId });
      } else if (it.type && !['agent_message', 'reasoning'].includes(it.type)) {
        const name = it.type === 'mcp_tool_call' ? `mcp__${it.server}__${it.tool}`
          : ({ command_execution: 'Bash', file_change: 'Edit', web_search: 'WebSearch' }[it.type] || it.type);
        if (ev.type === 'item.started') emit('op.event', { kind: 'tooluse', name, toolUseId: it.id, preview: String(it.command || it.query || '').slice(0, 200) });
        else emit('op.event', { kind: 'toolresult', toolUseId: it.id, isError: it.status === 'failed' || !!it.error, ms: null });
      }
    } else if (ev.type === 'turn.completed') { r.completed = true; r.usage = ev.usage || null; }
    else if (ev.type === 'turn.failed' || ev.type === 'error') r.error = String(ev.error?.message || ev.message || 'Codex turn failed').slice(0, 2000);
  }
  async function write(saidId, text) {
    if (state !== 'idle' || run) return { sent: false, error: 'Codex is mid-turn; send after it finishes (no mid-turn queue)' };
    const r = { id: crypto.randomUUID(), saidId, sentAt: now(), launch: null, text: '', early: [], sent: false, finished: false, started: false, completed: false };
    run = r; setState('busy');
    let l;
    try { l = await launchTurn({ threadId, model }); } catch (e) { l = { ok: false, reason: e.message }; }
    if (r.finished || run !== r) { try { l?.kill?.(); } catch {} return { sent: false, error: 'Codex launch was stopped' }; }
    if (!l?.ok || !l.child?.stdin) { r.error = l?.reason || 'Codex launch supplied no stdin'; finish(r, null, 'launch-error'); return { sent: false, error: r.error }; }
    r.launch = l;
    const child = l.child, dec = new StringDecoder('utf8'); let buf = '';
    child.stdout.on('data', c => {
      buf += typeof c === 'string' ? c : dec.write(c);
      if (buf.length > CAP) { r.error = 'Codex stream line exceeds the cap'; try { l.kill(); } catch {} finish(r, null, 'stream-error'); return; }
      let n;
      while ((n = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, n); buf = buf.slice(n + 1);
        if (!line.trim()) continue;
        try { event(r, JSON.parse(line)); } catch { r.error = 'Codex emitted an invalid JSON event'; }
      }
    });
    child.stderr?.on('data', () => {}); // drain, never publish an inherited environment or token
    child.stdin.on('error', e => { r.error = e.message; try { l.kill(); } catch {} finish(r, null, 'stdin-error'); });
    child.on('error', e => { r.error = e.message; finish(r, null, 'process-error'); });
    child.on('close', code => finish(r, code));
    child.on('exit', code => { r.grace = setTimer(() => finish(r, code), 500); });
    child.stdout.resume?.();
    if (child.exitCode != null || child.signalCode != null) { finish(r, child.exitCode, 'exited-before-send'); return { sent: false, error: 'Codex exited before receiving stdin' }; }
    return new Promise(resolve => {
      let answered = false;
      const answer = value => { if (!answered) { answered = true; resolve(value); } };
      r.answer = answer;
      r.timer = setTimer(() => { r.error = 'Codex stdin did not finish within 10 s'; try { l.kill(); } catch {} finish(r, null, 'stdin-error'); answer({ sent: false, error: r.error }); }, 10000);
      try {
        child.stdin.end(text, err => {
          clearTimer(r.timer); r.timer = null;
          if (err || r.finished) { r.error = err?.message || r.error || 'Codex stopped before stdin completed'; finish(r, null, 'stdin-error'); answer({ sent: false, error: r.error }); return; }
          r.sent = true;
          emit('op.sent', { saidId, id: r.id, sentAt: r.sentAt, ackMs: now() - r.sentAt });
          r.noack = setTimer(() => { if (!r.started && !r.finished) emit('op.event', { kind: 'noack', saidId }); }, 15000);
          for (const ev of r.early.splice(0)) event(r, ev);
          answer({ sent: true, id: r.id, sentAt: r.sentAt, ackMs: now() - r.sentAt });
        });
      } catch (e) { r.error = e.message; finish(r, null, 'stdin-error'); answer({ sent: false, error: r.error }); }
    });
  }
  function stop({ off = true } = {}) {
    const r = run; state = off ? 'off' : 'dead';
    if (r) { try { r.launch?.kill?.(); } catch {} finish(r, null, 'stopped'); }
    setState(state);
    return { how: r ? 'kill-own-turn' : 'none', partialText: r?.text || '' };
  }
  return { start, status, write, stop,
    sends: () => run?.saidId ? [{ saidId: run.saidId, status: run.replying ? 'replying' : run.started ? 'started' : 'sent' }] : [],
    interrupt: async () => ({ acked: false, reason: 'Codex exec has no acknowledged interrupt; op.stop kills only its current child' }),
    prepareForUpdate: async () => { const partial = !!run; const lastSaidId = run?.saidId; return { ...stop({ off: false }), partial, lastSaidId }; } };
}
module.exports = { createCodexHeld };
