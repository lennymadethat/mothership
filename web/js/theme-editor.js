// theme-editor.js — Lenny's custom colours (2026-10-22: "a Custom theme with a
// desktop control panel … the browser's native colour picker … a live preview
// … a readable-contrast warning … several named custom themes … rename or
// delete"). Opened from the ＋ at the end of any theme row (chat-skin.js) and
// from a session chat's Theme sheet (app.js). Six slots — background, the
// agent's bubble, his bubble, text, accent, sidebar — each an <input
// type="color">; chat-themes.js deriveTheme() turns them into the full token
// set, contrastReport() names every pair under 4.5:1, and while he edits the
// open chat wears the colours (inline vars, taken back on close unless saved).
// Saved themes live on the device (chat-themes.js customThemes) and show up in
// every theme row and session theme menu beside the built-in ones.

import { sheet, toast } from './app.js';
import { customThemes, themeById, deriveTheme, contrastReport, saveCustomTheme, renameCustomTheme, deleteCustomTheme, sessionVarsOf, CUSTOM_SLOTS, isHex } from './chat-themes.js?v=3';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const CSS = `
.te { font-family: 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif; }
.te h2 { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.te-saved { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 14px; }
.te-chip { display: inline-flex; align-items: center; gap: 7px; min-height: 34px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface); color: var(--text); font: 500 13px/1 inherit; cursor: pointer; }
.te-chip i { width: 12px; height: 12px; border-radius: 50%; border: 1px solid rgba(0,0,0,.25); }
.te-chip[aria-pressed="true"] { box-shadow: 0 0 0 2px var(--primary); }
.te-chip.new { border-style: dashed; color: var(--muted); }
.te-grid { display: grid; grid-template-columns: 1fr; gap: 14px; }
@media (min-width: 768px) { .te-grid { grid-template-columns: 1fr 1fr; align-items: start; } }
.te-slots { display: flex; flex-direction: column; }
.te-slot { display: grid; grid-template-columns: 1fr 64px; grid-template-rows: auto auto; align-items: center; column-gap: 12px; padding: 7px 0; border-bottom: 1px solid var(--line); cursor: pointer; }
.te-slot .te-l { grid-column: 1; font-size: 14px; font-weight: 600; color: var(--text); }
.te-slot .te-l small { display: block; margin-top: 1px; font-size: 12px; font-weight: 400; color: var(--muted); }
.te-slot input[type="color"] { grid-column: 2; grid-row: 1 / span 2; width: 64px; height: 48px; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 10px; background: none; cursor: pointer; }
.te-slot input[type="color"]::-webkit-color-swatch-wrapper { padding: 3px; }
.te-slot input[type="color"]::-webkit-color-swatch { border: 0; border-radius: 7px; }
.te-slot code { grid-column: 1; font-size: 12px; color: var(--muted); }
.te-preview { box-sizing: border-box; border-radius: 14px; padding: 12px; display: flex; flex-direction: column; gap: 8px; min-height: 200px; border: 1px solid var(--line); font-size: 14px; line-height: 1.45; }
.te-pv-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
.te-pv-head b { font-weight: 600; }
.te-pv-them, .te-pv-user { max-width: 86%; padding: 10px 14px; border-radius: 18px; }
.te-pv-user { align-self: flex-end; }
.te-pv-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: auto; }
.te-pv-small { font-size: 12px; }
.te-pv-send { min-height: 34px; padding: 0 16px; border-radius: 999px; border: 0; font: 600 13px/34px inherit; cursor: default; }
.te-contrast { list-style: none; margin: 12px 0 0; padding: 0; display: grid; gap: 4px; font-size: 13px; }
.te-contrast li { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 30px; padding: 4px 10px; border-radius: 8px; background: var(--surface); color: var(--text); }
.te-contrast li b { font-weight: 600; color: var(--muted); }
.te-contrast li.low { background: rgba(229,72,77,.12); }
.te-contrast li.low b { color: #e5484d; }
.te-warn { margin: 0 0 12px; padding: 8px 10px; border-radius: 8px; background: rgba(229,72,77,.12); font-size: 13px; font-weight: 600; color: #e5484d; }
#sheetHost .sheet:has(> .te) { background: var(--bg2, #0f1420); background-color: var(--bg2, #0f1420); }
.te-warn:empty { display: none; }
.te .actions { flex-wrap: wrap; }
.te .actions .btn.danger { color: #e5484d; }
/* a desk: the control panel gets room (the app's sheet is 600px by default) */
@media (min-width: 768px) { #sheetHost .sheet:has(> .te) { max-width: 940px; width: calc(100% - 48px); } }
`;
function injectCss() {
  if (document.getElementById('te-css')) return;
  const s = document.createElement('style'); s.id = 'te-css'; s.textContent = CSS; document.head.appendChild(s);
}

/* ── the live preview on the page: inline vars on every open shell and session chat, taken back on close ── */
const touched = [];
function previewOnPage(t) {
  const shells = [...document.querySelectorAll('[data-cs-scheme]')];
  const chats = [...document.querySelectorAll('.chat[data-mu-page], .chat[data-chat-theme]')];
  const views = chats.length ? [...document.querySelectorAll('#view')] : [];
  const put = (el, k, v) => { if (!touched.some((x) => x.el === el && x.k === k)) touched.push({ el, k, was: el.style.getPropertyValue(k) }); el.style.setProperty(k, v); };
  shells.forEach((el) => Object.entries(t.v).forEach(([k, v]) => put(el, `--cl-${k}`, v)));
  const sv = sessionVarsOf(t);
  [...chats, ...views].forEach((el) => Object.entries(sv).forEach(([k, v]) => { if (k !== 'color-scheme') put(el, k, v); }));
  const mark = (el, attr) => { if (!touched.some((x) => x.el === el && x.attr === attr)) touched.push({ el, attr, had: el.hasAttribute(attr) }); el.toggleAttribute(attr, !!t.light); };
  shells.forEach((el) => mark(el, 'data-cs-light'));
  chats.forEach((el) => mark(el, 'data-mu-light'));
}
function clearPreview() {
  // Vars go back to what they were; the light marks follow the theme the element is on NOW (a save or
  // a delete may have re-seated it while the editor was open), never a stale "had".
  touched.splice(0).forEach((x) => {
    if (x.attr === 'data-cs-light') x.el.toggleAttribute(x.attr, !!themeById(x.el.dataset.csScheme)?.light);
    else if (x.attr === 'data-mu-light') x.el.toggleAttribute(x.attr, !!themeById(x.el.dataset.chatTheme)?.light);
    else if (x.was) x.el.style.setProperty(x.k, x.was);
    else x.el.style.removeProperty(x.k);
  });
}

const startPicks = (themeId) => {
  const t = themeById(themeId) || themeById('muse');
  const p = t.picks || { bg: t.v.bg, them: t.v.them || t.v.raise2, user: t.v.user, text: t.v.text, accent: t.v.accent, side: t.v.side };
  const out = {};
  CUSTOM_SLOTS.forEach(({ k }) => { out[k] = isHex(p[k]) ? p[k] : (isHex(t.v[k]) ? t.v[k] : t.v.bg); });
  return out;
};

/**
 * Open the editor. `themeId`: a custom theme to edit (else a new one seeded
 * from the device's current scheme). `onApply(id)` runs after a save with the
 * saved theme's id; `onDeleted(id)` after a delete. Returns the sheet.
 */
export function openThemeEditor({ themeId = null, onApply, onDeleted } = {}) {
  injectCss();
  const st = { id: null, label: '', picks: startPicks(themeId || 'muse') };
  const load = (t) => { st.id = t.id; st.label = t.label; st.picks = startPicks(t.id); };
  if (themeId && themeById(themeId)?.custom) load(themeById(themeId));
  const slotsHtml = () => CUSTOM_SLOTS.map(({ k, label, hint }) => `<label class="te-slot" data-k="${k}"><span class="te-l">${esc(label)}<small>${esc(hint)}</small></span><input type="color" data-te-c="${k}" value="${esc(st.picks[k])}" aria-label="${esc(label)} colour"><code data-te-hex="${k}">${esc(st.picks[k])}</code></label>`).join('');
  const savedHtml = () => customThemes().map((t) => `<button type="button" class="te-chip" data-te-pick="${esc(t.id)}" aria-pressed="${t.id === st.id}"><i style="background:${esc(t.v.bg)};box-shadow:inset 0 0 0 3px ${esc(t.v.accent)}"></i>${esc(t.label)}</button>`).join('')
    + `<button type="button" class="te-chip new" data-te-new aria-pressed="${!st.id}">＋ New</button>`;
  const s = sheet(`
    <div class="te" data-te>
      <h2><span>Custom colours</span></h2>
      <div class="te-saved" data-te-saved role="group" aria-label="Your saved themes">${savedHtml()}</div>
      <p class="te-warn" data-te-warn></p>
      <div class="te-grid">
        <div class="te-slots" data-te-slots>${slotsHtml()}</div>
        <div class="te-preview" data-te-prev aria-label="Preview">
          <div class="te-pv-head"><b data-pv="name">Custom</b><span data-pv="small" class="te-pv-small">answered in 3.2 s · subscription, not billed</span></div>
          <div class="te-pv-them" data-pv="them">The reply reads like this, in the agent's bubble, with <a href="#" data-pv="link" onclick="return false">a link</a> in it.</div>
          <div class="te-pv-user" data-pv="user">And your own line sits here, on the right.</div>
          <div class="te-pv-row"><span class="te-pv-small" data-pv="muted">Small print, like a timestamp</span><button type="button" class="te-pv-send" data-pv="send" tabindex="-1">Send</button></div>
        </div>
      </div>
      <ul class="te-contrast" data-te-contrast aria-live="polite"></ul>
      <div class="field" style="margin-top:14px"><label for="teName">Name</label><input id="teName" data-te-name maxlength="40" placeholder="My colours" value="${esc(st.label)}"></div>
      <div class="actions">
        <button type="button" class="btn ghost danger" data-te-delete ${st.id ? '' : 'hidden'}>Delete</button>
        <button type="button" class="btn ghost" data-te-close>Close</button>
        <button type="button" class="btn" data-te-save>${st.id ? 'Save changes' : 'Save & use'}</button>
      </div>
    </div>`);
  const el = s.el;
  const q = (sel) => el.querySelector(sel);
  const derive = () => deriveTheme(st.picks, { id: st.id || undefined, label: (q('[data-te-name]').value || '').trim() || 'Custom' });
  const paint = () => {
    const t = derive();
    const v = t.v;
    CUSTOM_SLOTS.forEach(({ k }) => { const c = q(`[data-te-c="${k}"]`); if (c && c.value !== st.picks[k]) c.value = st.picks[k]; const h = q(`[data-te-hex="${k}"]`); if (h) h.textContent = st.picks[k]; });
    const pv = q('[data-te-prev]');
    pv.style.background = v.bg; pv.style.color = v.text; pv.style.borderColor = v.line2;
    const set = (name, css) => { const n = q(`[data-pv="${name}"]`); if (n) Object.assign(n.style, css); };
    set('name', { color: v.text }); set('small', { color: v.muted }); set('muted', { color: v.muted });
    set('them', { background: v.them, color: v.body }); set('link', { color: v.link });
    set('user', { background: v.user, color: v.text }); set('send', { background: v.send, color: v['send-ink'] });
    const rows = contrastReport(v);
    q('[data-te-contrast]').innerHTML = rows.map((r) => `<li class="${r.ok ? 'ok' : 'low'}"><span>${r.ok ? '✓' : '⚠'} ${esc(r.what)}</span><b>${r.ratio.toFixed(1)}:1</b></li>`).join('');
    const low = rows.filter((r) => !r.ok);
    q('[data-te-warn]').textContent = low.length ? `Hard to read: ${low.map((r) => r.what.toLowerCase()).join(', ')} under 4.5:1. Pick a darker or lighter text, bubble or accent.` : '';
    previewOnPage(t);
    return t;
  };
  el.addEventListener('input', (e) => {
    const c = e.target.closest('[data-te-c]');
    if (c) { if (isHex(c.value)) { st.picks[c.dataset.teC] = c.value.toLowerCase(); paint(); } return; }
    if (e.target.closest('[data-te-name]')) { const n = q('[data-pv="name"]'); if (n) n.textContent = (e.target.value || '').trim() || 'Custom'; }
  });
  const reseed = () => {
    q('[data-te-slots]').innerHTML = slotsHtml();
    q('[data-te-saved]').innerHTML = savedHtml();
    q('[data-te-name]').value = st.label;
    const n = q('[data-pv="name"]'); if (n) n.textContent = st.label || 'Custom';
    q('[data-te-delete]').hidden = !st.id;
    q('[data-te-save]').textContent = st.id ? 'Save changes' : 'Save & use';
    const d = q('[data-te-delete]'); d.textContent = 'Delete'; delete d.dataset.armed;
    paint();
  };
  el.addEventListener('click', (e) => {
    const pick = e.target.closest('[data-te-pick]');
    if (pick) { const t = themeById(pick.dataset.tePick); if (t) { load(t); reseed(); } return; }
    if (e.target.closest('[data-te-new]')) { st.id = null; st.label = ''; st.picks = startPicks('muse'); reseed(); return; }
    if (e.target.closest('[data-te-close]')) { close(); return; }
    if (e.target.closest('[data-te-save]')) {
      try {
        const t = derive();
        const saved = saveCustomTheme(t);
        if (st.id && saved.label !== st.label) renameCustomTheme(saved.id, saved.label);
        st.id = saved.id; st.label = saved.label;
        clearPreview();
        onApply?.(saved.id);
        toast(`${saved.label} saved`, 'ok');
        close(true);
      } catch (err) { toast(err.message || 'Could not save', 'err'); }
      return;
    }
    const del = e.target.closest('[data-te-delete]');
    if (del && st.id) {
      if (!del.dataset.armed) { del.dataset.armed = '1'; del.textContent = 'Really delete?'; return; }
      const id = st.id; const label = st.label;
      deleteCustomTheme(id);
      onDeleted?.(id);
      toast(`${label} deleted`, 'ok');
      st.id = null; st.label = ''; st.picks = startPicks('muse');
      reseed();
    }
  });
  const close = (saved = false) => { if (!saved) clearPreview(); s.close(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  const back = document.querySelector('#sheetHost .sheet-back');
  if (back) back.onclick = () => close();
  paint();
  return { el, close };
}
