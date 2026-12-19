// The notice strip — ONE overlaid row for everything that used to float
// (Lenny, 2026-10-23 01:20: "the two pills stack on top of each other in
// different styles and cover the chat header and text. Make them ONE notice
// strip with one style: one item showing, +N for the rest, swipe or the arrow
// to go to the next, a single X, and it must never cover the chat header or
// the messages").
//
// Why the old pills failed: Carl's decision popup (#supercarlHost, fixed under
// the app bar, z 9200) rendered a ✕ (#scDismiss) that NOTHING bound after the
// 2026-10-20 audio-pills refactor moved it into the shared row markup; and the
// Reply-ready mini pill (#aloudMini, z 60) sat under that popup's layer whenever
// the two met, so its ✕ was eaten by the card above it.
//
// How this one works: the strip is fixed below the app bar, above #view, so it
// keeps its position without pushing the sessions or other page content down.
// When there is nothing to show it is `hidden` and takes no space.
// Sources (supercarl-inbox.js, aloud-mini.js) hand it their items with
// setNotices(source, items); the strip shows one, counts the rest, steps on the
// arrow or a horizontal swipe, and its single ✕ dismisses the shown item: the
// source is told (onDismiss) and the id is remembered on this device
// (ms_notice_dismissed) so a reload never brings that item back. A new item
// has a new id and shows again. Nothing is approved, cancelled or deleted by a
// dismiss — the items live on in Carl's inbox.
import { rateLabel, nextVoiceRate, onVoiceRate } from './voice-rate.js?v=1';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const DISMISSED_KEY = 'ms_notice_dismissed';
const DISMISSED_CAP = 80;

let host = null;
const sources = new Map();   // source → [{ id, html, wire?, onDismiss?, dismissLabel?, dismissTitle? }]
let curId = null;
let sig = '';

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };
function dismissed() {
  try { const a = JSON.parse(lsGet(DISMISSED_KEY) || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch { return []; }
}
/** Has this item's ✕ been tapped before on this device? */
export function remembered(id) { return dismissed().includes(String(id)); }
/** Remember a dismissed id (newest last, capped). */
export function remember(id) {
  const list = dismissed().filter((x) => x !== String(id));
  list.push(String(id));
  lsSet(DISMISSED_KEY, JSON.stringify(list.slice(-DISMISSED_CAP)));
}

/** The strip element (created below the app bar if index.html has none). */
export function noticeHost() {
  if (host && host.isConnected) return host;
  host = document.getElementById('noticeStrip');
  if (!host) {
    host = document.createElement('div');
    host.id = 'noticeStrip';
    host.hidden = true;
    const app = document.getElementById('app') || document.body;
    const view = document.getElementById('view');
    if (view && view.parentNode === app) app.insertBefore(host, view); else app.prepend(host);
  }
  if (!host.dataset.wired) { host.dataset.wired = '1'; wireHost(host); }
  return host;
}

function all() {
  const out = [];
  for (const items of sources.values()) for (const it of items) if (it && it.id && !remembered(it.id)) out.push(it);
  return out;
}

/** A source's current items (the whole list each time; the strip diffs). */
export function setNotices(source, items) {
  sources.set(source, Array.isArray(items) ? items.filter(Boolean) : []);
  render();
}
export function clearNotices(source) { sources.delete(source); render(); }
/** The item on show, if any. */
export function currentNotice() { return all().find((x) => x.id === curId) || null; }
/** Show the next (dir 1) or previous (dir -1) item. */
export function stepNotice(dir = 1) {
  const list = all();
  if (list.length < 2) return;
  let i = list.findIndex((x) => x.id === curId);
  i = (i + (dir < 0 ? -1 : 1) + list.length) % list.length;
  curId = list[i].id;
  sig = '';
  render();
}
/** The single ✕: tell the source, remember the id, show the next item (or nothing). */
export function dismissCurrent() {
  const it = all().find((x) => x.id === curId);
  if (!it) return false;
  remember(it.id);
  try { it.onDismiss && it.onDismiss(it); } catch (e) { console.warn('[notices] dismiss', e); }
  for (const [k, items] of sources) if (items.includes(it)) sources.set(k, items.filter((x) => x !== it));
  sig = '';
  render();
  return true;
}

function render() {
  const h = noticeHost();
  const list = all();
  if (!list.length) {
    if (!h.hidden || h.innerHTML) { h.hidden = true; h.innerHTML = ''; }
    curId = null; sig = '';
    return;
  }
  let i = list.findIndex((x) => x.id === curId);
  if (i < 0) { i = 0; curId = list[0].id; }
  const it = list[i];
  const more = list.length - 1;
  const s = `${it.id}\u0001${it.html}\u0001${more}\u0001${i}`;
  if (s === sig && !h.hidden && h.firstElementChild) return;
  sig = s;
  h.hidden = false;
  h.innerHTML = `<div class="ns-row" data-ns="${esc(it.id)}" role="region" aria-label="Notices${more ? `, ${more} more` : ''}">
      <div class="ns-item">${it.html}</div>
      ${more ? `<button type="button" class="ns-next" aria-label="Next notice: ${more} more" title="${more} more — next"><span class="ns-cnt">+${more}</span><span class="ns-arr" aria-hidden="true">›</span></button>` : ''}
      ${it.rate ? `<button type="button" class="ns-rate" aria-label="Voice speed ${esc(rateLabel())}, tap for the next step" title="Voice speed — tap for the next step (1× to 2×, pitch kept)">${esc(rateLabel())}</button>` : ''}
      <button type="button" class="ns-x" id="nsDismiss" aria-label="${esc(it.dismissLabel || 'Dismiss this notice; it stays in the inbox')}" title="${esc(it.dismissTitle || 'Dismiss: it stays in Carl’s inbox. Nothing is approved or cancelled.')}">✕</button>
    </div>`;
  try { it.wire && it.wire(h.querySelector('.ns-item'), it); } catch (e) { console.warn('[notices] wire', e); }
}

function wireHost(h) {
  onVoiceRate((r) => { const b = h.querySelector('.ns-rate'); if (b) b.textContent = `${r}×`; });
  h.addEventListener('click', (e) => {
    if (e.target.closest('.ns-next')) { stepNotice(1); return; }
    const rb = e.target.closest('.ns-rate');
    if (rb) { rb.textContent = `${nextVoiceRate()}×`; return; }   // the device-wide voice speed (voice-rate.js); every live player follows
    if (e.target.closest('.ns-x')) { dismissCurrent(); }
  });
  // A horizontal swipe on the row (finger or pen) steps through the items; a
  // tap on any control inside the item is left to that control.
  let p = null;
  h.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.button) return;
    if (e.target.closest('button, a, select, input, textarea')) return;
    p = { id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  h.addEventListener('pointermove', (e) => {
    if (!p || e.pointerId !== p.id) return;
    const dx = e.clientX - p.x; const dy = e.clientY - p.y;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.3) { p = null; stepNotice(dx < 0 ? 1 : -1); }
  });
  const end = (e) => { if (p && e.pointerId === p.id) p = null; };
  h.addEventListener('pointerup', end);
  h.addEventListener('pointercancel', end);
}
