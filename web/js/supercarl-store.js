import { sourceTime } from './supercarl-proposal.js';
/**
 * SuperCARL Decision Store for Mothership Web Client
 */

export const DECISION_STATUS = {
  PENDING: 'pending',
  SUBMITTING: 'submitting',
  QUEUED: 'queued',
  SENT: 'sent',
  SAVED: 'saved',
  RESOLVED: 'resolved',
  DISMISSED: 'dismissed',
  STALE: 'stale',
  FAILED: 'failed',
  INFO: 'info',
  // 2026-10-15: shared across devices from the bridge's own record.
  ANSWERED: 'answered',   // a "Yes, do it" reached it (from any device, Telegram or the chat)
  EXPIRED: 'expired',     // its session is gone/ended, it carried on, or it is over 24 h old
  // 2026-10-24: Dismiss (not "Later"): off every device's waiting list, nothing
  // sent, never a yes. The bridge keeps it; the inbox's "dismissed" link undoes it.
  CLEARED: 'cleared'
};

// Statuses that still wait on Lenny ("Later" only hides the popup).
const OPEN = new Set(['pending', 'failed', 'dismissed', 'submitting']);

// One request = one source + one action (whitespace-folded, the 200 chars the bridge keeps).
export function normAction(a) { return String(a == null ? '' : a).replace(/\s+/g, ' ').trim().slice(0, 200); }
export function decisionKey(machine, sessionId, action) { return `${machine || ''}|${sessionId || ''}|${normAction(action)}`; }
function nameKey(machine, name, action) { return `${machine || ''}|name:${String(name || '').trim().toLowerCase()}|${normAction(action)}`; }

// What an inbox row IS. Only a 'decision' (an explicit, structured proposal)
// can pop up or be approved. A finished or failed reply is a quiet inbox row.
export const DECISION_KIND = { DECISION: 'decision', FINISHED: 'finished', FAILED: 'failed' };
export const STORAGE_KEY = 'ms_supercarl_inbox_v3';
const LEGACY_KEYS = ['ms_supercarl_inbox_v2', 'ms_supercarl_inbox_v1'];
const MAX_ITEMS = 40;

// Plain words for the popup: the reply's own "In plain English" block when it
// has one, otherwise its first sentences with the markdown stripped.
export function plainSummary(text, max = 220) {
  let t = String(text || '');
  const matches = [...t.matchAll(/(?:In plain English:?\s*```[^\n]*\n|```[^\n]*\n\s*PLAIN ENGLISH:\s*)([\s\S]*?)```/gi)];
  if (matches.length) t = matches.at(-1)[1];
  t = t.replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[*_#>|]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  t = t.replace(/(?:[A-Z]:[\\/]|\/Users\/|\/home\/)\S+/gi, '[source details]');
  t = (t.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) || [t]).slice(0, 3).join('').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return (stop > max * 0.5 ? cut.slice(0, stop + 1) : cut.replace(/\s+\S*$/, '') + '…');
}

export const EVENT_TRIGGERS = {
  NEEDS_DECISION: 'worker.needs_decision',
  COMPLETION_ACTION: 'worker.completion_action',
  TASK_RESOLVED: 'worker.task_resolved'
};

export function escHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isEligibleForProceed(item) {
  if (!item || typeof item !== 'object') return false;
  if (![DECISION_STATUS.PENDING, DECISION_STATUS.FAILED, DECISION_STATUS.DISMISSED].includes(item.status)) return false;
  if (item.kind !== DECISION_KIND.DECISION) return false;
  if (item.receiptAccepted || !item.machine) return false;
  // The bridge said it cannot reach that session as Lenny (a terminal, a gone chat): answer it there.
  if (item.unreachable) return false;
  if (!item.hasStructuredAction) return false;
  // The bridge holds this request and says it can still be approved (it routes
  // the yes itself: straight to the card that asked, or CARL's own ask to CARL;
  // never a relay through CARL).
  if (item.serverId && item.serverCanProceed === true) {
    return typeof item.proposedAction === 'string' && !!item.proposedAction.trim() && !!item.sessionId;
  }
  if (item.serverId && item.serverCanProceed === false) return false;
  if (item.dispatcher !== 'desk' || !item.chatUrl) return false;
  if (typeof item.proposedAction !== 'string' || !item.proposedAction.trim()) return false;
  if (!item.sessionId || typeof item.sessionId !== 'string') return false;
  return true;
}

export function formatProceedInstruction(item) {
  if (!item) return '';
  const action = (item.proposedAction || '').trim();
  const session = (item.sessionName || item.sessionId || '').trim();
  const reqId = item.id || 'unknown';
  const v = item.version || 1;
  // The ref is shortened for reading; the full id rides as the idempotency key.
  return `Yes, go ahead: ${action} (for ${session}) [machine:${item.machine}] [session:${item.sessionId}] [ref:${String(reqId)}:v${v}]`;
}

export function normalizeDecisionEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;

  if (raw.status === 'idle' && !raw.needsApproval && !raw.proposedAction) {
    return null;
  }

  const id = raw.id || raw.decisionId || (raw.sessionId ? `dec-${raw.sessionId}-${raw.version || 1}` : null);
  if (!id) return null;

  const version = Number(raw.version) || 1;
  const sessionId = raw.sessionId || raw.sessionKey || '';
  const sessionName = raw.sessionName || raw.name || sessionId;
  const project = raw.project || raw.appName || 'Mothership';

  const rawProposedAction = raw.proposedAction || (raw.proposal && raw.proposal.action) || null;
  const hasStructuredAction = typeof rawProposedAction === 'string' && rawProposedAction.trim().length > 0;

  const kind = raw.ok === false ? DECISION_KIND.FAILED : hasStructuredAction ? DECISION_KIND.DECISION
    : (raw.kind === DECISION_KIND.FAILED || raw.ok === false) ? DECISION_KIND.FAILED : DECISION_KIND.FINISHED;
  const title = raw.title || (kind === DECISION_KIND.DECISION ? `${sessionName} needs your OK` : kind === DECISION_KIND.FAILED ? `${sessionName} hit a problem` : `${sessionName} finished`);
  const summary = plainSummary(raw.summary || raw.resultSummary || raw.text || '') || (kind === DECISION_KIND.DECISION ? 'Waiting for your OK.' : 'No reply text.');
  const proposedAction = hasStructuredAction ? rawProposedAction.trim() : null;
  const whyNeeded = String(raw.whyNeeded || (raw.proposal && raw.proposal.whyNeeded) || '').trim();
  const target = raw.target === 'card' ? 'card' : 'desk';
  const chatUrl = raw.origin === 'carl-reply' && raw.chatUrl === '#/talk' ? '#/talk' : raw.chatUrl === `#/sessions/${encodeURIComponent(sessionId)}` ? raw.chatUrl : null;

  return {
    id,
    schema: 3, origin: raw.origin || 'collected-output', sourceId: raw.sourceId || '',
    eventAt: sourceTime(raw.eventAt), receivedAt: raw.receivedAt || Date.now(),
    interrupt: raw.interrupt === true, priority: raw.priority || 0,
    issueKey: raw.issueKey || null, explicitRequest: raw.explicitRequest === true,
    sourceText: String(raw.sourceText || raw.text || raw.summary || ''),
    count: 1,
    eventIds: [id],
    coalesceKey: raw.coalesceKey || null,
    dispatcher: raw.dispatcher === 'desk' && chatUrl ? 'desk' : null,
    version,
    sessionId,
    machine: raw.machine || '',
    sessionName,
    project,
    title,
    summary,
    proposedAction,
    whyNeeded,
    hasStructuredAction,
    kind,
    target,
    seen: false,
    status: kind === DECISION_KIND.FINISHED ? DECISION_STATUS.INFO : DECISION_STATUS.PENDING,
    idempotencyKey: `supercarl-act-${raw.machine || ''}-${sessionId}-${id}-v${version}`,
    chatUrl,
    createdAt: sourceTime(raw.eventAt) || Number(raw.createdAt) || 0,
    updatedAt: Date.now(),
    error: null
  };
}

export function createInboxStore({ storage = null, onUpdate = null } = {}) {
  let items = new Map();
  let activeIndex = 0;

  function loadFromStorage() {
    if (!storage) return;
    try {
      const raw = storage.getItem(STORAGE_KEY) || JSON.stringify(LEGACY_KEYS.flatMap(k => { try { return JSON.parse(storage.getItem(k) || '[]'); } catch { return []; } }));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          items.clear();
          for (const item of parsed) {
            if (item && item.id) {
              if (item.status === DECISION_STATUS.SUBMITTING) { item.status = DECISION_STATUS.FAILED; item.error = 'Previous submission outcome is unknown; retry uses the same request id.'; }
              if (item.schema !== 3) {
                item.schema = 3; item.eventAt = null; item.interrupt = false;
                item.origin = 'collected-output'; item.dispatcher = null; item.chatUrl = null;
                item.sourceText = item.sourceText || item.summary || 'Saved update.';
                item.summary = plainSummary(item.sourceText);
                item.status = item.receiptAccepted ? item.status : DECISION_STATUS.INFO;
                if (item.receiptAccepted && item.proposedAction && item.machine && item.sessionId && !item.issueKey) {
                  item.issueKey = JSON.stringify([JSON.stringify([item.machine,item.sessionId]), '', 1, item.proposedAction.toLowerCase().replace(/\s+/g,' ').trim()]);
                }
                if (!item.receiptAccepted) { item.kind = DECISION_KIND.FINISHED; item.hasStructuredAction = false; item.proposedAction = null; }
              }
              items.set(item.id, item);
            }
          }
        }
      }
    } catch (e) {}
  }

  function saveToStorage() {
    if (!storage) return;
    try {
      prune();
      const arr = Array.from(items.values());
      storage.setItem(STORAGE_KEY, JSON.stringify(arr));
    } catch (e) {}
  }

  // Keep the newest MAX_ITEMS. An open decision is never pruned.
  function prune() {
    if (items.size <= MAX_ITEMS) return;
    const drop = Array.from(items.values())
      .filter(it => it.kind !== DECISION_KIND.DECISION && it.status !== DECISION_STATUS.DISMISSED && it.status !== DECISION_STATUS.PENDING && it.status !== DECISION_STATUS.SUBMITTING)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, items.size - MAX_ITEMS);
    for (const it of drop) items.delete(it.id);
  }

  function isOpenDecision(it) { return it && it.kind === DECISION_KIND.DECISION && it.hasStructuredAction && !it.hidden && OPEN.has(it.status); }
  function findOpenTwin(item, except = null) {
    const k = decisionKey(item.machine, item.sessionId, item.proposedAction);
    const nk = nameKey(item.machine, item.sessionName, item.proposedAction);
    for (const it of items.values()) {
      if (it === except || !isOpenDecision(it)) continue;
      if (it.eventIds && it.eventIds.includes(item.id)) return it;
      if (decisionKey(it.machine, it.sessionId, it.proposedAction) === k) return it;
    }
    return null;
  }
  // Older builds kept every repeat as its own card: fold them into the oldest.
  function collapseDuplicates() {
    let changed = false;
    const list = Array.from(items.values()).filter(isOpenDecision).sort((a, b) => a.createdAt - b.createdAt);
    for (const it of list) {
      if (!items.has(it.id)) continue;
      const twin = findOpenTwin(it, it);
      if (twin && twin.createdAt <= it.createdAt) {
        twin.count = (twin.count || 1) + (it.count || 1);
        twin.eventIds = [...(twin.eventIds || [twin.id]), ...(it.eventIds || [it.id])].slice(-200);
        items.delete(it.id);
        changed = true;
      }
    }
    return changed;
  }

  loadFromStorage();
  collapseDuplicates();

  // When this device last read the bridge's truth: {at, ok, waiting, reason}.
  let lastSync = null;

  function notify() {
    saveToStorage();
    if (typeof onUpdate === 'function') {
      try { onUpdate(getSnapshot()); } catch (e) {}
    }
  }

  function ingestEvent(event) {
    if (!event) return null;

    if (event.type === EVENT_TRIGGERS.TASK_RESOLVED || event.action === 'resolved') {
      const id = event.id || event.decisionId;
      if (id && items.has(id)) {
        const item = items.get(id);
        item.status = DECISION_STATUS.RESOLVED;
        item.updatedAt = Date.now();
        notify();
        return item;
      }
    }

    const item = normalizeDecisionEvent(event);
    if (!item) return null;

    if(item.hasStructuredAction && !event.explicitRequest && !item.issueKey) {
      const twin=findOpenTwin(item);
      if(twin && twin.version===item.version && twin.whyNeeded===item.whyNeeded && !twin.eventIds?.includes(item.id)) {
        twin.count=(twin.count||1)+1;twin.eventIds=[...(twin.eventIds||[twin.id]),item.id];
        twin.latestSource={text:item.sourceText,eventAt:item.eventAt,sourceId:item.sourceId};notify();return twin;
      }
    }
    const approved = item.issueKey && [...items.values()].find(x => x.issueKey === item.issueKey && x.receiptAccepted);
    if (approved) {
      approved.latestSource = {text:item.sourceText,sourceId:item.sourceId,eventAt:item.eventAt};
      approved.updatedAt = Date.now();
      if (!approved.eventIds?.includes(item.id)) { approved.count = (approved.count || 1) + 1; approved.eventIds = [...(approved.eventIds || []), item.id]; }
      notify(); return approved;
    }
    // Repeated copies of one implicit request share a single consent gate.
    // Explicit request IDs/versions remain distinct and are never merged here.
    const repeated = item.issueKey && !event.explicitRequest && [...items.values()].find(x =>
      x.issueKey === item.issueKey && !x.explicitRequest && x.version === item.version &&
      x.whyNeeded === item.whyNeeded && !x.receiptAccepted && x.id !== item.id);
    if (repeated) {
      if (!repeated.eventIds?.includes(item.id)) {
        repeated.count = (repeated.count || 1) + 1;
        repeated.eventIds = [...(repeated.eventIds || [repeated.id]), item.id];
        // Keep the actionable source immutable. Latest captured output is
        // separately accessible, so a pending click never changes meaning.
        repeated.latestSource = {text:item.sourceText,eventAt:item.eventAt,sourceId:item.sourceId};
        notify();
      }
      return repeated;
    }
    const coalesced = !item.hasStructuredAction && item.coalesceKey && [...items.values()].find(x => x.coalesceKey === item.coalesceKey && !x.hasStructuredAction);
    if (coalesced && !coalesced.eventIds?.includes(item.id)) {
      const seenIds = [...(coalesced.eventIds || [coalesced.id]), item.id].slice(-200);
      const newer = !coalesced.eventAt || !item.eventAt || item.eventAt >= coalesced.eventAt;
      if (newer) Object.assign(coalesced, {summary:item.summary,sourceText:item.sourceText,eventAt:item.eventAt,receivedAt:item.receivedAt});
      Object.assign(coalesced, {updatedAt:Date.now(),count:(coalesced.count || 1)+1,eventIds:seenIds});
      notify(); return coalesced;
    }
    if (coalesced) return coalesced;
    const existing = items.get(item.id);
    if (existing) {
      if (item.version < existing.version) return existing;
      if (item.version === existing.version) {
        // Rendering saved history is quiet; a genuine completion may promote
        // the same still-pending request, but never a dismissed/accepted one.
        if (item.sourceText === existing.sourceText && item.interrupt && !existing.interrupt && existing.status === DECISION_STATUS.PENDING) { existing.interrupt = true; notify(); }
        return existing; // No action replacement under an existing approval key.
      }

      if (item.version > existing.version) {
        items.set(item.id, {
          ...item,
          status: item.status,
          updatedAt: Date.now()
        });
      } else {
        items.set(item.id, {
          ...item,
          status: existing.status,
          error: existing.error,
          updatedAt: Date.now()
        });
      }
    } else {
      items.set(item.id, item);
    }

    notify();
    return items.get(item.id);
  }

  function getPendingList() {
    return Array.from(items.values())
      .filter(item => item.interrupt && (item.kind === DECISION_KIND.DECISION || item.kind === DECISION_KIND.FAILED) && (item.status === DECISION_STATUS.PENDING || item.status === DECISION_STATUS.SUBMITTING || item.status === DECISION_STATUS.FAILED))
      .sort((a, b) => (b.priority || 0) - (a.priority || 0) || b.createdAt - a.createdAt);
  }

  function getActive() {
    const pending = getPendingList();
    if (!pending.length) return null;
    if (activeIndex >= pending.length) activeIndex = 0;
    return pending[activeIndex] || null;
  }

  function getSnapshot() {
    const pending = getPendingList();
    const active = getActive();
    const all = Array.from(items.values()).filter(it => !it.hidden).sort((a, b) => (b.priority || 0) - (a.priority || 0) || b.createdAt - a.createdAt);
    return {
      active,
      // Asks genuinely waiting on Lenny (put off with "Later" still counts).
      waitingCount: all.filter(it => isOpenDecision(it)).length,
      lastSync,
      pendingCount: pending.length,
      unseenCount: all.filter(it => !it.seen && (it.kind !== DECISION_KIND.DECISION || isOpenDecision(it))).length,
      allCount: all.length,
      items: all,
      activeIndex
    };
  }

  function stepNext() {
    const pending = getPendingList();
    if (pending.length <= 1) return;
    activeIndex = (activeIndex + 1) % pending.length;
    notify();
  }

  function stepPrev() {
    const pending = getPendingList();
    if (pending.length <= 1) return;
    activeIndex = (activeIndex - 1 + pending.length) % pending.length;
    notify();
  }

  function dismiss(id) {
    const item = items.get(id);
    if (!item) return false;
    item.status = DECISION_STATUS.DISMISSED;
    item.updatedAt = Date.now();
    notify();
    return true;
  }

  // Dismiss for good (the bridge is told by the inbox). Only an ask still waiting can be dismissed.
  function clear(id, { note = null } = {}) {
    const item = items.get(id);
    if (!item || item.status === DECISION_STATUS.SUBMITTING) return false;
    if (item.status !== DECISION_STATUS.CLEARED) {
      if (!OPEN.has(item.status)) return false;
      item.clearedFrom = item.status;
      item.status = DECISION_STATUS.CLEARED;
      item.clearedAt = Date.now();
    }
    item.seen = true;
    item.clearNote = note || null;
    item.updatedAt = Date.now();
    notify();
    return true;
  }

  function unclear(id) {
    const item = items.get(id);
    if (!item || item.status !== DECISION_STATUS.CLEARED) return false;
    item.status = item.clearedFrom === DECISION_STATUS.FAILED ? DECISION_STATUS.FAILED : DECISION_STATUS.PENDING;
    item.clearedAt = null; item.clearedFrom = null; item.clearNote = null; item.hidden = false;
    item.updatedAt = Date.now();
    notify();
    return true;
  }

  async function proceed(id, submitFn, expected = null) {
    const item = items.get(id);
    if (!item) return { ok: false, error: 'Request not found' };
    if (expected && (expected.version !== item.version || expected.proposedAction !== item.proposedAction || expected.sessionId !== item.sessionId || expected.machine !== item.machine)) return { ok: false, error: 'Stale proposal; reopen the current details.' };
    if (!isEligibleForProceed(item)) {
      return { ok: false, error: 'This notification is informational only and cannot be executed automatically' };
    }
    if (item.status === DECISION_STATUS.SUBMITTING) {
      return { ok: false, error: 'Submission already in progress' };
    }
    if (item.status === DECISION_STATUS.QUEUED || item.status === DECISION_STATUS.RESOLVED) {
      return { ok: false, error: 'Request already queued or resolved' };
    }

    item.status = DECISION_STATUS.SUBMITTING;
    item.error = null;
    item.updatedAt = Date.now();
    notify();

    const instruction = formatProceedInstruction(item);

    try {
      if (typeof submitFn !== 'function') {
        throw new Error('No submit handler provided');
      }

      const res = await submitFn({
        instruction,
        idempotencyKey: item.idempotencyKey,
        sessionId: item.sessionId,
        decisionId: item.id,
        version: item.version
      });

      // A receipt needs the bridge's own id for what it accepted: a desk saidId
      // or a card runId / queue id. A bare ok is not a receipt.
      const receiptId = res?.saidId;
      // Answered already (on another device, Telegram or in the chat): say so; nothing was re-sent.
      if (res?.ok === true && res.repeat && res.answered) {
        item.status = DECISION_STATUS.ANSWERED;
        item.answered = res.answered;
        item.receiptAccepted = true;
        item.error = null;
        item.updatedAt = Date.now();
        notify();
        return { ok: true, status: item.status, instruction, repeat: true };
      }
      // Nothing was sent anywhere: the session cannot be reached as him. It still waits on his answer, at the source.
      if (res?.ok === false && res.unreachable) {
        item.status = DECISION_STATUS.PENDING;
        item.unreachable = String(res.reason || "couldn't reach that session. Open it to answer");
        item.error = null;
        item.updatedAt = Date.now();
        notify();
        return { ok: false, error: item.unreachable, unreachable: true };
      }
      if (res?.ok === false && res.expired) {
        item.status = DECISION_STATUS.EXPIRED;
        item.error = String(res.reason || 'expired').replace(/^expired:\s*/i, '');
        item.updatedAt = Date.now();
        notify();
        return { ok: false, error: item.error };
      }
      if (res?.ok === true && receiptId && (res.queued || res.sent || res.repeat)) {
        item.status = res.queued ? DECISION_STATUS.QUEUED : res.sent ? DECISION_STATUS.SENT : DECISION_STATUS.SAVED;
        item.receiptAccepted = true;
        item.approvedSource = {sourceText:item.sourceText,sourceId:item.sourceId,eventAt:item.eventAt,action:item.proposedAction,version:item.version};
        item.saidId = receiptId;
        if (res.via === 'card' || res.via === 'desk') item.via = res.via;
        item.updatedAt = Date.now();
        notify();
        return { ok: true, status: item.status, instruction };
      } else {
        item.status = res?.stale ? DECISION_STATUS.STALE : DECISION_STATUS.FAILED;
        item.error = (res && res.reason) || 'Submission rejected by bridge';
        item.updatedAt = Date.now();
        notify();
        return { ok: false, error: item.error };
      }
    } catch (err) {
      item.status = DECISION_STATUS.FAILED;
      item.error = err.message || 'Submission failed';
      item.updatedAt = Date.now();
      notify();
      return { ok: false, error: item.error };
    }
  }

  function markAllSeen() {
    let changed = false;
    for (const it of items.values()) if (!it.seen) { it.seen = true; changed = true; }
    if (changed) notify();
  }

  function clearFinished() {
    for (const it of items.values()) if (it.kind !== DECISION_KIND.DECISION || [DECISION_STATUS.SENT, DECISION_STATUS.QUEUED, DECISION_STATUS.SAVED, DECISION_STATUS.RESOLVED, DECISION_STATUS.STALE, DECISION_STATUS.ANSWERED, DECISION_STATUS.EXPIRED].includes(it.status)) {
      it.hidden = true;
      if (it.kind !== DECISION_KIND.DECISION) it.status = DECISION_STATUS.DISMISSED;
    }
    notify();
  }

  function resolve(id) {
    const item = items.get(id);
    if (!item) return false;
    item.status = DECISION_STATUS.RESOLVED;
    item.updatedAt = Date.now();
    notify();
    return true;
  }

  function markStale(id, reason = 'Superseded') {
    const item = items.get(id);
    if (!item) return false;
    item.status = DECISION_STATUS.STALE;
    item.error = reason;
    item.updatedAt = Date.now();
    notify();
    return true;
  }

  function syncFromStorage() {
    loadFromStorage();
    collapseDuplicates();
    if (typeof onUpdate === 'function') onUpdate(getSnapshot());
  }

  /* ---- The bridge's record is the truth every device shares (2026-10-15) ---- */

  // Copy one bridge notice's state onto a local card. Returns true if it changed.
  function adopt(it, n) {
    const before = JSON.stringify([it.status, it.answered, it.error, it.count, it.serverId, it.serverCanProceed, it.serverMode, it.spoken, it.hasAudio, it.unreachable]);
    it.serverId = n.id;
    // 2026-10-20: the spoken summary the bridge wrote for the audio pill (the words; the mp3 is fetched on play).
    if (n.spoken && typeof n.spoken === 'object') it.spoken = n.spoken;
    it.hasAudio = n.audio === true;
    it.serverCanProceed = n.canProceed === true;
    // The bridge can route it now (e.g. the terminal became a card): the earlier "couldn't reach" no longer holds.
    if (it.serverCanProceed && it.unreachable) delete it.unreachable;
    // 2026-10-16: this source's notice mode ('all' | 'decisions'), switchable from the inbox.
    if (n.mode === 'all' || n.mode === 'decisions') { it.serverMode = n.mode; it.serverModeKey = n.modeKey || null; }
    it.count = Math.max(it.count || 1, Number(n.count) || 1);
    if (n.status === 'proceeded') {
      it.status = DECISION_STATUS.ANSWERED;
      it.answered = n.answered || (n.receipt ? { at: n.receipt.at, by: null } : { at: null, by: null });
      it.receiptAccepted = true;
      it.error = null;
    } else if (n.status === 'expired') {
      it.status = DECISION_STATUS.EXPIRED;
      it.error = (n.expired && n.expired.reason) || 'no longer waiting';
    } else if (n.status === 'answered') {
      // 2026-10-24: he answered it in the session itself (his own words); the bridge sent nothing.
      it.status = DECISION_STATUS.ANSWERED;
      it.answered = n.answered || { at: null, by: null, there: true };
      it.receiptAccepted = true;
      it.error = null;
    } else if (n.status === 'dismissed') {
      // The bridge's dismissal (any device, Telegram) is the real thing: off the waiting list, no Yes.
      if (it.status !== DECISION_STATUS.CLEARED) { it.clearedFrom = it.status; it.status = DECISION_STATUS.CLEARED; }
      it.clearedAt = Number(n.dismissed && n.dismissed.at) || it.clearedAt || Date.now();
      it.clearNote = null;
      it.seen = true;
    } else if (n.status === 'pending') {
      // The bridge says it is still waiting: a card this device had written
      // off (expired by an older sync, or dismissed then undone elsewhere) comes back. Sending/Later/sent stay.
      if (it.status === DECISION_STATUS.EXPIRED || it.status === DECISION_STATUS.STALE || it.status === DECISION_STATUS.ANSWERED || it.status === DECISION_STATUS.CLEARED) { it.status = DECISION_STATUS.PENDING; it.error = null; it.receiptAccepted = false; it.answered = null; it.hidden = false; it.clearedAt = null; it.clearedFrom = null; it.clearNote = null; }
    }
    const changed = before !== JSON.stringify([it.status, it.answered, it.error, it.count, it.serverId, it.serverCanProceed, it.serverMode, it.spoken, it.hasAudio, it.unreachable]);
    if (changed) it.updatedAt = Date.now();
    return changed;
  }

  function matchLocal(n, machine) {
    if (!n || n.kind !== 'decision' || !n.action || !n.source) return null;
    const sid = n.source.key || n.source.id;
    const k = decisionKey(machine, sid, n.action.proposedAction);
    const k2 = decisionKey(machine, n.source.id, n.action.proposedAction);
    const nk = nameKey(machine, n.source.name, n.action.proposedAction);
    let best = null;
    for (const it of items.values()) {
      if (it.kind !== DECISION_KIND.DECISION || !it.hasStructuredAction || it.machine !== machine) continue;
      if (it.serverId && it.serverId !== n.id) continue;
      const ik = decisionKey(it.machine, it.sessionId, it.proposedAction);
      if (it.serverId === n.id || ik === k || ik === k2) {
        if (it.serverId === n.id) return it;
        if (!best || (isOpenDecision(it) && !isOpenDecision(best))) best = it;
      }
    }
    return best;
  }

  function itemFromNotice(n, machine) {
    const sid = n.source.key || n.source.id;
    const card = n.source.type === 'card';
    // A native source is one of Lenny's own terminal Claude Code sessions —
    // tracked by the same fleet session list as a card, so its chat opens
    // the same way. Only "who answers Yes" (dispatcher/target, below) still
    // tells a terminal session apart from a card: Yes cannot be sent into a
    // terminal as him, so the bridge offers no Yes for it (canProceed false).
    const openableSession = card || n.source.type === 'native';
    return {
      id: `srv-${n.id}`, schema: 3, sourceText: n.summary || '', count: Number(n.count) || 1, eventIds: [`srv-${n.id}`], coalesceKey: null,
      dispatcher: card ? 'desk' : null, version: 1, sessionId: sid, machine, sessionName: n.source.name || sid, project: 'Mothership',
      title: `${n.source.name || sid} needs your OK`, summary: n.summary || 'Waiting for your OK.',
      proposedAction: n.action.proposedAction, whyNeeded: n.action.whyNeeded || '', hasStructuredAction: true,
      kind: DECISION_KIND.DECISION, target: card ? 'card' : 'desk', seen: false, status: DECISION_STATUS.PENDING,
      idempotencyKey: `supercarl-act-${machine}-${sid}-srv-${n.id}-v1`,
      chatUrl: openableSession ? `#/sessions/${encodeURIComponent(sid)}` : (n.source.type === 'carl' ? '#/talk' : null),
      createdAt: Number(n.at) || Date.now(), updatedAt: Date.now(), error: null,
      serverId: n.id, serverCanProceed: n.canProceed === true, spoken: n.spoken && typeof n.spoken === 'object' ? n.spoken : null, hasAudio: n.audio === true, eventAt: Number(n.at)||null, interrupt:n.canProceed===true, origin:n.source.type==='carl'?'carl-reply':'collected-output', sourceId:sid,
    };
  }

  /**
   * A full read of the bridge's list (the refresh). Every local card is set to
   * what the bridge knows; an open ask the bridge holds but this device never
   * saw is added; an open card the bridge has no record of (older than a
   * couple of minutes, so a frame still in flight is not caught) is Expired.
   */
  function applyServer(res, { machine, now = Date.now(), graceMs = 120_000 } = {}) {
    if (!res || res.ok !== true || !Array.isArray(res.notices)) return false;
    const seen = new Set();
    for (const n of res.notices) {
      if (n.kind !== 'decision' || !n.action || !n.source) continue;
      const it = matchLocal(n, machine);
      if (it) { seen.add(it.id); adopt(it, n); continue; }
      if (n.status === 'pending') { const fresh = itemFromNotice(n, machine); items.set(fresh.id, fresh); seen.add(fresh.id); }
      else if (n.status === 'dismissed' && n.kind === 'decision') { const fresh = itemFromNotice(n, machine); adopt(fresh, n); items.set(fresh.id, fresh); seen.add(fresh.id); }
    }
    for (const it of items.values()) {
      if (seen.has(it.id) || it.machine !== machine || !isOpenDecision(it) || it.status === DECISION_STATUS.SUBMITTING) continue;
      if (now - (it.createdAt || 0) < graceMs) continue;
      it.status = DECISION_STATUS.EXPIRED;
      it.error = 'Workstation has no open record of this request (it may be from before answers were shared)';
      it.updatedAt = Date.now();
    }
    collapseDuplicates();
    lastSync = { at: now, ok: true, waiting: Number.isFinite(res.waiting) ? res.waiting : null, reason: null };
    notify();
    return true;
  }

  /** One live update frame from the bridge (supercarl.notice). */
  function applyServerNotice(n, { machine } = {}) {
    if (!n || n.kind !== 'decision' || !n.action || !n.source) return false;
    const it = matchLocal(n, machine);
    if (it) { if (adopt(it, n)) notify(); return true; }
    if (n.status === 'pending') { const fresh = itemFromNotice(n, machine); items.set(fresh.id, fresh); notify(); return true; }
    return false;
  }

  /** A refresh that could not reach the bridge: say so, change nothing. */
  function syncFailed(reason) {
    lastSync = { at: lastSync && lastSync.ok ? lastSync.at : null, ok: false, waiting: null, reason: String(reason || 'not reachable'), triedAt: Date.now() };
    if (typeof onUpdate === 'function') { try { onUpdate(getSnapshot()); } catch {} }
  }

  return {
    ingestEvent,
    getActive,
    getPendingList,
    getSnapshot,
    stepNext,
    stepPrev,
    dismiss,
    clear,
    unclear,
    proceed,
    resolve,
    markStale,
    markAllSeen,
    clearFinished,
    syncFromStorage,
    applyServer,
    applyServerNotice,
    syncFailed
  };
}
