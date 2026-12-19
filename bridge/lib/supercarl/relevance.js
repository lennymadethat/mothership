'use strict';
// SuperCARL relevance rules (2026-10-15, Lenny at the desk): a notice reaches
// his phone ONLY for a session he is working with that did something, or for
// something that needs him. Pure: every input is passed in, nothing is read.
//
//   NOTIFY  a decision he can tap yes on (supercarl-decision block)
//   NOTIFY  a session waiting on him (permission prompt / question dialog)
//   NOTIFY  a reply that says it is waiting on his yes (a release, a push)
//           from a session he works with
//   NOTIFY  a worker CARL spawned (a fleet:* card) finished or failed
//   NOTIFY  a session he messaged in the last `touchHours` failed
//   NOTIFY  long work finished while he was away (2026-10-16): the turn ran
//           `longRunMinutes`+, he has been silent `activeMinutes`+, the source
//           is in 'all' mode, and it is the first finish since he was last there
//   NOTIFY  CARL's report after a SuperCARL wake
//   DROP    routine sources (Agent Hub agents, cron/heartbeat/watch jobs,
//           the bridge's own helpers) unless they carry a decision
//   DROP    routine words ("nothing needed changing", "no action needed", …)
//   DROP    the same summary from the same source again within `repeatHours`
//   DROP    sessions he has not touched; muted sources; notices switched off
//   DROP    (2026-10-16, Lenny: "I'm in an active chat with Fieldagent, I don't need
//           CARL confirming every response") a finished turn or a "needs your
//           yes" reply from a conversation he messaged in the last
//           `activeMinutes`: the reply is already in the chat he is reading
//   DROP    a finished turn from a source in 'decisions' mode (the default for
//           every session he chats with; workers and CARL's wake reports are
//           'all'), a short turn, and a second finish in one quiet period
//   HOLD    quiet hours: everything but a decision stays in the inbox only;
//           a decision goes out silently

const { isRoutine, needsYouText } = require('./text');

const KINDS = new Set(['decision', 'waiting', 'needs-you', 'finished', 'failed', 'carl-report']);

// Sources that are automation, never a person's working session. Matched
// against the source's key, name and cwd.
const ROUTINE_SOURCE_RE = /(mothership-agents|^agents:|(^|[\s:/\\_-])(routine|routines|cron|heartbeat|scheduled?|watchdog|frontier-watch|stack-watch|recap|digest|sentinel|harvester-worker)([\s:/\\_-]|$))/i;
// Permission and question prompts need him; idle_prompt ("waiting for your
// input" after a minute) is the CLI's own nag and is noise.
const WAITING_NEEDS_YOU_RE = /^(permission_prompt|elicitation[_a-z]*)$/i;

function isRoutineSource(source = {}) {
  if (source.routine === true) return true;
  // A native session the bridge or agent-bridge runs headless is automation.
  if (source.type === 'native' && (source.owner === 'agent-bridge' || source.owner === 'bridge')) return true;
  return [source.id, source.key, source.name, source.cwd].some((v) => typeof v === 'string' && ROUTINE_SOURCE_RE.test(v));
}

function inQuietHours(settings, nowMs, tzOffsetMin = null) {
  const q = settings && settings.quietHours;
  if (!q || q.enabled !== true) return false;
  const d = new Date(nowMs);
  const mins = tzOffsetMin == null ? d.getHours() * 60 + d.getMinutes() : ((d.getUTCHours() * 60 + d.getUTCMinutes() - tzOffsetMin) % 1440 + 1440) % 1440;
  const start = (Number(q.start) % 24) * 60;
  const end = (Number(q.end) % 24) * 60;
  if (start === end) return false;
  return start < end ? (mins >= start && mins < end) : (mins >= start || mins < end);
}

/** 'all' | 'decisions' for this source: his per-source pick, else the default for its kind. */
function modeOf(settings, src = {}) {
  const m = (settings && settings.modes) || {};
  for (const k of [src.id, src.key, src.name ? `name:${String(src.name).trim().toLowerCase()}` : null]) {
    if (k && (m[k] === 'all' || m[k] === 'decisions')) return m[k];
  }
  if (src.worker === true || src.id === 'carl-wake') return 'all';
  return settings && settings.chatMode === 'all' ? 'all' : 'decisions';
}

function isMuted(settings, sourceId, nowMs) {
  const m = settings && settings.muted && settings.muted[sourceId];
  if (m == null || m === false) return false;
  if (m === true || m === 0) return true;
  return Number(m) > nowMs;
}

/**
 * decide(candidate, ctx) -> {notify, reason, deliver:'push'|'inbox'|'none', silent, priority}
 *  candidate: {kind, source:{type:'card'|'native'|'carl', id, name, cwd, owner, worker}, text, summary, waitingType}
 *  ctx: {settings, now, touchedAt (ms|null for this source), last ({hash, at}|null), summaryHash, tzOffsetMin,
 *        runSecs (how long this turn ran, null = unknown), lastFinishedAt (ms of the last finished notice from this source)}
 */
function decide(c, ctx) {
  const settings = ctx.settings || {};
  const now = ctx.now;
  const no = (reason) => ({ notify: false, reason, deliver: 'none', silent: false, priority: 'normal' });
  if (!c || !KINDS.has(c.kind)) return no('not a notice kind');
  const src = c.source || {};
  if (!src.id) return no('no source');
  if (settings.notify && settings.notify.enabled === false) return no('notices are switched off');
  if (isMuted(settings, src.id, now)) return no('this source is muted');

  const decision = c.kind === 'decision';
  if (!decision && isRoutineSource(src)) return no('routine source (automation, not a working session)');

  const touchMs = Math.max(1, Number(settings.touchHours) || 6) * 3600_000;
  const touched = ctx.touchedAt != null && now - ctx.touchedAt <= touchMs;
  const worker = src.worker === true;
  const working = touched || worker || c.kind === 'carl-report';
  const activeMs = Math.max(1, Number(settings.activeMinutes) || 10) * 60_000;
  const inConversation = ctx.touchedAt != null && now - ctx.touchedAt <= activeMs;
  const IN_CHAT = 'you are in this conversation (the reply is in the chat you are reading)';

  let priority = 'normal';
  if (decision) priority = 'high';
  else if (c.kind === 'waiting') {
    if (!WAITING_NEEDS_YOU_RE.test(String(c.waitingType || ''))) return no(`waiting type ${c.waitingType || 'unknown'} is not a request for you`);
    if (src.type === 'native' && src.owner !== 'lenny' && !touched) return no('waiting in a session you are not working with');
    priority = 'high';
  } else if (c.kind === 'needs-you' || (c.kind !== 'failed' && needsYouText(c.text))) {
    if (inConversation) return no(IN_CHAT);
    if (!working && src.owner !== 'lenny') return no('not a session you are working with');
    priority = 'high';
  } else {
    // CARL's wake report is the answer Lenny asked for: never dropped as routine.
    if (c.kind !== 'failed' && c.kind !== 'carl-report' && isRoutine(c.text)) return no('routine output (nothing needs you)');
    if (!working) return no('not a session you are working with');
    if (c.kind === 'finished') {
      if (inConversation) return no(IN_CHAT);
      if (modeOf(settings, src) === 'decisions') return no('only decisions and failures from this source');
      const longSecs = Math.max(0, Number(settings.longRunMinutes == null ? 3 : settings.longRunMinutes)) * 60;
      if (ctx.runSecs == null || !Number.isFinite(Number(ctx.runSecs))) return no('the turn length is unknown (only long work is worth a notice)');
      if (Number(ctx.runSecs) < longSecs) return no(`a short turn (${Math.round(Number(ctx.runSecs))} s)`);
      // One summary per quiet period: after a finished notice, the next one
      // waits until he has been back (a message) or an hour has passed.
      const lf = Number(ctx.lastFinishedAt) || 0;
      if (lf && lf > (Number(ctx.touchedAt) || 0) && now - lf < 3600_000) return no('already told you once while you were away');
    }
  }

  const repeatMs = Math.max(0, Number(settings.repeatHours == null ? 6 : settings.repeatHours)) * 3600_000;
  if (!decision && ctx.last && ctx.summaryHash && ctx.last.hash === ctx.summaryHash && now - ctx.last.at <= repeatMs) {
    return no('unchanged since the last notice from this source');
  }

  if (inQuietHours(settings, now, ctx.tzOffsetMin)) {
    if (decision || priority === 'high') return { notify: true, reason: 'quiet hours: delivered silently', deliver: 'push', silent: true, priority };
    return { notify: true, reason: 'quiet hours: kept in the inbox', deliver: 'inbox', silent: true, priority };
  }
  return { notify: true, reason: decision ? 'a decision for you' : priority === 'high' ? 'needs you' : worker ? 'a worker CARL spawned' : c.kind === 'carl-report' ? 'CARL\'s report' : 'a session you are working with', deliver: 'push', silent: false, priority };
}

module.exports = { decide, modeOf, isRoutineSource, inQuietHours, isMuted, ROUTINE_SOURCE_RE, WAITING_NEEDS_YOU_RE, KINDS };
