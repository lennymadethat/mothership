// Carl's voice speed — ONE setting for every read-aloud on this device
// (Lenny, 2026-10-23: "applies to every read-aloud: orb, plain-English play,
// notice pill; remembered per device; keeps the pitch").
//
// Before this there were two speeds that never met: the speak buttons' rate in
// `ms_speak_rate` (app.js) and the Aloud engine's `rate` inside the `aloud`
// prefs blob (aloud-core.js), which the orb, "Read it to me" and the mini pill
// all read — and the mini pill's speed tap could never save (its engine
// instance is `minimal`, whose save() is inert). Now one key wins, both stores
// are written together, every live player is told at once, and the pitch is
// pinned so 2× never turns Carl into a chipmunk.
export const RATES = [1, 1.25, 1.5, 1.75, 2];
const KEY = 'ms_speak_rate';
const ALOUD_KEY = 'aloud';
const live = new Set();   // fns(rate): live players that must follow a change at once

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };
const valid = (r) => RATES.includes(Number(r)) ? Number(r) : null;

/** The device's speed: the app key first, else the Aloud engine's saved rate, else 1×. */
export function voiceRate() {
  const r = valid(lsGet(KEY));
  if (r) return r;
  try { const a = JSON.parse(lsGet(ALOUD_KEY) || 'null'); const ar = valid(a && a.rate); if (ar) return ar; } catch { /* not json */ }
  return 1;
}

/** Set it everywhere: both stores, every live player, and a `voice-rate` event on document. */
export function setVoiceRate(r) {
  const rate = valid(r) || 1;
  lsSet(KEY, String(rate));
  try {
    let a = {};
    try { a = JSON.parse(lsGet(ALOUD_KEY) || 'null') || {}; } catch { a = {}; }
    if (a && typeof a === 'object') { a.rate = rate; lsSet(ALOUD_KEY, JSON.stringify(a)); }
  } catch { /* leave the engine's prefs alone */ }
  for (const fn of live) { try { fn(rate); } catch { /* one bad player never blocks the rest */ } }
  try { document.dispatchEvent(new CustomEvent('voice-rate', { detail: { rate } })); } catch { /* no document */ }
  return rate;
}

/** The next step on the ladder (1 → 1.25 → … → 2 → 1). */
export function nextVoiceRate() {
  const i = RATES.indexOf(voiceRate());
  return setVoiceRate(RATES[(i + 1) % RATES.length]);
}

/** Make an <audio> play at the device speed with its pitch kept. Returns the element. */
export function applyRate(audio, rate = voiceRate()) {
  if (!audio) return audio;
  try {
    audio.playbackRate = rate;
    audio.defaultPlaybackRate = rate;
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
    audio.webkitPreservesPitch = true;
  } catch { /* a stub element in a test */ }
  return audio;
}

/** A live player registers to be told the moment the speed changes; returns the unsubscribe. */
export function onVoiceRate(fn) { live.add(fn); return () => live.delete(fn); }

export const rateLabel = (r = voiceRate()) => `${r}×`;

/** The five-step picker as buttons: `cls` on each, data-rate, aria-pressed on the current one. */
export function rateButtonsHtml(cls = 'vr-btn', cur = voiceRate()) {
  return RATES.map((r) => `<button type="button" class="${cls}" data-rate="${r}" aria-pressed="${r === cur}" aria-label="Voice speed ${r} times">${r}×</button>`).join('');
}

/** Paint aria-pressed on a row of rate buttons. */
export function paintRateButtons(root, cur = voiceRate()) {
  if (!root) return;
  root.querySelectorAll('[data-rate]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.rate) === cur)));
}
