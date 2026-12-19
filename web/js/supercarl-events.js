import { ownProposal, sourceTime, noticePolicy } from './supercarl-proposal.js';

// Only authenticated transport callers supply source metadata. Text cannot
// choose a recipient, assert consent, or turn collected output into a message.
export async function decisionFromFrame(frame, sessions = [], machine = '') {
  if (!frame || (frame.machine && frame.machine !== machine)) return null;
  const ev = frame.ev;
  if (frame.type !== 'claude.event' || ev?.kind !== 'done' || ev.soft || !frame.key) return null;
  const text = typeof ev.text === 'string' ? ev.text : typeof ev.error === 'string' ? ev.error : '';
  if (!text.trim()) return null;
  const session = sessions.find(s => s.key === frame.key);
  const origin = frame.origin === 'carl-reply' ? 'carl-reply' : 'collected-output';
  const supported = origin === 'carl-reply' || !!session;
  const proposal = ownProposal(text);
  const policy = noticePolicy(text, { failed: ev.ok === false, supported, action: proposal?.action, userRequested: ev.userRequested === true });
  let summary = text;
  if (policy.kind === 'failed' && !/In plain English:|PLAIN ENGLISH:/i.test(text)) {
    summary = ev.error || text.split(/(?<=[.!?])\s+|\n/).filter(line => /failed|failure|error|could not|unable to|expired|denied|disk.*full/i.test(line)).at(-1) || 'The run failed. View details for the captured output.';
  }
  const action = policy.kind === 'decision' ? proposal?.action : null;
  const requestId = typeof proposal?.requestId === 'string' && /^[\w.-]{1,120}$/.test(proposal.requestId) ? proposal.requestId : null;
  const version = Number.isSafeInteger(proposal?.version) && proposal.version > 0 ? proposal.version : 1;
  const at = sourceTime(ev.finishedAt ?? ev.ts ?? frame.at);
  const sourceId = String(ev.sourceId || frame.runId || ev.runId || '');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([machine, frame.key, sourceId, text])));
  const hash = [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, '0')).join('');
  const scope = JSON.stringify([machine, frame.key]);
  return {
    id: requestId ? `decision-${encodeURIComponent(scope)}-${requestId}` : `completion-${hash}`, version, machine,
    schema: 3, explicitRequest:!!requestId, sourceId, origin, eventAt: at, receivedAt: Date.now(),
    sessionId: frame.key, sessionName: origin === 'carl-reply' ? 'Carl' : session?.name || frame.key,
    project: String(session?.repo || '').split(/[\\/]/).filter(Boolean).pop() || 'Mothership',
    sourceText: text, dispatcher: supported && action ? 'desk' : null,
    coalesceKey: policy.routine ? JSON.stringify([scope, 'routine']) : !action ? JSON.stringify([scope, policy.kind, text.replace(/\b(?:age|last checked)[: ]+\d+\s*(?:seconds?|minutes?|hours?|days?|[smhd])\b/gi, '[age]').trim()]) : null,
    issueKey: action ? JSON.stringify([scope, requestId || '', requestId ? version : 1, action.toLowerCase().replace(/\s+/g, ' ').trim()]) : null,
    summary, proposedAction: action, ok: ev.ok === false ? false : undefined,
    ...policy, target: origin === 'carl-reply' ? 'desk' : 'card',
    whyNeeded: proposal?.why || '',
    chatUrl: origin === 'carl-reply' ? '#/talk' : session ? `#/sessions/${encodeURIComponent(frame.key)}` : null,
  };
}

const CARL_OFF_RE = /self-check|not running|is off|\(off\)|not started|dead|stopped|op\.start first/i;

/**
 * Lenny tapped "Yes, do it" (the chat card, the inbox pill or the popup).
 * The bridge's act routes it to the session that asked, as his own message.
 * Only CARL's own ask goes to CARL's desk. -> the store's receipt shape:
 * {ok, saidId, sent|queued|repeat, via} | {ok:false, unreachable|expired|stale, reason}
 */
export async function submitYes({ instruction, idempotencyKey, decision, req, device = 'desktop', sleep = (ms) => new Promise((res) => setTimeout(res, ms)) }) {
  const carls = decision.origin === 'carl-reply';
  const who = decision.sessionName || decision.sessionId || 'that session';
  // A request the bridge holds (the shared record): it routes the yes itself
  // and answers "already answered" if another device got there first.
  // 2026-10-23: a session's request this device drew from the chat before
  // (or without) binding the bridge's notice id is found on the bridge by
  // session + action, so the yes goes to THAT session as Lenny's own
  // message. It never falls back to CARL's desk; only CARL's own ask does.
  const ref = decision.serverId ? { noticeId: decision.serverId }
    : !carls ? { sessionKey: decision.sessionId, proposedAction: decision.proposedAction } : null;
  if (ref) {
    try {
      const act = () => req('supercarl.act', { ...ref, action: 'proceed', device }, 30000);
      let d = await act();
      // Another tap (the pill, another device) is sending it right now: read the outcome once.
      if (d && d.ok === false && d.status === 'busy') { await sleep(1500); d = await act(); }
      if (d && d.ok === false && (d.unreachable || (!decision.serverId && /not on this bridge/i.test(d.reason || '')))) {
        return { ok: false, unreachable: true, reason: d.unreachable ? d.reason : `couldn't reach ${who}: Workstation holds no open record of this request. Open it to answer` };
      }
      // Carl was off (the nightly restart leaves him so): bring him back once, then send the same yes. Only for his own ask.
      if (carls && d && d.ok === false && CARL_OFF_RE.test(d.reason || '')) {
        const st = await req('op.start', { resume: true }, 240000).catch((e) => ({ ok: false, reason: e.message }));
        if (st && st.ok === false && !/already/i.test(st.reason || '')) return { ok: false, reason: `Carl is off and didn't come back (${st.reason || 'no answer'}). Open Carl, bring him back, then tap Yes again` };
        d = await act();
        // A fresh start owes his self-check turn first; run it (fresh nonce), then wait for the gate to open.
        if (d && d.ok === false && /self-check/i.test(d.reason || '')) {
          const sc = await req('op.say', { selfCheck: true, clientMsgId: `check-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` }, 60000).catch((e) => ({ ok: false, reason: e.message }));
          if (sc && sc.ok === false) return { ok: false, reason: `Carl started but his self-check didn't run (${sc.reason || 'no answer'}). Open Carl to see why` };
          for (let i = 0; i < 36 && d && d.ok === false && /self-check/i.test(d.reason || ''); i++) {
            await sleep(5000);
            d = await act();
          }
        }
        if (d && d.ok === false && CARL_OFF_RE.test(d.reason || '')) return { ok: false, reason: 'Carl is still starting. Tap Yes again in a moment' };
      }
      if (d && d.ok && d.repeat) return { ok: true, repeat: true, answered: d.answered || null, saidId: `answered:${decision.serverId || decision.sessionId}` };
      if (d && d.ok && d.receipt) {
        const rc = d.receipt;
        return { ok: true, saidId: rc.saidId || `notice:${decision.serverId || decision.sessionId}`, sent: !rc.queued, queued: !!rc.queued, answered: d.answered || null, via: rc.via === 'carl' ? 'desk' : 'card' };
      }
      return { ok: false, expired: !!(d && d.expired), reason: (d && d.reason) || 'not sent' };
    } catch (e) { return { ok: false, reason: e.message }; }
  }
  // Only CARL's own ask reaches here (every other source went to the bridge above).
  if (!carls || decision.dispatcher !== 'desk') return { ok: false, stale: true, reason: 'Source unavailable or unsupported. View details; nothing was sent.' };
  const r = { ...(await req('op.say', { text: instruction, clientMsgId: idempotencyKey }, 40000)), via: 'desk' };
  if (r && r.ok === false && CARL_OFF_RE.test(r.reason || '')) {
    return { ...r, reason: 'CARL is not running. Open CARL, bring him back, then try again' };
  }
  return r;
}

/**
 * Lenny tapped Dismiss (or its Undo). The bridge keeps it, so every device
 * follows; nothing is sent to any session and it is never a yes.
 * action: 'dismiss' | 'undismiss'. -> {ok, notice?} | {ok:false, localOnly?, reason}
 */
export async function submitDismiss({ decision, action = 'dismiss', req, device = 'desktop' }) {
  const ref = decision.serverId ? { noticeId: decision.serverId }
    : decision.origin !== 'carl-reply' && decision.sessionId && decision.proposedAction ? { sessionKey: decision.sessionId, proposedAction: decision.proposedAction } : null;
  if (!ref) return { ok: false, localOnly: true, reason: 'Workstation holds no record of this request' };
  try {
    const d = await req('supercarl.act', { ...ref, action, device }, 20000);
    if (d && d.ok) return { ok: true, notice: d.notice || null };
    if (d && /not on this bridge/i.test(d.reason || '')) return { ok: false, localOnly: true, reason: 'Workstation holds no record of this request' };
    return { ok: false, busy: !!(d && d.status === 'busy'), reason: (d && d.reason) || 'no answer' };
  } catch (e) { return { ok: false, reason: e.message }; }
}

// Which surface tapped the button, for "Answered on your phone · 12:31 PM".
export function deviceLabel(win = typeof window !== 'undefined' ? window : null) {
  try { if (win && win.matchMedia && (win.matchMedia('(pointer: coarse)').matches || win.matchMedia('(max-width: 768px)').matches)) return 'phone'; } catch {}
  return 'desktop';
}

/**
 * Smart refresh (2026-10-15): the inbox re-reads the bridge's list — the one
 * truth every device shares — when Lenny taps refresh, opens the inbox, the
 * app comes back to the front, or the socket (re)connects. No polling timer:
 * every read has a trigger. Automatic triggers are folded (one read in flight,
 * at most one per `minGapMs`); a tap always reads.
 */
export function createInboxSync({ req, state, store, now = () => Date.now(), minGapMs = 3000 }) {
  let inflight = null;
  let lastAuto = 0;
  async function run() {
    const machine = state.machine;
    if (!machine) return { ok: false, reason: 'no machine' };
    try {
      const res = await req('supercarl.list', { limit: 100 }, 20000);
      if (state.machine !== machine) return { ok: false, reason: 'machine changed' };
      if (res && res.ok === true && Array.isArray(res.notices)) { store.applyServer(res, { machine, now: now() }); return { ok: true }; }
      const reason = (res && (res.reason || res.error)) || 'no answer';
      store.syncFailed(/unknown type/i.test(reason) ? 'this bridge predates shared answers (needs 1.9.87)' : /(?:SuperCARL|Carl) is off/i.test(reason) ? 'Carl is off on this bridge' : reason);
      return { ok: false, reason };
    } catch (e) {
      const reason = /unknown type/i.test(e.message) ? 'this bridge predates shared answers (needs 1.9.87)' : /not connected|disconnected/i.test(e.message) ? 'not connected to Workstation' : e.message;
      store.syncFailed(reason);
      return { ok: false, reason };
    }
  }
  function sync({ force = false } = {}) {
    if (inflight) return inflight;
    if (!force && now() - lastAuto < minGapMs) return Promise.resolve({ ok: false, reason: 'folded' });
    lastAuto = now();
    inflight = run().finally(() => { inflight = null; });
    return inflight;
  }
  return { sync };
}

export function connectSuperCarlInbox({ on, req, state, inbox, win = typeof window !== 'undefined' ? window : null, doc = typeof document !== 'undefined' ? document : null }) {
  // The bridge's record, shared by every device: refresh on real triggers only.
  const store = inbox.getStore ? inbox.getStore() : null;
  const syncer = store && store.applyServer ? createInboxSync({ req, state, store }) : null;
  const offs = [];
  if (syncer) {
    inbox.setRefresh && inbox.setRefresh((opts) => syncer.sync(opts));
    inbox.setMode && inbox.setMode((noticeId, mode) => req('supercarl.act', { noticeId, action: 'mode', mode }));
    inbox.setDismiss && inbox.setDismiss((decision, action) => {
      if (decision.machine && decision.machine !== state.machine) return Promise.resolve({ ok: false, reason: `Mothership is not connected to ${decision.machine} right now` });
      return submitDismiss({ decision, action, req, device: deviceLabel(win) });
    });
    // Every (re)connect, wake-up hello and machine switch ends in a snapshot.
    offs.push(on('snapshot', () => { syncer.sync(); }));
    // A live update from the bridge: an answer from another device lands at once.
    offs.push(on('supercarl.notice', (frame) => {
      if (frame.machine && frame.machine !== state.machine) return;
      store.applyServerNotice(frame.notice, { machine: state.machine });
    }));
    const back = () => { if (!doc || !doc.hidden) syncer.sync(); };
    if (doc) doc.addEventListener('visibilitychange', back);
    if (win) win.addEventListener('focus', back);
    offs.push(() => { if (doc) doc.removeEventListener('visibilitychange', back); if (win) win.removeEventListener('focus', back); });
    // A question can be answered from another surface while this tab remains
    // open and focused. Reconcile the small shared list without a model turn.
    const poll = setInterval(() => { if (!doc || !doc.hidden) syncer.sync(); }, 30000);
    offs.push(() => clearInterval(poll));
  }
  const ingest = async frame => {
    const machine = state.machine;
    const event = await decisionFromFrame(frame, state.sessions, machine);
    if (event && state.machine === machine) inbox.ingest(event);
  };
  const offDone = on('claude.event', frame => { ingest(frame).catch(() => {}); });
  const offCarl = on('op.event', frame => {
    if (frame.kind !== 'done' || !frame.text || frame.truncated || !frame.saidIds?.length) return;
    ingest({type:'claude.event',key:'operator:forever',machine:frame.machine,origin:'carl-reply',
      ev:{kind:'done',text:frame.text,sourceId:frame.saidIds[0],ts:frame.at,ok:frame.isError ? false : true}}).catch(() => {});
  });
  const offFleet = on('fleet.event', async frame => {
    if (frame.event !== 'Stop' || frame.replayed || !frame.sessionId || (frame.machine && frame.machine !== state.machine)) return;
    const machine = state.machine;
    try {
      const row = await req('fleet.peek', { sessionId: frame.sessionId, lines: 10 });
      if (state.machine !== machine || row.ok !== true || row.key) return;
      const exact = row.lastStop?.at === frame.at && !row.lastStop?.truncated;
      const source = exact ? row.lastStop : row.lastMessage;
      if (!source?.text) return;
      const event = await decisionFromFrame({type:'claude.event',key:frame.sessionId,machine,
        ev:{kind:'done',text:source.text,ts:source.at || source.ts,runId:exact ? frame.at : source.id,ok:source.ok}}, [], machine);
      if (event) {
        event.sessionName = row.name || frame.sessionId;
        event.dispatcher = null; event.chatUrl = null;
        // Collected native output is details only, never a native send path.
        event.interrupt = event.kind === 'failed';
        inbox.ingest(event);
      }
    } catch { /* A failed read does not invent an agent failure or request. */ }
  });
  return () => { offDone(); offCarl(); offFleet(); offs.forEach(f=>{try{f();}catch{}}); };
}
