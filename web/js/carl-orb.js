// carl-orb.js — Carl's chat gets the session orb (web ms-v312, 2026-10-20).
//
// Lenny: "give my CARL the orb just like regular mothership sessions — the orb
// floating at the center top of the Carl tab, and it responds just like a
// regular Mothership session." So: the same CARL-blue orb, the same engine and
// the same one shared voice as aloud-chat.js (aloud-dock's instance, so it can
// never talk over a session's orb or the mini pill), with ⟲15 · ⏯ · ⟳15 under
// it. When one of his replies lands while this page is open, its plain-English
// summary is read automatically and its words light up in the thread (the
// desk's own summary paragraph, `.ck-pet`, is karaoke'd in place). Tapping a
// summary, or its speaker, reads it again through this orb. The 🔮 Aloud
// switch (ms_chat_aloud) turns all of it off, as it does in sessions.
//
// 2026-10-21 (Lenny): docked above the composer instead of over the top of the
// thread (the thread's own bottom padding reserves its room, same trick as
// before, just flipped), hidden while the sidebar drawer is open or the
// composer is focused/the keyboard is up (it was painting over both — a phone
// screenshot showed it and a purple decision pill both sitting on top of the
// sidebar), and a "–" minimises it with a small 🔊 chip left in the header to
// bring it back; the choice is remembered (ms_carl_orb_min).
//
// carl-desk.js is untouched: this mounts beside it from talk.js and reads only
// its DOM and the op.event frames every desk already receives.
import { on } from './app.js';
import { cleanText, chunkText, planWords, createAloudAura } from './aloud-core.js?v=22';
import { getInstance, closeDock } from './aloud-dock.js?v=5';
import { extractPlainEnglish, isOn } from './aloud-chat.js?v=8';

const MIN_KEY = 'ms_carl_orb_min';
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };

const CSS = `
.co-host { position: relative; }
.co-host::before { content: ''; position: absolute; inset: auto 0 0 0; height: var(--co-fade, 190px); z-index: 5; pointer-events: none;
  background: linear-gradient(0deg, var(--cl-bg, #0a0e14) 0%, var(--cl-bg, #0a0e14) calc(100% - 48px), transparent 100%); }
.co-strip { position: absolute; bottom: 0; left: 50%; transform: translateX(-50%); z-index: 6; display: flex; flex-direction: column; align-items: center;
  pointer-events: none; width: 240px; transition: opacity .15s ease, transform .15s ease; }
.co-strip.co-hide { opacity: 0; transform: translateX(-50%) translateY(10px); }
.co-strip.co-hide .co-transport { pointer-events: none; }
.co-strip.co-min { display: none; }
.co-orb { width: 100%; height: 112px; pointer-events: none; display: block; }
.co-transport { display: flex; align-items: center; gap: 10px; pointer-events: auto; margin-top: -6px; }
.co-transport button { padding: 5px 10px; border-radius: 999px; border: 0; color: #8AC7DE; font: 700 12px 'Outfit', 'Inter', sans-serif;
  background: rgba(138, 199, 222, 0.08); cursor: pointer; min-height: 30px; }
.co-transport button:active { background: rgba(138, 199, 222, 0.2); }
.co-transport [data-co="play"] { font-size: 15px; padding: 6px 14px; }
.co-transport [data-co="min"] { font-size: 16px; padding: 5px 9px; }
.co-host .ck-scroll { padding-bottom: var(--co-pad, 160px); scroll-padding-bottom: var(--co-pad, 160px); }
.co-w { transition: color .12s; border-radius: 3px; }
.co-w.done { color: var(--cl-text, #eef3fb); }
.co-w.on { color: #E4F4FF; text-shadow: 0 0 12px rgba(138, 199, 222, 0.6); background: rgba(138, 199, 222, 0.12); }
.ck-pet[data-co] { cursor: pointer; }
.co-restore { font-size: 15px; }
@media (max-width: 899px) {
  .co-strip { width: 180px; }
  .co-orb { height: 84px; }
}
@media (prefers-reduced-motion: reduce) { .co-w { transition: none; } .co-strip { transition: none; } }
`;

function injectCss() {
  if (document.getElementById('carl-orb-css')) return;
  const s = document.createElement('style');
  s.id = 'carl-orb-css';
  s.textContent = CSS;
  document.head.appendChild(s);
}

/** Mount the orb above Carl's composer. -> destroy() */
export function mountCarlOrb(root) {
  if (!isOn()) return () => {};
  const scroll = root.querySelector('#ckScroll');
  const host = scroll && scroll.parentElement;
  if (!scroll || !host) return () => {};
  injectCss();
  host.classList.add('co-host');
  let minimized = lsGet(MIN_KEY) === '1';
  const strip = document.createElement('div');
  strip.className = 'co-strip';
  strip.innerHTML = `<canvas class="co-orb" aria-hidden="true"></canvas>
    <div class="co-transport" role="group" aria-label="Carl's voice">
      <button type="button" data-co="back" title="Back 15 seconds" aria-label="Back 15 seconds">⟲15</button>
      <button type="button" data-co="play" title="Play / pause" aria-label="Play">▶</button>
      <button type="button" data-co="fwd" title="Forward 15 seconds" aria-label="Forward 15 seconds">⟳15</button>
      <button type="button" data-co="min" title="Minimise" aria-label="Minimise Carl's voice">–</button>
    </div>`;
  host.appendChild(strip);
  // A small chip in the header brings a minimised orb back; hidden otherwise.
  const acts = root.querySelector('.ck-acts');
  const restore = document.createElement('button');
  restore.type = 'button';
  restore.className = 'ck-chip co-restore';
  restore.hidden = true;
  restore.title = 'Show Carl’s voice controls';
  restore.setAttribute('aria-label', 'Show Carl’s voice controls');
  restore.textContent = '🔊';
  if (acts) acts.prepend(restore);
  // The fade is solid down to the transport's bottom edge (now anchored to the
  // bottom of the thread, right above the composer), so no reply text shows
  // through behind the buttons.
  const place = () => {
    host.style.setProperty('--co-fade', `${strip.offsetHeight + 48}px`);
    host.style.setProperty('--co-pad', `${strip.offsetHeight + 36}px`);
  };
  place();
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
  if (ro) { ro.observe(host); ro.observe(strip); }
  const paintMin = () => {
    strip.classList.toggle('co-min', minimized);
    restore.hidden = !minimized;
    place();
  };
  paintMin();
  strip.querySelector('[data-co="min"]').onclick = () => {
    minimized = true; lsSet(MIN_KEY, '1'); paintMin();
    if (inst.playing) inst.pause();
  };
  restore.onclick = () => { minimized = false; lsSet(MIN_KEY, '0'); paintMin(); };

  // Hidden (not minimised — this is transient and un-persisted) while the
  // sidebar drawer covers the chat, or while he's typing / the keyboard is up.
  let suppressed = false;
  const paintHide = () => strip.classList.toggle('co-hide', suppressed);
  const shell = root.closest('.cs-shell');
  const checkSide = () => {
    const was = suppressed;
    suppressed = (shell && shell.dataset.side === 'drawer') || document.activeElement === inp;
    if (suppressed !== was) paintHide();
  };
  const inp = root.querySelector('#ckInp');
  const mo = shell && typeof MutationObserver === 'function' ? new MutationObserver(checkSide) : null;
  if (mo) mo.observe(shell, { attributes: true, attributeFilter: ['data-side'] });
  if (inp) { inp.addEventListener('focus', checkSide); inp.addEventListener('blur', checkSide); }

  const inst = getInstance();
  const canvas = strip.querySelector('.co-orb');
  const aura = createAloudAura(canvas, (W, H) => ({ cx: W / 2, cy: H * 0.46, r: Math.min(H * 0.30, W * 0.18) }), 'ice');
  aura.resize();
  let raf = 0;
  let alive = true;
  const tick = (ms) => { if (!alive) return; aura.frame(ms, inst.getLevel(), true); raf = requestAnimationFrame(tick); };
  raf = requestAnimationFrame(tick);
  const onResize = () => aura.resize();
  window.addEventListener('resize', onResize);

  // What is being read, painted word by word in the desk's own summary paragraph.
  let reading = null;      // { el, segs: [{spans}] }
  const playBtn = strip.querySelector('[data-co="play"]');
  const paintPlay = () => { playBtn.textContent = inst.playing ? '⏸' : '▶'; playBtn.setAttribute('aria-label', inst.playing ? 'Pause' : 'Play'); };
  const unsubState = inst.onState(paintPlay);
  paintPlay();

  function spansFor(el, pe) {
    // Rebuild the paragraph as word spans with the engine's own tokenizer, so indices line up.
    const segs = chunkText(cleanText(pe, 'skip'));
    el.innerHTML = '';
    const out = [];
    segs.forEach((segText, i) => {
      const words = planWords(segText);
      const frag = document.createDocumentFragment();
      let last = 0;
      for (const wd of words) {
        if (wd.s > last) frag.appendChild(document.createTextNode(segText.slice(last, wd.s)));
        const sp = document.createElement('span');
        sp.className = 'co-w';
        sp.textContent = segText.slice(wd.s, wd.e);
        frag.appendChild(sp);
        last = wd.e;
      }
      if (last < segText.length) frag.appendChild(document.createTextNode(segText.slice(last)));
      if (i) el.appendChild(document.createTextNode(' '));
      const box = document.createElement('span');
      box.appendChild(frag);
      el.appendChild(box);
      out.push({ spans: box.querySelectorAll('.co-w') });
    });
    return out;
  }
  function clearMarks() { if (reading) for (const s of reading.segs) s.spans.forEach((x) => x.classList.remove('on', 'done')); }
  function read(el, pe) {
    if (!pe) return;
    closeDock();                      // never two readers at once
    clearMarks();
    reading = el && el.isConnected ? { el, segs: el.dataset.co === pe.slice(0, 80) && el._coSegs ? el._coSegs : spansFor(el, pe) } : null;
    if (reading) { el.dataset.co = pe.slice(0, 80); el._coSegs = reading.segs; }
    inst.lastRaw = pe;
    inst.load(pe);
  }
  const unsubWord = inst.onWord(({ seg, word }) => {
    if (!reading || !reading.el.isConnected) return;
    if (seg < 0) return;
    reading.segs.forEach((s, i) => {
      s.spans.forEach((x, k) => {
        const done = i < seg || (i === seg && k < word);
        const now = i === seg && k === word;
        x.classList.toggle('done', done);
        x.classList.toggle('on', now);
      });
    });
    const cur = reading.segs[seg] && reading.segs[seg].spans[word];
    if (cur && performance.now() - lastUserScroll > 2500) {
      const r = cur.getBoundingClientRect(); const sr = scroll.getBoundingClientRect();
      if (r.top < sr.top + 160 || r.bottom > sr.bottom - 40) scroll.scrollTop += r.top - (sr.top + sr.height / 2);
    }
  });
  let lastUserScroll = 0;
  const markScroll = () => { lastUserScroll = performance.now(); };
  scroll.addEventListener('wheel', markScroll, { passive: true });
  scroll.addEventListener('touchmove', markScroll, { passive: true });

  // The newest summary paragraph on the page, and its text.
  const latestPet = () => { const all = root.querySelectorAll('.ck-pet'); return all.length ? all[all.length - 1] : null; };
  strip.querySelector('[data-co="back"]').onclick = () => inst.seekBy(-15);
  strip.querySelector('[data-co="fwd"]').onclick = () => inst.seekBy(15);
  playBtn.onclick = () => {
    if (inst.playing) inst.pause();
    else if (inst.loaded) inst.play();
    else { const el = latestPet(); if (el) read(el, el.textContent.trim()); }
  };
  // A tap on a summary, or on its speaker, reads it through this orb (the desk's
  // own speaker would start a second voice, so the click is taken here first).
  const onClick = (e) => {
    const spk = e.target.closest('[data-ck-play]');
    const pet = spk ? spk.closest('.ck-pe')?.querySelector('.ck-pet') : e.target.closest('.ck-pet');
    if (!pet || window.getSelection && String(window.getSelection()).length) return;
    e.preventDefault(); e.stopPropagation();
    read(pet, (pet._coSegs ? pet.textContent : pet.textContent).trim());
  };
  root.addEventListener('click', onClick, true);
  // Any first gesture blesses audio for the later automatic read.
  const bless = () => { try { inst.unlock(); } catch { /* not ready */ } };
  root.addEventListener('pointerdown', bless, { once: true });

  // A reply landed while this page is open: read its summary, like a session does.
  const unsubFrame = on('op.event', (m) => {
    if (!m || m.kind !== 'done' || document.visibilityState !== 'visible' || !isOn()) return;
    const pe = extractPlainEnglish(m.text || '');
    if (!pe) return;
    // The desk draws the reply on the same frame; read once its paragraph is there.
    let tries = 0;
    const go = () => {
      const el = latestPet();
      if (el && el.textContent.trim().slice(0, 40) === cleanText(pe, 'skip').slice(0, 40).trim()) return read(el, pe);
      if (++tries < 20) setTimeout(go, 150); else read(null, pe);
    };
    setTimeout(go, 60);
  });

  function destroy() {
    alive = false;
    cancelAnimationFrame(raf);
    window.removeEventListener('resize', onResize);
    root.removeEventListener('click', onClick, true);
    if (inp) { inp.removeEventListener('focus', checkSide); inp.removeEventListener('blur', checkSide); }
    if (mo) mo.disconnect();
    try { unsubWord(); unsubState(); unsubFrame(); } catch { /* gone */ }
    if (inst.playing) document.dispatchEvent(new CustomEvent('aloud:takeover', { detail: { name: 'Carl' } }));
    strip.remove();
    restore.remove();
    if (ro) ro.disconnect();
    host.classList.remove('co-host');
  }
  return destroy;
}
