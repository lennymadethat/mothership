/**
 * Carl's approval inbox: the in-app popup + the "Session inbox" drawer.
 *
 * 2026-10-20 "audio pills" (Lenny): the approval cards were too big on phone and
 * desktop. Every request is now ONE slim row, like the Reply-ready mini pill
 * (aloud-mini.js): [play] session name · what it will do [Yes] [expand].
 * Play speaks a short summary in the Voice Factory voice (the bridge made the
 * mp3 when the request arrived). While it plays the play button becomes
 * ⟲15 · pause · ⟳15 inline; only one pill plays at a time. The expand arrow
 * opens the spoken words, the why, the receipt, Open session and "Ask Carl
 * about this". One voice picker sits at the top of the drawer.
 *
 * Earlier passes (2026-10-14): the inbox lives in the top bar beside the bell;
 * only an explicit, structured request pops up; finished and failed replies go
 * quietly into the inbox.
 */

import {
  createInboxStore,
  DECISION_STATUS,
  DECISION_KIND,
  STORAGE_KEY,
  isEligibleForProceed,
  escHtml
} from './supercarl-store.js?v=306';
import { setNotices, noticeHost } from './notice-strip.js?v=1';
import { applyRate, onVoiceRate } from './voice-rate.js?v=1';

const INBOX_CSS = `
/* 2026-10-23: the popup is an item in the shared notice strip (notice-strip.js, in flow under the app bar) — no fixed host, nothing floats */
#noticeStrip .sc-card { background: none; border: 0; box-shadow: none; animation: none; border-radius: 0; }
#noticeStrip .sc-nm { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; line-height: 1.25; }   /* the who + what may take two lines in the strip: the ✕, the count and the speed chip leave the name little room on a phone */

/* One slim row per request (the "audio pill"): play, who + what, Yes, expand. */
.sc-card {
  pointer-events: auto; background: #101826; border: 1px solid rgba(140, 200, 255, 0.25); border-radius: 14px;
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.5); color: #e8edf5; font: 14px/1.3 'Inter', system-ui, sans-serif;
  animation: scIn 0.22s ease-out;
}
@keyframes scIn { from { opacity: 0; transform: translateY(-8px); } to { opacity: 1; transform: none; } }
.sc-pill { display: flex; align-items: center; gap: 2px; min-height: 52px; padding: 4px 4px 4px 4px; box-sizing: border-box; }
.sc-pill button, .sc-pill a { font-family: inherit; }
.sc-pl, .sc-ctl button, .sc-ex, .sc-x {
  flex: none; display: inline-flex; align-items: center; justify-content: center; height: 44px; min-width: 44px; padding: 0;
  background: none; border: 0; border-radius: 22px; color: #e8edf5; font-size: 17px; cursor: pointer;
}
.sc-pl { background: rgba(140, 200, 255, 0.16); color: #8cc8ff; font-size: 16px; }
.sc-pl:hover, .sc-ctl button:hover, .sc-ex:hover, .sc-x:hover, .sc-pl:focus-visible, .sc-ctl button:focus-visible, .sc-ex:focus-visible, .sc-x:focus-visible { background: rgba(255, 255, 255, 0.12); color: #fff; }
.sc-dotmark { flex: none; width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center; }
.sc-dotmark svg { width: 22px; height: 22px; }
.sc-ctl { display: none; flex: none; align-items: center; }
.sc-ctl button { min-width: 38px; padding: 0 2px; font-size: 13px; font-weight: 600; letter-spacing: -0.02em; }
.sc-ctl .sc-tg { min-width: 44px; background: rgba(140, 200, 255, 0.16); color: #8cc8ff; font-size: 16px; }
.sc-ctl button:disabled { opacity: 0.6; cursor: default; }
.sc-pill[data-ps="loading"] .sc-pl, .sc-pill[data-ps="playing"] .sc-pl, .sc-pill[data-ps="paused"] .sc-pl { display: none; }
.sc-pill[data-ps="loading"] .sc-ctl, .sc-pill[data-ps="playing"] .sc-ctl, .sc-pill[data-ps="paused"] .sc-ctl { display: inline-flex; }
.sc-nm { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #9fb0c6; font-size: 14px; padding: 0 6px; }
.sc-nm b { color: #fff; font-weight: 650; }
.sc-cnt { flex: none; color: #8cc8ff; font-size: 12px; font-weight: 600; }
.sc-yes {
  flex: none; display: inline-flex; align-items: center; justify-content: center; min-height: 40px; padding: 0 14px; border-radius: 20px;
  font: 700 14px/1 'Inter', system-ui, sans-serif; cursor: pointer; border: 0; background: #3d7eff; color: #fff;
}
.sc-yes:hover { background: #5590ff; }
.sc-yes:disabled { opacity: 0.6; cursor: default; }
.sc-st { flex: none; font-size: 12px; font-weight: 600; padding: 3px 8px; border-radius: 999px; background: rgba(255, 255, 255, 0.08); color: #c9d3e0; }
.sc-st.ok { color: #57d9a3; }
/* 2026-10-24: Dismiss (off every device, nothing sent) and its Undo. */
.sc-dis, .sc-undo { flex: none; display: inline-flex; align-items: center; justify-content: center; min-height: 40px; padding: 0 10px; margin-left: 2px; border-radius: 20px; border: 1px solid rgba(255, 255, 255, 0.16); background: none; color: #c9d3e0; font: 600 13px/1 'Inter', system-ui, sans-serif; cursor: pointer; }
.sc-dis:hover, .sc-dis:focus-visible, .sc-undo:hover, .sc-undo:focus-visible { background: rgba(255, 255, 255, 0.1); color: #fff; }
.sc-dis:disabled, .sc-undo:disabled { opacity: 0.55; cursor: default; }
.sc-undo { color: #8cc8ff; border-color: rgba(140, 200, 255, 0.4); }
.sc-item.cleared .sc-nm { opacity: 0.75; }
.sc-dislink { display: block; margin: 10px 4px 4px; }
/* On a phone the strip's row is short of room: Dismiss sits under the ⌄ there. */
@media (max-width: 560px) { #noticeStrip .sc-pill .sc-dis { display: none; } .sc-drawer .sc-nm { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; line-height: 1.25; } }
/* The row under ⌄ carries Dismiss only where the pill hides its own (the strip on a phone). */
@media (min-width: 561px) { #noticeStrip .sc-more [data-dismiss] { display: none; } }
.sc-ex { font-size: 16px; color: #9fb0c6; }
.sc-ex span { display: inline-block; transition: transform 0.15s; }
.sc-ex[aria-expanded="true"] span { transform: rotate(180deg); }
.sc-x { min-width: 38px; font-size: 16px; color: #9fb0c6; }
.sc-more { display: none; padding: 2px 12px 12px; border-top: 1px solid rgba(255, 255, 255, 0.07); }
.sc-more.open { display: block; }
.sc-script { margin: 10px 0 4px; font-size: 14px; color: #dfe6f0; line-height: 1.45; overflow-wrap: anywhere; }
.sc-why { font-size: 13px; color: #9fb0c6; margin-top: 6px; overflow-wrap: anywhere; }
.sc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
.sc-btn {
  display: inline-flex; align-items: center; justify-content: center; min-height: 40px; padding: 0 14px; border-radius: 10px;
  font: 600 13.5px/1 'Inter', system-ui, sans-serif; cursor: pointer; text-decoration: none;
  border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(255, 255, 255, 0.06); color: #e8edf5;
}
.sc-btn:hover { background: rgba(255, 255, 255, 0.12); }
.sc-btn:disabled { opacity: 0.55; cursor: default; }
.sc-note { margin-top: 6px; font-size: 13px; color: #9fb0c6; overflow-wrap: anywhere; }
.sc-note.ok { color: #57d9a3; }
.sc-note.err { color: #ff8a8a; }
.sc-note.cant { color: #ffcf8a; }

/* top-bar entry */
#scInboxBtn svg { width: 20px; height: 20px; display: block; }
#scInboxBtn .badge.dot { min-width: 9px; height: 9px; padding: 0; top: 4px; right: 4px; }

/* inbox sheet */
.sc-drawer { position: fixed; inset: 0; z-index: 9300; background: rgba(0, 0, 0, 0.6); display: flex; justify-content: flex-end; }
.sc-panel {
  width: 440px; max-width: 100vw; height: 100%; background: #0d131f; color: #e8edf5;
  display: flex; flex-direction: column; font: 15px/1.4 'Inter', system-ui, sans-serif;
  border-left: 1px solid rgba(255, 255, 255, 0.1);
}
.sc-panel-head { display: flex; align-items: center; gap: 8px; padding: 10px 8px 10px 14px; border-bottom: 1px solid rgba(255, 255, 255, 0.08); }
.sc-panel-head h3 { margin: 0; flex: 1; font: 600 17px 'Inter', system-ui, sans-serif; }
.sc-voicebar { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-bottom: 1px solid rgba(255, 255, 255, 0.08); font-size: 13px; color: #b7c3d4; }
.sc-voicebar label { flex: none; }
.sc-voicebar select { flex: 1; min-width: 0; min-height: 40px; border-radius: 10px; background: rgba(255, 255, 255, 0.06); color: #e8edf5; border: 1px solid rgba(255, 255, 255, 0.16); padding: 0 8px; font: inherit; font-size: 14px; }
.sc-list { flex: 1; overflow-y: auto; padding: 4px 10px 24px; }
.sc-sec { margin: 12px 4px 6px; font-size: 12px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: #8b96a8; }
.sc-item { border-radius: 14px; background: rgba(255, 255, 255, 0.04); margin-bottom: 6px; border-left: 3px solid transparent; overflow: hidden; }
.sc-item.decision { border-left-color: #ffb454; }
.sc-item.failed { border-left-color: #ff6b6b; }
.sc-item.answered { border-left-color: #57d9a3; }
.sc-item.expired { border-left-color: #6b7686; }
.sc-item.expired .sc-nm { opacity: 0.8; }
.sc-empty { color: #8b96a8; text-align: center; padding: 40px 16px; }
.sc-refresh { flex: none; width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center;
  background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(255, 255, 255, 0.16); border-radius: 8px; color: #e8edf5; font-size: 20px; cursor: pointer; }
.sc-refresh:hover, .sc-refresh:focus-visible { background: rgba(255, 255, 255, 0.12); }
.sc-refresh.spin span { display: inline-block; animation: scSpin 0.9s linear infinite; }
@keyframes scSpin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .sc-refresh.spin span { animation: none; } }
.sc-sync { padding: 8px 16px; font-size: 13px; color: #b7c3d4; border-bottom: 1px solid rgba(255, 255, 255, 0.08); }
.sc-sync b { color: #fff; font-weight: 600; }
.sc-sync.warn { color: #ffcf8a; }
.sc-mode { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-top: 8px; font-size: 12.5px; color: #b7c3d4; }
.sc-link { background: none; border: 0; padding: 6px 0; min-height: 32px; color: #8cc8ff; font: inherit; font-weight: 600; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
.sc-warn { color: #ffcf8a; flex-basis: 100%; }
.sc-link:disabled { opacity: 0.55; cursor: default; }
.sc-x2 { flex: none; width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center; background: none; border: 0; border-radius: 8px; color: #9fb0c6; font-size: 18px; cursor: pointer; }
.sc-x2:hover, .sc-x2:focus-visible { background: rgba(255, 255, 255, 0.08); color: #fff; }

/* 2026-10-23 (Lenny: "this page wasn't affected by the theme change"): under an app theme
   (chat-themes.js applyAppTheme → html[data-app-theme] + the vars) the drawer and the strip pills
   wear the theme instead of the hard-coded navy above; the default navy look is unchanged. */
html[data-app-theme] .sc-panel { background: var(--bg2); color: var(--app-text); border-left-color: var(--line); }
html[data-app-theme] .sc-panel-head h3 { color: var(--app-text); }
html[data-app-theme] .sc-panel-head, html[data-app-theme] .sc-voicebar, html[data-app-theme] .sc-sync, html[data-app-theme] .sc-more { border-color: var(--line); }
html[data-app-theme] .sc-voicebar, html[data-app-theme] .sc-sync, html[data-app-theme] .sc-mode, html[data-app-theme] .sc-sec, html[data-app-theme] .sc-empty,
html[data-app-theme] .sc-nm, html[data-app-theme] .sc-why, html[data-app-theme] .sc-note, html[data-app-theme] .sc-ex, html[data-app-theme] .sc-x, html[data-app-theme] .sc-x2 { color: var(--app-muted); }
html[data-app-theme] .sc-sync b, html[data-app-theme] .sc-nm b, html[data-app-theme] .sc-script { color: var(--app-text); }
html[data-app-theme] .sc-item { background: var(--surface); }
html[data-app-theme] .sc-card { background: var(--surface); border-color: var(--line); color: var(--app-text); box-shadow: 0 8px 22px rgba(0, 0, 0, 0.18); }
html[data-app-theme] .sc-ctl button { color: var(--app-text); }
html[data-app-theme] .sc-dis { color: var(--app-text); border-color: var(--line); }
html[data-app-theme] .sc-undo { color: var(--primary); border-color: var(--primary); }
html[data-app-theme] .sc-voicebar select, html[data-app-theme] .sc-refresh, html[data-app-theme] .sc-btn, html[data-app-theme] .sc-st { background: var(--surface2); color: var(--app-text); border-color: var(--line); }
html[data-app-theme] .sc-pl, html[data-app-theme] .sc-ctl .sc-tg { background: var(--primary-dim); color: var(--primary); }
html[data-app-theme] .sc-cnt, html[data-app-theme] .sc-link { color: var(--primary); }
html[data-app-theme] .sc-yes { background: var(--primary); }
html[data-app-theme] .sc-refresh:hover, html[data-app-theme] .sc-btn:hover, html[data-app-theme] .sc-x2:hover, html[data-app-theme] .sc-pl:hover,
html[data-app-theme] .sc-x:hover, html[data-app-theme] .sc-ex:hover { background: var(--primary-dim); color: var(--app-text); }
html[data-app-light] .sc-st.ok, html[data-app-light] .sc-note.ok { color: var(--green); }
html[data-app-light] .sc-sync.warn, html[data-app-light] .sc-warn, html[data-app-light] .sc-note.cant { color: var(--amber); }
html[data-app-light] .sc-note.err { color: var(--red); }
html[data-app-light] .sc-drawer { background: rgba(0, 0, 0, 0.35); }
`;

const CARL_MARK_SVG = `<svg viewBox="0 0 100 100" fill="none" aria-hidden="true"><circle cx="50" cy="50" r="47" stroke="#8CC8FF" stroke-width="4" opacity=".3"/><path d="M76.9 23.1A38 38 0 1 0 76.9 76.9" stroke="#8CC8FF" stroke-width="11" stroke-linecap="round"/><circle cx="50" cy="50" r="12" fill="#8CC8FF"/></svg>`;
// The orb option (Lenny, 2026-10-21): a static glow, same per-device key the
// chat header reads (carl-desk.js carlIconMode) — this module stays decoupled
// from carl-desk.js, so it keeps its own copy rather than importing one.
const CARL_ORB_SVG = `<svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="46" fill="#8CC8FF"/><circle cx="36" cy="34" r="27" fill="#ffffff" opacity=".22"/></svg>`;
const CARL_ICON_KEY = 'ms_carl_icon';
const carlIconMarkup = () => { try { return localStorage.getItem(CARL_ICON_KEY) === 'orb' ? CARL_ORB_SVG : CARL_MARK_SVG; } catch { return CARL_MARK_SVG; } };

export function eventTime(item, now = Date.now()) {
  if (!Number.isFinite(item.eventAt) || item.eventAt <= 0) return 'Original time unavailable';
  const elapsed = Math.max(0, now - item.eventAt);
  const age = elapsed < 60000 ? 'less than a minute ago' : elapsed < 3600000 ? `${Math.floor(elapsed / 60000)} min ago` : elapsed < 86400000 ? `${Math.floor(elapsed / 3600000)} h ago` : `${Math.floor(elapsed / 86400000)} d ago`;
  return `${new Date(item.eventAt).toLocaleString(undefined, {year:'numeric', month:'short', day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'})} / ${age}`;
}
const provenance = it => it.origin === 'carl-reply' ? 'Carl reply in this conversation' : 'Collected by Mothership; not a message to Carl';

// What happened after "Yes", in words that claim nothing more than the
// bridge's receipt: sent/queued means it has the message, not that it is done.
function answeredLine(it) {
  const a = it.answered || {};
  const at = Number(a.at) ? ` · ${clockOnly(a.at)}` : '';
  // 2026-10-24: he wrote to the session itself after it asked; the Mothership sent nothing.
  if (a.there) return `You answered it ${a.by === 'terminal' ? 'in its terminal' : 'in the chat'}${at}. Nothing was sent from here`;
  const where = { phone: ' on your phone', desktop: ' on the desktop', 'phone notification': ' from a phone notification', telegram: ' on Telegram', chat: ' in the chat', terminal: ' in its terminal', 'another device': ' on another device' }[a.by] || '';
  return `Answered${where}${at}${it.queuedAnswer ? ' (it gets it when its current reply ends)' : ''}`;
}
function clockOnly(ms) {
  try { return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return ''; }
}
const OPEN_STATES = new Set([DECISION_STATUS.PENDING, DECISION_STATUS.FAILED, DECISION_STATUS.DISMISSED, DECISION_STATUS.SUBMITTING]);
const isWaiting = (it) => it.kind === DECISION_KIND.DECISION && it.hasStructuredAction && OPEN_STATES.has(it.status);
const DONE_STATES = new Set([DECISION_STATUS.ANSWERED, DECISION_STATUS.SENT, DECISION_STATUS.QUEUED, DECISION_STATUS.SAVED]);

function receiptLine(it) {
  const who = escHtml((it.via || it.target) === 'card' ? it.sessionName : 'Carl');
  switch (it.status) {
    case DECISION_STATUS.SUBMITTING: return `<div class="sc-note">Sending your OK…</div>`;
    case DECISION_STATUS.ANSWERED: return `<div class="sc-note ok">✓ ${escHtml(answeredLine(it))}</div>`;
    case DECISION_STATUS.CLEARED: return `<div class="sc-note">Dismissed${Number(it.clearedAt) ? ` · ${escHtml(clockOnly(it.clearedAt))}` : ''}. Nothing was sent and it was not approved.${it.clearNote ? ` ${escHtml(it.clearNote)}` : ''}</div>`;
    case DECISION_STATUS.EXPIRED: return `<div class="sc-note">Expired: ${escHtml(it.error || 'no longer waiting')}. Nothing will be sent.</div>`;
    case DECISION_STATUS.SENT: return `<div class="sc-note ok">✓ Sent to ${who}. It has your OK; check the chat for the result.</div>`;
    case DECISION_STATUS.QUEUED: return `<div class="sc-note ok">✓ Queued. ${who} gets your OK when its current reply ends.</div>`;
    case DECISION_STATUS.SAVED: return `<div class="sc-note ok">✓ Already sent earlier.</div>`;
    case DECISION_STATUS.STALE: return `<div class="sc-note err">Unavailable: ${escHtml(it.error || 'this request is stale')}. Nothing was sent.</div>`;
    case DECISION_STATUS.FAILED: return `<div class="sc-note err">Not sent: ${escHtml(it.error || 'the bridge refused it')}. Tap Yes to try again.</div>`;
    default: return '';
  }
}

// Carl's composer keeps its draft in localStorage (composer-draft.js); writing
// the same record is how "Ask Carl about this" arrives with the words in the box.
export function prefillCarl(machine, text, storage = typeof localStorage !== 'undefined' ? localStorage : null, events = typeof window !== 'undefined' ? window : null) {
  if (!storage) return false;
  const key = `ms_composer:${JSON.stringify([machine, 'operator:forever'])}`;
  try {
    let rec = {};
    try { rec = JSON.parse(storage.getItem(key) || 'null') || {}; } catch { rec = {}; }
    const next = { files: [], pending: null, ...rec, text, revision: (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) };
    storage.setItem(key, JSON.stringify(next));
    if (events && typeof Event === 'function') { const ev = new Event('composer-draft-change'); ev.key = key; events.dispatchEvent(ev); }
    return true;
  } catch { return false; }
}
export function askCarlText(it) {
  const what = String(it.proposedAction || it.summary || '').replace(/\s+/g, ' ').trim().replace(/[.!?\s]+$/, '');
  return `About ${it.sessionName}: ${what}. `;
}

export function mountSuperCarlInbox({
  container = document.body,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  submitHandler = null,
  canOpenChat = item => !!item.chatUrl
} = {}) {
  if (!document.getElementById('supercarl-inbox-css')) {
    const style = document.createElement('style');
    style.id = 'supercarl-inbox-css';
    style.textContent = INBOX_CSS;
    document.head.appendChild(style);
  }

  noticeHost();   // the strip exists from the first render (fixed below the app bar; notice-strip.js)

  let drawerEl = null;
  let shownSig = null; // the popup is redrawn only when its content changes
  let refreshFn = null; // set by the app: re-reads the bridge's shared list
  let modeErr = null;   // {id, reason} of the last switch the bridge refused
  let modeFn = null;    // set by the app: (noticeId, 'all'|'decisions') → the bridge's answer
  let dismissFn = null; // set by the app: (item, 'dismiss'|'undismiss') → {ok, notice?} | {ok:false, localOnly?, busy?, reason}
  let audioFn = null;   // set by the app: (noticeId, voice) → {ok, audioBase64, mime, script}
  let speakFn = null;   // set by the app: (text, voice) → {audioBase64, mime}; voices a card the bridge never summarised
  let voiceApi = null;  // set by the app: {list(), get(), set(id)}
  let voices = null;    // [{id, label}] once loaded
  let voiceNow = null;
  let voiceErr = null;
  let syncing = false;
  const expanded = new Set();

  /* ---------------------------------------------------------- the player --- */
  const player = { id: null, state: 'idle', err: null, el: null };
  const urls = new Map();
  function audioEl() {
    if (player.el) return player.el;
    const a = new Audio();
    a.preload = 'auto';
    applyRate(a);                                  // the device-wide voice speed, pitch kept (voice-rate.js)
    onVoiceRate((r) => applyRate(a, r));
    a.addEventListener('playing', () => { if (player.id) setPS('playing'); });
    a.addEventListener('pause', () => { if (player.id && !a.ended && player.state === 'playing') setPS('paused'); });
    a.addEventListener('ended', () => { player.id = null; setPS('idle'); });
    a.addEventListener('error', () => { if (player.id) fail('the audio would not play'); });
    player.el = a;
    return a;
  }
  function setPS(state) { player.state = state; paintPlayers(); }
  function paintPlayers() {
    document.querySelectorAll('[data-pill]').forEach((el) => {
      const st = el.dataset.pill === player.id ? player.state : 'idle';
      el.dataset.ps = st;
      const tg = el.querySelector('[data-toggle]');
      if (tg) { tg.textContent = st === 'playing' ? '⏸' : st === 'loading' ? '…' : '▶'; tg.setAttribute('aria-label', st === 'playing' ? 'Pause' : 'Play'); tg.disabled = st === 'loading'; }
    });
  }
  function stopPlayer() {
    const a = player.el;
    player.id = null; player.err = null; player.state = 'idle';
    if (a) { try { a.pause(); } catch {} }
    paintPlayers();
  }
  function fail(reason) {
    const id = player.id;
    player.err = { id, reason: String(reason || 'no audio') };
    player.id = null; player.state = 'idle';
    if (id) expanded.add(id);
    render(); if (drawerEl) drawDrawer();
  }
  function bytesToUrl(b64, mime) {
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return URL.createObjectURL(new Blob([u8], { type: mime || 'audio/mpeg' }));
  }
  async function startPlay(it) {
    if (!it || !(audioFn || speakFn)) return;
    const a = audioEl();
    if (player.id === it.id && player.state === 'paused') { a.play().catch((e) => fail(e.message)); return; }
    stopPlayer();
    player.id = it.id; player.err = null;
    setPS('loading');
    try {
      const key = `${it.serverId || it.id}|${voiceNow || ''}`;
      let url = urls.get(key);
      if (!url) {
        let r = null;
        if (it.serverId && audioFn) { try { r = await audioFn(it.serverId, voiceNow || undefined); } catch (e) { r = { ok: false, reason: e && e.message }; } }
        // An older bridge (no notice.audio) or a card it never summarised: read the card's own words.
        if ((!r || !r.audioBase64) && speakFn) r = await speakFn(fallbackScript(it), voiceNow || undefined);
        if (!r || !r.audioBase64) throw new Error((r && (r.reason || r.error)) || 'no audio');
        url = bytesToUrl(r.audioBase64, r.mime);
        urls.set(key, url);
        if (urls.size > 12) { const old = urls.keys().next().value; try { URL.revokeObjectURL(urls.get(old)); } catch {} urls.delete(old); }
      }
      if (player.id !== it.id) return; // another pill took over while this one was loading
      a.src = url;
      applyRate(a);
      await a.play();
    } catch (e) { if (player.id === it.id) fail(e && e.message); }
  }
  function toggle() {
    const a = player.el;
    if (!a || !player.id) return;
    if (player.state === 'playing') a.pause();
    else if (player.state === 'paused') a.play().catch((e) => fail(e.message));
  }
  function seek(d) {
    const a = player.el;
    if (!a || !player.id) return;
    const end = Number.isFinite(a.duration) ? a.duration : Infinity;
    a.currentTime = Math.max(0, Math.min(end, a.currentTime + d));
  }

  async function loadVoices() {
    if (!voiceApi || voices) return;
    try { const list = await voiceApi.list(); voices = Array.isArray(list) && list.length ? list : null; } catch { /* the picker keeps the current voice */ }
    try { const cur = await voiceApi.get(); if (cur) voiceNow = cur; } catch { /* the bridge default stays */ }
    if (drawerEl) drawDrawer();
  }

  async function refresh(opts = {}) {
    if (!refreshFn) return { ok: false, reason: 'not connected' };
    syncing = true; if (drawerEl) drawDrawer();
    try { return await refreshFn(opts); } finally { syncing = false; render(); }
  }
  const store = createInboxStore({ storage, onUpdate: () => render() });

  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (e) => { if (e.key === STORAGE_KEY) store.syncFromStorage(); });
  }
  if (typeof document !== 'undefined') {
    // The mark/orb toggle (carl-desk.js carlIconMode): repaint this button the moment it's flipped, anywhere.
    document.addEventListener('carl:icon', () => render());
  }

  // 2026-10-23: the popup no longer floats or places itself — it is an item in
  // the notice strip, fixed below the app bar over the page, with the +N
  // count, the next arrow and the one ✕.

  // Top-bar entry, beside the bell. Always present; un-badged when the inbox is empty.
  function topButton(snap) {
    const bar = document.querySelector('#topbar .topbar-actions');
    if (!bar) return;
    let btn = document.getElementById('scInboxBtn');
    const iconMode = (() => { try { return localStorage.getItem(CARL_ICON_KEY) === 'orb' ? 'orb' : 'mark'; } catch { return 'mark'; } })();
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'scInboxBtn';
      btn.className = 'iconbtn';
      btn.type = 'button';
      btn.innerHTML = `${carlIconMarkup()}<span class="badge" hidden></span>`;
      btn.dataset.icon = iconMode;
      btn.onclick = () => openDrawer();
      bar.insertBefore(btn, document.getElementById('bellBtn'));
    } else if (btn.dataset.icon !== iconMode) {
      btn.dataset.icon = iconMode;
      const hadBadge = btn.querySelector('.badge');
      btn.innerHTML = `${carlIconMarkup()}`;
      btn.appendChild(hadBadge || document.createElement('span'));
      if (!hadBadge) { const b = btn.lastElementChild; b.className = 'badge'; b.hidden = true; }
    }
    btn.hidden = false;
    const badge = btn.querySelector('.badge');
    // Counts every request still waiting for an OK, including ones put off with ✕.
    const n = snap.waitingCount;
    badge.hidden = !n && !snap.unseenCount;
    badge.classList.toggle('dot', !n);
    badge.textContent = n ? String(n) : '';
    const label = n ? `Session inbox: ${n} waiting for your OK` : 'Session inbox';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  async function yes(item) {
    if (!item || !isEligibleForProceed(item)) return;
    const handler = submitHandler || (async () => ({ ok: false, reason: 'Mothership is not connected' }));
    await store.proceed(item.id, (args) => handler({ ...args, decision: item }), item);
  }

  // Dismiss: off the waiting list on this device at once, then on every device
  // through the bridge. Sends nothing to any session; never a yes.
  async function dismissItem(item) {
    if (!item || !store.clear(item.id)) return { ok: false };
    if (!dismissFn) { store.clear(item.id, { note: 'Only on this device: Mothership is not connected.' }); return { ok: false }; }
    let r = null;
    try { r = await dismissFn(item, 'dismiss'); } catch (e) { r = { ok: false, reason: e.message }; }
    if (r && r.ok && r.notice) store.applyServerNotice(r.notice, { machine: item.machine });
    else if (r && r.busy) { store.unclear(item.id); }   // the yes is on its way: the receipt shows what happened
    else if (r && !r.ok) store.clear(item.id, { note: r.localOnly ? 'Only on this device: Workstation holds no record of it.' : `Only on this device for now: Workstation didn't confirm (${r.reason || 'no answer'}).` });
    return r || { ok: false };
  }
  async function undoDismiss(item) {
    if (!item || !store.unclear(item.id)) return { ok: false };
    if (!dismissFn || item.clearNote) return { ok: true };
    let r = null;
    try { r = await dismissFn(item, 'undismiss'); } catch (e) { r = { ok: false, reason: e.message }; }
    if (r && r.ok && r.notice) store.applyServerNotice(r.notice, { machine: item.machine });
    return r || { ok: false };
  }

  function details(it) {
    closeDrawer();
    drawerEl = document.createElement('div');
    drawerEl.className = 'sc-drawer';
    drawerEl.innerHTML = `<div class="sc-panel" role="dialog" aria-label="Notification details"><div class="sc-panel-head"><h3>Source details</h3><button class="sc-x2" aria-label="Close details">X</button></div><div class="sc-list"><p>${escHtml(it.sessionName)} / ${escHtml(it.machine)} / ${it.count || 1} update(s)</p><p>${escHtml(it.sessionId)}</p><p>${escHtml(eventTime(it))}</p><p>${escHtml(provenance(it))}</p><pre style="white-space:pre-wrap;overflow-wrap:anywhere;font:inherit">${escHtml(it.sourceText || it.summary)}</pre>${it.latestSource ? `<h4>Latest repeated source</h4><p>${escHtml(eventTime({eventAt:it.latestSource.eventAt}))}</p><pre style="white-space:pre-wrap;overflow-wrap:anywhere;font:inherit">${escHtml(it.latestSource.text)}</pre>` : ''}</div></div>`;
    drawerEl.querySelector('button').onclick = closeDrawer;
    document.body.appendChild(drawerEl);
  }

  /* --------------------------------------------------------------- rows --- */
  const hasWords = (it) => !!(it.serverId && it.spoken && it.spoken.script);
  const canPlay = (it) => !!((hasWords(it) && audioFn) || speakFn);
  // What the pill says when the bridge made no summary: the same four parts, from the card itself.
  function fallbackScript(it) {
    const parts = [`${it.topic || it.sessionName || 'A session'} needs your yes.`];
    if (it.lastTurn) parts.push(String(it.lastTurn));
    else if (it.summary && it.summary !== it.proposedAction) parts.push(String(it.summary));
    if (it.whyNeeded) parts.push(String(it.whyNeeded));
    if (it.proposedAction) parts.push(`Yes means: ${it.proposedAction}.`);
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 2000);
  }

  // The slim row. `o.popup` adds the Later ✕ and the "+N" count; ids differ so the popup stays addressable.
  function pillHtml(it, o = {}) {
    const id = escHtml(it.id);
    const can = isEligibleForProceed(it);
    const busy = it.status === DECISION_STATUS.SUBMITTING;
    const decision = it.kind === DECISION_KIND.DECISION;
    const line = decision ? (it.proposedAction || it.summary) : it.summary;
    const open = expanded.has(it.id);
    const st = player.id === it.id ? player.state : 'idle';
    const lead = canPlay(it)
      ? `<button type="button" class="sc-pl" data-playbtn="${id}" aria-label="Play the spoken summary: ${escHtml(it.sessionName)}" title="Play">▶</button>
         <span class="sc-ctl"><button type="button" data-seek="-15" aria-label="Back 15 seconds">⟲15</button><button type="button" class="sc-tg" data-toggle="${id}" aria-label="${st === 'playing' ? 'Pause' : 'Play'}"${st === 'loading' ? ' disabled' : ''}>${st === 'playing' ? '⏸' : st === 'loading' ? '…' : '▶'}</button><button type="button" data-seek="15" aria-label="Forward 15 seconds">⟳15</button></span>`
      : `<span class="sc-dotmark" aria-hidden="true">${CARL_MARK_SVG}</span>`;
    let right = '';
    if (decision && (can || busy)) right = `<button type="button" class="sc-yes" data-yes="${id}"${o.popup ? ' id="scProceed"' : ''} aria-label="Yes, do it: ${escHtml(line)}"${busy ? ' disabled' : ''}>${busy ? 'Sending…' : 'Yes'}</button>`;
    else if (decision && DONE_STATES.has(it.status)) right = '<span class="sc-st ok">✓ Answered</span>';
    else if (decision && it.status === DECISION_STATUS.EXPIRED) right = '<span class="sc-st">Expired</span>';
    else if (decision && isWaiting(it) && (it.unreachable || (it.serverId && it.serverCanProceed === false))) right = '<span class="sc-st" title="The Mothership can\'t answer in that session as you">Open it to answer</span>';
    else if (decision && it.status === DECISION_STATUS.CLEARED) right = `<span class="sc-st">Dismissed</span><button type="button" class="sc-undo" data-undo="${id}" aria-label="Undo dismiss: ${escHtml(line)}">Undo</button>`;
    if (decision && isWaiting(it) && !busy) right += `<button type="button" class="sc-dis" data-dismiss="${id}" aria-label="Dismiss: ${escHtml(line)}. Nothing is sent and it is not approved" title="Dismiss on every device. Nothing is sent; it is not a yes.">Dismiss</button>`;
    const cnt = o.more > 0 && !o.strip ? `<span class="sc-cnt" title="${o.more} more waiting">+${o.more}</span>` : '';
    return `<div class="sc-pill" data-pill="${id}" data-ps="${st}">
      ${lead}
      <span class="sc-nm"><b>${escHtml(it.sessionName)}</b> · ${escHtml(line)}</span>
      ${cnt}${right}
      <button type="button" class="sc-ex" data-ex="${id}" aria-expanded="${open}" aria-label="Details: ${escHtml(it.sessionName)}" title="Details"><span aria-hidden="true">⌄</span></button>
      ${o.popup && !o.strip ? '<button type="button" class="sc-x" id="scDismiss" title="Later: keeps it in the inbox. Nothing is approved or cancelled." aria-label="Later: keep it in the inbox">✕</button>' : ''}
    </div>`;
  }

  function moreHtml(it, o = {}) {
    const id = escHtml(it.id);
    const decision = it.kind === DECISION_KIND.DECISION;
    const script = hasWords(it) ? it.spoken.script : '';
    const can = isEligibleForProceed(it);
    // A plain reason instead of a cryptic flag when a Yes cannot be sent from here.
    const cant = it.hasStructuredAction && isWaiting(it) && !can && it.status !== DECISION_STATUS.SUBMITTING
      ? (it.unreachable ? `${it.unreachable.replace(/^c/, 'C')}.`
        : !it.dispatcher && it.serverCanProceed !== true
        ? `Couldn't reach ${it.sessionName || 'this session'} from here: it is a terminal session, and the Mothership can't answer in it as you. Open it to answer.`
        : `Yes isn't available for this request right now.`)
      : '';
    const err = player.err && player.err.id === it.id ? `<div class="sc-note err">Couldn't play it: ${escHtml(player.err.reason)}.</div>` : '';
    const askHref = '#/talk';
    return `<div class="sc-more${expanded.has(it.id) ? ' open' : ''}" data-more="${id}">
      ${script ? `<p class="sc-script">${escHtml(script)}</p>` : ''}
      <p class="sc-why"${o.popup ? ' id="scAsk"' : ''}>${escHtml(it.summary)}</p>
      ${!script && it.whyNeeded ? `<p class="sc-why">${escHtml(it.whyNeeded)}</p>` : ''}
      <div class="sc-note">${escHtml(eventTime(it))}</div>
      <div class="sc-note">${escHtml(provenance(it))}</div>
      <div class="sc-note">${it.count || 1} update(s)</div>
      ${cant ? `<div class="sc-note cant">${escHtml(cant)}</div>` : ''}
      ${decision ? receiptLine(it) : ''}${err}
      <div class="sc-row">
        ${it.chatUrl && canOpenChat(it) ? `<a class="sc-btn" data-open="${id}" href="${escHtml(it.chatUrl)}">Open session</a>` : ''}
        <a class="sc-btn" data-ask="${id}" href="${askHref}">Ask Carl about this</a>
        <button type="button" class="sc-btn" data-details="${id}">View details</button>
        ${o.popup && decision && isWaiting(it) && it.status !== DECISION_STATUS.SUBMITTING ? `<button type="button" class="sc-btn" data-dismiss="${id}" title="Dismiss on every device. Nothing is sent; it is not a yes.">Dismiss</button>` : ''}
        ${o.popup ? `<button type="button" class="sc-btn" data-later="${id}">Later</button>${o.more > 0 ? `<button type="button" class="sc-btn" id="scMore">+${o.more} more · open inbox</button>` : ''}` : ''}
      </div>
      ${o.popup ? '' : modeRow(it)}
    </div>`;
  }

  function itemHtml(it) {
    const cls = it.status === DECISION_STATUS.ANSWERED ? 'answered' : it.status === DECISION_STATUS.EXPIRED ? 'expired' : it.status === DECISION_STATUS.CLEARED ? 'cleared' : it.kind;
    return `<div class="sc-item ${escHtml(cls)}">${pillHtml(it)}${moreHtml(it)}</div>`;
  }

  // 2026-10-16: per source, "only decisions and failures" or also one notice
  // when long work finishes while he is away. The bridge keeps the choice.
  function modeRow(it) {
    if (!it.serverId || !modeFn || (it.serverMode !== 'all' && it.serverMode !== 'decisions')) return '';
    const dec = it.serverMode === 'decisions';
    return `<div class="sc-mode"><span>${dec ? 'From here: only decisions and failures' : 'From here: also long work finishing while you are away'}</span>
      <button type="button" class="sc-link" data-mode="${escHtml(it.id)}" data-to="${dec ? 'all' : 'decisions'}">${dec ? 'Also tell me when long work finishes' : 'Only decisions and failures'}</button>
      ${modeErr && modeErr.id === it.id ? `<span class="sc-warn">Not changed: ${escHtml(modeErr.reason)}</span>` : ''}</div>`;
  }

  // One wiring for the popup and the drawer rows.
  function wireRows(root, items) {
    const find = (id) => items.find((x) => x.id === id);
    root.querySelectorAll('[data-playbtn]').forEach((b) => { b.onclick = () => startPlay(find(b.dataset.playbtn)); });
    root.querySelectorAll('[data-toggle]').forEach((b) => { b.onclick = toggle; });
    root.querySelectorAll('[data-seek]').forEach((b) => { b.onclick = () => seek(Number(b.dataset.seek)); });
    root.querySelectorAll('[data-ex]').forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.ex;
        const now = !expanded.has(id);
        if (now) expanded.add(id); else expanded.delete(id);
        document.querySelectorAll('[data-ex]').forEach((x) => { if (x.dataset.ex === id) x.setAttribute('aria-expanded', String(now)); });
        document.querySelectorAll('[data-more]').forEach((x) => { if (x.dataset.more === id) x.classList.toggle('open', now); });
        shownSig = null;
      };
    });
    root.querySelectorAll('[data-details]').forEach((b) => { b.onclick = () => details(find(b.dataset.details)); });
    root.querySelectorAll('[data-open]').forEach((a) => {
      a.onclick = (e) => {
        const item = find(a.dataset.open);
        if (!canOpenChat(item)) { e.preventDefault(); details(item); return; }
        store.dismiss(item.id); closeDrawer();
      };
    });
    root.querySelectorAll('[data-ask]').forEach((a) => {
      a.onclick = () => {
        const item = find(a.dataset.ask);
        if (item) prefillCarl(item.machine, askCarlText(item));
        closeDrawer();
      };
    });
    root.querySelectorAll('[data-later]').forEach((b) => { b.onclick = () => store.dismiss(b.dataset.later); });
    root.querySelectorAll('[data-dismiss]').forEach((b) => { b.onclick = () => { b.disabled = true; dismissItem(find(b.dataset.dismiss)); }; });
    root.querySelectorAll('[data-undo]').forEach((b) => { b.onclick = () => { b.disabled = true; undoDismiss(find(b.dataset.undo)); }; });
    root.querySelectorAll('#scMore').forEach((b) => { b.onclick = () => openDrawer(); });   // 2026-10-23: was rendered unbound
    root.querySelectorAll('[data-yes]').forEach((b) => {
      b.onclick = () => { b.disabled = true; b.textContent = 'Sending…'; yes(find(b.dataset.yes)); };
    });
  }

  function openDrawer() {
    store.markAllSeen();
    drawDrawer();
    // Opening the inbox is a reason to look at the truth again.
    refresh({ force: true });
    loadVoices();
  }

  function syncLine(snap) {
    const n = snap.waitingCount;
    const ls = snap.lastSync;
    const count = `<b>${n}</b> waiting for your OK`;
    if (syncing) return `<div class="sc-sync" id="scSync">${count} · updating…</div>`;
    if (ls && ls.ok) return `<div class="sc-sync" id="scSync">${count} · updated ${escHtml(clockOnly(ls.at))}</div>`;
    if (ls && !ls.ok) return `<div class="sc-sync warn" id="scSync">${count} on this device · couldn't refresh: ${escHtml(ls.reason)}${ls.at ? ` · last updated ${escHtml(clockOnly(ls.at))}` : ''}</div>`;
    return `<div class="sc-sync" id="scSync">${count} · not yet checked with Workstation</div>`;
  }

  function voiceBar() {
    if (!voiceApi) return '';
    const list = voices && voices.length ? voices : [{ id: voiceNow || 'marcus', label: (voiceNow || 'marcus').replace(/^./, (c) => c.toUpperCase()) }];
    const cur = voiceNow || list[0].id;
    const opts = (list.some((v) => v.id === cur) ? list : [{ id: cur, label: cur }, ...list]).map((v) => `<option value="${escHtml(v.id)}"${v.id === cur ? ' selected' : ''}>${escHtml(v.label || v.id)}</option>`).join('');
    return `<div class="sc-voicebar"><label for="scVoice">Voice</label><select id="scVoice" aria-label="Voice for the spoken summaries">${opts}</select>${voiceErr ? `<span class="sc-warn" role="status">Not saved: ${escHtml(voiceErr)}</span>` : ''}</div>`;
  }

  function closeDrawer() { if (drawerEl) { drawerEl.remove(); drawerEl = null; } }

  function drawDrawer() {
    const snap = store.getSnapshot();
    const scroll = drawerEl?.querySelector('.sc-list')?.scrollTop || 0;
    closeDrawer();
    const asks = snap.items.filter(isWaiting);
    // Answered, superseded, expired and dismissed asks remain in the bridge's
    // audit record, but no longer occupy a card anywhere in this inbox.
    const rest = snap.items.filter(it => it.kind !== DECISION_KIND.DECISION);
    drawerEl = document.createElement('div');
    drawerEl.className = 'sc-drawer';
    drawerEl.innerHTML = `
      <div class="sc-panel" role="dialog" aria-label="Session inbox">
        <div class="sc-panel-head">
          <h3>Session inbox</h3>
          <button type="button" class="sc-refresh${syncing ? ' spin' : ''}" id="scRefresh" title="Refresh: check with Workstation what is still waiting" aria-label="Refresh"${refreshFn ? '' : ' disabled'}><span aria-hidden="true">⟳</span></button>
          ${rest.length ? '<button type="button" class="sc-btn" id="scClear">Clear done</button>' : ''}
          <button type="button" class="sc-x2" id="scCloseDrawer" aria-label="Close inbox">✕</button>
        </div>
        ${voiceBar()}
        ${syncLine(snap)}
        <div class="sc-list">
          ${asks.length || rest.length ? `
            ${asks.length ? `<div class="sc-sec">Waiting for your OK</div>${asks.map(itemHtml).join('')}` : '<div class="sc-empty" style="padding:16px">Nothing is waiting for your OK.</div>'}
            ${rest.length ? `<div class="sc-sec">Recent</div>${rest.map(itemHtml).join('')}` : ''}
          ` : '<div class="sc-empty">Nothing waiting. When a session asks for your OK, it shows up here.</div>'}
        </div>
      </div>`;
    drawerEl.querySelector('#scCloseDrawer').onclick = closeDrawer;
    const rb = drawerEl.querySelector('#scRefresh');
    if (rb) rb.onclick = () => { refresh({ force: true }); };
    drawerEl.onclick = (e) => { if (e.target === drawerEl) closeDrawer(); };
    const clear = drawerEl.querySelector('#scClear');
    if (clear) clear.onclick = () => store.clearFinished();
    const vs = drawerEl.querySelector('#scVoice');
    if (vs) vs.onchange = async () => {
      const v = vs.value;
      voiceNow = v; voiceErr = null; stopPlayer();
      let r = null;
      try { r = await voiceApi.set(v); } catch (e) { r = { ok: false, reason: e.message }; }
      if (!r || r.ok === false) voiceErr = (r && (r.reason || r.error)) || 'not saved';
      if (drawerEl) drawDrawer();
    };
    drawerEl.querySelectorAll('[data-mode]').forEach(b => {
      b.onclick = async () => {
        const it = snap.items.find(x => x.id === b.dataset.mode);
        if (!it || !modeFn) return;
        b.disabled = true;
        const to = b.dataset.to;
        let r = null;
        try { r = await modeFn(it.serverId, to); } catch (e) { r = { ok: false, reason: e.message }; }
        // The bridge's list carries every notice's mode: re-read it either way.
        modeErr = r && r.ok ? null : { id: it.id, reason: (r && r.reason) || 'not saved' };
        b.disabled = false;
        await refresh({ force: true });
        drawDrawer();
      };
    });
    wireRows(drawerEl, snap.items);
    document.body.appendChild(drawerEl);
    drawerEl.querySelector('.sc-list').scrollTop = scroll;
  }

  function render() {
    const snap = store.getSnapshot();
    topButton(snap);
    document.dispatchEvent(new Event('supercarl:updated'));
    if (drawerEl) drawDrawer();
    // 2026-10-23: every ask still waiting (the store's own pending rule) is an
    // item in the shared notice strip; the strip shows one, counts the rest and
    // owns the one ✕ (→ store.dismiss, which the store remembers across reloads).
    // Before this the popup's ✕ (#scDismiss) was rendered with NO handler — the
    // 2026-10-20 audio-pills refactor moved it into pillHtml and wireRows never
    // bound it — so a tap did nothing (Lenny's 2026-10-23 01:19 screenshot).
    const asks = snap.items.filter((it) => it.interrupt && (it.kind === DECISION_KIND.DECISION || it.kind === DECISION_KIND.FAILED)
      && (it.status === DECISION_STATUS.PENDING || it.status === DECISION_STATUS.SUBMITTING || it.status === DECISION_STATUS.FAILED));
    const more = asks.length - 1;
    const sig = asks.map((it) => `${it.id}|${it.version}|${it.status}|${it.error || ''}|${it.unreachable ? 1 : 0}${it.serverCanProceed === false ? 0 : 1}|${expanded.has(it.id)}|${it.spoken && it.spoken.script ? 1 : 0}|${player.err && player.err.id === it.id ? 1 : 0}`).join('/') + `|${audioFn ? 1 : 0}${speakFn ? 1 : 0}`;
    if (sig === shownSig) return;
    shownSig = sig;
    setNotices('supercarl', asks.map((it) => ({
      id: `sc:${it.id}`,
      html: `<div class="sc-card" id="scCard" role="group" aria-label="${escHtml(it.sessionName)} ${it.kind === DECISION_KIND.FAILED ? 'hit a problem' : 'wants your OK'}">
        ${pillHtml(it, { popup: true, strip: true, more })}
        ${moreHtml(it, { popup: true, more })}
      </div>`,
      wire: (el) => wireRows(el, snap.items),
      rate: canPlay(it),   // the strip's voice-speed chip beside a playable ask (voice-rate.js)
      onDismiss: () => store.dismiss(it.id),
      dismissLabel: 'Later: keep it in the inbox',
      dismissTitle: 'Later: keeps it in the inbox. Nothing is approved or cancelled.',
    })));
  }

  render();

  return {
    ingest: (evt) => store.ingestEvent(evt),
    dismiss: (id) => store.dismiss(id),
    // Dismiss for good (every device) / its undo: the chat's button card uses the same path.
    dismissItem: (item) => dismissItem(item),
    undoDismiss: (item) => undoDismiss(item),
    setDismiss: (fn) => { dismissFn = typeof fn === 'function' ? fn : null; },
    proceed: (id, fn) => store.proceed(id, fn),
    resolve: (id) => store.resolve(id),
    render,
    getStore: () => store,
    // The same tap path as the popup's "Yes", for the chat's button card.
    yes: (item) => yes(item),
    openDrawer,
    setRefresh: (fn) => { refreshFn = typeof fn === 'function' ? fn : null; },
    setMode: (fn) => { modeFn = typeof fn === 'function' ? fn : null; },
    // (noticeId, voice?) → the bridge's notice.audio answer.
    setAudio: (fn) => { audioFn = typeof fn === 'function' ? fn : null; shownSig = null; render(); },
    setSpeak: (fn) => { speakFn = typeof fn === 'function' ? fn : null; shownSig = null; render(); },
    // {list(): [{id,label}], get(): id, set(id): {ok}}
    setVoices: (api) => { voiceApi = api && typeof api.list === 'function' ? api : null; },
    stopAudio: stopPlayer,
    refresh
  };
}
