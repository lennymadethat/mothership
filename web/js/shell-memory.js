// shell-memory.js — the numbers behind the chat shell's memory bar and helm chip (Agent Core slice 41, LK1).
//
// Pure and DOM-free (it runs in node tests): chat-shell.js paints what these return, on every agent desk, Fieldagent,
// CARL, the build sessions and the All agents cards, so the same reading reads the same everywhere.
//
// The bar is Fieldagent's memory bar (Lenny 2026-11-02 19:50Z: "the memory bar and wrap state as Fieldagent has them, on every
// agent and session"), filled against the REAL Agent Core line, never a made-up default:
//   - the line the host or the bridge reports for this conversation (bridge rollover.lineForSession, the agent host's
//     rollAt, Fieldagent's fill.rollAt) wins;
//   - with no report, a Claude helm's line is the agent definition's claude_tokens (500k, vault agent-core.md
//     "Memory" 1); any other helm's line is unknown until its host reports one (92% of a window only the host knows).
// Colour steps at 80 and 95 percent. At the line the bar never sits full and silent: the bridge and the host say
// "Wrapping up, about a minute" and then "Fresh session ... (part N)", and the bar shows those two states.

import { modelLabel } from './registry.js?v=1';

export const STEP_WARM = 80;
export const STEP_HOT = 95;
/** The words the bridge (rollover.js WRAPPING_STATUS) and the agent host say while the wrap runs. */
export const WRAPPING_WORDS = 'Wrapping up, about a minute';
const CLAUDE_LINE = 500000;

const finite = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const num = (n) => (n === null || n === undefined || n === '' ? NaN : Number(n));
export const kTokens = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));

const VENDOR_OF = { anthropic: 'anthropic', anthropiccredits: 'anthropic', claude: 'anthropic', codex: 'codex', openai: 'codex', gpt: 'codex', muse: 'muse', grok: 'grok', antigravity: 'antigravity', agy: 'antigravity', gemini: 'antigravity', opencode: 'opencode' };
const VENDOR_NAME = { anthropic: 'Claude', codex: 'GPT', muse: 'Muse', grok: 'Grok', antigravity: 'Gemini', opencode: 'OpenCode' };
/** A provider / helm / cli id -> the Agent Core vendor id ('' when unknown). */
export const vendorOf = (p) => VENDOR_OF[String(p || '').toLowerCase()] || '';
export const vendorName = (p) => VENDOR_NAME[vendorOf(p)] || (p ? String(p) : 'Unknown');

/**
 * The line this conversation wraps at.
 *   reported  the host's / bridge's own line for it (rollAt, renewAt, lineForSession().tokens)
 *   vendor    the helm answering now
 *   roster    the agent definition row (core-data ROSTER: line.claude_tokens)
 * -> { tokens, basis: 'reported' | 'core-claude' } or null (not known yet).
 */
export function coreLine({ reported, vendor, roster } = {}) {
  const r = num(reported);
  if (finite(r) && r > 0) return { tokens: r, basis: 'reported' };
  if (vendorOf(vendor) === 'anthropic' || (!vendor && roster && roster.helm && vendorOf(roster.helm.vendor) === 'anthropic')) {
    const t = Number(roster && roster.line && roster.line.claude_tokens) || CLAUDE_LINE;
    return { tokens: t, basis: 'core-claude' };
  }
  return null;
}

/**
 * The wrap state the conversation itself says, from its newest notes (agent host, Fieldagent's core-memory, the bridge):
 *   'Wrapping up, about a minute'                 -> wrapping
 *   'Fresh session for X (part N): ...'           -> fresh, part N (until the agent has answered twice since)
 *   'Wrapping up did not finish|start ...'        -> failed
 * rows: [{ role, text }] oldest first (system notes and replies). Returns { phase, part } or { phase: null }.
 */
export function wrapPhaseFromRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let replies = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i] || {};
    const text = String(r.text || '').trim();
    if (r.role === 'assistant' && r.channel !== 'report') { replies++; continue; }
    if (text.startsWith(WRAPPING_WORDS)) return replies ? { phase: null } : { phase: 'wrapping' };
    if (/^Wrapping up did not (finish|start)/.test(text)) return replies ? { phase: null } : { phase: 'failed' };
    const m = text.match(/^Fresh session for .+?\(part (\d+)\)/);
    if (m) return replies >= 2 ? { phase: null, part: Number(m[1]) } : { phase: 'fresh', part: Number(m[1]) };
  }
  return { phase: null };
}

/**
 * Everything the memory bar shows.
 *   tokens  how full the conversation is (null / missing = not read)
 *   line    the line it wraps at (coreLine().tokens; null = unknown)
 *   part    which part of the conversation this is (1 = never wrapped)
 *   phase   'wrapping' | 'fresh' | 'failed' | null
 *   pct     a percentage the meter already worked out against the line (build sessions: ctx.pct), used when
 *           tokens or line are missing; estimated = it is an estimate (shown with ~)
 * -> { step, pct, fill, label, title, part }
 *   step  'unknown' | 'ok' | 'warm' (>= 80%) | 'hot' (>= 95%) | 'wrapping' | 'fresh' | 'failed'
 *   fill  the bar's width in percent (never a dead full bar: at the line the step says what happens)
 */
export function memoryState({ tokens, line, part = 1, phase = null, pct: given = null, estimated = false } = {}) {
  const t = num(tokens);
  const l = num(line);
  const p = Math.max(1, Math.floor(Number(part) || 1));
  const haveLine = finite(l) && l > 0;
  const haveTokens = finite(t);
  const g = num(given);
  const exact = haveLine && haveTokens ? (t / l) * 100 : finite(g) ? g : null;   // the steps use the exact share
  const pct = exact === null ? null : Math.round(exact);
  const est = estimated ? '~' : '';
  const of = haveLine && haveTokens ? `${kTokens(t)} of ${kTokens(l)} tokens (the memory line)` : haveLine ? `the ${kTokens(l)} memory line` : 'its memory line';
  if (phase === 'wrapping') {
    return { step: 'wrapping', pct, fill: 100, part: p, label: 'Wrapping up', title: `${WRAPPING_WORDS}. The memory reached ${of}; auto-wrap is saving the session, then part ${p + 1} starts from the handover.` };
  }
  if (phase === 'failed') {
    return { step: 'failed', pct, fill: pct === null ? 0 : Math.min(100, pct), part: p, label: `Wrap failed · part ${p}`, title: `The wrap did not finish, so no new session was started. Still on part ${p}; nothing was dropped.` };
  }
  if (phase === 'fresh') {
    return { step: 'fresh', pct: pct === null ? 0 : pct, fill: pct === null ? 0 : Math.min(100, pct), part: p, label: `Fresh · part ${p}`, title: `A fresh session, part ${p}: the last one was wrapped with auto-wrap and this one started from its handover.${haveLine ? ` It wraps again at ${kTokens(l)}.` : ''}` };
  }
  if (pct === null) {
    return { step: 'unknown', pct: null, fill: 0, part: p, label: 'not read', title: haveLine ? `Not read yet. It wraps at ${kTokens(l)}.` : 'Not read yet: no meter has reported this conversation (not zero).' };
  }
  const step = exact >= STEP_HOT ? 'hot' : exact >= STEP_WARM ? 'warm' : 'ok';
  const shown = Math.min(100, pct);
  const label = `${est}${shown}%${p > 1 ? ` · part ${p}` : ''}`;
  const tail = pct >= 100 ? 'At the line: it wraps up with auto-wrap after this turn and starts fresh from the handover.' : 'At the line it wraps up with auto-wrap and starts fresh from the handover.';
  const holds = haveLine && haveTokens ? `Holds ${of}` : `${estimated ? 'About' : 'At'} ${shown}% of ${haveLine ? `the ${kTokens(l)} memory line` : 'its memory line'}`;
  return { step, pct, fill: shown, part: p, label, title: `${holds}${p > 1 ? ` (part ${p})` : ''}. ${tail}` };
}

/** The helm chip's words: vendor · model · effort, model names from the registry. */
export function helmText({ provider, vendor, model, effort } = {}) {
  const v = vendor || provider;
  if (!v && !model) return { text: 'Helm not read', vendor: '' };
  const name = model ? modelLabel(model).replace(/ \(alias\)$/, '') : '';
  return { text: [vendorName(v), name, effort].filter(Boolean).join(' · '), vendor: vendorOf(v) };
}
