// Aloud mini — the "Reply ready" offer and the follow-you player controls.
//
// Two jobs (Lenny 2026-08-19):
//  1. A reply finishes in a session you are NOT looking at → an offer appears:
//     "Reply ready — <session> ▶". It never speaks uninvited. Tap ▶ and the
//     plain-english summary plays while you stay wherever you are, the offer
//     turning into controls: ⟲15 · ⏯ · ⟳15 · speed · ✕.
//  2. You walk out of a chat (or the #/aloud dock) mid-read → the audio keeps
//     going and the same controls appear so the voice is never orphaned.
//     (aloud-chat.js / aloud-dock.js dispatch 'aloud:takeover'.)
//
// 2026-10-23 (Lenny: "the X does nothing… the two pills stack… make them ONE
// notice strip"): this module no longer owns a floating element. Both the
// offer and the controls are items in the shared notice strip
// (notice-strip.js), docked in flow under the app bar beside Carl's decision
// asks — one style, one ✕. A dismissed offer is remembered on this device by
// its id (session key + a hash of the summary), so a reload or a replayed
// event never brings that one back; the next new reply shows again. The
// speed chip on the controls is the device-wide voice speed (voice-rate.js).
import { on, S } from './app.js';
import { setNotices, remembered } from './notice-strip.js?v=1';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const SOURCE = 'aloud';
const OFFER_TTL_MS = 90000;   // a stale offer should not haunt the strip

let offer = null;        // { id, key, name, pe }
let ctl = null;          // { name } while audio plays from here
let offerT = 0;
let unsubState = null;
let deps = null;         // lazily imported { getInstance, extractPlainEnglish }

async function lib() {
  if (deps) return deps;
  const [dock, chatm] = await Promise.all([
    import('./aloud-dock.js?v=5'),
    import('./aloud-chat.js?v=8'),
  ]);
  deps = { getInstance: dock.getInstance, extractPlainEnglish: chatm.extractPlainEnglish };
  return deps;
}

// djb2 → base36: a stable id for "this summary from this session".
function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
export const offerId = (key, pe) => `aloud:${key}:${hash(String(pe || ''))}`;

function sessionName(key) {
  const s = (S.sessions || []).find((x) => x.key === key);
  return (s && s.name) || key;
}

function publish() {
  const items = [];
  if (ctl) items.push(controlsItem());
  else if (offer) items.push(offerItem());
  setNotices(SOURCE, items);
}

/** "Reply ready — Gas Project ▶" */
function offerItem() {
  const o = offer;
  return {
    id: o.id,
    html: `<div class="am-row" data-am-offer="${esc(o.key)}">
        <span class="am-dot" aria-hidden="true"></span>
        <span class="am-name">Reply ready — <b>${esc(o.name)}</b></span>
        <button type="button" class="am-btn am-play" data-am="play" aria-label="Play the summary: ${esc(o.name)}" title="Play it">▶</button>
      </div>`,
    wire: (el) => {
      el.querySelector('[data-am="play"]').onclick = async () => {
        const { getInstance } = await lib();
        const inst = getInstance();
        inst.lastRaw = o.pe;
        inst.load(o.pe);
        offer = null; clearTimeout(offerT);
        showControls(o.name);
      };
    },
    onDismiss: () => { offer = null; clearTimeout(offerT); },
    dismissLabel: 'Dismiss this reply offer',
    dismissTitle: 'Dismiss: the reply stays in its chat and in Carl’s inbox.',
  };
}

function showOffer(key, pe) {
  const id = offerId(key, pe);
  if (remembered(id)) return;                    // he put this one away already (this device)
  offer = { id, key, pe, name: sessionName(key) };
  clearTimeout(offerT);
  offerT = setTimeout(() => { if (offer && offer.id === id) { offer = null; publish(); } }, OFFER_TTL_MS);
  publish();
}

/** ⟲15 · ⏯ · ⟳15 (+ the strip's speed chip and ✕) — while audio plays on some other page. */
function controlsItem() {
  const name = ctl.name;
  return {
    id: 'aloud:controls',
    html: `<div class="am-row am-ctl">
        <span class="am-dot speaking" aria-hidden="true"></span>
        <span class="am-name">${esc(name || 'Aloud')}</span>
        <button type="button" class="am-btn" data-am="back" title="Back 15 seconds" aria-label="Back 15 seconds">⟲15</button>
        <button type="button" class="am-btn am-play" data-am="play" title="Play / pause" aria-label="Play or pause">⏸</button>
        <button type="button" class="am-btn" data-am="fwd" title="Forward 15 seconds" aria-label="Forward 15 seconds">⟳15</button>
      </div>`,
    wire: async (el) => {
      const { getInstance } = await lib();
      const inst = getInstance();
      el.querySelector('[data-am="back"]').onclick = () => inst.seekBy(-15);
      el.querySelector('[data-am="fwd"]').onclick = () => inst.seekBy(15);
      el.querySelector('[data-am="play"]').onclick = () => { inst.playing ? inst.pause() : inst.play(); };
      paintState(el, { playing: inst.playing });
    },
    rate: true,   // the strip's own speed chip (voice-rate.js)
    onDismiss: async () => {
      try { const { getInstance } = await lib(); getInstance().pause(); } catch { /* ignore */ }
      endControls();
    },
    dismissLabel: 'Stop and put the player away',
    dismissTitle: 'Stop',
  };
}

function paintState(el, st) {
  if (!el) return;
  const b = el.querySelector('[data-am="play"]');
  if (b) b.textContent = st.playing ? '⏸' : '▶';
  el.querySelector('.am-dot')?.classList.toggle('speaking', !!st.playing);
}

function endControls() {
  if (unsubState) { unsubState(); unsubState = null; }
  ctl = null;
  publish();
}

export async function showControls(name) {
  const { getInstance } = await lib();
  const inst = getInstance();
  ctl = { name: name || 'Aloud' };
  publish();
  if (unsubState) unsubState();
  let doneT = 0;
  unsubState = inst.onState((st) => {
    if (!ctl) return;
    paintState(document.querySelector('#noticeStrip .am-ctl'), st);
    // finished → dissolve on its own
    if (!st.playing && st.total > 0 && st.pos >= st.total - 0.45) {
      clearTimeout(doneT);
      doneT = setTimeout(() => { if (ctl) endControls(); }, 2500);
    }
  });
}

function activeChatKey() {
  const m = location.hash.match(/^#\/sessions\/([^/]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

export function init() {
  // A finished run somewhere else → offer, never interrupt.
  on('claude.event', async (m) => {
    const ev = m.ev || {};
    if (ev.kind !== 'done' || ev.soft || !ev.ok || !ev.text) return;
    if (m.key === activeChatKey()) return;         // the open chat handles its own read
    if (ctl) return;                               // already listening to something
    const { extractPlainEnglish } = await lib();
    const pe = extractPlainEnglish(ev.text);
    if (!pe) return;
    showOffer(m.key, pe);
  });

  // A view walked away from live audio → keep it, show the controls.
  document.addEventListener('aloud:takeover', (e) => {
    showControls((e.detail && e.detail.name) || '');
  });

}
init();
