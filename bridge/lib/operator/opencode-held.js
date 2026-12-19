'use strict';
// One own ACP child per turn. session/load replay is discarded before prompt;
// a live activity receipt is never described as a user-message echo.
const crypto = require('crypto');
const { CAPABILITIES } = require('./opencode-helm');
const CAP = 2 * 1024 * 1024;
function createOcHeld({ launchTurn, verifyTurn, onEvent = () => {}, onRelease = () => {}, now = Date.now } = {}) {
  let state = 'off', sessionId = null, model = null, lastInit = null, run = null, since = null;
  const emit = (name, p = {}) => onEvent(name, { ...p, helm: 'opencode', model, at: now() });
  const setState = s => { state = s; since = now(); emit('op.state', { state: s }); };
  function start(p) {
    if (!['off', 'dead'].includes(state)) return { ok: false, reason: 'OpenCode is already running' };
    model = p.model; sessionId = p.sessionId || null; lastInit = null; setState('idle');
    return { ok: true, sessionId };
  }
  // verifyTurn may wait briefly for the native record; the stopped path never
  // awaits, so Stop stays synchronous and a Stop during verification wins.
  async function finish(r, result, error, stopped = false) {
    if (r.finished) return; r.finished = true;
    let proof;
    if (!stopped && !error && !r.started) error = 'OpenCode returned without a live activity receipt';
    if (!stopped && !error && result?.stopReason === 'end_turn') {
      try { proof = await verifyTurn({ launch: r.launch, sessionId, text: r.text, tools: [...r.tools], toolsOverflow: r.toolsOverflow }); }
      catch { proof = { ok: false, failures: [{ check: 'evidence', detail: 'OpenCode turn could not be verified' }] }; }
      if (['off', 'dead'].includes(state)) { stopped = true; proof = undefined; }
      else if (!proof?.ok) error = proof?.failures?.map(f => `${f.check}: ${f.detail}`).join('; ') || 'OpenCode evidence missing';
    } else if (!stopped && !error) error = `OpenCode ended with ${result?.stopReason || 'no completion receipt'}`;
    r.answer?.({ sent: r.sent === true, error: r.sent ? undefined : error || 'OpenCode stopped before the prompt was written' });
    const current = run === r;
    if (current) run = null;
    r.launch?.rpc?.close(); try { r.launch?.kill?.(); } catch {}
    onRelease(r.launch);
    const ok = !stopped && !error && proof?.ok === true, ids = r.saidId ? [r.saidId] : [];
    emit('op.done', { resultId: `opencode:${sessionId || 'unstarted'}:${r.id}`, sessionId, saidIds: ok ? ids : [],
      failedSaidIds: !ok && !stopped ? ids : [], stoppedSaidIds: stopped ? ids : [],
      text: r.text, isError: !ok && !stopped, status: stopped ? 'stopped' : ok ? 'success' : 'error',
      errors: error ? [error] : [], terminalReason: error || null, costUsdTurn: proof?.native?.cost ?? null, turnMs: now() - r.sentAt,
      usage: result?._meta?.usage || null, proof, receiptBasis: 'opencode-agent-activity' });
    if (current && !['off', 'dead'].includes(state)) setState('idle');
  }
  function update(r, method, p) {
    if (r.finished || run !== r || !r.prompting || method !== 'session/update' || p.sessionId !== sessionId) return;
    if (!r.sent) { if (r.early.length < 200) r.early.push([method, p]); return; }
    const u = p.update || {};
    if (!['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(u.sessionUpdate)) return;
    if (!r.started) { r.started = true; emit('op.started', { saidId: r.saidId, sendId: r.id, threadId: sessionId, receiptBasis: 'opencode-agent-activity' }); }
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      if (!r.replying) { r.replying = true; emit('op.event', { kind: 'replying', saidId: r.saidId, sendId: r.id, threadId: sessionId, receiptBasis: 'opencode-agent-activity' }); }
      const delta = String(u.content.text || '').slice(0, Math.max(0, CAP - r.text.length)); r.text += delta;
      if (delta) emit('op.event', { kind: 'text', delta, saidId: r.saidId });
    } else if (u.sessionUpdate === 'tool_call') {
      const name = String(u.title || u._meta?.toolName || 'OpenCode tool').slice(0, 120);
      if (r.tools.length < 200) r.tools.push(name); else r.toolsOverflow = true;
      emit('op.event', { kind: 'tooluse', name, toolUseId: u.toolCallId, preview: '' });
    } else if (u.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(u.status)) {
      emit('op.event', { kind: 'toolresult', toolUseId: u.toolCallId, isError: u.status === 'failed', ms: null });
    }
  }
  async function write(saidId, text) {
    if (state !== 'idle' || run) return { sent: false, error: 'OpenCode is mid-turn; send after it finishes' };
    const r = { id: crypto.randomUUID(), saidId, sentAt: now(), text: '', sent: false, finished: false, launch: null, early: [], tools: [], toolsOverflow: false };
    run = r; setState('busy');
    let l;
    try { l = await launchTurn({ threadId: sessionId, model, onLaunch: child => { r.launch = child; }, onUpdate: (m, p) => update(r, m, p), onError: e => { if (r.prompting) finish(r, null, e); } }); }
    catch (e) { l = { ok: false, reason: e.message }; }
    if (r.finished || run !== r) { l?.rpc?.close(); try { l?.kill?.(); } catch {} return { sent: false, error: 'OpenCode launch was stopped' }; }
    if (!l?.ok || !l.session || !l.rpc) { finish(r, null, l?.reason || 'OpenCode session did not open'); return { sent: false, error: l?.reason || 'OpenCode session did not open' }; }
    r.launch = l; sessionId = l.session.sessionId;
    lastInit = { model: l.session.model, cliVersion: l.session.cliVersion, permissionMode: 'allow-configured',
      apiKeySource: 'none', mcp: [{ name: 'mothership', status: 'verified-before-prompt' }], tools: null };
    emit('op.event', { kind: 'init', ...lastInit, sessionId, capabilities: CAPABILITIES });
    return new Promise(resolve => {
      let answered = false; r.answer = value => { if (!answered) { answered = true; resolve(value); } };
      r.prompting = true;
      l.rpc.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, 30 * 60_000, () => {
        if (r.finished) return; r.sent = true;
        emit('op.sent', { saidId, id: r.id, sentAt: r.sentAt, ackMs: now() - r.sentAt });
        for (const [m, p] of r.early.splice(0)) update(r, m, p);
        r.answer({ sent: true, id: r.id, sentAt: r.sentAt, ackMs: now() - r.sentAt });
      }).then(v => finish(r, v, null), e => finish(r, null, e.message));
    });
  }
  function stop({ off = true } = {}) {
    const r = run; state = off ? 'off' : 'dead'; if (r) finish(r, null, null, true); setState(state);
    return { how: r ? 'kill-own-turn' : 'none', partialText: r?.text || '' };
  }
  return { start, write, stop,
    status: () => ({ state, sessionId, pid: run?.launch?.receipt?.childPid || null, since, lastInit, held: run ? 1 : 0, rateLimit: null }),
    sends: () => run?.saidId ? [{ saidId: run.saidId, status: run.replying ? 'replying' : run.started ? 'started' : 'sent' }] : [],
    interrupt: async () => ({ acked: false, reason: 'OpenCode interrupt is not proven; Stop ends only its current process' }),
    prepareForUpdate: async () => { const partial = !!run, lastSaidId = run?.saidId; return { ...stop({ off: false }), partial, lastSaidId }; },
  };
}
module.exports = { createOcHeld };
