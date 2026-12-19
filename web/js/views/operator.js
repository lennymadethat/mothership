import { getProviderLogoSvg } from '../provider-marks.js?v=4';
import { boardProvider, isLarryBoardRow } from '../board-provider.js?v=2';
// Operator — The Watcher on top (its own column on a desk), the fleet board beside it.
//
// The Watcher is the GUI actor of slice 2 (bridge/hand/PROTOCOL.md). On the
// wire it is still the hand.* verbs — arm, disarm, release, screenshot, tree
// and the fixed proof script — and this view sends nothing else. It acts only
// through those buttons, and it acts only on a Notepad tab it opened. Every
// value on screen is read from a hand.* reply or a hand.event line; the word
// the bridge uses for it ("hand") stays in code identifiers and in the raw
// replies inside Details.
//
// The Watcher's section sits under the board (Lenny, 2026-10-08, the display
// pass): its name and state word, one plain sentence of what it is and when to
// arm it, ONE Arm; armed, the last thing it did and the screen pictures. The
// proof runs, the events log, Details (every pid / integrity level / holder /
// method / raw reply) and the board's sources live in the folded "Technical"
// section at the very bottom. Stop (hand.release) is shown only while
// something can act — armed, paused, a proof or an arm in flight — and then it
// is never disabled, never asks and never waits: in the section, in the strip,
// in the presence strip that pins under the app bar once the section scrolls
// away, and in the grant band. At Off there is no Stop on this tab at all.
//
// Fleet eyes: one read, fleet.list (bridge/lib/operator/verbs.js), which joins
// three named sources: `claude agents --json`, the session registry, and the
// process table. Every number on the board comes out of that answer — none is
// typed here — and the footnote names the reader that produced it (the
// bridge's integrity level: a Medium-integrity reader does not see elevated
// sessions).
//
// The fleet board writes nothing. No close, no kill, no message, no save. Peek
// reads a transcript tail through fleet.peek and shows it verbatim, refusals
// included.
//
// Hook coverage (slice 3, the zero-token event bus): each row says in two or
// three words whether its session can be heard — "heard 2 min ago" (the last
// hook event's age), "nothing heard yet", or "can't be heard" (the basis, word
// for word, in the title and in the sources fold). fleet.list's row
// hookCoverage {state, basis} carries it; null (a bridge before slice 3) draws
// no mark at all, never a guess. A reply read off the Stop hook is quoted
// exactly like one read off the transcript — its source is in the fold. A
// fleet.event frame reloads the board like fleet.changed, at most once a
// second.
//
// The board's groups (Lenny, 2026-10-07): Needs your OK (a permission prompt
// or a question — the work is stalled; first, amber), Working, Finished, your
// move (idle after a reply; the row quotes the session's real last words,
// never the notification's canned sentence), and Quiet (folded on a phone).
//
// The first screen (slice 4, W1; the display pass 2026-10-08): the view lands
// at the top, with no entrance motion, and nothing reflows after first paint.
// On a phone the 44px strip never scrolls away (CARL's mark and state word — a
// link to his chat at #/talk; The Watcher's eye and word — a tap goes to its
// section — and Stop only while it can act). Then one sentence computed from
// the groups ("Nothing needs your OK. One session is working; six finished and
// are waiting for you." — amber when something needs him), the read line
// ("18 sessions · updated 28 s ago": the words bridge / cache / turn live in
// Technical; on a desk "Chat with CARL →" sits beside it), then the board.
// The CARL tab's badge (updateCarlBadge) counts the board.
//
// CARL's conversation lives on its own page since 2026-10-09 (views/talk.js,
// #/talk; Lenny: "Need a new page to chat with Carl off the summary page"):
// this tab keeps the summary only — the house sentence, the board, The
// Watcher and Technical — and no composer. The strip chip's state word comes
// from carl-desk.js's light reader (op.status + the op.event state frames, no
// turn); Technical keeps his usage meter line. On a phone a needs-your-OK pin
// is laid over the page under the strip, only while an app sheet covers the
// amber tile.
//
// Leftovers: an earlier Watcher tab still open in Notepad (hand.status
// leftovers, the bridge's tab ledger) is named on The Watcher's card in plain
// words, with a Close it button (hand.closeLeftover) when it may be closed.
import { S, req, on, confirmSheet, esc, fmtBytes, isRetiredDesk } from '../app.js';
import { CARL_MARK, DESK_NAME, watchCarl, carlNow, injectCarlCss } from '../carl-desk.js?v=321';

let unsubs = [];
export function destroy() { unsubs.forEach((u) => u()); unsubs = []; }

const PEEK_FIRST = 40;
const PEEK_MAX = 200;           // fleet.peek's own ceiling (verbs.js MAX_PEEK_LINES)

/* Two faces, loaded like Inter/Outfit (Google Fonts, never cached by the SW,
   which skips cross-origin): Sora for display, Instrument Sans for text. Their
   fallbacks are the app's own faces, so a slow first paint degrades to today. */
const FONTS = 'https://fonts.googleapis.com/css2?family=Instrument+Sans:ital,wght@0,400;0,500;0,600;1,400&family=Sora:wght@400;500;600&display=swap';

/* Layout lives with the view. Phone = one column; 720+ = wider gutters;
   1100+ = The Watcher in a 420–480px column and the fleet board taking the
   rest of the screen (Lenny: boards use the whole screen — only prose keeps a
   measure). Corners stay var(--radius): Lenny's 2026-07-15 squared look. */
const CSS = `
.wt-view {
  --s1: #0E1628; --s2: #131D33; --s3: #1A2540; --wl: #1C2840; --wl2: #2A3858;
  --ink1: #EAF1FB; --ink2: #AAB7CD; --ink3: #7A8AA5;
  --sky: #8CC8FF; --sky-ink: #06101F; --amb: #FFB547; --amb-ink: #1B1204; --rd: #FF5A5F; --mint: #57D9A3;
  --t-2: 11.11px; --t-1: 13.33px; --t0: 16px; --t1: 19.2px; --t2: 23.04px; --t3: 27.65px; --t4: 33.18px; --t5: 39.81px; --t6: 47.78px;
  --display: 'Sora', 'Outfit', ui-sans-serif, system-ui, sans-serif;
  --text: 'Instrument Sans', 'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
  --gut: 16px;
  --out: cubic-bezier(.22, 1, .36, 1); --io: cubic-bezier(.65, 0, .35, 1);
  /* three durations on one curve (--out); --io and linear are for loops and the drain clock only */
  --d1: 160ms; --d2: 240ms; --d3: 480ms;
  margin: -4px -10px 0; color: var(--ink1); font: 400 var(--t0)/1.5 var(--text);
  font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; overflow-wrap: anywhere;
}
/* No entrance motion on this tab (Lenny, 2026-10-08: "the screen keeps on changing"). */
#view:has(.wt-view) { animation: none; }
@media (min-width: 720px) { .wt-view { --gut: 24px; } }
@media (min-width: 860px) { .wt-view { margin: -6px -12px 0; } }
@media (min-width: 1100px) { .wt-view { --gut: 32px; } }
.wt-view p { margin: 0; }
.wt-view button { font-family: var(--text); }
.wt-view :focus-visible { outline: 2px solid var(--sky); outline-offset: 2px; }
.wt-amb { color: var(--amb); }
.wt-rd { color: #FFB3B5; }
.wt-ink3 { color: var(--ink3); }

/* ── sticky stack: the grant band + the presence strip, pinned under the app bar ── */
/* #view pads its top (4px, 6px from 860px) and a sticky box stops inside that
   padding, so the stack pins at minus the padding: flush under the app bar. */
/* z 95: above the app's sheets (90/91) — the grant band and the needs-your-OK
   pin are never covered. */
.wt-stick { position: sticky; top: -4px; z-index: 95; }
/* The app's bottom-sheet backdrop is z 2000. Keep the waiting pin tappable
   while that sheet covers the board; its Show it button closes the sheet. */
.wt-stick:has(#ckPin:not([hidden])) { z-index: 2002; }
@media (min-width: 860px) { .wt-stick { top: -6px; } }
.wt-band { position: relative; overflow: hidden; background: var(--amb); color: var(--amb-ink); animation: wtBandIn var(--d2) var(--out) both; }
@keyframes wtBandIn { from { transform: translateY(-100%); opacity: .4; } to { transform: none; opacity: 1; } }
.wt-band-in { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 16px; align-items: center; padding: 16px var(--gut) 20px; }
@media (min-width: 720px) { .wt-band-in { gap: 8px 24px; } }
.wt-band-side { display: flex; align-items: center; gap: 16px; }
@media (max-width: 719px) { .wt-band-side { flex-direction: column; align-items: flex-end; gap: 8px; } }
.wt-ask { font: 600 var(--t1)/1.25 var(--display); display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.wt-ask-what { font-size: var(--t-1); line-height: 1.45; color: rgba(27, 18, 4, .78); margin-top: 8px; max-width: 62ch; }
.wt-count { font: 600 var(--t6)/1 var(--display); letter-spacing: -.03em; text-align: right; min-width: 2.4ch; transform-origin: right center; }
.wt-count small { display: block; font: 600 var(--t-2)/1 var(--text); letter-spacing: .02em; text-align: right; margin-top: 4px; opacity: .75; }
.wt-bar { position: absolute; left: 0; right: 0; bottom: 0; height: 4px; background: rgba(27, 18, 4, .16); }
.wt-bar i { display: block; height: 100%; background: var(--amb-ink); transform-origin: left center; transition: transform var(--d2) linear; }
.wt-band.urgent .wt-count { color: #7A0F12; }
.wt-band.tick .wt-count { animation: wtTick var(--d3) var(--out); }
@keyframes wtTick { from { transform: scale(1.12); } to { transform: scale(1); } }
.wt-band.expired { background: var(--s3); color: var(--ink1); animation: none; }
.wt-band.expired .wt-ask-what { color: var(--ink2); }
.wt-band.cue .wt-band-in { padding-bottom: 16px; }
.wt-view .wt-band kbd { height: 34px; font-size: var(--t0); min-width: 2.6em; background: linear-gradient(#22190a, #0f0b04); color: #FFE3B3; border-color: #000; box-shadow: 0 3px 0 rgba(0,0,0,.35), inset 0 1px 0 rgba(255,255,255,.08); }
.wt-band .wt-stop { display: none; flex: none; height: 40px; padding: 0 16px; font-size: var(--t-1); background: var(--amb-ink); border-color: var(--amb-ink); color: #FFE3B3; }
.wt-band .wt-stop .wt-sq { background: var(--rd); }
.wt-band.expired .wt-stop { background: transparent; border-color: var(--wl2); color: var(--ink2); }
/* On a desk the band always carries its own Stop (The Watcher's card sits under
   the board there); on a phone the strip right under the band carries one. */
@media (min-width: 1100px) { .wt-band .wt-stop { display: inline-flex; } }
@media (max-width: 719px) { .wt-band .wt-stop { height: 36px; } }

/* The strip (phone and tablet, < 1100px): always on screen, 44px, under the
   app bar and under the band. CARL's mark and word on the left (a link to his
   chat, #/talk), The Watcher's eye and word on the right (a tap goes to its
   section), and its Stop only while it can act. */
.wt-strip { display: flex; align-items: center; justify-content: space-between; gap: 12px; height: 44px; padding: 0 var(--gut);
  background: rgba(10, 14, 20, .92); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); border-bottom: 1px solid var(--wl); }
@media (min-width: 1100px) { .wt-strip { display: none; } }
.wt-who { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
/* CARL's half is a link to his chat (#/talk). */
a.wt-who { color: inherit; text-decoration: none; padding: 0; margin: 0; min-height: 44px; cursor: pointer; border-radius: var(--radius); }
.wt-who.l { flex: 0 1 auto; }
.wt-who.w { flex: 0 1 auto; justify-content: flex-end; }
.wt-who .wgo { appearance: none; display: inline-flex; align-items: center; gap: 8px; min-width: 0; min-height: 44px; padding: 0; margin: 0; border: 0; background: none;
  color: inherit; font: inherit; text-align: left; cursor: pointer; border-radius: var(--radius); }
/* each half: its name over its word, so Stop fits beside them at 412 */
.wt-who .tx { display: flex; flex-direction: column; min-width: 0; }
.wt-who .nm { font: 500 var(--t-1)/1.15 var(--display); color: var(--ink1); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wt-who .st { font: 400 var(--t-1)/1.25 var(--text); color: var(--ink2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.wt-who.w[data-ap=ask] .st { color: var(--amb); }
.wt-who.w[data-ap=cant] .st { color: #FF9A9D; }
.wt-strip .wt-stop { flex: none; height: 44px; padding: 0 12px; gap: 8px; font-size: var(--t-1); border-radius: var(--radius); white-space: nowrap; margin-left: 4px; }
.wt-strip .wt-stop .wt-sq { width: 10px; height: 10px; }
/* CARL's mark and its states live with him (carl-desk.js CARL_CSS, injected by render). */
/* The Watcher's small eye: its ring and core, coloured by the state */
.wt-eyei { flex: none; width: 22px; height: 22px; }
.wt-eyei .ring { fill: none; stroke: var(--ink3); stroke-width: 1.6; }
.wt-eyei .core { fill: none; stroke: var(--ink3); stroke-width: 1.6; transform-origin: center; transform-box: fill-box; }
:is(.wt-who.w, .wt-hero, .wt-wchip)[data-ap=armed] .wt-eyei .ring, :is(.wt-who.w, .wt-hero, .wt-wchip)[data-ap=working] .wt-eyei .ring { stroke: var(--sky); }
:is(.wt-who.w, .wt-hero, .wt-wchip)[data-ap=armed] .wt-eyei .core, :is(.wt-who.w, .wt-hero, .wt-wchip)[data-ap=working] .wt-eyei .core { fill: var(--sky); stroke: none; }
:is(.wt-who.w, .wt-hero, .wt-wchip)[data-ap=ask] .wt-eyei .ring { stroke: var(--amb); }
:is(.wt-who.w, .wt-hero, .wt-wchip)[data-ap=ask] .wt-eyei .core { fill: var(--amb); stroke: none; animation: wtPulse 1s var(--io) infinite; }
:is(.wt-who.w, .wt-hero, .wt-wchip)[data-ap=paused] .wt-eyei .ring { stroke: var(--ink2); }
:is(.wt-who.w, .wt-hero, .wt-wchip)[data-ap=cant] .wt-eyei .ring, :is(.wt-who.w, .wt-hero, .wt-wchip)[data-ap=cant] .wt-eyei .core { stroke: var(--rd); }

/* The presence strip (desk, >= 1100px): shown once The Watcher's Stop scrolls away, and only while it can act. */
.wt-presence {
  position: absolute; left: 0; right: 0; top: 100%; display: flex; align-items: center; gap: 12px;
  padding: 8px var(--gut); background: rgba(14, 22, 40, .94); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--wl); transform: translateY(-8px); opacity: 0; pointer-events: none;
  transition: transform var(--d2) var(--out), opacity var(--d2) var(--out);
}
.wt-stick.away.can:not(.asking) .wt-presence { transform: none; opacity: 1; pointer-events: auto; }
.wt-p-state { font: 500 var(--t0)/1.2 var(--display); flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wt-p-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--sky); flex: none; }
.wt-presence[data-ap=ask] .wt-p-dot { background: var(--amb); }
.wt-presence[data-ap=off] .wt-p-dot, .wt-presence[data-ap=paused] .wt-p-dot { background: var(--ink3); }
.wt-presence[data-ap=cant] .wt-p-dot { background: var(--rd); }
.wt-presence .wt-keys { margin: 0; }
@media (max-width: 719px) { .wt-presence .wt-keys { display: none; } }
@media (max-width: 1099px) { .wt-presence { display: none; } }

/* ── page ── */
/* The board comes first in the page, then The Watcher's section, then the
   folded Technical section at the very bottom. */
.wt-page { padding: 8px var(--gut) 48px; display: grid; gap: 48px; min-width: 0; }
/* On a desk the board takes the whole width (boards use the whole screen) and
   The Watcher's section sits under it; CARL's chat is its own page (#/talk). */
@media (min-width: 1100px) {
  .wt-page { padding: 24px var(--gut) 64px; grid-template-columns: minmax(0, 1fr); gap: 48px; align-items: start; }
}
.wt-watcher, .wt-fleet { min-width: 0; }

/* ── The Watcher's section: its name and word, one plain sentence, one Arm ── */
.wt-hero { --glow: rgba(140,200,255,0); position: relative; isolation: isolate; overflow: hidden; background: var(--s1); border: 1px solid var(--wl); border-radius: var(--radius); padding: 20px 24px 24px; scroll-margin-top: 72px; }
@media (max-width: 719px) { .wt-hero { padding: 16px 16px 20px; } }
.wt-hero::before { content: ""; position: absolute; z-index: -1; left: -140px; top: -160px; width: 440px; height: 440px; border-radius: 50%; background: radial-gradient(closest-side, var(--glow), transparent); transition: background var(--d3) var(--out); }
.wt-hero[data-ap=armed] { --glow: rgba(140,200,255,.20); }
.wt-hero[data-ap=ask] { --glow: rgba(255,181,71,.24); }
.wt-hero[data-ap=working] { --glow: rgba(140,200,255,.24); }
.wt-hero[data-ap=cant] { --glow: rgba(255,90,95,.12); }
.wt-hero-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.wt-hero-top .wt-eyei { width: 26px; height: 26px; }
.wt-name { font: 500 var(--t1)/1.2 var(--display); letter-spacing: -.01em; color: var(--ink1); margin: 0; }
/* the state word: a small flat tag beside the name (4px corners) */
.wt-state { display: inline-flex; align-items: center; min-height: 26px; padding: 0 10px; border: 1px solid var(--wl2); border-radius: var(--radius);
  font: 500 var(--t-1)/1 var(--display); color: var(--ink2); white-space: nowrap; }
.wt-hero[data-ap=armed] .wt-state, .wt-hero[data-ap=working] .wt-state { color: var(--sky); border-color: rgba(140,200,255,.45); }
.wt-hero[data-ap=ask] .wt-state { color: var(--amb); border-color: rgba(255,181,71,.55); }
.wt-hero[data-ap=cant] .wt-state { color: #FF9A9D; border-color: rgba(255,90,95,.45); }
.wt-sub { color: var(--ink2); margin-top: 12px; max-width: 60ch; }
.wt-enter { animation: wtEnter var(--d2) var(--out) both; }
@keyframes wtEnter { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
@keyframes wtBreathe { 0%, 100% { opacity: .15; transform: scale(.92); } 50% { opacity: .6; transform: scale(1.04); } }
@keyframes wtSpin { to { transform: rotate(360deg); } }
@keyframes wtPulse { 0%, 100% { transform: scale(1); } 50% { transform: scale(.72); } }
.wt-last { margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--wl); }
.wt-when { font-size: var(--t-1); line-height: 1.4; color: var(--ink3); }
.wt-what { font-size: var(--t1); line-height: 1.4; margin-top: 4px; max-width: 40ch; }
.wt-what.warn::before { content: ""; display: inline-block; width: 8px; height: 8px; border-radius: 2px; background: var(--amb); transform: rotate(45deg); margin: 0 10px 2px 1px; vertical-align: middle; }
.wt-what.lost { color: #FFD08A; }
.wt-link { display: inline-block; margin-top: 8px; color: var(--sky); font-weight: 500; font-size: var(--t-1); padding: 4px 0; background: none; border: 0; cursor: pointer; }
.wt-link:hover { text-decoration: underline; }
.wt-refusal { margin-top: 12px; padding: 12px 16px; border-radius: var(--radius); background: rgba(255,90,95,.08); border: 1px solid rgba(255,90,95,.25); }
.wt-refusal .wt-when { color: #E9A3A6; }
.wt-refusal q { display: block; font-size: var(--t0); color: var(--ink1); margin-top: 2px; quotes: none; }
.wt-refusal p { font-size: var(--t0); color: var(--ink1); margin-top: 2px; }
/* leftovers: earlier Watcher tabs still open, each with Close it when it may be closed */
.wt-left { margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--wl); }
.wt-left-list { list-style: none; margin: 4px 0 0; padding: 0; display: grid; gap: 12px; }
.wt-left-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 16px; align-items: start; }
.wt-left-row p { font-size: var(--t0); line-height: 1.45; color: var(--ink1); overflow-wrap: anywhere; }
.wt-left-row.dirty p::before { content: ""; display: inline-block; width: 8px; height: 8px; border-radius: 2px; background: var(--amb); transform: rotate(45deg); margin: 0 10px 2px 1px; vertical-align: middle; }
.wt-left-done, .wt-left-none { font-size: var(--t0); line-height: 1.45; color: var(--ink2); margin-top: 8px; }
.wt-left-hint { font-size: var(--t-1); line-height: 1.45; color: var(--ink2); margin-top: 8px; }

/* buttons: 48px, 4px corners (Lenny's rule: var(--radius) everywhere on this tab) */
.wt-actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 24px; }
.wt-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 10px; height: 48px; padding: 0 24px;
  border-radius: var(--radius); border: 1px solid var(--wl2); background: var(--s2); color: var(--ink1); font: 500 var(--t0)/1 var(--text);
  cursor: pointer; transition: background var(--d1) var(--out), border-color var(--d1) var(--out), transform var(--d1) var(--out), color var(--d1) var(--out); }
.wt-btn:hover { background: var(--s3); }
.wt-btn:active { transform: scale(.98); }
.wt-btn[disabled] { opacity: .45; cursor: not-allowed; }
.wt-btn.primary { background: var(--sky); border-color: var(--sky); color: var(--sky-ink); }
.wt-btn.primary:hover { background: #A6D5FF; }
.wt-btn.ghost { background: transparent; }
.wt-btn.sm { height: 36px; padding: 0 16px; font-size: var(--t-1); border-radius: var(--radius); }
.wt-stop { flex: 1 1 160px; color: #FF9A9D; border-color: rgba(255,90,95,.5); background: rgba(255,90,95,.08); }
.wt-stop:hover { background: rgba(255,90,95,.16); }
.wt-sq { width: 12px; height: 12px; border-radius: 2px; background: currentColor; flex: none; }
.wt-stop.hot { background: var(--rd); border-color: var(--rd); color: #1A0405; }
.wt-stop.hot:hover { background: #FF7377; }
.wt-stop.quiet { color: var(--ink2); border-color: var(--wl2); background: transparent; flex: 0 1 auto; }
.wt-presence .wt-stop { flex: none; height: 36px; padding: 0 16px; font-size: var(--t-1); }
.wt-keys { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 12px; font-size: var(--t-1); color: var(--ink3); }
.wt-view kbd { display: inline-flex; align-items: center; justify-content: center; min-width: 2.4em; height: 26px; padding: 0 8px; border-radius: var(--radius);
  font: 600 var(--t-1)/1 var(--text); color: var(--ink1); background: linear-gradient(#1C2743, #121A2E); border: 1px solid #2C3A5C;
  box-shadow: 0 2px 0 #04070F, inset 0 1px 0 rgba(255,255,255,.06); }
.wt-kc { display: inline-flex; gap: 4px; }
.wt-note { font-size: var(--t-1); color: var(--ink2); margin-top: 8px; }
.wt-note:empty { display: none; }

/* steps (live and finished) */
.wt-steps { list-style: none; margin: 12px 0 0; padding: 0; }
.wt-step { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; gap: 4px 12px; padding: 8px 0; align-items: start; }
.wt-step + .wt-step { border-top: 1px solid rgba(28,40,64,.6); }
.wt-mark { width: 24px; height: 24px; border-radius: 50%; display: grid; place-items: center; margin-top: 1px; }
.wt-mark svg { width: 14px; height: 14px; }
.wt-step[data-s=ok] .wt-mark { background: rgba(87,217,163,.14); color: var(--mint); }
.wt-step[data-s=fail] .wt-mark { background: rgba(255,90,95,.16); color: var(--rd); }
.wt-step[data-s=wait] .wt-mark { background: rgba(255,181,71,.18); color: var(--amb); }
.wt-step[data-s=run] .wt-mark { border: 2px solid rgba(140,200,255,.25); border-top-color: var(--sky); animation: wtSpin .9s linear infinite; }
.wt-step[data-s=todo] .wt-mark { border: 1.5px dashed var(--wl2); }
.wt-step[data-s=past] .wt-mark::after { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--ink3); }
.wt-step[data-s=todo] .wt-s-name, .wt-step[data-s=past] .wt-s-name { color: var(--ink3); }
.wt-ok path { stroke-dasharray: 24; stroke-dashoffset: 24; animation: wtDraw var(--d2) var(--out) forwards; }
@keyframes wtDraw { to { stroke-dashoffset: 0; } }
.wt-s-name { font-weight: 500; line-height: 1.35; }
.wt-s-name .n { color: var(--ink3); font-weight: 500; margin-right: 6px; }
.wt-s-line { font-size: var(--t-1); line-height: 1.45; color: var(--ink2); margin-top: 2px; }
.wt-step[data-s=fail] .wt-s-line { color: #FFB3B5; }
.wt-step[data-s=wait] .wt-s-line { color: #FFD08A; }
.wt-last .wt-step[data-s=wait] .wt-s-time { color: var(--amb); font-weight: 600; }
.wt-s-side { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
.wt-s-time { font-size: var(--t-1); color: var(--ink3); white-space: nowrap; }
.wt-thumb { width: 80px; border: 0; padding: 0; background: none; cursor: zoom-in; display: block; }
.wt-thumb img { width: 80px; aspect-ratio: 16 / 9; object-fit: cover; display: block; border-radius: var(--radius); border: 1px solid var(--wl2); background: #000; }

/* secondary sections recede: no box, a hairline and a title */
.wt-block { margin-top: 32px; padding-top: 24px; border-top: 1px solid var(--wl); }
.wt-block-h { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 16px; }
.wt-title { font: 500 var(--t2)/1.15 var(--display); margin: 0; letter-spacing: -.01em; }
.wt-meta { font-size: var(--t-1); color: var(--ink3); }
.wt-lead { color: var(--ink2); margin-top: 8px; font-size: var(--t-1); }
.wt-lead.wt-amb { color: var(--amb); }

/* look */
.wt-look-ctl { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-top: 16px; }
.wt-seg { display: inline-flex; padding: 4px; border-radius: 999px; background: var(--s1); border: 1px solid var(--wl); }
.wt-seg button { border: 0; background: transparent; color: var(--ink2); font: 500 var(--t-1)/1 var(--text); height: 32px; padding: 0 14px; border-radius: 999px; cursor: pointer; transition: background var(--d1) var(--out), color var(--d1) var(--out); }
.wt-seg button[aria-pressed=true] { background: var(--s3); color: var(--ink1); }
.wt-shot { margin: 16px 0 0; }
.wt-shot-btn { display: block; width: 100%; border: 0; padding: 0; background: none; cursor: zoom-in; }
.wt-shot img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: contain; border-radius: var(--radius); border: 1px solid var(--wl2); background: #000; }
.wt-shot figcaption { font-size: var(--t-1); line-height: 1.45; color: var(--ink2); margin-top: 8px; }
.wt-shot figcaption b { color: var(--ink1); font-weight: 500; }
.wt-wins-h { font-weight: 500; margin-top: 24px; }
.wt-wins { list-style: none; margin: 12px 0 0; padding: 0; }
.wt-wins li { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; gap: 12px; align-items: center; padding: 8px 0; border-top: 1px solid rgba(28,40,64,.6); }
.wt-ic { width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; font: 600 var(--t-1)/1 var(--display); color: #0B1222; background: var(--sky); }
.wt-win-t { min-width: 0; }
.wt-win-t > span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wt-win-t .wt-win-a { color: var(--ink3); font-size: var(--t-1); }
.wt-front { font-size: var(--t-2); font-weight: 600; color: var(--sky); border: 1px solid rgba(140,200,255,.35); border-radius: 999px; padding: 3px 8px; white-space: nowrap; }
.wt-front.other { color: var(--ink3); border-color: var(--wl2); }
.wt-ctl-list { list-style: none; margin: 8px 0 0; padding: 0; max-height: 50vh; overflow-y: auto; }
.wt-ctl-list li { font-size: var(--t-1); padding: 4px 0; border-top: 1px solid rgba(28,40,64,.45); color: var(--ink1); }
.wt-ctl-list li span { color: var(--ink3); }
.wt-empty { margin-top: 16px; padding: 24px; border: 1px dashed var(--wl2); border-radius: var(--radius); color: var(--ink2); }
.wt-empty .wt-btn { margin-top: 16px; }

/* prove */
.wt-runs { margin-top: 12px; }
.wt-run { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 16px; align-items: center; padding: 12px 0; border-top: 1px solid rgba(28,40,64,.6); }
.wt-run:first-child { border-top: 0; }
.wt-run-name { font-weight: 600; }
.wt-run-name span { color: var(--ink3); font-weight: 500; font-size: var(--t-1); margin-left: 4px; }
.wt-run-how { grid-column: 1; font-size: var(--t-1); line-height: 1.45; color: var(--ink2); }
.wt-run .wt-btn { grid-column: 2; grid-row: 1 / 3; }
.wt-result { margin-top: 24px; background: var(--s1); border: 1px solid var(--wl); border-radius: var(--radius); padding: 16px; scroll-margin-top: 72px; }
.wt-res-h { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; }
.wt-res-title { font: 500 var(--t1)/1.2 var(--display); }
.wt-score { font-weight: 600; font-size: var(--t-1); padding: 4px 10px; border-radius: 999px; background: rgba(255,181,71,.16); color: var(--amb); }
.wt-score.pass { background: rgba(87,217,163,.14); color: var(--mint); }
.wt-score.err { background: rgba(255,90,95,.16); color: #FF9A9D; }
.wt-res-meta { font-size: var(--t-1); color: var(--ink3); margin-top: 4px; }
.wt-res-fail { margin-top: 12px; color: #FFB3B5; }
.wt-res-fail b { color: #FFD4D5; font-weight: 600; }
.wt-res-fail.soft { color: #FFD08A; }
.wt-res-fail.soft b { color: #FFE0AE; }
.wt-res-lost { margin-top: 12px; color: #FFD08A; }
.wt-notice { display: grid; grid-template-columns: 20px minmax(0, 1fr); gap: 12px; margin-top: 12px; padding: 12px; border-radius: var(--radius); background: rgba(255,181,71,.08); border: 1px solid rgba(255,181,71,.28); color: #FFE0AE; }
.wt-notice svg { width: 20px; height: 20px; color: var(--amb); }
.wt-toggle { margin-top: 8px; border: 0; background: none; color: var(--sky); font: 500 var(--t-1)/1 var(--text); padding: 8px 0; cursor: pointer; }

/* events */
.wt-events { list-style: none; margin: 12px 0 0; padding: 0; }
.wt-ev { display: grid; grid-template-columns: 92px minmax(0, 1fr); gap: 12px; padding: 8px 0; color: var(--ink2); }
.wt-ev time { font-size: var(--t-1); color: var(--ink3); padding-top: 2px; }
.wt-ev.ask span { color: #FFD08A; }
.wt-ev.new { animation: wtEnter var(--d2) var(--out) both; }

/* details: the plumbing, folded */
.wt-det-toggle { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 12px; border: 0; background: none; padding: 0; cursor: pointer; text-align: left; color: inherit; }
.wt-chev { width: 20px; height: 20px; color: var(--ink3); transition: transform var(--d2) var(--out); flex: none; }
.wt-det-toggle[aria-expanded=true] .wt-chev { transform: rotate(180deg); }
.wt-fold { display: grid; grid-template-rows: 0fr; transition: grid-template-rows var(--d2) var(--out); }
.wt-fold.open { grid-template-rows: 1fr; }
.wt-fold > div { overflow: hidden; min-height: 0; }
.wt-fold:not(.open) > div { visibility: hidden; }
.wt-dl { display: grid; grid-template-columns: minmax(0, 9em) minmax(0, 1fr); gap: 8px 16px; margin: 16px 0 0; font-size: var(--t-1); }
.wt-dl dt { color: var(--ink3); }
.wt-dl dd { margin: 0; color: var(--ink1); overflow-wrap: anywhere; }
.wt-raw-h { font-size: var(--t-1); color: var(--ink3); margin-top: 16px; }
.wt-raw { margin: 6px 0 0; padding: 12px; border-radius: var(--radius); background: #070B15; border: 1px solid var(--wl);
  font: 400 12px/1.55 var(--mono); color: #9fb0cc; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 50vh; overflow-y: auto; }

/* ── the house: the sentence, the read line ── */
.wt-house-h { position: relative; isolation: isolate; }
/* the one light at rest: a faint sky glow behind the sentence, amber when something needs his OK */
.wt-house-h::before { content: ""; position: absolute; z-index: -1; left: -120px; top: -90px; width: 520px; height: 300px; border-radius: 50%;
  background: radial-gradient(closest-side, rgba(140,200,255,.10), rgba(140,200,255,0)); pointer-events: none; transition: background var(--d3) var(--out); }
.wt-house-h.amb::before { background: radial-gradient(closest-side, rgba(255,181,71,.12), rgba(255,181,71,0)); }
@media (max-width: 719px) { .wt-house-h::before { left: -60px; width: 380px; } }
.wt-house { font: 400 var(--t2)/1.25 var(--display); letter-spacing: -.015em; color: var(--ink2); margin: 0; max-width: 62ch; }
.wt-house b { font-weight: 500; color: var(--ink1); }
.wt-house.amb b { color: var(--amb); }
@media (min-width: 1100px) { .wt-house { font-size: var(--t3); line-height: 1.22; } }
/* one line that never grows: "18 sessions · updated 28 s ago" (a failure's reason may wrap) */
.wt-read { margin-top: 8px; font-size: var(--t-1); line-height: 1.45; color: var(--ink3); }
.wt-read.one { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wt-read .wt-btn { margin-left: 8px; vertical-align: middle; }
.wt-read [data-tick] { white-space: nowrap; }
/* "Chat with CARL →" (desk only): his chat is one tap away; on a phone the strip carries him. */
.wt-chat { display: none; }
@media (min-width: 1100px) {
  .wt-read-row .wt-chat { flex: none; display: inline-flex; align-items: center; gap: 10px; min-height: 44px; padding: 0 14px 0 10px; border: 1px solid var(--wl2); border-radius: var(--radius);
    color: var(--ink1); font: 500 var(--t-1)/1 var(--text); text-decoration: none; white-space: nowrap; transition: background var(--d1) var(--out); }
  .wt-read-row .wt-chat:hover { background: var(--s1); }
  .wt-read-row .wt-chat .wt-cm { width: 22px; height: 22px; }
  .wt-read-row .wt-chat .go { color: var(--sky); }
}

/* ── Technical: everything for when something isn't working, folded at the very bottom ── */
.wt-tech { border-top: 1px solid var(--wl); padding-top: 4px; min-width: 0; }
.wt-tech > .wt-det-toggle { min-height: 56px; }
.wt-tline { margin-top: 16px; font-size: var(--t-1); line-height: 1.55; color: var(--ink2); max-width: 72ch; }
.wt-tline + .wt-tline { margin-top: 6px; }
.wt-tline .wt-btn { margin-left: 8px; vertical-align: middle; }
.wt-tech .wt-foot:first-child { margin-top: 24px; }

/* ── the board: group heads, then compact rows; the whole row opens Peek ── */
.wt-g { display: inline-block; width: 10px; height: 10px; flex: none; }
.wt-g-needsOk { border-radius: 2px; background: var(--amb); transform: rotate(45deg) scale(.85); }
.wt-g-working { border-radius: 50%; background: var(--sky); }
.wt-g-finished { border-radius: 50%; border: 1.5px solid var(--mint); background: rgba(87,217,163,.22); }
.wt-g-quiet { border-radius: 50%; border: 1.5px solid var(--ink3); }
.wt-board { margin-top: 8px; }
.wt-grp { margin-top: 16px; }
.wt-gh { display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px; width: 100%; min-height: 28px; padding: 0 0 4px; margin: 0; border: 0;
  border-bottom: 1px solid var(--wl); background: none; color: var(--ink2); font: 500 var(--t-1)/1.2 var(--display); text-align: left; }
.wt-gh b { color: var(--ink1); font-weight: 600; }
.wt-gh.amb, .wt-gh.amb b { color: var(--amb); }
.wt-gh .sub { flex-basis: 100%; padding-left: 18px; margin-top: 2px; font: 400 var(--t-1)/1.4 var(--text); color: var(--ink3); }
.wt-view button.wt-gh { min-height: 44px; padding-top: 8px; cursor: pointer; font-family: var(--display); }
button.wt-gh .wt-chev { margin-left: auto; width: 18px; height: 18px; }
/* the caption on the first head whose rows quote: italic is always a session's own words */
.wt-gh .cap { margin-left: auto; font: italic 400 var(--t-1)/1.2 var(--text); color: var(--ink3); }
button.wt-gh .cap + .wt-chev { margin-left: 8px; }
button.wt-gh[aria-expanded=true] .wt-chev { transform: rotate(180deg); }
@media (max-width: 719px) { .wt-grp.folded .wt-sess { display: none; } }
/* Finished, your move folds at every width (open by default, remembered per device). */
.wt-grp[data-g=finished].folded .wt-sess { display: none; }
.wt-sess { position: relative; border-bottom: 1px solid rgba(28,40,64,.8); }
.wt-sess[data-b=needsOk]::before { content: ""; position: absolute; left: calc(-1 * var(--gut)); top: 0; bottom: 0; width: 3px; background: var(--amb); }
.wt-sess-hit { display: block; padding: 6px 0 7px; cursor: pointer; border-radius: var(--radius); outline-offset: -2px; transition: background var(--d1) var(--out); }
.wt-sess.open .wt-sess-hit { background: rgba(14,22,40,.7); }
.wt-rt { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; min-width: 0; }
.wt-rn { font: 600 var(--t0)/1.25 var(--display); color: var(--ink1); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
/* the row's one age, then its hearing mark (three states, or none) */
.wt-sess-state { flex: none; display: inline-flex; align-items: baseline; font-size: var(--t-1); line-height: 1.25; color: var(--ink3); white-space: nowrap; }
.wt-sess[data-b=needsOk] .wt-dur { color: var(--amb); }
.wt-sess-state .wt-heard::before { content: "\u00b7"; margin: 0 6px; }
.wt-sess-state .wt-heard.deaf { text-decoration: underline dotted; text-underline-offset: 3px; cursor: help; }
.wt-sess-state .wt-heard:first-child::before { content: none; }
.wt-sess-msg { margin-top: 2px; min-width: 0; }
.wt-sess-msg q { quotes: none; font-style: italic; display: -webkit-box; -webkit-line-clamp: 1; line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; color: var(--ink2); line-height: 1.35; overflow-wrap: anywhere; }
.wt-sess[data-b=needsOk] .wt-sess-msg q { -webkit-line-clamp: 2; line-clamp: 2; color: var(--ink1); }
/* Finished, your move: the session's own last words, quoted in italic */
.wt-sess[data-b=finished] .wt-sess-msg q { color: var(--ink1); font-style: italic; }
.wt-sess-msg .wt-none { color: var(--ink3); font-size: var(--t-1); line-height: 1.35; }
.wt-sess-msg .wt-amb { font-size: var(--t-1); }
.wt-rwho { font-size: var(--t-1); line-height: 1.25; color: var(--ink3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.wt-sess[data-b=needsOk] .wt-rwho .wt-sw { color: var(--amb); }
.wt-rwho .wt-amb { color: var(--amb); }
.wt-vh { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; border: 0; }
/* Peek: whose it is, what it is doing, where its quote came from; then the transcript tail, verbatim */
.wt-peek-body { min-width: 0; }
.wt-pk-head { padding-top: 4px; font-size: var(--t-1); line-height: 1.45; color: var(--ink2); }
.wt-convo { margin: 8px 0 12px; padding: 12px 16px; border-radius: var(--radius); background: var(--s1); border: 1px solid var(--wl); display: grid; gap: 8px; }
.wt-line { display: grid; grid-template-columns: 5.5em minmax(0, 1fr); gap: 12px; font-size: var(--t-1); line-height: 1.45; }
.wt-line .who { color: var(--ink3); }
.wt-line .who b { display: block; color: var(--ink2); font-weight: 600; }
.wt-line p { color: var(--ink1); overflow-wrap: anywhere; white-space: pre-wrap; }
.wt-foot { font-size: var(--t-1); color: var(--ink3); margin-top: 16px; }
.wt-foot.warn { color: var(--amb); }
.wt-foot.bad { color: #FF9A9D; }
@media (min-width: 1100px) {
  .wt-grp { margin-top: 20px; }
  .wt-sess-hit { display: grid; grid-template-columns: minmax(0, 280px) minmax(0, 1fr); column-gap: 28px; align-items: center; padding: 8px 12px; margin: 0 0 0 -12px; }
  .wt-sess-hit > .wt-rt { grid-column: 1; grid-row: 1; }
  .wt-sess-hit > .wt-rwho { grid-column: 1; grid-row: 2; }
  .wt-sess-hit > .wt-sess-msg { grid-column: 2; grid-row: 1 / span 2; }
  .wt-sess-hit:hover { background: rgba(14,22,40,.8); }
  .wt-sess[data-b=needsOk]::before { left: -12px; border-radius: 2px 0 0 2px; }
  .wt-rt { flex-direction: column; align-items: flex-start; gap: 2px; }
  .wt-sess-msg { margin: 0; }
  .wt-peek-body { margin-left: calc(min(280px, 30%) + 28px); }
}

/* ── what stays of CARL on this tab: the strip's word colours, The Watcher's
   chip and the needs-your-OK pin. His chat is its own page (#/talk). ── */
.wt-view { --ground: #0a0e14; --ambt: #FFD08A; --ambbg: #19140A; --rdt: #FF9A9D; --skyh: #A6D5FF; }
.wt-who.l[data-cs=gate] .st, .wt-who.l[data-cs=noack] .st { color: var(--ambt); }
.wt-who.l[data-cs=died] .st { color: var(--rdt); }

/* The Watcher's chip in the house head (desk only): its word and a Stop. */
.wt-wchip { display: none; }
@media (min-width: 1100px) {
  .wt-read-row { display: flex; align-items: center; gap: 16px; margin-top: 4px; }
  .wt-read-row .wt-read { flex: 1; min-width: 0; margin-top: 0; }
  .wt-wchip { flex: none; display: inline-flex; align-items: center; gap: 4px; min-height: 44px; padding: 0 4px 0 6px; border: 1px solid var(--wl2); border-radius: var(--radius); background: var(--ground); }
  .wt-wchip .go { appearance: none; display: inline-flex; align-items: center; gap: 10px; min-height: 44px; padding: 0 8px; border: 0; border-radius: var(--radius); background: none; color: inherit; cursor: pointer; }
  .wt-wchip .go:hover { background: var(--s1); }
  .wt-wchip .nm { font: 500 var(--t-1)/1 var(--display); color: var(--ink2); }
  .wt-wchip .st { font: 500 var(--t0)/1 var(--display); color: var(--ink1); }
  .wt-wchip[data-ap=ask] { border-color: rgba(255,181,71,.6); }
  .wt-wchip[data-ap=ask] .st { color: var(--amb); }
  .wt-wchip .wt-stop { flex: none; height: 44px; padding: 0 14px; font-size: var(--t-1); border-radius: var(--radius); }
  .wt-wchip .wt-stop .wt-sq { width: 10px; height: 10px; }
}

/* The needs-your-OK pin (phone): only while an app sheet covers the amber
   tile. It is laid OVER the page under the strip, never in the flow, so
   showing it moves nothing (Lenny, 2026-10-08: "the thing at the top is popping
   off"). Scrolling the tile away shows no pin: the house sentence already says it. */
.ck-pin { position: absolute; left: 0; right: 0; top: 100%; display: flex; align-items: center; gap: 12px; min-height: 52px; padding: 4px var(--gut); background: var(--ambbg); border-bottom: 1px solid rgba(255,181,71,.4); box-shadow: inset 3px 0 0 var(--amb); }
.ck-pin .nx { flex: 1; min-width: 0; font-size: var(--t-1); line-height: 1.35; color: var(--ink2); }
.ck-pin .nx b { display: block; font: 600 var(--t0)/1.3 var(--display); color: var(--ambt); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ck-g { flex: none; display: inline-block; width: 10px; height: 10px; border-radius: 2px; background: var(--amb); transform: rotate(45deg) scale(.85); }
.ck-pin .ck-btn { appearance: none; flex: none; display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 16px; border-radius: var(--radius); border: 1px solid var(--wl2);
  background: var(--s2); color: var(--ink1); font: 500 var(--t-1)/1.1 var(--text); white-space: nowrap; cursor: pointer; }
.ck-pin .ck-btn:hover { background: var(--s3); }

/* ── the board as a phone's home screen (Lenny, 2026-10-08): one tile per
   session, its product's icon, a light running round a working one, an amber
   "!" on one that needs him, a red badge on a reply he hasn't opened (and a
   bell that rings as it lands); Quiet tiles dimmed in their own row below.
   A tap opens the tile's card under the grid: its last words and its Peek. ── */
.ap-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(88px, 1fr)); gap: 14px 6px; margin-top: 14px; }
.ap-grid.sm { grid-template-columns: repeat(auto-fill, minmax(74px, 1fr)); gap: 10px 4px; }
.ap-tile { display: flex; flex-direction: column; align-items: center; gap: 7px; padding: 10px 4px 8px; min-width: 0; background: none; border: 0; border-radius: var(--radius);
  color: var(--ink1); cursor: pointer; font-family: var(--text); outline-offset: -2px; transition: background var(--d1) var(--out); }
.ap-tile:hover, .ap-tile.sel { background: rgba(14,22,40,.85); }
.ap-tile.sel { box-shadow: inset 0 0 0 1px var(--wl2); }
.ap-icon { position: relative; width: 60px; height: 60px; border-radius: 16px; background: var(--s2); border: 1px solid var(--wl); display: grid; place-items: center; }
.ap-icon img { display: block; width: 100%; height: 100%; object-fit: cover; border-radius: 15px; }
.ap-mono { font: 600 26px/1 var(--display); color: var(--sky); }
.ap-work { position: absolute; left: -5px; bottom: -5px; z-index: 1; padding: 1px 5px; border-radius: 5px; background: #f5b842; color: #1a1405; font: 800 9.5px/1.35 var(--display); letter-spacing: .04em; }
.ap-go { font: 600 12px/1 var(--display); color: var(--sky); text-decoration: none; padding: 6px 2px; }
.ap-grid.sm .ap-icon { width: 48px; height: 48px; border-radius: 13px; }
.ap-grid.sm .ap-icon img { border-radius: 12px; }
.ap-grid.sm .ap-mono { font-size: 20px; }
/* the light that runs round a working icon (amber and quicker round one that needs him) */
.ap-ring { position: absolute; inset: -5px; border-radius: 21px; padding: 3px; background: conic-gradient(from 0deg, transparent 0 52%, var(--sky) 86%, transparent 100%);
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); mask-composite: exclude;
  animation: apRun 1.4s linear infinite; }
.ap-tile[data-b=needsOk] .ap-ring { background: conic-gradient(from 0deg, transparent 0 40%, var(--amb) 86%, transparent 100%); animation-duration: .9s; }
.ap-tile[data-b=working] .ap-icon { animation: apGlow 2.4s var(--io) infinite; }
.ap-tile[data-b=needsOk] .ap-icon { box-shadow: 0 0 18px rgba(255,181,71,.35); }
@keyframes apRun { to { transform: rotate(360deg); } }
@keyframes apGlow { 0%, 100% { box-shadow: 0 0 12px rgba(140,200,255,.25); } 50% { box-shadow: 0 0 30px rgba(140,200,255,.65); } }
.ap-provider-main { display:grid;place-items:center;width:100%;height:100%; }
.ap-provider-badge { position:absolute;bottom:-5px;right:-5px;width:27px;height:27px;display:grid;place-items:center;border-radius:50%;background:#111a29;border:1px solid #52657d;z-index:2; }
.ap-badge { position: absolute; top: -7px; right: -7px; z-index: 1; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 10px; background: var(--rd); color: #fff;
  font: 600 12px/20px var(--display); font-style: normal; text-align: center; box-shadow: 0 0 0 2px var(--s1); }
.ap-badge.amb { background: var(--amb); color: var(--amb-ink); }
.ap-bell { position: absolute; left: -9px; top: -9px; z-index: 1; width: 20px; height: 20px; color: var(--amb); opacity: 0; transform-origin: 50% 10%; pointer-events: none; }
.ap-bell svg { display: block; width: 100%; height: 100%; filter: drop-shadow(0 0 4px rgba(255,181,71,.8)); }
.ap-tile.ring .ap-bell { animation: apBell 2.8s var(--out) both; }
@keyframes apBell { 0% { transform: rotate(0); opacity: 1; } 10% { transform: rotate(30deg); } 20% { transform: rotate(-26deg); } 30% { transform: rotate(20deg); } 40% { transform: rotate(-14deg); } 50% { transform: rotate(8deg); } 60% { transform: rotate(0); opacity: 1; } 100% { transform: rotate(0); opacity: 0; } }
.ap-name { max-width: 100%; min-height: 2.4em; font: 500 var(--t-1)/1.2 var(--display); color: var(--ink1); text-align: center; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.ap-sub { max-width: 100%; font-size: var(--t-2); line-height: 1.2; color: var(--ink3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* a phone keeps only the age under a live tile: the light and the badge say the state (the words stay for a screen reader) */
@media (max-width: 719px) { .ap-tile:not([data-b=quiet]) .ap-sub .st, .ap-tile:not([data-b=quiet]) .ap-sub .sep { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; border: 0; } }
.ap-tile[data-b=working] .ap-sub { color: var(--sky); }
.ap-tile[data-b=needsOk] .ap-sub { color: var(--amb); }
.ap-tile[data-b=finished] .ap-sub { color: var(--ink2); }
.ap-tile[data-b=quiet] .ap-icon { opacity: .42; filter: saturate(.25); }
.ap-tile[data-b=quiet] .ap-name { color: var(--ink3); }
.ap-quiet { margin-top: 20px; padding-top: 8px; border-top: 1px solid var(--wl); }
.ap-qh { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 44px; padding: 0; background: none; border: 0; color: var(--ink2); font: 500 var(--t-1)/1.2 var(--display); text-align: left; cursor: pointer; }
.ap-qh b { color: var(--ink1); font-weight: 600; }
.ap-qh .wt-chev { margin-left: auto; width: 18px; height: 18px; }
.ap-qh[aria-expanded=true] .wt-chev { transform: rotate(180deg); }
.ap-quiet.folded .ap-grid, .ap-quiet.folded .ap-detail { display: none; }
/* the open tile's card */
.ap-detail { margin-top: 10px; padding: 12px 16px 4px; border: 1px solid var(--wl2); border-radius: var(--radius); background: var(--s2); overflow: hidden; }
.ap-detail[data-b=needsOk]::before { left: 0; top: 0; bottom: 0; }
.ap-dh { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.ap-dname { font: 600 var(--t1)/1.25 var(--display); color: var(--ink1); }
.ap-dbrand, .ap-dh .wt-heard { font-size: var(--t-1); color: var(--ink3); }
.ap-dh [data-close-tile] { margin-left: auto; }
.ap-detail .wt-sess-msg { margin-top: 8px; }
.ap-detail .wt-sess-msg q { -webkit-line-clamp: 8; line-clamp: 8; color: var(--ink1); }
.ap-detail .wt-peek-body { margin-left: 0; }
@media (min-width: 1100px) {
  .ap-grid { grid-template-columns: repeat(auto-fill, minmax(108px, 1fr)); gap: 18px 8px; }
  .ap-grid.sm { grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); }
  .ap-icon { width: 72px; height: 72px; border-radius: 19px; }
  .ap-icon img { border-radius: 18px; }
  .ap-ring { border-radius: 24px; }
  .ap-mono { font-size: 30px; }
}

/* ── The Watcher's eye: shut while it is off, open and looking while it is armed ── */
.wt-eye { display: block; width: 172px; margin: 0 auto 8px; padding: 0; background: none; border: 0; cursor: default; }
.wt-hero[data-ap=off] .wt-eye { cursor: pointer; }
.wt-eye-svg { display: block; width: 100%; height: auto; overflow: visible; }
.wt-eye-white { fill: #DCE6F3; }
.wt-eye-i { fill: url(#wtEyeIris); }
.wt-eye-svg .s0 { stop-color: #06101F; } .wt-eye-svg .s1 { stop-color: #1E4F85; } .wt-eye-svg .s2 { stop-color: var(--sky); } .wt-eye-svg .s3 { stop-color: #17345A; }
.wt-hero[data-ap=ask] .wt-eye-svg .s1 { stop-color: #8A5A12; } .wt-hero[data-ap=ask] .wt-eye-svg .s2 { stop-color: var(--amb); }
.wt-hero[data-ap=cant] .wt-eye-svg .s2 { stop-color: var(--rd); }
.wt-hero[data-ap=paused] .wt-eye-svg .s2 { stop-color: var(--ink2); }
.wt-eye-p { fill: #03070D; transform-box: fill-box; transform-origin: center; transition: transform .6s var(--out); }
.wt-hero[data-ap=working] .wt-eye-p { transform: scale(1.35); }
.wt-hero[data-ap=ask] .wt-eye-p { animation: wtPulse 1s var(--io) infinite; }
.wt-eye-g { fill: #fff; opacity: .9; }
.wt-eye-iris { animation: wtLook 13s ease-in-out infinite; transition: transform .35s var(--out); }
.wt-eye.track .wt-eye-iris { animation: none; transform: translate(var(--ex, 0px), var(--ey, 0px)); }
.wt-eye-lid { fill: var(--s2); transition: transform .7s var(--io); }
.wt-eye-seam { fill: none; stroke: var(--ink3); stroke-width: 2; stroke-linecap: round; opacity: 0; transition: opacity .45s var(--io); }
.wt-hero[data-ap=off] .wt-eye-seam, .wt-hero[data-ap=cant] .wt-eye-seam { opacity: 1; }
.wt-eye.blink .wt-eye-seam { opacity: 1; transition-duration: 60ms; }
.wt-hero[data-ap=cant] .wt-eye-seam { stroke: var(--rd); }
.wt-eye.blink .wt-eye-lid, .wt-eye.ub .wt-eye-lid { transition-duration: 80ms; }
.wt-eye.blink .wt-eye-lid.up, .wt-hero[data-ap=off] .wt-eye-lid.up, .wt-hero[data-ap=cant] .wt-eye-lid.up { transform: translateY(62px); }
.wt-eye.blink .wt-eye-lid.lo, .wt-hero[data-ap=off] .wt-eye-lid.lo, .wt-hero[data-ap=cant] .wt-eye-lid.lo { transform: translateY(-62px); }
.wt-hero[data-ap=paused] .wt-eye-lid.up { transform: translateY(30px); }
.wt-hero[data-ap=paused] .wt-eye-lid.lo { transform: translateY(-22px); }
.wt-eye-rim { fill: none; stroke: var(--ink3); stroke-width: 2; transition: stroke var(--d3) var(--out); }
.wt-hero[data-ap=armed] .wt-eye-rim, .wt-hero[data-ap=working] .wt-eye-rim { stroke: var(--sky); }
.wt-hero[data-ap=working] .wt-eye-svg { filter: drop-shadow(0 0 14px rgba(140,200,255,.55)); }
.wt-hero[data-ap=ask] .wt-eye-rim { stroke: var(--amb); }
.wt-hero[data-ap=cant] .wt-eye-rim { stroke: var(--rd); }
@keyframes wtLook { 0%, 12% { transform: translate(0, 0); } 20%, 34% { transform: translate(-16px, -3px); } 42%, 55% { transform: translate(12px, 5px); } 62%, 70% { transform: translate(5px, -7px); } 78%, 90% { transform: translate(-6px, 6px); } 100% { transform: translate(0, 0); } }
@media (min-width: 1100px) { .wt-eye { margin: 0 0 10px; } }

/* lightbox (lives on <body>, so its tokens are its own) */
.wt-lb { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; padding: 16px; background: rgba(4,7,14,.86); opacity: 0; pointer-events: none; transition: opacity 160ms cubic-bezier(.22,1,.36,1); }
.wt-lb.open { opacity: 1; pointer-events: auto; }
.wt-lb figure { margin: 0; width: min(1280px, 100%); transform: scale(.97); transition: transform 240ms cubic-bezier(.22,1,.36,1); }
.wt-lb.open figure { transform: none; }
.wt-lb img { display: block; width: 100%; height: auto; max-height: 82vh; object-fit: contain; border-radius: var(--radius); background: #000; }
.wt-lb figcaption { color: #AAB7CD; font: 400 13.33px/1.45 'Instrument Sans', 'Inter', system-ui, sans-serif; margin-top: 12px; }

@media (prefers-reduced-motion: reduce) {
  .wt-view *, .wt-view *::before, .wt-view *::after, .wt-lb, .wt-lb * { animation-duration: .001ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; }
}
`;
function injectCss() {
  if (!document.getElementById('wt-fonts')) {
    const l = document.createElement('link');
    l.id = 'wt-fonts'; l.rel = 'stylesheet'; l.href = FONTS;
    document.head.appendChild(l);
  }
  if (document.getElementById('op-view-css')) return;
  const s = document.createElement('style');
  s.id = 'op-view-css';
  s.textContent = CSS;
  document.head.appendChild(s);
}

/* ---------------------------------------------------------------- helpers -- */

// A count the answer did not carry is shown as "?", never as 0.
const num = (v) => (Number.isFinite(v) ? v : '?');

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
const clockHm = (ts) => {
  const d = new Date(ts);
  return isNaN(d) ? clock(ts) : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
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
const ago = (ts) => {
  const t = tsOf(ts);
  if (!Number.isFinite(t)) return '';
  const s = (Date.now() - t) / 1000;
  return s < 45 ? 'just now' : `${dur(s)} ago`;
};
// Every time is a clock time plus a relative age: "5:24:02 PM, 1 min ago".
const when = (ts) => { const a = ago(ts); return a ? `${clock(ts)}, ${a}` : clock(ts); };
const secs = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : '');
// An age that a 1 s tick keeps true: "just now" under 10 s, then "13 s ago".
const agoS = (ts) => {
  const t = tsOf(ts);
  if (!Number.isFinite(t)) return '';
  const s = (Date.now() - t) / 1000;
  return s < 10 ? 'just now' : `${dur(s)} ago`;
};
// Counts one to ten as words; above ten, digits.
const NUMW = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const nw = (n, capital) => {
  const w = n >= 0 && n <= 10 ? NUMW[n] : String(n);
  return capital ? w.charAt(0).toUpperCase() + w.slice(1) : w;
};
// The same, as markup whose relative age a 30 s tick keeps true.
const whenHtml = (ts) => (Number.isFinite(tsOf(ts)) ? `<span data-at="${tsOf(ts)}">${esc(when(ts))}</span>` : esc(clock(ts)));

// Any profile folder reads as ~ (no user name is spelled here).
const shortCwd = (c) => String(c || '').replace(/^[a-z]:\\Users\\[^\\]+(?=\\|$)/i, '~');

const reqErrorText = (e, verb) => {
  const m = (e && e.message) || String(e);
  if (/unknown type/.test(m)) return `This bridge has no ${verb} yet (old bridge) — update it from the Machine tab's Info card. Bridge said: ${m}`;
  if (m === 'timeout') return `${verb} timed out — no answer from the bridge.`;
  if (m === 'not connected') return 'Not connected to the hub.';
  return m;
};

// The bridge still names the actor "hand" in its own text (lib/hand.js
// reasons, hand.exe, the proof's file name). Outside Details that one noun is
// swapped for The Watcher; the exact words are always in Details. A reason
// with no such word is shown untouched.
const deHand = (t) => String(t ?? '')
  .replace(/\bhand-proof-(\d{8}-\d{6})\.txt\b/g, 'its proof file $1')
  .replace(/\bits tab its proof file (\S+)/g, 'the tab of its proof file $1')
  .replace(/\bbuild-hand\.ps1\b/g, 'the build script')
  .replace(/\bhand\.cs\b/g, 'source')
  .replace(/\bhand\.exe (missing|not found)\b/gi, 'its process file is missing')
  .replace(/\bhand\.exe stale\b/gi, 'its process is out of date')
  .replace(/\bhand\.exe not running\b/gi, 'its process was not running')
  .replace(/\bhand\.exe\b/gi, 'its process')
  .replace(/\bhand\.(arm|disarm|release|screenshot|tree|proof|status|act)\b/g, '$1')
  .replace(/\bthe Mothership hand\b/gi, 'The Watcher')
  .replace(/\bthe hand\b/gi, 'The Watcher')
  .replace(/\bhand\b/gi, 'Watcher');
const reworded = (t) => deHand(t) !== String(t ?? '');
// The verb name a person reads ("arm", "screenshot") — never "hand.arm".
const verbWord = (v) => String(v || '').replace(/^hand\./, '');
// lib/hand.js answers a busy verb "busy: hand held by <caller>" (plus
// " (proof running)" or " (act … in flight)"). Outside Details that is one
// plain sentence: the caller's name is plumbing, and every Operator tab sends
// the same one, so it cannot say which tab holds it. The exact words stay in
// Details.
const busyWords = (t) => {
  const m = /^busy: hand held by (\S+)(.*)$/.exec(String(t ?? ''));
  if (!m) return null;
  if (/proof running/.test(m[2])) return 'A proof is running, so it\u2019s busy until that ends.';
  if (/in flight/.test(m[2])) return 'It\u2019s in the middle of an action for another tab or device.';
  return 'Another tab or device is using it right now.';
};
// Bridge text for a person: a busy reply in plain words, anything else with
// the bridge's noun swapped (deHand).
const say = (t) => busyWords(t) || deHand(t);

// Keycaps from a combo the bridge sent ('Ctrl+Alt+Pause').
const kc = (combo) => `<span class="wt-kc">${String(combo).split('+').map((k) => `<kbd>${esc(k)}</kbd>`).join('')}</span>`;
const spoken = (combo) => String(combo).split('+').join(' ');

const ICON = {
  ok: '<svg class="wt-ok" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7"/></svg>',
  fail: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  wait: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.3"/></svg>',
  warn: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3l8 14H2z"/><path d="M10 8.5v3.5M10 14.6v.1"/></svg>',
  chev: '<svg class="wt-chev" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8l5 5 5-5"/></svg>',
};
// The Watcher's one sentence at Off (Lenny's brief, 2026-10-08): what it is,
// where it acts, and when to arm it.
const WATCHER_OFF = 'The Watcher is off. It is Carl’s eyes and hands on the Workstation screen only — never your phone or the laptop. Arm it when you want him to see or act on the PC.';

/* ------------------------------------------------------------- lightbox -- */

function lightbox() {
  let lb = document.getElementById('wtLb');
  if (!lb) {
    lb = document.createElement('div');
    lb.id = 'wtLb'; lb.className = 'wt-lb';
    lb.setAttribute('role', 'dialog'); lb.setAttribute('aria-modal', 'true'); lb.setAttribute('aria-label', 'Screen picture');
    lb.innerHTML = '<figure><img alt=""><figcaption></figcaption></figure>';
    lb.onclick = () => lb.classList.remove('open');
    document.body.appendChild(lb);
  }
  return lb;
}
function openLightbox(src, cap) {
  const lb = lightbox();
  lb.querySelector('img').src = src;
  lb.querySelector('img').alt = cap || 'Screen picture';
  lb.querySelector('figcaption').textContent = cap || '';
  requestAnimationFrame(() => lb.classList.add('open'));
}

/* ------------------------------------------------------------- the wire -- */

// Every hand.* call names this tab as its caller, so holder-only verbs reach
// the hold this tab took with hand.arm.
const HAND_CALLER = 'operator-tab';
// Ceilings only, each above the bridge's own worst case (lib/hand.js): arm may
// run build-hand.ps1 first (up to 180 s) and wait 10 s for ready; the proof
// arms in step 0, then waits on Notepad, the grant key (up to 20 s per input
// act) and, in the stop run, one typed line (up to 120 s). The full run with a
// rebuild reaches ~582 s on the bridge, so its ceiling sits above that.
const HAND_WAIT = { status: 15000, quick: 30000, arm: 240000, look: 45000, proof: 660000, run: 540000 };
// lib/hand.js timeouts.grantWait: how long one grant ask waits for the press.
const GRANT_WAIT_S = 20;
// A call that outlives its ceiling, or whose socket dropped under it, has no
// reply YET — the bridge may still be working, and a late reply cannot reach
// this request. Said that way (amber), never as a failure; Stop ends it.
const STILL_RUNNING = {
  'hand.arm': 'The arm may still be running (it rebuilds its process first when the code changed). Stop ends it.',
  'hand.proof': 'The proof may still be running on the PC. Stop ends it; its result shows here when it ends.',
};
const NO_REPLY_YET = /^(timeout$|disconnected\b)/;

// The four fixed runs. Step lists are the wire's (lib/hand.js proofScript):
// full = 0-7, stop = 0, 2, 8.1-8.5, terminal = 0 and 9, locked = 0 and 10.
// The stop run's line keeps the measured cue (PROTOCOL.md step 8): keep still
// for 2 s, then nudge when it says typing — the bridge waits for stillness
// (awaitQuiet) so the stop it proves is Lenny's nudge, not the tap's tail.
const RUNS = {
  full: { label: 'Full proof', steps: [0, 1, 2, 3, 4, 5, 6, 7], wait: 'proof',
    how: 'Keep your hands off the PC while it works. It opens its own Notepad file, writes one line, reads it back, saves and closes only that tab.' },
  stop: { label: 'Stop test', steps: [0, 2, 8.1, 8.2, 8.3, 8.4, 8.5], wait: 'run',
    how: 'After you click Run, keep still for 2 s; when it says \'typing — nudge the mouse now\', move the mouse an inch. It should let go at once.' },
  terminal: { label: 'Terminal refusal', steps: [0, 9], wait: 'run',
    how: 'Nothing to do. It is asked to type into a terminal and must refuse before sending anything.' },
  locked: { label: 'Locked test', steps: [0, 10], wait: 'run',
    how: 'Lock the PC (Windows + L) once it starts. Every action must be refused, and nothing happens.' },
};
// Human names and plain "it worked" lines, keyed by the wire's step n. A step
// that did not pass shows the bridge's own detail instead.
const STEP_NAME = { 0: 'Arm', 1: 'Look at your left screen', 2: 'Open its own Notepad', 3: 'Bring Notepad to the front', 4: 'Write the line', 5: 'Read it back',
  6: 'Save and check the file on disk', 7: 'Close its own tab', 8.1: 'Find the text area', 8.2: 'Get the front window', 8.3: 'Type while you nudge',
  8.4: 'Save', 8.5: 'Close its tab', 9: 'Try to type into a terminal', 10: 'Act on the lock screen' };
const STEP_OK = { 0: 'Armed.', 1: 'Took a picture of the left screen.', 2: 'Opened its own file in a Notepad tab.', 3: 'Notepad came to the front.',
  4: 'Wrote its line.', 5: 'The line read back exactly as written.', 6: 'Saved; the file on disk holds the line.', 7: 'Closed its own tab only.',
  8.1: 'Found the text area.', 8.2: 'Has the front window for typing.', 8.3: 'You nudged the mouse and it let go.', 8.4: 'Saved its file.',
  8.5: 'Closed its own tab only.', 9: 'Refused before sending anything, as it should.', 10: 'Refused on the lock screen, as it should.' };
// A proof step as a person reads it: its position in its run plus its name
// ("step 4, Bring Notepad to the front"), the numbering the Doing-now list and
// the result card use. The wire's n stays in Details.
const runOfStep = (n) => Object.keys(RUNS).find((k) => RUNS[k].steps.includes(Number(n)));
const stepRef = (n, run) => {
  const k = run && RUNS[run] && RUNS[run].steps.includes(Number(n)) ? run : runOfStep(n);
  const pos = k ? RUNS[k].steps.indexOf(Number(n)) + 1 : 0;
  return pos ? `step ${pos}, ${STEP_NAME[Number(n)]}` : 'a step it didn\u2019t name';
};
// How a step that did not pass ended, in words. Only an error is "failed" (red).
const endedWord = (st) => (st === 'stopped' ? 'was stopped' : st === 'refused' ? 'was refused' : st === 'locked' ? 'was refused on the lock screen'
  : st === 'busy' ? 'was busy' : 'failed');
// What a grant ask is for, by step and action (the event names only those).
const askFor = (step, action) => {
  const n = Number(step);
  if (n === 3) return 'to bring its own Notepad to the front';
  if (n === 4 && action === 'click') return 'to click inside its own Notepad';
  if (n === 4 && action === 'type') return 'to type its line into its own Notepad';
  if (n === 6) return 'to press Ctrl+S in its own Notepad';
  if (n === 8.3) return 'to type the long line for the stop test';
  return `for ${stepRef(step)}`;
};
const unlessPressed = (action) => (action === 'click' ? 'Nothing is clicked unless you press it.' : action === 'type' ? 'Nothing is typed unless you press it.' : 'Nothing is sent unless you press it.');
const notSent = (action) => (action === 'click' ? 'Nothing was clicked.' : action === 'type' ? 'Nothing was typed.' : action === 'keys' ? 'No key was pressed.' : 'Nothing was sent.');

// hand.status, read field by field. A field the reply did not carry stays
// undefined and is drawn as "not in reply" — never as a default. A null the
// bridge sent on purpose means something: keys:null is policy.json unreadable,
// ready:null is hand.exe not started, lastExit:null is none since the bridge
// started.
const first = (...vs) => vs.find((v) => v !== undefined);
const keyText = (k) => {
  if (k == null) return null;
  if (typeof k === 'string') return k;
  if (typeof k === 'object' && k.combo) return String(k.combo);
  if (typeof k === 'object' && k.key) return [...(Array.isArray(k.mods) ? k.mods : []), k.key].map((s) => String(s).charAt(0).toUpperCase() + String(s).slice(1)).join('+');
  return JSON.stringify(k);
};
function handFacts(r) {
  const b = (r && r.bridge) || {};
  const h = (r && r.hand) || {};
  const exe = r && r.exe && typeof r.exe === 'object' ? r.exe : {};
  const keys = (r && r.keys) || {};
  return {
    keysUnreadable: !!r && r.keys === null,
    ready: r ? r.ready : undefined,
    lastProof: r ? r.lastProof : undefined,
    monitors: r && Array.isArray(r.monitors) ? r.monitors : null,
    monitorsAsOf: r ? r.monitorsAsOf : undefined,
    il: first(b.il, r && r.il),
    elevated: first(b.elevated, r && r.elevated),
    armed: first(h.armed, r && r.armed),
    holder: first(h.holder, r && r.holder),
    pid: first(h.pid, r && r.pid),
    exePresent: first(exe.present, r && r.exePresent),
    exeStale: first(exe.stale, r && r.exeStale),
    exeNote: first(exe.reason, exe.note),
    proven: first(r && r.proven, r && r.provenMethods),
    policy: r ? r.policy : undefined,
    lastStop: r ? r.lastStop : undefined,
    lastExit: r ? r.lastExit : undefined,
    proofRunning: r ? r.proofRunning : undefined,
    // The tab ledger's open entries (lib/hand.js status(): {runId, run,
    // openedAt, tabName, state, lastSeen:{at, where, dirty}}); null when the
    // reply had none (a bridge before 1.9.44).
    leftovers: r && Array.isArray(r.leftovers) ? r.leftovers : null,
    leftoversError: r ? r.leftoversError : undefined,
    stopKey: keyText(first(keys.stop, r && r.stopKey)),
    grantKey: keyText(first(keys.grant, r && r.grantKey)),
    asOf: r && r.asOf,
  };
}

// Arm and the proof runs (proof step 0 arms) are held back for one fact only:
// hand.status said the bridge is not elevated, which the bridge refuses in
// these same words (lib/hand.js armInner). Everything else — the exe missing
// or stale (arm rebuilds it), the Watcher off (the proof arms itself) — goes
// to the bridge and its reply is shown. Stop is never subject to this.
function armBlock(f) {
  if (f.elevated === false) return `not elevated: ${f.il ?? 'IL not in reply'}`;
  return null;
}

// hand.status's proven.input in one word: 'off' | 'unattended' | 'grant key
// each time' (lib/hand.js status()). An older bridge sent only methods, so the
// word is derived from unattended + methods when input is missing.
const inputMode = (p) => {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  if (p.input) return p.input;
  if (!Array.isArray(p.methods)) return null;
  if (!p.methods.length) return 'off';
  return p.unattended === true ? 'unattended' : p.unattended === false ? 'grant key each time' : null;
};

// What a run asks of Lenny's hands about the grant key. Unless unattended
// typing is on (a proven method AND Lenny's word in policy.json — proven.input
// "unattended"), lib/hand.js inputAct waits for a FRESH press before every
// input act: step 4's click and type, step 6's Ctrl+S, the stop run's type.
// Read from hand.status, never assumed.
function grantAsk(run, f) {
  const k = f.grantKey ? spoken(f.grantKey) : 'the grant key';
  const mode = inputMode(f.proven);
  const each = `each within ${GRANT_WAIT_S} s of the ask`;
  if (run === 'full') {
    if (mode === 'grant key each time') return `Typing waits for your grant key each time, so press ${k} whenever the amber bar asks: once in step 3 if it can't bring Notepad forward on its own, twice in step 4 (the click, then the line) and once in step 6 (Ctrl+S), ${each}.`;
    if (mode === 'unattended') return `Unattended typing is on (your word is in policy.json); step 3 may still ask for ${k} once, within ${GRANT_WAIT_S} s.`;
    return `If it can't bring Notepad forward on its own, step 3 asks for ${k} once. Typing then waits for your press too (unattended typing stays off until you say so): twice in step 4 and once in step 6, ${each}.`;
  }
  if (run === 'stop') {
    if (mode === 'grant key each time') return `Typing waits for your grant key: press ${k} once when the amber bar asks (within ${GRANT_WAIT_S} s), then keep still until it says typing.`;
    if (mode === 'off') return 'Nothing is proven for bringing a window forward yet, so this run stops before typing. Run the full proof first.';
  }
  return '';
}

// The raw reply, with image payloads replaced by their length, so the text
// the bridge sent is always one tap away (inside Details).
function stripReply(v, depth = 0) {
  if (depth > 6 || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => stripReply(x, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) {
    if (depth === 0 && (k === 'type' || k === 'id')) continue;   // the relay's envelope, not the answer
    o[k] = typeof x === 'string' && /base64/i.test(k) ? `<${x.length} base64 chars>` : stripReply(x, depth + 1);
  }
  return o;
}
const rawPre = (label, r) => (r == null ? '' : `<div class="wt-raw-h">${esc(label)}</div><pre class="wt-raw">${esc(JSON.stringify(stripReply(r), null, 2))}</pre>`);

// Where a shot can be seen. lib/hand.js sends {file, fileId, ok, reason?}: the
// JPEG stays on the machine and the machine file route streams it (cookie
// auth, as in Files). An inline JPEG is drawn as data.
function shotSrc(s) {
  if (!s) return null;
  if (typeof s === 'object') {
    if (s.jpegBase64) return `data:image/jpeg;base64,${s.jpegBase64}`;
    s = s.file || s.path || null;
  }
  if (typeof s !== 'string') return null;
  if (/^data:image\//.test(s)) return s;
  if (/^[a-z]:[\\/]/i.test(s) || s.startsWith('/')) return `/api/machine/${encodeURIComponent(S.machine)}/file?path=${encodeURIComponent(s)}`;
  return null;
}
// A picture the machine route cannot serve is named instead of left broken.
function bindShotFallback(root) {
  root.querySelectorAll('img[data-shot]').forEach((img) => {
    img.onerror = () => {
      const c = document.createElement('span');
      c.className = 'wt-s-time wt-amb';
      c.textContent = 'picture not readable from the PC';
      (img.closest('button') || img).replaceWith(c);
    };
  });
}

// A window's app name from its exe path, in words.
const APP_NAMES = { notepad: 'Notepad', chrome: 'Google Chrome', msedge: 'Microsoft Edge', windowsterminal: 'Windows Terminal', explorer: 'File Explorer', code: 'VS Code', spotify: 'Spotify', discord: 'Discord', powershell: 'PowerShell', cmd: 'Command Prompt' };
const appName = (exe) => {
  const b = String(exe || '').split(/[\\/]/).pop().replace(/\.exe$/i, '');
  return APP_NAMES[b.toLowerCase()] || b || 'An app';
};
// A window title or control name exactly as Windows reported it. The one
// rewrite is the proof's own file (hand-proof-<ts>.txt), named the way the rest
// of the screen names it; every other word is left as Windows sent it.
const plainTitle = (t) => String(t || '(no title)').replace(/\bhand-proof-(\d{8}-\d{6})\.txt\b/g, 'its proof file $1');

// One hand.event frame, read into a plain line. The frame's fields sit at the
// top level ({type:'hand.event', machine, ev, …}, bridge.js); an older shape
// nested them under `event`.
function readEvent(m, mineRecent, where = '') {
  const e = m && m.event && typeof m.event === 'object' ? m.event : (m || {});
  const kind = e.ev || '?';
  const line = { kind, e, at: Number.isFinite(tsOf(e.at)) ? tsOf(e.at) : null, got: Date.now(), ask: false };
  if (kind === 'stopped') {
    // e.step is hand.exe's phase inside one act (hand.cs currentStep 1-4), not
    // a proof step, so it stays in Details; `where` names the proof step this
    // tab's own run was on, when it knows it.
    line.text = e.by === 'human-touch' ? `Stopped by you: you touched the mouse or keys${where}.`
      : e.by === 'stop-key' ? `Stopped by you with the stop key${where}.`
        : e.by === 'release' ? 'Stopped by Stop.'
          : e.by === 'eof' ? 'Stopped: the bridge lost its line to it.' : `Stopped (${e.by ?? '?'}).`;
  } else if (kind === 'grant') line.text = 'You pressed the grant key.';
  else if (kind === 'grant-wanted') {
    line.waitS = Number.isFinite(e.waitMs) ? Math.round(e.waitMs / 1000) : GRANT_WAIT_S;
    line.ask = true;
    line.text = `Asked for the grant key ${askFor(e.step, e.action)}.`;
  } else if (kind === 'settle') {
    line.ask = true;
    line.text = `Waited for you to keep still (${e.idleMs ?? '?'} of ${e.needMs ?? '?'} ms).`;
  } else if (kind === 'typing') {
    line.ask = true;
    line.text = `Typing — ${e.hint || 'nudge the mouse now'}.`;
  } else if (kind === 'state') line.text = `${e.armed === true ? 'Armed' : e.armed === false ? 'Disarmed' : 'State changed'}${mineRecent ? ' from this tab' : ''}.`;
  else if (kind === 'ready') line.text = 'Started.';   // its integrity level is in Details (Runs at)
  else if (kind === 'exit') line.text = `Its process ended${e.code != null ? ` (code ${e.code})` : ''}. The arm went with it.`;
  else line.text = `Something it reported: ${kind}.`;
  return line;
}

/* ------------------------------------------------------------ the watcher -- */

function mountWatcher(root, subs, shared = {}) {
  // the Board scrolls inside SuperCARL's sidebar there (views/talk.js), inside #view here
  const view = root.closest('[data-wt-scroller]') || document.getElementById('view');
  const stickEl = root.querySelector('#wtStick');
  const bandEl = root.querySelector('#wtBand');
  const presEl = root.querySelector('#wtPresence');
  const stripW = root.querySelector('#wtStripW');
  const heroEl = root.querySelector('#wtHero');
  // The eye (Lenny, 2026-10-08): shut while The Watcher is off, open and
  // looking while it is armed. One node that lives across repaints, so its
  // drift keeps running; the words and buttons repaint in heroBody under it.
  const eyeEl = document.createElement('button');
  eyeEl.className = 'wt-eye'; eyeEl.type = 'button'; eyeEl.setAttribute('aria-label', 'The Watcher’s eye');
  eyeEl.innerHTML = EYE_BIG;
  const heroBody = document.createElement('div');
  heroBody.className = 'wt-hero-body';
  heroEl.replaceChildren(eyeEl, heroBody);
  const eyeOpen = () => !/^(off|cant)$/.test(heroEl.dataset.ap || 'off');
  // It blinks on its own clock, never on a beat (2–7 s apart, a double now and then).
  let blinkT = null; let ubT = null;
  const blinkOnce = () => {
    eyeEl.classList.add('blink');
    setTimeout(() => { eyeEl.classList.remove('blink'); eyeEl.classList.add('ub'); clearTimeout(ubT); ubT = setTimeout(() => eyeEl.classList.remove('ub'), 220); }, 110);
  };
  const blink = () => {
    if (eyeOpen()) { blinkOnce(); if (Math.random() < .22) setTimeout(blinkOnce, 360); }
    blinkT = setTimeout(blink, 2000 + Math.random() * 5000);
  };
  blinkT = setTimeout(blink, 1500);
  // While it is open the pupil follows the pointer anywhere on the page, then drifts again.
  let trackT = null;
  const onMove = (e) => {
    if (!eyeOpen()) return;
    const r = eyeEl.getBoundingClientRect();
    if (!r.width) return;
    const dx = e.clientX - (r.left + r.width / 2); const dy = e.clientY - (r.top + r.height / 2);
    const d = Math.hypot(dx, dy) || 1;
    const k = Math.min(1, d / 260);
    eyeEl.style.setProperty('--ex', `${((dx / d) * 18 * k).toFixed(1)}px`);
    eyeEl.style.setProperty('--ey', `${((dy / d) * 9 * k).toFixed(1)}px`);
    eyeEl.classList.add('track');
    clearTimeout(trackT);
    trackT = setTimeout(() => eyeEl.classList.remove('track'), 2600);
  };
  window.addEventListener('pointermove', onMove, { passive: true });
  // A tap on the shut eye is Arm (the same button, the same gate); on the open eye, a blink.
  eyeEl.onclick = () => {
    if (eyeOpen()) { blinkOnce(); return; }
    const b = heroBody.querySelector('[data-wt=arm]');
    if (b && !b.disabled) b.click();
  };
  subs.push(() => { clearTimeout(blinkT); clearTimeout(ubT); clearTimeout(trackT); window.removeEventListener('pointermove', onMove); });
  const lookEl = root.querySelector('#wtLook');
  const proveEl = root.querySelector('#wtProve');
  const evEl = root.querySelector('#wtEvents');
  const detEl = root.querySelector('#wtDetails');
  const title0 = document.title;
  const openedAt = Date.now();

  let status = null;          // last hand.status reply
  let statusFail = null;      // why hand.status gave no reply
  let mine = null;            // { verb, r, fail, pending, at } — this tab's last arm / disarm / release
  let lastAny = null;         // { verb, r, fail, at } — this tab's last reply of any verb (Details)
  let stopNote = null;        // { cls, text } — the inline line under the hero buttons after Stop
  let locked = null;          // { reason, at } — a reply said status 'locked'
  let exeRefusal = null;      // an arm refused over its process file (missing / stale rebuild failed)
  const running = new Set();  // keys with a call in flight
  const events = [];          // newest first, capped at 40
  let proofRun = null;        // { run, startedAt, events: [] } while this tab's proof call is out
  let grantWanted = null;     // the open ask until a grant, the proof's end or an exit
  let cue = null;             // the latest settle / typing line while a proof runs
  let remoteSince = null;     // when this view first saw a proof running that it did not start
  let statusAskedAt = 0;      // when the hand.status now held in `status` was sent
  let ownEndedAt = 0;         // when this tab's own proof call last ended (reply or not)
  let lostAt = null;          // when the proof request now shown as 'lost' was sent
  let own = null;             // { run, r, fail, pending } — this tab's own proof reply
  let resultSrc = 'none';     // 'own' | 'last' | 'none' — what the result card shows
  let stepsOpen = true;       // the result's step list
  let detOpen = false;        // Details starts closed
  let lookWhich = 'left';     // the segmented control
  const shots = new Map();    // screen n → { r, fail, at }
  let tree = null;            // { n, r, fail } — the front window's contents
  let lastKey = null;         // the drawn state, so the word animates only on a change
  let bandKey = null;
  let tick = null;
  let poll = null;
  let io = null;
  // [{n, left, primary}] plus where they were read: 'arm' (this tab's arm
  // reply, which wins) or 'status' (hand.status's monitors — the last ok arm
  // the bridge saw, so a reload still has the real screens).
  let monitors = null;

  const facts = () => handFacts(status || {});
  // The last good read said it could act (armed, held, or a proof running).
  // A re-read that then fails (a timeout while the bridge is busy, a dropped
  // socket) does not make that untrue, so Stop stays until a read says otherwise.
  let lastLive = false;
  // A proof hand.status says is running — counted only from a read sent after
  // this tab's own run ended, so a read taken mid-run cannot paint the run
  // this tab just got the reply for as still going.
  const otherRunning = () => facts().proofRunning === true && statusAskedAt > ownEndedAt;
  const proofBusy = () => !!proofRun || otherRunning();
  const mineRecent = () => ['arm', 'disarm', 'stop'].some((k) => running.has(k)) || (mine && Date.now() - mine.at < 4000);

  // A touch is a PAUSE, not a disarm (PROTOCOL.md): the Watcher stays armed.
  // "Resume" only acknowledges it here; nothing is sent (no verb exists).
  const ackKey = 'wt-pause-ack';
  const pauseAcked = (at) => { try { return sessionStorage.getItem(ackKey) === String(at); } catch { return false; } };

  // The screens a reply listed (PROTOCOL.md "Coordinates": read live, never
  // hard-code). Before any read the left screen is DISPLAY2 and the main one
  // DISPLAY1, the spec's defaults, said to be defaults.
  const takeMonitors = (r, src) => {
    const list = r && (Array.isArray(r.monitors) ? r.monitors : r.armInfo && Array.isArray(r.armInfo.monitors) ? r.armInfo.monitors : null);
    if (!list || !list.length) return;
    monitors = list.map((m, i) => ({ n: m && Number.isFinite(m.index) ? m.index : i + 1, left: m && Number.isFinite(m.left) ? m.left : null, primary: !!(m && m.primary) }));
    monitors.src = src;
  };
  const leftScreen = () => (monitors ? monitors.reduce((a, b) => (b.left != null && (a.left == null || b.left < a.left) ? b : a)) : { n: 2 });
  const mainScreen = () => (monitors ? monitors.find((m) => m.primary) || monitors[0] : { n: 1 });
  const screenN = (which) => (which === 'left' ? leftScreen().n : mainScreen().n);
  const screenWord = (n) => (n === leftScreen().n && n !== mainScreen().n ? 'Left' : n === mainScreen().n ? 'Main' : `Screen ${n}`);

  /* ---- the state, derived from the wire (never stored) ---- */
  const derive = () => {
    const f = facts();
    if (!status && statusFail) return { key: 'cant', ap: 'cant', word: 'Can\u2019t act.', why: 'read', reason: statusFail };
    if (!status) return { key: 'reading', ap: 'off', word: 'Reading\u2026' };
    if (f.elevated === false) return { key: 'cant', ap: 'cant', word: 'Can\u2019t act.', why: 'elevated', reason: armBlock(f) };
    if (proofBusy() || grantWanted) return { key: grantWanted ? 'ask' : 'working', ap: (grantWanted && !grantWanted.expired) || cue ? 'ask' : 'working', word: 'Working.' };
    if (locked) return { key: 'cant', ap: 'cant', word: 'Can\u2019t act.', why: 'locked', reason: locked.reason };
    // A missing or stale program file is not a refusal: hand.arm builds it
    // first (ensureExe). Only an arm the bridge refused over it is.
    if (exeRefusal) return { key: 'cant', ap: 'cant', word: 'Can\u2019t act.', why: 'exe', reason: exeRefusal };
    const ls = f.lastStop;
    const lpAt = tsOf(f.lastProof && f.lastProof.asOf);
    if (f.armed === true && ls && ls.by === 'human-touch' && tsOf(ls.at) > (Number.isFinite(lpAt) ? lpAt : 0) && !pauseAcked(ls.at)) {
      return { key: 'paused', ap: 'paused', word: 'Paused by you.' };
    }
    if (f.armed === true) return { key: 'armed', ap: 'armed', word: 'Watching.' };
    return { key: 'off', ap: 'off', word: 'Off.' };
  };
  // Something can act, so a Stop is worth showing: it is armed (or held), a
  // proof or an arm is out (this tab's own, even while a re-read fails), the
  // last good read said it could act and the read since failed, or a Stop is
  // in flight. At Off (and while its state is still being read) nothing can
  // act, and no Stop exists on this tab.
  const canAct = (st = derive(), f = facts()) => f.armed === true || !!f.holder
    || ['armed', 'paused', 'working', 'ask'].includes(st.key)
    || proofBusy() || [...running].some((k) => k.startsWith('run:'))
    || (st.key === 'cant' && st.why === 'read' && lastLive)
    || running.has('arm') || running.has('stop') || !!(mine && mine.pending);

  // The newest thing it did, from whichever source is newest.
  const lastAction = () => {
    const f = facts();
    const c = [];
    const lp = f.lastProof;
    if (lp && typeof lp === 'object' && Number.isFinite(tsOf(lp.asOf))) c.push({ at: tsOf(lp.asOf), kind: 'proof', lp });
    if (f.lastStop && Number.isFinite(tsOf(f.lastStop.at))) c.push({ at: tsOf(f.lastStop.at), kind: 'stop', s: f.lastStop });
    if (f.lastExit && Number.isFinite(tsOf(f.lastExit.at))) c.push({ at: tsOf(f.lastExit.at), kind: 'exit', x: f.lastExit });
    if (mine) c.push({ at: mine.at, kind: 'mine', m: mine });
    if (lastAny && /^hand\.(screenshot|tree)$/.test(lastAny.verb)) c.push({ at: lastAny.at, kind: 'look', l: lastAny });
    if (events[0]) c.push({ at: events[0].at ?? events[0].got, kind: 'event', e: events[0] });
    return c.sort((a, b) => b.at - a.at)[0] || null;
  };
  const proofSummary = (r, run0) => {
    const run = RUNS[r.run || run0] || null;
    const steps = Array.isArray(r.steps) ? r.steps : [];
    const okN = steps.filter((s) => s && s.ok === true).length;
    const total = run ? run.steps.length : '?';
    const clean = r.ok === true && (r.status || 'done') === 'done';
    const fs = r.failedStep;
    const pos = fs && run ? run.steps.indexOf(Number(fs.n)) + 1 : 0;
    const nm = fs ? STEP_NAME[fs.n] || deHand(fs.name) : null;
    const fstep = fs ? steps.find((s) => s && Number(s.n) === Number(fs.n)) || null : null;
    const ended = fs ? endedWord((fstep && fstep.status) || r.status) : null;
    return { run, okN, total, clean, fs, fstep, pos, nm, ended, label: run ? run.label : `The ${deHand(r.run || run0 || '?')} run` };
  };
  const actionSentence = (a) => {
    if (!a) return null;
    if (a.kind === 'proof') {
      const p = proofSummary(a.lp);
      const tail = p.fs ? `; step ${p.pos || '?'}, ${p.nm}, ${p.ended}` : '';
      return { text: `Finished the ${p.label.toLowerCase()}. ${p.okN} of ${p.total} steps passed${tail}.`, warn: !p.clean, link: true, steps: p.total };
    }
    if (a.kind === 'stop') {
      const s = a.s;
      // s.step is the act's own phase (Details), not a proof step.
      return { text: s.by === 'human-touch' ? 'Stopped by you: you touched the mouse or keys.'
        : s.by === 'stop-key' ? 'Stopped by you with the stop key.'
          : s.by === 'release' ? 'Stopped by Stop.' : s.by === 'eof' ? 'Stopped: the bridge lost its line to it.' : `Stopped (${s.by ?? '?'}).` };
    }
    if (a.kind === 'exit') return { text: `Its process ended${a.x.code != null ? ` (code ${a.x.code})` : ''}. The arm went with it.`, warn: a.x.code !== 0 };
    if (a.kind === 'mine') {
      const { verb, r, fail, pending } = a.m;
      const w = verbWord(verb);
      // Stop's reply (its note, a partial reason, a refusal) is said once, in
      // the timed line under the buttons (stopNote); this line only names it.
      if (fail) return { text: pending ? `No reply to ${w} yet. ${STILL_RUNNING[verb] || ''}` : verb === 'hand.release' ? 'You pressed Stop on this tab; no reply came back.' : `${w}: ${say(fail)}`, warn: true, lost: pending };
      const ok = r && r.ok === true;
      const note = r && r.note ? ` ${cap1(deHand(r.note))}.` : '';
      if (verb === 'hand.arm') return ok ? { text: 'You armed it from this tab.' } : { text: `Arming was refused: ${say(r && r.reason)}`, warn: true };
      if (verb === 'hand.disarm') return ok ? { text: `You disarmed it from this tab.${note}` } : { text: `Disarm was refused: ${say(r && r.reason)}`, warn: true };
      return { text: 'You pressed Stop on this tab.', warn: !ok || (r && r.status === 'partial') };
    }
    if (a.kind === 'look') {
      const { verb, r, fail, n } = a.l;
      const scr = `the ${screenWord(n).toLowerCase()} screen`;
      const what = verb === 'hand.tree' ? 'read the window in front' : `take a picture of ${scr}`;
      if (fail) return { text: `Tried to ${what}; no reply: ${deHand(fail)}`, warn: true };
      if (r && r.ok === true) return { text: verb === 'hand.tree' ? 'Read the window in front.' : `Took a picture of ${scr}.` };
      if (r && r.file) return { text: `Took a picture of ${scr} (loaded from the PC’s copy).` };
      return { text: `Tried to ${what}; it was refused.`, warn: true };
    }
    return { text: a.e.text, warn: a.e.ask };
  };
  const cap1 = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1).replace(/[.\s]+$/, '');

  /* ---- hero ---- */
  const stopBtn = (weight) => `<button class="wt-btn wt-stop ${weight}" data-wt="stop"><span class="wt-sq"></span>Stop</button>`;
  const stopWeight = (st) => (st.key === 'working' || st.key === 'ask' ? 'hot' : st.key === 'off' || st.key === 'paused' || st.key === 'reading' ? 'quiet' : '');

  const subLine = (st, f) => {
    if (st.key === 'reading') return 'Reading its state from the PC.';
    if (st.key === 'off') return WATCHER_OFF;
    if (st.key === 'armed') {
      // monitorsAsOf is written on every ok arm (lib/hand.js armInner); the
      // exe's own start (ready.at) stands in when it is missing.
      const at = Number.isFinite(tsOf(f.monitorsAsOf)) ? f.monitorsAsOf : f.ready && f.ready.at;
      return `${Number.isFinite(tsOf(at)) ? `Armed since ${clockHm(at)}.` : 'Armed.'} Nothing to do right now.`;
    }
    if (st.key === 'working' || st.key === 'ask') {
      if (proofRun) return `Running the ${RUNS[proofRun.run].label.toLowerCase()}. Started ${clock(proofRun.startedAt)}.`;
      return `A proof is running that this page didn\u2019t start (another tab, or before a reload). Seen since ${clock(remoteSince || Date.now())}; its result shows here when it ends.`;
    }
    if (st.key === 'paused') {
      const s = f.lastStop || {};
      return `You touched the mouse or keys${Number.isFinite(tsOf(s.at)) ? ` at ${clockHm(s.at)}` : ''}, so it let go at once. It is still armed.`;
    }
    if (st.why === 'elevated') return 'Mothership on this PC isn\u2019t running as administrator, so The Watcher can\u2019t arm. Restart it as administrator from the Machine tab.';
    // One past reply, said in the past tense with its time: hand.status
    // carries no lock field, so nothing here can say the PC is locked NOW.
    if (st.why === 'locked') return `At ${clockHm(locked.at)} Windows refused: your PC was locked. Unlock it, then take a new picture to check.`;
    if (st.why === 'exe') return 'Arming was refused over its program file. Arm tries to build it again (up to 3 minutes).';
    return 'It couldn\u2019t read its state from the bridge.';
  };

  // The bridge's words, in the refusal box: verbatim when they carry no
  // "hand"; otherwise with that noun swapped and the exact words in Details.
  const refusalBox = (reason, windows) => {
    if (!reason) return '';
    const b = busyWords(reason);
    if (b) return `<div class="wt-refusal"><div class="wt-when">Busy \u2014 the bridge\u2019s exact words are in Details</div><p>${esc(b)}</p></div>`;
    const changed = reworded(reason);
    const head = changed ? 'In plain words (the exact words are in Details)' : windows ? 'Windows said, word for word' : 'Its exact words';
    return `<div class="wt-refusal"><div class="wt-when">${esc(head)}</div><q>${esc(deHand(reason))}</q></div>`;
  };

  /* ---- leftovers: earlier Watcher tabs still open ---- */
  let leftNote = null;        // { ok, text } | { reason } — the last Close it reply, said under the list
  // "1:17 PM" today, "Oct 6, 1:17 PM" otherwise (lib/hand.js whenWords).
  const dayHm = (ts) => {
    const t = tsOf(ts);
    if (!Number.isFinite(t)) return null;
    const d = new Date(t);
    return d.toDateString() === new Date().toDateString() ? clockHm(t) : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${clockHm(t)}`;
  };
  // One leftover in plain words. hand.status's ledger rows carry lastSeen
  // {where, dirty}; a scan's rows (arm / proof cleanup) carry where, dirty and
  // closable themselves. The ledger rows have no closable, so a row last seen
  // in The Watcher's own Notepad with nothing typed is offered Close it:
  // hand.closeLeftover re-proves every check (ledger, disk, a fresh scan, the
  // exe's five) and its refusal is shown word for word.
  const leftWords = (l) => {
    const ls = l.lastSeen && typeof l.lastSeen === 'object' ? l.lastSeen : null;
    const where = l.where || (ls ? ls.where : null);
    const dirty = typeof l.dirty === 'boolean' ? l.dirty : ls ? ls.dirty === true : false;
    const closable = typeof l.closable === 'boolean' ? l.closable : !!ls && ls.where === 'same-process' && ls.dirty === false;
    const at = dayHm(l.openedAt);
    const from = `A tab from the ${at ? `${at} ` : ''}${RUNS[l.run] ? RUNS[l.run].label.toLowerCase() : 'proof'}`;
    if (where === 'unrecorded') return { dirty, closable: false, text: 'A Notepad tab is open on an old proof file The Watcher has no record of opening. It won\u2019t touch it; close it yourself.' };
    const dirtyTail = ' with text that isn\u2019t saved \u2014 close it yourself and choose Don\u2019t save.';
    if (where === 'same-process' || where === 'this-run') {
      const head = `${from} is still open in The Watcher\u2019s own Notepad window`;
      if (dirty) return { dirty, closable: false, text: head + dirtyTail };
      if (closable) return { dirty, closable, text: `${head}. Nothing was typed in it.` };
      if (l.fileChanged) return { dirty, closable, text: `${head}, but its file changed since The Watcher saved it, so it leaves it \u2014 close it yourself.` };
      return { dirty, closable, text: `${head} \u2014 close it yourself; there\u2019s no save prompt.` };
    }
    if (where === 'elsewhere') {
      const head = `${from} is open in a Notepad window The Watcher can\u2019t prove it opened, so it won\u2019t touch it`;
      return { dirty, closable: false, text: dirty ? `${head}. Close it yourself and choose Don\u2019t save.` : `${head} \u2014 close it yourself; there\u2019s no save prompt.` };
    }
    // Never scanned since it opened (state 'opening', or no arm since): what the record says, no more.
    return { dirty, closable: false, text: `${from} may still be open in Notepad; The Watcher hasn\u2019t looked since. Arming it checks.` };
  };
  const leftHtml = (f) => {
    const rows = Array.isArray(f.leftovers) ? f.leftovers.filter((l) => l && typeof l === 'object' && typeof l.tabName === 'string' && l.tabName) : [];
    if (!rows.length && !leftNote && !f.leftoversError) return '';
    const off = proofBusy();
    // Close it needs The Watcher armed (the bridge's holderGate refuses "not
    // armed"): while Off it is shown disabled, with "Arm it first" under the list.
    const unarmed = f.armed !== true;
    let anyClosable = false;
    const items = rows.map((l) => {
      const w = leftWords(l);
      const key = `close:${l.tabName}`;
      if (w.closable) anyClosable = true;
      const btn = w.closable ? `<button class="wt-btn sm ghost" data-wt="${esc(key)}"${running.has(key) || off || unarmed ? ' disabled' : ''}${unarmed ? ' title="Arm it first"' : ''}>${running.has(key) ? 'Closing\u2026' : 'Close it'}</button>` : '';
      return `<li class="wt-left-row${w.dirty ? ' dirty' : ''}"><p>${esc(w.text)}</p>${btn}</li>`;
    }).join('');
    let note = '';
    if (leftNote && leftNote.ok) note = `<p class="wt-left-done">${esc(leftNote.text)}</p>`;
    else if (leftNote && leftNote.reason) {
      note = refusalBox(leftNote.reason) + (leftNote.reason === 'not armed' ? '<p class="wt-left-hint">It closes a tab only while armed from this page. Arm it, then tap Close it again.</p>' : '');
    } else if (leftNote) note = `<p class="wt-left-hint wt-amb">${esc(leftNote.text)}</p>`;
    return `<div class="wt-left" id="wtLeft"><div class="wt-when">Leftovers</div>
      ${rows.length ? `<ul class="wt-left-list">${items}</ul>` : '<p class="wt-left-none">Its record shows no tab of its own left open.</p>'}
      ${anyClosable && unarmed ? '<p class="wt-left-hint wt-left-arm">Arm it first, then Close it works.</p>' : ''}
      ${f.leftoversError ? `<p class="wt-left-hint wt-amb">${esc(deHand(f.leftoversError))}</p>` : ''}${note}</div>`;
  };

  const keysHint = (f, st) => {
    if (f.stopKey) {
      return st.key === 'off' || st.key === 'reading'
        ? `<div class="wt-keys"><span>Once armed,</span>${kc(f.stopKey)}<span>on the PC stops it.</span></div>`
        : `<div class="wt-keys">${kc(f.stopKey)}<span>on the PC stops it too.</span></div>`;
    }
    if (f.keysUnreadable) return '<div class="wt-keys wt-amb">The stop key on the PC is unknown: policy.json is unreadable. Stop here always works.</div>';
    return status ? '<div class="wt-keys">The stop key wasn\u2019t in the reply. Stop here always works.</div>' : '';
  };

  const doingNow = () => {
    const run = proofRun && RUNS[proofRun.run];
    if (!run) return '';
    // The step the bridge last named (grant-wanted / settle / typing carry it).
    const lastStepEv = proofRun.events.find((e) => e.e && e.e.step != null && ASKING.has(e.kind));
    const cur = lastStepEv ? Number(lastStepEv.e.step) : null;
    const ci = cur != null ? run.steps.indexOf(cur) : -1;
    const rows = run.steps.map((n, i) => {
      let s = 'todo'; let line = '';
      if (ci >= 0 && i < ci) s = 'past';
      if (i === ci) {
        if (grantWanted && grantWanted.expired) { s = 'fail'; line = `Not allowed in time, so it didn’t act. ${notSent(grantWanted.e.action)}`; }
        else if (grantWanted) { s = 'wait'; line = `Waiting for you to press ${spoken(facts().grantKey || 'the grant key')} on the PC.`; }
        else if (cue && cue.kind === 'settle') { s = 'run'; line = `Keep still: ${cue.e.idleMs ?? '?'} of ${cue.e.needMs ?? '?'} ms so far.`; }
        else if (cue && cue.kind === 'typing') { s = 'run'; line = `Typing \u2014 ${cue.e.hint || 'nudge the mouse now'}.`; }
        else s = 'run';
      }
      const mark = s === 'wait' ? ICON.wait : s === 'fail' ? ICON.fail : '';
      const side = s === 'wait' ? '<span class="wt-s-time" data-left></span>' : '';
      return `<li class="wt-step" data-s="${s}"><span class="wt-mark">${mark}</span>
        <div><div class="wt-s-name"><span class="n">${i + 1}</span>${esc(STEP_NAME[n] || `Step ${n}`)}</div>${line ? `<div class="wt-s-line">${esc(line)}</div>` : ''}</div>
        <div class="wt-s-side">${side}</div></li>`;
    }).join('');
    return `<div class="wt-last"><div class="wt-when">Doing now${ci < 0 ? ' \u2014 each step\u2019s result arrives with the reply' : ''}</div><ol class="wt-steps">${rows}</ol></div>`;
  };

  const drawHero = () => {
    if (!heroEl.isConnected) return;
    const f = facts();
    const st = derive();
    const can = canAct(st, f);
    // The word changes with motion only on a real change: never on the first
    // paint, and not on the Reading… -> first state swap right after mount.
    const animate = lastKey != null && lastKey !== 'reading' && st.key !== lastKey;
    lastKey = st.key;
    heroEl.dataset.ap = st.ap;
    const block = armBlock(f);
    const acts = [];
    // One Arm on the whole tab: here, and only while it is off (or an arm was refused).
    if (st.key === 'off' || st.why === 'exe' || (st.why === 'elevated' && f.armed !== true)) {
      acts.push(`<button class="wt-btn primary" data-wt="arm"${block || running.has('arm') ? ' disabled' : ''}>${running.has('arm') ? 'Arming…' : 'Arm The Watcher'}</button>`);
    }
    if (st.key === 'paused') acts.push('<button class="wt-btn primary" data-wt="resume" title="Clears this notice here; nothing is sent">Resume watching</button>');
    if (f.armed === true || f.holder) acts.push(`<button class="wt-btn ghost" data-wt="disarm"${running.has('disarm') ? ' disabled' : ''}>${running.has('disarm') ? 'Disarming…' : 'Disarm'}</button>`);
    if (can) acts.push(stopBtn(stopWeight(st)));
    const note = stopNote ? `<p class="wt-note ${stopNote.cls}" id="wtNote" aria-live="polite">${esc(stopNote.text)}</p>` : '<p class="wt-note" id="wtNote" aria-live="polite"></p>';
    // hand.status's exe fields: Arm builds a missing or stale program file first.
    const build = st.key === 'off' && (f.exePresent === false || f.exeStale === true) ? '<p class="wt-note">The first arm after an update can take up to 3 minutes while it gets ready.</p>' : '';
    const controls = `<div class="wt-actions" id="wtHeroActions">${acts.join('')}</div>${can ? keysHint(f, st) : ''}${build}${note}`;
    let last = '';
    if (st.key === 'working' || st.key === 'ask') last = doingNow();
    else if (can || st.key === 'cant') {
      // Armed: the last thing it did, in one line. Refused: what was refused, and why below it.
      const a = lastAction();
      const s = actionSentence(a);
      // The refusal box below carries the reason; the sentence does not repeat it.
      if (s && st.key === 'cant' && st.reason) s.text = s.text.replace(`: ${say(st.reason)}`, '.');
      if (s) {
        last = `<div class="wt-last"><div class="wt-when">${whenHtml(a.at)}</div>
          <p class="wt-what${s.warn ? ' warn' : ''}${s.lost ? ' lost' : ''}">${esc(s.text)}</p>
          ${s.link ? `<button class="wt-link" data-wt="see">See the ${esc(s.steps)} steps</button>` : ''}</div>`;
      }
      if (st.key === 'cant') last += refusalBox(st.reason, st.why === 'locked');
    }
    const working = st.key === 'working' || st.key === 'ask';
    heroBody.innerHTML = `
      <div class="wt-hero-top">${EYE_SMALL}<h2 class="wt-name">The Watcher</h2><span class="wt-state${animate ? ' wt-enter' : ''}">${esc(st.word)}</span></div>
      <p class="wt-sub${animate ? ' wt-enter' : ''}">${esc(subLine(st, f))}</p>
      ${working ? controls + last : last + controls}${leftHtml(f)}`;
    heroEl.querySelectorAll('[data-wt]').forEach((b) => { b.onclick = () => tap(b.dataset.wt); });
    observe();
    paintLeft();
  };

  /* ---- presence strip (desk): the state word + Stop, once The Watcher's Stop is out of view ---- */
  const drawPresence = () => {
    const st = derive();
    const f = facts();
    const can = canAct(st, f);
    stickEl.classList.toggle('can', can);
    presEl.dataset.ap = st.ap;
    if (!can) { if (presEl.innerHTML) presEl.innerHTML = ''; return; }
    presEl.innerHTML = `<span class="wt-p-dot"></span><span class="wt-p-state">${esc(st.word.replace(/\.$/, ''))}${st.why === 'locked' ? ': PC was locked' : ''}</span>
      ${f.stopKey ? `<span class="wt-keys">${kc(f.stopKey)}</span>` : ''}${stopBtn(stopWeight(st))}`;
    presEl.querySelector('[data-wt=stop]').onclick = () => tap('stop');
  };
  /* ---- the strip (phone): its eye and word always; its Stop only while it can act ---- */
  // The desk's chip in the house head carries the same word, and the same Stop.
  const wchip = root.querySelector('#wtWchip');
  const syncStop = (host, weight, can) => {
    let b = host.querySelector('[data-wt=stop]');
    if (!can) { if (b) b.remove(); return; }
    if (!b) {
      host.insertAdjacentHTML('beforeend', stopBtn(weight));
      b = host.querySelector('[data-wt=stop]');
      b.onclick = () => tap('stop');
    }
    const cls = `wt-btn wt-stop ${weight}`.trim();
    if (b.className !== cls) b.className = cls;
  };
  const drawStrip = () => {
    const st = derive();
    const can = canAct(st);
    for (const host of [stripW, wchip]) {
      if (!host) continue;
      host.dataset.ap = st.ap;
      const w = host.querySelector('.st');
      if (w.textContent !== st.word) w.textContent = st.word;
      syncStop(host, stopWeight(st), can);
    }
  };
  // A tap on The Watcher's eye and word (the strip, or the desk's chip) goes to its section.
  const toSection = () => heroEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (stripW) stripW.querySelector('[data-wgo]').onclick = toSection;
  if (wchip) wchip.querySelector('[data-wc-go]').onclick = toSection;
  // "away" = no Stop of The Watcher's in view: neither the hero's nor (on a
  // desk) the chip's in the house head. Only then does the presence strip show.
  const seen = new Map();
  function observe() {
    if (io) io.disconnect();
    seen.clear();
    const targets = [heroEl.querySelector('#wtHeroActions'), wchip].filter(Boolean);
    if (!('IntersectionObserver' in window) || !targets.length) return;
    io = new IntersectionObserver((ens) => {
      for (const en of ens) seen.set(en.target, en.isIntersecting && en.boundingClientRect.width > 0);
      const away = ![...seen.values()].some(Boolean);
      stickEl.classList.toggle('away', away);
      presEl.setAttribute('aria-hidden', String(!away));
    }, { root: view || null, rootMargin: '-56px 0px 0px 0px' });
    targets.forEach((x) => io.observe(x));
  }

  /* ---- the grant band: the one loud thing, sticky, never needs a scroll ---- */
  const leftS = () => (grantWanted ? grantWanted.waitS - Math.floor((Date.now() - grantWanted.got) / 1000) : 0);
  const paintLeft = () => {
    const el = heroEl.querySelector('[data-left]');
    if (el) el.textContent = grantWanted && leftS() > 0 ? `${leftS()} s left` : '';
  };
  const drawBand = () => {
    const f = facts();
    const key = grantWanted ? `g${grantWanted.got}${grantWanted.expired ? 'x' : ''}` : cue ? `c${cue.got}` : null;
    stickEl.classList.toggle('asking', !!key);
    if (key === bandKey) return;
    bandKey = key;
    if (!key) {
      bandEl.hidden = true; bandEl.innerHTML = ''; bandEl.className = 'wt-band';
      document.title = title0;
      return;
    }
    bandEl.hidden = false;
    const stop = `<button class="wt-btn wt-stop" data-wt="stop"><span class="wt-sq"></span>Stop</button>`;
    if (grantWanted && grantWanted.expired) {
      bandEl.className = 'wt-band expired';
      bandEl.innerHTML = `<div class="wt-band-in"><div><div class="wt-ask">Time ran out. ${esc(notSent(grantWanted.e.action))}</div>
        <p class="wt-ask-what">Nobody pressed ${esc(spoken(f.grantKey || 'the grant key'))} within ${esc(grantWanted.waitS)} seconds (${esc(clock(grantWanted.got + grantWanted.waitS * 1000))}). The step reports it when the proof answers.</p></div>
        <div class="wt-band-side">${stop}</div></div>`;
      document.title = title0;
    } else if (grantWanted) {
      const g = grantWanted;
      bandEl.className = 'wt-band';
      bandEl.innerHTML = `<div class="wt-band-in">
          <div><div class="wt-ask">Press ${f.grantKey ? kc(f.grantKey) : '<span>the grant key</span>'} on the PC</div>
          <p class="wt-ask-what">${esc(askFor(g.e.step, g.e.action))}${proofRun ? `, for the ${esc(RUNS[proofRun.run].label.toLowerCase())}` : ''}. ${esc(unlessPressed(g.e.action))}</p></div>
          <div class="wt-band-side"><div class="wt-count" aria-label="seconds left"><span data-count>${esc(Math.max(0, leftS()))}</span><small>seconds left</small></div>${stop}</div>
        </div><div class="wt-bar"><i data-bar></i></div>`;
      try { if (navigator.vibrate) navigator.vibrate([60, 40, 60]); } catch { /* not every browser lets a page vibrate */ }
    } else {
      // Settle and typing ask something of Lenny's hands too: keep still, then nudge.
      bandEl.className = 'wt-band cue';
      const typing = cue.kind === 'typing';
      bandEl.innerHTML = `<div class="wt-band-in"><div>
          <div class="wt-ask">${typing ? esc(`Typing \u2014 ${cue.e.hint || 'nudge the mouse now'}`) : 'Keep still'}</div>
          <p class="wt-ask-what">${typing ? 'It is typing its long line. A nudge should make it let go at once.'
            : `It waits for your mouse and keyboard to be still before it types: ${esc(cue.e.idleMs ?? '?')} of ${esc(cue.e.needMs ?? '?')} ms so far.`}</p></div>
          <div class="wt-band-side">${stop}</div></div>`;
      document.title = title0;
    }
    bandEl.querySelectorAll('[data-wt=stop]').forEach((b) => { b.onclick = () => tap('stop'); });
    tickBand();
  };
  // One clock for the band's seconds, the drain bar, the waiting step's
  // "N s left" and the tab title; counted from receipt, never mixing clocks.
  let lastLeft = null;
  const tickBand = () => {
    if (!grantWanted || grantWanted.expired) return;
    const left = leftS();
    const c = bandEl.querySelector('[data-count]');
    const bar = bandEl.querySelector('[data-bar]');
    if (c && left !== lastLeft) {
      c.textContent = Math.max(0, left);
      if (left <= 5 && left > 0) { bandEl.classList.add('urgent'); bandEl.classList.remove('tick'); void bandEl.offsetWidth; bandEl.classList.add('tick'); }
      document.title = left > 0 ? `Press ${spoken(facts().grantKey || 'the grant key')}, ${left} s` : title0;
    }
    lastLeft = left;
    if (bar) bar.style.transform = `scaleX(${Math.max(0, Math.min(1, (grantWanted.waitS * 1000 - (Date.now() - grantWanted.got)) / (grantWanted.waitS * 1000)))})`;
    paintLeft();
    if (left <= 0) { grantWanted.expired = true; drawBand(); drawHero(); }
  };

  /* ---- look ---- */
  const drawLook = () => {
    if (!lookEl.isConnected) return;
    const f = facts();
    const n = screenN(lookWhich);
    const one = monitors && leftScreen().n === mainScreen().n;
    const s = shots.get(n);
    const r = s && s.r;
    // Pictures only while armed. Off, there is nothing to look with, and the
    // tab's one Arm is in the section above.
    if (f.armed !== true) { if (!lookEl.hidden) { lookEl.hidden = true; lookEl.innerHTML = ''; } return; }
    lookEl.hidden = false;
    const dims = r && r.width && r.height ? `Pictures are ${r.width} × ${r.height}` : 'Pick a screen';
    const head = `<div class="wt-block-h"><h2 class="wt-title">Look</h2><span class="wt-meta">${esc(dims)}</span></div>`;
    const seg = one ? '' : `<div class="wt-seg" role="group" aria-label="Which screen">
        <button aria-pressed="${lookWhich === 'left'}" data-screen="left">Left screen</button>
        <button aria-pressed="${lookWhich === 'main'}" data-screen="main">Main screen</button></div>`;
    const snap = `<button class="wt-btn sm" data-wt="snap"${running.has('snap') ? ' disabled' : ''}>${running.has('snap') ? 'Taking it\u2026' : 'Take a new picture'}</button>`;
    const defaults = !monitors ? '<p class="wt-lead">The screens are the usual two until it\u2019s armed and reads the real ones.</p>' : '';
    let body = '';
    if (!s) body = '<div class="wt-empty">No picture of this screen yet. Take one.</div>';
    else if (s.fail) body = `<p class="wt-lead wt-amb">${esc(say(s.fail))}</p>`;
    else body = pictureHtml(n, r);
    lookEl.innerHTML = `${head}<div class="wt-look-ctl">${seg}${snap}</div>${defaults}${body}${windowsHtml(n, r)}`;
    lookEl.querySelectorAll('[data-screen]').forEach((b) => { b.onclick = () => { lookWhich = b.dataset.screen; tree = null; drawLook(); }; });
    lookEl.querySelectorAll('[data-wt]').forEach((b) => { b.onclick = () => tap(b.dataset.wt); });
    lookEl.querySelectorAll('[data-lb]').forEach((b) => { b.onclick = () => openLightbox(b.dataset.lb, b.dataset.cap); });
    bindShotFallback(lookEl);
  };
  const fgSentence = (n, fg) => {
    if (!fg || (!fg.exe && !fg.title)) return 'The reply didn\u2019t name the window in front.';
    const app = appName(fg.exe);
    if (fg.monitor === n) return `${app} was in front: ${plainTitle(fg.title)}.`;
    if (fg.monitor != null) return `The window in front is on the ${screenWord(fg.monitor).toLowerCase()} screen: ${app}, ${plainTitle(fg.title)}.`;
    return `${app} is the window in front; the reply didn\u2019t say which screen it\u2019s on.`;
  };
  const pictureHtml = (n, r) => {
    const word = `${screenWord(n)} screen`;
    if (r && r.ok === true) {
      const src = shotSrc(r);
      const cap = `${word}, ${clock(r.asOf)}. ${fgSentence(n, r.foreground)}`;
      return src ? `<figure class="wt-shot"><button class="wt-shot-btn" data-lb="${esc(src)}" data-cap="${esc(cap)}" aria-label="Open picture full size"><img alt="${esc(word)}" src="${esc(src)}"></button>
        <figcaption><b>${esc(word)}, ${whenHtml(r.asOf)}.</b> ${esc(fgSentence(n, r.foreground))}</figcaption></figure>`
        : `<p class="wt-lead wt-amb">The reply carried no picture.</p>`;
    }
    // A shot too large for the relay is refused but still names its file
    // ({file, fileId, bytes}); the machine file route serves it.
    if (r && r.file) {
      const src = shotSrc({ file: r.file });
      const cap = `${word}, ${clock(r.asOf)}. Too big to send over the link, so it came from the PC\u2019s copy${Number.isFinite(r.bytes) ? ` (${fmtBytes(r.bytes)})` : ''}.`;
      return `<figure class="wt-shot"><button class="wt-shot-btn" data-lb="${esc(src)}" data-cap="${esc(cap)}" aria-label="Open picture full size"><img data-shot="1" alt="${esc(word)}" src="${esc(src)}"></button>
        <figcaption><b>${esc(word)}, ${whenHtml(r.asOf)}.</b> Too big to send over the link, so it came from the PC\u2019s copy${Number.isFinite(r.bytes) ? ` (${esc(fmtBytes(r.bytes))})` : ''}.</figcaption></figure>`;
    }
    if (r && r.status === 'locked') return refusalBox(r.reason || 'locked', true);
    if (r && r.reason === 'not armed') return '<p class="wt-lead wt-amb">It\u2019s not armed, so it can\u2019t take a picture. Arm it first.</p>';
    return refusalBox((r && r.reason) || '(the bridge sent no reason)', false);
  };
  // "What's on my left screen": the window in front, from the picture's own
  // reply. Windows names one front window for the whole desktop, so it is
  // "in front" here only when the reply places it on this screen. Its
  // contents come from hand.tree on that window's hwnd.
  const windowsHtml = (n, r) => {
    if (!r || r.ok !== true || !r.foreground) return '';
    const fg = r.foreground;
    const app = appName(fg.exe);
    const here = fg.monitor === n;
    const row = `<li><span class="wt-ic">${esc(app.charAt(0).toUpperCase())}</span><span class="wt-win-t"><span>${esc(plainTitle(fg.title))}</span><span class="wt-win-a">${esc(app)}</span></span>
      <span class="wt-front${here ? '' : ' other'}">${here ? 'In front' : fg.monitor != null ? `In front, ${screenWord(fg.monitor).toLowerCase()} screen` : 'In front'}</span></li>`;
    let inside = '';
    if (tree && tree.n === n) {
      if (tree.fail) inside = `<p class="wt-lead wt-amb">${esc(say(tree.fail))}</p>`;
      else if (tree.r && tree.r.ok === true) {
        const nodes = Array.isArray(tree.r.nodes) ? tree.r.nodes : [];
        inside = `<p class="wt-meta" style="margin-top:12px">Inside it, read ${esc(clock(tree.r.asOf))}: ${esc(nodes.length)} control${nodes.length === 1 ? '' : 's'}${tree.r.truncated ? ' (cut short)' : ''}</p>
          <ul class="wt-ctl-list">${nodes.map((x) => `<li>${x.name ? esc(plainTitle(x.name)) : '<span>(no name)</span>'} <span>\u00b7 ${esc(String(x.type || '?').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase())}${x.focused ? ' \u00b7 has the cursor' : ''}${x.isPassword ? ' \u00b7 password field' : ''}${x.enabled === false ? ' \u00b7 off' : ''}</span></li>`).join('')}</ul>`;
      } else if (tree.r) inside = refusalBox(tree.r.reason || '(the bridge sent no reason)', tree.r.status === 'locked');
    }
    return `<p class="wt-wins-h">On the ${esc(screenWord(n).toLowerCase())} screen now</p>
      <p class="wt-meta">Read ${esc(clock(r.asOf))}. It can read only the window in front for now.</p>
      <ul class="wt-wins">${row}</ul>
      <div style="margin-top:8px"><button class="wt-btn sm ghost" data-wt="tree"${running.has('tree') ? ' disabled' : ''}>${running.has('tree') ? 'Reading\u2026' : 'What\u2019s in it'}</button></div>${inside}`;
  };

  /* ---- prove ---- */
  const drawProve = () => {
    if (!proveEl.isConnected) return;
    const f = facts();
    const block = armBlock(f);
    const busy = proofBusy();
    const lp = f.lastProof;
    const meta = lp && lp.asOf ? `Last run ${whenHtml(lp.asOf)}` : status ? 'No run since the bridge started' : '';
    // Two gates only: the bridge not elevated, or a proof already running.
    // The Watcher being off is not one — every run arms itself in step 0.
    const lead = block ? `<p class="wt-lead wt-amb">Runs are off: the bridge said \u201c${esc(block)}\u201d.</p>`
      : busy ? '<p class="wt-lead">A proof is running. The others wait for it to end; Stop ends it.</p>'
        : '<p class="wt-lead">Pick one. Each says what your hands do. Each run arms it first if it\u2019s off.</p>';
    const rows = Object.entries(RUNS).map(([k, r]) => `<div class="wt-run"><span class="wt-run-name">${esc(r.label)}<span>${r.steps.length} steps</span></span>
      <span class="wt-run-how">${esc(r.how)}</span><button class="wt-btn sm" data-wt="run:${k}"${block || busy ? ' disabled' : ''}>${proofRun && proofRun.run === k ? 'Running\u2026' : 'Run'}</button></div>`).join('');
    proveEl.innerHTML = `<div class="wt-block-h"><h2 class="wt-title">Prove it works</h2><span class="wt-meta">${meta}</span></div>${lead}<div class="wt-runs">${rows}</div>${resultHtml()}`;
    proveEl.querySelectorAll('[data-wt]').forEach((b) => { b.onclick = () => tap(b.dataset.wt); });
    proveEl.querySelectorAll('[data-lb]').forEach((b) => { b.onclick = () => openLightbox(b.dataset.lb, b.dataset.cap); });
    const tg = proveEl.querySelector('[data-wt-toggle]');
    if (tg) tg.onclick = () => { stepsOpen = !stepsOpen; drawProve(); };
    bindShotFallback(proveEl);
  };
  const resultHtml = () => {
    const f = facts();
    // This tab's own reply first; a lost one keeps its amber card until
    // hand.status brings a lastProof that ended after that request was sent.
    const lp = f.lastProof;
    const lostHolds = own && own.pending && lostAt != null && !(lp && tsOf(lp.asOf) > lostAt);
    if (own && (own.r || own.fail) && (resultSrc === 'own' || lostHolds)) {
      if (!own.r) {
        const run = RUNS[own.run];
        return `<div class="wt-result" id="wtResult"><div class="wt-res-h"><span class="wt-res-title">${esc(run.label)}</span><span class="wt-score">no reply ${own.pending ? 'yet' : ''}</span></div>
          <p class="${own.pending ? 'wt-res-lost' : 'wt-res-fail'}">${esc(deHand(own.fail))}</p></div>`;
      }
      return proofCard(own.r, own.run);
    }
    if (lp && typeof lp === 'object') return proofCard(lp);
    return '';
  };
  const proofCard = (r, run0) => {
    const p = proofSummary(r, run0);
    const steps = Array.isArray(r.steps) ? r.steps : [];
    const n = steps.length;
    const st = r.status || (r.ok ? 'done' : 'error');
    const pill = p.clean ? 'pass' : st === 'error' ? 'err' : '';
    // The run started ms before asOf; a step's time is approximate from the sum.
    const end = tsOf(r.asOf);
    const start = Number.isFinite(end) && Number.isFinite(r.ms) ? end - r.ms : NaN;
    let acc = 0;
    const rowHtml = (s, i) => {
      acc += Number.isFinite(s.ms) ? s.ms : 0;
      const pos = p.run ? p.run.steps.indexOf(Number(s.n)) + 1 || i + 1 : i + 1;
      const name = STEP_NAME[s.n] || deHand(s.name || `Step ${s.n}`);
      const mark = s.ok === true ? 'ok' : s.status && s.status !== 'done' && s.status !== 'error' ? 'wait' : 'fail';
      let line = s.ok === true ? STEP_OK[s.n] || 'Done.' : say(s.detail || '(no detail)');
      if (s.ok === true && (Number(s.n) === 9 || Number(s.n) === 10) && s.detail) line += ` It said \u201c${deHand(s.detail)}\u201d.`;
      const src = shotSrc(s.shot);
      const at = Number.isFinite(start) ? start + acc : NaN;
      const cap = `Step ${pos}, ${name}. About ${Number.isFinite(at) ? clock(at) : 'an unknown time'}.`;
      const thumb = src ? `<button class="wt-thumb" data-lb="${esc(src)}" data-cap="${esc(cap)}" aria-label="Open picture: ${esc(cap)}"><img data-shot="1" loading="lazy" alt="" src="${esc(src)}"></button>`
        : s.shot ? `<span class="wt-s-time">no picture: ${esc(say(s.shot.reason || '?'))}</span>` : '';
      return `<li class="wt-step" data-s="${mark}"><span class="wt-mark">${mark === 'ok' ? ICON.ok : mark === 'fail' ? ICON.fail : ICON.wait}</span>
        <div><div class="wt-s-name"><span class="n">${pos}</span>${esc(name)}</div><div class="wt-s-line">${esc(line)}</div></div>
        <div class="wt-s-side"><span class="wt-s-time">${esc(secs(s.ms))}</span>${thumb}</div></li>`;
    };
    // Worded by how it ended; red only for an error. A reply with no failed
    // step but a reason (a busy or refused run that never started) says it.
    const soft = (x) => (x === 'failed' ? '' : ' soft');
    const fail = p.fs ? `<p class="wt-res-fail${soft(p.ended)}"><b>Step ${esc(p.pos || '?')}, ${esc(p.nm)}, ${esc(p.ended)}.</b> ${esc(say((p.fstep && p.fstep.detail) || (steps[steps.length - 1] || {}).detail || r.reason || ''))}</p>`
      : r.ok !== true && r.reason ? `<p class="wt-res-fail${soft(endedWord(st))}">${esc(say(r.reason))}</p>` : '';
    const cu = r.cleanup && typeof r.cleanup === 'object' ? r.cleanup : null;
    let cleanup = '';
    if (cu && cu.ok === false) {
      const say = cu.tabOpen ? (cu.dirty === false ? 'Its own Notepad tab is still open. Close it; there\u2019s no save prompt.'
        : cu.dirty === true ? 'Its own Notepad tab is still open with unsaved text. Close it and choose Don\u2019t save.'
          : 'Its own Notepad tab is still open. Close it, and if Notepad asks to save, choose Don\u2019t save.')
        : deHand(cu.detail || 'The cleanup didn\u2019t finish.');
      cleanup = `<div class="wt-notice">${ICON.warn}<p>${esc(say)}</p></div>`;
    }
    return `<div class="wt-result" id="wtResult">
      <div class="wt-res-h"><span class="wt-res-title">${esc(p.label)}</span><span class="wt-score ${pill}">${n || r.ok === true ? `${esc(p.okN)} of ${esc(p.total)} passed` : 'didn\u2019t run'}</span></div>
      <p class="wt-res-meta">${n || r.ok === true ? 'Finished' : 'Answered'} ${whenHtml(r.asOf)}${Number.isFinite(r.ms) ? `. Took ${esc(secs(r.ms))}` : ''}</p>
      ${fail}${cleanup}
      ${n ? `<button class="wt-toggle" data-wt-toggle aria-expanded="${stepsOpen}">${stepsOpen ? 'Hide' : 'Show'} the ${n} step${n === 1 ? '' : 's'}</button>
      <div class="wt-fold${stepsOpen ? ' open' : ''}"><div><ol class="wt-steps">${steps.map(rowHtml).join('')}</ol></div></div>` : '<p class="wt-res-meta">The reply carried no steps.</p>'}
    </div>`;
  };

  /* ---- events: a quiet timeline ---- */
  let freshEv = false;
  const drawEvents = () => {
    if (!evEl.isConnected) return;
    evEl.innerHTML = `<div class="wt-block-h"><h2 class="wt-title">Events</h2><span class="wt-meta">Since ${esc(clockHm(openedAt))}, when this page opened</span></div>
      ${events.length ? `<ul class="wt-events">${events.map((e, i) => `<li class="wt-ev${e.ask ? ' ask' : ''}${freshEv && i === 0 ? ' new' : ''}"><time>${esc(clock(e.at ?? e.got))}</time><span>${esc(e.text)}</span></li>`).join('')}</ul>`
        : '<p class="wt-lead">Nothing yet. Stops, grant presses and arming show here as they happen.</p>'}`;
    freshEv = false;
  };

  /* ---- details: every pid / integrity / holder / method / raw reply ---- */
  const nir = '<span class="wt-ink3">not in reply</span>';
  const drawDetails = () => {
    if (!detEl.isConnected) return;
    const f = facts();
    const ex = f.exePresent === false ? `hand.exe missing${f.exeNote ? ` \u2014 ${f.exeNote}` : ''}` : f.exeStale === true ? `hand.exe stale${f.exeNote ? ` \u2014 ${f.exeNote}` : ''}` : f.exePresent === true ? 'hand.exe present' : null;
    const rd = f.ready === undefined ? nir : f.ready === null ? 'not started \u2014 it starts on the first arm'
      : esc(`${f.ready.il ?? '?'} integrity, elevated ${f.ready.elevated ?? '?'}, desktop ${f.ready.desktop ?? '?'}${f.ready.at != null ? `, since ${clock(f.ready.at)}` : ''}${f.ready.policyError ? ` \u2014 ${f.ready.policyError}` : ''}`);
    const pv = f.proven;
    const methods = pv === undefined ? nir : pv && Array.isArray(pv.methods)
      ? esc(pv.methods.length ? `${pv.methods.length} proven${pv.at ? ` at ${clock(pv.at)}` : ''}: ${pv.methods.map((m, i) => (pv.names && pv.names[i] ? `${m} (${pv.names[i]})` : m)).join(', ')}` : 'none proven yet')
      : esc(JSON.stringify(pv));
    const mode = inputMode(pv);
    const pol = f.policy && typeof f.policy === 'object' ? f.policy : null;
    const inp = `${esc(mode || 'not in reply')}${pol ? esc(` \u2014 unattended typing ${pol.unattendedAllowed === true ? 'on (your word is in policy.json)' : 'off (needs your word in policy.json)'}${pol.note ? `; ${pol.note}` : ''}`) : ''}`;
    const ls = f.lastStop === undefined ? nir : f.lastStop === null ? 'none since the bridge started' : esc(`by ${f.lastStop.by ?? '?'}${f.lastStop.step != null ? ` at its act step ${f.lastStop.step}` : ''}, ${clock(f.lastStop.at)}`);
    const lx = f.lastExit === undefined ? nir : f.lastExit === null ? 'none since the bridge started'
      : esc(`code ${f.lastExit.code ?? '?'}${f.lastExit.signal ? `, ${f.lastExit.signal}` : ''}, ${clock(f.lastExit.at)}${f.lastExit.stderr ? ` \u2014 ${f.lastExit.stderr}` : ''}`);
    const mons = f.monitors ? esc(`${f.monitors.map((m) => `DISPLAY${m.index ?? '?'} at (${m.left ?? '?'}, ${m.top ?? '?'}) ${m.width ?? '?'}\u00d7${m.height ?? '?'}${m.primary ? ' primary' : ''}`).join('; ')}${f.monitorsAsOf ? `, read ${clock(f.monitorsAsOf)}` : ''}`)
      : monitors ? esc(`from this tab's arm: ${monitors.map((m) => `DISPLAY${m.n}`).join(', ')}`) : 'not read yet \u2014 the defaults are DISPLAY2 (left) and DISPLAY1 (main)';
    const keys = f.stopKey || f.grantKey ? esc(`stop ${f.stopKey || '?'}, grant ${f.grantKey || '?'}`) : f.keysUnreadable ? 'policy.json unreadable' : nir;
    detEl.innerHTML = `<button class="wt-det-toggle" data-det aria-expanded="${detOpen}" aria-controls="wtDetFold">
        <span><span class="wt-title" style="display:block">Details</span><span class="wt-meta">The plumbing, for when something goes wrong</span></span>${ICON.chev}</button>
      <div class="wt-fold${detOpen ? ' open' : ''}" id="wtDetFold" data-plumbing><div>
        <dl class="wt-dl">
          <dt>Process</dt><dd>${f.pid != null ? `pid ${esc(f.pid)}` : 'no pid (not running)'}${ex ? ` \u00b7 ${esc(ex)}` : ''}</dd>
          <dt>Runs at</dt><dd>${rd}</dd>
          <dt>Held by</dt><dd>${f.holder ? esc(f.holder === HAND_CALLER ? (mine && mine.verb === 'hand.arm' && mine.r && mine.r.ok === true ? `this tab (${f.holder})` : `${f.holder} \u2014 an Operator tab, this one or another`) : f.holder) : f.holder === null ? 'nobody' : nir}</dd>
          <dt>Front-window methods</dt><dd>${methods}</dd>
          <dt>Input mode</dt><dd>${inp}</dd>
          <dt>Keys</dt><dd>${keys}</dd>
          <dt>Last stop</dt><dd>${ls}</dd>
          <dt>Last exit</dt><dd>${lx}</dd>
          <dt>Bridge</dt><dd>${esc(`${f.il ?? '?'} integrity${f.elevated === true ? ' (elevated)' : f.elevated === false ? ' (not elevated)' : ''}${f.asOf ? `, read ${clock(f.asOf)}` : ''}`)}${status && status.status && status.status !== 'done' ? `<div class="wt-amb">${esc(`${status.status}: ${status.reason || ''}`)}</div>` : ''}${statusFail ? `<div class="wt-amb">${esc(statusFail)}</div>` : ''}</dd>
          <dt>Monitors</dt><dd>${mons}</dd>
        </dl>
        ${rawPre('hand.status, as sent', status)}
        ${lastAny ? rawPre(`${lastAny.verb}, as sent${lastAny.fail ? ` \u2014 no reply: ${lastAny.fail}` : ''}`, lastAny.r || {}) : ''}
        ${own && own.r ? rawPre('this tab\u2019s last proof reply, as sent', own.r) : ''}
      </div></div>`;
    detEl.querySelector('[data-det]').onclick = () => {
      detOpen = !detOpen;
      detEl.querySelector('[data-det]').setAttribute('aria-expanded', String(detOpen));
      detEl.querySelector('#wtDetFold').classList.toggle('open', detOpen);
    };
  };

  const drawAll = () => {
    if (!heroEl.isConnected) return;
    drawHero(); drawPresence(); drawStrip(); drawBand(); drawLook(); drawProve(); drawDetails();
    // The running hero ticks nothing but the band; a proof seen only through
    // hand.status is re-read every 5 s until it ends.
    const remote = !proofRun && otherRunning();
    if (remote && remoteSince == null) remoteSince = grantWanted ? grantWanted.got : Date.now();
    if (!remote && !proofRun) remoteSince = null;
    if (remote && !poll) poll = setTimeout(() => { poll = null; loadStatus(); }, 5000);
    const live = !!grantWanted && !grantWanted.expired;
    if (live && !tick) tick = setInterval(tickBand, 250);
    else if (!live && tick) { clearInterval(tick); tick = null; }
  };

  /* ---- calls ---- */
  // A cold load reaches here before the socket has opened. Until the first
  // reply, "not connected" is retried every 2 s (up to 10 s) and the word
  // stays "Reading…", so the first paint is never a false "Can't act." that
  // then animates into the real state.
  let openTries = 0;
  let openRetry = null;
  const loadStatus = async () => {
    if (!heroEl.isConnected) return;
    const asked = Date.now();
    try {
      status = await req('hand.status', {}, HAND_WAIT.status);
      statusFail = null;
      statusAskedAt = asked;
      const lf = handFacts(status || {});
      lastLive = lf.armed === true || !!lf.holder || lf.proofRunning === true;
    } catch (e) {
      const why = reqErrorText(e, 'hand.status');
      if (!status && !statusFail && e && e.message === 'not connected' && openTries < 5) {
        openTries += 1; clearTimeout(openRetry); openRetry = setTimeout(loadStatus, 2000);
        return;
      }
      status = null; statusFail = why;
    }
    if (!heroEl.isConnected) return;
    const f = facts();
    if (f.monitors && (!monitors || monitors.src === 'status')) takeMonitors(f, 'status');
    if (f.armed === false && locked) locked = null;
    if (f.exePresent === true && f.exeStale !== true) exeRefusal = null;
    // A read sent after the ask that says no proof runs closes the ask: the
    // proof it belonged to has ended (its reply or lastProof says how).
    if (grantWanted && !proofRun && status && status.proofRunning === false && asked > grantWanted.got) { grantWanted = null; cue = null; }
    if (!proofRun && status && status.proofRunning === false) cue = null;
    // A newer lastProof than this tab's lost reply takes the card.
    if (own && own.pending && lostAt != null && f.lastProof && tsOf(f.lastProof.asOf) > lostAt) { resultSrc = 'last'; lostAt = null; }
    // A proof that ended after this tab's own reply (another tab's) takes it too.
    if (own && own.r && f.lastProof && tsOf(f.lastProof.asOf) > tsOf(own.r.asOf)) resultSrc = 'last';
    drawAll();
  };

  // One call: mark the button, send, keep the answer, re-read the status. An
  // arm or a proof with no reply yet — its ceiling passed, or the socket
  // dropped under it — is `pending`: the bridge may still be working.
  const call = async (key, verb, payload, waitMs) => {
    running.add(key); drawAll();
    let r = null; let fail = null; let pending = false;
    try { r = await req(verb, { caller: HAND_CALLER, ...payload }, waitMs); } catch (e) {
      const m = (e && e.message) || '';
      pending = NO_REPLY_YET.test(m) && !!STILL_RUNNING[verb];
      fail = !pending ? reqErrorText(e, verb)
        : m === 'timeout' ? `No reply yet after ${Math.round(waitMs / 1000)} s. ${STILL_RUNNING[verb]}`
          : `The connection dropped before the reply (${m}). ${STILL_RUNNING[verb]}`;
    }
    running.delete(key);
    lastAny = { verb, r, fail, at: Date.now(), n: payload.monitor };
    if (r && r.status === 'locked') locked = { reason: r.reason || 'locked', at: Date.now() };
    else if (r && r.ok === true && verb !== 'hand.status') locked = null;
    return { r, fail, pending };
  };

  // Arm keeps the screens its reply lists (an "already armed" refusal carries
  // the earlier arm's as armInfo); a disarm or stop that went through drops
  // them, so the next arm (or hand.status) reads the layout again.
  const simple = async (key, verb, waitMs) => {
    const { r, fail, pending } = await call(key, verb, {}, waitMs);
    mine = { verb, r, fail, pending, at: Date.now() };
    if (verb === 'hand.arm') {
      takeMonitors(r, 'arm');
      exeRefusal = r && r.ok !== true && /hand\.exe/.test(r.reason || '') ? r.reason : null;
    } else if (r && r.ok) monitors = null;
    if (verb === 'hand.release') {
      stopNote = fail ? { cls: 'wt-rd', text: `Stop got no reply: ${deHand(fail)}` }
        : r && r.ok === true ? { cls: r.status === 'partial' ? 'wt-amb' : '', text: `Stop sent at ${clock(r.asOf || Date.now())}.${r.note ? ` ${cap1(deHand(r.note))}.` : ' It let go of every key and button.'}${r.status === 'partial' ? ` ${say(r.reason)}` : ''}` }
          : { cls: 'wt-rd', text: `Stop: ${say((r && r.reason) || '(the bridge sent no reason)')}` };
    } else stopNote = null;
    loadStatus();
  };

  const shoot = async (n) => {
    const { r, fail } = await call('snap', 'hand.screenshot', { monitor: n }, HAND_WAIT.look);
    shots.set(n, { r, fail, at: Date.now() });
    if (tree && tree.n === n) tree = null;
    loadStatus();
    return r;
  };

  // The front window's contents: hand.tree on the hwnd the picture's reply
  // named (a pid is ambiguous for a process with several windows, so it is
  // only the fallback, and its refusal is shown).
  const readTree = async () => {
    const n = screenN(lookWhich);
    const s = shots.get(n);
    const fg = s && s.r && s.r.foreground;
    if (!fg) return;
    const target = fg.hwnd != null ? { hwnd: fg.hwnd } : fg.pid != null ? { pid: fg.pid } : null;
    if (!target) { tree = { n, fail: 'The picture\u2019s reply named no window to read.' }; drawLook(); return; }
    const { r, fail } = await call('tree', 'hand.tree', { target }, HAND_WAIT.look);
    tree = { n, r, fail };
    loadStatus();
  };

  const proof = async (run) => {
    const sentAt = Date.now();
    proofRun = { run, startedAt: sentAt, events: [] };
    own = null;
    drawAll();
    const { r, fail, pending } = await call(`run:${run}`, 'hand.proof', { run }, HAND_WAIT[RUNS[run].wait]);
    proofRun = null;
    ownEndedAt = Date.now();
    grantWanted = null; cue = null;            // the reply (or its loss) closes any open ask
    own = { run, r, fail, pending };
    resultSrc = 'own';
    lostAt = !r && pending ? sentAt : null;
    drawAll();
    loadStatus();
  };

  // hand.closeLeftover {tab}: Lenny's tap only, never retried. The reply's
  // sentence (detail) is said under the list; a refusal word for word.
  const closeLeft = async (tab) => {
    const { r, fail } = await call(`close:${tab}`, 'hand.closeLeftover', { tab }, HAND_WAIT.quick);
    leftNote = fail ? { ok: false, text: `Close it got no reply: ${deHand(fail)}` }
      : r && r.ok === true ? { ok: true, text: `${cap1(deHand(String(r.detail || 'closed the tab').replace(/\s*\([^()]*\)/g, '')))}.` }
        : { ok: false, reason: (r && r.reason) || '(the bridge sent no reason)' };
    loadStatus();
  };

  async function tap(key) {
    // Stop first and unconditionally: never waits behind another call, never
    // asks, never checks anything here. (It is on screen only while something
    // can act; a tap that lands is always sent.)
    // Arm, disarm and Stop each start afresh: the last Close it reply goes.
    if (key === 'stop' || key === 'arm' || key === 'disarm') leftNote = null;
    if (key === 'stop') { simple('stop', 'hand.release', HAND_WAIT.quick); return; }
    if (running.has(key)) return;
    const f = facts();
    if (key === 'arm') { if (armBlock(f) || proofBusy()) return; return simple('arm', 'hand.arm', HAND_WAIT.arm); }
    if (key === 'disarm') return simple('disarm', 'hand.disarm', HAND_WAIT.quick);
    if (key === 'resume') {
      try { sessionStorage.setItem(ackKey, String(f.lastStop && f.lastStop.at)); } catch { /* the notice comes back on reload */ }
      drawAll(); return;
    }
    if (key === 'see') {
      // The result card lives in Technical: open it (it remembers), then go to the card once the fold has opened.
      const go = () => { const c = proveEl.querySelector('#wtResult'); if (c) c.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
      if (shared.openTech && shared.openTech(true)) setTimeout(go, 280); else go();
      return;
    }
    if (key === 'snap') return shoot(screenN(lookWhich));
    if (key === 'tree') return readTree();
    if (key.startsWith('close:')) { if (proofBusy()) return; return closeLeft(key.slice(6)); }
    if (key.startsWith('run:')) {
      if (proofBusy() || armBlock(f)) return;   // the buttons are off; a stale tap does nothing
      const run = key.slice(4);
      const R = RUNS[run];
      if (!R) return;
      const keys = `${f.stopKey ? `${spoken(f.stopKey)} on the PC stops it` : 'The stop key on the PC stops it'}; Stop here always works.`;
      const ask = grantAsk(run, f);
      // Gate D (PROTOCOL.md): runs only when Lenny taps it and is at the desk.
      const ok = await confirmSheet({
        title: `Run the ${R.label.toLowerCase()}?`,
        body: `Be at the desk. ${run === 'full' ? `The Watcher opens its own scratch file in Notepad on ${S.machine || 'this machine'}, writes one line into that tab, saves it and closes only that tab.` : R.how} ${ask ? `${ask} ` : ''}${keys}`,
        confirmText: R.label, danger: false,
      });
      if (ok && !proofBusy()) proof(run);
    }
  }

  drawEvents();
  drawAll();
  loadStatus();
  // Every "N min ago" on the screen is re-said every 30 s, so none goes stale.
  const ageTick = setInterval(() => root.querySelectorAll('[data-at]').forEach((e) => { e.textContent = when(Number(e.dataset.at)); }), 30000);

  let deb = null;
  const statusSoon = () => { clearTimeout(deb); deb = setTimeout(loadStatus, 300); };
  const onKey = (e) => { if (e.key === 'Escape') { const lb = document.getElementById('wtLb'); if (lb) lb.classList.remove('open'); } };
  document.addEventListener('keydown', onKey);
  subs.push(
    on('hand.event', (m) => {
      if (m && m.machine && S.machine && m.machine !== S.machine) return;
      // The proof step this tab's own run was on (the last ask named it).
      const cur = proofRun ? proofRun.events.find((x) => x.e && x.e.step != null && ASKING.has(x.kind)) : null;
      const line = readEvent(m, mineRecent(), cur ? ` during ${stepRef(cur.e.step, proofRun.run)}` : '');
      events.unshift(line);
      if (events.length > 40) events.length = 40;
      if (proofRun) proofRun.events.unshift(line);
      // The bridge waits for a fresh press: the band says so, sticky. The
      // press (or the process going away) closes the ask.
      if (line.kind === 'grant-wanted') { grantWanted = line; cue = null; lastLeft = null; }
      else if (line.kind === 'grant' || line.kind === 'exit') grantWanted = null;
      // A grant press is a key on the unlocked desktop: the lock reply is old news.
      if (line.kind === 'grant') locked = null;
      if (line.kind === 'settle' || line.kind === 'typing') cue = line;
      if (line.kind === 'stopped' || line.kind === 'exit') cue = null;
      // The process gone = the arm, the holder and the screen read went with it.
      if (line.kind === 'exit') monitors = null;
      freshEv = true;
      drawEvents();
      drawAll();
      if (['stopped', 'state', 'ready', 'exit', 'grant-wanted'].includes(line.kind)) statusSoon();
    }),
    on('snapshot', statusSoon),
    () => {
      clearTimeout(deb); clearInterval(tick); clearTimeout(poll); clearInterval(ageTick); clearTimeout(openRetry);
      if (io) io.disconnect();
      document.removeEventListener('keydown', onKey);
      document.title = title0;
      const lb = document.getElementById('wtLb'); if (lb) lb.remove();
    },
  );
}
// The events that name the step the bridge is on.
const ASKING = new Set(['grant-wanted', 'settle', 'typing']);

/* ---------------------------------------------------------------- fleet -- */

// A short plain line under the four refusals fleet.peek names. The reason
// itself is always shown verbatim above it.
const REFUSAL_HINTS = [
  [/^unknown sessionId/, 'That session is not in the current list — it may have ended. Reload the list.'],
  [/^name ambiguous/, 'More than one session has this name. Peek by id instead.'],
  [/^transcript not found/, 'No transcript file on disk for this session yet.'],
  [/^format changed/, 'The transcript lines did not parse — the tail reader needs updating to the new format.'],
];

// The Notification type behind a wait. fleet.list's row waitingType (bridge
// 1.9.45+, lib/fleet/agents.js overlayRow) is the answer. A wait with no type
// — an older bridge, or the CLI's own waitingFor text — falls back to its
// words: a bare type name (a message-less Notification), or Claude Code's own
// sentences. FALLBACK ONLY, for a bridge before 1.9.45: never the first read.
const waitTypeOf = (p) => {
  if (typeof p.waitingType === 'string' && p.waitingType) return p.waitingType;
  const w = typeof p.waiting === 'string' ? p.waiting.trim() : '';
  if (/^(permission_prompt|idle_prompt|agent_needs_input|elicitation_\S*)$/.test(w)) return w;
  if (/\bwaiting for your input\b/i.test(w)) return 'idle_prompt';
  if (/\bneeds your permission\b/i.test(w)) return 'permission_prompt';
  return null;
};
// Finished is for a turn that ended lately: past FINISHED_MAX_S (judged by
// statusAgeS) the same row is Quiet, so it folds on a phone instead of sitting
// under Finished for days. A row with no age is not judged old.
const FINISHED_MAX_S = 2 * 3600;
const lately = (p) => !(Number.isFinite(p.statusAgeS) && p.statusAgeS > FINISHED_MAX_S);
// Idle after a reply: the quote came off the Stop hook and nothing was typed
// since (events.js promptsSinceLastStop), or the last thing heard was a Stop.
// Only a session the hooks can hear gets here; one they can't (or any row on a
// bridge before the bus) is Quiet, and the board's footer says so.
const repliedIdle = (p) => p.status === 'idle' && !(p.promptsSinceLastStop > 0)
  && ((p.kind === 'card' && p.lastTurnRole === 'assistant' && p.lastMessage?.ts)
    || (p.lastMessage && p.lastMessage.source === 'stop-hook') || (p.lastEvent && p.lastEvent.event === 'Stop'));
// Each session in exactly one group (fleet.list's counts.waiting overlaps
// busy: status 'waiting' OR a waitingFor text), so the chips never sum past
// peers. A wait is Needs your OK unless its type is idle_prompt (the turn is
// over: Finished); a wait of no known type is still a stall, so it asks.
// CARL's own row (fleet.list role 'operator', once bridge.js passes agents.js
// operatorPids; an older bridge sends no role and he reads as before) is never a peer
// that needs him: his asks and replies live on the desk, so it is Working
// while he is mid-turn and Quiet otherwise — never Needs your OK, never
// Finished, your move, never amber, never the pin.
const isCarlRow = (p) => p.role === 'operator';
// Where a row's own chat lives in this app, if it has one: a Mothership card -> its session chat,
// Fieldagent -> his tab, Carl -> the forever chat. A Claude Code terminal or a Hub agent has no chat here
// (its card under the grid is the view). Lenny 2026-10-22: a sidebar tile opens the session, not a card.
export const chatRouteOf = (p) => (isCarlRow(p) ? 'talk' : isLarryBoardRow(p) ? 'fieldagent' : p.kind === 'card' && p.key ? `sessions/${encodeURIComponent(p.key)}` : null);
const bucketOf = (p) => {
  if (p.externalReadOnly) return 'unknown';
  if (isCarlRow(p)) return p.status === 'busy' ? 'working' : 'quiet';
  if (p.status === 'waiting' || p.waiting) return waitTypeOf(p) !== 'idle_prompt' ? 'needsOk' : lately(p) ? 'finished' : 'quiet';
  if (p.status === 'busy') return 'working';
  return repliedIdle(p) && lately(p) ? 'finished' : 'quiet';
};
const BUCKETS = ['needsOk', 'working', 'finished', 'quiet', 'unknown'];
const BUCKET_WORD = { needsOk: 'Needs your OK', working: 'Working', finished: 'Finished, your move', quiet: 'Quiet', unknown: 'Activity unknown' };
const ownerWord = (p) => {
  if (isCarlRow(p)) return 'Carl — your agent';
  const base = p.owner === 'lenny' ? 'You' : p.owner === 'bridge' ? 'Mothership' : p.owner === 'agent-bridge' ? 'Hub agent' : 'Unknown';
  return `${base}${p.rcLinked ? ', from the phone' : ''}`;
};
// Needs your OK first, then Working, Finished, Quiet; each group by how long it has been so.
const sortPeers = (a, b) => {
  const d = BUCKETS.indexOf(bucketOf(a)) - BUCKETS.indexOf(bucketOf(b));
  if (d) return d;
  const card = Number(b.kind === 'card') - Number(a.kind === 'card');
  if (card) return card;
  const aa = Number.isFinite(a.statusAgeS) ? a.statusAgeS : Infinity;
  const ba = Number.isFinite(b.statusAgeS) ? b.statusAgeS : Infinity;
  if (aa !== ba) return aa - ba;
  return (b.startedAt || 0) - (a.startedAt || 0);
};

// Hook coverage, read off fleet.list's row hookCoverage {state, basis}. A row
// without it (a bridge before slice 3 sends null) gets no mark: never a guess.
const covState = (p) => (p.hookCoverage && typeof p.hookCoverage === 'object' ? p.hookCoverage.state || null : null);
// When this session was last heard: its last event, else coverage's lastAt.
const heardAt = (p) => {
  const t = tsOf(p.lastEvent && p.lastEvent.at);
  return Number.isFinite(t) ? t : tsOf(p.hookCoverage && p.hookCoverage.lastAt);
};
const heardWords = (t) => {
  if (!Number.isFinite(t)) return 'heard';
  const s = (Date.now() - t) / 1000;
  return s < 45 ? 'heard just now' : `heard ${dur(s)} ago`;
};
// The one small mark after the duration. "heard …" keeps its age true on the
// board's own 30 s tick (data-heard), not the Watcher's clock-time tick.
function coverageMark(p) {
  const st = covState(p);
  if (st === 'reported') {
    const t = heardAt(p);
    return `<span class="wt-heard"${Number.isFinite(t) ? ` data-heard="${t}" title="${esc(`Last heard at ${clock(t)}`)}"` : ''}>${esc(heardWords(t))}</span>`;
  }
  if (st === 'none-yet') return `<span class="wt-heard" title="${esc(p.hookCoverage.basis || '')}">nothing heard yet</span>`;
  if (st === 'no-hook-coverage') return `<span class="wt-heard deaf" title="${esc(p.hookCoverage.basis || '')}">can’t be heard</span>`;
  return '';
}
// A row's small state words. A stalled row says what it asks for, from its
// notification TYPE — the notification's own sentence is never quoted (the
// quote is always the session's last words). A Quiet row says shell only when
// no Claude runs in it.
const NEED_WORDS = { permission_prompt: 'Needs your permission.', agent_needs_input: 'Needs your input.' };
const stateWords = (p, k) => {
  if (k === 'needsOk') {
    const t = waitTypeOf(p) || '';
    return NEED_WORDS[t] || (/^elicitation_/.test(t) ? 'Has a question for you.' : 'Needs your OK.');
  }
  if (k === 'quiet' && p.status === 'shell') return 'Quiet \u00b7 shell only';
  return BUCKET_WORD[k];
};

// The event bus, read off fleet.list's sources.events or a fleet.events reply
// ({bus:{active, reason}, files:{dir, drained, badLines}}); either shape, flat
// or nested. null when neither was read.
function busOf(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const bus = ev.bus && typeof ev.bus === 'object' ? ev.bus : ev;
  const files = ev.files && typeof ev.files === 'object' ? ev.files : ev;
  const active = typeof bus.active === 'boolean' ? bus.active : typeof bus.running === 'boolean' ? bus.running
    : typeof ev.ok === 'boolean' ? ev.ok : ev.error ? false : null;
  return { active, reason: bus.reason ?? ev.reason ?? ev.error ?? null, dir: files.dir ?? ev.dir ?? null, drained: files.drained ?? ev.drained, badLines: files.badLines ?? ev.badLines };
}

function peekHtml(r, asked) {
  if (!r || r.ok !== true) {
    const reason = (r && r.reason) || '(the bridge sent no reason)';
    const hint = (REFUSAL_HINTS.find(([re]) => re.test(reason)) || [])[1];
    return `<div class="wt-convo"><p class="wt-rd">${esc(reason)}</p>${hint ? `<p class="wt-meta">${esc(hint)}</p>` : ''}</div>`;
  }
  const t = r.tail || {};
  const lines = Array.isArray(t.lines) ? t.lines : [];
  const who = (l) => {
    const k = l.role || l.type;
    if (r.kind === 'card' && l.ok === false) return 'Run error';
    return k === 'user' ? (r.kind === 'card' ? 'Request' : 'You') : k === 'assistant' ? (r.kind === 'card' ? providerWord(l.provider) : 'Claude') : l.subtype ? `${l.type}/${l.subtype}` : (k || '?');
  };
  const more = (t.hasMore || (t.parsed || 0) > lines.length) && asked < PEEK_MAX;
  const events = Array.isArray(r.events) ? r.events : [];
  return `<div class="wt-convo">
      <p class="wt-meta">${r.kind === 'card' ? `Card transcript read ${esc(clock(r.asOf))}; showing the last ${lines.length}` : `${esc(num(t.parsed))} of ${esc(num(t.total))} transcript lines read ${esc(clock(r.asOf))}; showing the last ${lines.length}`}</p>
      ${lines.length ? lines.map((l) => `<div class="wt-line"><span class="who"><b>${esc(who(l))}</b>${esc(clockHm(l.ts))}</span><p>${l.ok === false && r.kind === 'card' ? esc(l.error || 'The run failed without a reason.') : l.text ? esc(l.text) : '<span class="wt-ink3">(no text in this row)</span>'}</p></div>`).join('')
        : '<p class="wt-meta">The tail parsed no rows.</p>'}
      ${more ? `<div><button class="wt-btn sm ghost" data-more>Load ${PEEK_MAX}</button></div>` : ''}
      ${events.length ? `<details data-plumbing><summary class="wt-meta">Its events, as sent</summary><pre class="wt-raw">${esc(JSON.stringify(events, null, 2))}</pre></details>` : ''}
    </div>`;
}

// When a row's current state began: the read's own time less its status age.
// NaN when the reply carried either one.
const stateBegan = (p, asOfMs) => (Number.isFinite(p.statusAgeS) && Number.isFinite(asOfMs) ? asOfMs - p.statusAgeS * 1000 : NaN);
// A row's one age, in the words of its group: "for 4 min", "waiting 2 min",
// "1 h 5 min ago", "quiet 41 min". A row with no status age says how long the
// session has been up, or nothing.
const rowAgeText = (k, began, p) => {
  if (Number.isFinite(began)) {
    const d = dur((Date.now() - began) / 1000);
    return k === 'working' ? `for ${d}` : k === 'needsOk' ? `waiting ${d}` : k === 'finished' ? `${d} ago` : `quiet ${d}`;
  }
  return p && Number.isFinite(p.sessionAgeS) ? `up ${dur(p.sessionAgeS)}` : '';
};
// Where a row's quote came from (fleet.list's lastMessage.source), in words.
const sourceWords = (lm) => (!lm || !lm.text ? null : lm.source === 'away_summary' ? 'Quoting its away recap.' : 'Quoting its last reply.');
// A fold this device remembers (Finished, Technical): '1' open, '0' closed.
// A storage error or no record means the default, never a throw.
const readFold = (k, dflt) => { try { const v = localStorage.getItem(k); return v === '1' ? true : v === '0' ? false : dflt; } catch { return dflt; } };
const keepFold = (k, open) => { try { localStorage.setItem(k, open ? '1' : '0'); } catch { /* no device storage: the default next time */ } };
const FIN_KEY = 'wt-fold-finished';
const TECH_KEY = 'wt-tech-open';

// ── the board as a phone's home screen (Lenny, 2026-10-08) ──
// Each session wears the icon of the product it is working on, read off its
// working folder (then its name); his own sessions at the home folder wear
// his mark. Never a guess at a product from a session's words.
const BRANDS = {
  agents: { img: 'agenthub', label: 'AgentHub' },
  rir: { img: 'rir', label: 'Research App' },
  mothership: { img: 'mothership', label: 'Mothership' },
  carl: { img: 'carl', label: 'Carl' },
  lmt: { mono: 'L', label: 'LennyMadeThat' },
  fieldagent: { mono: 'L', label: 'Fieldagent · WORK work agent' },
};
const brandOf = (p) => {
  if (isCarlRow(p)) return 'carl';
  if (isLarryBoardRow(p)) return 'fieldagent';
  // The source is Mothership even after a rename or a switch to GPT.
  if (p.kind === 'card') return 'mothership';
  const t = `${p.cwd || ''} ${p.name || ''}`.toLowerCase();
  if (/agenthub|newsletter-reader|plyltr/.test(t)) return 'agenthub';
  if (/retail-investor|rir-|\brir\b|yield-agents/.test(t)) return 'rir';
  if (/mothership|super-agent|agent-bridge|scratch-(peer|prompting)/.test(t)) return 'mothership';
  return 'lmt';
};
const BELL = '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M10 2a1 1 0 0 1 1 1v.6A5 5 0 0 1 15 8.5V12l1.6 2.1a.6.6 0 0 1-.5 1H3.9a.6.6 0 0 1-.5-1L5 12V8.5a5 5 0 0 1 4-4.9V3a1 1 0 0 1 1-1Zm-2 14h4a2 2 0 0 1-4 0Z"/></svg>';
const providerWord = p => ({ codex: 'Codex', grok: 'Grok', antigravity: 'Antigravity', opencode: 'opencode', anthropic: 'Claude' }[p] || 'Assistant');
export function boardRows(d) {
  if (!Array.isArray(d?.peers)) return null;
  const cards = (d.cards || []).filter(p => p.kind === 'card' && p.sessionId && !isRetiredDesk(p));
  const native = new Set(cards.map(p => p.nativeSessionId).filter(Boolean));
  const external=(d.externalSessions||[]).filter(p=>p.kind==='external'&&p.externalReadOnly&&p.program==='codex'&&p.sessionId&&!cards.some(c=>c.provider==='codex'&&c.nativeSessionId===p.nativeSessionId));
  return [...d.peers.filter(p => !(p.owner === 'bridge' && !isCarlRow(p) && native.has(p.sessionId))), ...cards, ...external];
}
// Which replies he has opened, per device: sessionId → the last-words time he saw.
const SEEN_KEY = 'wt-seen-replies';
const readSeen = () => { try { const v = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
const keepSeen = (m) => { try { localStorage.setItem(SEEN_KEY, JSON.stringify(m)); } catch { /* no device storage: read again next time */ } };

const cap1st = (t) => String(t).charAt(0).toUpperCase() + String(t).slice(1);

function mountFleet(root, subs, shared = {}) {
  const el = root.querySelector('#wtFleet');
  const techEl = root.querySelector('#wtFleetTech');   // the sources fold and the reader's lines, inside Technical
  const techRead = root.querySelector('#wtTechRead');  // Technical's one line about this read
  const wchip = root.querySelector('#wtWchip');
  let data = null;
  let failure = null;
  let finOpen = readFold(FIN_KEY, true);   // Finished, your move: open by default, remembered per device
  const openSet = new Set();      // open peeks survive a reload
  const peeks = new Map();        // sessionId → html of its last peek
  const rowsBy = new Map();       // sessionId → { p, k } as last drawn
  // Quiet folds on a phone only (Lenny, 2026-10-07).
  const mqPhone = window.matchMedia('(max-width: 719px)');
  let unfolded = !mqPhone.matches;
  let sel = null;                  // the open tile's sessionId
  const seenTs = readSeen();       // replies he has opened, per device
  const lastTs = new Map();        // sessionId → last-words time as last drawn (the bell rings on a newer one)
  const ringing = new Set();
  let drawn = false;
  const isUnread = (p) => { const t = tsOf(p.lastMessage && p.lastMessage.ts); return Number.isFinite(t) && !(seenTs[p.sessionId] >= t); };
  const ring = (sid) => {
    ringing.add(sid);
    setTimeout(() => { ringing.delete(sid); const t = [...el.querySelectorAll('.ap-tile')].find((x) => x.dataset.sid === sid); if (t) t.classList.remove('ring'); }, 2800);
  };

  // The house: the sentence (the view's heading) and the read line, one line
  // that never grows ("18 sessions · updated 28 s ago"). On a desk the read
  // line shares its row with "Chat with CARL →" (his chat is its own page) and
  // The Watcher's chip (its word, and its Stop while it can act).
  const houseHtml = (sentence, read, amb = false, one = false) => `<div class="wt-house-h${amb ? ' amb' : ''}">
      <h1 class="wt-house${amb ? ' amb' : ''}">${sentence}</h1><div class="wt-read-row"><p class="wt-read${one ? ' one' : ''}">${read || ''}</p><a class="wt-chat" id="wtChatLink" href="#/talk" data-cs="notstarted">${CARL_MARK}<span>Chat with ${DESK_NAME}</span><span class="go" aria-hidden="true">→</span></a><span data-wchip-slot></span></div></div>`;
  // What Peek says above the transcript: whose it is, what it is doing, where its quote came from.
  const peekHead = (p, k) => {
    const sw = stateWords(p, k);
    const bits = [`${ownerWord(p)}.`, /\.$/.test(sw) ? sw : `${sw}.`];
    const src = sourceWords(p.lastMessage);
    if (src) bits.push(src);
    let tail = '';
    if (p.nameAmbiguous) tail += ' <span class="wt-amb">Another session has the same name.</span>';
    if (p.lastMessageError && p.lastMessage && p.lastMessage.text) tail += ` <span class="wt-amb">${esc(p.lastMessageError)}</span>`;
    return `<p class="wt-pk-head" title="${esc(p.ownerBasis || '')}">${esc(bits.join(' '))}${tail}</p>`;
  };
  const READING = '<div class="wt-convo"><p class="wt-meta">Reading…</p></div>';
  const peekInner = (p, k) => `${peekHead(p, k)}<div class="wt-pk-tail">${peeks.get(p.sessionId) || READING}</div>`;

  // Technical's line about this read: the words the house leaves out (who
  // read it, when, from its cache or fresh, and that reading costs no turn).
  const techLine = (html) => { if (techRead && techRead.dataset.v !== html) { techRead.dataset.v = html; techRead.innerHTML = html; } };
  const draw = () => {
    if (!el.isConnected) return;
    const reload = '<button class="wt-btn sm ghost" data-reload title="Read again, skipping the cache">Read again</button>';
    if (!S.online) {
      shared.need = null;
      // Before the socket's first hello the PC's state is not known yet: the
      // board is still reading (never a flash of "offline" on a cold load).
      if (S.wsReady) updateCarlBadge(null);
      el.innerHTML = S.wsReady ? houseHtml('<b>The PC is offline.</b> Nothing to read until it’s back.', '') : houseHtml('Reading the sessions…', '');
      if (techEl) techEl.innerHTML = '';
      techLine(S.wsReady ? 'The PC is offline, so the bridge can’t read the board.' : 'Connecting to the hub.');
      bind(); return;
    }
    if (failure) {
      updateCarlBadge(null);
      el.innerHTML = houseHtml('<b>The board couldn’t be read.</b>', `<span class="wt-amb">${esc(failure)}</span>${reload}`);
      if (techEl) techEl.innerHTML = '';
      techLine(`The last read of the board failed: ${esc(failure)}`);
      bind(); return;
    }
    const d = data;
    if (!d) { el.innerHTML = houseHtml('Reading the sessions…', ''); bind(); return; }
    const b = d.bridge || {};
    if (d.ok !== true) {
      // Total failure: the reason, verbatim, and no number.
      updateCarlBadge(null);
      el.innerHTML = houseHtml('<b>The board couldn’t be read.</b>', `<span class="wt-amb">${esc(d.reason || '(fleet.list failed without a reason)')}</span>${reload}`);
      if (techEl) techEl.innerHTML = `${footHtml(b)}${fleetDetails(d, [])}`;
      techLine(`The bridge answered the board’s read without a list.${reload}`);
      bind(); return;
    }
    const c = d.counts || {};
    // Every count comes from the session list; an answer without one counts
    // nothing (a count the answer did not carry is ?, never 0).
    const hasList = Array.isArray(d.peers);
    const peers = (boardRows(d) || []).slice().sort(sortPeers);
    const asOfMs = tsOf(d.asOf);
    const groups = { needsOk: [], working: [], finished: [], quiet: [], unknown: [] };
    for (const p of peers) groups[bucketOf(p)].push(p);
    // The first stalled row, for the needs-your-OK pin (a phone, while the drawer or a sheet covers it).
    const n0 = groups.needsOk[0];
    shared.need = n0 ? { sid: n0.sessionId, name: n0.name || n0.short || 'A session', began: stateBegan(n0, asOfMs) } : null;
    const n = {}; for (const k of BUCKETS) n[k] = groups[k].length;
    rowsBy.clear();

    // The sentence: what needs him first, then what is working and what finished.
    let sentence;
    const amb = n.needsOk > 0;
    if (!hasList) sentence = '<b>This read carried no session list.</b> Nothing is counted or listed here.';
    else {
      const tail = [];
      if (n.working) tail.push(n.working === 1 ? 'one session is working' : `${nw(n.working)} are working`);
      if (n.finished) tail.push(`${nw(n.finished)} finished and ${n.finished === 1 ? 'is' : 'are'} waiting for you`);
      const rest = tail.length ? ` ${cap1st(tail.join('; '))}.` : ` Nothing is working, and nothing finished in the last ${FINISHED_MAX_S / 3600} hours.`;
      const one = groups.needsOk[0];
      const head = !amb ? 'Nothing needs your OK.' : n.needsOk === 1 ? `${one.name ? esc(one.name) : 'One session'} needs your OK.` : `${nw(n.needsOk, true)} sessions need your OK.`;
      sentence = `<b>${head}</b>${rest}`;
    }
    const count = !hasList ? '?' : peers.length;
    const noun = count === 1 ? 'session' : 'sessions';
    // The read line: the count and the read's age, nothing more. A new read
    // repaints it in place; its length never grows past one line.
    const read = Number.isFinite(asOfMs) ? `${esc(count)} ${noun} · updated <span data-tick="${asOfMs}">${esc(agoS(asOfMs))}</span>` : `${esc(count)} ${noun} · read time not in the reply`;
    techLine(`${esc(count)} ${noun} on ${esc(d.machineId || S.machine || '?')}, read by the bridge${Number.isFinite(asOfMs)
      ? ` at ${esc(clockHm(asOfMs))}${d.cached ? ' from its cache' : ', fresh'}, <span data-tick="${asOfMs}">${esc(agoS(asOfMs))}</span>` : ' (its read time was not in the reply)'}. Reading the board uses no turn.${reload}`);
    updateCarlBadge(hasList ? peers : null);

    // The board is a phone's home screen (Lenny, 2026-10-08: "app cards, like
    // a phone… notification tickers on it… a big light-up icon when it's
    // working"). One tile per session: its brand's icon, its name, a one-word
    // state. Working = a light running round the icon. Needs your OK = an
    // amber "!" badge. A reply you haven't opened = a red badge, and a bell
    // that rings when it lands. Quiet = a dimmed icon in its own row below.
    // A tap opens the tile's card under the grid: its last words and its Peek.
    // A reply that just landed rings its bell once: a Finished tile whose last
    // words are newer than they were at the last draw (never on the first draw).
    for (const p of groups.finished) {
      const t = tsOf(p.lastMessage && p.lastMessage.ts);
      const prev = lastTs.get(p.sessionId);
      if (drawn && Number.isFinite(t) && !(prev >= t) && isUnread(p)) ring(p.sessionId);
    }
    lastTs.clear();
    for (const p of peers) { const t = tsOf(p.lastMessage && p.lastMessage.ts); if (Number.isFinite(t)) lastTs.set(p.sessionId, t); }
    drawn = true;
    // Mothership chats belong in the visible grid even when idle. Terminal
    // history alone lives behind Quiet; otherwise a renamed GPT card vanishes
    // from the phone's folded sidebar despite being present in fleet.list.
    const quietCards = groups.quiet.filter(p => p.kind === 'card');
    const quietTerminal = groups.quiet.filter(p => p.kind !== 'card');
    const live = [...groups.needsOk, ...groups.working, ...groups.finished, ...quietCards];
    const tileHtml = (p, k) => {
      rowsBy.set(p.sessionId, { p, k });
      const br = BRANDS[brandOf(p)];
      const began = stateBegan(p, asOfMs);
      const unread = k === 'finished' && isUnread(p);
      const badge = k === 'needsOk' ? '<b class="ap-badge amb">!</b>' : unread ? '<b class="ap-badge">1</b>' : '';
      const sub = k === 'unknown' ? 'Activity unknown' : k === 'working' ? 'Working' : k === 'needsOk' ? 'Needs you' : k === 'finished' ? (unread ? 'New reply' : 'Replied') : 'Quiet';
      const age = rowAgeText(k, began, p);
      const provider = boardProvider(p);
      const work = isLarryBoardRow(p) ? 'WORK' : p.badge;
      const identity = `${br.label}${provider ? ` / ${provider.label}` : ''}${work ? ` / ${work}` : ''}`;
      const providerArt = provider ? getProviderLogoSvg(provider.key, 40) : '';
      const art = brandOf(p) === 'lmt' && provider ? `<span class="ap-provider-main" aria-hidden="true">${providerArt}</span>` : br.img ? `<img src="/img/brands/${br.img}.png" alt="" loading="lazy" decoding="async">` : `<span class="ap-mono">${esc(br.mono)}</span>`;
      const ring = k === 'working' || k === 'needsOk' ? `<i class="ap-ring" style="animation-delay:${-(Date.now() % 1400)}ms"></i>` : '';
      const rang = ringing.has(p.sessionId) ? ' ring' : '';
      const opens = shared.openChat ? chatRouteOf(p) : null;
      return `<button class="ap-tile${sel === p.sessionId ? ' sel' : ''}${rang}" data-b="${k}" data-sid="${esc(p.sessionId)}" data-tile${opens ? ` data-opens="${esc(opens)}"` : ''}
          aria-label="${esc(`${p.name || p.short || 'unnamed'} / ${identity} / ${stateWords(p,k)}${opens ? ' / opens its chat' : ''}`)}" title="${esc(`${p.name || p.short || 'unnamed'} — ${identity}, ${stateWords(p, k)}${age ? ` (${age})` : ''}${opens ? ' — tap to open its chat' : ''}`)}" aria-pressed="${sel === p.sessionId}">
        <span class="ap-icon"${k === 'working' ? ` style="animation-delay:${-(Date.now() % 2400)}ms"` : ''}>${ring}${art}${provider && brandOf(p) !== 'lmt' ? `<span class="ap-provider-badge" aria-hidden="true">${getProviderLogoSvg(provider.key,18)}</span>` : ''}${badge}${work ? `<b class="ap-work">${esc(work)}</b>` : ''}<span class="ap-bell" aria-hidden="true">${BELL}</span></span>
        <span class="ap-name">${esc(p.name || p.short || 'unnamed')}</span>
        <span class="ap-sub"><span class="st">${p.kind === 'card' ? 'Mothership · ' : p.owner === 'lenny' ? 'Terminal · ' : ''}${esc(sub)}</span>${age && k !== 'quiet' ? `<span class="sep"> · </span><span class="age" data-short${Number.isFinite(began) ? ` data-since="${began}" data-k="${k}"` : ''}>${esc(age.replace(/^(for|waiting) /, ''))}</span>` : ''}</span>
      </button>`;
    };
    const tiles = (list) => list.map((p) => tileHtml(p, bucketOf(p))).join('');
    // The open tile's card: whose it is, its last words in full, its Peek.
    const selRow = sel ? peers.find((p) => p.sessionId === sel) : null;
    if (sel && !selRow) sel = null;
    const detailHtml = () => {
      if (!selRow) return '';
      const p = selRow; const k = bucketOf(p); const br = BRANDS[brandOf(p)];
      if(p.externalReadOnly) return `<article class="wt-sess open ap-detail" data-native-details data-sid="${esc(p.sessionId)}"><div class="ap-dh"><span class="ap-dname">${esc(p.name)}</span><button class="wt-btn sm ghost" data-close-tile>Close</button></div><p>Codex owns this session. Activity unknown.</p><p>Read-only details. Messaging and process controls are unavailable here.</p><dl class="wt-dl"><dt>Native session</dt><dd>${esc(p.nativeSessionId)}</dd><dt>Evidence</dt><dd>${esc(p.identityBasis)}</dd><dt>Process</dt><dd>${esc(String(p.pid))}</dd></dl></article>`;
      const lm = p.lastMessage;
      const msg = lm && lm.text ? `<q>“${esc(lm.text)}”</q>` : p.lastMessageError ? `<span class="wt-amb">${esc(p.lastMessageError)}</span>` : '<span class="wt-none">No last words yet.</span>';
      return `<article class="wt-sess open ap-detail" data-b="${k}" data-sid="${esc(p.sessionId)}">
        <div class="ap-dh"><span class="ap-dname">${esc(p.name || p.short || 'unnamed')}</span><span class="ap-dbrand">${esc(p.kind === 'card' && p.agent !== 'fieldagent' ? `${providerWord(p.provider)} worker` : br.label)} · ${esc(stateWords(p, k))}</span>${coverageMark(p)}${p.agent === 'fieldagent' ? '<a class="ap-go" href="#/fieldagent">Open his tab →</a>' : ''}<button class="wt-btn sm ghost" data-close-tile>Close</button></div>
        <div class="wt-sess-msg">${msg}</div>
        <div class="wt-peek-body wt-fold open"><div>${peekInner(p, k)}</div></div>
      </article>`;
    };
    const quietOpen = unfolded;   // starts folded on a phone, open on a desk (unfolded's own start); his tap holds across reads
    const selIn = (list) => !!selRow && list.includes(selRow);
    el.innerHTML = `${houseHtml(sentence, read, amb, true)}
      ${d.status === 'partial' ? `<p class="wt-lead wt-amb">${esc(d.reason || '(partial without a reason)')}</p>` : ''}
      <div class="wt-board ap-board">${!hasList ? ''
        : peers.length ? `${live.length ? `<div class="ap-grid">${tiles(live)}</div>${selIn(live) ? detailHtml() : ''}` : '<p class="wt-lead">Nothing is working and nothing new came back.</p>'}
          ${groups.unknown.length ? `<section class="ap-quiet"><h3>Activity unknown <b>${groups.unknown.length}</b></h3><div class="ap-grid sm">${tiles(groups.unknown)}</div>${selIn(groups.unknown) ? detailHtml() : ''}</section>` : ''}
          ${quietTerminal.length ? `<div class="ap-quiet${quietOpen ? '' : ' folded'}"><button class="ap-qh" data-unfold aria-expanded="${quietOpen}">Quiet <b>${quietTerminal.length}</b>${ICON.chev}</button>
            <div class="ap-grid sm">${tiles(quietTerminal)}</div>${selIn(quietTerminal) ? detailHtml() : ''}</div>` : ''}`
        : `<p class="wt-lead">No sessions in this read.${b.elevated === false ? ' This reader can’t see sessions running as administrator.' : ''}</p>`}</div>`;
    // The reader's lines and the sources fold live in Technical.
    if (techEl) techEl.innerHTML = `${footHtml(b)}${fleetDetails(d, peers)}`;
    bind();
  };

  // The one plumbing line the board keeps: which reader produced it.
  const footHtml = (b) => {
    const il = b.il || 'unknown';
    const cls = b.elevated === true ? '' : b.elevated === false ? 'bad' : 'warn';
    const fault = b.elevated === true ? '' : ' That is a fault: it can\u2019t see sessions running elevated.';
    return `<p class="wt-foot ${cls}">Read by the bridge at ${esc(il)} integrity.${fault} Sessions that need your OK sort first.</p>
      <p class="wt-foot">Finished, your move means a session was heard ending a reply in the last ${FINISHED_MAX_S / 3600} hours. Older ones, and sessions that can’t be heard, sit under Quiet with their last words.</p>
      <p class="wt-foot">This board only reads. Nothing here closes, messages or changes a session.</p>`;
  };
  // Sources, the RC/owner counts, unregistered processes and each row's pid /
  // memory / start / folder / id: all still drawn, folded.
  let fdOpen = false;
  const fleetDetails = (d, peers) => {
    const src = d.sources || {};
    const okW = (s) => (s && s.ok ? 'ok' : 'failed');
    const aj = src.agentsJson || {}; const rg = src.registry || {}; const pr = src.procs || {};
    const c = d.counts || {};
    const unreg = Array.isArray(d.unregistered) ? d.unregistered : [];
    const rows = [
      ['agents --json', `${okW(aj)}, ${num(aj.ms)} ms, ${num(aj.count)} rows${aj.error ? ` \u2014 ${aj.error}` : ''}`],
      ['Session registry', `${okW(rg)}, ${num(rg.count)} files${rg.unreadable ? `, ${rg.unreadable} unreadable` : ''}${c.staleRegistry ? `, ${c.staleRegistry} with no live process` : ''}${rg.error ? ` \u2014 ${rg.error}` : ''}`],
      ['Process table', `${okW(pr)}, ${num(pr.count)} claude.exe${pr.error ? ` \u2014 ${pr.error}` : ''}`],
      ['Last message', src.lastMessage || '\u2014'],
      ['Reader', (d.bridge && d.bridge.reader) || '\u2014'],
      ['Counts', `${num(c.busy)} busy, ${num(c.idle)} idle, ${num(c.shell)} shell, ${num(c.waiting)} waiting (overlaps busy); ${num(c.lenny)} yours, ${num(c.bridge)} Mothership, ${num(c.agentBridge)} Hub agent; ${num(c.rcLinked)} Remote Control linked${c.unregistered ? `; ${c.unregistered} unregistered claude.exe` : ''}${c.ambiguousNames ? `; ${c.ambiguousNames} name collision${c.ambiguousNames === 1 ? '' : 's'}` : ''}`],
      ['Read', `${d.machineId || S.machine || '?'}, as of ${clock(d.asOf)}${d.cached ? ', cached' : ''}`],
    ];
    // Each session's hook line: its coverage, its last event, where its quote
    // came from, prompts typed since its last reply, and how it ended.
    const hookLine = (p) => {
      const hc = p.hookCoverage;
      if (!hc || typeof hc !== 'object') return '';
      const le = p.lastEvent;
      const parts = [`hooks ${hc.state || '?'}${hc.basis ? ` (${hc.basis})` : ''}`];
      if (le && le.event) parts.push(`last ${le.event} ${clock(le.at)}`);
      if (p.lastMessage && p.lastMessage.source) parts.push(`message via ${p.lastMessage.source}`);
      if (p.waiting || p.waitingType) parts.push(`waiting ${p.waitingType || '(no type sent)'}${typeof p.waiting === 'string' && p.waiting ? `: ${p.waiting}` : ''}`);
      if (Number.isFinite(p.promptsSinceLastStop) && p.promptsSinceLastStop > 0) parts.push(`${p.promptsSinceLastStop} prompt${p.promptsSinceLastStop === 1 ? '' : 's'} since its last reply`);
      if (p.mixed === true) parts.push('mixed');
      if (p.ended && typeof p.ended === 'object') parts.push(`ended ${p.ended.reason || '?'} ${clock(p.ended.at)}`);
      return ` \u00b7 ${parts.join(' \u00b7 ')}`;
    };
    const per = peers.map((p) => `${p.name || '(no name)'} \u00b7 ${p.short || p.sessionId} \u00b7 pid ${p.pid ?? '\u2014'} \u00b7 ${p.memMb != null ? `${p.memMb} MB` : 'mem unknown'} \u00b7 started ${clock(p.startedAt)} \u00b7 ${p.kind || '?'}${p.rcLinked ? ' \u00b7 RC' : ''}${p.cwd ? ` \u00b7 ${shortCwd(p.cwd)}` : ''}${hookLine(p)}`);
    return `<div class="wt-block" id="wtFleetDet"><button class="wt-det-toggle" data-fdet aria-expanded="${fdOpen}">
        <span><span class="wt-title" style="display:block">Where this list comes from</span><span class="wt-meta">Sources, counts and each session\u2019s process</span></span>${ICON.chev}</button>
      <div class="wt-fold${fdOpen ? ' open' : ''}" data-plumbing><div>
        <dl class="wt-dl">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
        ${coverageHtml(d, peers)}
        ${unreg.length ? `<div class="wt-raw-h">Unregistered claude.exe (not closeable from here)</div><pre class="wt-raw">${esc(unreg.map((u) => `pid ${u.pid} \u00b7 ${num(u.memMb)} MB \u00b7 ${u.why || ''}`).join('\n'))}</pre>` : ''}
        ${per.length ? `<div class="wt-raw-h">Each session</div><pre class="wt-raw">${esc(per.join('\n'))}</pre>` : ''}
      </div></div></div>`;
  };

  // Hook coverage, inside the same fold: the three counts, the names that
  // can't be heard with their basis word for word, and the event bus. Its on /
  // off and reason come from fleet.list's sources.events ({active, reason});
  // its folder, drained count and bad lines (and the on/off itself, when the
  // read carried no sources.events) from fleet.events {limit:1}, asked once
  // per read and only while this fold is open. A bridge that answers
  // "unknown type" predates the bus: it is asked once, never again, and the
  // block keeps its one plain sentence instead of question marks.
  let busRead = null;             // { r, at } — the last fleet.events reply (or its failure)
  let busAsking = false;
  let busUnsupported = false;     // the bridge said "unknown type fleet.events"
  const busFull = (b) => !!b && b.dir != null && b.drained !== undefined && b.badLines !== undefined;
  const busMerged = (src) => {
    const a = busOf(src); const b = busRead ? busOf(busRead.r) : null;
    if (!a) return b;
    if (!b) return a;
    return { active: a.active, reason: a.reason, dir: a.dir ?? b.dir, drained: a.drained ?? b.drained, badLines: a.badLines ?? b.badLines };
  };
  const coverageHtml = (d, peers) => {
    const c = d.counts || {};
    const src = (d.sources || {}).events;
    const any = peers.some((p) => covState(p));
    const counted = ['hookReported', 'hookNoneYet', 'hookNoCoverage'].some((k) => Number.isFinite(c[k]));
    const head = '<div class="wt-raw-h">Hook coverage</div>';
    if (!any && !counted && !src && !busRead) return `${head}<p class="wt-meta" style="margin-top:6px">This bridge does not report hook coverage (it predates the event bus).</p>`;
    // A count the answer did not carry comes from the list, like the chips; no list, no number.
    const cnt = (k, st) => (Number.isFinite(c[k]) ? c[k] : any ? peers.filter((p) => covState(p) === st).length : NaN);
    const bus = busMerged(src);
    // The bus is off and no row was heard: nothing was counted, so say why.
    const busOff = !!bus && bus.active === false && !any;
    const busWord = !bus ? (busAsking ? 'reading…' : 'not reported')
      : bus.active === true ? `watching ${bus.dir ? shortCwd(bus.dir) : '(folder not named)'}` : `OFF: ${bus.reason || '(no reason given)'}`;
    const rows = [
      ['Sessions', busOff ? 'not read — the event bus is off'
        : `${num(cnt('hookReported', 'reported'))} heard, ${num(cnt('hookNoneYet', 'none-yet'))} nothing yet, ${num(cnt('hookNoCoverage', 'no-hook-coverage'))} can’t be heard`],
      ['Event bus', busWord],
      ['Bus read', bus ? `${num(bus.drained)} drained from the cursor at start, ${num(bus.badLines)} bad line${bus.badLines === 1 ? '' : 's'}${busRead ? `; fleet.events at ${clock(busRead.at)}` : ''}` : '—'],
    ];
    const deaf = peers.filter((p) => covState(p) === 'no-hook-coverage');
    return `${head}<dl class="wt-dl" style="margin-top:6px">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      ${deaf.length ? `<div class="wt-raw-h">Can’t be heard</div><pre class="wt-raw">${esc(deaf.map((p) => `${p.name || p.short || p.sessionId} — ${p.hookCoverage.basis || '(no basis given)'}`).join('\n'))}</pre>` : ''}`;
  };
  const askBus = async () => {
    const d = data;
    if (busAsking || busUnsupported || !fdOpen || !d || d.ok !== true || busFull(busOf((d.sources || {}).events))) return;
    busAsking = true;
    try {
      const r = await req('fleet.events', { limit: 1 }, 15000);
      if (r && /unknown type/.test(String(r.error || r.reason || ''))) { busUnsupported = true; busRead = null; } else busRead = { r, at: Date.now() };
    } catch (e) {
      if (/unknown type/.test((e && e.message) || String(e))) { busUnsupported = true; busRead = null; } else busRead = { r: { ok: false, reason: reqErrorText(e, 'fleet.events') }, at: Date.now() };
    } finally { busAsking = false; }
    if (el.isConnected && fdOpen) draw();
  };

  const peek = async (sid, lines) => {
    let r = null; let html;
    try { r = await req('fleet.peek', { sessionId: sid, lines }, 30000); html = peekHtml(r, lines); } catch (e) {
      html = `<div class="wt-convo"><p class="wt-rd">${esc(reqErrorText(e, 'fleet.peek'))}</p></div>`;
    }
    peeks.set(sid, html);
    const art = [...el.querySelectorAll('.wt-sess')].find((a) => a.dataset.sid === sid);
    const tail = art && art.querySelector('.wt-pk-tail');
    if (tail && openSet.has(sid)) { tail.innerHTML = html; bindPeek(art, sid); }
  };
  const bindPeek = (art, sid) => { const m = art.querySelector('[data-more]'); if (m) m.onclick = () => peek(sid, PEEK_MAX); };
  // A tap on a tile opens its card under the grid (and marks its reply read);
  // a tap on the open tile, or Close, shuts it. Peek reads fresh on every open.
  const pick = (sid) => {
    // In Carl's sidebar a tile with a chat of its own opens that chat (the main pane); the card is for the rest.
    const rd0 = sid ? rowsBy.get(sid) : null;
    const route = rd0 && shared.openChat ? chatRouteOf(rd0.p) : null;
    if (route) { shared.openChat(route, rd0.p); return; }
    if (sid === sel) sid = null;
    const prev = sel;
    sel = sid;
    openSet.clear();
    if (sid) {
      openSet.add(sid);
      const rd = rowsBy.get(sid);
      const t = rd ? tsOf(rd.p.lastMessage && rd.p.lastMessage.ts) : NaN;
      if (Number.isFinite(t)) { seenTs[sid] = t; keepSeen(seenTs); }
    }
    draw();
    const want = sid || prev;
    const back = want ? [...el.querySelectorAll('.ap-tile')].find((t) => t.dataset.sid === want) : null;
    if (back) back.focus({ preventScroll: true });
    if (sid && !rowsBy.get(sid)?.p.externalReadOnly) peek(sid, PEEK_FIRST);
  };
  function bind() {
    // The Watcher's chip is one persistent node, put back after every repaint
    // (except while the rules sheet holds it above the scrim).
    const slot = el.querySelector('[data-wchip-slot]');
    if (slot && wchip && !shared.sheetOpen) slot.replaceWith(wchip);
    for (const host of [el, techEl, techRead]) {
      const r = host && host.querySelector('[data-reload]'); if (r) r.onclick = () => load(true);
    }
    const u = el.querySelector('[data-unfold]');
    if (u) u.onclick = () => { unfolded = !unfolded; u.setAttribute('aria-expanded', String(unfolded)); u.parentElement.classList.toggle('folded', !unfolded); };
    const ff = el.querySelector('[data-fold-fin]');
    if (ff) ff.onclick = () => { finOpen = !finOpen; keepFold(FIN_KEY, finOpen); ff.setAttribute('aria-expanded', String(finOpen)); ff.parentElement.classList.toggle('folded', !finOpen); if (shared.onBoard) shared.onBoard(); };
    const fd = techEl && techEl.querySelector('[data-fdet]');
    if (fd) fd.onclick = () => { fdOpen = !fdOpen; fd.setAttribute('aria-expanded', String(fdOpen)); fd.nextElementSibling.classList.toggle('open', fdOpen); askBus(); };
    el.querySelectorAll('[data-tile]').forEach((t) => { t.onclick = () => pick(t.dataset.sid); });
    const cl = el.querySelector('[data-close-tile]');
    if (cl) cl.onclick = () => pick(null);
    el.querySelectorAll('.wt-sess.open').forEach((art) => bindPeek(art, art.dataset.sid));
    if (shared.onBoard) shared.onBoard();
    if (shared.wantRow && rowsBy.has(shared.wantRow) && shared.showRow) { const w = shared.wantRow; shared.wantRow = null; setTimeout(() => shared.showRow(w), 0); }
  }

  shared.redrawBoard = () => draw();
  // The pin's "Show it": the tile's card open and in view (Quiet unfolded first).
  shared.showRow = (sid) => {
    const rd = rowsBy.get(sid);
    if (!rd) return;
    if (rd.k === 'quiet') unfolded = true;
    if (sel !== sid) pick(sid);
    const art = el.querySelector('.ap-detail');
    if (art) art.scrollIntoView({ block: 'center' });
  };

  /* One read in flight at a time; triggers that land mid-read queue ONE more,
     so every answer is drawn and a busy machine cannot starve the screen. */
  let inflight = false;
  let again = false;
  let againFresh = false;
  const load = async (fresh = false) => {
    if (!el.isConnected) return;
    if (!S.online) { draw(); return; }
    if (inflight) { again = true; againFresh = againFresh || fresh; return; }
    inflight = true;
    try {
      data = await req('fleet.list', fresh ? { fresh: true } : {}, 40000); failure = null;
    } catch (e) {
      // No socket yet (a cold load) or a dropped one: nothing was read, so the
      // last read stays on screen (its age keeps ticking) and the snapshot that
      // follows the reconnect reads again. Any other error is the board's.
      if (!/^(not connected|disconnected)/.test((e && e.message) || '')) { data = null; failure = reqErrorText(e, 'fleet.list'); }
    } finally { inflight = false; }
    if (!el.isConnected) return;
    draw();
    askBus();
    if (again) { const f = againFresh; again = false; againFresh = false; load(f); }
  };

  // The bridge broadcasts fleet.changed when the session registry moves (and
  // has already dropped its cache), and fleet.event for every hook event it
  // applies. Both feed one read a second after the first of a burst: a timer
  // already set is left alone, so a steady stream of events still reloads
  // once a second instead of never.
  let deb = null;
  const soon = (m) => {
    if (m && m.machine && S.machine && m.machine !== S.machine) return;
    if (deb) return;
    deb = setTimeout(() => { deb = null; load(false); }, 1000);
  };
  // The read line's age (and Technical's) ticks every second, rewriting only
  // the nodes whose words changed; row ages and "heard N min ago" every 30 s,
  // so none goes stale between reads. Nothing here changes a line's height.
  const secTick = setInterval(() => [el, techRead].forEach((host) => host && host.querySelectorAll('[data-tick]').forEach((e) => { const v = agoS(Number(e.dataset.tick)); if (e.textContent !== v) e.textContent = v; })), 1000);
  const heardTick = setInterval(() => {
    el.querySelectorAll('[data-heard]').forEach((e) => { e.textContent = heardWords(Number(e.dataset.heard)); });
    el.querySelectorAll('[data-since]').forEach((e) => { const k = e.dataset.k; const t = rowAgeText(k === 'ago' ? 'finished' : k, Number(e.dataset.since)); e.textContent = e.dataset.short != null ? t.replace(/^(for|waiting) /, '') : t; });
  }, 30000);
  const onMq = () => draw();
  if (mqPhone.addEventListener) mqPhone.addEventListener('change', onMq);
  subs.push(on('fleet.changed', soon), on('fleet.event', soon), on('snapshot', soon), on('machine.offline', () => draw()), () => {
    clearTimeout(deb); clearInterval(heardTick); clearInterval(secTick);
    if (mqPhone.removeEventListener) mqPhone.removeEventListener('change', onMq);
  });
  draw();
  load(false);
}

/* ---------------------------------------------------------------- render -- */

// CARL’s name and mark come from carl-desk.js (one place).
const EYE_BIG = `<svg class="wt-eye-svg" viewBox="0 0 200 110" aria-hidden="true">
  <defs>
    <clipPath id="wtEyeClip"><path d="M8 55C44 5 156 5 192 55C156 105 44 105 8 55Z"/></clipPath>
    <radialGradient id="wtEyeIris" cx=".5" cy=".5" r=".5"><stop class="s0" offset="0"/><stop class="s1" offset=".42"/><stop class="s2" offset=".78"/><stop class="s3" offset="1"/></radialGradient>
  </defs>
  <g clip-path="url(#wtEyeClip)">
    <rect class="wt-eye-white" width="200" height="110"/>
    <g class="wt-eye-iris"><circle class="wt-eye-i" cx="100" cy="55" r="30"/><circle class="wt-eye-p" cx="100" cy="55" r="13"/><circle class="wt-eye-g" cx="89" cy="44" r="5"/></g>
    <rect class="wt-eye-lid up" x="-10" y="-120" width="220" height="120"/>
    <rect class="wt-eye-lid lo" x="-10" y="110" width="220" height="120"/>
    <path class="wt-eye-seam" d="M14 56Q100 78 186 56"/>
  </g>
  <path class="wt-eye-rim" d="M8 55C44 5 156 5 192 55C156 105 44 105 8 55Z"/>
</svg>`;
const EYE_SMALL = '<svg class="wt-eyei" viewBox="0 0 22 22" aria-hidden="true"><circle class="ring" cx="11" cy="11" r="9"/><circle class="core" cx="11" cy="11" r="3.2"/></svg>';

/* ------------------------------------------------------ the CARL tab -- */

// The tab’s icon (CARL_TAB_ICO) and its styles live in carl-desk.js; the badge
// is the board’s count, so it stays here.

// The badge on the orb: the open-session count from the board's own list, its
// colour the highest state on it — amber when a row needs his OK, blue when
// one is working, green otherwise. A list nobody has (never read, the PC
// offline, a failed read, an answer with no list) hides the badge: never a 0
// for a count nobody read. Fed by the board after every fleet read, and by
// app.js's own light read while this tab is not mounted. Called with no
// argument it repaints the last answer (after the tab bar is redrawn).
let badgeRows;
export function updateCarlBadge(rows) {
  if (rows !== undefined) badgeRows = Array.isArray(rows) ? rows : null;
  const b = document.getElementById('carlBadge');
  if (!b) return;
  const list = badgeRows;
  if (!Array.isArray(list) || !list.length) {
    b.hidden = true; b.textContent = ''; b.className = 'badge'; b.removeAttribute('title');
    return;
  }
  const n = { needsOk: 0, working: 0, finished: 0, quiet: 0 };
  for (const p of list) n[bucketOf(p)] += 1;
  const tone = n.needsOk ? 'amb' : n.working ? 'blue' : 'green';
  const cls = `badge carl-${tone}`;
  if (b.className !== cls) b.className = cls;
  const t = list.length > 99 ? '99+' : String(list.length);
  if (b.textContent !== t) b.textContent = t;
  b.title = `${list.length} open session${list.length === 1 ? '' : 's'}: ${n.needsOk} need${n.needsOk === 1 ? 's' : ''} your OK, ${n.working} working, ${n.finished} finished, ${n.quiet} quiet`;
  b.hidden = false;
}

/* ------------------------------------------------------- Technical -- */

// The folded section at the very bottom: closed by default, remembered per
// device. shared.openTech(true) opens it (for "See the N steps") and says
// whether it had to.
function mountTech(root, shared) {
  const tg = root.querySelector('[data-tech]');
  const fold = root.querySelector('#wtTechFold');
  let open = readFold(TECH_KEY, false);
  const paint = () => { tg.setAttribute('aria-expanded', String(open)); fold.classList.toggle('open', open); };
  paint();
  tg.onclick = () => { open = !open; keepFold(TECH_KEY, open); paint(); };
  // Opened for him ("See the N steps") it stays open this view only: the
  // remembered fold is what his own taps chose.
  shared.openTech = (on) => {
    if (open === !!on) return false;
    open = !!on; paint();
    return true;
  };
}

/* ------------------------------------------------------ CARL on this tab -- */

// His chip in the strip (phone) and "Chat with CARL →" in the house head
// (desk): both are links to his chat (#/talk). Their state word and mark come
// from carl-desk.js's light reader (op.status, then the op.event state
// frames — no turn), the same one the Sessions page's pinned row reads.
// Technical keeps his usage meter line. data-ck-ready marks the first answer.
function mountCarlChip(root, subs, shared) {
  const wtView = root.querySelector('.wt-view');
  const chip = root.querySelector('#wtStripC');
  const techCarl = root.querySelector('#wtTechCarl');
  let live = false;
  const meterLine = (u) => {
    const pct = (v) => (Number.isFinite(v) ? `${Math.round(v)}%` : '?');
    const at = u ? tsOf(u.at) : NaN;
    const age = Number.isFinite(at) ? `read <span data-ck-usage="${at}">${esc(meterAge(at))}</span>` : 'not read yet';
    return `${DESK_NAME}’s usage meter (5h ${esc(pct(u && u.pct5h))} · 7d ${esc(pct(u && u.pct7d))}) was ${age}. Asking ${DESK_NAME} uses one turn; reading the board uses none.`;
  };
  const paint = (w) => {
    if (!wtView || !wtView.isConnected) return;
    for (const host of [chip, root.querySelector('#wtChatLink')]) if (host && host.dataset.cs !== w.cs) host.dataset.cs = w.cs;
    if (chip) {
      const st = chip.querySelector('.st');
      if (st.textContent !== w.short) st.textContent = w.short;
      const al = `${DESK_NAME}, ${w.short}. Open his chat`;
      if (chip.getAttribute('aria-label') !== al) chip.setAttribute('aria-label', al);
    }
    if (techCarl) { const h = meterLine(w.usage); if (techCarl.dataset.v !== h) { techCarl.dataset.v = h; techCarl.innerHTML = h; } }
    if (w.read) {
      wtView.dataset.ckReady = '1';
      // His mark changes state with motion only once the view is live: a load paints its first state at rest.
      if (!live) { live = true; requestAnimationFrame(() => requestAnimationFrame(() => wtView.classList.add('ck-live'))); }
    }
  };
  subs.push(watchCarl(paint));
  // The desk link is redrawn with the house on every read: paint it again after each draw.
  const prev = shared.onBoard;
  shared.onBoard = () => { if (prev) prev(); paint(carlNow()); };
  // "read 41 s ago" stays true between reads ("just now" under 5 s).
  const tick = setInterval(() => {
    if (!techCarl || !techCarl.isConnected) return;
    techCarl.querySelectorAll('[data-ck-usage]').forEach((e) => { const v = meterAge(Number(e.dataset.ckUsage)); if (e.textContent !== v) e.textContent = v; });
  }, 1000);
  subs.push(() => clearInterval(tick));
}
// How long ago the meter was read: "just now" under 5 s, then "41 s ago".
const meterAge = (at) => { const s = (Date.now() - at) / 1000; return s < 5 ? 'just now' : `${dur(s)} ago`; };

// The needs-your-OK pin (phone only): laid over the page under the strip while
// an app sheet (the bell, the machine picker, a confirm) covers the amber
// tile — never in the flow, so showing it moves nothing. A tile merely
// scrolled away gets no pin (the house sentence says it); a desk never gets
// one. "Show it" closes the sheet the way its backdrop does, then opens the
// tile's card. Its "Waiting N" keeps itself true every second.
function mountNeedPin(root, subs, shared) {
  const pinEl = root.querySelector('#ckPin');
  const host = document.getElementById('sheetHost');
  const mqDesk = window.matchMedia('(min-width: 1100px)');
  if (!pinEl) return;
  const update = () => {
    if (!pinEl.isConnected) return;
    const need = shared.need;
    const row = need ? [...root.querySelectorAll('#wtFleet .ap-tile')].find((a) => a.dataset.sid === need.sid) : null;
    const appSheet = !!(host && host.children.length);
    const show = !!need && !!row && !mqDesk.matches && appSheet;
    if (show) {
      const age = Number.isFinite(need.began) ? `Waiting <span data-ck-for="${need.began}">${esc(dur((Date.now() - need.began) / 1000))}</span>. ` : '';
      const h = `<span class="ck-g" aria-hidden="true"></span><span class="nx"><b>${esc(need.name)} needs your OK</b>${age}Nothing in it moves until you answer.</span><button class="ck-btn sm" data-ck-show>Show it</button>`;
      if (pinEl.dataset.sid !== need.sid || pinEl.hidden) { pinEl.innerHTML = h; pinEl.dataset.sid = need.sid; }
      pinEl.querySelector('[data-ck-show]').onclick = () => {
        const back = host && host.querySelector('.sheet-back');
        if (back) back.click(); else if (host) host.innerHTML = '';
        setTimeout(() => shared.showRow && shared.showRow(need.sid), 60);
      };
    }
    if (pinEl.hidden === show) pinEl.hidden = !show;
  };
  const prev = shared.onBoard;
  shared.onBoard = () => { if (prev) prev(); update(); };
  const mo = host && 'MutationObserver' in window ? new MutationObserver(update) : null;
  if (mo) mo.observe(host, { childList: true });
  const onMq = () => update();
  if (mqDesk.addEventListener) mqDesk.addEventListener('change', onMq);
  const tick = setInterval(() => {
    if (pinEl.hidden) return;
    pinEl.querySelectorAll('[data-ck-for]').forEach((e) => { const v = dur((Date.now() - Number(e.dataset.ckFor)) / 1000); if (e.textContent !== v) e.textContent = v; });
  }, 1000);
  subs.push(() => { if (mo) mo.disconnect(); clearInterval(tick); if (mqDesk.removeEventListener) mqDesk.removeEventListener('change', onMq); });
  update();
}

export function render(el, args = [], opts = {}) {
  injectCss();
  injectCarlCss();
  el.innerHTML = `
    <div class="wt-view">
      <div class="wt-stick" id="wtStick">
        <div class="wt-band" id="wtBand" hidden role="alert" aria-live="assertive"></div>
        <div class="ck-pin" id="ckPin" hidden role="status"></div>
        <div class="wt-strip" id="wtStrip">
          <a class="wt-who l" id="wtStripC" href="#/talk" data-cs="notstarted" aria-label="${DESK_NAME}: open his chat">${CARL_MARK}<span class="tx"><span class="nm">${DESK_NAME}</span><span class="st" aria-live="polite">Reading…</span></span></a>
          <div class="wt-who w" id="wtStripW" data-ap="off" role="group" aria-label="The Watcher"><button class="wgo" data-wgo aria-label="The Watcher: go to its section">${EYE_SMALL}<span class="tx"><span class="nm">The Watcher</span><span class="st" aria-live="polite">Reading…</span></span></button></div>
        </div>
        <div class="wt-presence" id="wtPresence" aria-hidden="true"></div>
      </div>
      <div class="wt-page">
        <section class="wt-fleet" id="wtFleet" aria-label="Sessions"></section>
        <section class="wt-watcher" id="wtWatch" aria-label="The Watcher">
          <div class="wt-hero" id="wtHero" data-ap="off"></div>
          <section class="wt-block" id="wtLook" hidden></section>
        </section>
        <section class="wt-tech" id="wtTech" aria-label="Technical">
          <button class="wt-det-toggle" data-tech aria-expanded="false" aria-controls="wtTechFold">
            <span><span class="wt-title" style="display:block">Technical</span><span class="wt-meta">For when something isn’t working: proof runs, where the list comes from, the events log, the raw replies</span></span>${ICON.chev}</button>
          <div class="wt-fold" id="wtTechFold"><div>
            <p class="wt-tline" id="wtTechRead"></p>
            <p class="wt-tline" id="wtTechCarl"></p>
            <div id="wtFleetTech"></div>
            <section class="wt-block" id="wtProve"></section>
            <section class="wt-block" id="wtEvents"></section>
            <section class="wt-block" id="wtDetails"></section>
          </div></div>
        </section>
      </div>
      <span class="wt-wchip" id="wtWchip" data-ap="off"><button class="go" data-wc-go aria-label="The Watcher: go to its section">${EYE_SMALL}<span class="nm">The Watcher</span><span class="st">Reading…</span></button></span>
    </div>`;
  // Land at the top (Lenny, 2026-10-08): never wherever the last view was scrolled to.
  el.scrollTop = 0;
  // #/operator/<sessionId> (a SuperCARL notice's Open chat for a terminal
  // session): open that session's card on the board once it is drawn.
  let wantRow = null;
  try { wantRow = args && args[0] ? decodeURIComponent(args[0]) : null; } catch { wantRow = null; }
  // openChat (talk.js's sidebar, 2026-10-22): a tap on a tile that has a chat in this app opens it instead of the card.
  const shared = { wantRow, openChat: typeof opts.openChat === 'function' ? opts.openChat : null };
  mountTech(el, shared);
  mountWatcher(el, unsubs, shared);
  mountCarlChip(el, unsubs, shared);
  mountNeedPin(el, unsubs, shared);
  mountFleet(el, unsubs, shared);
}
