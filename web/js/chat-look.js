// chat-look.js — the one look every chat in Mothership wears (Lenny, 2026-10-22:
// "all of my chats should look as identical to Muse as possible: clean, easy to
// read, no noise"). Shared by CARL's chat (#/talk), Fieldagent, the agent desks
// (Inventory, Harry), the session chats and Coach, so the look cannot drift.
//
// What lives here:
//  • the Muse rules: soft pill bubbles, nothing written under a message;
//  • the swipe-left reveal (Google Messages): the message column slides left
//    and a narrow right-hand column shows each message's details beside its
//    own bubble — time, model, how long, the cost line. On a phone you hold it
//    and release returns it; on a desk Shift+scroll (or the "Message details"
//    row in the sidebar / menu) toggles it and it stays;
//  • the chat-time app bar: the MOTHERSHIP banner, the bell and Carl's inbox
//    leave the top of the screen inside a chat (body.mu-chat); the bell and the
//    inbox become rows in the chat's sidebar or menu, and the menu button wears
//    a dot while either has something for him;
//  • small shared parts: the machine pill adopted into a chat header, a mic
//    button that types what he says (SpeechRecognition where the browser has
//    it), and a tap on a bubble that shows that message's action buttons;
//  • Summaries only (2026-10-22): a sidebar switch, remembered on the device,
//    that shows each reply as its plain-English block alone with a "Show
//    details" link that unfolds the whole reply in place. A reply without a
//    block shows in full; decision cards and media cards stay visible either way.
//
// A page marks its scrolling thread with .mu-lane and gives each bubble a
// .mu-meta child (metaHtml). Everything else is CSS on the page's own classes.

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const DESK_MQ = '(min-width: 1100px)';
const wide = () => { try { return window.matchMedia(DESK_MQ).matches; } catch { return false; } };
export const META_W = { phone: 112, desk: 168 };
export const metaWidth = () => (wide() ? META_W.desk : META_W.phone);

const ICO = {
  bell: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>',
  inbox: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13l2.5-8h13L21 13v6H3z"/><path d="M3 13h5l1.5 3h5L16 13h5"/></svg>',
  info: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M15 5v14M17.5 9h1M17.5 12h1"/></svg>',
  mic: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  pc: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  sum: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M4 12h10M4 17h7"/></svg>',
};

const CSS = `
/* ── inside a chat the app bar is gone: the chat's own header is the top bar ── */
body.mu-chat #topbar { display: none; }
/* ── the swipe-left reveal (Google Messages, 2026-10-22 fix): the whole message column slides left
   as ONE transform on the lane's children — no padding, so bubble widths never change, nothing
   reflows, the scroll position stays put — and each message's details sit in the strip it vacated,
   a column on the right positioned from the ROW's right edge (the row is the containing block). ── */
.mu-lane { --mu-shift: 0px; --mu-metaw: ${META_W.phone}px; touch-action: pan-y; overflow-x: hidden; }
@media ${DESK_MQ} { .mu-lane { --mu-metaw: ${META_W.desk}px; } }
.mu-lane > * { transform: translateX(calc(-1 * var(--mu-shift))); will-change: transform; }
.mu-lane:not([data-mu-drag]) > * { transition: transform .24s cubic-bezier(.2,.8,.2,1); }
.mu-row { position: relative; }
.mu-meta { display: none; position: absolute; top: 0; left: 100%; bottom: 0; width: var(--mu-shift); overflow: hidden; pointer-events: none; white-space: normal; text-align: left; }
.mu-lane:not([data-mu-drag]) .mu-meta { transition: width .24s cubic-bezier(.2,.8,.2,1); }
.mu-lane[data-mu-reveal] .mu-meta, .mu-lane[data-mu-drag] .mu-meta { display: block; }
.mu-meta-in { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); max-height: 100%; width: calc(var(--mu-metaw) - 12px); font: 400 11.5px/1.35 var(--cl-sans, 'Inter', system-ui, sans-serif); color: var(--mu-muted, var(--cl-muted, #8b96a8)); overflow-wrap: anywhere; }
.mu-meta-in b { font-weight: 600; color: var(--mu-ink, var(--cl-body, inherit)); }
/* small type on a light theme reads darker (4.5:1 even against the tan bubble beside it);
   chat-skin.js marks a light shell data-cs-light, app.js a light session chat data-mu-light */
:is([data-cs-light], .chat[data-mu-light]) .mu-meta-in { color: #4b4f55; }
/* the receipts of a message of his (Sent · He has it · Replying · Done) live in its column, one per line */
.mu-meta-in .ck-rc { display: flex; flex-direction: column; align-items: flex-start; row-gap: 1px; margin: 4px 0 0; padding: 0; font: inherit; color: inherit; }
.mu-meta-in .ck-rc li + li::before { content: none; margin: 0; }
.mu-meta-in .ck-rc li { gap: 4px; white-space: normal; }
/* his "Yes, do it" on a decision card arrives as his own line: one short word of it, never the tags */
.chat .msg.user.mu-yes > .bubble, .ck-q.mu-yes { background: none !important; box-shadow: none !important; border: 0 !important; padding: 2px 2px !important; color: var(--mu-muted, var(--cl-muted, #8b96a8)) !important; font: 500 13.5px/1.4 var(--cl-sans, 'Inter', system-ui, sans-serif) !important; }
.chat .msg.user.mu-yes > .bubble::before, .ck-q.mu-yes::before { content: '\\2713\\00a0'; color: var(--cl-ok, #2f8a54); font-weight: 700; }
/* room beside the short line for two lines of its details (what he said yes to, and when) */
.chat .msg.user.mu-yes > .bubble, .ck-q.mu-yes { min-height: 50px; display: flex; align-items: flex-start; }
@media ${DESK_MQ} { .chat .msg.user.mu-yes > .bubble, .ck-q.mu-yes { min-height: 36px; } }
/* a message of his on its way: on the page at once, a little quieter until the bridge has it */
.ck-q[data-sending], .fieldagent-row[data-pending] > .fieldagent-ubub, .ad-row[data-pending] > .ad-ubub { opacity: .62; }
/* a send that really failed: his words are back in the box and this line, under the composer, says so (a tap retries) */
.mu-send-note { display: block; margin: 0 0 4px; padding: 0 6px; color: var(--ambt, #8f5b00); font: 500 12.5px/1.4 var(--cl-sans, 'Inter', system-ui, sans-serif); cursor: pointer; }
.mu-send-note:empty { display: none; }
/* the inline decision card (supercarl-inline.js) was inked for a dark page; on a light scheme its words go dark */
:is([data-cs-light], .chat[data-mu-light]) .sc-inline-h { color: #1f4fb0; }
:is([data-cs-light], .chat[data-mu-light]) .sc-inline-a { color: #1b1c1f; }
:is([data-cs-light], .chat[data-mu-light]) :is(.sc-inline-w, .sc-inline-st) { color: #4b4f55; }
:is([data-cs-light], .chat[data-mu-light]) .sc-inline-st.ok { color: #156336; }
:is([data-cs-light], .chat[data-mu-light]) .sc-inline-st.err { color: #b3261e; }
@media (prefers-reduced-motion: reduce) { .mu-lane > *, .mu-meta { transition: none !important; } }
/* ── the dot on a menu button: the bell or the inbox has something for him ── */
.mu-dot { position: relative; }
.mu-dot::after { content: ''; position: absolute; top: 5px; right: 5px; width: 9px; height: 9px; border-radius: 50%; background: #e5484d; box-shadow: 0 0 0 2px var(--cl-bg, #0a0e14); }
/* ── the machine dot (2026-10-24): the header no longer carries the "workstation" pill; the sidebar button
   wears the machine's state as a small dot in its TOP-LEFT corner (the red notice dot keeps top-right).
   online = solid green · reconnecting = amber · offline = a red ring (hollow, so it never reads as the
   solid red notice dot) · not connected = grey. ── */
.mu-mdot { position: relative; }
.mu-mdot::before { content: ''; position: absolute; top: 3px; left: 3px; width: 9px; height: 9px; box-sizing: border-box; border-radius: 50%; background: var(--mu-mc, #8b96a8); border: 2px solid var(--mu-mc, #8b96a8); box-shadow: 0 0 0 2px var(--cl-raise, var(--cl-bg, #0a0e14)); pointer-events: none; }
.mu-mdot[data-mu-m=on] { --mu-mc: #2fbf71; }
.mu-mdot[data-mu-m=wait] { --mu-mc: #e8a33d; }
.mu-mdot[data-mu-m=off] { --mu-mc: #e5484d; }
.mu-mdot[data-mu-m=off]::before { background: var(--cl-raise, var(--cl-bg, #0a0e14)); }
.mu-mdot[data-mu-m=none] { --mu-mc: #8b96a8; }
.mu-nrow[data-mu=machine] .mu-mlight { flex: none; width: 9px; height: 9px; box-sizing: border-box; border-radius: 50%; margin: 0 4px; background: var(--mu-mc, #8b96a8); border: 2px solid var(--mu-mc, #8b96a8); }
.mu-nrow[data-mu=machine][data-mu-m=on] { --mu-mc: #2fbf71; }
.mu-nrow[data-mu=machine][data-mu-m=wait] { --mu-mc: #e8a33d; }
.mu-nrow[data-mu=machine][data-mu-m=off] { --mu-mc: #e5484d; }
.mu-nrow[data-mu=machine][data-mu-m=off] .mu-mlight { background: none; }
.mu-nrow[data-mu=machine] .mu-mword { margin-left: auto; color: var(--cl-muted, #8b96a8); font-weight: 400; }
/* ── the top of a chat thread fades out under the header instead of slicing a line in half: a strip hung
   under the header, the chat's own background fading to nothing (static paint — a mask on the scroller
   repainted the whole thread on every scroll frame) ── */
.mu-fadehead { position: relative; z-index: 4; }
.mu-fadehead::after { content: ''; position: absolute; left: 0; right: 0; top: 100%; height: var(--mu-fade, 24px); background: linear-gradient(to bottom, var(--cl-bg, #0a0e14), transparent); pointer-events: none; }
/* ── the sidebar rows: Notifications · Carl's inbox · Message details ── */
.mu-notices { display: flex; flex-direction: column; gap: 4px; }
.mu-nrow { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 40px; padding: 0 10px; border: 1px solid var(--cl-line2, rgba(255,255,255,.14)); border-radius: 10px; background: none; color: var(--cl-body, inherit); font: 500 13px/1 var(--cl-sans, 'Inter', system-ui, sans-serif); cursor: pointer; text-align: left; }
.mu-nrow svg { flex: none; color: var(--cl-muted, #8b96a8); }
.mu-nrow:hover { background: var(--cl-hover, rgba(255,255,255,.06)); color: var(--cl-text, inherit); }
.mu-nrow[aria-pressed="true"] { background: var(--cl-sel, rgba(255,255,255,.1)); color: var(--cl-text, inherit); }
.mu-nrow[aria-pressed="true"] svg { color: var(--cl-accent, #5b9dff); }
.mu-nrow .n { margin-left: auto; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 10px; background: #e5484d; color: #fff; font: 700 11px/20px var(--cl-sans, 'Inter', system-ui, sans-serif); text-align: center; }
.mu-nrow .n[hidden], .mu-nrow[hidden] { display: none; }
/* ── the machine pill, adopted into a chat header ── */
.mu-pill-slot { flex: none; margin-left: auto; display: flex; align-items: center; }
.mu-pill-slot:empty { display: none; }
.mu-pill-slot .pill { border-radius: 999px; background: var(--cl-raise, #131a26); color: var(--cl-text, #e8edf5); border: 1px solid var(--cl-line2, rgba(255,255,255,.14)); font: 500 12.5px/1 var(--cl-sans, 'Inter', system-ui, sans-serif); padding: 8px 12px; gap: 7px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
/* ── the round menu button on the left of a chat header ── */
.mu-round { width: 40px !important; height: 40px !important; border-radius: 50% !important; background: var(--cl-raise, #131a26) !important; border: 1px solid var(--cl-line, rgba(255,255,255,.08)) !important; box-shadow: 0 1px 4px rgba(0,0,0,.08); color: var(--cl-text, #e8edf5) !important; }
.mu-round:hover { background: var(--cl-raise2, #1a2333) !important; }
/* ── the mic in a composer ── */
.mu-mic { flex: none; width: 36px; height: 36px; border: 0; border-radius: 50%; background: none; color: var(--cl-text, #e8edf5); display: grid; place-items: center; cursor: pointer; }
.mu-mic:hover { background: var(--cl-hover, rgba(255,255,255,.06)); }
.mu-mic.rec { color: #e5484d; animation: muRec 1.1s ease-in-out infinite; }
.mu-mic[hidden] { display: none; }
@keyframes muRec { 50% { transform: scale(1.14); } }
@media (prefers-reduced-motion: reduce) { .mu-mic.rec { animation: none; } }
/* ── Reply view: collapsed by default; the switch expands every summary ── */
.mu-nrow.mu-sw .mu-knob { flex: none; margin-left: auto; position: relative; width: 36px; height: 20px; border-radius: 10px; background: var(--cl-line2, rgba(255,255,255,.2)); transition: background .18s; }
.mu-nrow.mu-sw .mu-knob::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.35); transition: transform .18s; }
.mu-nrow.mu-sw[aria-checked="true"] .mu-knob { background: var(--cl-accent, #5b9dff); }
.mu-nrow.mu-sw[aria-checked="true"] .mu-knob::after { transform: translateX(16px); }
@media (prefers-reduced-motion: reduce) { .mu-nrow.mu-sw .mu-knob, .mu-nrow.mu-sw .mu-knob::after { transition: none; } }
/* ── the folded reply: its summary, a "Show details" link, the rest hidden until tapped ── */
.mu-sum { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0 6px; position: relative; margin-top: 8px; }
.mu-sum-t { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.mu-sum-t { flex: 1 1 14em; min-width: 0; }
.mu-sum-acts { flex: none; display: flex; margin: 0 -10px -8px auto; }
.mu-sum-acts button { appearance: none; display: grid; place-items: center; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 10px; background: none; color: var(--mu-muted, var(--cl-muted, #8b96a8)); cursor: pointer; }
.mu-sum-acts button:hover { color: var(--cl-text, inherit); background: var(--cl-line2, rgba(0,0,0,.06)); }
.mu-sum-more svg { transition: transform .16s; }
[data-mu-open] > .mu-sum .mu-sum-more svg { transform: rotate(180deg); }
/* The full reply lives above the summary. Its original summary controls are hidden to avoid two copies. */
.mu-folded > .ck-pe, .mu-folded .ck-pe, .mu-folded .mu-pe { display: none !important; }
.fieldagent-row:has(.mu-folded) > .fieldagent-acts [data-copy], .ad-row:has(.mu-folded) > .ad-acts [data-copy], .mu-folded > .meta-line .copybtn { display: none !important; }
.ck-lar:has(.mu-folded) .cs-copy { display: none !important; }
.msg.ai.mu-folded > .meta-line { display: none !important; }
/* folded: everything but the summary, the details column, the buttons line and the path down to a kept card */
.mu-folded:not([data-mu-open]) > :not(.mu-sum):not(.mu-stay):not(.mu-meta):not(.meta-line):not([data-mu-path]):not([data-mu-keep]) { display: none !important; }
.mu-folded:not([data-mu-open]) [data-mu-path] > :not(.mu-meta):not([data-mu-path]):not([data-mu-keep]) { display: none !important; }
/* The plain-English part lifted out of a code fence (liftPlainEnglish): prose in the chat font, copy and
   Read-it-to-me beside it — never over it, never a monospace line that scrolls sideways. */
.mu-pe { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0 6px; margin: 10px 0 0; }
.mu-pe-t { flex: 1 1 14em; min-width: 0; margin: 0; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.mu-pe-acts { flex: none; display: flex; margin: 0 -10px -8px auto; }   /* beside the words where there is room; under their last line, right-aligned, where there is not — never over them */
.mu-pe-acts button { appearance: none; display: grid; place-items: center; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 10px; background: none; color: var(--mu-muted, var(--cl-muted, #8b96a8)); cursor: pointer; }
.mu-pe-acts button:hover { color: var(--cl-text, inherit); background: var(--cl-line2, rgba(0,0,0,.06)); }
.mu-pe-acts button.ok { color: #2a9d6a; }
/* An activity note (2026-10-24, Lenny: "sometimes there are notes in between things and sometimes there
   are not"): what happened, never who said what. One small muted line, its time at the end, no bubble,
   no bullet, no quote bar; a longer one opens on a tap. Only a genuine error (.bad) turns red. */
.mu-act { display: flex; align-items: baseline; gap: 8px; min-width: 0; margin: 0; font: 400 13px/1.45 var(--cl-sans, var(--text, system-ui)); color: var(--cl-muted, var(--ink3, #8b96a8)); letter-spacing: 0; }
.mu-act-t { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mu-act-at { flex: none; margin-left: auto; font-size: 12px; opacity: .85; white-space: nowrap; }
.mu-act[data-open] .mu-act-t, .mu-act:has(button) .mu-act-t, .mu-act.bad .mu-act-t { white-space: normal; overflow: visible; overflow-wrap: anywhere; }
.mu-act[data-open], .mu-act:has(button), .mu-act.bad { flex-wrap: wrap; }
.mu-act b, .mu-act .own { color: inherit; font-weight: 500; font-style: normal; }
.mu-act.bad { color: color-mix(in srgb, #e5484d 58%, var(--cl-text, var(--ink1, #e8edf5))); }   /* red toward the theme's ink: readable on light and dark */
.mu-act.amb { color: color-mix(in srgb, #d4891a 55%, var(--cl-text, var(--ink1, #e8edf5))); }
`;

/** The shared rules, once per page. */
export function injectChatLook() {
  wireFoldTaps();
  if (document.getElementById('mu-look-css')) return;
  const s = document.createElement('style');
  s.id = 'mu-look-css';
  s.textContent = CSS;
  document.head.appendChild(s);
}

/* ── his "Yes, do it" echo ──────────────────────────────────────────────── */
// A tap on a decision card's "Yes, do it" reaches the session as a line of his:
// "Yes, go ahead: <action> (for <session>) [machine:…] [session:…] [ref:…]".
// He finds the bubble redundant (2026-10-22): a chat shows "You said yes" and
// keeps the action in the details column; the tags never show anywhere.
export const YES_ECHO_RE = /^Yes, go ahead: ([\s\S]*?)(?:\s*\(for [^)\n]*\))?\s*((?:\[(?:machine|session|ref):[^\]]*\]\s*)+)$/;
export function yesEcho(text) {
  const m = YES_ECHO_RE.exec(String(text || '').trim());
  return m ? { action: m[1].trim() } : null;
}
export const YES_WORDS = 'You said yes';

/* ── the plain-English block of a reply ─────────────────────────────────── */
/**
 * The summary the orb reads (the block ~/.claude/CLAUDE.md asks for): a line
 * "In plain English:" (bold or not) then a fence of prose; or the legacy fence
 * that starts "PLAIN ENGLISH:". '' when a reply carries none. aloud-chat.js
 * re-exports this very function, so the orb and the fold read the same words.
 */
export function extractPlainEnglish(t) {
  t = String(t || '');
  let m = t.match(/```[^\n]*\n?\s*PLAIN ENGLISH:\s*([\s\S]*?)(?:```|$)/);
  if (m) return m[1].trim();
  m = t.match(/(?:\*\*)?in plain english:?(?:\*\*)?[ \t]*\n+```[^\n]*\n([\s\S]*?)(?:```|$)/i);
  if (m) return m[1].trim();
  return '';
}

/* ── A plain-English fence rendered as a <pre> → prose ────────────────────────
   The standing rule writes the summary as a fenced block under "In plain English:". Rendered
   raw, that is a monospace box one line tall that scrolls sideways with the code-copy button
   over its words (Lenny's 2026-10-23 01:19 screenshot). Every chat calls this on a freshly
   painted reply: the <pre> becomes a .mu-pe paragraph in the chat font with copy and
   Read-it-to-me beside it, and the label paragraph above it goes (Carl's rule: never a label).
   Idempotent; a <pre> that is not the summary is left alone. */
const PE_LABEL_RE = /^\s*(?:in plain english|plain english)\s*:?\s*$/i;
const PE_LEGACY_RE = /^\s*PLAIN ENGLISH:\s*/i;
const PE_ICONS = {
  copy: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>',
  speak: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></svg>',
};
export function liftPlainEnglish(root) {
  if (!root || !root.querySelectorAll) return 0;
  let n = 0;
  for (const pre of [...root.querySelectorAll('pre')]) {
    if (!pre.isConnected || pre.closest('.mu-pe, .sc-inline')) continue;
    const code = pre.querySelector('code') || pre;
    let text = code.textContent || '';
    let label = null;
    if (PE_LEGACY_RE.test(text)) text = text.replace(PE_LEGACY_RE, '');
    else {
      let prev = pre.previousElementSibling;
      while (prev && !prev.textContent.trim()) prev = prev.previousElementSibling;
      if (!prev || !/^(P|H[1-6]|DIV|STRONG|B)$/.test(prev.tagName) || !PE_LABEL_RE.test(prev.textContent || '')) continue;
      label = prev;
    }
    text = text.replace(/^\n+/, '').replace(/\s+$/, '');
    if (!text.trim()) continue;
    const box = document.createElement('div');
    box.className = 'mu-pe';
    box.innerHTML = `<p class="mu-pe-t"></p><span class="mu-pe-acts"><button type="button" class="mu-pe-copy" aria-label="Copy the plain-English summary" title="Copy">${PE_ICONS.copy}</button><button type="button" class="mu-pe-speak" aria-label="Read it to me" title="Read it to me">${PE_ICONS.speak}</button></span>`;
    box.querySelector('.mu-pe-t').textContent = text;
    pre.replaceWith(box);
    if (label) label.remove();
    n++;
  }
  return n;
}
if (typeof document !== 'undefined' && !document.__muPeWired) {
  document.__muPeWired = true;
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('.mu-pe-copy, .mu-pe-speak, .mu-sum-copy, .mu-sum-speak');
    if (!b) return;
    e.stopPropagation();
    const text = b.closest('.mu-pe, .mu-sum')?.querySelector('.mu-pe-t, .mu-sum-t')?.textContent || '';
    if (b.matches('.mu-pe-copy, .mu-sum-copy')) {
      try { await navigator.clipboard.writeText(text); b.classList.add('ok'); setTimeout(() => b.classList.remove('ok'), 1400); } catch { /* no clipboard */ }
      return;
    }
    import('./views/aloud.js?v=10').then((m) => m.readAloud && m.readAloud(text)).catch(() => {});
  });
  // A note cut to one line opens on a tap (and closes on the next).
  document.addEventListener('click', (e) => {
    if (e.target.closest('button, a')) return;
    const n = e.target.closest('.mu-act');
    if (!n) return;
    const t = n.querySelector('.mu-act-t');
    if (n.hasAttribute('data-open')) n.removeAttribute('data-open');
    else if (t && t.scrollWidth > t.clientWidth + 1) n.setAttribute('data-open', '');
  });
}

/** One activity note's markup (Carl, Fieldagent, every agent desk): the words are HTML the caller escaped. */
export const actNote = (html, when = '', cls = '') => `<div class="mu-act${cls ? ` ${cls}` : ''}"><span class="mu-act-t">${html}</span>${when ? `<span class="mu-act-at">${when}</span>` : ''}</div>`;

/* ── Summaries only ─────────────────────────────────────────────────────── */
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };
export const SUM_KEY = 'ms_chat_summaries';
/** The device's pick: collapsed unless he chooses Always expand. Old Summaries only=off also collapses. */
export const summariesOn = () => lsGet(SUM_KEY) !== 'expand';
const paintSumRows = () => document.querySelectorAll('.mu-nrow[data-mu="summaries"]').forEach((b) => b.setAttribute('aria-checked', String(!summariesOn())));
/** Turn it on or off: every open chat hears `mu-summaries` on document and repaints. */
export function setSummaries(on) {
  lsSet(SUM_KEY, on ? 'collapse' : 'expand');
  paintSumRows();
  document.dispatchEvent(new CustomEvent('mu-summaries', { detail: { on: !!on } }));
}
/** The switch row for a sidebar or menu. */
export function summaryRowHtml() {
  return `<button type="button" class="mu-nrow mu-sw" role="switch" aria-checked="${!summariesOn()}" data-mu="summaries">${ICO.sum}<span>Always expand</span><i class="mu-knob" aria-hidden="true"></i></button>`;
}
/** What stays visible in a folded reply: decision cards and media cards. */
export const KEEP_SEL = '.sc-inline, .chat-media, .chat-media-card, .ck-q-media, figure';
/** The summary block as a string (for a page that renders its thread as HTML). */
export const summaryHtml = (summary, open = false) => `<div class="mu-sum"><p class="mu-sum-t">${esc(summary)}</p><span class="mu-sum-acts"><button type="button" class="mu-sum-more" aria-expanded="${!!open}" aria-label="${open ? 'Collapse' : 'Expand'} full reply" title="${open ? 'Collapse' : 'Expand'} full reply"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button><button type="button" class="mu-sum-copy" aria-label="Copy the plain-English summary" title="Copy">${PE_ICONS.copy}</button><button type="button" class="mu-sum-speak" aria-label="Read it to me" title="Read it to me">${PE_ICONS.speak}</button></span></div>`;
/** Mark the path down to every kept card under a folded host (the CSS hides everything else). */
export function markKeeps(host, keep = KEEP_SEL) {
  host.querySelectorAll('[data-mu-path], [data-mu-keep]').forEach((n) => { n.removeAttribute('data-mu-path'); n.removeAttribute('data-mu-keep'); });
  host.querySelectorAll(keep).forEach((n) => {
    if (n.closest('.mu-sum') || (n.parentElement && n.parentElement.closest('[data-mu-keep]'))) return;   // inside the summary, or inside a kept card already
    n.setAttribute('data-mu-keep', '');
    for (let p = n.parentElement; p && p !== host; p = p.parentElement) p.setAttribute('data-mu-path', '');
  });
  const more = host.querySelector(':scope > .mu-sum .mu-sum-more');
  if (more) more.setAttribute('aria-expanded', String(host.hasAttribute('data-mu-open')));
}
/** Sweep: mark every folded host under root (after a page re-renders its thread from strings). */
export function markAllKeeps(root, keep) { root.querySelectorAll('.mu-folded').forEach((h) => { h.toggleAttribute('data-mu-open', !summariesOn()); markKeeps(h, keep); }); }
/**
 * Fold (or unfold) one rendered reply in place. `host` is the element that
 * holds the whole reply; `summary` its plain-English words ('' = show in full).
 * With Summaries only off, or no summary, the host is left whole. A host that
 * already carries a .mu-sum with the same words keeps it (and its open state).
 * `metaFrom`: an element whose .mu-meta (the details column) is mirrored onto
 * the summary, so the swipe-left reveal still shows the stamps beside it.
 */
export function foldReply(host, summary, { keep = KEEP_SEL, metaFrom = null } = {}) {
  if (!host) return false;
  const want = !!summary;
  const old = host.querySelector(':scope > .mu-sum');
  if (!want) {
    if (old) old.remove();
    host.classList.remove('mu-folded'); host.removeAttribute('data-mu-open');
    host.querySelectorAll('[data-mu-path], [data-mu-keep]').forEach((n) => { n.removeAttribute('data-mu-path'); n.removeAttribute('data-mu-keep'); });
    return false;
  }
  if (!old) host.insertAdjacentHTML('beforeend', summaryHtml(summary, host.hasAttribute('data-mu-open')));
  else if (old.querySelector('.mu-sum-t')?.textContent !== summary) old.outerHTML = summaryHtml(summary, host.hasAttribute('data-mu-open'));
  const sum = host.querySelector(':scope > .mu-sum');
  if (metaFrom) {
    const src = metaFrom.querySelector(':scope > .mu-meta');
    let dst = sum.querySelector(':scope > .mu-meta');
    if (src) { if (!dst) { sum.insertAdjacentHTML('beforeend', src.outerHTML); } else if (dst.innerHTML !== src.innerHTML) dst.innerHTML = src.innerHTML; }
    else if (dst) dst.remove();
  }
  host.classList.add('mu-folded');
  host.toggleAttribute('data-mu-open', !summariesOn());
  markKeeps(host, keep);
  return true;
}
let foldWired = false;
function wireFoldTaps() {
  if (foldWired) return;
  foldWired = true;
  document.addEventListener('click', (e) => {
    const b = e.target.closest('.mu-sum-more');
    if (!b) return;
    const host = b.closest('.mu-folded');
    if (!host) return;
    e.preventDefault(); e.stopPropagation();
    const open = host.toggleAttribute('data-mu-open');
    b.setAttribute('aria-expanded', String(open));
    b.setAttribute('aria-label', `${open ? 'Collapse' : 'Expand'} full reply`);
    b.title = `${open ? 'Collapse' : 'Expand'} full reply`;
  }, true);
}

/** "2:04 PM · claude-sonnet-5-5 via Claude · answered in 12.4 s" → its parts. */
export const metaBits = (text) => String(text || '').split('·').map((s) => s.trim()).filter(Boolean);

/** The hidden details column for one bubble: one part per line. */
export function metaHtml(bits) {
  const list = Array.isArray(bits) ? bits : metaBits(bits);
  return `<div class="mu-meta" aria-hidden="true"><div class="mu-meta-in">${list.map((b) => esc(b)).join('<br>')}</div></div>`;
}

/** Fill (or add) a bubble's details column. */
export function setMeta(bubble, bits) {
  if (!bubble) return;
  const list = Array.isArray(bits) ? bits : metaBits(bits);
  let m = bubble.querySelector(':scope > .mu-meta');
  if (!m) { bubble.insertAdjacentHTML('beforeend', metaHtml([])); m = bubble.lastElementChild; }
  const html = list.map((b) => esc(b)).join('<br>');
  const inn = m.firstElementChild;
  if (inn.innerHTML !== html) inn.innerHTML = html;
}

/* ── the swipe-left reveal ──────────────────────────────────────────────── */
/**
 * Wire the reveal on a scrolling thread (the .mu-lane). Touch: a sideways
 * drag to the left opens the column as far as the finger goes; letting go
 * returns it (Lenny: "Release returns it"). A desk: Shift+scroll (or a
 * sideways wheel) toggles it, and toggle() is for a "Message details" row.
 */
export function wireReveal(lane) {
  lane.classList.add('mu-lane');
  const ac = new AbortController();
  const { signal } = ac;
  let on = false;
  let raf = 0;
  let pending = null;
  let p = null;
  const paint = (px, drag) => {
    lane.style.setProperty('--mu-shift', `${Math.round(px)}px`);
    lane.toggleAttribute('data-mu-drag', !!drag);
    lane.toggleAttribute('data-mu-reveal', px > 0 && !drag);
  };
  const schedule = (px) => { pending = px; if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(pending, true); }); };
  const set = (v) => {
    on = !!v;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    paint(on ? metaWidth() : 0, false);
    lane.dispatchEvent(new CustomEvent('mu-reveal', { detail: { on }, bubbles: true }));
  };
  lane.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.button) return;
    p = { id: e.pointerId, x: e.clientX, y: e.clientY, axis: null };
  }, { signal });
  lane.addEventListener('pointermove', (e) => {
    if (!p || e.pointerId !== p.id) return;
    const dx = e.clientX - p.x; const dy = e.clientY - p.y;
    if (!p.axis) {
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.3) { p.axis = 'x'; try { lane.setPointerCapture(e.pointerId); } catch { /* not held */ } }
      else if (Math.abs(dy) > 10) p.axis = 'y';
      else return;
    }
    if (p.axis !== 'x') return;
    const base = on ? metaWidth() : 0;
    schedule(Math.max(0, Math.min(metaWidth(), base - dx)));
  }, { signal });
  const end = (e) => {
    if (!p || e.pointerId !== p.id) return;
    const was = p; p = null;
    if (was.axis === 'x') { if (raf) { cancelAnimationFrame(raf); raf = 0; } paint(on ? metaWidth() : 0, false); }
  };
  lane.addEventListener('pointerup', end, { signal });
  lane.addEventListener('pointercancel', end, { signal });
  lane.addEventListener('wheel', (e) => {
    const sideways = e.shiftKey ? e.deltaY || e.deltaX : e.deltaX;
    if (!e.shiftKey && Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    if (Math.abs(sideways) < 4) return;
    if (e.shiftKey) e.preventDefault();
    const want = sideways > 0;
    if (want !== on) set(want);
  }, { signal, passive: false });
  const mq = window.matchMedia(DESK_MQ);
  const onMq = () => { if (on) paint(metaWidth(), false); };
  try { mq.addEventListener('change', onMq, { signal }); } catch { /* old webview */ }
  return {
    get on() { return on; },
    set,
    toggle: () => set(!on),
    destroy: () => { ac.abort(); if (raf) cancelAnimationFrame(raf); },
  };
}

/** A tap on a bubble shows that message's own action buttons (one row open at a time). */
export function wireActsTap(lane, rowSel, bubbleSel) {
  const h = (e) => {
    if (e.target.closest('a, button, input, textarea, select, pre, img, video, audio')) return;
    const sel = window.getSelection && window.getSelection();
    if (sel && String(sel).length) return;
    const bub = e.target.closest(bubbleSel);
    const row = bub && bub.closest(rowSel);
    if (!row || !lane.contains(row)) return;
    const was = row.hasAttribute('data-mu-acts');
    lane.querySelectorAll(`${rowSel}[data-mu-acts]`).forEach((r) => r.removeAttribute('data-mu-acts'));
    if (!was) row.setAttribute('data-mu-acts', '');
  };
  lane.addEventListener('click', h);
  return () => lane.removeEventListener('click', h);
}

/* ── the chat-time app bar ─────────────────────────────────────────────── */
const badgeCounts = () => {
  const bell = document.getElementById('bellBadge');
  const inb = document.querySelector('#scInboxBtn .badge');
  const n = (el) => (el && !el.hidden ? (parseInt(el.textContent, 10) || 1) : 0);
  return { bell: n(bell), inbox: n(inb) };
};

/**
 * The machine's state as the app's connection dot shows it (app.js updateConnDot):
 * class "on" = the hub socket is up and the machine answers; "mid" = the hub is up
 * but the machine is offline; no class = the hub socket is down (reconnecting, or
 * not connected at all). Pure, so the four states are unit-tested.
 */
export function machineState({ cls = '', name = '' } = {}) {
  const c = ` ${cls} `;
  const raw = String(name || '').trim();
  const reconnecting = /reconnecting/i.test(raw);
  const machine = raw.replace(/\s*·\s*reconnecting.*$/i, '').trim();
  const m = machine && machine !== '—' ? machine : 'The machine';
  const Cap = m.charAt(0).toUpperCase() + m.slice(1);
  if (c.includes(' on ')) return { k: 'on', word: 'online', machine: m, label: `${Cap} online` };
  if (c.includes(' mid ')) return { k: 'off', word: 'offline', machine: m, label: `${Cap} offline` };
  if (reconnecting) return { k: 'wait', word: 'reconnecting', machine: m, label: `Reconnecting to ${m}` };
  return { k: 'none', word: 'not connected', machine: m, label: `${Cap} not connected` };
}
const readMachine = () => machineState({ cls: document.getElementById('connDot')?.className || '', name: document.getElementById('machineName')?.textContent || '' });

/**
 * Enter a chat: the app bar steps aside (the machine pill stays in it, hidden —
 * 2026-10-24 the chat header carries only the sidebar button and the agent's
 * face), the given menu buttons wear the red dot while the bell or the inbox
 * has something and the machine dot (top-left) always, and any Notifications /
 * inbox / Machine rows under root show their counts and state. machineHosts
 * defaults to dotHosts (a desk's docked-sidebar button can be added there).
 * pillSlot is accepted and ignored, for callers not yet updated. Returns leave().
 */
export function enterChat({ root, dotHosts = [], machineHosts = dotHosts } = {}) {
  injectChatLook();
  document.body.classList.add('mu-chat');
  const sync = () => {
    const c = badgeCounts();
    dotHosts.forEach((h) => h && h.classList.toggle('mu-dot', !!(c.bell || c.inbox)));
    const m = readMachine();
    const extra = c.bell || c.inbox ? ' · something new in Notifications or Carl\'s inbox' : '';
    machineHosts.forEach((h) => {
      if (!h) return;
      h.classList.add('mu-mdot');
      if (h.dataset.muM !== m.k) h.dataset.muM = m.k;
      // aria-description, not aria-label: the pages rewrite the button's label (open / fold the sidebar)
      const al = `${m.label}${extra}`;
      if (h.getAttribute('aria-description') !== al) h.setAttribute('aria-description', al);
      const t = `Sidebar · ${m.label}`;
      if (h.title !== t) h.title = t;
    });
    if (root) {
      const paint = (k, v) => root.querySelectorAll(`.mu-nrow[data-mu="${k}"] .n`).forEach((b) => { b.hidden = !v; b.textContent = v > 9 ? '9+' : String(v); });
      paint('bell', c.bell); paint('inbox', c.inbox);
      root.querySelectorAll('.mu-nrow[data-mu="machine"]').forEach((r) => {
        if (r.dataset.muM !== m.k) r.dataset.muM = m.k;
        const nm = r.querySelector('.mu-mname'); const wd = r.querySelector('.mu-mword');
        if (nm && nm.textContent !== m.machine) nm.textContent = m.machine;
        if (wd && wd.textContent !== m.word) wd.textContent = m.word;
        r.title = `${m.label} · tap to switch machine`;
      });
    }
  };
  const bar = document.getElementById('topbar');
  const mo = new MutationObserver(sync);
  if (bar) mo.observe(bar, { subtree: true, childList: true, attributes: true, characterData: true });
  sync();
  return () => {
    mo.disconnect();
    document.body.classList.remove('mu-chat');
    dotHosts.forEach((h) => h && h.classList.remove('mu-dot'));
    machineHosts.forEach((h) => { if (!h) return; h.classList.remove('mu-mdot'); delete h.dataset.muM; h.removeAttribute('aria-description'); });
  };
}

/** The rows for a chat's sidebar (or menu): Machine · Notifications · Carl's inbox · Message details · Summaries only. */
export function noticesHtml({ details = true, summaries = true, machine = true } = {}) {
  return `<div class="mu-notices" role="group" aria-label="Notifications and details">
    ${machine ? `<button type="button" class="mu-nrow" data-mu="machine" data-mu-m="none">${ICO.pc}<span class="mu-mname">Machine</span><i class="mu-mlight" aria-hidden="true"></i><span class="mu-mword"></span></button>` : ''}
    <button type="button" class="mu-nrow" data-mu="bell">${ICO.bell}<span>Notifications</span><span class="n" hidden></span></button>
    <button type="button" class="mu-nrow" data-mu="inbox">${ICO.inbox}<span>Carl's inbox</span><span class="n" hidden></span></button>
    ${details ? `<button type="button" class="mu-nrow" data-mu="details" aria-pressed="false">${ICO.info}<span>Message details</span></button>` : ''}
    ${summaries ? summaryRowHtml() : ''}
  </div>`;
}

/** Wire those rows: the bell and the inbox open the app's own sheets; details toggles the reveal. */
export function wireNotices(root, reveal, onPick) {
  root.addEventListener('click', (e) => {
    const b = e.target.closest('.mu-nrow[data-mu]');
    if (!b || !root.contains(b)) return;
    const k = b.dataset.mu;
    if (k === 'machine') document.getElementById('machinePill')?.click();   // the machine picker the pill used to open
    else if (k === 'bell') document.getElementById('bellBtn')?.click();
    else if (k === 'inbox') document.getElementById('scInboxBtn')?.click();
    else if (k === 'details' && reveal) reveal.toggle();
    else if (k === 'summaries') { setSummaries(!summariesOn()); return; }   // the chat stays open; the thread repaints
    if (onPick) onPick(k);
  });
  const paint = () => root.querySelectorAll('.mu-nrow[data-mu="details"]').forEach((b) => b.setAttribute('aria-pressed', String(!!(reveal && reveal.on))));
  document.addEventListener('mu-reveal', paint);
  paint();
  return () => document.removeEventListener('mu-reveal', paint);
}

/* ── a mic that types ──────────────────────────────────────────────────── */
export const micHtml = (id, label = 'Speak your message') => `<button type="button" class="mu-mic" ${id ? `id="${esc(id)}"` : ''} aria-label="${esc(label)}" title="${esc(label)}" aria-pressed="false">${ICO.mic}</button>`;

/** Dictation into a textarea through the browser's own SpeechRecognition; hidden where there is none. */
export function wireMic(btn, input) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!btn) return () => {};
  if (!SR) { btn.hidden = true; return () => {}; }
  let rec = null;
  let base = '';
  const stop = () => { if (rec) { try { rec.stop(); } catch { /* already */ } } };
  const fire = () => input.dispatchEvent(new Event('input', { bubbles: true }));
  const off = () => { rec = null; btn.classList.remove('rec'); btn.setAttribute('aria-pressed', 'false'); };
  btn.onclick = () => {
    if (rec) { stop(); return; }
    try { rec = new SR(); } catch { btn.hidden = true; return; }
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true;
    rec.continuous = true;
    base = input.value ? `${input.value.replace(/\s+$/, '')} ` : '';
    rec.onresult = (ev) => {
      let done = ''; let live = '';
      for (let i = 0; i < ev.results.length; i++) { const r = ev.results[i]; if (r.isFinal) done += r[0].transcript; else live += r[0].transcript; }
      input.value = base + done + live;
      fire();
    };
    rec.onend = () => { off(); fire(); input.focus(); };
    rec.onerror = off;
    try { rec.start(); btn.classList.add('rec'); btn.setAttribute('aria-pressed', 'true'); } catch { rec = null; }
  };
  return stop;
}

/* ── session chats: the .meta-line becomes the details column ──────────── */
/**
 * A session chat writes a message's details into its .meta-line (cost, when,
 * seconds) beside the speak and copy buttons. Here the written parts move into
 * the bubble's details column and only the buttons stay in the line (shown on
 * a tap); a status chip (working… / queued) is live and stays in view.
 */
export function adoptMetaLines(lane, { rowSel = '.msg', metaSel = '.meta-line', bubbleSel = '.bubble' } = {}) {
  const one = (row) => {
    const m = row.querySelector(`:scope > ${metaSel}`);
    const bub = row.querySelector(`:scope > ${bubbleSel}`);
    if (!m || !bub) return;
    const key = m.textContent;
    const loose = [...m.childNodes].some((n) => (n.nodeType === 3 && n.textContent.trim()) || (n.nodeType === 1 && n.matches('.chip:not(.statuschip):not(.mu-txt)')));
    if (m.dataset.muKey === key && !loose && bub.querySelector(':scope > .mu-meta')) return;
    m.dataset.muKey = key;
    [...m.childNodes].forEach((n) => {
      if (n.nodeType === 3) { if (!n.textContent.trim()) return; const s = document.createElement('span'); s.className = 'mu-txt'; n.replaceWith(s); s.appendChild(n); }
      else if (n.nodeType === 1 && n.matches('.chip') && !n.classList.contains('statuschip')) n.classList.add('mu-txt');
    });
    m.classList.toggle('mu-live', /[⏳↻]/.test(key) || !!m.querySelector('.statuschip.working, .statuschip[data-state="stopped"]'));
    const bits = metaBits([...m.querySelectorAll('.mu-txt')].map((e) => e.textContent).join(' · '));
    setMeta(bub, bits);
  };
  const all = () => lane.querySelectorAll(rowSel).forEach(one);
  const mo = new MutationObserver(() => all());
  mo.observe(lane, { subtree: true, childList: true, characterData: true });
  all();
  return () => mo.disconnect();
}
