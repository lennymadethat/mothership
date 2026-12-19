// CARL's Telegram settings — the last section of his sidebar (Lenny, 2026-10-23).
// The toggles live on the bridge (telegram.settings / telegram.settings.set →
// data/operator/telegram-settings.json) and telegram.js reads them on every
// message, so a flip takes effect at once with no restart. Styled with the
// chat skin's vars (--cl-*), so it follows the app theme like every other row.
import { req } from './app.js';

const STYLE_ID = 'cs-tg-css';
const CSS = `
.cs-tg-row { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 40px; padding: 0 10px; border: 1px solid var(--cl-line2); border-radius: 10px; background: none; color: var(--cl-body); font: 500 13px/1 var(--cl-sans); cursor: pointer; text-align: left; }
.cs-tg-row:hover { background: var(--cl-hover); color: var(--cl-text); }
.cs-tg-row svg { flex: none; color: var(--cl-muted); }
.cs-tg-row .lb { flex: 1; }
.cs-tg-row .st { font: 500 12px/1 var(--cl-sans); color: var(--cl-muted); }
.cs-tg-row .st[data-k=off] { color: #f5b842; }
.cs-shell[data-cs-light] .cs-tg-row .st[data-k=off] { color: #7a4f00; }
.cs-tg-row .chev { transition: transform .18s; color: var(--cl-muted); }
.cs-tg-row[aria-expanded="true"] .chev { transform: rotate(90deg); }
.cs-tg { display: flex; flex-direction: column; gap: 8px; padding: 2px 0 2px; }
/* Open, the section can be taller than the room left: the sidebar's footer becomes the scroller (one scroller, never nested). */
.cs-side:has(.cs-tg:not([hidden])) .cs-sidefoot { flex: 0 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--cl-line2) transparent; }
.cs-tg[hidden] { display: none; }
.cs-tg .mu-nrow { min-height: 38px; }
.cs-tg .mu-nrow .sub { display: block; margin-top: 3px; font: 400 11.5px/1.25 var(--cl-sans); color: var(--cl-muted); }
.cs-tg .mu-nrow > span:not(.sub) { flex: 1; min-width: 0; line-height: 1.2; padding: 7px 0; }
.cs-tg[data-off] .mu-nrow:not([data-tg=enabled]), .cs-tg[data-off] .cs-tg-style { opacity: .55; }
.cs-tg-style { display: flex; flex-direction: column; gap: 6px; }
.cs-tg-style .lb { font: 500 12px/1 var(--cl-sans); color: var(--cl-muted); }
.cs-tg-style .opts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.cs-tg-opt { appearance: none; min-height: 36px; padding: 4px 6px; border: 1px solid var(--cl-line2); border-radius: 8px; background: none; color: var(--cl-muted); font: 500 12px/1.15 var(--cl-sans); cursor: pointer; }
.cs-tg-opt:hover { color: var(--cl-text); }
.cs-tg-opt[aria-checked="true"] { background: var(--cl-raise2); color: var(--cl-text); border-color: var(--cl-text); }
.cs-tg-note { margin: 0; font: 400 11.5px/1.35 var(--cl-sans); color: var(--cl-muted); }
.cs-tg-note[data-k=err] { color: #ef6b6b; }
.cs-shell[data-cs-light] .cs-tg-note[data-k=err] { color: #b3261e; }
@media (prefers-reduced-motion: reduce) { .cs-tg-row .chev { transition: none; } }
`;

const TG_ICO = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 4 3 11l6 2 2 6 3-4 5 4 2-15Z"/><path d="m9 13 8-6"/></svg>';
const CHEV = '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
const OPEN_KEY = 'ms_carl_tg_open';

const SWITCHES = [
  ['enabled', 'Telegram on', 'Off: the bot neither sends nor answers.'],
  ['stamp', 'Footer stamp', 'answered in · cost'],
  ['mirror', 'Mirror desk messages', 'Copy what you type here into the chat'],
  ['attachments', 'Photos, files & voice', 'Pass them to Carl'],
  ['formatting', 'Real formatting', 'Bold, code and code blocks'],
];
const STYLES = [['summary', 'Summary only'], ['both', 'Summary + full'], ['one', 'One message']];

export function injectTelegramCss() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  document.head.appendChild(s);
}

export function telegramSectionHtml() {
  const open = localStorage.getItem(OPEN_KEY) === '1';
  return `<div class="cs-tg-wrap">
  <button type="button" class="cs-tg-row" id="csTgRow" aria-expanded="${open}" aria-controls="csTg">${TG_ICO}<span class="lb">Telegram</span><span class="st" id="csTgSt"></span>${CHEV}</button>
  <div class="cs-tg" id="csTg" role="group" aria-label="Telegram settings"${open ? '' : ' hidden'}>
    ${SWITCHES.map(([k, t, sub]) => `<button type="button" class="mu-nrow mu-sw" role="switch" aria-checked="false" data-tg="${k}"><span>${t}<span class="sub">${sub}</span></span><i class="mu-knob" aria-hidden="true"></i></button>`).join('')}
    <div class="cs-tg-style" role="radiogroup" aria-label="Reply style"><span class="lb">Replies</span><div class="opts">${STYLES.map(([k, t]) => `<button type="button" class="cs-tg-opt" role="radio" aria-checked="false" data-style="${k}">${t}</button>`).join('')}</div></div>
    <p class="cs-tg-note" id="csTgNote" aria-live="polite">Reading…</p>
  </div>
</div>`;
}

/** Wire the section inside `root`: read the bridge's settings, save each flip there. -> an unmount fn. */
export function wireTelegram(root, { call = req } = {}) {
  injectTelegramCss();
  const row = root.querySelector('#csTgRow');
  const panel = root.querySelector('#csTg');
  const st = root.querySelector('#csTgSt');
  const note = root.querySelector('#csTgNote');
  if (!row || !panel) return () => {};
  let cur = null;
  let dead = false;
  const say = (t, k = '') => { note.textContent = t; note.dataset.k = k; };
  const paint = () => {
    if (!cur) return;
    panel.querySelectorAll('.mu-nrow[data-tg]').forEach((b) => b.setAttribute('aria-checked', String(!!cur[b.dataset.tg])));
    panel.querySelectorAll('.cs-tg-opt').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.style === cur.replyStyle)));
    panel.toggleAttribute('data-off', !cur.enabled);
    st.textContent = cur.enabled ? 'On' : 'Paused';
    st.dataset.k = cur.enabled ? 'on' : 'off';
  };
  const failWords = (e) => {
    const m = String((e && (e.reason || e.error || e.message)) || e || 'no answer');
    return /unknown type telegram\.settings/.test(m) ? 'This bridge predates Telegram settings: update the bridge first.' : `Not saved: ${m}`;
  };
  // The page can mount before its socket is up: keep asking (every 1.5 s, ~1 min) until the bridge answers.
  let tries = 0;
  let retryT = null;
  const load = () => call('telegram.settings').then((r) => {
    if (dead) return;
    if (!r || r.ok === false || !r.settings) { say(failWords(r), 'err'); return; }
    cur = r.settings;
    paint();
    say(r.lane && r.lane.running ? 'Saved on this machine. A change takes effect on the next message.' : 'Saved on this machine. The Telegram lane is not running right now.');
  }, (e) => {
    if (dead) return;
    if (/not connected|timeout/.test(String(e && e.message)) && ++tries < 40) { say('Waiting for the machine…'); retryT = setTimeout(load, 1500); return; }
    say(failWords(e), 'err');
  });
  load();
  const save = (patch) => {
    if (!cur) return;
    const before = cur;
    cur = { ...cur, ...patch };
    paint();
    say('Saving…');
    call('telegram.settings.set', { patch }).then((r) => {
      if (dead) return;
      if (!r || r.ok === false || !r.settings) { cur = before; paint(); say(failWords(r), 'err'); return; }
      cur = r.settings;
      paint();
      say('Saved. It takes effect on the next message.');
    }, (e) => { if (dead) return; cur = before; paint(); say(failWords(e), 'err'); });
  };
  row.onclick = () => {
    const open = row.getAttribute('aria-expanded') !== 'true';
    row.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    try { localStorage.setItem(OPEN_KEY, open ? '1' : '0'); } catch { /* private mode */ }
    if (open) panel.scrollIntoView({ block: 'nearest' });
  };
  panel.addEventListener('click', (e) => {
    const sw = e.target.closest('.mu-nrow[data-tg]');
    if (sw && cur) { save({ [sw.dataset.tg]: !cur[sw.dataset.tg] }); return; }
    const opt = e.target.closest('.cs-tg-opt');
    if (opt && cur && opt.dataset.style !== cur.replyStyle) save({ replyStyle: opt.dataset.style });
  });
  return () => { dead = true; clearTimeout(retryT); };
}
