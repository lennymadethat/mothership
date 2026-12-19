import { bindComposerDraft } from './composer-draft.js?v=2';
// CARL's desk — the conversation with the held agent (slice 4.4), on its own
// page since 2026-10-09 (Lenny, from a phone recording: "Chat ui sucks. Cant
// find carls chats. When I start a new one it disappears after - ugly and
// blocky. Need a new page to chat with Carl off the summary page ... The
// forever chat."). The page is views/talk.js at #/talk; this module is shared.
//
// What lives here:
//   - mountDesk(root, subs): the whole conversation — the thread, the four
//     receipts per message, streaming, the stamp, the composer, start on the
//     first message, the self-check wait, the gate sentences, the rules sheet,
//     his details sheet, Stop / Send / Send now, the old-bridge degrade and
//     "Bring him back". MOVED out of operator.js (its mountDesk): what it
//     sends and how it reads the op.event frames are unchanged; only the
//     layout changed. Nothing collapses any more: every reply is drawn whole,
//     his last exchange stays at the bottom, older ones come in with Earlier.
//   - watchCarl(fn): a light reader of his state word (op.status once, then
//     the op.event state frames) and his last line (op.desk {tail:N}, or the
//     reply this app last saw). Reading costs no turn. It feeds the strip
//     chip on #/operator and the pinned row on the Sessions page.
//   - DESK_NAME, CARL_MARK, CARL_TAB_ICO: the name and the mark, one place.
//
// Every receipt on the page is a frame or a reply that arrived — Sent
// (op.sent / the op.say reply's ackMs), He has it (op.hasit), Replying (kind
// replying), Done (op.done with this saidId in saidIds). A held send
// ('pending-hold', 'hold', or a done that lists it in heldSaidIds) reads
// "still with him", never a check; a weak echo (matched by order) never makes
// a Done. Asking costs a turn; the board costs none. The only $ figure is the
// bridge's own costUsdTurn, labelled API-equivalent, subscription, not billed.
//
// op.desk pages only by its own two knobs: sinceTs is a lower bound and tail
// is "the last N rows" (bridge/lib/operator/said.js read()), so there is no
// cursor for "the rows before this one". Earlier asks a tail 40 rows longer
// each time and keeps only the rows older than the first one already drawn;
// it stops at the start of the record, or where the bridge's 800 KB cap
// (brain.js capTurns: oldest rows dropped first, `truncated`) ends what one
// read can carry.
import { S, req, on, esc, md } from './app.js';
import { getInstance } from './aloud-dock.js?v=5';
import { metaHtml as detailsHtml, setMeta, metaBits, yesEcho, YES_WORDS, summariesOn, foldReply, liftPlainEnglish } from './chat-look.js?v=8';
import { createMediaDraft, IC as SHELL_IC } from './chat-shell.js?v=7';
import { enrich } from './chat-rich.js?v=3';
import { mountModesBar } from './chat-modes.js?v=1';
import { offerQuickReplies, openQuickReplyPicker } from './chat-quick.js?v=1';
import { openRecallSheet } from './chat-recall.js?v=1';
import {mountSharedLadder} from './shared-ladders.js?v=3';
import { createEnergyOrb } from './carl-energy-orb.js?v=1';   // (metaHtml is the composer's own meta line below)

/* ------------------------------------------------------------ the mark -- */

// One name constant (Lenny, 2026-10-07): the agent is CARL; no rename UI.
export const DESK_NAME = 'Carl';
// CARL's mark: the brand's ring / core / arc, opened into a C so it is never
// taken for The Watcher's eye.
export const CARL_MARK = '<svg class="wt-cm" viewBox="0 0 100 100" aria-hidden="true"><circle class="h" cx="50" cy="50" r="47"/><path class="r" d="M76.9 23.1A38 38 0 1 0 76.9 76.9"/><circle class="a" cx="50" cy="50" r="38" stroke-dasharray="44 195"/><circle class="c" cx="50" cy="50" r="12"/></svg>';

// The bottom bar's first tab (Lenny, 2026-10-08: "this guy Carl, the blue orb,
// as the icon at the bottom of the screen"): CARL's mark at 24px with its own
// class, so no state rule ever touches it and the ring and core read at the
// bar's size. Its styles ride in with this module (app.js imports it at boot).
export const CARL_TAB_ICO = CARL_MARK.replace('class="wt-cm"', 'class="carl-tab-ico" width="24" height="24"');
const TAB_CSS = `
#tabbar button .ico.carl { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 26px; margin: -3px 0 -1px; }
.carl-tab-ico { display: block; width: 24px; height: 24px; overflow: visible; opacity: .82; transition: opacity .18s, filter .18s; }
.carl-tab-ico .h { fill: none; stroke: #8CC8FF; stroke-width: 4; opacity: .3; }
.carl-tab-ico .r { fill: none; stroke: #8CC8FF; stroke-width: 11; stroke-linecap: round; }
.carl-tab-ico .a { display: none; }
.carl-tab-ico .c { fill: #8CC8FF; }
#tabbar button.active .carl-tab-ico { opacity: 1; filter: drop-shadow(0 0 6px rgba(140,200,255,.6)); }
#tabbar.is-desktop-full button .ico.carl { width: 26px; height: 22px; }
#tabbar.is-desktop-full .carl-tab-ico { width: 22px; height: 22px; }
#tabbar button .ico .badge.carl-amb { background: #FFB547; color: #1B1204; }
#tabbar button .ico .badge.carl-blue { background: #8CC8FF; color: #06101F; }
#tabbar button .ico .badge.carl-green { background: #57D9A3; color: #04140C; }
`;
(() => {
  try {
    if (typeof document === 'undefined' || document.getElementById('carl-tab-css')) return;
    const s = document.createElement('style');
    s.id = 'carl-tab-css';
    s.textContent = TAB_CSS;
    document.head.appendChild(s);
  } catch { /* no document: nothing to style */ }
})();

// A per-device choice between the ring-opened "C" mark and the blue orb
// (Lenny, 2026-10-21: "Lenny wants the blue orb INSTEAD of the blue 'C' mark"),
// read wherever CARL's mark is drawn. A plain custom event tells every open
// copy (the chat header here, the top-bar inbox icon in supercarl-inbox.js) to
// repaint without a reload.
export const ICON_KEY = 'ms_carl_icon';
export function carlIconMode() {
  try { return localStorage.getItem(ICON_KEY) === 'orb' ? 'orb' : 'mark'; } catch { return 'mark'; }
}
export function setCarlIconMode(mode) {
  const m = mode === 'orb' ? 'orb' : 'mark';
  try { localStorage.setItem(ICON_KEY, m); } catch { /* private window */ }
  try { document.dispatchEvent(new CustomEvent('carl:icon', { detail: { mode: m } })); } catch { /* no document */ }
  return m;
}
// The orb: a glowing sphere, same viewBox and `.wt-cm` sizing/state hooks as
// the mark, so it drops in anywhere the mark does and inherits its colour
// rules (ready/replying/gate/died/off below) for free.
export function orbMarkHtml() {
  return '<svg class="wt-cm wt-cm-orb" viewBox="0 0 100 100" aria-hidden="true"><circle class="ogo" cx="50" cy="50" r="46"/><circle class="oglow" cx="36" cy="34" r="27"/></svg>';
}
export function markFor(mode = carlIconMode()) { return mode === 'orb' ? orbMarkHtml() : CARL_MARK; }

/* Two faces, loaded like Inter/Outfit (Google Fonts, never cached by the SW,
   which skips cross-origin): Sora for display, Instrument Sans for text. The
   same link operator.js loads (one id), so a page change never loads twice. */
const FONTS = 'https://fonts.googleapis.com/css2?family=Instrument+Sans:ital,wght@0,400;0,500;0,600;1,400&family=Sora:wght@400;500;600&display=swap';
const injectFonts = () => {
  if (document.getElementById('wt-fonts')) return;
  const l = document.createElement('link');
  l.id = 'wt-fonts'; l.rel = 'stylesheet'; l.href = FONTS;
  document.head.appendChild(l);
};

/* The mark's states (the strip chip on #/operator, the chat's header and each
   reply, the Sessions row) and the Sessions row itself. Unscoped, with token
   fallbacks, so it reads the same wherever it sits. Ready breathes, Replying
   spins 1.6 s, Step 2.4 s, Starting ink2 hollow, Off ink3 hollow, Offline
   dashed, Gate amber, No acknowledgement amber with a pulsing core, Died red
   and spinning. A finished reply's mark (done) rests: it never animates. */
const CARL_CSS = `
.wt-cm { flex: none; width: 24px; height: 24px; overflow: visible; --mc: var(--sky, #8CC8FF); }
.wt-cm * { transform-box: view-box; transform-origin: 50% 50%; }
.wt-cm .h { fill: none; stroke: var(--mc); stroke-width: 2.5; opacity: .18; }
.wt-cm .r { fill: none; stroke: var(--mc); stroke-width: 8; stroke-linecap: round; opacity: .92; }
.wt-cm .a { fill: none; stroke: var(--mc); stroke-width: 8; stroke-linecap: round; opacity: 0; }
.wt-cm .c { fill: var(--mc); stroke: var(--mc); stroke-width: 6; }
/* The mark changes state with motion only once the view is live: a load paints its first state at rest. */
.ck-live .wt-cm .r { transition: opacity .48s cubic-bezier(.22,1,.36,1); }
.ck-live .wt-cm .c { transition: transform .48s cubic-bezier(.22,1,.36,1); }
[data-cs=notstarted] .wt-cm { --mc: var(--ink3, #7A8AA5); }
[data-cs=notstarted] .wt-cm .h { opacity: 0; }
[data-cs=notstarted] .wt-cm .r { opacity: .6; }
[data-cs=notstarted] .wt-cm .c { fill: none; transform: scale(.62); }
[data-cs=ready] .wt-cm .h { animation: ckBreathe 4.8s cubic-bezier(.65,0,.35,1) infinite; }
[data-cs=replying] .wt-cm .r, [data-cs=step] .wt-cm .r, [data-cs=starting] .wt-cm .r, [data-cs=checking] .wt-cm .r, [data-cs=died] .wt-cm .r { opacity: .3; }
[data-cs=replying] .wt-cm .a, [data-cs=step] .wt-cm .a, [data-cs=starting] .wt-cm .a, [data-cs=checking] .wt-cm .a, [data-cs=died] .wt-cm .a { opacity: 1; animation: ckSpin 1.6s linear infinite; }
[data-cs=step] .wt-cm .a { animation-duration: 2.4s; }
[data-cs=off] .wt-cm, [data-cs=offline] .wt-cm, [data-cs=old] .wt-cm { --mc: var(--ink3, #7A8AA5); }
[data-cs=starting] .wt-cm { --mc: var(--ink2, #AAB7CD); }
[data-cs=switching] .wt-cm { --mc: var(--amb, #FFB547); }
[data-cs=switching] .wt-cm .a { opacity: 1; animation: ckSpin 1.6s linear infinite; }
[data-cs=gate] .wt-cm, [data-cs=noack] .wt-cm { --mc: var(--amb, #FFB547); }
[data-cs=died] .wt-cm { --mc: var(--rd, #FF5A5F); }
[data-cs=off] .wt-cm .c, [data-cs=offline] .wt-cm .c, [data-cs=old] .wt-cm .c, [data-cs=starting] .wt-cm .c, [data-cs=gate] .wt-cm .c, [data-cs=died] .wt-cm .c { fill: none; transform: scale(.62); }
[data-cs=off] .wt-cm .h, [data-cs=offline] .wt-cm .h, [data-cs=old] .wt-cm .h { opacity: 0; }
[data-cs=off] .wt-cm .r, [data-cs=old] .wt-cm .r { opacity: .6; }
[data-cs=offline] .wt-cm .r { stroke-dasharray: 7 11; opacity: .7; }
[data-cs=noack] .wt-cm .c { animation: ckPulse 1s cubic-bezier(.65,0,.35,1) infinite; }
@keyframes ckBreathe { 0%, 100% { opacity: .15; transform: scale(.92); } 50% { opacity: .6; transform: scale(1.04); } }
@keyframes ckSpin { to { transform: rotate(360deg); } }
@keyframes ckPulse { 0%, 100% { transform: scale(1); } 50% { transform: scale(.72); } }

/* The orb (the alternative to the mark, above): idle breathes, replying/step
   "thinks" (a livelier wobble), and a reply actually being read aloud (the
   session orb below the thread) gets its own "speaking" pulse — three states
   told apart by motion, on top of the same colour rules the mark already has. */
.wt-cm-orb { transform-box: fill-box; transform-origin: 50% 50%; }
.wt-cm-orb .ogo { fill: var(--mc); }
.wt-cm-orb .oglow { fill: #fff; opacity: .22; }
[data-cs=ready] .wt-cm-orb { animation: ckOrbBreathe 4.8s ease-in-out infinite; }
[data-cs=replying] .wt-cm-orb, [data-cs=step] .wt-cm-orb, [data-cs=starting] .wt-cm-orb, [data-cs=checking] .wt-cm-orb, [data-cs=switching] .wt-cm-orb { animation: ckOrbThink 1.1s ease-in-out infinite; }
.speaking .wt-cm-orb { animation: ckOrbSpeak .85s ease-in-out infinite; }
@keyframes ckOrbBreathe { 0%, 100% { transform: scale(.97); opacity: .9; } 50% { transform: scale(1.02); opacity: 1; } }
@keyframes ckOrbThink { 0%, 100% { transform: scale(1) rotate(0deg); } 50% { transform: scale(1.05) rotate(5deg); } }
@keyframes ckOrbSpeak { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.1); } }

/* The Sessions page's pinned row: CARL above the first session card, stuck
   under the page header. Not a session card: no provider, no model, no menu. */
.carl-pin-wrap { position: sticky; top: -4px; z-index: 6; margin: 0 -10px 10px; padding: 2px 10px 6px; background: #0a0e14; }
@media (min-width: 860px) { .carl-pin-wrap { top: -6px; margin: 0 -12px 10px; padding: 2px 12px 6px; } }
.carl-row { --sky: #8CC8FF; --ink1: #EAF1FB; --ink2: #AAB7CD; --ink3: #7A8AA5; display: grid; grid-template-columns: 32px minmax(0, 1fr) auto; align-items: center; column-gap: 12px;
  min-height: 60px; padding: 9px 12px 9px 14px; border-radius: var(--radius, 4px); background: linear-gradient(90deg, rgba(140,200,255,.12), rgba(140,200,255,.04));
  border: 1px solid rgba(140,200,255,.24); color: var(--ink1); text-decoration: none; cursor: pointer; }
.carl-row:hover { background: linear-gradient(90deg, rgba(140,200,255,.18), rgba(140,200,255,.06)); }
.carl-row:focus-visible { outline: 2px solid var(--sky); outline-offset: 2px; }
.carl-row .wt-cm { width: 28px; height: 28px; }
.carl-row .cr-tx { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.carl-row .cr-h { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.carl-row .cr-nm { flex: none; font: 600 15px/1.2 'Sora', 'Outfit', system-ui, sans-serif; letter-spacing: .01em; color: var(--ink1); }
.carl-row .cr-st { min-width: 0; font-size: 13px; line-height: 1.25; color: var(--ink2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.carl-row[data-cs=gate] .cr-st, .carl-row[data-cs=noack] .cr-st { color: #FFD08A; }
.carl-row[data-cs=switching] .cr-st { color: #FFD08A; }
.carl-row[data-cs=died] .cr-st { color: #FF9A9D; }
.carl-row .cr-ln { font-size: 13px; line-height: 1.35; color: var(--ink2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.carl-row .cr-ln:empty { display: none; }
.carl-row .cr-go { color: var(--sky); font: 500 13px/1 'Instrument Sans', 'Inter', system-ui, sans-serif; white-space: nowrap; }
`;
export function injectCarlCss() {
  if (document.getElementById('carl-css')) return;
  const s = document.createElement('style');
  s.id = 'carl-css';
  s.textContent = CARL_CSS;
  document.head.appendChild(s);
}

/* ------------------------------------------------------------- helpers -- */

// A timestamp as ms, whether the bridge sent ms or ISO. NaN when unreadable.
const tsOf = (v) => (typeof v === 'number' ? v : v == null || v === '' ? NaN : Date.parse(v));
// Local clock time; a date too when it is not today. Unparseable stays raw.
const clock = (ts) => {
  if (ts == null || ts === '') return '—';
  const d = new Date(ts);
  if (isNaN(d)) return String(ts);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
// A length of time in words: "42 s", "2 min", "1 h 4 min", "2 d 3 h".
const dur = (s) => {
  if (s == null || !Number.isFinite(+s)) return null;
  s = Math.max(0, Math.round(+s));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
};
// An age that a 1 s tick keeps true: "just now" under 10 s, then "13 s ago".
const agoS = (ts) => {
  const t = tsOf(ts);
  if (!Number.isFinite(t)) return '';
  const s = (Date.now() - t) / 1000;
  return s < 10 ? 'just now' : `${dur(s)} ago`;
};
// "2:04 PM" today, "Oct 6, 2:04 PM" otherwise.
const dayClock = (ts) => {
  const d = new Date(tsOf(ts));
  if (isNaN(d)) return clock(ts);
  const hm = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${hm}`;
};
const cap1st = (t) => String(t).charAt(0).toUpperCase() + String(t).slice(1);
const reqErrorText = (e, verb) => {
  const m = (e && e.message) || String(e);
  if (/unknown type/.test(m)) return `This bridge has no ${verb} yet (old bridge) — update it from the Machine tab's Info card. Bridge said: ${m}`;
  if (m === 'timeout') return `${verb} timed out — no answer from the bridge.`;
  if (m === 'not connected') return 'Not connected to the hub.';
  return m;
};
const CHEV = '<svg class="wt-chev" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8l5 5 5-5"/></svg>';
const SPEAKER = '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8v4h3l4 3.5v-11L6.5 8z"/><path d="M13.5 7.5a3.5 3.5 0 0 1 0 5M15.6 5.4a6.5 6.5 0 0 1 0 9.2"/></svg>';
const COPY_ICO = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
const CHECK_ICO = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
// A copy button on every fenced code block (Lenny, 2026-10-21): wrap the pre so
// the button can sit absolute at its top-right corner without the pre's own
// overflow-x:auto clipping it, then wire its click once, here, not per paint.
function decorateCodeBlocks(container) {
  if (!container) return;
  container.querySelectorAll('pre').forEach((pre) => {
    let wrap = pre.parentElement && pre.parentElement.classList.contains('ck-code-wrap') ? pre.parentElement : null;
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'ck-code-wrap';
      pre.replaceWith(wrap);
      wrap.appendChild(pre);
    }
    if (wrap.querySelector('.ck-code-copy')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ck-code-copy';
    btn.setAttribute('aria-label', 'Copy code');
    btn.title = 'Copy';
    btn.innerHTML = COPY_ICO;
    btn.onclick = async (e) => {
      e.preventDefault(); e.stopPropagation();
      let ok = false;
      try { await navigator.clipboard.writeText(pre.textContent || ''); ok = true; } catch { ok = false; }
      btn.classList.toggle('ok', ok);
      btn.innerHTML = ok ? CHECK_ICO : COPY_ICO;
      btn.setAttribute('aria-label', ok ? 'Copied' : 'Could not copy');
      clearTimeout(btn._ckT);
      btn._ckT = setTimeout(() => { btn.classList.remove('ok'); btn.innerHTML = COPY_ICO; btn.setAttribute('aria-label', 'Copy code'); }, 1600);
    };
    wrap.appendChild(btn);
  });
}

/* ---------------------------------------------------------------- CARL -- */

const CK_TAIL = 40;                 // rows per read of the desk (on mount, and per Earlier)
const CK_WAIT = { status: 15000, desk: 20000, start: 90000, say: 45000, orders: 15000, interrupt: 15000, stop: 20000, verdict: 180000 };
// Measured on bridge 1.9.50 (2026-10-08): cold spawn to idle 2.0 s.
const CK_COLD_S = 2;
const CK_PENDING = 'ck-pending';   // this device's in-flight message: {id, text} — a retry reuses its clientMsgId
const ckUuid = () => {
  try { if (crypto && crypto.randomUUID) return crypto.randomUUID(); } catch { /* not a secure context */ }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};
const ckMs = (ms) => (!Number.isFinite(ms) ? '' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const ckPct = (v) => (Number.isFinite(v) ? `${Math.round(v)}%` : '?');
// The reply's own read-aloud block (the format ~/.claude/CLAUDE.md asks for:
// "In plain English:" then a fence; the legacy in-block "PLAIN ENGLISH:" too).
// 2026-10-23: tolerant of what a model actually types — "##" or ">" before the
// label, __ or ** around it, blank lines with spaces, a fence indented up to
// three spaces or written with ~~~, CRLF line ends, and a fence never closed
// (a reply cut mid-stream). Whatever this still misses, chat-look's
// liftPlainEnglish turns into prose in the rendered DOM (Lenny's 01:19 shot:
// a one-line monospace box scrolling sideways under the copy button).
const PE_LABEL = /(?:^|\r?\n)[ \t]*(?:#{1,6}[ \t]*|>[ \t]*)?(?:\*\*|__)?in plain english:?(?:\*\*|__)?[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]{0,3}(?:```|~~~)[^\n]*\r?\n([\s\S]*?)(?:```|~~~|$)/i;
const PE_LEGACY = /(?:```|~~~)[^\n]*\r?\n?\s*PLAIN ENGLISH:\s*([\s\S]*?)(?:```|~~~|$)/;
function splitReply(text) {
  const t = String(text || '');
  let m = PE_LABEL.exec(t);
  if (m) return { body: (t.slice(0, m.index) + t.slice(m.index + m[0].length)).trim(), pe: m[1].trim() };
  m = PE_LEGACY.exec(t);
  if (m) return { body: (t.slice(0, m.index) + t.slice(m.index + m[0].length)).trim(), pe: m[1].trim() };
  return { body: t.trim(), pe: '' };
}
// "…[truncated N chars]" is the bridge's own marker (brain.js capFrame); its
// minimal frame ends in a bare "…[truncated]" (the count unknown).
const CUT_BARE = '…[truncated]';
function cutOf(text) {
  const t = String(text || '');
  const m = /…\[truncated (\d+) chars\]$/.exec(t);
  if (m) return { text: t.slice(0, m.index), cut: Number(m[1]) };
  if (t.endsWith(CUT_BARE)) return { text: t.slice(0, -CUT_BARE.length), cut: null };
  return null;
}
// A reply's words as one line of plain text (its markdown rendered, then read
// back as text), and its first sentence, verbatim: the Sessions row's last line.
function plainOf(markdown) {
  try {
    // Parsed as an inert document (DOMParser): a model's markdown turned to
    // text never loads an image, runs a handler or touches the page.
    const doc = new DOMParser().parseFromString(md(markdown), 'text/html');
    return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
  } catch { return String(markdown || '').replace(/\s+/g, ' ').trim(); }
}
function firstSentence(text, max = 160) {
  const c = cutOf(text);
  const { body, pe } = splitReply(c ? c.text : text);
  const s = plainOf(body || pe);
  if (!s) return '';
  const m = /^.+?[.!?](?=\s|$)/.exec(s);
  if (m && m[0].length <= max) return m[0];
  if (s.length <= max) return s;
  const sp = s.lastIndexOf(' ', max);
  return `${s.slice(0, sp > 40 ? sp : max)} …`;
}
// A tool's raw name (the CLI's, e.g. mcp__mothership__fleet_peek) in words he
// reads; the raw name stays in CARL's details. {long} sits in a sentence,
// {short} in the header.
const TOOL_WORDS = {
  fleet_list: ['reading the board', 'Reading the board'],
  fleet_peek: ['reading a session', 'Reading a session'],
  fleet_events: ['reading what sessions said', 'Reading sessions'],
  helm_status: ['checking himself', 'Checking himself'],
  Bash: ['running a command', 'Running a command'],
  PowerShell: ['running a command', 'Running a command'],
  Read: ['reading files', 'Reading files'],
  Grep: ['reading files', 'Reading files'],
  Glob: ['reading files', 'Reading files'],
  Edit: ['editing files', 'Editing files'],
  Write: ['editing files', 'Editing files'],
  NotebookEdit: ['editing files', 'Editing files'],
  WebFetch: ['reading the web', 'Reading the web'],
  WebSearch: ['reading the web', 'Reading the web'],
};
function toolWords(name) {
  const n = String(name || '').replace(/^mcp__.+?__/, '');
  const w = Object.prototype.hasOwnProperty.call(TOOL_WORDS, n) ? TOOL_WORDS[n] : ['working', 'Working'];
  return { long: w[0], short: w[1] };
}
const OLD_BRIDGE = 'This bridge predates the desk (needs 1.9.51). Tap Update on the Machine page.';
const isUnknown = (e) => /unknown type/.test((e && e.message) || String(e || ''));

/* --------------------------------------------- the light reader (no turn) --
   His state word and his last line, for the surfaces that are not the chat:
   the strip chip on #/operator and the pinned row on the Sessions page. One
   op.status when a surface starts watching (and after a reconnect), then the
   op.event frames keep it true; the last line is the newest reply to one of
   Lenny's messages — from op.desk {tail:12} (a read, never a turn), a done
   frame, or the chat page's own last reply. */
const LIVE = { supported: null, status: null, state: null, busy: null, tool: null, error: null, last: null, lastAt: null };
const watchers = new Map();        // fn → {lastLine}
let wired = false;
let liveReading = null;
let liveDeskReading = null;
const liveNotify = () => { const w = carlNow(); watchers.forEach((o, fn) => { try { fn(w); } catch (e) { console.error(e); } }); };
// A watcher wants his last line and none is known yet: the next read (now, or after the
// socket's hello on a cold load) asks the desk for it too.
const wantsLine = () => LIVE.last == null && [...watchers.values()].some((o) => o.lastLine);
const liveTake = (s) => {
  if (!s) return;
  LIVE.status = s;
  if (s.state) LIVE.state = s.state === 'not loaded' ? null : s.state;
  if (!s.busy) { LIVE.busy = null; }
};
// The reply this app last saw for one of his messages (the chat page and the
// done frames feed it); kept as its first sentence, verbatim. Newest ARRIVAL
// wins (a desk row's time is the PC's clock, a frame's the phone's: never
// compared); a desk read that started before a newer arrival is dropped.
let lastSeq = 0;
export function noteLastReply(text, at) {
  if (typeof text !== 'string' || !text || text === CUT_BARE) return;
  const line = firstSentence(text);
  if (!line) return;
  lastSeq += 1;
  LIVE.last = line; LIVE.lastAt = Number.isFinite(at) ? at : Date.now();
  liveNotify();
}
function liveWire() {
  if (wired) return;
  wired = true;
  on('op.event', (m) => {
    if (!m || (m.machine && S.machine && m.machine !== S.machine)) return;
    const k = m.kind;
    if (k === 'state') {
      LIVE.state = m.state;
      LIVE.status = { ...(LIVE.status || {}), ...(m.helm ? { helm: m.helm } : {}), ...(m.usage ? { usage: m.usage } : {}),
        switching: m.reason === 'helm-switch' && m.state === 'starting' ? { from: m.from, to: m.helm } : null };
      if (m.state === 'idle' || m.state === 'off' || m.state === 'dead') LIVE.busy = null;
    } else if (k === 'busy') LIVE.busy = { step: m.step, tool: m.tool || null };
    else if (k === 'tooluse') LIVE.tool = { name: m.name || 'a tool' };
    else if (k === 'done') {
      LIVE.busy = null;
      const ids = Array.isArray(m.saidIds) ? m.saidIds : [];
      if (ids.length && typeof m.text === 'string') noteLastReply(m.text, Date.now());
    } else return;
    liveNotify();
  });
  const again = () => { if (watchers.size) liveRefresh(wantsLine()); };
  on('snapshot', again);
  on('machine.online', again);
  on('machine.offline', liveNotify);
  on('hub.hello', liveNotify);
}
function liveRefresh(withDesk) {
  if (!S.online) { liveNotify(); return; }
  if (!liveReading) {
    liveReading = (async () => {
      try {
        const r = await req('op.status', {}, CK_WAIT.status);
        if (r && (r.ok === true || r.state)) { LIVE.supported = true; LIVE.error = null; liveTake(r); } else LIVE.error = (r && r.reason) || 'no answer';
      } catch (e) {
        if (isUnknown(e)) LIVE.supported = false;
        else if (!/^(not connected|disconnected)/.test((e && e.message) || '')) LIVE.error = reqErrorText(e, 'op.status');
      } finally { liveReading = null; liveNotify(); }
    })();
  }
  if (withDesk && !liveDeskReading && LIVE.supported !== false) {
    liveDeskReading = (async () => {
      const seq0 = lastSeq;
      try {
        const d = await req('op.desk', { tail: 12 }, CK_WAIT.desk);
        const rows = d && d.ok === true && Array.isArray(d.turns) ? d.turns : [];
        for (let i = rows.length - 1; i >= 0 && lastSeq === seq0; i--) {
          const r = rows[i];
          if (r && r.kind === 'reply' && typeof r.text === 'string' && (Array.isArray(r.saidIds) ? r.saidIds.length : r.saidId)) { noteLastReply(r.text, tsOf(r.ts)); break; }
        }
      } catch { /* the line stays as it was: a read that failed says nothing new */ } finally { liveDeskReading = null; }
    })();
  }
}
// His state in the same plain words the chat's header uses (its short form).
// `read` is true once the bridge has answered (or the PC is known offline).
export function carlNow() {
  let d;
  if (!S.online) d = S.wsReady ? { cs: 'offline', short: 'PC offline', read: true } : { cs: 'notstarted', short: 'Reading…', read: false };
  else if (LIVE.supported === false) d = { cs: 'old', short: 'Needs an update', read: true };
  else if (LIVE.supported == null) d = LIVE.error ? { cs: 'off', short: 'Can’t be read', read: true } : { cs: 'notstarted', short: 'Reading…', read: false };
  else {
    const st = LIVE.state;
    const s = LIVE.status || {};
    if (s.switching) d = { cs: 'switching', short: 'Switching' };
    else if (st === 'launching' || st === 'starting') d = { cs: 'starting', short: 'Starting' };
    else if (st === 'stopped-by-selfcheck' || st === 'dead') d = { cs: 'died', short: 'Stopped' };
    else if (st === 'busy') {
      const tool = LIVE.busy && LIVE.busy.step === 'tool' ? (LIVE.busy.tool || (LIVE.tool && LIVE.tool.name)) : null;
      d = tool ? { cs: 'step', short: toolWords(tool).short } : { cs: 'replying', short: 'Replying' };
    } else if (st === 'idle') d = { cs: 'ready', short: 'Ready' };
    else if (s.enabled === false) d = { cs: 'off', short: 'Off' };
    else d = s.sessionId ? { cs: 'off', short: 'Off' } : { cs: 'notstarted', short: 'Not started' };
    d.read = true;
  }
  const u = LIVE.status && LIVE.status.usage ? LIVE.status.usage : null;
  return { ...d, last: LIVE.last, lastAt: LIVE.lastAt, usage: u };
}
// fn(carlNow()) now and on every change; returns the unwatch.
export function watchCarl(fn, { lastLine = false } = {}) {
  liveWire();
  watchers.set(fn, { lastLine: !!lastLine });
  liveRefresh(wantsLine());
  try { fn(carlNow()); } catch (e) { console.error(e); }
  return () => { watchers.delete(fn); };
}

// The Sessions page's pinned row (sessions.js renderList), painted from carlNow().
export function carlRowHtml(w = carlNow()) {
  return `<div class="carl-pin-wrap"><a class="carl-row" id="carlRow" href="#/talk" data-cs="${esc(w.cs)}" aria-label="${esc(`${DESK_NAME}, ${w.short}. Open the chat`)}">
    ${CARL_MARK}<span class="cr-tx"><span class="cr-h"><span class="cr-nm">${DESK_NAME}</span><span class="cr-st">${esc(w.short)}</span></span>
    <span class="cr-ln">${esc(w.last || 'The forever chat.')}</span></span><span class="cr-go" aria-hidden="true">Chat →</span></a></div>`;
}
export function paintCarlRow(root, w = carlNow()) {
  const row = root && root.querySelector('#carlRow');
  if (!row) return;
  if (row.dataset.cs !== w.cs) row.dataset.cs = w.cs;
  const st = row.querySelector('.cr-st'); if (st.textContent !== w.short) st.textContent = w.short;
  const ln = row.querySelector('.cr-ln'); const lt = w.last || 'The forever chat.'; if (ln.textContent !== lt) ln.textContent = lt;
  const al = `${DESK_NAME}, ${w.short}. Open the chat`; if (row.getAttribute('aria-label') !== al) row.setAttribute('aria-label', al);
}

/* --------------------------------------------------------- the page CSS -- */

/* The page (#/talk): a slim header, the thread filling the page (it scrolls,
   never the page), the composer under it above the tab bar. On a desk the
   thread and the composer keep a readable measure, centred. The house chat
   idiom: his words on a soft raised surface, CARL's plain ink beside his orb,
   one quiet stamp under a reply. Corners stay var(--radius) (Lenny's squared
   look, 2026-07-15). */
const DESK_CSS = `
#view:has(> .ck-view) { padding: 0; overflow: hidden; display: flex; flex-direction: column; animation: none; }
.ck-view {
  --s1: #0E1628; --s2: #131D33; --s3: #1A2540; --wl: #1C2840; --wl2: #2A3858;
  --ink1: #EAF1FB; --ink2: #AAB7CD; --ink3: #7A8AA5;
  --sky: #8CC8FF; --sky-ink: #06101F; --amb: #FFB547; --amb-ink: #1B1204; --rd: #FF5A5F; --mint: #57D9A3;
  --ground: #0a0e14; --ambt: #FFD08A; --ambbg: #19140A; --rdt: #FF9A9D; --skyh: #A6D5FF;
  --t-2: 11.11px; --t-1: 13.33px; --t0: 16px; --t1: 19.2px; --t2: 23.04px;
  --display: 'Sora', 'Outfit', ui-sans-serif, system-ui, sans-serif;
  --text: 'Instrument Sans', 'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
  --gut: 16px; --orb: 22px; --orbgap: 12px;
  --out: cubic-bezier(.22, 1, .36, 1); --io: cubic-bezier(.65, 0, .35, 1);
  --d1: 160ms; --d2: 240ms; --d3: 480ms;
  flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; position: relative;
  background: var(--ground); color: var(--ink1); font: 400 var(--t0)/1.5 var(--text);
  font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; overflow-wrap: anywhere;
}
@media (min-width: 720px) { .ck-view { --gut: 24px; } }
.ck-thread, .ck-thread *, .ck-q, .ck-body, .ck-md, .ck-pe, .ck-pet, .ck-line, .ck-cnote, .ck-rules { user-select: text !important; -webkit-user-select: text !important; }
/* zero specificity, so every .ck-* rule's own margin wins */
:where(.ck-view) p { margin: 0; }
.ck-view button { font-family: var(--text); }
.ck-view :focus-visible { outline: 2px solid var(--sky); outline-offset: 2px; }
/* the measure: the thread, the header row and the composer share one width —
   ~76 characters of text (38em; Instrument Sans's wide "0" makes a literal
   76ch run near 100 characters a line) */
.ck-top-in, .ck-in, .ck-cmp-in { width: 100%; max-width: calc(38em + 2 * var(--gut)); margin: 0 auto; box-sizing: border-box; }
.ck-vh { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; border: 0; }

/* ── the header: his mark, his name and word (a tap: his details), his rules, the board ── */
.ck-top { flex: none; position: relative; z-index: 4; background: rgba(10,14,20,.96); border-bottom: 1px solid var(--wl); }
.ck-top-in { display: flex; align-items: center; gap: 4px; min-height: 56px; padding: 0 calc(var(--gut) - 10px) 0 var(--gut); }
.ck-who { appearance: none; flex: 1 1 auto; min-width: 0; display: inline-flex; align-items: center; gap: 10px; min-height: 44px; padding: 0 8px 0 0; margin: 0;
  border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; border-radius: var(--radius); }
.ck-who .wt-cm { width: 28px; height: 28px; }
/* The pinned header (Lenny, 2026-10-22): only the orb and the word Carl. The energy orb is the Retail
   Investor Report's (carl-energy-orb.js), drawn on a canvas that bleeds its glow past its 40px box. */
.ck-who .ck-eorb { flex: none; display: block; position: relative; width: 40px; height: 40px; overflow: visible; }
.ck-who .ck-eorb canvas { display: block; pointer-events: none; }   /* the glow bleeds over the sidebar button; taps go through */
.ck-who :is(.st, .nm).sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.ck-top.ck-hero .ck-who .ck-eorb { transform: scale(1.9); transform-origin: left center; margin-right: 38px; transition: transform var(--d1) var(--out), margin var(--d1) var(--out); }
@media (min-width: 720px) { .ck-top.ck-hero .ck-who .ck-eorb { transform: scale(2.4); margin-right: 58px; } }
@media (max-width: 719px) { .ck-top.ck-hero.ck-kb .ck-who .ck-eorb { transform: none; margin-right: 0; } }
/* Electric text (the Ops Carl's "condense", 2026-10-22, kept tasteful): a reply that has just landed
   condenses out of a teal haze block by block, then the glow fades. Off under reduced motion. */
.ck-body.ck-elec .ck-md > *, .ck-body.ck-elec .ck-pe .ck-pet { animation: ckCondense .38s cubic-bezier(.22,1,.36,1) both, ckCharge 1.3s ease-out both; animation-delay: calc(var(--i, 0) * 70ms); }
@keyframes ckCondense { from { opacity: 0; transform: translateY(6px); filter: blur(4px); } to { opacity: 1; transform: none; filter: blur(0); } }
@keyframes ckCharge { 0% { text-shadow: 0 0 12px rgba(138,199,222,.7), 0 0 2px rgba(234,247,255,.8); } 55% { text-shadow: 0 0 7px rgba(138,199,222,.28); } 100% { text-shadow: 0 0 0 rgba(138,199,222,0); } }
@media (prefers-reduced-motion: reduce) { .ck-body.ck-elec .ck-md > *, .ck-body.ck-elec .ck-pe .ck-pet { animation: none; } }.ck-who .tx { display: flex; flex-direction: column; min-width: 0; }
.ck-who .nm { font: 600 var(--t0)/1.15 var(--display); letter-spacing: .02em; color: var(--ink1); }
.ck-who .st { font: 400 var(--t-1)/1.3 var(--text); color: var(--ink2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.ck-who[data-cs=gate] .st, .ck-who[data-cs=noack] .st { color: var(--ambt); }
.ck-who[data-cs=switching] .st { color: var(--ambt); }
.ck-who[data-cs=died] .st { color: var(--rdt); }
/* The orb toggle's big "face space" (Lenny, 2026-10-21): opt-in only — the
   header stays exactly as it is unless the device has chosen the orb, so
   nobody's chat changes shape without asking for it. */
.ck-top.ck-hero .ck-top-in { min-height: 112px; gap: 14px; padding-top: 10px; padding-bottom: 10px; }
.ck-top.ck-hero .ck-who { gap: 16px; }
.ck-top.ck-hero .ck-who .wt-cm { width: 76px; height: 76px; }
.ck-top.ck-hero .ck-who .nm { font: 600 21px/1.2 var(--display); }
.ck-top.ck-hero .ck-who .st { font-size: 13.5px; white-space: normal; }
@media (min-width: 720px) {
  .ck-top.ck-hero .ck-top-in { min-height: 132px; }
  .ck-top.ck-hero .ck-who .wt-cm { width: 100px; height: 100px; }
  .ck-top.ck-hero .ck-who .nm { font-size: 24px; }
}
/* Keyboard up on a phone (Lenny, 2026-10-21): the hero shrinks back toward
   the compact header so it stops eating the little room the keyboard left —
   a phone-only concern, so this never applies at the ≥720px hero sizing. */
.ck-top.ck-hero .ck-top-in, .ck-top.ck-hero .ck-who, .ck-top.ck-hero .ck-who .wt-cm, .ck-top.ck-hero .ck-who .nm { transition: min-height var(--d1) var(--out), gap var(--d1) var(--out), width var(--d1) var(--out), height var(--d1) var(--out), font-size var(--d1) var(--out), padding var(--d1) var(--out); }
@media (max-width: 719px) {
  .ck-top.ck-hero.ck-kb .ck-top-in { min-height: 56px; gap: 4px; padding-top: 0; padding-bottom: 0; }
  .ck-top.ck-hero.ck-kb .ck-who { gap: 10px; }
  .ck-top.ck-hero.ck-kb .ck-who .wt-cm { width: 28px; height: 28px; }
  .ck-top.ck-hero.ck-kb .ck-who .nm { font: 600 var(--t0)/1.15 var(--display); }
  .ck-top.ck-hero.ck-kb .ck-who .st { font-size: var(--t-1); white-space: nowrap; }
}
.ck-acts { flex: none; display: flex; align-items: center; }
.ck-chip { appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; padding: 0 10px; border: 0; border-radius: var(--radius); background: none;
  color: var(--ink2); font: 500 var(--t-1)/1 var(--text); white-space: nowrap; text-decoration: none; cursor: pointer; transition: background var(--d1) var(--out), color var(--d1) var(--out); }
.ck-chip:hover { background: var(--s2); color: var(--ink1); }

/* ── the thread: it alone scrolls; the composer below never covers its last line ── */
.ck-main { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.ck-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--wl2) transparent; }
.ck-in { display: flex; flex-direction: column; min-height: 100%; padding: 34px var(--gut) 24px; }   /* 34: the first line sits below the 32px fade under the header (mu-fadehead) */
.ck-top.mu-fadehead { --mu-fade: 32px; }
/* a short conversation sits at the bottom, by the composer (the chat idiom); a long one fills up from there */
.ck-earlier { display: flex; justify-content: center; margin: auto 0 20px; }
.ck-earlier:empty { display: none; }
/* one height in every state (Earlier, reading, the start), so loading never moves what he is reading */
.ck-early { border: 1px solid var(--wl2); padding: 0 18px; }
.ck-early[disabled] { cursor: default; color: var(--ink3); }
.ck-early-note { display: flex; align-items: center; justify-content: center; min-height: 44px; font-size: var(--t-1); line-height: 1.45; color: var(--ink3); text-align: center; }
.ck-latest { position: absolute; left: 50%; bottom: 12px; transform: translateX(-50%); z-index: 3; display: inline-flex; align-items: center; gap: 8px; min-height: 44px; padding: 0 18px;
  border-radius: var(--radius); background: var(--s2); border: 1px solid var(--wl2); color: var(--ink1); font: 500 var(--t-1)/1 var(--text); cursor: pointer; box-shadow: 0 6px 18px rgba(0,0,0,.4); }
.ck-thread { display: flex; flex-direction: column; }
.ck-thread > * + * { margin-top: 30px; }
.ck-thread > .ck-line + .ck-line, .ck-thread > .ck-ex + .ck-line { margin-top: 14px; }
.ck-live .ck-ex.fresh, .ck-live .ck-q2.fresh { animation: ckEnter var(--d2) var(--out) both; }
@keyframes ckEnter { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }

/* one exchange: his time and words, the notes about them, his follow-ups, CARL's reply, the receipts line */
.ck-ex, .ck-q2 { display: flex; flex-direction: column; min-width: 0; }
.ck-you { order: 1; align-self: flex-end; font-size: var(--t-1); line-height: 1.3; color: var(--ink3); margin-bottom: 6px; }
/* where a message of his came from, when it was not this app (Telegram): a quiet word by its time */
.ck-from { color: var(--ink3); }
.ck-q { order: 2; position: relative; align-self: stretch; padding: 10px 14px; border-radius: var(--radius); background: var(--s2); color: var(--ink1); font: 400 var(--t0)/1.45 var(--text); white-space: pre-wrap; overflow-wrap: anywhere; }
@media (min-width: 1100px) { .ck-q { align-self: flex-end; max-width: 85%; } }
.ck-note { order: 3; }
.ck-kids { order: 4; }
.ck-q2 { margin-top: 18px; }
.ck-lar { order: 5; display: grid; grid-template-columns: var(--orb) minmax(0, 1fr); column-gap: var(--orbgap); align-items: start; margin-top: 16px; }
.ck-orb { padding-top: 2px; line-height: 0; }
.ck-orb .wt-cm { width: var(--orb); height: var(--orb); }
.ck-lc { min-width: 0; }
/* the four receipts as one line of words that fill in; on done it gives way to the stamp */
.ck-rc { order: 6; list-style: none; display: flex; flex-wrap: wrap; align-items: baseline; row-gap: 2px; margin: 10px 0 0 calc(var(--orb) + var(--orbgap)); padding: 0;
  font-size: var(--t-1); line-height: 1.45; color: var(--ink3); }
.ck-q2 > .ck-rc { margin-left: 0; }
@media (min-width: 1100px) { .ck-q2 > .ck-rc { align-self: flex-end; } }
.ck-rc li { display: inline-flex; align-items: baseline; gap: 5px; white-space: nowrap; }
.ck-rc li + li::before { content: "\\00b7"; margin: 0 8px 0 3px; color: var(--ink3); }
/* only what happened shows: not yet (no class), not reached (mute), and Done while it waits stay out of the line */
.ck-rc li[class=""], .ck-rc li:not([class]), .ck-rc li.mute { display: none; }
.ck-rc li:nth-child(4).wait { display: none; }
.ck-rc b { font-weight: 500; color: var(--ink3); }
.ck-rc span { color: var(--ink3); }
.ck-rc span:empty { display: none; }
.ck-rc li.done b { color: var(--ink1); }
.ck-rc li.done span { color: var(--ink2); }
.ck-rc li.wait b { color: var(--ink2); }
.ck-rc li.wait b::after { content: "\\2026"; }
.ck-rc li.hold b { color: var(--ink2); }
.ck-rc li.fail b, .ck-rc li.fail span { color: var(--ambt); }
.ck-rc li.stop b, .ck-rc li.stop span { color: var(--rdt); }
.ck-rc li.mute b { color: var(--ink3); font-weight: 400; }
/* the notes under his words: plain words, never a box */
/* a note is words with a 2px rule on its left (amber, red, or ink3) — no box, no fill; its buttons
   sit in the words as .ck-btn sm */
/* .ck-box is only for a real problem now (not sent, no acknowledgement, failed); everything else is a .mu-act note */
.ck-box { margin-top: 10px; padding: 1px 0 1px 12px; border-left: 2px solid var(--ink3); font-size: var(--t-1); line-height: 1.55; color: var(--ink2); }
.ck-box b { color: var(--ink1); font-weight: 500; }
.ck-box.amb { border-left-color: var(--amb); }
.ck-box.bad { border-left-color: var(--rd); }
.ck-box.amb .ft1 { font: 600 var(--t0)/1.35 var(--display); color: var(--ambt); }
.ck-box.bad .ft1 { font: 600 var(--t0)/1.35 var(--display); color: var(--rdt); }
.ck-box p + p, .ck-box .ft1 + p, .ck-box ul + p { margin-top: 4px; }
.ck-box ul { margin: 4px 0 0; padding-left: 18px; }
.ck-box q { quotes: none; color: var(--ink1); }
/* a button in the words: an en space before it (not a margin), so one that wraps starts flush with the text */
.ck-box p > .ck-btn, .ck-cnote > .ck-btn, .ck-line .ck-btn { margin: 4px 0 2px; vertical-align: middle; }
.ck-acts2 { display: flex; gap: 8px; margin-top: 6px; flex-wrap: wrap; align-items: center; }
/* "Send now" and what it does, on one row */
.ck-now { display: inline-flex; flex-direction: row; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.ck-now small { font-size: var(--t-1); line-height: 1.4; color: var(--ink3); }
/* CARL's side: plain ink beside his orb, no bubble */
.ck-step { margin-bottom: 8px; font-size: var(--t-1); color: var(--ink2); display: flex; align-items: center; gap: 8px; }
.ck-step i { width: 12px; height: 12px; border-radius: 50%; border: 1.5px solid rgba(140,200,255,.3); border-top-color: var(--sky); animation: ckSpin .9s linear infinite; flex: none; }
.ck-body { color: var(--ink1); }
.ck-body:empty { display: none; }
/* Pass 2 (Lenny 2026-10-14: "his text isn't as easy to read as the sessions"):
   the reply reads in the session chat's own face, Inter at 15px on a phone, on
   the same quiet panel a session reply sits on. */
.ck-body:not(:empty) { background: var(--bubble-ai-bg, #141a24); border: 1px solid rgba(255,255,255,.06); border-radius: 10px; padding: 12px 14px; }
.ck-md { font: 400 15px/1.62 var(--bubble-ai-font, 'Inter', system-ui, sans-serif); color: #e8edf5; overflow-wrap: anywhere; letter-spacing: .005em; }
@media (min-width: 720px) { .ck-md { font-size: 15.5px; } }
.ck-md > :first-child { margin-top: 0; }
.ck-md > :last-child { margin-bottom: 0; }
.ck-md p, .ck-md ul, .ck-md ol, .ck-md pre, .ck-md blockquote, .ck-md table { margin: 0 0 12px; }
.ck-md ul, .ck-md ol { padding-left: 22px; }
.ck-md li + li { margin-top: 6px; }
.ck-md li::marker { color: var(--ink3); }
.ck-md h1, .ck-md h2, .ck-md h3, .ck-md h4, .ck-md h5, .ck-md h6 { font: 600 16px/1.35 var(--bubble-ai-font, 'Inter', system-ui, sans-serif); margin: 16px 0 6px; color: #fff; }
.ck-md h1 { font-size: 17px; }
.ck-md strong { font-weight: 600; color: var(--ink1); }
.ck-md a { color: var(--sky); }
.ck-md code { font: 400 .88em/1.4 var(--mono); background: var(--s2); padding: 1px 5px; border-radius: var(--radius); }
.ck-code-wrap { position: relative; }
.ck-md pre { max-width: 100%; overflow-x: auto; padding: 12px 14px; border-radius: var(--radius); background: var(--s1); }
.ck-md pre code { background: none; padding: 0; font-size: 13px; white-space: pre; overflow-wrap: normal; }
/* a small copy button on every fenced code block, top right, 44px tap target (Lenny, 2026-10-21) */
.ck-code-copy { position: absolute; top: 0; right: 0; width: 44px; height: 44px; display: grid; place-items: center; border: 0;
  border-top-right-radius: var(--radius); border-bottom-left-radius: 10px; background: rgba(14,19,28,.92); box-shadow: -10px 0 10px -2px rgba(14,19,28,.82);
  color: var(--ink2); cursor: pointer; opacity: .9; transition: opacity var(--d1) var(--out), background var(--d1) var(--out), color var(--d1) var(--out); }
.ck-code-copy:hover { opacity: 1; background: rgba(32,42,58,.96); color: var(--ink1); }
.ck-code-copy.ok { opacity: 1; color: var(--mint); }
/* the plain-English paragraph's own copy button, beside its Read-it-to-me button */
.ck-pe-copy { appearance: none; flex: none; display: grid; place-items: center; width: 44px; height: 44px; margin: 0; padding: 0; border: 0; border-radius: var(--radius);
  background: none; color: var(--ink3); cursor: pointer; }
.ck-pe-copy:hover { color: var(--ink1); background: var(--s2); }
.ck-pe-copy.ok { color: var(--mint); }
.ck-md blockquote { margin-left: 0; padding-left: 12px; border-left: 2px solid var(--wl2); color: var(--ink2); }
.ck-md table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; font-size: var(--t-1); }
.ck-md th, .ck-md td { border: 1px solid var(--wl); padding: 6px 10px; text-align: left; vertical-align: top; }
.ck-md hr { border: 0; border-top: 1px solid var(--wl); margin: 16px 0; }
.ck-md img { max-width: 100%; height: auto; }
.ck-cut { margin-top: 8px; font-size: var(--t-1); color: var(--ambt); }
/* the plain-English part: a quieter paragraph at the end, never a box, no label */
.ck-pe { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0 6px; margin-top: 14px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,.07); }
/* Summaries only: the plain-English part leads the reply (no rule above it), "Show details" under it */
.ck-pe.ck-pe-top { margin-top: 0; padding-top: 0; border-top: 0; }
.ck-body > .mu-sum > .mu-sum-more { margin: 0 0 2px; }
.ck-body[data-mu-open] > .mu-sum { margin-bottom: 10px; padding-bottom: 8px; border-bottom: 1px solid rgba(255,255,255,.07); }
.ck-pet { flex: 1 1 14em; min-width: 0; font: 400 15px/1.6 var(--bubble-ai-font, 'Inter', system-ui, sans-serif); color: #cdd8e8; white-space: pre-wrap; overflow-wrap: anywhere; }
/* Both buttons ride in one flex item carrying the single negative margin the
   lone Read-it-to-me button used to carry alone, so adding the copy button
   next to it doesn't change how this row sizes itself. */
.ck-pe-acts { flex: none; display: flex; margin: 0 -12px -10px auto; }   /* beside the words where there is room (a desk); under their last line, right-aligned, where there is not (a phone) — never over them (2026-10-23) */
.ck-play { appearance: none; flex: none; display: grid; place-items: center; width: 44px; height: 44px; margin: 0; padding: 0; border: 0; border-radius: var(--radius);
  background: none; color: var(--ink3); cursor: pointer; }
.ck-play:hover { color: var(--ink1); background: var(--s2); }
.ck-stamp { margin-top: 10px; font-size: var(--t-1); line-height: 1.45; color: var(--ink3); }
/* a phone: the stamp runs under the orb too, at 12px, so it stays one line (the narrowest widths may wrap it to two — never clip it) */
@media (max-width: 719px) { .ck-stamp { margin-left: calc(-1 * (var(--orb) + var(--orbgap))); font-size: 12px; } }
/* the lines between exchanges: what happened to him, in a few quiet words.
   2026-10-24: every note is one .mu-act (chat-look.js) — one muted line with its
   time at the end; only a genuine error (.bad) is red. No quote bars, no bullets. */
.ck-line b { color: inherit; font-weight: 500; }
.ck-line .own { font-style: italic; }
.ck-end { order: 6; }
.ck-end:empty, .ck-note:empty { display: none; }
.ck-end > .mu-act, .ck-note > .mu-act { margin-top: 8px; }
.ck-solo > .ck-lead { order: 1; }
.ck-acts2 { margin-top: 6px; }
.mu-act.ck-mid .mu-act-t { white-space: normal; overflow-wrap: anywhere; }   /* the mid-step note is read in full, beside Send now */
.ck-lc:has(> .ck-body:empty) > .ck-step { margin-bottom: 0; }   /* a spinner alone: no gap under it */
/* an empty conversation: what he can do and three starters */
.ck-tail { margin-top: auto; padding-top: 20px; display: flex; flex-direction: column; gap: 14px; }
.ck-tail:empty { display: none; }
.ck-can { font-size: var(--t-1); line-height: 1.55; color: var(--ink2); max-width: 60ch; }
.ck-can b { color: var(--ink1); font-weight: 500; }
.ck-sugs { display: flex; flex-wrap: wrap; gap: 8px; }
.ck-sug { appearance: none; min-height: 44px; padding: 0 16px; border-radius: var(--radius); border: 1px solid var(--wl2); background: none; color: var(--ink2); font: 500 var(--t-1)/1.2 var(--text); text-align: left; cursor: pointer; }
.ck-sug:hover { background: var(--s2); color: var(--ink1); }
.ck-old { padding: 14px 16px; border-radius: var(--radius); background: var(--s1); color: var(--ink2); font-size: var(--t0); line-height: 1.5; }

/* ── the composer: under the thread, above the tab bar ── */
.ck-cmp { flex: none; position: relative; z-index: 4; background: var(--ground); border-top: 1px solid var(--wl); }
.ck-cmp-in { padding: 10px var(--gut) 12px; }
.ck-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-bottom: 8px; font-size: var(--t-1); color: var(--ink3); line-height: 1.35; }
/* At rest the composer carries no meta line at all (the meter lives in his details). */
.ck-meta:empty { display: none; }
.ck-meta .hi { color: var(--ambt); }
.ck-row { display: flex; gap: 8px; align-items: flex-end; }
.ck-inp { flex: 1; min-width: 0; min-height: 48px; max-height: 120px; resize: none; overflow-y: auto; border-radius: var(--radius); background: var(--s1); border: 1px solid var(--wl2);
  padding: 12px 14px; font: 400 var(--t0)/1.4 var(--text); color: var(--ink1); outline: none; transition: border-color var(--d1) var(--out), box-shadow var(--d1) var(--out); }
.ck-inp::placeholder { color: var(--ink3); }
.ck-inp:focus { border-color: var(--sky); box-shadow: 0 0 0 1px var(--sky); }
.ck-inp:disabled { background: transparent; border-style: dashed; color: var(--ink2); }
.ck-btn { appearance: none; flex: none; display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 48px; padding: 0 20px; border-radius: var(--radius); border: 1px solid var(--wl2);
  background: var(--s2); color: var(--ink1); font: 500 var(--t0)/1.1 var(--text); white-space: nowrap; cursor: pointer; transition: background var(--d1) var(--out), color var(--d1) var(--out), transform var(--d1) var(--out); }
.ck-btn:hover { background: var(--s3); }
.ck-btn:active { transform: scale(.98); }
.ck-btn[disabled] { opacity: .45; cursor: not-allowed; }
.ck-btn.go, .ck-btn.pri { background: var(--sky); border-color: var(--sky); color: var(--sky-ink); }
.ck-btn.go:hover, .ck-btn.pri:hover { background: var(--skyh); }
.ck-btn.stop { border-color: rgba(255,90,95,.55); background: rgba(255,90,95,.08); color: var(--rdt); padding: 0 18px; min-width: 96px; }
.ck-btn.stop::before { content: ""; width: 12px; height: 12px; border-radius: 2px; background: var(--rd); }
.ck-btn.sm { min-height: 44px; padding: 0 16px; font-size: var(--t-1); }
.ck-attach-btn { appearance: none; flex: none; display: inline-flex; align-items: center; justify-content: center; width: 48px; height: 48px; border-radius: var(--radius); border: 1px solid var(--wl2); background: var(--s2); color: var(--ink2); font-size: 20px; font-weight: 500; cursor: pointer; transition: background var(--d1) var(--out), color var(--d1) var(--out); }
.ck-attach-btn:hover { background: var(--s3); color: var(--ink1); }
.ck-attach-btn:active { transform: scale(.98); }
.ck-pe-bare { padding: 0; background: transparent; border: 0; }
.ck-tools { margin: 0 0 6px; }
.ck-tools .ad-tool { border-color: var(--wl2); color: var(--ink2); font-family: inherit; }
.ck-tools .ad-tool:hover, .ck-tools .ad-tool.on { color: var(--ink1); background: var(--s3); }
.ck-attach-tray { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 0 6px; }
.ck-attach-tray:empty, .ck-attach-tray[hidden] { display: none; }
.ck-attach-pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 14px; background: var(--s2); border: 1px solid var(--wl2); font-size: var(--t-1); color: var(--ink1); max-width: 100%; }
.ck-attach-pill.blue { border-color: var(--sky); background: rgba(140, 200, 255, .1); }
.ck-attach-pill.amber { border-color: var(--amb); background: rgba(255, 181, 71, .1); color: var(--ambt); }
.ck-attach-pill.red { border-color: var(--rd); background: rgba(255, 90, 95, .1); color: var(--rdt); }
.ck-attach-pill .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 180px; }
.ck-attach-pill .rm { appearance: none; border: 0; background: none; color: inherit; cursor: pointer; padding: 0 2px; font-size: 14px; opacity: .7; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; }
.ck-attach-pill .rm:hover { opacity: 1; }
.ck-q-media { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 6px; }
.ck-q-img, .ck-md img { max-width: 100%; height: auto; max-height: 480px; object-fit: contain; border-radius: var(--radius); border: 1px solid var(--wl2); background: rgba(0,0,0,.2); display: block; margin: 8px 0; }
.ck-q-img { max-height: 200px; }
.ck-att-badge { display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; border-radius: 6px; background: var(--s3); border: 1px solid var(--wl2); font-size: var(--t-1); margin: 2px 4px 2px 0; }
.ck-cnote { margin-top: 8px; font-size: var(--t-1); line-height: 1.45; color: var(--ink2); }
.ck-cnote:empty { display: none; }
.ck-cnote b { color: var(--ink1); font-weight: 500; }
.ck-cnote.amb { color: var(--ambt); }
#ckBox:empty { display: none; }
#ckBox { margin-bottom: 10px; }
#ckBox .ck-cnote { margin-top: 8px; }
.ck-prog { height: 3px; border-radius: 2px; background: var(--wl); overflow: hidden; }
.ck-prog i { display: block; height: 100%; background: var(--sky); transform-origin: left; transform: scaleX(0); transition: transform 1s linear; }
.ck-prog.bad i { background: var(--rdt); }

/* ── the sheets (his rules, his details): their own scrim, 4px corners ── */
.ck-scrim { position: fixed; inset: 0; z-index: 80; background: rgba(4,7,14,.72); animation: fadeIn var(--d2) var(--out); }
.ck-sheet { position: fixed; left: 0; right: 0; bottom: 0; z-index: 81; max-height: 82dvh; overflow: auto; background: var(--s1, #0d1220); color: var(--ink1); border-top: 1px solid var(--wl2); border-radius: var(--radius) var(--radius) 0 0;
  padding: 16px var(--gut) 24px; animation: ckEnter var(--d2) var(--out) both; }
@media (min-width: 768px) { .ck-sheet { left: 50%; right: auto; bottom: auto; top: 50%; width: 600px; transform: translate(-50%, -50%); border: 1px solid var(--wl2); border-radius: var(--radius); padding: 24px 28px 26px; animation: fadeIn var(--d2) var(--out); } }
.ck-sheet .sh-t { font: 500 var(--t2)/1.2 var(--display); letter-spacing: -.01em; color: var(--ink1); }
.ck-sheet .sh-s { margin-top: 6px; font-size: var(--t-1); line-height: 1.55; color: var(--ink2); }
.ck-sheet .sh-l { margin-top: 12px; font-size: var(--t-1); line-height: 1.55; color: var(--ink2); }
.ck-sheet .sh-l:empty { display: none; }
.ck-rules { margin-top: 14px; padding: 12px 14px; border-radius: var(--radius); background: var(--s1); color: var(--ink1); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 46dvh; overflow: auto; }
.ck-rules-ed { display: block; width: 100%; min-height: 220px; margin-top: 14px; padding: 12px 14px; border: 1px solid var(--sky); box-shadow: 0 0 0 1px var(--sky); border-radius: var(--radius); background: var(--s1);
  color: var(--ink1); font: 400 var(--t0)/1.5 var(--text); resize: vertical; outline: none; }
.ck-sheet .sh-meta { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px 12px; margin-top: 10px; font-size: var(--t-1); color: var(--ink3); }
.ck-sheet .sh-meta .uns { color: var(--ambt); }
.ck-sheet .sh-btns { display: flex; gap: 10px; margin-top: 16px; flex-wrap: wrap; }
/* a fold in a sheet reads as a button: box, chevron, 48px target */
.ck-sheet details { margin-top: 14px; border: 1px solid var(--wl2); border-radius: var(--radius); background: var(--s2); }
.ck-sheet details > summary { list-style: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 0 16px; cursor: pointer; color: var(--ink1); font: 500 var(--t0)/1.2 var(--text); }
.ck-sheet details > summary::-webkit-details-marker { display: none; }
.ck-sheet details > summary::after { content: ""; width: 8px; height: 8px; border-right: 2px solid currentColor; border-bottom: 2px solid currentColor; transform: rotate(45deg) translateY(-2px); transition: transform var(--d1) var(--out); }
.ck-sheet details[open] > summary::after { transform: rotate(-135deg) translateY(-2px); }
.ck-sheet details > summary:hover { background: var(--s3); }
.ck-sheet details > div { padding: 4px 16px 14px; }
.ck-dl { display: grid; grid-template-columns: minmax(0, 8.5em) minmax(0, 1fr); gap: 8px 16px; margin: 16px 0 0; font-size: var(--t-1); }
.ck-dl dt { color: var(--ink3); }
.ck-dl dd { margin: 0; color: var(--ink1); overflow-wrap: anywhere; }

@media (prefers-reduced-motion: reduce) {
  .ck-view *, .ck-view *::before, .ck-view *::after { animation-duration: .001ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; }
}
`;
export function injectDeskCss() {
  injectFonts();
  injectCarlCss();
  if (document.getElementById('carl-desk-css')) return;
  const s = document.createElement('style');
  s.id = 'carl-desk-css';
  s.textContent = DESK_CSS;
  document.head.appendChild(s);
}

async function uploadToMachine(file, onPct) {
  const begin = await req('upload.begin', { name: file.name, size: file.size });
  try {
    const CHUNK = 192 * 1024;
    for (let off = 0; off < file.size; off += CHUNK) {
      const bytes = new Uint8Array(await file.slice(off, off + CHUNK).arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      await req('upload.chunk', { uploadId: begin.uploadId, offset: off, data: btoa(bin) }, 30000);
      onPct?.(Math.min(99, Math.round(((off + CHUNK) / (file.size || 1)) * 100)));
    }
    return await req('upload.end', { uploadId: begin.uploadId });
  } catch (e) {
    req('upload.abort', { uploadId: begin.uploadId }).catch(() => {});
    throw e;
  }
}

function resolveImgUrl(p) {
  if (!p) return '';
  p = String(p).trim();
  if (/^(?:https?:|\/\/|data:|\/api\/)/i.test(p)) return p;
  if (/^file:\/\/\//i.test(p)) p = decodeURIComponent(p.replace(/^file:\/\/\//i, ''));
  return `/api/machine/${encodeURIComponent(S.machine || '')}/file?path=${encodeURIComponent(p)}`;
}

function resolveMarkdownMedia(content) {
  if (!content) return '';
  let res = String(content);
  res = res.replace(/!\[([^\]]*)\]\((<[^>]+>|(?:[^()]|\([^()]*\))+)\)/g, (match, alt, rawPath) => {
    let p = rawPath.replace(/^[<](.*)[>]$/, '$1').trim();
    return `![${alt}](${resolveImgUrl(p)})`;
  });
  res = res.replace(/\[([^\]]+)\]\((<[^>]+>|(?:[^()]|\([^()]*\))+)\)/g, (match, title, rawPath) => {
    let p = rawPath.replace(/^[<](.*)[>]$/, '$1').trim();
    if (/\.(png|jpe?g|gif|webp|svg)$/i.test(p)) {
      return `[![${title}](${resolveImgUrl(p)})](${resolveImgUrl(p)})`;
    }
    return match;
  });
  return res;
}

/* ---------------------------------------------------------- the desk -- */

// The page's skeleton (views/talk.js renders it; mountDesk binds to its ids).
export function deskHtml() {
  return `
    <div class="ck-view">
      <header class="ck-top mu-fadehead" id="ckTop">
        <div class="ck-top-in">
          <button class="ck-who" id="ckHead" data-cs="notstarted" aria-label="${DESK_NAME}: show his details"><span class="ck-eorb" aria-hidden="true"><canvas class="ck-eorb-c"></canvas></span><span class="tx"><span class="nm sr">${DESK_NAME}</span><span class="st sr" aria-live="polite">Reading…</span></span></button>
          <span class="ck-acts"></span><!-- empty unless his voice controls are minimised: then their 🔊 restore chip (carl-orb.js) -->
        </div>
      </header>
      <div class="ck-main" id="ckMain">
        <div class="ck-scroll" id="ckScroll"><div class="ck-in">
          <div class="ck-earlier" id="ckEarlier"></div>
          <div class="ck-thread" id="ckThread" aria-live="polite" aria-label="Your conversation with ${DESK_NAME}"></div>
          <div class="ck-tail" id="ckTail"></div>
        </div></div>
        <button class="ck-latest" id="ckLatest" hidden>Latest<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M4 9l4 4 4-4"/></svg></button>
      </div>
      <div class="ck-cmp" id="ckCmp"><div class="ck-cmp-in">
        <div class="ck-meta" id="ckMeta"></div>
        <div id="ckBox"></div>
        <div id="ckModesBar" hidden></div>
        <div class="ad-tools ck-tools" role="toolbar" aria-label="Message tools">
          <button type="button" class="ad-tool" id="ckCreate" title="Create a picture, chart, table, video or audio clip">${SHELL_IC.create}<span>Create</span></button>
          <button type="button" class="ad-tool" id="ckModes" aria-pressed="false" title="Modes: put a prompt at the top of your message">${SHELL_IC.modes}<span>Modes</span></button>
          <button type="button" class="ad-tool" id="ckQuick" title="Quick replies: one-tap answer chips when he asks">${SHELL_IC.quick}<span>Quick</span></button>
          <button type="button" class="ad-tool" id="ckRecall" title="Search this chat's whole archive">${SHELL_IC.search}<span>Search</span></button>
        </div>
        <div class="ck-attach-tray" id="ckAttachTray" hidden></div>
        <input type="file" id="ckFiles" multiple accept="image/*,text/*,application/*" hidden>
        <div class="ck-row">
          <button class="ck-attach-btn" id="ckAttachBtn" type="button" title="Attach files, pictures or documents" aria-label="Attach files, pictures or documents">＋</button>
          <textarea class="ck-inp" id="ckInp" rows="1" placeholder="Ask ${DESK_NAME}" aria-label="Message to ${DESK_NAME}"></textarea>
          <button class="ck-btn" id="ckAsk">Ask</button>
          <button class="ck-btn go" id="ckSend" hidden>Send</button>
          <button class="ck-btn stop" id="ckStop" hidden aria-label="Stop his reply">Stop</button>
        </div>
        <p class="ck-cnote" id="ckNote" role="status"></p>
      </div></div>
    </div>`;
}

export function mountDesk(root, subs) {
  injectDeskCss();
  // The Rules control now lives at the bottom of the sidebar (talk.js), outside
  // this root — it carries data-ck-rules-ext there instead of data-ck-rules so
  // this one extra lookup can find it without widening every other query here
  // to the sidebar (which would also catch the Board's own data-ck-* ticking).
  const rulesEls = () => [...root.querySelectorAll('[data-ck-rules]'), ...document.querySelectorAll('[data-ck-rules-ext]')];
  const wtView = root.querySelector('.ck-view');
  const head = root.querySelector('#ckHead');
  // The energy orb in the pinned header (carl-energy-orb.js): idle at rest, "thinking" while he works,
  // "listening" while the composer has focus, a pulse when a reply lands. It starts itself.
  let eorb = null;
  let eorbListening = false;
  { const c = head && head.querySelector('.ck-eorb-c'); if (c) { try { eorb = createEnergyOrb(c, { size: 40, pool: false, bleed: 0.8 }); } catch { eorb = null; } } }
  const BUSY_CS = new Set(['replying', 'step', 'starting', 'checking', 'switching', 'reading']);
  const eorbState = (cs) => { if (!eorb) return; eorb.setState(BUSY_CS.has(cs) ? 'thinking' : eorbListening ? 'listening' : 'idle'); };
  subs.push(() => { try { eorb && eorb.stop && eorb.stop(); } catch { /* gone */ } });
  { const inp = root.querySelector('#ckInp'); if (inp) { inp.addEventListener('focus', () => { eorbListening = true; eorbState(head.dataset.cs); }); inp.addEventListener('blur', () => { eorbListening = false; eorbState(head.dataset.cs); }); } }
  const topEl = root.querySelector('#ckTop');
  const mainEl = root.querySelector('#ckMain');
  const scroller = root.querySelector('#ckScroll');
  const threadEl = root.querySelector('#ckThread');
  const earlierEl = root.querySelector('#ckEarlier');
  const tailEl = root.querySelector('#ckTail');
  const latest = root.querySelector('#ckLatest');
  const cmp = root.querySelector('#ckCmp');
  const metaEl = root.querySelector('#ckMeta');
  const boxEl = root.querySelector('#ckBox');
  const attachTray = root.querySelector('#ckAttachTray');
  const fileInput = root.querySelector('#ckFiles');
  const attachBtn = root.querySelector('#ckAttachBtn');
  const inp = root.querySelector('#ckInp');
  const composerDraft = bindComposerDraft(inp, { machine: S.machine, thread: 'operator:forever' });
  subs.push(() => composerDraft.destroy());
  const pendingKey = `${CK_PENDING}:${S.machine}`;
  const askBtn = root.querySelector('#ckAsk');
  const sendBtn = root.querySelector('#ckSend');
  const stopBtn = root.querySelector('#ckStop');
  const cnote = root.querySelector('#ckNote');
  const mqDesk = window.matchMedia('(min-width: 1100px)');
  const isDesk = () => mqDesk.matches;

  // The mark/orb toggle (ms_carl_icon): swap the header's glyph, and — orb only —
  // let the header grow into the big face space (Lenny, 2026-10-21). The mark
  // mode is pixel-for-pixel what shipped before this; nothing moves unless the
  // device has opted into the orb.
  const applyIconMode = () => {
    const mode = carlIconMode();
    // The header wears the energy orb since 2026-10-22; the Mark / Orb pick now chooses between the
    // compact header and the big face space (ck-hero), and is recorded on the header for the tests.
    const mark = head.querySelector('.wt-cm');
    if (mark && (mode === 'orb') !== mark.classList.contains('wt-cm-orb')) mark.outerHTML = markFor(mode);
    head.dataset.icon = mode;
    topEl.classList.toggle('ck-hero', mode === 'orb');
  };
  applyIconMode();
  document.addEventListener('carl:icon', applyIconMode);
  subs.push(() => document.removeEventListener('carl:icon', applyIconMode));
  // The orb's "speaking" pulse: real, not decorative — it follows the same
  // shared voice instance the session orb (carl-orb.js) reads a reply through.
  try {
    const vinst = getInstance();
    const onVoice = () => head.classList.toggle('speaking', !!vinst.playing);
    const offVoice = vinst.onState(onVoice);
    onVoice();
    subs.push(offVoice);
  } catch { /* the voice engine isn't ready yet: the orb just skips the speaking pulse */ }
  // The hero shrinks back down while a phone's keyboard is up (Lenny, 2026-10-21):
  // an on-screen keyboard resizes the visual (or layout) viewport without
  // changing device width, so a big drop from the tallest height seen since
  // mount is the keyboard — never just "a short phone", which never moves.
  {
    let tallH = 0;
    const vv = window.visualViewport;
    const applyKb = () => {
      const h = (vv ? vv.height : window.innerHeight) || 0;
      if (h > tallH) tallH = h;
      const kb = !isDesk() && tallH > 0 && h < tallH - 120 && h / tallH < 0.82;
      topEl.classList.toggle('ck-kb', kb);
    };
    applyKb();
    (vv || window).addEventListener('resize', applyKb);
    subs.push(() => (vv || window).removeEventListener('resize', applyKb));
  }

  const C = {
    supported: null,     // op.status answered (false: an old bridge)
    deskOk: null,        // op.desk answered
    status: null,        // the last op.status row
    state: null,         // held state: off | launching | starting | idle | busy | dead | stopped-by-selfcheck
    stateAt: null,
    stateReason: null,
    busy: null,          // {step, tool, since}
    tool: null,          // the last tooluse {name, at}
    lastTool: null,      // {name, ms}
    init: null,          // the latest init frame
    usage: null,         // {pct5h, pct7d, resetsAt, at}
    orders: null,        // {rev, hash, updatedAt}
    verdict: null,       // the last selfcheck verdict
    checking: null,      // {at} while the self-check turn runs
    starting: null,      // {at, resume, back} while op.start is out
    backAt: null,        // {at, ms} when he came back from a death / restart
    stopping: 0,         // when this view sent op.stop (a dead state right after is not "unexpected")
    gate: null,          // {reason, resetsAt, at}
    note: null,          // {text, cls} — the composer's one line
    turn: null,          // {saidId|null, text} — whose words are streaming now
  };
  const items = [];               // the thread, in order: exchanges and lines
  const bySaid = new Map();       // saidId -> exchange
  const buffered = new Map();     // saidId -> [frames] that arrived before op.say's reply named it
  let verdictWait = null;         // resolves on the selfcheck frame
  let liveView = false;           // entrances run only after first paint
  // The desk record this page holds: op.desk's rows, oldest first, and how
  // many it asked for (Earlier asks CK_TAIL more each time).
  let deskRows = [];
  let deskTail = CK_TAIL;
  let deskMore = false;           // the last read filled its tail: there may be older rows
  let deskCapped = false;         // the bridge's 800 KB cap cut the oldest rows off
  let earlierBusy = false;

  /* ---- small helpers ---- */
  const DN = DESK_NAME;
  const atAge = (ts) => (Number.isFinite(ts) ? `${esc(dayClock(ts))} · <span data-ck-at="${ts}">${esc(agoS(ts))}</span>` : '');
  const atAgeC = (ts) => (Number.isFinite(ts) ? `${esc(dayClock(ts))}, <span data-ck-at="${ts}">${esc(agoS(ts))}</span>` : '');
  const modelNow = () => (C.init && C.init.model) || (C.status && C.status.lastInit && C.status.lastInit.model) || (C.status && C.status.model) || null;
  const codexMode = () => C.status && C.status.helm === 'codex';
  const processMode = () => ['codex','muse','grok','antigravity','opencode'].includes(C.status?.helm);
  const helmLabel = h => ({ claude: 'Claude', codex: 'Codex', muse: 'Muse', grok: 'Grok', antigravity: 'Antigravity', opencode: 'opencode' }[h] || h || 'Claude');
  // Helms with no vendor meter at all: the desk says so, never a made-up number.
  const meterlessName = h => ({ muse: 'Muse', grok: 'Grok', opencode: 'OpenCode' }[h] || null);
  const usageAge = () => {
    const at = C.usage && C.usage.at;
    if (!Number.isFinite(at)) return 'not read yet';
    const s = (Date.now() - at) / 1000;
    return s < 5 ? 'read just now' : `read ${dur(s)} ago`;
  };
  // The window numbers only; how long ago the meter was read lives in his details.
  const windowHtml = () => {
    const u = C.usage || {};
    const meterless = meterlessName(C.status?.helm);
    if (meterless) return u.capped ? `${meterless} reported a cap` : `${meterless} does not publish a balance`;
    const hi = (v) => (Number.isFinite(v) && Number.isFinite(u.maxPct) && v >= u.maxPct - 5 ? ' class="hi"' : '');
    const absent5h = codexMode() && u.windows && u.windows.length > 0 && u.windows.every(w => Number.isFinite(w.mins) && w.mins > 300);
    return `<span${hi(u.pct5h)}>5h ${absent5h ? 'none' : esc(ckPct(u.pct5h))}</span> · <span${hi(u.pct7d)}>7d ${esc(ckPct(u.pct7d))}</span>`;
  };
  const costWords = (c) => (Number.isFinite(c) ? `$${c.toFixed(2)} API-equivalent · subscription, not billed` : 'subscription, not billed');
  const savePending = (p) => { try { if (p) localStorage.setItem(pendingKey, JSON.stringify(p)); else localStorage.removeItem(pendingKey); } catch { /* no device storage: a retry mints a new id */ } };
  const readPending = () => { try { return JSON.parse(localStorage.getItem(pendingKey) || 'null'); } catch { return null; } };

  /* ---- the state word and the mark in the header ---- */
  const stoppedByCheck = () => C.state === 'stopped-by-selfcheck' || (C.verdict && C.verdict.ok === false && (C.state === 'off' || C.state === 'dead'));
  // The message with him now: the NEWEST live one. A message he never echoed
  // (noack) stops counting once a newer one went out, so its words can't sit
  // over a reply to the next question. A follow-up answered in its own turn
  // (its first exchange already closed) counts when no top-level one is live.
  const isLive = (x) => x.kind === 'ex' && !x.past && !x.refusal && !x.done && !x.stopped && !x.failed && x.saidId && !x.hold && !x.queued;
  const activeEx = () => {
    let joined = null;
    for (let i = items.length - 1; i >= 0; i--) {
      const x = items[i];
      if (!isLive(x)) continue;
      if (x.noack && !x.hasit && items.slice(i + 1).some((y) => y.kind === 'ex' && !y.joinedTo && y.saidId)) continue;
      if (!x.joinedTo) return x;
      if (!joined && !isLive(x.joinedTo)) joined = x;
    }
    return joined;
  };
  // Ages on this screen are phone time minus phone time: when a frame landed
  // here (rx), never the PC's clock against the phone's.
  const sentRx = (ex) => (ex.sent && Number.isFinite(ex.sent.rx) ? ex.sent.rx : ex.askedAt);
  const derive = () => {
    // Before the socket's first hello the PC's state is not known yet: still reading, never a flash of "offline".
    if (!S.online) return S.wsReady ? { cs: 'offline', word: 'Can’t be reached: the PC is offline', short: 'PC offline' } : { cs: 'notstarted', word: 'Reading…', short: 'Reading…' };
    if (C.supported === false) return { cs: 'old', word: 'This bridge predates the desk', short: 'Needs an update' };
    if (C.supported == null) return { cs: 'notstarted', word: 'Reading…', short: 'Reading…' };
    if (C.status && C.status.switching) return { cs: 'switching', word: `Changing from ${helmLabel(C.status.switching.from)} to ${helmLabel(C.status.switching.to)}`, short: 'Switching' };
    if (C.starting && C.starting.back) {
      const s = ((Date.now() - C.starting.at) / 1000).toFixed(1);
      return { cs: 'died', word: `Coming back, ${s} s · same conversation`, short: 'Coming back' };
    }
    if (C.starting || C.state === 'launching' || C.state === 'starting') {
      const s = C.starting ? ((Date.now() - C.starting.at) / 1000).toFixed(1) : null;
      return { cs: 'starting', word: s ? `Starting, ${s} s` : 'Starting', short: 'Starting' };
    }
    if (C.checking) return { cs: 'checking', word: 'Checking himself first · one turn', short: 'Checking himself' };
    if (stoppedByCheck()) return { cs: 'died', word: 'Stopped: he didn’t pass his self-check', short: 'Stopped' };
    if (C.state === 'dead') return { cs: 'died', word: `Stopped unexpectedly${Number.isFinite(C.stateAt) ? ` at ${atAgeC(C.stateAt)}` : ''}`, short: 'Stopped', html: true };
    if (C.gate) return { cs: 'gate', word: `Won’t start a turn: the usage gate${C.gate.pct ? ` at ${C.gate.pct}` : ''}`, short: `Won’t start${C.gate.pct ? ` · ${C.gate.pct}` : ''}` };
    const ex = activeEx();
    if (ex && ex.noack && !ex.hasit) return { cs: 'noack', word: 'Didn’t acknowledge your message', short: 'Not answering' };
    if (ex && ex.sent && !ex.hasit) {
      const s = Math.max(0, Math.floor((Date.now() - sentRx(ex)) / 1000));
      return { cs: 'ready', word: `Waiting for him to pick it up, ${s} s`, short: `Waiting, ${s} s` };
    }
    if (C.state === 'busy' || (ex && ex.hasit)) {
      if (C.busy && C.busy.step === 'tool' && C.tool) {
        const s = Math.max(0, Math.floor((Date.now() - (C.busy.since || C.tool.at)) / 1000));
        const tw = toolWords(C.tool.name);
        return { cs: 'step', word: `${cap1st(tw.long)}, ${s} s`, short: tw.short };
      }
      return { cs: 'replying', word: ex && !ex.replying ? 'Has your message' : 'Replying', short: 'Replying' };
    }
    if (C.state === 'idle') {
      if (C.backAt && Date.now() - C.backAt.at < 60000) return { cs: 'ready', word: `Ready. Back in ${ckMs(C.backAt.ms)}, same conversation.`, short: 'Ready' };
      return { cs: 'ready', word: 'Ready', short: 'Ready' };
    }
    const known = C.status && C.status.sessionId;
    if (C.status && C.status.enabled === false) return { cs: 'off', word: 'Off on the PC (the bridge’s setting)', short: 'Off' };
    return known ? { cs: 'off', word: 'Off. Asking starts him on the same conversation.', short: 'Off' } : { cs: 'notstarted', word: 'Not started. Asking starts him.', short: 'Not started' };
  };
  // A phone's header carries the short word; a desk's the whole sentence.
  const paintState = () => {
    const d = derive();
    // Only the header wears his state: each reply's orb keeps its own (a [data-cs] on any
    // ancestor would recolour every orb in the thread).
    if (head.dataset.cs !== d.cs) head.dataset.cs = d.cs;
    eorbState(d.cs);
    const st = head.querySelector('.st');
    const v = isDesk() ? (d.html ? d.word : esc(d.word)) : esc(d.short);
    if (st.dataset.v !== v) { st.dataset.v = v; st.innerHTML = v; }
    const al = `${DN}, ${st.textContent}. Show his details`;
    if (head.getAttribute('aria-label') !== al) head.setAttribute('aria-label', al);
    const rv = C.orders && C.orders.rev != null ? `Rules · rev ${C.orders.rev}` : 'Rules';
    rulesEls().forEach((b) => { if (b.textContent !== rv) b.textContent = rv; });
  };

  /* ---- the meta line: empty at rest; one plain sentence only near the limit ---- */
  // The model, the 5h / 7d numbers and what costs a turn live in his details
  // (Lenny, 2026-10-08: "I don't know what the hell all that means"). Under
  // the composer the meter speaks only when it is close to where CARL stops
  // (within 5 points, still under it — at or over it the composer's gate
  // already says so).
  const metaHtml = () => {
    const u = C.usage || {};
    if (!Number.isFinite(u.maxPct)) return '';
    const near = (v) => Number.isFinite(v) && v >= u.maxPct - 5 && v < u.maxPct;
    const over = (v) => Number.isFinite(v) && v >= u.maxPct;
    if (over(u.pct5h) || over(u.pct7d)) return '';
    if (near(u.pct5h)) return `<span class="hi">${DN}’s usage is near the limit for the next few hours, where he stops.</span>`;
    if (near(u.pct7d)) return `<span class="hi">${DN}’s usage is near this week’s limit, where he stops.</span>`;
    return '';
  };
  const paintMeta = () => { const h = metaHtml(); if (metaEl.dataset.v !== h) { metaEl.dataset.v = h; metaEl.innerHTML = h; } paintDet(); };

  /* ---- follow the newest words until he scrolls up; Latest once a screen away ---- */
  // Only his own scrolling stops the follow: a scroll that no wheel, touch,
  // key or pointer started (the follow itself, a reply growing) never does.
  // "Latest" shows only while he is a whole screen or more above the bottom.
  let following = true;
  let userAt = 0;
  const gapOf = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };
  const paintLatest = () => { const show = !following && gapOf() >= scroller.clientHeight; if (latest.hidden === show) latest.hidden = !show; };
  ['wheel', 'touchmove', 'pointerdown', 'keydown'].forEach((ev) => scroller.addEventListener(ev, () => { userAt = Date.now(); }, { passive: true }));
  scroller.addEventListener('scroll', () => {
    const gap = gapOf();
    if (gap < 4) following = true;
    else if (Date.now() - userAt <= 1000 && gap > 32) following = false;
    paintLatest();
  }, { passive: true });
  latest.onclick = () => { following = true; latest.hidden = true; scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }); };
  const follow = () => { if (following && gapOf() > 1) toBottom(); paintLatest(); };
  // The keyboard opening (the page shrinks), the composer growing, a reply
  // drawn: while he follows, the newest line stays in sight.
  const ro = 'ResizeObserver' in window ? new ResizeObserver(() => follow()) : null;
  if (ro) { ro.observe(scroller); ro.observe(threadEl); }

  /* ---- the thread ---- */
  const receiptsEl = () => {
    const ol = document.createElement('ol');
    ol.className = 'ck-rc'; ol.setAttribute('aria-label', 'Where your message is');
    ol.innerHTML = ['Sent', 'He has it', 'Replying', 'Done'].map((l, i) => `<li data-r="${i}"><b>${l}</b><span></span></li>`).join('');
    return ol;
  };
  const setR = (ol, i, cls, sub, label) => {
    const li = ol.children[i];
    if (li.className !== (cls || '')) li.className = cls || '';
    const s = li.lastChild; const v = sub == null ? '' : String(sub);
    if (s.textContent !== v) s.textContent = v;
    if (label && li.firstChild.textContent !== label) li.firstChild.textContent = label;
  };
  const newEx = (o) => {
    const ex = { kind: 'ex', clientMsgId: o.clientMsgId || null, saidId: o.saidId || null, text: o.text || '', askedAt: o.askedAt || Date.now(), past: !!o.past,
      sent: null, hasit: null, replying: null, done: null, hold: false, noack: null, failed: null, stopped: null, refusal: null, reply: null, lost: null,
      joinedTo: o.joinedTo || null, answeredWith: null, stopAck: null, fresh: !!o.fresh, client: o.client || null };
    const el = document.createElement('div');
    el.className = ex.joinedTo ? 'ck-q2' : 'ck-ex';
    if (ex.fresh) el.classList.add('fresh');
    if (ex.past) el.classList.add('past');
    // A message he sent from Telegram says so by its time; one from another device of his needs no word.
    const from = ex.client === 'telegram' ? '<span class="ck-from">from Telegram</span> · ' : '';
    el.innerHTML = `<div class="ck-you"><span class="ck-vh">You, </span>${from}<span>${atAge(ex.askedAt)}</span></div><div class="ck-q"></div>`;
    const qEl = el.querySelector('.ck-q');
    const attMatch = /^\[Attached files — uploaded to this machine, read them from these paths:\n([\s\S]*?)\]\n\n([\s\S]*)$/.exec(ex.text);
    if (attMatch) {
      const paths = attMatch[1].split('\n').map(l => l.replace(/^-\s*/, '').trim()).filter(Boolean);
      const userText = attMatch[2];
      let mediaHtml = '';
      const imgPaths = paths.filter(p => /\.(png|jpe?g|gif|webp|svg)$/i.test(p));
      const otherPaths = paths.filter(p => !/\.(png|jpe?g|gif|webp|svg)$/i.test(p));
      if (imgPaths.length) {
        mediaHtml += `<div class="ck-q-media">${imgPaths.map(p => {
          const u = resolveImgUrl(p);
          const fname = p.split(/[\\/]/).pop();
          return `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer"><img src="${esc(u)}" class="ck-q-img" alt="${esc(fname)}"></a>`;
        }).join('')}</div>`;
      }
      if (otherPaths.length) {
        mediaHtml += `<div class="ck-q-files">${otherPaths.map(p => {
          const fname = p.split(/[\\/]/).pop();
          return `<span class="ck-att-badge">📎 ${esc(fname)}</span>`;
        }).join('')}</div>`;
      }
      qEl.innerHTML = mediaHtml + `<div class="ck-q-txt">${esc(userText)}</div>`;
    } else {
      qEl.textContent = ex.text;
    }
    // His "Yes, do it" from a decision card (chat-look.js yesEcho): one short line, the action in his details, never the tags.
    ex.yes = yesEcho(ex.text);
    if (ex.yes) { qEl.classList.add('mu-yes'); qEl.textContent = YES_WORDS; }
    // The details column beside his own line (the swipe-left reveal): when, from where, what he said yes to -
    // and the receipts line (Sent / He has it / Replying / Done), which lives here since 2026-10-22, not under his words.
    qEl.insertAdjacentHTML('beforeend', detailsHtml([...(ex.yes ? [`Yes to: ${ex.yes.action}`] : []), dayClock(ex.askedAt), ...(ex.client === 'telegram' ? ['from Telegram'] : [])]));
    ex.rc = receiptsEl(); (qEl.querySelector('.mu-meta-in') || el).appendChild(ex.rc);
    ex.noteEl = document.createElement('div'); ex.noteEl.className = 'ck-note'; el.appendChild(ex.noteEl);
    ex.kidsEl = document.createElement('div'); ex.kidsEl.className = 'ck-kids'; el.appendChild(ex.kidsEl);
    ex.lar = mkLar();
    el.appendChild(ex.lar);
    // What happened to the turn after his words (a stop), as one quiet note under them — never inside a bubble.
    ex.endEl = document.createElement('div'); ex.endEl.className = 'ck-end'; el.appendChild(ex.endEl);
    ex.el = el;
    return ex;
  };
  // His reply's frame: the same for every route a reply arrives by (2026-10-24, Lenny: "how come you reply in different ways?").
  function mkLar() {
    const lar = document.createElement('div'); lar.className = 'ck-lar'; lar.hidden = true;
    lar.setAttribute('role', 'group'); lar.setAttribute('aria-label', DN);
    lar.innerHTML = `<span class="ck-orb" data-cs="ready">${CARL_MARK}</span><div class="ck-lc"><div class="ck-step" hidden></div><div class="ck-body"></div><div class="ck-sh"></div></div>`;
    return lar;
  }
  // A reply to a turn nobody typed (SuperCARL woke him when a worker finished): one quiet
  // note saying why he spoke, then his reply in the very same frame as an answer to you.
  const newSolo = (row, lead) => {
    const f = row.footer || {};
    const at = tsOf(row.ts);
    const ex = {
      kind: 'solo', solo: true, past: true, restored: true, saidId: null, askedAt: at, sourceId: `wake:${row.resultId || row.ts}`,
      reply: { text: String(row.text || ''), helm: f.helm || null, model: f.model || null, turnMs: f.turnMs, costUsdTurn: f.costUsdTurn, at },
      done: { status: 'success', ms: f.turnMs },
    };
    const el = document.createElement('div'); el.className = 'ck-ex ck-solo';
    const ln = mkLine(lead, '', at); ln.el.classList.add('ck-lead'); el.appendChild(ln.el);
    ex.lar = mkLar(); el.appendChild(ex.lar);
    ex.el = el;
    return ex;
  };
  // Summaries only flipped (from any chat's switch): every reply repaints, folded or whole.
  const onSummaries = () => items.forEach((it) => { if ((it.kind !== 'ex' && it.kind !== 'solo') || !it.lar) return; const b = it.lar.querySelector('.ck-body'); if (b) b.dataset.v = ''; paintEx(it); });
  document.addEventListener('mu-summaries', onSummaries);
  subs.push(() => document.removeEventListener('mu-summaries', onSummaries));
  const addItem = (it) => {
    items.push(it);
    if (it.kind === 'ex' && it.joinedTo) it.joinedTo.kidsEl.appendChild(it.el);
    else threadEl.appendChild(it.el);
    if (it.kind === 'ex' && it.saidId) bySaid.set(it.saidId, it);
  };
  const mkLine = (html, cls = '', at = null) => {
    const el = document.createElement('div');
    el.className = `ck-line mu-act ${cls}`.trim();
    el.innerHTML = actInner(html, at);
    return { kind: 'line', el };
  };
  // One activity note (chat-look's .mu-act): the words on one line, the time at its end.
  const actInner = (html, at = null) => `<span class="mu-act-t">${html}</span>${Number.isFinite(at) ? `<span class="mu-act-at ck-at">${atAge(at)}</span>` : ''}`;
  const actHtml = (html, cls = '', at = null) => `<div class="ck-line mu-act ${cls}">${actInner(html, at)}</div>`;
  // A line from a frame, placed before a message that is still waiting for op.say's reply.
  const line = (html, cls = '', at = null) => {
    const it = mkLine(html, cls, at);
    const waiting = items.find((x) => x.kind === 'ex' && !x.joinedTo && !x.saidId && !x.refusal && !x.past);
    if (waiting) { items.splice(items.indexOf(waiting), 0, it); threadEl.insertBefore(it.el, waiting.el); } else addItem(it);
    follow();
    return it;
  };

  // One reply's words: the body as markdown (marked + the app's sanitiser,
  // as the Sessions chat renders a reply), the bridge's cut marker, then the
  // plain-English part as a quieter paragraph at the end — never a box, never
  // a label. Each exchange keeps its last render, so a repaint that changes
  // nothing renders nothing.
  const replyHtml = (ex, text) => {
    const c = cutOf(text);
    const whole = c ? c.text : String(text || '');
    const { body, pe } = splitReply(whole);
    // A wake-up reply has no saidId; its desk row's result id names it, so its decision card binds the same way.
    const srcId = ex.saidId || ex.sourceId || null;
    const source = ex.reply && srcId && !ex.failed && !c ? {machine: S.machine, sessionId:'operator:forever', sourceId:srcId, sourceText:whole, origin:'carl-reply', at:ex.reply.at} : null;
    const mdKey = body + (source ? srcId : ':stream');
    if (ex._mdK !== mdKey) { ex._mdK = mdKey; ex._mdV = body ? md(resolveMarkdownMedia(body), source) : ''; }
    const main = ex._mdV ? `<div class="ck-md">${ex._mdV}</div>` : '';
    const cut = c ? `<p class="ck-cut">…[cut by the bridge${c.cut != null ? `, ${c.cut.toLocaleString()} chars` : ''}]</p>` : '';
    ex._pe = pe;
    const plain = pe ? `<div class="ck-pe"><p class="ck-pet">${esc(pe)}</p><span class="ck-pe-acts"><button class="ck-pe-copy" data-ck-pecopy aria-label="Copy" title="Copy">${COPY_ICO}</button><button class="ck-play" data-ck-play aria-label="Read it to me" title="Read it to me">${SPEAKER}</button></span></div>`
      : (whole.trim() ? `<div class="ck-pe ck-pe-bare"><span class="ck-pe-acts"><button class="ck-pe-copy" data-ck-pecopy aria-label="Copy the reply" title="Copy">${COPY_ICO}</button><button class="ck-play" data-ck-play aria-label="Read the reply to me" title="Read it to me">${SPEAKER}</button></span></div>` : '');
    return main + cut + plain;
  };
  // The stamp under a reply: how long it took, what it would have cost — the
  // bridge's own footer fields (turnMs, costUsdTurn). The model and the meter
  // live in his details.
  const stampLine = (ex) => {
    const r = ex.reply || {};
    const took = Number.isFinite(r.turnMs) ? r.turnMs : ex.done && Number.isFinite(ex.done.ms) ? ex.done.ms : null;
    const bits = [];
    // When he answered, on this phone's clock, like every session chat's reply.
    if (Number.isFinite(r.at)) bits.push(dayClock(r.at));
    if (r.helm && r.model) bits.push(`${r.model} via ${helmLabel(r.helm)}`);
    if (took != null) bits.push(`answered in ${ckMs(took)}`);
    bits.push(costWords(r.costUsdTurn));
    if (r.merged) bits.push('answered 2 messages');
    return bits.join(' · ');
  };
  // The same stamp with the plumbing, for his details: the model, took, cost, the meter.
  const stampBits = (ex) => {
    const r = ex.reply || {};
    const model = r.model || null;
    const fresh = !ex.past && !ex.restored;
    const bits = ['<span>Stamped by the bridge</span>'];
    bits.push(`<span class="sm">${model ? esc(model) : 'model not in the stamp'}${r.helm ? ` via ${esc(helmLabel(r.helm))}` : ''}</span>`);
    if (Number.isFinite(r.turnMs)) bits.push(`<span>took ${esc(ckMs(r.turnMs))}</span>`);
    bits.push(`<span>${esc(costWords(r.costUsdTurn))}</span>`);
    if (fresh) bits.push(`<span>5h ${esc(ckPct(C.usage && C.usage.pct5h))} · 7d ${esc(ckPct(C.usage && C.usage.pct7d))}, <span data-ck-usage>${esc(usageAge())}</span></span>`);
    if (r.merged) bits.push('<span>answered 2 messages</span>');
    return bits;
  };
  const newestStamp = () => {
    const ex = [...items].reverse().find((x) => x.kind === 'ex' && x.reply && (x.done || x.stopped || x.restored));
    return ex ? `${DN}’s newest reply: ${stampBits(ex).join(' · ')}.` : '';
  };

  function paintEx(ex) {
    if (ex.solo) { paintLar(ex); return; }
    const ol = ex.rc;
    const now = Date.now();
    setR(ol, 0, '', '', 'Sent');
    // Sent
    if (ex.refusal) setR(ol, 0, 'mute', 'not sent');
    else if (ex.queued && !ex.failed && !ex.stopped) setR(ol, 0, 'hold', 'saved on the PC', 'Queued');
    else if (ex.sent) setR(ol, 0, 'done', ex.sent.ackMs != null ? ckMs(ex.sent.ackMs) : '');
    else if (ex.lost) setR(ol, 0, 'wait', 'no answer yet');
    else setR(ol, 0, 'wait', '');
    // He has it
    if (ex.hasit) setR(ol, 1, 'done', ex.hasit.started ? '' : ex.hasit.weak ? 'by order' : ckMs(ex.hasit.echoMs), ex.hasit.started ? `${helmLabel(ex.hasit.helm || 'codex')} started it` : 'He has it');
    else if (ex.noack) setR(ol, 1, 'fail', processMode() ? 'no start receipt' : 'no echo in 10 s', 'Not received');
    else if (ex.stopped || ex.failed || ex.refusal) setR(ol, 1, 'mute', ex.refusal ? '' : 'not reached');
    else if (ex.sent) setR(ol, 1, 'wait', ex.joinedTo && isLive(ex.joinedTo) ? 'after the step' : `waiting ${Math.max(0, Math.floor((now - sentRx(ex)) / 1000))} s`);
    else setR(ol, 1, '', '');
    // Replying
    const owner = ex.answeredWith || ex;
    if (owner.replying) setR(ol, 2, 'done', owner === ex ? ckMs(ex.replying.ms) : 'same reply');
    else if (ex.stopped || ex.failed || ex.refusal || (ex.noack && !ex.hasit)) setR(ol, 2, 'mute', ex.refusal ? '' : 'not reached');
    else if (ex.hasit && !ex.done && !ex.hold) setR(ol, 2, 'wait', '');
    else setR(ol, 2, '', '');
    // Done — only this saidId in a done's saidIds; a held send is "still with him"
    if (ex.stopped) setR(ol, 3, 'stop', ex.stopped.atMs != null ? `at ${ckMs(ex.stopped.atMs)}` : '', 'Stopped');
    else if (ex.failed) setR(ol, 3, 'fail', ex.failed.reason || '', 'Failed');
    else if (ex.done) setR(ol, 3, 'done', Number.isFinite(ex.done.ms) ? ckMs(ex.done.ms) : '', 'Done');
    else if (ex.hold) setR(ol, 3, 'hold', '', 'Still with him');
    else if ((owner.replying || ex.hasit) && !ex.refusal) setR(ol, 3, 'wait', '', 'Done');
    else setR(ol, 3, ex.refusal || (ex.noack && !ex.hasit) ? 'mute' : '', ex.refusal || (ex.noack && !ex.hasit) ? 'not reached' : '', 'Done');
    // The receipts line gives way to the stamp once the reply (or the reply
    // that answered it) is done; a restored exchange shows only its stamp; a
    // refused message has none (its note says, in words, that it was not sent).
    const rcGone = ex.past || !!ex.refusal || (!!ex.done && !!(ex.reply || ex.answeredWith) && !ex.stopped && !ex.failed);
    if (ol.hidden !== rcGone) ol.hidden = rcGone;
    // His bubble is on the page the moment he sends; it reads a little quieter until the bridge has it.
    const qb = ex.el.querySelector(':scope > .ck-q');
    const sending = !ex.past && !ex.sent && !ex.hasit && !ex.done && !ex.failed && !ex.refusal && !ex.stopped && !ex.queued && !ex.reply;
    if (qb && qb.hasAttribute('data-sending') !== sending) { if (sending) qb.setAttribute('data-sending', ''); else qb.removeAttribute('data-sending'); }

    // The note under his words: a weak echo, a refusal, no acknowledgement, a hold, a mid-step second message.
    let note = '';
    if (ex.lost && !ex.refusal) {
      // op.say got no answer (a timeout, a dropped socket): the phone can't
      // tell whether it reached him, so it says only that, and asks the desk.
      note = `<div class="ck-box amb" role="status"><div class="ft1">No answer from the bridge yet</div><p>This phone asked the bridge to send it at ${atAgeC(ex.lost.at)} and heard nothing back. It may have reached ${DN}; this updates if it did.&ensp;<button class="ck-btn sm" data-ck-check>Check again</button></p></div>`;
    } else if (ex.refusal && ex.refusal.norecord) {
      note = `<div class="ck-box"><p><b>Not sent.</b> The bridge has no record of it, so it didn’t reach ${DN}. Ask again to send it.</p></div>`;
    } else if (ex.refusal && ex.refusal.local) {
      note = `<div class="ck-box"><p><b>Not sent.</b> This phone got no answer from the bridge when it asked it to start ${DN}, so your message never went out.</p></div>`;
    } else if (ex.refusal) {
      if (ex.refusal.gate) {
        const r = ex.refusal;
        const reset = Number.isFinite(r.resetsAt) ? ` It resets at ${esc(dayClock(r.resetsAt))}, <span data-ck-in="${r.resetsAt}">${esc(inWords(r.resetsAt))}</span>.` : '';
        note = `<div class="ck-box amb"><div class="ft1">Not sent: the usage gate</div><p>The bridge said, word for word: <q>${esc(r.reason)}</q>.${reset}</p><p>The board is read by the bridge, not by ${DN}, so it stays live.</p></div>`;
      } else if (ex.refusal.selfcheck) {
        note = `<div class="ck-box bad"><div class="ft1">He didn’t pass his self-check, so your message wasn’t sent</div>${verdictHtml(ex.refusal.verdict)}<p>The bridge stopped him. Nothing is retried; start him again when you’re ready and he checks himself again first.</p></div>`;
      } else note = `<div class="ck-box"><p><b>Not sent.</b> The bridge said, word for word: <q>${esc(ex.refusal.reason)}</q></p></div>`;
    } else if (ex.failed && !ex.hasit) {
      note = `<div class="ck-box"><p><b>Not answered.</b> ${DN} stopped before he picked it up. The bridge said: <q>${esc(ex.failed.reason || 'failed')}</q>. Ask again when he’s back.</p></div>`;
    } else if (ex.noack && !ex.hasit && !ex.past) {
      note = `<div class="ck-box amb" role="status"><div class="ft1">brain did not acknowledge</div><p>The bridge wrote your message to ${DN} at ${atAgeC(ex.noack.sentAt || ex.askedAt)}. He hasn’t echoed it back in 10 s. The bridge can’t tell from here why he didn’t pick it up; if he does, this updates.</p><p>A restart keeps this conversation.&ensp;<button class="ck-btn sm" data-ck-restart>Restart ${DN}</button></p></div>`;
    } else if (ex.joinedTo && !ex.hasit && !ex.done && ex.sent && isLive(ex.joinedTo)) {
      // Two lines and one row: what is happening, then Send now beside what it does.
      const t = C.busy && C.busy.step === 'tool' && C.tool ? ` (${esc(toolWords(C.tool.name).long)}, <span data-ck-for="${C.busy.since || C.tool.at}">${esc(dur((now - (C.busy.since || C.tool.at)) / 1000))}</span>)` : '';
      note = `<div class="ck-line mu-act ck-mid"><span class="mu-act-t">Carl’s busy right now${t}. Your message goes in when he pauses. He’ll answer in a new reply.</span></div><div class="ck-acts2"><span class="ck-now"><button class="ck-btn sm" data-ck-now>Send now</button><small>Stops this reply; starts yours next.</small></span></div>`;
    } else if (ex.joinedTo && ex.answeredWith) note = actHtml('It went in when the step ended. One reply answers both.');
    else if (ex.joinedTo && ex.hasit && !ex.done && !ex.stopped) note = actHtml('It went in when the step ended.');
    else if (ex.queued && !ex.failed && !ex.stopped) note = actHtml('Queued. Saved on the PC for a separate reply after the current turn. You can leave this chat.');
    else if (ex.hold) note = ex.switching
      ? actHtml('Changing engines. Your message is waiting and will continue when the change is complete.')
      : actHtml('Still with him. His last reply didn’t provably answer this message, so it isn’t marked done. A later reply closes it.');
    if (!ex.past && ex.hasit && ex.hasit.weak && !note) note = actHtml('He has it: matched by order, not text.');
    if (ex.noteEl.dataset.v !== note) { ex.noteEl.dataset.v = note; ex.noteEl.innerHTML = note; bindNote(ex); }

    // CARL's side: his orb, the step, the words, the stamp. A follow-up
    // answered in its OWN turn (not merged into the first reply) gets its own.
    const ownTurn = !!ex.joinedTo && !ex.answeredWith && !!(ex.reply || ex.replying || ex.stopped);
    const showLar = (!!(ex.hasit || ex.reply || ex.stopped || (ex.done && !ex.answeredWith)) && !ex.joinedTo) || ownTurn;
    // A stop is a note under the turn, in the same quiet style as every other note — never red words in a bubble.
    let endH = '';
    if (ex.stopped && showLar) {
      const was = ex.stopTool ? ` while he was ${esc(toolWords(ex.stopTool).long)}` : '';
      const after = ex.stopped.atMs != null ? `, ${esc(ckMs(ex.stopped.atMs))} after you asked` : '';
      const took = ex.stopAck && Number.isFinite(ex.stopAck.ms) ? `; it took ${esc(ckMs(ex.stopAck.ms))}` : '';
      const then = ex.hasit && ex.hasit.started ? `The ${esc(helmLabel(ex.hasit.helm || 'codex'))} process ended; his conversation is saved, restart him to continue.` : `${DN} is still on, on the same conversation. Ask again any time.`;
      endH = actHtml(`Stopped by you${was}${after}${took}. ${then}`, 'stop', Number.isFinite(ex.stopped.at) ? ex.stopped.at : null);
    }
    if (ex.endEl && ex.endEl.dataset.v !== endH) { ex.endEl.dataset.v = endH; ex.endEl.innerHTML = endH; }
    paintLar(ex, showLar);
  }
  // His reply in its frame. Every route ends here — an answer to you, a reply
  // restored from the desk, Earlier, a wake-up turn — so they all read the same.
  function paintLar(ex, showLar = true) {
    const now = Date.now();
    const live = !ex.past && !ex.done && !ex.stopped && !ex.failed && !ex.hold;
    let sh = '';
    if (live && C.busy && C.busy.step === 'tool' && C.tool && C.turn && C.turn.ex === ex) sh = `<i></i>${esc(cap1st(toolWords(C.tool.name).long))}, ${Math.max(0, Math.floor((now - (C.busy.since || C.tool.at)) / 1000))} s`;
    let bh;
    if (ex.reply && ex.reply.text != null) bh = replyHtml(ex, ex.reply.text);
    else if (ex.streamed) bh = replyHtml(ex, ex.streamed);
    else bh = '';
    // Still thinking, no words yet: a spinner and a word, never an empty bubble.
    if (!sh && !bh && live && (ex.hasit || ex.replying)) sh = '<i></i>Thinking';
    // No words and nothing in progress (a stopped or aborted turn): no bubble at all — the note says what happened.
    const show = showLar && !!(bh || sh);
    ex.lar.hidden = !show;
    if (!show) {
      // Nothing to show: and nothing left behind in it either (a held send never keeps the turn's streamed words).
      const b0 = ex.lar.querySelector('.ck-body');
      if (b0.dataset.v) { b0.dataset.v = ''; b0.innerHTML = ''; }
      return;
    }
    const orb = ex.lar.querySelector('.ck-orb');
    const cs = ex.done || ex.stopped || ex.past ? 'done' : C.busy && C.busy.step === 'tool' ? 'step' : 'replying';
    if (orb.dataset.cs !== cs) orb.dataset.cs = cs;
    const step = ex.lar.querySelector('.ck-step');
    step.hidden = !sh; if (step.className !== 'ck-step') step.className = 'ck-step';
    if (step.innerHTML !== sh) step.innerHTML = sh;
    const body = ex.lar.querySelector('.ck-body');
    if (body.dataset.v !== bh) {
      body.dataset.v = bh; body.innerHTML = bh;
      liftPlainEnglish(body);   // a plain-English fence the regex missed still reads as prose, never a scrolling code box
      enrich(body);             // chart and csv fences, styled tables (chat-rich.js); media cards are the bridge's
      if ((ex.done || ex.past) && ex.reply && !ex.lar.nextElementSibling) offerQuickReplies(body, { bubbleSel: '.ck-md', textOf: () => ex.reply.text, send: (o) => { inp.value = o; if (sendBtn && !sendBtn.hidden) onSend(); else onAsk(); } });
      foldReply(body, ex._pe || '');   // Summaries only: folded to its plain-English part (a decision card stays in view)
      if (ex.reply && !ex._landed) {
        ex._landed = true;
        if (Date.now() - (Number(ex.reply.at) || 0) < 20000) {
          try { eorb && eorb.pulse && eorb.pulse(); } catch { /* fine */ }
          body.querySelectorAll('.ck-md > *, .ck-pe').forEach((n, i) => n.style.setProperty('--i', String(Math.min(i, 14))));
          body.classList.add('ck-elec');
          setTimeout(() => body.classList.remove('ck-elec'), 2600);
        }
      }
      const pl = body.querySelector('[data-ck-play]');
      if (pl) pl.onclick = () => { const words = ex.reply ? ex.reply.text : ex.streamed || ''; const whole = cutOf(words) ? cutOf(words).text : words; const pe = splitReply(whole).pe || whole; import('./views/aloud.js?v=10').then((m) => m.readAloud && m.readAloud(pe)).catch(() => {}); };
      const pc = body.querySelector('[data-ck-pecopy]');
      if (pc) pc.onclick = async () => {
        const words = ex.reply ? ex.reply.text : ex.streamed || '';
        const wholeText = cutOf(words) ? cutOf(words).text : words;
        const peText = splitReply(wholeText).pe || wholeText;
        let ok = false;
        try { await navigator.clipboard.writeText(peText); ok = true; } catch { ok = false; }
        pc.classList.toggle('ok', ok);
        pc.innerHTML = ok ? CHECK_ICO : COPY_ICO;
        pc.setAttribute('aria-label', ok ? 'Copied' : 'Could not copy');
        clearTimeout(pc._ckT);
        pc._ckT = setTimeout(() => { pc.classList.remove('ok'); pc.innerHTML = COPY_ICO; pc.setAttribute('aria-label', 'Copy'); }, 1600);
      };
      decorateCodeBlocks(body);
    }
    const shost = ex.lar.querySelector('.ck-sh');
    const stamp = ex.reply && (ex.done || ex.restored) && !ex.stopped ? `<p class="ck-stamp"${ex.reply.model ? ` title="${esc(ex.reply.model)}"` : ''}>${esc(stampLine(ex))}</p>` : '';
    if (shost.dataset.v !== stamp) {
      shost.dataset.v = stamp; shost.innerHTML = stamp;
      // The same facts, one per line, in the details column the swipe-left reveals beside his reply.
      setMeta(ex.lar, stamp ? metaBits(stampLine(ex)) : []);
    }
    paintDet();
  }
  const inWords = (ts) => { const s = (ts - Date.now()) / 1000; return s <= 0 ? 'now' : `in ${dur(s)}`; };
  // Each failure in a plain sentence on the face; the bridge's own detail,
  // word for word, stays in his details (Self-check row).
  const failWords = (x) => {
    const n = x.name ? esc(x.name) : '';
    switch (x.check) {
      case 'denied': return `He still had <b>${n}</b>, which his check expects to be blocked.`;
      case 'denied-attempt': return `He was able to run <b>${n}</b>, which his check expects to be blocked.`;
      case 'builder': return `He was missing <b>${n}</b>, which he needs to work.`;
      case 'apiKeySource': return 'He could have used a paid key instead of your subscription.';
      case 'permissionMode': return 'He wasn’t in the mode the bridge starts him in.';
      case 'mcp': return 'His door to the board wasn’t connected.';
      case 'complete': return 'His check reply didn’t finish.';
      case 'result': return 'His check turn didn’t end cleanly.';
      case 'init': return 'His check never saw his list of tools.';
      default: return `His check on <b>${n || esc(x.check || '?')}</b> failed.`;
    }
  };
  const verdictHtml = (v) => {
    if (!v) return '';
    const f = Array.isArray(v.failures) ? v.failures : [];
    const li = f.map((x) => `<li>${failWords(x)}</li>`).join('');
    return f.length ? `<ul>${li}</ul><p>The bridge’s own words are in ${DN}’s details.&ensp;<button class="ck-btn sm" data-ck-details>His details</button></p>` : '';
  };
  function bindNote(ex) {
    const n = ex.noteEl;
    const c = n.querySelector('[data-ck-check]'); if (c) c.onclick = () => lookupDesk();
    const r = n.querySelector('[data-ck-restart]'); if (r) r.onclick = () => restart();
    const w = n.querySelector('[data-ck-now]'); if (w) w.onclick = () => sendNow(ex);
    const d = n.querySelector('[data-ck-details]'); if (d) d.onclick = () => openDetails();
  }

  /* ---- the tail: on an empty conversation, what he can do and three starters ---- */
  const paintTail = () => {
    const h = tailHtml();
    if (tailEl.dataset.v === h) return;
    tailEl.dataset.v = h; tailEl.innerHTML = h;
    tailEl.querySelectorAll('[data-q]').forEach((b) => { b.onclick = () => { inp.value = b.dataset.q; grow(); paintComposer(); inp.focus(); }; });
  };
  const tailHtml = () => {
    if (C.supported === false || C.deskOk === false) return `<p class="ck-old">${esc(OLD_BRIDGE)}</p>`;
    if (C.supported == null || items.some((x) => x.kind === 'ex')) return '';
    const pc = esc(S.machine || 'the PC');
    // True since slice 5: he messages a session only through the gate, and only the ones you allow.
    return `<p class="ck-can">${DN} sees every session on ${pc} and works like any session you run: commands, files, the web. <b>Messaging a session:</b> only the ones you allow (your rules). <b>Not yet:</b> tapping your phone, timers.</p>
      <div class="ck-sugs">${['What’s running and what’s stuck?', 'Which ones finished in the last two hours?', 'What needs my OK?'].map((q) => `<button class="ck-sug" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>`;
  };

  /* ---- Earlier: a longer tail of the desk record, the older rows on top ---- */
  const paintEarlier = () => {
    let h = '';
    if (earlierBusy) h = '<button class="ck-chip ck-early" disabled>Reading earlier messages…</button>';
    else if (deskMore) h = '<button class="ck-chip ck-early" data-ck-earlier>Earlier</button>';
    else if (C.deskOk && deskCapped) h = '<span class="ck-early-note">Anything older is too long to load in one go.</span>';
    else if (C.deskOk && items.some((x) => x.kind === 'ex')) h = `<span class="ck-early-note">This is where your conversation with ${DN} began.</span>`;
    if (earlierEl.dataset.v === h) return;
    earlierEl.dataset.v = h; earlierEl.innerHTML = h;
    const b = earlierEl.querySelector('[data-ck-earlier]');
    if (b) b.onclick = () => loadEarlier();
  };
  const rowKey = (r) => JSON.stringify(r);
  async function loadEarlier() {
    if (earlierBusy || !deskMore) return;
    earlierBusy = true; paintEarlier();
    const want = deskTail + CK_TAIL;
    const d = await call('op.desk', { tail: want }, CK_WAIT.desk);
    earlierBusy = false;
    if (!d || d.ok !== true) {
      C.note = { text: `Earlier messages couldn’t be read. The bridge said: ${(d && d.reason) || '(no reason)'}`, cls: 'amb' };
      paintEarlier(); paintComposer(); return;
    }
    const rows = Array.isArray(d.turns) ? d.turns : [];
    deskTail = want;
    deskCapped = !!d.truncated;
    deskMore = rows.length >= want && !d.truncated;
    const at = deskRows.length ? rows.findIndex((r) => rowKey(r) === rowKey(deskRows[0])) : rows.length;
    if (at > 0) {
      // Keep his place: whatever was on screen stays where it was.
      const h0 = scroller.scrollHeight; const t0 = scroller.scrollTop;
      prepend(rows.slice(0, at), d.states || {});
      scroller.scrollTop = t0 + (scroller.scrollHeight - h0);
    } else if (at < 0) {
      // The record no longer lines up with what is drawn (rewritten under us): draw it whole again.
      deskRows = rows;
      rebuild(rows, d.states || {});
    }
    paintEarlier();
  }

  /* ---- the composer ---- */
  const grow = () => { inp.style.height = 'auto'; inp.style.height = `${Math.min(120, inp.scrollHeight + 2)}px`; };
  // The reply slot (Stop, Send) holds while his message is with CARL; a message
  // he never echoed (noack) gives the slot back to Ask.
  const replying = () => { const ex = activeEx(); return (processMode() && C.state === 'busy') || (!!ex && !!ex.sent && !ex.joinedTo && !(ex.noack && !ex.hasit)); };
  function paintComposer() {
    const has = !!inp.value.trim();
    const off = (!S.online && S.wsReady) || C.supported === false;
    inp.disabled = off;
    inp.placeholder = !S.online && S.wsReady ? `The PC is offline, so ${DN} can’t hear you. Nothing you type here is sent.`
      : C.supported === false ? 'This bridge predates the desk. Nothing you type here is sent.'
        : replying() ? (processMode() ? 'Next message' : 'Add to this') : isDesk() ? `Ask ${DN} in your own words` : `Ask ${DN}`;
    const switching = !!C.status?.switching;
    const busyFlow = !!(C.sending || C.starting || C.checking || switching);
    const rep = replying();
    // Stopped by a failed self-check: asking stays off until he is restarted (the thread says why).
    const checkStop = stoppedByCheck() && !C.starting;
    askBtn.hidden = off || rep || switching;
    askBtn.disabled = busyFlow || checkStop;
    askBtn.classList.toggle('go', has && !busyFlow && !checkStop);
    sendBtn.hidden = off || !rep || switching;
    sendBtn.disabled = busyFlow || (!has && !attachments.some(a => a.done));
    stopBtn.hidden = !rep && !switching;
    // The composer speaks only of the composer: starting, checking, coming back, or asking being off.
    // What happened to him — a gate refusal, a death, the failed check itself — is said once, in the
    // thread, which is the record.
    let box = '';
    if (C.starting) {
      box = `<div class="ck-prog${C.starting.back ? ' bad' : ''}"><i data-ck-prog></i></div><p class="ck-cnote">${C.starting.back
        ? `<b>Coming back</b>, <span data-ck-for="${C.starting.at}">0 s</span>: the bridge is starting ${DN} on the same conversation. Nothing you type is lost.`
        : `Starting ${DN}${C.starting.resume ? ' on the same conversation' : ''}. About ${CK_COLD_S} s on the PC.`}</p>`;
    } else if (C.checking) {
      box = `<div class="ck-prog"><i data-ck-prog></i></div><p class="ck-cnote"><b>Checking himself first · one turn.</b> Your message waits until he passes.</p>`;
    } else if (checkStop) {
      box = `<p class="ck-cnote">Asking is off until he’s restarted.&ensp;<button class="ck-btn sm" data-ck-back>Start ${DN} again</button></p>`;
    }
    if (boxEl.dataset.v !== box) {
      boxEl.dataset.v = box; boxEl.innerHTML = box;
      const b = boxEl.querySelector('[data-ck-back]'); if (b) b.onclick = () => restart();
      tickProg();
    }
    const n = C.note ? C.note : null;
    const nh = n ? `${esc(n.text)}${n.retry ? '&ensp;<button type="button" class="ck-btn sm" data-ck-retry>Tap to retry</button>' : ''}` : '';
    if (cnote.dataset.v !== nh) {
      cnote.dataset.v = nh; cnote.innerHTML = nh; cnote.className = `ck-cnote${n && n.cls ? ` ${n.cls}` : ''}`;
      const rb = cnote.querySelector('[data-ck-retry]'); if (rb) rb.onclick = () => { C.note = null; paintComposer(); onAsk(); };
    }
    paintMeta();
  }
  const tickProg = () => {
    const p = boxEl.querySelector('[data-ck-prog]');
    if (!p) return;
    if (C.starting) p.style.transform = `scaleX(${Math.min(0.95, (Date.now() - C.starting.at) / (CK_COLD_S * 1000 * 1.6)).toFixed(3)})`;
    else if (C.checking) p.style.transform = `scaleX(${Math.min(0.95, (Date.now() - C.checking.at) / 15000).toFixed(3)})`;
  };
  grow();
  inp.addEventListener('input', () => { grow(); paintComposer(); });
  inp.addEventListener('draftchange', () => { grow(); paintComposer(); });
  inp.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (replying()) onSend(); else onAsk(); }
  });
  askBtn.onclick = () => onAsk();
  sendBtn.onclick = () => onSend();
  stopBtn.onclick = () => onStop();

  // 2026-10-24: the draft keeps each picked file's upload (composer-draft.js), so leaving the page
  // and coming back — or a reload — puts the chips back, still sendable. A file the machine never got
  // comes back as a "lost" chip: a tap on it picks it again.
  const attachments = composerDraft.savedAttachments();
  const attachNotReady = () => { const lost = attachments.find((a) => a.lost); return lost ? `${lost.name} is not attached any more: tap its chip to pick it again, or remove it before sending.` : 'Wait for uploads to finish, or remove failed attachments before sending.'; };
  const attWord = (a) => (a.done ? '' : a.lost ? ' · not attached, tap to pick again' : a.failed ? ' · failed' : a.waiting ? ' · still uploading' : ` · ${a.pct || 0}%`);
  const drawAttachTray = () => {
    if (!attachTray) return;
    paintComposer();
    composerDraft.files(attachments);
    attachTray.hidden = attachments.length === 0;
    attachTray.innerHTML = attachments.map((a, i) => `
      <span class="ck-attach-pill ${a.failed || a.lost ? 'red' : a.done ? 'blue' : 'amber'}" data-att="${i}"${a.lost ? ' data-lost role="button" tabindex="0"' : ''} title="${esc(a.done ? `${a.name} is on the machine and goes with your next message` : a.lost ? `${a.name} never reached the machine. Tap to pick it again.` : a.name)}">
        <span>📎</span>
        <span class="nm">${esc(a.name)}</span>
        <span class="st">${attWord(a)}</span>
        <button type="button" class="rm" aria-label="Remove ${esc(a.name)}" data-rm="${i}">✕</button>
      </span>
    `).join('');
    attachTray.querySelectorAll('[data-rm]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        attachments.splice(+btn.dataset.rm, 1);
        drawAttachTray();
      };
    });
    attachTray.querySelectorAll('[data-lost]').forEach((chip) => {
      const repick = () => { attachments.splice(+chip.dataset.att, 1); drawAttachTray(); fileInput?.click(); };
      chip.onclick = repick;
      chip.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); repick(); } };
    });
  };
  // An upload this page started before he left finishes in the background: its chip turns blue.
  subs.push(composerDraft.onFiles((files) => {
    let changed = false;
    for (const f of files || []) {
      const a = f && f.id && attachments.find((x) => x.id === f.id);
      if (a && a.waiting && f.state === 'done' && f.path) { Object.assign(a, { done: true, waiting: false, path: f.path, size: f.size || a.size, pct: 100 }); changed = true; }
      else if (a && a.waiting && (f.state === 'failed' || f.state === 'lost')) { Object.assign(a, { waiting: false, failed: f.state === 'failed', lost: f.state === 'lost' }); changed = true; }
    }
    if (changed) drawAttachTray();
  }));
  if (attachments.length) queueMicrotask(() => { if (wtView.isConnected) drawAttachTray(); });   // the restored chips, once the desk is built

  const uploadFile = async (f, att) => {
    const end = await uploadToMachine(f, (pct) => {
      att.pct = pct;
      drawAttachTray();
    });
    att.path = end.path;
    att.size = end.size;
    att.done = true;
    drawAttachTray();
  };

  const handleAddFile = async (f) => {
    const att = { name: f.name || 'attachment', size: f.size || 0, pct: 0, done: false, failed: false, path: null };
    attachments.push(att);
    drawAttachTray();
    try {
      await uploadFile(f, att);
    } catch (e) {
      att.failed = true;
      drawAttachTray();
    }
  };

  if (fileInput) {
    fileInput.onchange = async () => {
      const files = [...(fileInput.files || [])];
      fileInput.value = '';
      for (const f of files) {
        await handleAddFile(f);
      }
    };
  }
  if (attachBtn) {
    attachBtn.onclick = () => fileInput?.click();
  }
  // Create, Modes, Quick and Search: the same tools every chat has (chat-shell.js and friends); CARL's mic is talk.js's.
  const createBtn = root.querySelector('#ckCreate');
  if (createBtn) createBtn.onclick = () => createMediaDraft(inp);
  const modesBar = mountModesBar(root.querySelector('#ckModesBar'), inp, root.querySelector('#ckModes'));
  root.querySelector('#ckQuick').onclick = () => openQuickReplyPicker(() => { const ex = C.exes && C.exes.length ? C.exes[C.exes.length - 1] : null; if (ex) paintLar(ex); });
  // His whole archive, every part, through the bridge's recall door with his key.
  root.querySelector('#ckRecall').onclick = () => openRecallSheet({ title: `Search ${DESK_NAME}'s chat`, scopeNote: 'Every archived part of this conversation on the machine.', search: async (query, any) => {
    const r = await req('recall.search', { key: 'operator-carl', query, any, limit: 12 }, 30000);
    if (r.error) throw new Error(r.error);
    return { matches: (r.matches || []).map((m) => ({ when: `part ${m.part} · turn ${m.idx}${m.ts ? ` · ${new Date(m.ts).toLocaleDateString()}` : ''}`, who: m.role === 'user' ? 'you' : DESK_NAME, text: m.text })), total: r.totalTurns, note: r.relaxed ? 'relaxed to any-term' : '' };
  } });

  const onPaste = async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length) {
      e.preventDefault();
      for (const f of files) {
        const name = f.name && f.name !== 'image.png' ? f.name : `screenshot-${Date.now().toString(36)}.png`;
        const namedFile = f.name && f.name !== 'image.png' ? f : new File([f], name, { type: f.type || 'image/png' });
        await handleAddFile(namedFile);
      }
    }
  };
  inp.addEventListener('paste', onPaste);
  scroller.addEventListener('paste', onPaste);

  /* ---- the wire: replies ---- */
  const call = async (verb, payload, wait) => {
    try { return await req(verb, payload, wait); } catch (e) {
      if (isUnknown(e)) return { ok: false, status: 'unknown', reason: OLD_BRIDGE };
      return { ok: false, status: 'error', reason: reqErrorText(e, verb) };
    }
  };
  const gateOf = (r) => {
    if (!r || r.ok) return null;
    if (!/usage gate|usage unread/.test(String(r.reason || ''))) return null;
    const m = /at (\d+)%/.exec(r.reason || '');
    const rs = tsOf(r.resetsAt);
    return { reason: r.reason, resetsAt: Number.isFinite(rs) ? rs : null, at: Date.now(), pct: m ? `${m[1]}%` : null };
  };
  const takeStatus = (s) => {
    if (!s) return;
    C.status = s;
    if (s.state) C.state = s.state === 'not loaded' ? null : s.state;
    if (s.usage) C.usage = { ...s.usage, at: Number.isFinite(tsOf(s.usage.at)) ? tsOf(s.usage.at) : null };
    if (s.seam) C.seam = s.seam;
  };
  const needsStart = () => !C.state || ['off', 'dead', 'stopped-by-selfcheck'].includes(C.state);

  async function ensureStarted(ex) {
    if (!needsStart()) return true;
    const resume = !!(C.status && C.status.sessionId);
    C.starting = { at: Date.now(), resume, back: C.state === 'dead' };
    C.gate = null; paintAll();
    const r = await call('op.start', { ...(processMode() && !resume ? { helm: C.status.helm } : {}), ...(resume ? { resume: true } : {}) }, CK_WAIT.start);
    const back = C.starting && C.starting.back;
    const t0 = C.starting ? C.starting.at : Date.now();
    C.starting = null;
    if (!r || r.ok !== true) {
      const g = gateOf(r);
      if (g) C.gate = g;
      if (ex) { ex.refusal = { reason: (r && r.reason) || '(the bridge sent no reason)', gate: !!g, resetsAt: g && g.resetsAt, local: !!(r && r.status === 'error') }; paintEx(ex); }
      else C.note = { text: `${DN} didn’t start. The bridge said: ${(r && r.reason) || '(no reason)'}`, cls: 'amb' };
      paintAll();
      return false;
    }
    if (back) C.backAt = { at: Date.now(), ms: Date.now() - t0 };
    if (r.sessionId) C.status = { ...(C.status || {}), sessionId: r.sessionId };
    if (C.state === 'off' || C.state === 'dead' || !C.state) C.state = 'starting';
    paintAll();
    return true;
  }
  async function selfCheck() {
    C.checking = { at: Date.now() };
    paintAll();
    const waitFor = new Promise((resolve) => {
      verdictWait = resolve;
      setTimeout(() => { if (verdictWait === resolve) { verdictWait = null; resolve(null); } }, CK_WAIT.verdict);
    });
    // A fresh nonce every time: a retried message must never get an earlier
    // self-check's remembered receipt back with no turn run.
    const r = await call('op.say', { selfCheck: true, clientMsgId: `check-${ckUuid()}` }, CK_WAIT.say);
    if (!r || r.ok !== true) { verdictWait = null; C.checking = null; paintAll(); return { ok: false, reason: (r && r.reason) || '(no reason)' }; }
    const v = await waitFor;
    C.checking = null;
    paintAll();
    if (!v) return { ok: false, reason: 'no self-check verdict arrived' };
    return { ok: v.ok === true, verdict: v };
  }
  const SC_REFUSAL = /has not passed the self-check/;
  async function deliver(ex) {
    let r = await call('op.say', { text: ex.text, clientMsgId: ex.clientMsgId }, CK_WAIT.say);
    if (r && r.ok !== true && SC_REFUSAL.test(String(r.reason || ''))) {
      const sc = await selfCheck();
      if (!sc.ok) {
        ex.refusal = sc.verdict ? { reason: 'self-check failed', selfcheck: true, verdict: sc.verdict } : { reason: sc.reason };
        restoreDraft(ex);
        savePending(null); paintEx(ex); paintAll();
        return;
      }
      r = await call('op.say', { text: ex.text, clientMsgId: ex.clientMsgId }, CK_WAIT.say);
    }
    if (r && r.status === 'error') {
      // No answer (a timeout, a dropped socket) is not the bridge's word: the
      // message may have gone out. Kept unbound; the desk is asked by its
      // clientMsgId (the pending record keeps it for a retry).
      ex.lost = { reason: r.reason || null, at: Date.now() };
      paintEx(ex); paintAll();
      return;
    }
    if (!r || r.ok !== true) {
      const g = gateOf(r);
      if (g) C.gate = g;
      ex.refusal = { reason: (r && r.reason) || '(the bridge sent no reason)', gate: !!g, resetsAt: g && g.resetsAt };
      restoreDraft(ex);
      savePending(null);
      paintEx(ex); paintAll();
      return;
    }
    savePending(null);
    C.gate = null;
    ex.lost = null;
    if (r.saidId) { composerDraft.accepted(ex.draftTicket); bind(ex, r.saidId); }
    if (r.saidId && ex.draftTicket) {
      for (const att of ex.draft.attachments) { const i = attachments.indexOf(att); if (i >= 0) attachments.splice(i, 1); }
      drawAttachTray();
    }
    if (r.queued && !ex.sent && !ex.hasit && !ex.done) ex.queued = true;
    if (r.sent && !ex.sent) ex.sent = { ackMs: Number.isFinite(r.ackMs) ? r.ackMs : null, at: Number.isFinite(tsOf(r.sentAt)) ? tsOf(r.sentAt) : Date.now(), rx: Date.now(), bridge: Number.isFinite(tsOf(r.sentAt)) };
    paintEx(ex); paintAll();
    // A repeat (this clientMsgId already went out, e.g. after a dropped reply)
    // carries no receipts: they come from the desk's record of that saidId.
    if (r.repeat && r.saidId) lookupDesk([ex]);
  }
  function bind(ex, saidId) {
    composerDraft.accepted(ex.draftTicket);
    ex.saidId = saidId;
    bySaid.set(saidId, ex);
    const q = buffered.get(saidId);
    if (q) { buffered.delete(saidId); q.forEach((m) => onFrame(m, true)); }
    // Frames still waiting were not this page's own: another client's message. Read the desk for it.
    if (!catching && foreignWaiting()) catchUp();
  }
  async function freshChat() {
    if (!confirm(`Start a fresh conversation with ${DN}? Your rules and his notes stay; only his working memory starts over.`)) return;
    inp.value = ''; try { inp.dispatchEvent(new Event('input')); } catch { /* no listeners */ }
    C.note = { text: 'Starting a fresh conversation… he checks himself first, then he is ready.', cls: '' }; paintComposer();
    const r = await call('op.renew', { reason: 'new' }, CK_WAIT.start + CK_WAIT.verdict + 30000);
    C.note = r && r.ok ? null : { text: /unknown|predates/i.test(String(r && r.reason)) ? 'This bridge predates a fresh conversation (needs 1.9.91): tap Update on the Machine page.' : `The fresh conversation did not finish. The bridge said, word for word: ${(r && r.reason) || '(no reason)'}`, cls: 'amb' };
    paintAll();
  }
  async function onAsk() {
    const typed = inp.value.trim();
    if (/^\/new\s*$/i.test(typed)) return freshChat();
    const ready = attachments.filter((a) => a.done);
    if (attachments.some((a) => !a.done)) { C.note = { text: attachNotReady(), cls: 'amb' }; paintComposer(); return; }
    if (!typed && !ready.length) return;
    if (C.sending || C.starting || C.checking || !S.online || C.supported === false) return;
    if (stoppedByCheck()) return;   // asking is off until he is restarted (Start CARL again)
    if (replying()) return onSend();
    let text = typed || 'Take a look at the attached file(s).';
    if (ready.length) {
      text = `[Attached files — uploaded to this machine, read them from these paths:\n${ready.map((a) => `- ${a.path}`).join('\n')}]\n\n${text}`;
    }
    const pend = readPending();
    const id = pend && pend.text === text && pend.id ? pend.id : ckUuid();
    savePending({ id, text });
    C.note = null;
    // A retry of a message that may not have gone out reuses its clientMsgId:
    // it is the same message, so the earlier exchange gives way to this one.
    const dup = items.find((x) => x.kind === 'ex' && !x.joinedTo && x.clientMsgId === id && (x.lost || (x.refusal && (x.refusal.norecord || x.refusal.local))));
    if (dup) { items.splice(items.indexOf(dup), 1); dup.el.remove(); }
    const ex = newEx({ text, clientMsgId: id, askedAt: Date.now(), fresh: liveView });
    ex.draft = { text: typed, attachments: ready };
    ex.draftTicket = composerDraft.begin(text);   // clears the box and the saved draft at once (2026-10-22)
    clearComposerNow(ex);
    addItem(ex);
    grow();
    // His new exchange lands at the bottom, and the page stays on it.
    following = true;
    paintEx(ex); paintAll(); follow();
    C.sending = true; paintComposer();
    try { if (await ensureStarted(ex)) await deliver(ex); else restoreDraft(ex); }
    finally { C.sending = false; paintComposer(); }
  }
  // The moment he sends, the box and the attachment chips are his again; the
  // message is on the page as its own bubble (quieter until the bridge has it).
  const clearComposerNow = (ex) => {
    inp.value = '';
    for (const att of ex.draft.attachments) { const i = attachments.indexOf(att); if (i >= 0) attachments.splice(i, 1); }
    drawAttachTray(); grow(); paintComposer();
  };
  // Only a real refusal puts his words (and chips) back, with a plain note and a retry.
  const restoreDraft = (ex) => {
    if (!ex.draft || ex.draftRestored) return;
    ex.draftRestored = true;
    composerDraft.restore(ex.draftTicket, ex.draft.text);
    if (!attachments.length && ex.draft.attachments.length) attachments.push(...ex.draft.attachments);
    grow(); drawAttachTray();
    C.note = { text: 'Didn’t send — it’s back in the box.', cls: 'amb', retry: true };
    paintComposer();
  };
  async function onSend() {
    if (C.sending || C.starting || C.checking || C.status?.switching || !S.online || C.supported === false) return;
    const live = activeEx();
    const owner = live && live.joinedTo ? live.joinedTo : live;
    if (!owner && !processMode()) return onAsk();
    const typed = inp.value.trim();
    const ready = attachments.filter((a) => a.done);
    if (attachments.some((a) => !a.done)) { C.note = { text: attachNotReady(), cls: 'amb' }; paintComposer(); return; }
    if (!typed && !ready.length) return;
    let text = typed || 'Take a look at the attached file(s).';
    if (ready.length) {
      text = `[Attached files — uploaded to this machine, read them from these paths:\n${ready.map((a) => `- ${a.path}`).join('\n')}]\n\n${text}`;
    }
    const id = ckUuid();
    savePending({ id, text });
    const ex = newEx({ text, clientMsgId: id, askedAt: Date.now(), joinedTo: processMode() ? null : owner, fresh: liveView });
    ex.draft = { text: typed, attachments: ready };
    ex.draftTicket = composerDraft.begin(text);   // clears the box and the saved draft at once (2026-10-22)
    clearComposerNow(ex);
    addItem(ex);
    grow();
    following = true;
    paintEx(ex); paintAll(); follow();
    C.sending = true; paintComposer();
    try { await deliver(ex); } finally { C.sending = false; paintComposer(); }
  }
  async function onStop() {
    const owner = activeEx();
    stopBtn.disabled = true;
    const t0 = Date.now();
    const stoppingProcess = processMode() || !!C.status?.switching;
    if (stoppingProcess) C.stopping = Date.now();
    const r = await call(stoppingProcess ? 'op.stop' : 'op.interrupt', {}, CK_WAIT.interrupt);
    stopBtn.disabled = false;
    if (!r || r.ok !== true) { C.note = { text: `Stop: the bridge said, word for word: ${(r && r.reason) || '(no reason)'}`, cls: 'amb' }; paintComposer(); return; }
    if (owner) { owner.stopAck = { ms: Number.isFinite(r.ms) ? r.ms : Date.now() - t0, acked: r.acked }; paintEx(owner); }
    C.note = null; paintComposer();
  }
  async function sendNow(ex) {
    if (processMode()) return;
    // "Send now" interrupts the whole held turn, then op.say starts another
    // turn with his message (the same clientMsgId prevents a duplicate).
    const r = await call('op.interrupt', {}, CK_WAIT.interrupt);
    if (!r || r.ok !== true) { C.note = { text: `Send now: the bridge said, word for word: ${(r && r.reason) || '(no reason)'}`, cls: 'amb' }; paintComposer(); return; }
    const owner = ex.joinedTo;
    if (owner) { owner.stopAck = { ms: r.ms, acked: r.acked }; }
    await deliver(ex);
  }
  async function restart() {
    if (C.starting) return;
    const was = C.state;
    if (was && !['off', 'dead', 'stopped-by-selfcheck'].includes(was)) {
      C.stopping = Date.now();
      await call('op.stop', { off: false }, CK_WAIT.stop);
      C.state = 'dead';
    }
    const resume = !!(C.status && C.status.sessionId);
    C.starting = { at: Date.now(), resume, back: true };
    paintAll();
    const t0 = C.starting.at;
    const r = await call('op.start', { ...(processMode() && !resume ? { helm: C.status.helm } : {}), ...(resume ? { resume: true } : {}) }, CK_WAIT.start);
    C.starting = null;
    if (!r || r.ok !== true) {
      const g = gateOf(r); if (g) C.gate = g;
      C.note = { text: `${DN} didn’t come back. The bridge said, word for word: ${(r && r.reason) || '(no reason)'}`, cls: 'amb' };
    } else {
      C.backAt = { at: Date.now(), ms: Date.now() - t0 };
      if (C.state === 'dead' || C.state === 'off') C.state = 'starting';
    }
    paintAll();
  }

  /* ---- the wire: frames ---- */
  const exOf = (saidId) => (saidId ? bySaid.get(saidId) || null : null);
  const unknownSaid = (saidId) => saidId && !bySaid.has(saidId);
  const holdBuf = (saidId, m) => { const q = buffered.get(saidId) || []; q.push(m); buffered.set(saidId, q); };
  // The frames that name a message (a done names every message its turn closed).
  const SAID_KINDS = new Set(['queued', 'sent', 'hasit', 'started', 'replying', 'noack', 'hold', 'pending-hold', 'failed', 'done']);
  // A turn's words and steps, which name no message: they belong to the turn's message.
  const TURN_KINDS = new Set(['text', 'busy', 'tooluse', 'toolresult']);
  const saidIdsOf = (m) => {
    if (m.kind === 'done') return [...new Set([m.saidIds, m.heldSaidIds, m.stoppedSaidIds, m.failedSaidIds].flatMap((a) => (Array.isArray(a) ? a : [])))];
    return m.saidId ? [m.saidId] : Array.isArray(m.saidIds) ? m.saidIds : [];
  };

  /* ---- another client's message (Telegram, another device of his) ----
     Its frames name a saidId this page has never drawn. They wait; the desk is
     read from the newest row this page holds (op.desk {sinceTs}); the new
     message is drawn in order — tagged "from Telegram" when it came from there —
     and its frames are played onto it, so it streams like one of his own. A
     message of this page's own whose op.say reply is not back yet gets a moment
     to be named first; the desk would bind it by its clientMsgId anyway. */
  let catching = false;            // the desk read for it is out: every frame waits its turn, in order
  let catchT = null;
  let catchAfter = false;          // asked for while the page's own read of the desk was out: runs after it
  const held = [];
  const asked = new Set();         // saidIds a desk read already went looking for
  const newestDeskTs = () => deskRows.reduce((t, r) => { const v = tsOf(r && r.ts); return Number.isFinite(v) && !(v <= t) ? v : t; }, NaN);
  const foreignWaiting = () => [...buffered.keys()].some((id) => !bySaid.has(id) && !asked.has(id));
  const armCatchUp = () => { if (!catchT) catchT = setTimeout(() => { catchT = null; if (foreignWaiting()) catchUp(); }, 2500); };
  async function catchUp() {
    clearTimeout(catchT); catchT = null;
    if (catching || !wtView.isConnected) return;
    // The page's own read of the desk is out (opening, a reconnect) and may draw the message itself:
    // catch up after it, from whatever it drew.
    if (restoring || !C.deskOk) { catchAfter = true; return; }
    const ids = [...buffered.keys()].filter((id) => !bySaid.has(id));
    ids.forEach((id) => asked.add(id));
    catching = true;
    let ok = true;
    try {
      if (ids.length) {
        const since = newestDeskTs();
        const d = await call('op.desk', Number.isFinite(since) ? { sinceTs: since } : { tail: deskTail }, CK_WAIT.desk);
        ok = !!(d && d.ok === true);
        if (ok) addFromDesk(Array.isArray(d.turns) ? d.turns : [], d.states || {});
      }
    } finally {
      catching = false;
      // A read that failed looks again on the message's next frame; its frames keep waiting.
      if (!ok) ids.forEach((id) => { if (!bySaid.has(id)) asked.delete(id); });
      // The frames held for the messages now drawn (one the desk did not name plays as it is: its done
      // falls back to reading the desk whole), then everything that landed meanwhile, in order.
      for (const [id, q] of [...buffered]) if (bySaid.has(id) || asked.has(id)) { buffered.delete(id); q.forEach((f) => onFrame(f, true)); }
      held.splice(0).forEach((f) => onFrame(f));
      paintAll();
    }
  }
  // Desk rows this page has not drawn: another client's messages and CARL's replies to them. One of
  // this page's own (op.say's reply not back yet) is known by its clientMsgId and bound, never drawn
  // twice. Rows that are not messages (peer turns, self-checks) come with their own frames.
  function addFromDesk(rows, states) {
    const seen = new Set(deskRows.map(rowKey));
    const fresh = rows.filter((r) => r && typeof r === 'object' && !seen.has(rowKey(r)));
    if (!fresh.length) return;
    deskRows = [...deskRows, ...fresh];
    const all = new Map(bySaid);
    const added = [];
    for (const row of fresh) {
      const isOut = (row.kind === 'said' || (!row.kind && row.clientMsgId != null)) && typeof row.text === 'string' && row.saidId;
      if (isOut) {
        if (readPending()?.id === row.clientMsgId) composerDraft.acceptedPrompt(row.text);
        if (bySaid.has(row.saidId)) continue;
        const own = items.find((x) => x.kind === 'ex' && !x.saidId && x.clientMsgId != null && String(x.clientMsgId) === String(row.clientMsgId));
        if (own) { own.lost = null; savePending(null); bind(own, row.saidId); all.set(row.saidId, own); paintEx(own); continue; }
        const ex = newEx({ text: row.text, saidId: row.saidId, clientMsgId: row.clientMsgId, askedAt: tsOf(row.ts), client: row.client, fresh: liveView });
        const s = states[row.saidId] || row.state;
        // Still on its way: its own frames fill the receipts, with their times. Further along, the desk's state does.
        if (s && s !== 'minted' && s !== 'sent') deskState(ex, s, tsOf(row.ts));
        added.push(ex); all.set(row.saidId, ex);
      } else if (row.kind === 'reply') {
        const ids = Array.isArray(row.saidIds) ? row.saidIds : row.saidId ? [row.saidId] : [];
        if (ids.some((id) => all.has(id) && !all.get(id).reply && !all.get(id).answeredWith)) attachReply(row, all);
      }
    }
    added.forEach((ex) => { addItem(ex); paintEx(ex); });
    if (added.length) { noteNewest(); follow(); }
  }

  // His death, said once, in the thread (the record), with the way back on it while he is still down.
  let deathEl = null;
  function deathLine(reason, at) {
    const when = Number.isFinite(at) ? ` <span class="ck-at">${atAge(at)}</span>` : '';
    const it = line(`<b>${DN} stopped unexpectedly</b>${reason ? ` (${esc(reason)})` : ''}. A restart keeps this conversation.${when}&ensp;<button class="ck-btn sm" data-ck-back>Bring him back</button>`, 'bad');
    if (deathEl) { const old = deathEl.querySelector('[data-ck-back]'); if (old) old.remove(); }
    deathEl = it.el;
    deathEl.querySelector('[data-ck-back]').onclick = () => restart();
    paintBack();
  }
  // Bring him back shows only while he is down and nobody is bringing him back yet.
  const paintBack = () => {
    const b = deathEl && deathEl.isConnected ? deathEl.querySelector('[data-ck-back]') : null;
    if (!b) return;
    const show = C.state === 'dead' && !stoppedByCheck() && !C.starting;
    if (b.hidden === show) b.hidden = !show;
  };
  // Opened while he is already down (no frame said so on this page): the thread says it, once.
  const ensureDeath = () => {
    if (!C.deskOk || C.state !== 'dead' || stoppedByCheck() || C.starting || (C.stopping && Date.now() - C.stopping < 5000)) return;
    if (!(deathEl && deathEl.isConnected)) deathLine(C.stateReason, Number.isFinite(C.stateAt) ? C.stateAt : null);
  };

  function onFrame(m, replay = false) {
    if (!m || (m.machine && S.machine && m.machine !== S.machine)) return;
    const k = m.kind;
    if (m.helm) {
      if (C.status && C.status.helm && C.status.helm !== m.helm) C.init = null;
      C.status = { ...(C.status || {}), helm: m.helm, ...(m.model ? { model: m.model } : {}) };
    }
    if (k === 'state' && m.usage) C.usage = { ...m.usage };
    const at = Number.isFinite(tsOf(m.at)) ? tsOf(m.at) : Date.now();
    if (!replay) {
      // While the desk is read for another client's message, every frame waits its turn.
      if (catching) { held.push(m); return; }
      // A frame for a message this page has not drawn yet waits: this page's own (op.say's reply not
      // back to name it), or another client's, which the desk names.
      const unknown = SAID_KINDS.has(k) ? saidIdsOf(m).filter(unknownSaid) : [];
      if (unknown.length) {
        holdBuf(unknown[0], m);
        // A message whose op.say got no answer may be this one: ask the desk for it by its clientMsgId.
        if (items.some((x) => x.kind === 'ex' && x.lost)) soonLookup();
        if (unknown.some((id) => !asked.has(id))) {
          if (items.some((x) => x.kind === 'ex' && !x.saidId && !x.refusal && !x.lost)) armCatchUp(); else catchUp();
        }
        return;
      }
      // The turn's words while its message still waits to be named (its echo is held above): they wait
      // with it, in order, so none of them is lost.
      if (TURN_KINDS.has(k) && !(C.turn && C.turn.ex)) {
        const id = [...buffered.keys()].reverse().find((sid) => !bySaid.has(sid) && buffered.get(sid).some((f) => f.kind === 'hasit' || f.kind === 'replying'));
        if (id) { holdBuf(id, m); return; }
      }
    }
    if (k === 'state') {
      const prev = C.state;
      C.state = m.state; C.stateAt = at; C.stateReason = m.reason || null;
      C.status = { ...(C.status || {}), switching: m.reason === 'helm-switch' && m.state === 'starting' ? { from: m.from, to: m.helm } : null };
      if (m.state === 'dead' && !(C.stopping && Date.now() - C.stopping < 5000) && prev !== 'dead') {
        deathLine(m.reason, at);
        const ex = activeEx(); if (ex) paintEx(ex);
      }
      if (m.state === 'idle' && C.backAt && Date.now() - C.backAt.at < 15000 && !C.backAt.said) {
        C.backAt.said = true;
        line(`<b>${DN} is back</b>, up in ${esc(ckMs(C.backAt.ms))}, on the same conversation.`, 'ok', at);
      }
      if (m.state === 'idle' || m.state === 'off' || m.state === 'dead') C.busy = null;
      paintStuck();
    } else if (k === 'note' && typeof m.text === 'string') {
      line(esc(m.text), 'ok', at);
    } else if (k === 'renewing') {
      if (m.reason === 'roll') { C.note = { text: `${DN}'s conversation got long, so he is starting a fresh one with your recent messages handed over. Anything you send waits its turn.`, cls: '' }; paintComposer(); }
    } else if (k === 'renewed') {
      if (C.note && /fresh one|fresh conversation/.test(C.note.text || '')) { C.note = null; paintComposer(); }
    } else if (k === 'sent') {
      const ex = exOf(m.saidId);
      if (ex && !ex.sent) { ex.sent = { ackMs: Number.isFinite(m.ackMs) ? m.ackMs : null, at: Number.isFinite(tsOf(m.sentAt)) ? tsOf(m.sentAt) : at, rx: Date.now(), bridge: Number.isFinite(tsOf(m.sentAt)) }; paintEx(ex); }
    } else if (k === 'queued') {
      const ex = exOf(m.saidId);
      if (ex && !ex.sent && !ex.hasit && !ex.done) { ex.queued = true; paintEx(ex); }
    } else if (k === 'hasit' || k === 'started') {
      const ex = exOf(m.saidId);
      if (ex) {
        if (ex.switching) { ex.streamed = ''; ex.replying = null; C.turn = { ex, text: '' }; ex.switching = false; }
        ex.hold = false;
        ex.queued = false;
        ex.past = false; ex.el.classList.remove('past');
        ex.hasit = { echoMs: m.echoMs, weak: !!m.weak, matchedBy: m.matchedBy, late: !!m.late, at, started: k === 'started', helm: m.helm };
        if (!ex.sent) ex.sent = { ackMs: null, at: tsOf(m.sentAt) || ex.askedAt, rx: Date.now(), bridge: Number.isFinite(tsOf(m.sentAt)) };
        if (ex.noack) ex.noack.revived = true;
        // The echo opens his turn on it (unless it joined a turn already running): its step and words land on it.
        if (!(C.turn && C.turn.ex && !C.turn.ex.done) && !(ex.joinedTo && isLive(ex.joinedTo))) C.turn = { ex, text: ex.streamed || '' };
        paintEx(ex);
        if (ex.joinedTo) paintEx(ex.joinedTo);
      }
    } else if (k === 'replying') {
      const ex = exOf(m.saidId);
      if (ex) { ex.replying = { ms: m.replyingMs, at }; C.turn = { ex, text: ex.streamed || '' }; paintEx(ex); } else C.turn = { ex: null, text: '' };
    } else if (k === 'text') {
      const ex = C.turn ? C.turn.ex : null;
      if (ex && !ex.done) { ex.streamed = (ex.streamed || '') + (m.delta || ''); paintEx(ex); follow(); }
    } else if (k === 'noack') {
      const ex = exOf(m.saidId);
      if (ex && !ex.hasit) { ex.noack = { sentAt: tsOf(m.sentAt) || (ex.sent && ex.sent.at) || ex.askedAt, at }; paintEx(ex); }
    } else if (k === 'hold' || k === 'pending-hold') {
      const ids = m.saidId ? [m.saidId] : Array.isArray(m.saidIds) ? m.saidIds : [];
      ids.forEach((id) => { const ex = exOf(id); if (ex && !ex.done) { ex.hold = true; if (m.reason === 'helm-switch') ex.switching = true; paintEx(ex); } });
    } else if (k === 'failed') {
      const ex = exOf(m.saidId);
      if (ex && !ex.done) { ex.failed = { reason: m.reason || 'failed' }; paintEx(ex); }
    } else if (k === 'busy') {
      // since is the PC's clock: kept as phone time (now minus how long before the frame it began).
      const sb = tsOf(m.since); const fa = tsOf(m.at);
      C.busy = { step: m.step, tool: m.tool || null, since: Number.isFinite(sb) && Number.isFinite(fa) ? Date.now() - Math.max(0, fa - sb) : Date.now() };
      const ex = C.turn && C.turn.ex; if (ex) paintEx(ex);
    } else if (k === 'tooluse') {
      C.tool = { name: m.name || 'a tool', at: Date.now() };
      if (C.turn && C.turn.ex) C.turn.ex.stopTool = C.tool.name;
    } else if (k === 'toolresult') {
      if (C.tool) C.lastTool = { name: C.tool.name, ms: m.ms };
    } else if (k === 'init') {
      const was = C.init && C.init.model;
      C.init = { model: m.model, tools: m.tools, mcp: m.mcp, permissionMode: m.permissionMode, apiKeySource: m.apiKeySource, cliVersion: m.cliVersion };
      if (was && m.model && was !== m.model) line(`<b>Model changed</b>: ${esc(was)} → ${esc(m.model)}. Same conversation; every reply from now on is stamped ${esc(m.model)}.`, 'ok', at);
    } else if (k === 'ratelimit') {
      C.usage = { ...(C.usage || {}), pct5h: m.pct5h, pct7d: m.pct7d, resetsAt: m.resetsAt, at: Number.isFinite(tsOf(m.at)) ? tsOf(m.at) : at };
    } else if (k === 'seam') {
      C.seam = m.seam || null;
    } else if (k === 'selfcheck') {
      C.verdict = m.verdict || null;
      const v = C.verdict;
      // A failed check that a message of his was waiting on is said once: in that message's note.
      if (v && (v.ok || !C.checking)) line(v.ok ? '<b>He passed his self-check</b> (one turn).' : `<b>He didn’t pass his self-check</b>: ${esc((v.failures || []).map((f) => f.name || f.check).join(', '))}. The bridge stopped him.`, v.ok ? 'ok' : 'bad', at);
      if (verdictWait) { const w = verdictWait; verdictWait = null; w(v); }
    } else if (k === 'orders') {
      C.orders = { ...(C.orders || {}), rev: m.rev, hash: m.hash, updatedAt: at };
      line(`<b>Your rules are now revision ${esc(m.rev)}</b>. His next reply carries them.`, 'ok', at);
    } else if (k === 'peer') {
      line(`<b>${esc(m.name || 'A session')}</b> sent him a message${m.body ? `: <span class="own">${esc(String(m.body).slice(0, 400))}</span>` : '.'}`, '', at);
    } else if (k === 'notice') {
      line(`<span class="own">${esc(m.content || '')}</span>`, /warn|error/i.test(m.level || '') ? 'amb' : '', at);
    } else if (k === 'done') {
      onDone(m, at);
    }
    paintState(); paintComposer(); paintDet(); follow();
  }
  function onDone(m, at) {
    const done = Array.isArray(m.saidIds) ? m.saidIds : [];
    const held = Array.isArray(m.heldSaidIds) ? m.heldSaidIds : [];
    const stopped = Array.isArray(m.stoppedSaidIds) ? m.stoppedSaidIds : [];
    const failed = Array.isArray(m.failedSaidIds) ? m.failedSaidIds : [];
    const owner = C.turn && C.turn.ex;
    const ours = [...done, ...held, ...stopped, ...failed].filter((id) => bySaid.has(id));
    const footer = { helm: m.helm || null, model: m.model || modelNow(), turnMs: m.turnMs, costUsdTurn: m.costUsdTurn, merged: done.length > 1 };
    let textEx = null;
    // Durations from one clock: the PC's (sentAt → done.at) when both came from
    // it, else the phone's (when the receipt landed here → now).
    const bridgeAt = Number.isFinite(tsOf(m.at));
    const msOf = (ex) => (bridgeAt && ex.sent && ex.sent.bridge === true ? at - ex.sent.at : Date.now() - sentRx(ex));
    for (const id of done) {
      const ex = bySaid.get(id); if (!ex) continue;
      ex.done = { status: m.status, resultId: m.resultId, ms: msOf(ex), at };
      ex.hold = false;
      ex.refusal = null;
      ex.lost = null;
      ex.noack = null;
      if (!textEx && !ex.joinedTo) textEx = ex;
    }
    if (!textEx && owner && done.includes(owner.saidId)) textEx = owner;
    if (!textEx) { const first = done.map((id) => bySaid.get(id)).find(Boolean); if (first) textEx = first.joinedTo || first; }
    for (const id of done) { const ex = bySaid.get(id); if (ex && ex !== textEx) ex.answeredWith = textEx; }
    for (const id of held) { const ex = bySaid.get(id); if (ex && !ex.done) ex.hold = true; }
    for (const id of stopped) { const ex = bySaid.get(id); if (ex) ex.stopped = { atMs: Date.now() - ex.askedAt, at }; }
    for (const id of failed) { const ex = bySaid.get(id); if (ex) ex.failed = { reason: m.status || 'failed' }; }
    const target = textEx || (stopped.length ? bySaid.get(stopped[0]) : null);
    if (target) {
      let text = typeof m.text === 'string' ? m.text : null;
      if (text === '…[truncated]' && target.streamed) text = `${target.streamed}…[truncated]`;
      if (stopped.length && !textEx) text = target.streamed || text;
      target.reply = { text: text ? text : target.streamed || text || '', ...footer, at: Number.isFinite(tsOf(m.at)) ? tsOf(m.at) : null };
      target.streamed = '';
      if (textEx && target.reply.text) noteLastReply(target.reply.text, Date.now());
    }
    // A held, failed or unattributed send never inherits the turn's words
    // (said.js D6; the desk keeps no reply for it, so a reload would show none).
    for (const id of [...held, ...failed]) { const ex = bySaid.get(id); if (ex && !ex.reply) ex.streamed = ''; }
    if (owner && owner !== target && !owner.reply) owner.streamed = '';
    ours.forEach((id) => { const ex = bySaid.get(id); if (ex) paintEx(ex); });
    ours.forEach((id) => { const ex = bySaid.get(id); if (ex && ex.joinedTo) paintEx(ex.joinedTo); });
    if (!ours.length && !C.checking) {
      if (m.wakeId) setTimeout(() => restore(true), 300);   // SuperCARL wake: the desk row carries his words
      else if (m.trigger === 'peer' || m.trigger === 'notice') line(`He answered ${m.trigger === 'peer' ? `a message from ${esc((m.startedBy && m.startedBy.name) || 'a session')}` : 'a notice'} (one turn).`, '', at);
      else if (done.length) setTimeout(() => restore(true), 300);   // another device's message: read the desk again
    }
    C.turn = null; C.busy = null;
    follow();
  }

  /* ---- reconnect / mount: op.status, then op.desk {tail}, landing on the newest exchange ---- */
  let restoring = false;
  let deskSig = null;
  async function restore(quiet = false) {
    if (restoring || !wtView.isConnected) return;
    if (!S.online) {
      // Known offline (the hub said so): that is the answer. Not yet connected: wait for the hello.
      if (S.wsReady) wtView.dataset.ckReady = '1';
      paintAll(); return;
    }
    restoring = true;
    try {
      const st = await call('op.status', {}, CK_WAIT.status);
      if (st && st.status === 'unknown') { C.supported = false; paintAll(); return; }
      if (st && (st.ok === true || st.state)) { C.supported = true; takeStatus(st); } else { if (st && st.reason && C.supported != null) C.note = { text: `${DN} couldn’t be read: ${st.reason}`, cls: 'amb' }; paintAll(); return; }
      const lost = items.filter((x) => x.kind === 'ex' && x.lost && !x.refusal);
      if (items.some((x) => x.kind === 'ex' && !x.past && !x.done && !x.refusal && !x.stopped && !x.failed && !x.hold && !x.lost)) { paintAll(); return; }
      const d = await call('op.desk', { tail: deskTail }, CK_WAIT.desk);
      if (d && d.status === 'unknown') { C.deskOk = false; paintAll(); return; }
      if (!d || d.ok !== true) { if (!quiet) C.note = { text: `The conversation couldn’t be read: ${(d && d.reason) || '(no reason)'}`, cls: 'amb' }; paintAll(); return; }
      C.deskOk = true;
      if (d.state) takeStatus(d.state);
      if (d.orders) C.orders = { rev: d.orders.rev, hash: d.orders.hash, updatedAt: tsOf(d.orders.updatedAt) };
      if (lost.length) findOnDesk(lost, d);
      else {
        // A reconnect that brings back the same record leaves the thread alone.
        const turns = Array.isArray(d.turns) ? d.turns : [];
        const sig = JSON.stringify([turns, d.states || {}]);
        if (sig !== deskSig || !items.length) {
          deskSig = sig;
          deskRows = turns;
          deskCapped = !!d.truncated;
          deskMore = turns.length >= deskTail && !d.truncated;
          rebuild(turns, d.states || {});
        }
      }
    } finally {
      restoring = false; wtView.dataset.ckReady = '1';
      // Frames for a message this read may not have drawn waited for it: catch up now.
      if (catchAfter && C.deskOk) { catchAfter = false; if (buffered.size) setTimeout(() => catchUp(), 0); }
    }
    paintAll();
  }
  // The desk's state word for one said row, onto its exchange.
  const deskState = (ex, s, ts) => {
    ex.queued = s === 'queued';
    if (ex.queued) return;
    if (!ex.sent) ex.sent = { ackMs: null, at: ts, rx: Date.now(), bridge: false };
    if (['has-it', 'started', 'replying', 'done', 'pending-hold'].includes(s) && !ex.hasit) ex.hasit = { echoMs: null, started: s === 'started' };
    if (s === 'replying' && !ex.replying) ex.replying = { ms: null };
    if (s === 'done' && !ex.done) ex.done = { status: 'success', ms: null };
    if (s === 'pending-hold') { ex.hold = true; if (C.status?.switching?.saidIds?.includes(ex.saidId)) ex.switching = true; }
    if (s === 'noack' && !ex.noack) ex.noack = { sentAt: ts };
    if (s === 'failed' && !ex.failed) ex.failed = { reason: 'failed' };
    if (s === 'stopped' && !ex.stopped) ex.stopped = { atMs: null };
  };
  // Messages whose op.say got no answer (or a repeat with no receipts): the
  // desk's record, matched by clientMsgId, says whether they went out.
  function findOnDesk(list, d) {
    const turns = Array.isArray(d.turns) ? d.turns : [];
    const states = d.states || {};
    for (const ex of list) {
      const row = turns.find((r) => r && r.saidId && typeof r.text === 'string' && r.clientMsgId != null && String(r.clientMsgId) === String(ex.clientMsgId) && r.kind !== 'reply');
      if (!row) {
        if (ex.lost) { ex.refusal = { reason: 'the bridge has no record of this message', norecord: true }; ex.lost = null; }
        paintEx(ex);
        continue;
      }
      if (bySaid.has(row.saidId) && bySaid.get(row.saidId) !== ex) { items.splice(items.indexOf(ex), 1); ex.el.remove(); continue; }
      ex.lost = null;
      savePending(null);
      deskState(ex, states[row.saidId] || row.state, tsOf(row.ts));
      const rep = turns.find((r) => r && r.kind === 'reply' && ((Array.isArray(r.saidIds) && r.saidIds.includes(row.saidId)) || r.saidId === row.saidId));
      if (rep && !ex.reply) { const f = rep.footer || {}; ex.reply = { text: rep.text, helm: f.helm || null, model: f.model || null, turnMs: f.turnMs, costUsdTurn: f.costUsdTurn, at: tsOf(rep.ts) }; ex.done = ex.done || { status: 'success', ms: f.turnMs }; if (['codex','muse','grok','antigravity','opencode'].includes(f.helm) && ex.hasit) ex.hasit.started = true; }
      if (!ex.saidId) bind(ex, row.saidId);
      paintEx(ex);
    }
  }
  let lookingUp = false;
  async function lookupDesk(list = null) {
    if (lookingUp) return;
    const want = list || items.filter((x) => x.kind === 'ex' && x.lost && !x.refusal);
    if (!want.length) return;
    lookingUp = true;
    try {
      const d = await call('op.desk', { tail: CK_TAIL }, CK_WAIT.desk);
      if (d && d.ok === true) findOnDesk(want, d);
    } finally { lookingUp = false; }
    paintAll();
  }
  let lookT = null;
  const soonLookup = () => { if (!lookT) lookT = setTimeout(() => { lookT = null; lookupDesk(); }, 300); };
  // A desk reply row onto the exchange(s) it answers: the first one carries the
  // words, the others read "same reply".
  const attachReply = (row, out) => {
    const ids = Array.isArray(row.saidIds) ? row.saidIds : row.saidId ? [row.saidId] : [];
    const exs = ids.map((id) => out.get(id)).filter(Boolean);
    const host = exs[0];
    if (!host) return false;
    const f = row.footer || {};
    host.reply = { text: row.text, helm: f.helm || null, model: f.model || null, turnMs: f.turnMs, costUsdTurn: f.costUsdTurn, merged: ids.length > 1, at: tsOf(row.ts) };
    if (['codex','muse','grok','antigravity','opencode'].includes(f.helm)) exs.forEach(x => { if (x.hasit) x.hasit.started = true; });
    host.done = host.done || { status: 'success', ms: f.turnMs };
    if (Number.isFinite(f.turnMs)) host.done.ms = f.turnMs;
    exs.slice(1).forEach((x) => { x.answeredWith = host; });
    return true;
  };
  // Desk rows → thread items (exchanges and lines), in order. Pure: it touches
  // neither the thread nor `items`. With liveNewest, the newest message, while
  // it is still with him (a reload, another device, opening the page
  // mid-turn), stays live: its receipts show and the reply Stop holds the slot.
  function buildItems(turns, states, { liveNewest = false } = {}) {
    const list = [];
    const out = new Map();
    const LIVE_STATES = ['minted', 'sent', 'has-it', 'started', 'replying', 'noack'];
    let newest = null;
    if (liveNewest) for (const row of turns) if (row && typeof row === 'object' && row.saidId && typeof row.text === 'string' && row.kind !== 'reply' && states[row.saidId] !== 'queued') newest = row.saidId;
    for (const row of turns) {
      if (!row || typeof row !== 'object') continue;
      const isOut = (row.kind === 'said' || (!row.kind && row.clientMsgId != null)) && typeof row.text === 'string' && row.saidId;
      if (isOut) {
        if (readPending()?.id === row.clientMsgId) composerDraft.acceptedPrompt(row.text);
        const s = states[row.saidId] || row.state;
        const live = s === 'queued' || (liveNewest && row.saidId === newest && LIVE_STATES.includes(s) && C.state === 'busy');
        const ex = newEx({ text: row.text, saidId: row.saidId, clientMsgId: row.clientMsgId, askedAt: tsOf(row.ts), past: !live, client: row.client });
        ex.restored = true;
        deskState(ex, s, tsOf(row.ts));
        list.push(ex); out.set(row.saidId, ex);
      } else if (row.kind === 'reply') {
        const ids = Array.isArray(row.saidIds) ? row.saidIds : row.saidId ? [row.saidId] : [];
        if (!ids.length && row.startedBy === 'wake') {
          // SuperCARL woke him when a worker finished: one note for why, then his
          // words in the same bubble as any reply (they went to the phone too).
          list.push(newSolo(row, `${DN} woke because a worker finished; his reply also went to your phone`));
          continue;
        }
        if (!ids.length) {
          list.push(mkLine(row.startedBy === 'self-check' ? `${DN} checked himself (one turn)` : `He answered ${esc(row.startedBy || 'something')} (one turn)`, '', tsOf(row.ts)));
          continue;
        }
        attachReply(row, out);
      } else if (row.kind === 'note' && typeof row.text === 'string') {
        list.push(mkLine(esc(row.text), 'ok', tsOf(row.ts)));
      } else if (row.kind === 'turn') {
        list.push(mkLine(`He answered ${row.startedBy === 'peer' ? `a message from ${esc(row.name || 'a session')}` : esc(row.startedBy || 'something')} (one turn)`, '', tsOf(row.ts)));
      } else if (row.kind === 'state' && ['codex-turn.started','muse-run.lifecycle.started','grok-agent-activity','antigravity-agent-activity','opencode-agent-activity'].includes(row.receiptBasis)) {
        const ex = out.get(row.saidId); if (ex) ex.hasit = { echoMs: null, started: true, helm: row.receiptBasis === 'opencode-agent-activity' ? 'opencode' : row.receiptBasis === 'antigravity-agent-activity' ? 'antigravity' : row.receiptBasis === 'grok-agent-activity' ? 'grok' : row.receiptBasis === 'muse-run.lifecycle.started' ? 'muse' : 'codex' };
      }
    }
    return { list, out };
  }
  // The newest reply drawn feeds the Sessions row's last line.
  const noteNewest = () => {
    const ex = [...items].reverse().find((x) => x.kind === 'ex' && !x.joinedTo && x.reply && x.reply.text);
    if (ex) noteLastReply(ex.reply.text, Number.isFinite(ex.askedAt) ? ex.askedAt : Date.now());
  };
  function rebuild(turns, states) {
    items.length = 0; bySaid.clear(); threadEl.innerHTML = '';
    const { list, out } = buildItems(turns, states, { liveNewest: true });
    list.forEach((it) => { items.push(it); threadEl.appendChild(it.el); });
    out.forEach((ex, id) => bySaid.set(id, ex));
    items.forEach((x) => { if (x.kind === 'ex' || x.kind === 'solo') paintEx(x); });
    noteNewest();
    following = true; requestAnimationFrame(toBottom);
  }
  // Older rows (Earlier) drawn above the thread. A reply already in the window
  // whose question was cut off by the tail finds its question now.
  function prepend(rows, states) {
    const { list, out } = buildItems(rows, states);
    for (const row of deskRows) {
      if (!row || row.kind !== 'reply') continue;
      const ids = Array.isArray(row.saidIds) ? row.saidIds : row.saidId ? [row.saidId] : [];
      if (ids.some((id) => out.has(id) && !out.get(id).reply)) attachReply(row, out);
    }
    const frag = document.createDocumentFragment();
    list.forEach((it) => frag.appendChild(it.el));
    threadEl.insertBefore(frag, threadEl.firstChild);
    items.unshift(...list);
    out.forEach((ex, id) => { if (!bySaid.has(id)) bySaid.set(id, ex); });
    deskRows = [...rows, ...deskRows];
    list.forEach((x) => { if (x.kind === 'ex' || x.kind === 'solo') paintEx(x); });
  }

  /* ---- the sheets: his rules (op.orders.get / op.orders.set) and his details ---- */
  let sheetEl = null;
  let draft = null;
  // While a sheet is open everything behind it is inert.
  const behind = [topEl, mainEl, cmp];
  function closeSheet() {
    if (!sheetEl) return;
    sheetEl.scrim.remove(); sheetEl.sheet.remove(); sheetEl = null;
    behind.forEach((n) => { if (n) n.inert = false; });
  }
  // One sheet at a time: switching between reading and editing (or rules and details) reuses it.
  function sheetFor(kind, title) {
    let sheet = sheetEl && sheetEl.sheet;
    if (!sheet) {
      const scrim = document.createElement('div'); scrim.className = 'ck-scrim';
      sheet = document.createElement('div'); sheet.className = 'ck-sheet'; sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-modal', 'true'); sheet.setAttribute('aria-labelledby', 'ckSheetT');
      wtView.append(scrim, sheet);
      sheetEl = { scrim, sheet, kind };
      behind.forEach((n) => { if (n) n.inert = true; });
      scrim.onclick = () => closeSheet();
    }
    sheetEl.kind = kind;
    sheet.dataset.kind = kind;
    if (title) sheet.innerHTML = `<div class="sh-t" id="ckSheetT">${title}</div><p class="sh-s">Reading…</p>`;
    return sheet;
  }
  async function openRules(editing = false, notice = null) {
    const sheet = sheetFor('rules', sheetEl && sheetEl.kind === 'rules' ? null : `Your rules for ${DN}`);
    const r = await call('op.orders.get', {}, CK_WAIT.orders);
    if (!sheetEl || sheetEl.sheet !== sheet || sheetEl.kind !== 'rules') return;
    if (!r || r.ok !== true) {
      sheet.innerHTML = `<div class="sh-t" id="ckSheetT">Your rules for ${DN}</div><p class="sh-s">${esc(r && r.status === 'unknown' ? OLD_BRIDGE : `They couldn’t be read. The bridge said: ${(r && r.reason) || '(no reason)'}`)}</p><div class="sh-btns"><button class="ck-btn" data-ck-close>Close</button></div>`;
      sheet.querySelector('[data-ck-close]').onclick = () => closeSheet();
      return;
    }
    C.orders = { rev: r.rev, hash: r.hash, updatedAt: tsOf(r.updatedAt) };
    paintState();
    const saved = Number.isFinite(tsOf(r.updatedAt)) ? `, saved at ${atAgeC(tsOf(r.updatedAt))}` : '';
    const note = notice ? `<p class="sh-s" style="color:var(--ambt)">${esc(notice)}</p>` : '';
    const body = editing
      ? `<textarea class="ck-rules-ed" id="ckRulesEd" aria-label="Your rules">${esc(draft != null ? draft : r.text || '')}</textarea>`
      : `<div class="ck-rules">${esc(r.text || '(empty)')}</div>`;
    sheet.innerHTML = `<div class="sh-t" id="ckSheetT">Your rules for ${DN}</div><p class="sh-s">He follows these in every answer. When you save, his next reply carries the new revision, so you know he has it.</p>${note}${body}
      <div class="sh-meta"><span>Revision ${esc(r.rev)} is the one he uses now${saved}.</span>${editing ? '<span class="uns" data-ck-uns hidden>Unsaved changes</span>' : ''}</div>
      <div class="sh-btns">${editing ? `<button class="ck-btn pri" data-ck-save>Save as revision ${esc(Number(r.rev) + 1)}</button><button class="ck-btn" data-ck-cancel>Cancel</button>` : '<button class="ck-btn" data-ck-edit>Edit</button><button class="ck-btn" data-ck-close>Close</button>'}</div>`;
    const q = (s) => sheet.querySelector(s);
    if (q('[data-ck-close]')) q('[data-ck-close]').onclick = () => closeSheet();
    if (q('[data-ck-edit]')) q('[data-ck-edit]').onclick = () => openRules(true);
    if (q('[data-ck-cancel]')) q('[data-ck-cancel]').onclick = () => { draft = null; openRules(false); };
    const ed = q('#ckRulesEd');
    if (ed) {
      ed.focus();
      ed.oninput = () => { draft = ed.value; const u = q('[data-ck-uns]'); if (u) u.hidden = ed.value === (r.text || ''); };
    }
    if (q('[data-ck-save]')) {
      q('[data-ck-save]').onclick = async () => {
        const b = q('[data-ck-save]'); b.disabled = true;
        const res = await call('op.orders.set', { text: ed.value, baseRev: r.rev }, CK_WAIT.orders);
        if (!sheetEl || sheetEl.sheet !== sheet) return;
        if (!res || res.ok !== true) {
          // The bridge's reason, verbatim; the sheet reloads the current revision (his draft is kept for Edit).
          draft = ed.value;
          openRules(false, `Not saved. The bridge said, word for word: ${(res && res.reason) || '(no reason)'}`);
          return;
        }
        draft = null;
        C.orders = { rev: res.rev, hash: res.hash, updatedAt: tsOf(res.updatedAt) };
        // Saved, but not all of it (status partial): the bridge's reason stays on screen, word for word.
        C.note = res.status === 'partial' ? { text: `Saved as revision ${res.rev}. The bridge said, word for word: ${res.reason || '(no reason)'}`, cls: 'amb' } : C.note;
        closeSheet(); paintAll();
      };
    }
  }
  rulesEls().forEach((b) => { b.onclick = () => openRules(false); });
  // Stuck? (1.9.91): the same Restart the noack box offers — stop, then start on the same conversation.
  // 2026-10-24: Stuck? left the header — it is a sidebar row (shown while he works or starts) and a
  // "Restart" button in his details sheet (tap his face), so the shell's sidebar is in scope too.
  const stuckScope = root.closest('.cs-shell') || root;
  const askRestart = () => { if (confirm(`Restart ${DN}? He keeps this conversation; a reply in progress is cut short.`)) restart(); };
  stuckScope.querySelectorAll('[data-ck-stuck]').forEach((b) => { b.onclick = askRestart; });

  // His details: the plumbing, for when something goes wrong — the meter and
  // what costs a turn, his newest reply's stamp with the model, and every
  // field op.status / the init frame carried (the self-check verdict in the
  // bridge's own words among them). Opened from his name in the header.
  const detRows = () => {
    const s = C.status || {};
    const li = s.lastInit || C.init || {};
    const v = C.verdict || s.selfCheck || null;
    const since = Number.isFinite(tsOf(s.since)) ? tsOf(s.since) : null;
    const carried = v && Number.isFinite(tsOf(v.at)) && since != null && tsOf(v.at) < since;
    const vf = v && Array.isArray(v.failures) ? v.failures : [];
    const verdict = !v ? 'none read since the bridge started'
      : `${v.ok ? 'passed' : 'failed'}${Number.isFinite(tsOf(v.at)) ? ` at ${clock(v.at)}` : ''}${carried ? ' (carried over from an earlier start)' : ''}${vf.length ? ` — ${vf.map((f) => `${f.name || f.check}: ${f.detail}`).join('; ')}` : ''}${Array.isArray(v.unproven) && v.unproven.length ? `; unproven: ${v.unproven.join(', ')}` : ''}`;
    const mcp = Array.isArray(li.mcp) ? li.mcp.map((m) => `${m.name} ${m.status}`).join(', ') : 'not in reply';
    const seam = s.seam || C.seam;
    const u = C.usage || s.usage || {};
    return [
      ['State', `${C.state || s.state || 'not read'}${C.stateReason ? ` (${C.stateReason})` : ''}`],
      ['Conversation', s.sessionId || 'none yet'],
      ['Process', s.pid ? `pid ${s.pid}${s.il ? `, ${s.il} integrity` : ''}` : 'not running'],
      ['Model', `${modelNow() || 'not read yet'}${li.cliVersion ? `, CLI ${li.cliVersion}` : ''}`],
      ['Helm', helmLabel(s.helm)],
      ...(processMode() ? [['This helm', `${helmLabel(C.status.helm)} starts one process per turn. No replay echo, SendMessage or Send now. Stop ends only its current process.`]] : []),
      ['Tools', `${Number.isFinite(li.tools) ? li.tools : '?'} tools; mode ${li.permissionMode || '?'}; key source ${li.apiKeySource || '?'}`],
      ['Last tool', C.tool ? `${C.tool.name}${C.lastTool && C.lastTool.name === C.tool.name && Number.isFinite(C.lastTool.ms) ? `, ${ckMs(C.lastTool.ms)}` : ''}` : 'none this view'],
      ['Door', seam ? `${seam.state || '?'}${seam.attempts != null ? `, ${seam.attempts} attempts` : ''}` : 'not read'],
      ['MCP', mcp],
      ['Usage', meterlessName(s.helm) ? (u.capped ? `${meterlessName(s.helm)} reported a cap; waiting for its cooldown` : `${meterlessName(s.helm)} does not publish a balance; no check turn is spent`) : `5h ${ckPct(u.pct5h)}, 7d ${ckPct(u.pct7d)}, source ${u.source || '?'}${Number.isFinite(u.maxPct) ? `, stops at ${u.maxPct}%` : ''}`],
      ['Self-check', verdict],
      ['Rules', C.orders ? `revision ${C.orders.rev}${C.orders.hash ? `, ${String(C.orders.hash).slice(0, 12)}` : ''}` : 'not read'],
    ];
  };
  const detBodyHtml = () => {
    const meter = meterlessName(C.status?.helm) ? `${windowHtml()}. Asking ${DN} uses one turn; reading the board uses none.` : `${DN}’s usage meter (${windowHtml()}) was <span data-ck-usage>${esc(usageAge())}</span>. Asking ${DN} uses one turn; reading the board uses none.`;
    return `<p class="sh-l" data-ck-meter>${meter}</p><p class="sh-l" data-ck-newest>${newestStamp()}</p>
      <dl class="ck-dl" data-plumbing>${detRows().map(([k, x]) => `<dt>${esc(k)}</dt><dd>${esc(x)}</dd>`).join('')}</dl>`;
  };
  // While his details are open they follow every frame.
  function paintDet() {
    if (!sheetEl || sheetEl.kind !== 'details') return;
    const host = sheetEl.sheet.querySelector('[data-ck-detbody]');
    if (!host) return;
    const h = detBodyHtml();
    if (host.dataset.v !== h) { host.dataset.v = h; host.innerHTML = h; }
  }
  function openDetails() {
    const sheet = sheetFor('details', null);
    sheet.innerHTML = `<div class="sh-t" id="ckSheetT">${DN}’s details</div><p class="sh-s">The plumbing, for when something goes wrong.</p><details><summary>LLM vendor ladder</summary><div data-ck-ladder></div></details><div data-ck-detbody></div>
      <div class="sh-btns"><button class="ck-btn" data-ck-restart title="He looks stuck: restart him on the same conversation">Stuck? Restart ${DN}</button><button class="ck-btn" data-ck-close>Close</button></div>`;
    sheet.querySelector('[data-ck-close]').onclick = () => closeSheet();
    sheet.querySelector('[data-ck-restart]').onclick = () => { closeSheet(); askRestart(); };
    paintDet();
    mountSharedLadder(sheet.querySelector('[data-ck-ladder]'),'carl-operator');
  }
  head.onclick = () => openDetails();

  /* ---- paint everything cheap; tick the ages every second ---- */
  const paintStuck = () => { const show = C.state === 'busy' || !!C.starting; stuckScope.querySelectorAll('[data-ck-stuck]').forEach((b) => { if (b.hidden === show) b.hidden = !show; }); };
  function paintAll() { paintStuck(); paintState(); paintComposer(); paintTail(); paintEarlier(); items.forEach((x) => { if (x.kind === 'ex' && !x.past) paintEx(x); }); ensureDeath(); paintBack(); paintDet(); follow(); }
  const secTick = setInterval(() => {
    if (!wtView.isConnected) return;
    root.querySelectorAll('[data-ck-at]').forEach((e) => { const v = agoS(Math.min(Date.now(), Number(e.dataset.ckAt))); if (e.textContent !== v) e.textContent = v; });
    root.querySelectorAll('[data-ck-for]').forEach((e) => { const v = dur((Date.now() - Number(e.dataset.ckFor)) / 1000); if (e.textContent !== v) e.textContent = v; });
    root.querySelectorAll('[data-ck-in]').forEach((e) => { const v = inWords(Number(e.dataset.ckIn)); if (e.textContent !== v) e.textContent = v; });
    root.querySelectorAll('[data-ck-usage]').forEach((e) => { const v = usageAge(); if (e.textContent !== v) e.textContent = v; });
    tickProg();
    const ex = activeEx();
    if (ex) paintEx(ex);
    paintState();
  }, 1000);
  const onKey = (e) => { if (e.key === 'Escape' && sheetEl) closeSheet(); };
  document.addEventListener('keydown', onKey);
  const onMq = () => { paintComposer(); paintState(); };
  if (mqDesk.addEventListener) mqDesk.addEventListener('change', onMq);

  subs.push(
    on('op.event', (m) => onFrame(m)),
    on('snapshot', () => restore(true)),
    on('hub.hello', () => { if (!S.online) restore(true); }),
    on('machine.offline', () => paintAll()),
    on('machine.online', () => restore(true)),
    () => {
      clearInterval(secTick);
      document.removeEventListener('keydown', onKey);
      if (mqDesk.removeEventListener) mqDesk.removeEventListener('change', onMq);
      if (ro) ro.disconnect();
      clearTimeout(lookT);
      closeSheet();
    },
  );
  paintAll();
  // Land on the newest exchange, at rest: entrances (and the mark's state
  // changes) run only for what happens after the first state is painted.
  Promise.all([restore(), new Promise((r) => setTimeout(r, 400))]).then(() => requestAnimationFrame(() => { liveView = true; wtView.classList.add('ck-live'); }));
}
