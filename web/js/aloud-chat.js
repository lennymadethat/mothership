// Aloud chat mode — the session IS the Aloud page (Lenny 2026-08-19).
//
// The model's full technical reply still arrives untouched; this mode only
// changes what the CHAT SHOWS. Every assistant reply collapses into a small
// "Detail" pill; what stays visible is the reply's plain-english summary,
// rendered as karaoke word-spans in the thread. A CARL-blue orb floats at the
// top of the chat (with ⟲15 · ⏯ · ⟳15 under it) and, when a reply completes
// in the open chat, the summary is read automatically — words lighting up in
// place, the thread gently following. Expanding the pill reveals the whole
// original bubble: tool chips, the speak-button row, change review, all of it.
//
// The voice engine is the shared Aloud instance (aloud-dock.js) — headless
// here: core 2.6's onWord() emits {seg, word} while audio plays, and this
// module paints spans it built with the SAME tokenizer (planWords), so the
// indices line up by construction.
//
// Toggle: the 🔮 button in the chat header; localStorage ms_chat_aloud
// (default ON). Off = the classic chat, byte for byte.
import { esc, toast } from './app.js';
import { cleanText, chunkText, planWords, createAloudAura } from './aloud-core.js?v=28';
import { getInstance, closeDock } from './aloud-dock.js?v=5';
import { extractPlainEnglish } from './chat-look.js?v=8';

const MODE_KEY = 'ms_chat_aloud';

export function isOn() {
  try { return localStorage.getItem(MODE_KEY) !== '0'; } catch { return true; }
}
export function setOn(on) {
  try { localStorage.setItem(MODE_KEY, on ? '1' : '0'); } catch { /* ignore */ }
}

/** The summary block at the end of a reply (two formats: a line "In plain English:"
    then a fenced block of prose, or the legacy fence starting "PLAIN ENGLISH:").
    2026-10-22: the one parser lives in chat-look.js, shared with Summaries only. */
export { extractPlainEnglish };

/* ── per-chat state ── */
let chat = null;   // { root, scroll, key, strip, canvas, aura, raf, unsubWord, unsubState, playingRow, lastUserScroll }
const rowData = new WeakMap();   // rowEl → { segs: [{el, spans, words}], pe }

export function enter(chatRoot, key, scroll) {
  leave();
  if (!isOn()) return;
  chatRoot.classList.add('aloud-chat');
  const strip = document.createElement('div');
  strip.className = 'ac-strip';
  strip.innerHTML = `
    <canvas class="ac-orb" aria-hidden="true"></canvas>
    <div class="ac-transport" role="group" aria-label="Playback">
      <button type="button" data-ac="back" title="Back 15 seconds">⟲15</button>
      <button type="button" data-ac="play" title="Play / pause">▶</button>
      <button type="button" data-ac="fwd" title="Forward 15 seconds">⟳15</button>
    </div>`;
  const body = chatRoot.querySelector('.chat-body');
  (body || chatRoot).appendChild(strip);

  const canvas = strip.querySelector('.ac-orb');
  const aura = createAloudAura(canvas, (W, H) => ({ cx: W / 2, cy: H * 0.46, r: Math.min(H * 0.30, W * 0.18) }), 'ice');
  aura.resize();

  const inst = getInstance();
  chat = { root: chatRoot, scroll, key, strip, canvas, aura, raf: 0, playingRow: null, lastUserScroll: 0 };

  // orb breathes always; envelope drives it while reading
  const tick = (ms) => {
    if (!chat || chat.strip !== strip) return;
    aura.frame(ms, inst.getLevel(), true);
    chat.raf = requestAnimationFrame(tick);
  };
  chat.raf = requestAnimationFrame(tick);

  // transport
  const paintPlay = () => {
    const b = strip.querySelector('[data-ac="play"]');
    if (b) b.textContent = inst.playing ? '⏸' : '▶';
  };
  strip.querySelector('[data-ac="back"]').onclick = () => inst.seekBy(-15);
  strip.querySelector('[data-ac="fwd"]').onclick = () => inst.seekBy(15);
  strip.querySelector('[data-ac="play"]').onclick = () => {
    if (inst.playing) inst.pause();
    else if (inst.loaded) inst.play();
    else { const last = lastPeRow(); if (last) playRow(last); else toast('Nothing to read yet', ''); }
  };
  chat.unsubState = inst.onState(paintPlay);
  paintPlay();

  // any composer gesture blesses the audio elements for later autoplay
  const bless = () => { try { inst.unlock(); } catch { /* ignore */ } };
  chatRoot.addEventListener('pointerdown', bless, { once: true });
  chatRoot.addEventListener('keydown', bless, { once: true });

  // manual scrolling pauses the auto-follow for a few seconds
  scroll.addEventListener('wheel', () => { if (chat) chat.lastUserScroll = performance.now(); }, { passive: true });
  scroll.addEventListener('touchmove', () => { if (chat) chat.lastUserScroll = performance.now(); }, { passive: true });

  chat.unsubWord = inst.onWord(onWord);
}

export function leave() {
  if (!chat) return;
  if (chat.raf) cancelAnimationFrame(chat.raf);
  if (chat.unsubWord) chat.unsubWord();
  if (chat.unsubState) chat.unsubState();
  chat.strip.remove();
  chat.root.classList.remove('aloud-chat');
  const inst = getInstance();
  // Leaving mid-read: keep the audio, hand the controls to the floaty mini.
  if (inst.playing) {
    document.dispatchEvent(new CustomEvent('aloud:takeover', { detail: { name: chat.name || '' } }));
  }
  chat = null;
}
export function setName(n) { if (chat) chat.name = n; }
export function pauseForMedia() { const inst = getInstance(); if (inst.playing) inst.pause(); }

/* ── collapsing rows ── */

/** A reply that is still streaming: tuck the live bubble behind the pill.
    The pill lives in its own `.pe-wrap`, first child of the row — the summary
    (`.pe-text`) is a separate sibling, not nested inside the pill's wrap, so
    CSS `order` can place the revealed detail between them once opened (see
    app.css: pe-wrap order 0, toolchips/bubble/meta-line/change-review order
    1, pe-text order 2) without the pill ever moving. */
export function onStart(rowEl) {
  if (!isOn() || !rowEl || rowEl.querySelector('.pe-wrap')) return;
  rowEl.classList.add('pe-collapsed');
  const w = document.createElement('div');
  w.className = 'pe-wrap';
  w.innerHTML = `<button type="button" class="pe-pill"><span class="pe-chev">⌃</span> Detail</button>`;
  rowEl.prepend(w);
  wirePill(rowEl, w);
}

/** A finished reply: fill in the karaoke text; autoplay if asked. */
export function onDone(rowEl, rawText, opts = {}) {
  if (!isOn() || !rowEl) return;
  const pe = extractPlainEnglish(rawText);
  if (!pe) {
    // no summary block (errors, terse replies): show the classic bubble
    rowEl.classList.remove('pe-collapsed');
    rowEl.querySelector('.pe-wrap')?.remove();
    rowEl.querySelector('.pe-text')?.remove();
    return;
  }
  rowEl.classList.add('pe-collapsed', 'pe-done');
  let w = rowEl.querySelector('.pe-wrap');
  if (!w) {
    w = document.createElement('div');
    w.className = 'pe-wrap';
    w.innerHTML = `<button type="button" class="pe-pill"><span class="pe-chev">⌃</span> Detail</button>`;
    rowEl.prepend(w);
    wirePill(rowEl, w);
  }
  let t = rowEl.querySelector('.pe-text');
  if (!t) {
    t = document.createElement('div');
    t.className = 'pe-text';
    rowEl.appendChild(t);
  }
  buildSpans(rowEl, t, pe);
  if (opts.autoplay && chat) playRow(rowEl);
}

/** Sweep every finished assistant row in the thread (transcript/snapshot load). */
export function processAll(scroll) {
  if (!isOn()) return;
  scroll.querySelectorAll('.msg.ai').forEach((row) => {
    if (row.querySelector('.pe-wrap') || row.querySelector('.bubble.streaming')) return;
    if (row.classList.contains('fail')) return;
    const copy = row.querySelector('.copybtn');
    const raw = copy ? copy.dataset.copy : '';
    if (raw) onDone(row, raw);
  });
}

function wirePill(rowEl, w) {
  const pill = w.querySelector('.pe-pill');
  pill.onclick = (e) => {
    e.stopPropagation();
    const open = rowEl.classList.toggle('pe-open');
    const chev = pill.querySelector('.pe-chev');
    if (chev) chev.textContent = open ? '⌄' : '⌃';
  };
}

function buildSpans(rowEl, textEl, pe) {
  const segs = chunkText(cleanText(pe, 'skip'));
  textEl.innerHTML = '';
  const data = { pe, segs: [] };
  segs.forEach((segText) => {
    const p = document.createElement('p');
    p.className = 'pe-seg';
    const words = planWords(segText);
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const wd of words) {
      if (wd.s > last) frag.appendChild(document.createTextNode(segText.slice(last, wd.s)));
      const sp = document.createElement('span');
      sp.className = 'pe-w';
      sp.textContent = segText.slice(wd.s, wd.e);
      frag.appendChild(sp);
      last = wd.e;
    }
    if (last < segText.length) frag.appendChild(document.createTextNode(segText.slice(last)));
    p.appendChild(frag);
    textEl.appendChild(p);
    data.segs.push({ el: p, spans: p.querySelectorAll('.pe-w') });
  });
  rowData.set(rowEl, data);
  textEl.title = 'Tap to hear this reply';
  textEl.onclick = () => playRow(rowEl);
}

function lastPeRow() {
  if (!chat) return null;
  const rows = chat.scroll.querySelectorAll('.msg.ai.pe-done');
  return rows.length ? rows[rows.length - 1] : null;
}

export function playRow(rowEl) {
  const data = rowData.get(rowEl);
  if (!data || !chat) return;
  closeDock();                       // never two readers at once
  clearMarks();
  chat.playingRow = rowEl;
  const inst = getInstance();
  inst.lastRaw = data.pe;
  inst.load(data.pe);
}

function clearMarks() {
  if (!chat || !chat.playingRow) return;
  const data = rowData.get(chat.playingRow);
  if (data) for (const s of data.segs) s.spans.forEach((x) => x.classList.remove('on', 'done'));
  chat.playingRow = null;
}

let lastSeg = -1, lastWord = -1;
function onWord({ seg, word }) {
  if (!chat || !chat.playingRow) return;
  const data = rowData.get(chat.playingRow);
  if (!data) return;
  if (seg < 0) { lastSeg = -1; lastWord = -1; return; }
  const S2 = data.segs;
  // mark everything before (seg, word) done, the live one on, everything after clean
  for (let i = 0; i < S2.length; i++) {
    const spans = S2[i].spans;
    if (i < seg) { spans.forEach((x) => { x.classList.remove('on'); x.classList.add('done'); }); continue; }
    if (i > seg) { if (i === lastSeg || lastSeg === -1) spans.forEach((x) => x.classList.remove('on', 'done')); continue; }
    for (let k = 0; k < spans.length; k++) {
      if (k < word) { spans[k].classList.remove('on'); spans[k].classList.add('done'); }
      else if (k === word) { spans[k].classList.add('on'); spans[k].classList.remove('done'); }
      else { spans[k].classList.remove('on', 'done'); }
    }
    // gentle follow: keep the live word in view unless he just scrolled himself
    const sp = spans[Math.max(0, word)];
    if (sp && performance.now() - chat.lastUserScroll > 2500) {
      const r = sp.getBoundingClientRect();
      const c = chat.scroll.getBoundingClientRect();
      if (r.top < c.top + 60 || r.bottom > c.bottom - 90) {
        try { sp.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* ignore */ }
      }
    }
  }
  lastSeg = seg; lastWord = word;
}
