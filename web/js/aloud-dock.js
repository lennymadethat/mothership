// Aloud dock — the orb + karaoke, with NO chrome at all (Lenny 2026-08-19:
// "totally invisible container… less is a lot more").
//
// Desktop: the CARL-blue orb simply appears centered in the dead space right
// of the chat column, the PLAIN ENGLISH text floats beneath it doing the
// AgentHub word-follow karaoke, and under that sit exactly three floating
// controls — ⟲15 · play/pause · ⟳15. No panel, no title, no scrub bar, no
// close button: it fades itself away when the read finishes, Esc dismisses
// it, and tapping the same orb button mid-read dismisses it too. The text is
// display-only — a mouse wheel over it does nothing (core `minimal` mode).
//
// Phone: the same thing appears INLINE, right under the reply's button row —
// the chat scrolls to it, it reads, it fades out, and the composer is right
// there for the next message.
//
// Same aloud-core as the tab and the standalone app; `minimal:true` forces
// aura+karaoke on and never writes prefs, `storageKey:'aloud'` means speed
// and voice follow whatever is set in the Aloud tab.
import { createAloud } from './aloud-core.js?v=28';
import { toast } from './app.js';
import { voiceRate, onVoiceRate } from './voice-rate.js?v=1';

const API = 'https://example.com';
const WIDE = '(min-width: 1100px)';

let inst = null;
let host = null;
let fadeT = 0;
let lastText = '';

function instance() {
  if (inst) return inst;
  inst = createAloud({
    api: API,
    embedded: true,
    chrome: false,
    minimal: true,
    skin: 'ice',
    storageKey: 'aloud',
    toast: (msg, bad) => toast(msg, bad ? 'err' : ''),
    artwork: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }
    ]
  });
  inst.onState(onState);
  // The device-wide voice speed (voice-rate.js): start on it, follow it live.
  try { if (inst.cfg && inst.cfg.rate !== voiceRate()) inst.setRate(voiceRate()); } catch { /* engine without setRate */ }
  onVoiceRate((r) => { try { inst.setRate(r); } catch { /* ignore */ } });
  return inst;
}

// When the read finishes, the whole apparition dissolves on its own.
function onState(st) {
  stale();
  if (!host) return;
  if (st.playing) { clearTimeout(fadeT); host.classList.remove('fade'); return; }
  if (st.total > 0 && st.pos >= st.total - 0.45) {
    clearTimeout(fadeT);
    host.classList.add('fade');
    fadeT = setTimeout(closeDock, 1600);
  }
}

// A chat re-render can wipe an inline host out from under us — audio keeps
// playing (same rule as leaving the #/aloud tab), but the instance must not
// stay "mounted" on a detached tree.
function stale() {
  if (host && !host.isConnected) {
    if (inst && inst.mounted) inst.unmount();
    host = null;
  }
}

export function isOpen() { stale(); return !!host; }

/** The one shared voice — the #/aloud tab dock, the chat karaoke and the
    floaty mini all drive this same instance, so only one thing ever reads. */
export function getInstance() { return instance(); }

export function closeDock() {
  clearTimeout(fadeT);
  if (inst) { try { inst.pause(); } catch { /* ignore */ } }
  if (inst && inst.mounted) inst.unmount();
  if (host) host.remove();
  host = null;
}

/** Read `text` — floating right of the chat on desktop, inline under the
    message (o.anchor = its meta row) on a phone. */
export function readInDock(text, o = {}) {
  const t = String(text || '').trim();
  if (!t) return;
  stale();
  // Same orb tapped while it's reading = dismiss.
  if (host && lastText === t && inst && inst.playing) { closeDock(); return; }
  lastText = t;
  if (host) closeDock();   // fresh mount (position may change with the anchor)

  if (matchMedia(WIDE).matches) {
    host = document.createElement('div');
    host.id = 'aloudDock';
    document.body.appendChild(host);
  } else {
    const anchor = o.anchor && o.anchor.isConnected ? o.anchor : null;
    if (!anchor) { toast('Nothing to attach the reader to', 'err'); return; }
    host = document.createElement('div');
    host.className = 'aloud-inline';
    anchor.insertAdjacentElement('afterend', host);
    setTimeout(() => { try { host.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* ignore */ } }, 120);
  }

  const body = document.createElement('div');
  body.className = 'adk-body';
  body.style.setProperty('--al-orbh', '116px');
  body.style.setProperty('--al-bottom', '0px');
  host.appendChild(body);
  instance().mount(body);
  instance().lastRaw = t;
  instance().load(t);
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen()) closeDock(); });

// Leaving the page the dock was summoned on: the apparition must not linger
// painted over the next view. Audio keeps going — the floaty mini takes the
// controls (aloud-mini listens for this event).
window.addEventListener('hashchange', () => {
  const had = !!host;
  const playing = !!(inst && inst.playing);
  stale();   // a route re-render may have already wiped an inline host
  if (host) closeDock2Keep(playing);
  else if (had && playing) document.dispatchEvent(new CustomEvent('aloud:takeover', { detail: { name: '' } }));
});
function closeDock2Keep(keepAudio) {
  clearTimeout(fadeT);
  if (!keepAudio && inst) { try { inst.pause(); } catch { /* ignore */ } }
  if (inst && inst.mounted) inst.unmount();
  if (host) host.remove();
  host = null;
  if (keepAudio) document.dispatchEvent(new CustomEvent('aloud:takeover', { detail: { name: '' } }));
}
