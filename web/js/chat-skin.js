// The chat skin shared by Fieldagent (#/fieldagent), SuperCARL (#/talk) and the agent
// desks: the look copied from Claude's own chat, in the colour schemes of the
// ONE shared theme list (chat-themes.js) Lenny picks from a row of swatches in
// either page's sidebar (Lenny, 2026-10-20: "give me an option to totally
// change the color scheme"; 2026-10-22: his own saved custom themes join the row).
//
// A page puts data-cs-scheme on its shell (applyScheme) and styles itself with
// the --cl-* tokens; the scheme rules below fill them in. The pick is one per
// device (localStorage ms_chat_scheme) and every shell follows it. The ＋ at the
// end of the row opens the custom-colour editor (theme-editor.js); a saved,
// renamed or deleted custom theme re-renders the tokens and every row at once.

import { allThemes, themeById, isCustomId, followedThemeId } from './chat-themes.js?v=3';

export const SCHEME_KEY = 'ms_chat_scheme';

/** The schemes as the row shows them, read fresh (custom ones come and go). */
export const schemes = () => allThemes().map((t) => ({ id: t.id, label: t.label, light: !!t.light, custom: !!t.custom, v: t.v }));
/** A snapshot for older importers; prefer schemes(). */
export const SCHEMES = schemes();
const isLight = (id) => !!(themeById(id) || {}).light;

const SHELLS = ':is(.fieldagent-shell, .cs-shell)';

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// The default is Muse (2026-10-22); a scheme he picked before stays his (a deleted custom one falls back).
export const schemeId = () => { const f = followedThemeId(); if (f) return f; const v = lsGet(SCHEME_KEY); return themeById(v) ? v : 'muse'; };

const STATIC = `
${SHELLS} { --cl-serif: 'Source Serif 4', 'Tiempos Text', Georgia, 'Times New Roman', serif; --cl-sans: 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif; --cl-them: var(--cl-raise2); }
.cs-schemes { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.cs-sw-group { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.cs-sw-group + .cs-sw-group, .cs-sw-group + .cs-sw-add { padding-left: 8px; border-left: 1px solid var(--cl-line2); }
.cs-schemes .lb { font: 500 12px/1 var(--cl-sans); color: var(--cl-muted); margin-right: 2px; }
.cs-sw { position: relative; flex: none; width: 24px; height: 24px; padding: 0; border-radius: 50%; border: 1px solid var(--cl-line2); cursor: pointer; overflow: hidden; }
.cs-sw i { position: absolute; right: 3px; bottom: 3px; width: 9px; height: 9px; border-radius: 50%; }
.cs-sw[aria-pressed=true] { box-shadow: 0 0 0 2px var(--cl-side), 0 0 0 4px var(--cl-accent); }
.cs-sw:focus-visible { outline: 2px solid var(--cl-accent); outline-offset: 3px; }
/* 2026-10-28 one sidebar for every agent (Carl, Fieldagent, the agent desks): the same name line,
   the same fold look and a theme row that never strands a dot on its own line */
.ad-brandname, .fieldagent-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ad-badge, .fieldagent-work { flex: none; }
.ad-fold summary, .fieldagent-fold summary, .cs-fold summary { gap: 12px; }
.ad-fold summary::after, .fieldagent-fold summary::after, .cs-fold summary::after { flex: none; margin-right: 4px; }
.fieldagent-fold summary::after, .cs-fold summary::after { content: ""; margin-left: auto; width: 6px; height: 6px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; transform: rotate(45deg) translateY(-2px); }
.fieldagent-fold[open] summary::after, .cs-fold[open] summary::after { transform: rotate(-135deg) translateY(-2px); }
.cs-fold summary { list-style: none; cursor: pointer; padding: 6px 4px; font: 500 12.5px/1.3 var(--cl-sans); color: var(--cl-muted); min-height: 32px; display: flex; align-items: center; border-radius: 7px; }
.cs-fold summary::-webkit-details-marker { display: none; }
.cs-fold[open] summary, .cs-fold summary:hover { color: var(--cl-text); }
:is(.ad-side, .fieldagent-side, .cs-side) .cs-schemes { row-gap: 4px; }
:is(.ad-side, .fieldagent-side, .cs-side) .cs-sw-group { gap: 5px; }
:is(.ad-side, .fieldagent-side, .cs-side) .cs-sw { width: 22px; height: 22px; }
:is(.ad-side, .fieldagent-side, .cs-side) .cs-sw-group[data-light] { order: 0; }
:is(.ad-side, .fieldagent-side, .cs-side) .cs-sw-add { order: 1; margin-left: 0; padding-left: 0; border-left: 0; width: 22px; }
:is(.ad-side, .fieldagent-side, .cs-side) .cs-schemes::before { content: ""; order: 2; flex-basis: 100%; height: 0; }
:is(.ad-side, .fieldagent-side, .cs-side) .cs-sw-group:not([data-light]) { order: 3; padding-left: 0; border-left: 0; }
/* a custom theme's swatch wears a small pen so he knows it is his to edit */
.cs-sw[data-custom] i { right: auto; bottom: auto; inset: 0; margin: auto; width: 10px; height: 10px; }
/* the ＋ at the end: Custom colours… */
.cs-sw-add { flex: none; box-sizing: border-box; width: 24px; height: 24px; margin-left: 2px; padding: 0 0 0 8px; border: 0; background: none; display: inline-grid; place-items: center; cursor: pointer; border-radius: 0; }
.cs-sw-add > i { display: grid; place-items: center; width: 24px; height: 24px; border-radius: 50%; border: 1px dashed var(--cl-line2); color: var(--cl-muted); font: 600 15px/1 var(--cl-sans); }
.cs-sw-add:hover > i, .cs-sw-add:focus-visible > i { color: var(--cl-text); border-color: var(--cl-accent); }
.cs-sw-add { width: auto; }
`;
const skinCss = () => schemes().map((s) => `${SHELLS}[data-cs-scheme=${s.id}] { color-scheme: ${s.light ? 'light' : 'dark'}; ${Object.entries(s.v).map(([k, v]) => `--cl-${k}: ${v};`).join(' ')} }`).join('\n') + STATIC;

/** Fonts + the scheme tokens, once per page. */
export function injectChatSkin() {
  if (!document.getElementById('cs-font')) {
    const l = document.createElement('link');
    l.id = 'cs-font'; l.rel = 'stylesheet';
    l.href = 'https://fonts.googleapis.com/css2?family=Source+Serif+4:opsz,wght@8..60,400;8..60,600&display=swap';
    document.head.appendChild(l);
  }
  if (document.getElementById('cs-skin-css')) return;
  const s = document.createElement('style');
  s.id = 'cs-skin-css';
  s.textContent = skinCss();
  document.head.appendChild(s);
}
/** Re-render the tokens after the theme list changed. */
export function refreshChatSkin() { const el = document.getElementById('cs-skin-css'); if (el) el.textContent = skinCss(); }

/** Put a scheme on a shell (data-cs-scheme, and data-cs-light for the light ones so CSS can ink small type darker). */
const seat = (el, id) => { el.dataset.csScheme = id; if (isLight(id)) el.dataset.csLight = ''; else delete el.dataset.csLight; };
const seatAll = (id) => {
  document.querySelectorAll('[data-cs-scheme]').forEach((el) => seat(el, id));
  document.querySelectorAll('.cs-sw[data-scheme]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.scheme === id)));
};
/** Put the device's scheme on a shell. */
export function applyScheme(el) { if (el) seat(el, schemeId()); }
/** Pick a scheme for the device: saved, every open shell re-skinned, every row repainted. */
export function pickScheme(id) { if (!themeById(id)) return; lsSet(SCHEME_KEY, id); seatAll(id); }

/** The swatch row ("Theme" + a circle per theme: light ones, dark ones, his own, then ＋). */
export function schemePickerHtml() {
  const cur = schemeId();
  const all = schemes();
  const sw = (s) => `<button type="button" class="cs-sw" data-scheme="${s.id}"${s.custom ? ' data-custom' : ''} aria-pressed="${s.id === cur}" title="${esc(s.label)} · ${s.custom ? 'yours' : s.light ? 'light' : 'dark'}" aria-label="${esc(s.label)} colours (${s.custom ? 'your own' : s.light ? 'light' : 'dark'})" style="background:${s.v.bg}"><i style="background:${s.v.accent}"></i></button>`;
  const customs = all.filter((s) => s.custom);
  return `<div class="cs-schemes" role="group" aria-label="Colour scheme"><span class="lb">Theme</span><span class="cs-sw-group" data-light>${all.filter((s) => s.light && !s.custom).map(sw).join('')}</span><span class="cs-sw-group" data-dark>${all.filter((s) => !s.light && !s.custom).map(sw).join('')}</span>${customs.length ? `<span class="cs-sw-group" data-custom>${customs.map(sw).join('')}</span>` : ''}<button type="button" class="cs-sw-add" aria-label="Custom colours" title="Custom colours…"><i aria-hidden="true">＋</i></button></div>`;
}
/** Redraw every swatch row on the page (after the theme list changed). */
export function repaintSchemePickers(root = document) { root.querySelectorAll('.cs-schemes').forEach((el) => { el.outerHTML = schemePickerHtml(); }); }

/** Open the custom-colour editor (theme-editor.js, loaded on first use). A save puts the theme on every shell. */
export function openSchemeEditor(opts = {}) {
  return import('./theme-editor.js?v=2').then((m) => m.openThemeEditor({ themeId: isCustomId(schemeId()) ? schemeId() : null, ...opts, onApply: (id) => { pickScheme(id); opts.onApply?.(id); } }));
}

/** Wire every swatch row under root: a tap re-skins every open shell at once; ＋ opens the editor. */
export function wireSchemePicker(root) {
  root.addEventListener('click', (e) => {
    const add = e.target.closest('.cs-sw-add');
    if (add && root.contains(add)) { openSchemeEditor(); return; }
    const b = e.target.closest('.cs-sw[data-scheme]');
    if (!b || !root.contains(b)) return;
    pickScheme(b.dataset.scheme);
  });
}

// A custom theme saved, renamed or deleted (chat-themes.js): fresh tokens, fresh rows,
// and a shell left on a deleted theme goes back to Muse (schemeId() already says so).
document.addEventListener('mu-themes-changed', () => { refreshChatSkin(); repaintSchemePickers(); seatAll(schemeId()); });
document.addEventListener('mu-app-theme', () => { seatAll(schemeId()); });
