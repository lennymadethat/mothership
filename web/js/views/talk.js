// CARL — the forever chat (#/talk), and nothing else on it (Lenny, 2026-10-09:
// "Need a new page to chat with Carl off the summary page and not in the
// session page but accessible in the session page ... its own tab - Carl chat
// only. The forever chat.").
//
// 2026-10-20 (Lenny): the chat wears the look copied from Claude's own chat
// (chat-skin.js, the same six colour schemes as Fieldagent's page), and the whole
// Board lives in a sidebar beside it: SuperCARL at the top, The Watcher's eye
// under him (shut = tap to arm), then every session's tile, small, scrolling
// inside the sidebar. A desk docks it (it folds away and is remembered); a
// phone slides it over the chat. The Board tab stays for the phone.
//
// The conversation itself — receipts, streaming, the stamp, the self-check
// wait, the gate, the rules — is mountDesk in ../carl-desk.js, and the board is
// the Board tab's own render (views/operator.js) mounted into the sidebar, so
// neither can disagree with the page it came from.
import { mountDesk, injectDeskCss, deskHtml, CARL_MARK, watchCarl, carlNow, carlIconMode, setCarlIconMode } from '../carl-desk.js?v=321';
import { req } from '../app.js';
import { mountCarlOrb } from '../carl-orb.js?v=6';
import * as board from './operator.js?v=313';
import { injectChatSkin, applyScheme, schemePickerHtml, wireSchemePicker } from '../chat-skin.js?v=8';
import { mountSharedLadder } from '../shared-ladders.js?v=3';
import { injectChatLook, wireReveal, wireActsTap, enterChat, noticesHtml, wireNotices, micHtml, wireMic } from '../chat-look.js?v=8';
import { telegramSectionHtml, wireTelegram } from '../carl-telegram.js?v=1';
// Agent Core slice 41 (LK1): THE chat shell's header pieces (helm chip, Fieldagent's memory bar and its wrap states, the
// Yes-do-it row) and its page list (the chat first, his own Board, then Connections and Library). This file keeps
// what is truly CARL's: the Board in the sidebar, the orb, his icon, Telegram and the operator controls.
import { mountShellChrome, helmHtml, memoryHtml, yesHtml, coreLine, IC as SHELL_IC } from '../chat-shell.js?v=7';
import { rosterFor, mountPanel, PANELS, PANEL_IDS, PANEL_ICONS } from '../agent-panels.js?v=4';

const SIDE_KEY = 'ms_carl_side';   // desk only: 'open' (default) or 'closed'
const DESK_MQ = '(min-width: 1100px)';

let unsubs = [];
let boardOn = false;
export function destroy() {
  unsubs.forEach((u) => { try { u(); } catch { /* a cleanup that throws must not keep the next view from mounting */ } });
  unsubs = [];
  if (boardOn) { try { board.destroy(); } catch { /* the board's own cleanup */ } boardOn = false; }
}

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };
const wide = () => { try { return window.matchMedia(DESK_MQ).matches; } catch { return false; } };
const STUCK_ICO = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/></svg>';
const SIDE_ICO = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg>';
const COPY_ICO = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
const CHECK_ICO = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

const CSS = `
#view:has(> .cs-shell) { padding: 0; overflow: hidden; display: flex; flex-direction: column; animation: none; }
.cs-shell { position: relative; flex: 1; min-height: 0; display: flex; background: var(--cl-bg); color: var(--cl-body); }
.cs-ib { flex: none; display: inline-grid; place-items: center; width: 40px; height: 40px; border: 0; border-radius: 9px; background: transparent; color: var(--cl-muted); cursor: pointer; }
.cs-ib:hover { background: var(--cl-hover); color: var(--cl-text); }

/* ── the sidebar: SuperCARL, The Watcher, the board ── */
.cs-side { flex: none; width: 360px; display: flex; flex-direction: column; min-height: 0; overflow: hidden auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--cl-line2) transparent; background: var(--cl-side); border-right: 1px solid var(--cl-line); transition: margin-left .24s ease, transform .24s ease; z-index: 3; }
.cs-shell[data-side=closed] .cs-side { margin-left: -361px; }
.cs-sidehead { flex: none; display: flex; align-items: center; gap: 10px; padding: 10px 8px 10px 14px; min-height: 58px; border-bottom: 1px solid var(--cl-line); }
.cs-sidehead .wt-cm { width: 30px; height: 30px; flex: none; }
.cs-me { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.cs-me .nm { font: 600 16px/1.2 var(--cl-serif); color: var(--cl-text); }
.cs-me .st { font: 12px/1.3 var(--cl-sans); color: var(--cl-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cs-me .fill { font: 11.5px/1.3 var(--cl-sans); color: var(--cl-muted); white-space: nowrap; }
.cs-me .fill[data-k=compacted] { color: #f5b842; }
/* the shell header and pages (chat-shell.js) */
.cs-shellhead { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--cl-line); }
.cs-shellhead .ck-row-m { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.cs-nav { display: flex; flex-direction: column; gap: 2px; }
.cs-nav button { display: flex; align-items: center; gap: 11px; min-height: 40px; padding: 0 10px; border: 0; border-radius: 9px; background: transparent; color: var(--cl-body); font: 500 14px/1.2 var(--cl-sans); cursor: pointer; text-align: left; }
.cs-nav button svg { flex: none; color: var(--cl-muted); }
.cs-nav button:hover { background: var(--cl-hover); }
.cs-nav button[aria-current=page] { background: var(--cl-sel); color: var(--cl-text); }
.cs-nav button[aria-current=page] svg { color: var(--cl-accent); }
.cs-page { position: absolute; inset: 0; z-index: 4; display: flex; flex-direction: column; background: var(--cl-bg); color: var(--cl-body); }
.cs-page[hidden] { display: none; }
.cs-page .cs-pbar { flex: none; display: flex; align-items: center; gap: 8px; min-height: 54px; padding: 8px 12px; border-bottom: 1px solid var(--cl-line); font: 500 15px/1.2 var(--cl-sans); color: var(--cl-text); }
.cs-page .cs-pbody { flex: 1; min-height: 0; overflow-y: auto; }
.cs-main { position: relative; }
/* Case (ooo), 2026-11-02: the sidebar always fits its height. At 1568x744 the footer (flex: none) was taller than
   the room left under the shell head, so the Board shrank to a sliver, its tiles sat under the footer and the
   footer's last rows ran under the bottom bar. Now the Board keeps a real minimum (the sticky row plus one tile
   row), the footer shrinks and scrolls inside its own space, and on a window too short even for that the whole
   sidebar scrolls (.cs-side overflow-y above), so nothing in it is ever out of reach. */
.cs-sidescroll { flex: 1 1 0; min-height: 176px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--cl-line2) transparent; }
.cs-sidefoot { flex: 0 1 auto; min-height: 112px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--cl-line2) transparent; padding: 10px 14px 12px; border-top: 1px solid var(--cl-line); display: flex; flex-direction: column; gap: 10px; }
/* Rules, moved down here from his chat header (Lenny, 2026-10-21) — the last row in the sidebar. */
.cs-rules-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-height: 40px; padding: 0 10px; border: 1px solid var(--cl-line2); border-radius: 10px; background: none; color: var(--cl-body); font: 500 13px/1 var(--cl-sans); cursor: pointer; }
.cs-rules-row:hover { background: var(--cl-hover); color: var(--cl-text); }
/* The mark/orb toggle (Lenny, 2026-10-21: "the blue orb INSTEAD of the blue 'C' mark"). */
.cs-icon-row { display: flex; align-items: center; gap: 6px; }
.cs-icon-row .lb { flex: none; font: 500 12px/1 var(--cl-sans); color: var(--cl-muted); margin-right: 2px; }
.cs-icon-opt { appearance: none; flex: 1; min-height: 36px; padding: 0 8px; border: 1px solid var(--cl-line2); border-radius: 8px; background: none; color: var(--cl-muted); font: 500 12.5px/1 var(--cl-sans); cursor: pointer; }
.cs-icon-opt:hover { color: var(--cl-text); }
.cs-icon-opt[aria-pressed="true"] { background: var(--cl-raise2); color: var(--cl-text); border-color: var(--cl-text); }
.cs-scrim { display: none; }
@media (max-width: 1099px) {
  .cs-side { position: absolute; inset: 0 auto 0 0; width: min(360px, 90vw); transform: translateX(-102%); box-shadow: 0 0 40px rgba(0,0,0,.5); z-index: 6; }
  .cs-shell[data-side=drawer] .cs-side { transform: none; }
  .cs-shell[data-side=closed] .cs-side { margin-left: 0; }
  .cs-scrim { display: block; position: absolute; inset: 0; background: rgba(0,0,0,.45); opacity: 0; pointer-events: none; transition: opacity .2s; z-index: 5; }
  .cs-shell[data-side=drawer] .cs-scrim { opacity: 1; pointer-events: auto; }
  /* One scroll for the whole drawer (Lenny, 2026-11-19: the sidebar was "impossible to navigate" on his
     phone). The desk layout nests three scroll regions - the sidebar, the Board inside it and the footer -
     and on a phone the gestures fought: the Board ate the scroll and the footer's rows (Rules, Telegram,
     Stuck?) hid inside a short strip with its own scroll. On a phone the drawer is ONE column that scrolls
     as a whole: name, then the page list, then the status rows, then the Board, then the footer - every
     row reachable with the same scroll, nothing pinned, tap targets at a phone's 44px. */
  .cs-sidescroll { flex: none; min-height: 0; overflow: visible; }
  .cs-sidefoot { flex: none; min-height: 0; overflow: visible; }
  .cs-nav { order: -1; }
  .cs-nav button { min-height: 44px; }
  .cs-icon-opt { min-height: 44px; }
  .cs-rules-row { min-height: 44px; }
  .cs-sidefoot summary { min-height: 44px; display: flex; align-items: center; }
}
@media (prefers-reduced-motion: reduce) { .cs-side, .cs-scrim { transition: none; } }

/* the Board, compact, in the sidebar's colours (its own rules assume a whole screen) */
.cs-side .wt-view { margin: 0; --gut: 14px;
  --s1: var(--cl-raise); --s2: var(--cl-raise2); --s3: var(--cl-raise2); --wl: var(--cl-line); --wl2: var(--cl-line2);
  --ink1: var(--cl-text); --ink2: var(--cl-body); --ink3: var(--cl-muted); --sky: var(--cl-send); --sky-ink: var(--cl-send-ink); --ground: var(--cl-side);   /* the send colour and its own ink: a primary button reads on every theme (2026-10-22) */
  --t2: 17px; --t3: 18px; font-size: 14px; }
/* the board's amber/red/sky inks are tuned for a dark page; a light scheme needs darker ones */
.cs-shell[data-cs-light] .cs-side .wt-view { --amb: #8f5b00; --ambt: #7a4f00; --ambbg: #fff4dc; --rd: #c0392b; --rdt: #b3261e; --skyh: #1f4fb0; }
.cs-side .wt-stick { top: 0; }
.cs-side .wt-strip, .cs-side .wt-presence, .cs-side .wt-wchip, .cs-side .wt-read-row .wt-chat { display: none !important; }
.cs-side .wt-page { display: flex; flex-direction: column; gap: 22px; padding: 12px var(--gut) 28px; }
.cs-side .wt-watcher { order: -1; width: 100%; }
.cs-side .wt-hero { width: 100%; box-sizing: border-box; }
.cs-side .wt-hero { padding: 12px 14px 14px; border-radius: 12px; }
.cs-side .wt-eye { width: 92px; margin: 0 auto 4px; }
.cs-side .wt-hero-top .wt-eyei, .cs-side .wt-sub { display: none; }
.cs-side .wt-hero-top { justify-content: center; text-align: center; }
.cs-side .wt-actions { justify-content: center; }
.cs-side .wt-house { font-size: 16px; line-height: 1.35; }
.cs-side .wt-house-h::before { display: none; }
.cs-side .ap-grid, .cs-side .ap-grid.sm { grid-template-columns: repeat(auto-fill, minmax(64px, 1fr)); gap: 10px 2px; }
.cs-side .ap-icon { width: 44px; height: 44px; border-radius: 12px; }
.cs-side .ap-icon img { border-radius: 11px; }
.cs-side .ap-grid.sm .ap-icon { width: 36px; height: 36px; border-radius: 10px; }
.cs-side .ap-ring { border-radius: 16px; }
.cs-side .ap-mono { font-size: 18px; }
.cs-side .ap-tile { gap: 5px; padding: 6px 2px; }
.cs-side .wt-sess-hit { display: block; margin: 0; padding: 6px 0; }
.cs-side .wt-peek-body { margin-left: 0; }
.cs-side .wt-title { font-size: 17px; }

/* ── the chat, after Claude's (carl-desk.js draws it; this re-dresses it) ── */
.cs-main { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.cs-shell .ck-view { --ground: var(--cl-bg); --s1: var(--cl-raise); --s2: var(--cl-raise2); --s3: var(--cl-raise2); --wl: var(--cl-line); --wl2: var(--cl-line2);
  --ink1: var(--cl-text); --ink2: var(--cl-body); --ink3: var(--cl-muted);
  --text: var(--cl-sans); --display: var(--cl-sans); background: var(--cl-bg); color: var(--cl-body); }
/* the chat's own amber/red/sky inks were drawn for a dark page; a light scheme needs darker ones */
.cs-shell[data-cs-light] .ck-view { --amb: #8f5b00; --ambt: #7a4f00; --ambbg: #fff4dc; --rd: #c0392b; --rdt: #b3261e; --skyh: #1f4fb0; }
.cs-shell .ck-top-in, .cs-shell .ck-in, .cs-shell .ck-cmp-in { max-width: calc(47rem + 2 * var(--gut)); }
.cs-shell .ck-top { background: var(--cl-bg); border-bottom: 0; }
.cs-shell .ck-top-in { padding-left: 8px; gap: 6px; }
.cs-shell .ck-who .nm { font: 500 15px/1.2 var(--cl-sans); letter-spacing: 0; }
@media (min-width: 1100px) { .cs-shell[data-side=open] .cs-tog { display: none; } }
.cs-shell .ck-chip { border-radius: 8px; }
/* ── the Muse look (Lenny, 2026-10-22; chat-look.js) ──
   Your lines: a warm pill on the right, 85% at most. Carl's: a light-grey pill on
   the left, 85% wide, big readable type. Nothing written under either — the time,
   the model, how long and the cost line live in the column a swipe left reveals. */
.cs-shell .ck-you { display: none; }
.cs-shell .ck-q { position: relative; align-self: flex-end; max-width: 85%; padding: 12px 18px; border-radius: 22px; background: var(--cl-user); color: var(--cl-text); font: 400 17px/1.5 var(--cl-sans); }
.cs-shell .ck-lar { position: relative; grid-template-columns: minmax(0, 1fr); column-gap: 0; width: 85%; box-sizing: border-box; margin-top: 10px; padding: 12px 18px; border-radius: 22px; background: var(--cl-them); }
.cs-shell .ck-orb { display: none; }
.cs-shell .ck-rc, .cs-shell .ck-q2 > .ck-rc { margin-left: 0; }
.cs-shell .ck-stamp { display: none; }
.cs-shell .ck-thread > * + * { margin-top: 16px; }
.cs-shell .ck-q2 { margin-top: 16px; }
.cs-shell .ck-in { padding-right: var(--gut); }
.cs-shell .ck-scroll:not([data-mu-drag]) .ck-in { transition: padding-right .24s cubic-bezier(.2,.8,.2,1); }
@media (prefers-reduced-motion: reduce) { .cs-shell .ck-in { transition: none !important; } }
@media (min-width: 1100px) { .cs-shell .ck-q, .cs-shell .ck-md { font-size: 16px; } }
.cs-shell .ck-body:not(:empty) { background: none; border: 0; padding: 0; border-radius: 0; }
.cs-shell .ck-md { font: 400 17px/1.5 var(--cl-serif); color: var(--cl-body); letter-spacing: 0; font-optical-sizing: auto; }
.cs-shell .ck-md p, .cs-shell .ck-md ul, .cs-shell .ck-md ol, .cs-shell .ck-md pre, .cs-shell .ck-md blockquote, .cs-shell .ck-md table { margin: 0 0 .9em; }
.cs-shell .ck-md li + li { margin-top: .3em; }
.cs-shell .ck-md h1, .cs-shell .ck-md h2, .cs-shell .ck-md h3, .cs-shell .ck-md h4, .cs-shell .ck-md h5, .cs-shell .ck-md h6 { font: 600 1.08em/1.3 var(--cl-serif); color: var(--cl-text); margin: 1.2em 0 .5em; }
.cs-shell .ck-md h1 { font-size: 1.35em; } .cs-shell .ck-md h2 { font-size: 1.2em; }
.cs-shell .ck-md strong { color: var(--cl-text); }
.cs-shell .ck-md a { color: var(--cl-link); text-underline-offset: 2px; }
.cs-shell .ck-md code { font-size: .84em; background: var(--cl-code); color: var(--cl-code-ink); border-radius: 5px; }
.cs-shell .ck-md pre { background: var(--cl-pre); border: 1px solid var(--cl-line); border-radius: 10px; }
.cs-shell .ck-md pre code { background: none; color: var(--cl-body); }
.cs-shell .ck-md th, .cs-shell .ck-md td { border-color: var(--cl-line2); font-family: var(--cl-sans); }
.cs-shell .ck-pe { border-top-color: var(--cl-line); }
.cs-shell .ck-pet { font: 400 15.5px/1.6 var(--cl-sans); color: var(--cl-body); }
.cs-shell .ck-stamp { font-size: 12px; }
.cs-shell .ck-step i { border-color: var(--cl-line2); border-top-color: var(--cl-accent); }
.cs-shell .ck-sug { border-radius: 999px; border-color: var(--cl-line2); }
.cs-shell .ck-early { border-radius: 999px; }
.cs-shell .ck-latest { border-radius: 999px; background: var(--cl-raise); }
/* the copy button: on a tap of his reply (or a hover on a desk), never a fixture under it */
.cs-copy { display: none; position: absolute; right: 8px; bottom: 4px; align-items: center; gap: 2px; padding: 0 2px; border-radius: 8px; background: var(--cl-them); }   /* an overlay: showing it never moves the thread */
.cs-shell .ck-lar[data-mu-acts] .cs-copy { display: flex; }
@media (hover: hover) { .cs-shell .ck-lar:hover .cs-copy { display: flex; } }
.cs-copy button { display: inline-grid; place-items: center; width: 30px; height: 30px; border: 0; border-radius: 7px; background: none; color: var(--cl-muted); cursor: pointer; }
.cs-copy button:hover { background: var(--cl-hover); color: var(--cl-text); }
.cs-copy span { font: 12px/1 var(--cl-sans); color: var(--cl-muted); padding: 0 4px; }
/* the composer: one rounded box with everything inside it */
.cs-shell .ck-cmp { background: var(--cl-bg); border-top: 0; }
.cs-shell .ck-cmp-in { padding-top: 4px; }
.cs-shell .ck-row { align-items: center; gap: 4px; padding: 6px 6px 6px 8px; background: var(--cl-raise); border: 1px solid var(--cl-line2); border-radius: 28px; box-shadow: 0 2px 14px rgba(0,0,0,.08); transition: border-color .15s; }
.cs-shell .ck-row .ck-inp { align-self: center; }
.cs-shell .ck-inp:focus-visible { outline: none; }   /* the pill itself shows the focus (border-color above) */
.cs-shell .ck-attach-btn { border: 0; }
.cs-shell .ck-row .ck-btn, .cs-shell .ck-row .ck-btn.stop { border-radius: 999px; }
.cs-shell .ck-row .mu-mic { margin-right: 2px; }
/* the header: the round menu button on the left, his name, the machine pill on the right */
.cs-shell .ck-top-in { min-height: 60px; padding-right: var(--gut); }
.cs-shell .mu-pill-slot { margin-left: 4px; }
.cs-shell .ck-row:focus-within { border-color: color-mix(in srgb, var(--cl-text) 32%, transparent); }
.cs-shell .ck-inp, .cs-shell .ck-inp:focus, .cs-shell .ck-inp:disabled { background: transparent; border: 0; box-shadow: none; min-height: 40px; padding: 9px 6px; font: 400 16px/1.45 var(--cl-sans); color: var(--cl-text); }
.cs-shell .ck-inp:disabled { color: var(--cl-muted); }
.cs-shell .ck-attach-btn { width: 36px; height: 36px; border: 1px solid var(--cl-line2); border-radius: 50%; background: transparent; color: var(--cl-muted); font-size: 18px; }
.cs-shell .ck-attach-btn:hover { background: var(--cl-hover); color: var(--cl-text); }
.cs-shell .ck-row .ck-btn { min-height: 36px; padding: 0 14px; border-radius: 10px; font: 600 14px/1 var(--cl-sans); }
.cs-shell .ck-row #ckAsk, .cs-shell .ck-row .ck-btn.go { background: var(--cl-send); border-color: var(--cl-send); color: var(--cl-send-ink); }
.cs-shell .ck-row #ckAsk:hover, .cs-shell .ck-row .ck-btn.go:hover { background: var(--cl-send); filter: brightness(.9); }
.cs-shell .ck-row .ck-btn.stop { min-width: 96px; min-height: 48px; background: var(--cl-text); border-color: var(--cl-text); color: var(--cl-bg); }
.cs-shell .ck-row .ck-btn.stop::before { background: var(--cl-bg); width: 10px; height: 10px; }
/* the session orb's strip (carl-orb.js) was drawn for a dark page; a light scheme needs darker inks */
.cs-shell:is([data-cs-scheme=muse], [data-cs-scheme=paper], [data-cs-scheme=meadow]) .co-transport button { color: #1f4fb0; }
.cs-shell:is([data-cs-scheme=muse], [data-cs-scheme=paper], [data-cs-scheme=meadow]) .co-transport button:active { background: rgba(47,98,201,.14); }
.cs-shell:is([data-cs-scheme=muse], [data-cs-scheme=paper], [data-cs-scheme=meadow]) .co-w.on { color: #1b1c1f; text-shadow: none; background: rgba(47,98,201,.14); }
/* the plain-English part's copy and Read-it-to-me buttons, readable on a light bubble (2026-10-23) */
.cs-shell .ck-pe-copy, .cs-shell .ck-play { color: var(--cl-muted); }
.cs-shell .ck-pe-copy:hover, .cs-shell .ck-play:hover { color: var(--cl-text); background: var(--cl-line2); }
`;

function injectCss() {
  injectChatSkin();
  injectChatLook();
  if (document.getElementById('cs-talk-css')) return;
  const s = document.createElement('style');
  s.id = 'cs-talk-css';
  s.textContent = CSS;
  document.head.appendChild(s);
}

export function render(el) {
  destroy();
  injectDeskCss();
  injectCss();
  el.innerHTML = `<div class="cs-shell">
    <aside class="cs-side" id="csSide" aria-label="Carl and the Board">
      <div class="cs-sidehead">${CARL_MARK}<div class="cs-me"><span class="nm">Carl</span><span class="st" id="csSt">Reading…</span></div>
        <button type="button" class="cs-ib" id="csSideBtn" aria-label="Fold the sidebar" title="Sidebar">${SIDE_ICO}</button></div>
      <div class="cs-shellhead" data-csh-status>${helmHtml()}<div class="ck-row-m">${memoryHtml('csMem')}</div>${yesHtml()}
        <nav class="cs-nav" data-csh-nav aria-label="Carl's pages"><button type="button" data-pane="chat" aria-current="page">${SHELL_IC.chat}<span>Chat with Carl</span></button><button type="button" data-pane="board">${SHELL_IC.tag}<span>The Board</span></button>${PANELS.map((p) => `<button type="button" data-pane="${p.id}">${PANEL_ICONS[p.id]}<span>${p.label}</span></button>`).join('')}</nav></div>
      <div class="cs-sidescroll" id="csBoard" data-wt-scroller></div>
      <div class="cs-sidefoot"><details class="cs-fold" data-cs-ladderfold><summary>LLM vendor ladder</summary><div data-cs-ladder></div></details>${schemePickerHtml()}<div class="cs-icon-row" role="group" aria-label="Carl's icon"><span class="lb">Icon</span><button type="button" class="cs-icon-opt" data-icon="mark">Mark</button><button type="button" class="cs-icon-opt" data-icon="orb">Orb</button></div>${noticesHtml()}<button type="button" class="mu-nrow ck-stuck-row" data-ck-stuck data-csh-stuck hidden title="He looks stuck: restart him on the same conversation">${STUCK_ICO}<span>Stuck? Restart Carl</span></button><button type="button" class="cs-rules-row" data-ck-rules-ext><span>Rules</span><span aria-hidden="true">›</span></button>${telegramSectionHtml()}</div>
    </aside>
    <div class="cs-scrim" id="csScrim" aria-hidden="true"></div>
    <div class="cs-main">${deskHtml()}<section class="cs-page" data-cs-page hidden><div class="cs-pbar"><button type="button" class="cs-ib" data-cs-pageback aria-label="Back to the chat" title="Back to the chat">‹</button><span data-cs-pagetitle></span></div><div class="cs-pbody" data-cs-pagebody></div></section></div>
  </div>`;
  // #view does not scroll on this page (the thread does): drop whatever the last view left.
  el.scrollTop = 0;
  const shell = el.querySelector('.cs-shell');
  applyScheme(shell);
  wireSchemePicker(shell);
  const top = el.querySelector('.ck-top-in');
  top.insertAdjacentHTML('afterbegin', `<button type="button" class="cs-ib cs-tog mu-round" aria-label="Open the sidebar" title="Sidebar">${SIDE_ICO}</button>`);
  // Inside his chat the app bar steps aside (chat-look.js). 2026-10-24: the header is the sidebar
  // button and his face only — the machine's state is the dot on the sidebar button (top-left, and on
  // the docked sidebar's own button on a desk), and the Machine row in the sidebar opens the picker.
  unsubs.push(enterChat({ root: shell, dotHosts: [top.querySelector('.cs-tog')], machineHosts: [top.querySelector('.cs-tog'), el.querySelector('#csSideBtn')] }));
  // The mic, right of the box, types what he says (hidden where the browser has no dictation).
  el.querySelector('#ckAsk').insertAdjacentHTML('beforebegin', micHtml('ckMic'));
  unsubs.push(wireMic(el.querySelector('#ckMic'), el.querySelector('#ckInp')));
  // The mark/orb toggle: one click, persisted per device, every open copy
  // (this sidebar, the chat header, the top-bar inbox icon) repaints at once.
  const paintIconRow = () => {
    const m = carlIconMode();
    el.querySelectorAll('.cs-icon-opt').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.icon === m)));
  };
  el.querySelectorAll('.cs-icon-opt').forEach((b) => { b.onclick = () => { setCarlIconMode(b.dataset.icon); paintIconRow(); }; });
  paintIconRow();
  // Telegram (2026-10-23): the last section — its toggles live on the bridge, read live by the lane.
  unsubs.push(wireTelegram(el.querySelector('.cs-sidefoot')));
  // 2026-10-28: the same vendor ladder fold every agent's sidebar has (read on first open; his details sheet keeps its copy).
  { const f = el.querySelector('[data-cs-ladderfold]'); f.addEventListener('toggle', () => { if (f.open && !f.dataset.mounted) { f.dataset.mounted = '1'; mountSharedLadder(f.querySelector('[data-cs-ladder]'), 'carl-operator'); } }); }
  mountDesk(el.querySelector('.cs-main'), unsubs);
  // The session orb, docked above the composer: reads each reply's plain-English summary (Lenny 2026-10-20).
  try { const offOrb = mountCarlOrb(el.querySelector('.cs-main')); unsubs.push(offOrb); } catch (e) { console.warn('carl orb', e); }

  // Carl's decision ask lives in the notice strip, fixed below the app bar.
  // It overlays this view without taking a row from the conversation.

  // SuperCARL's word in the sidebar head follows the same reading the chat header shows.
  const st = el.querySelector('#csSt');
  const paintMe = (w = carlNow()) => {
    shell.querySelector('.cs-sidehead .wt-cm')?.closest('.cs-sidehead')?.setAttribute('data-cs', (w && w.cs) || ''); const t = (w && w.short) || ''; if (t && st.textContent !== t) st.textContent = t; };
  try { paintMe(); unsubs.push(watchCarl(paintMe)); } catch { /* the header still carries it */ }
  // The shell header: the helm he is on and Fieldagent's memory bar against his real Core line (op.status.renewAt is the
  // line the bridge wraps him at); a wrap in progress shows 'Wrapping up', a new part 'Fresh · part N'.
  const chrome = mountShellChrome({ root: shell, agent: 'carl', kind: 'carl', helm: el.querySelector('[data-csh-helm]'), memory: el.querySelector('#csMem'), yes: el.querySelector('[data-csh-yes]') });
  unsubs.push(() => chrome.destroy());
  const roster = rosterFor('carl');
  const paintFill = () => req('op.status').then((s) => {
    if (!s || s.ok === false) return;
    const f = s.fill || {};
    chrome.setHelm({ provider: s.helm, model: s.model, effort: s.effort });
    const line = coreLine({ reported: s.renewAt, vendor: s.helm, roster });
    const wrapping = s.state === 'wrapping' || s.wrapState === 'wrapping';
    // Only a measured reading fills the bar (native/exact), never a transcript or spend estimate (2026-11-07).
    const measuredF = !!f.tokens != null && f.tokens !== undefined && f.estimated !== true && f.source !== 'transcript' && f.source !== 'spend';
    chrome.setMemory({ tokens: measuredF && f.tokens != null ? f.tokens : null, line: line && line.tokens, part: s.part || 1, phase: wrapping ? 'wrapping' : (s.part > 1 && !f.tokens ? 'fresh' : null) });
  }).catch(() => { /* the bar keeps its last reading */ });
  paintFill();
  const fillTick = setInterval(paintFill, 60_000);
  unsubs.push(() => clearInterval(fillTick));

  // The board mounts once, the first time the sidebar is seen (a phone pays for it only when he opens it).
  const boardEl = el.querySelector('#csBoard');
  // A tap on a sidebar tile that has a chat in this app opens it (Lenny, 2026-10-22: "it should open that
  // session's chat in the main pane"): a Mothership card -> its session chat, Fieldagent -> his tab. Carl's own
  // row is this chat. On a phone the drawer closes first.
  const openChat = (route) => {
    if (!wide()) { drawer = false; paintSide(); }
    if (route === 'talk') return;
    location.hash = `#/${route}`;
  };
  const ensureBoard = () => {
    if (boardOn) return;
    boardOn = true;
    try { board.render(boardEl, [], { openChat }); } catch (e) { boardEl.textContent = `The board could not be drawn: ${e.message}`; }
  };

  /* ── the sidebar: docked + foldable on a desk, a drawer on a phone ── */
  let drawer = false;
  const paintSide = () => {
    shell.dataset.side = wide() ? (lsGet(SIDE_KEY) === 'closed' ? 'closed' : 'open') : (drawer ? 'drawer' : 'closed');
    if (shell.dataset.side !== 'closed') ensureBoard();
  };
  const toggleSide = () => {
    if (wide()) lsSet(SIDE_KEY, lsGet(SIDE_KEY) === 'closed' ? 'open' : 'closed');
    else drawer = !drawer;
    paintSide();
  };
  const closeDrawer = () => { if (drawer) { drawer = false; paintSide(); } };
  // The swipe-left reveal on the thread; "Message details" in the sidebar toggles it on a desk.
  const reveal = wireReveal(el.querySelector('#ckScroll'));
  unsubs.push(() => reveal.destroy());
  unsubs.push(wireActsTap(el.querySelector('#ckScroll'), '.ck-lar', '.ck-lar'));
  unsubs.push(wireNotices(shell, reveal, () => { if (!wide()) closeDrawer(); }));
  el.querySelector('#csSideBtn').onclick = () => (wide() ? toggleSide() : closeDrawer());
  el.querySelector('.cs-tog').onclick = toggleSide;
  el.querySelector('#csScrim').onclick = closeDrawer;
  // a tile that opens another page closes the drawer behind it
  boardEl.addEventListener('click', (e) => { if (!wide() && e.target.closest('a[href^="#/"]')) closeDrawer(); });
  const onKey = (e) => { if (e.key === 'Escape' && drawer) closeDrawer(); };
  document.addEventListener('keydown', onKey);
  unsubs.push(() => document.removeEventListener('keydown', onKey));
  const mq = window.matchMedia(DESK_MQ);
  const onMq = () => { drawer = false; paintSide(); };
  try { mq.addEventListener('change', onMq); unsubs.push(() => mq.removeEventListener('change', onMq)); } catch { /* old webview */ }
  paintSide();

  /* ── the shell's pages: the chat, his Board (the sidebar itself), Connections and Library ── */
  const pageEl = el.querySelector('[data-cs-page]');
  let pageStop = null;
  const showPane = (id) => {
    el.querySelectorAll('[data-csh-nav] button').forEach((b) => b.setAttribute('aria-current', b.dataset.pane === id ? 'page' : 'false'));
    if (pageStop) { try { pageStop(); } catch { /* next page still opens */ } pageStop = null; }
    if (PANEL_IDS.includes(id)) {
      pageEl.hidden = false;
      el.querySelector('[data-cs-pagetitle]').textContent = PANELS.find((p) => p.id === id).label;
      pageStop = mountPanel(id, el.querySelector('[data-cs-pagebody]'), 'carl');
      closeDrawer();
      return;
    }
    pageEl.hidden = true;
    if (id === 'board') { ensureBoard(); if (wide()) { boardEl.scrollTop = 0; boardEl.focus?.(); } else boardEl.scrollIntoView({ block: 'start' }); }
    else closeDrawer();
  };
  el.querySelectorAll('[data-csh-nav] button').forEach((b) => { b.onclick = () => showPane(b.dataset.pane); });
  el.querySelector('[data-cs-pageback]').onclick = () => showPane('chat');
  unsubs.push(() => { if (pageStop) try { pageStop(); } catch { /* gone */ } });

  /* ── a copy button under each finished reply, as in Claude's chat ── */
  const thread = el.querySelector('#ckThread');
  const addCopy = () => {
    thread.querySelectorAll('.ck-lc').forEach((lc) => {
      if (lc.querySelector('.cs-copy')) return;
      const body = lc.querySelector('.ck-body');
      if (!body || !body.textContent.trim() || !lc.querySelector('.ck-stamp')) return;
      const row = document.createElement('div');
      row.className = 'cs-copy';
      row.innerHTML = `<span></span><button type="button" aria-label="Copy CARL's reply" title="Copy">${COPY_ICO}</button>`;
      lc.appendChild(row);   // absolute, at the right end of the stamp's line: nothing moves
    });
  };
  let raf = 0;
  const mo = new MutationObserver(() => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; addCopy(); }); });
  mo.observe(thread, { childList: true, subtree: true });
  unsubs.push(() => mo.disconnect());
  thread.addEventListener('click', async (e) => {
    const b = e.target.closest('.cs-copy button');
    if (!b) return;
    const text = b.closest('.ck-lc').querySelector('.ck-body').innerText;
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch { ok = false; }
    const lab = b.previousElementSibling;
    b.innerHTML = ok ? CHECK_ICO : COPY_ICO;
    lab.textContent = ok ? 'Copied' : 'Could not copy';
    setTimeout(() => { b.innerHTML = COPY_ICO; lab.textContent = ''; }, 1600);
  });
  addCopy();
}
