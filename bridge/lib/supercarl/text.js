'use strict';
// SuperCARL text helpers (2026-10-15). Pure: no fs, no clock.
//
// A reply carries three things SuperCARL reads, all written by the session
// itself under the house rules in ~/.claude/CLAUDE.md:
//   - the plain-English block: "In plain English:" then a fenced prose block
//     (or the legacy in-block "PLAIN ENGLISH:" form) — the notification body;
//   - one ```supercarl-decision {"proposedAction","whyNeeded"} block — a yes
//     he can give with one tap;
//   - everything else (detail; never shown on a lock screen).
// Mirrors web/js/aloud-chat.js extractPlainEnglish and
// web/js/supercarl-events.js decision parsing; the bridge is the one place
// that sees every helm's final text, so it needs its own copy.

const FENCE_RE = /```([A-Za-z0-9_-]*)[^\n]*\n([\s\S]*?)```/g;
const DECISION_LANGS = new Set(['supercarl-decision', 'supercarl-action']);

/** Every fenced block: [{lang, body, start, end}]. */
function fences(text) {
  const out = [];
  const s = String(text == null ? '' : text);
  FENCE_RE.lastIndex = 0;
  let m;
  while ((m = FENCE_RE.exec(s))) out.push({ lang: m[1].toLowerCase(), body: m[2], start: m.index, end: m.index + m[0].length });
  return out;
}

/**
 * The reply's plain-English summary, or null. The LAST qualifying block wins
 * (a reply that quotes an earlier summary ends with its own). Accepts:
 *   In plain English:\n```\n<prose>\n```
 *   ```\nPLAIN ENGLISH: <prose>\n```           (legacy)
 */
function extractPlainEnglish(text) {
  const s = String(text == null ? '' : text);
  let found = null;
  for (const f of fences(s)) {
    if (DECISION_LANGS.has(f.lang)) continue;
    const before = s.slice(Math.max(0, f.start - 200), f.start);
    const labelled = /in plain english:?\s*$/i.test(before.trimEnd()) || /in plain english:?\s*$/i.test(before);
    const legacy = /^\s*plain english:?\s*/i.test(f.body);
    if (labelled || legacy) {
      const body = f.body.replace(/^\s*plain english:?\s*/i, '').trim();
      if (body) found = body;
    }
  }
  return found;
}

const COMMENT_RE = /<!--\s*supercarl-(?:decision|action)\s*(\{[\s\S]*?\})\s*-->/gi;
const oneLine = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');

function decisionFrom(body, at) {
  let j;
  try { j = JSON.parse(body); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const action = oneLine(j.proposedAction, 200);
  if (!action) return null;
  const d = {
    at,
    proposedAction: action,
    whyNeeded: oneLine(j.whyNeeded, 300),
    requestId: typeof j.requestId === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(j.requestId) ? j.requestId : null,
  };
  const topic = oneLine(j.topic, 60), lastTurn = oneLine(j.lastTurn, 240);
  if (topic) d.topic = topic;
  if (lastTurn) d.lastTurn = lastTurn;
  return d;
}

/**
 * supercarl-decision blocks with a non-empty proposedAction, in reply order.
 * Two forms: the fenced block and the same JSON in an HTML comment
 * (<!-- supercarl-decision {...} -->). Optional topic / lastTurn ride along.
 * Broken JSON is skipped, never guessed.
 */
function parseDecisions(text) {
  const s = String(text == null ? '' : text);
  const found = [];
  for (const f of fences(s)) {
    if (!DECISION_LANGS.has(f.lang)) continue;
    const d = decisionFrom(f.body, f.start);
    if (d) found.push(d);
  }
  COMMENT_RE.lastIndex = 0;
  let m;
  while ((m = COMMENT_RE.exec(s))) { const d = decisionFrom(m[1], m.index); if (d) found.push(d); }
  found.sort((x, y) => x.at - y.at);
  return found.map(({ at, ...rest }) => rest);
}

/** Text with every fenced block removed (decisions and summaries included). */
function stripFences(text) {
  return String(text == null ? '' : text).replace(FENCE_RE, ' ').replace(COMMENT_RE, ' ').replace(/in plain english:?/gi, ' ');
}

/** Lock-screen prose: no markdown, no paths, no URLs; whole sentences, ≤ max chars. */
function plainProse(text, max = 220) {
  let s = String(text == null ? '' : text)
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[A-Za-z]:\\[^\s,;)]+/g, '')
    .replace(/(^|\s)\/[\w.-]+(?:\/[\w.-]+)+/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length <= max) return s;
  const sentences = s.match(/[^.!?]+[.!?]+(\s|$)/g) || [];
  let out = '';
  for (const x of sentences) {
    if ((out + x).length > max) break;
    out += x;
  }
  out = out.trim();
  if (out.length >= 40) return out;
  return `${s.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
}

/** The 1-2 sentence body: the session's own plain-English block first, else the reply's prose. */
function summarize(text, max = 220) {
  const pe = extractPlainEnglish(text);
  if (pe) return plainProse(pe, max);
  return plainProse(stripFences(text), max);
}

// Routine output that never needs Lenny (Hub routines, heartbeats, cron
// checks). Matched against the summary AND the full text's opening.
const ROUTINE_RE = /\b(nothing (?:here |else )?(?:needs?|needed|to do|to report|changed|new)|nothing needed (?:changing|to change|doing)|no (?:changes?|action|decision|follow[- ]?up)s? (?:is |are |was |were )?(?:needed|required|necessary|made)|no new (?:items?|messages?|work|activity|tasks?)|all (?:clear|quiet|good)\b|unchanged\b|still (?:quiet|idle|waiting) (?:on|for) nothing|heartbeat|routine (?:check|update|run|sweep|pass)|no-?op\b|status: ok\b|HEARTBEAT_OK)/i;
function isRoutine(text) {
  const s = String(text == null ? '' : text);
  const head = plainProse(stripFences(s), 400);
  return ROUTINE_RE.test(summarize(s, 400)) || ROUTINE_RE.test(head);
}

// A reply that is waiting on Lenny without a structured block (a release on
// his yes, an approval). Open chat only — there is no action to tap.
const NEEDS_YOU_RE = /\b(waiting (?:on|for) (?:your|lenny'?s?) (?:yes|go|ok|okay|approval|word|sign-?off|decision)|needs? your (?:yes|ok|okay|approval|go|decision|sign-?off)|(?:ready|staged) (?:to|for) (?:ship|push|deploy|publish|merge|release)\b[^.]{0,60}\b(?:your|on your word|when you say)|awaiting your (?:approval|go|yes|ok)|(?:please )?approve (?:the )?(?:push|deploy|release|merge|publish))/i;
function needsYouText(text) {
  return NEEDS_YOU_RE.test(stripFences(text));
}

module.exports = { fences, extractPlainEnglish, parseDecisions, stripFences, plainProse, summarize, isRoutine, needsYouText, ROUTINE_RE, NEEDS_YOU_RE };
