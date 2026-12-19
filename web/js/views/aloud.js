// Aloud — paste anything, hear it read aloud, as a Mothership tab.
//
// This is the SAME app as example.com, not a lookalike: the player
// is `../aloud-core.js`, a byte-for-byte twin of the aloud repo's
// public/core.js (change one, copy to the other in the same pass). This file
// only mounts it into #view and points it at the Aloud worker for audio —
// Workstation/Kokoro by default, the same Marcus voice CARL uses, cached at the
// edge and on this device.
//
// One instance lives for the whole session: leaving the tab unmounts the DOM
// but the audio keeps playing, and coming back repaints mid-sentence. The
// tab bar lights a small glow while it speaks (see renderTabbar → 'aloud').
import { toast } from '../app.js';
import { createAloud } from '../aloud-core.js?v=28';
import { voiceRate, onVoiceRate } from '../voice-rate.js?v=1';

export const ALOUD_API = 'https://example.com';

let inst = null;
const stateFns = new Set();

function instance() {
  if (inst) return inst;
  inst = createAloud({
    api: ALOUD_API,
    embedded: true,
    storageKey: 'aloud',            // same prefs key as the PWA: voice, speed, aura, karaoke
    installUrl: ALOUD_API + '/?install=1',   // "Get the app" → standalone PWA, straight onto its install row
    toast: (msg, bad) => toast(msg, bad ? 'err' : ''),
    artwork: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }
    ]
  });
  inst.onState((st) => { for (const f of stateFns) { try { f(st); } catch { /* ignore */ } } });
  // The device-wide voice speed (voice-rate.js): start on it, follow it live.
  try { if (inst.cfg && inst.cfg.rate !== voiceRate()) inst.setRate(voiceRate()); } catch { /* engine without setRate */ }
  onVoiceRate((r) => { try { inst.setRate(r); } catch { /* ignore */ } });
  // Warm the connection to the Aloud worker before the first tap.
  try {
    const l = document.createElement('link');
    l.rel = 'preconnect'; l.href = ALOUD_API; l.crossOrigin = 'anonymous';
    document.head.appendChild(l);
  } catch { /* ignore */ }
  return inst;
}

/** Playing right now? (for the tab-bar glow) */
export function isSpeaking() { return !!(inst && inst.playing); }
/** Subscribe to play state without forcing the instance into existence. */
export function onState(fn) { stateFns.add(fn); return () => stateFns.delete(fn); }

/** Let other desks hand text to Aloud (e.g. "read this reply"). */
export function readAloud(text) {
  const a = instance();
  a.lastRaw = String(text || '').trim();
  return a.load(text);
}

export function render(el) {
  const a = instance();
  const shell = document.createElement('div');
  shell.className = 'aloud-shell';
  el.appendChild(shell);
  a.mount(shell);
  // Mothership tab bar sits under the view: keep the CTA's own bottom pad small.
  shell.style.setProperty('--al-bottom', '0px');
}

export function destroy() {
  if (inst && inst.mounted) inst.unmount();
}
