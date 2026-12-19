// agent-avatar.js — a chat agent's face that reacts (web ms-v308, 2026-10-20).
//
// Lenny: "a Muse-style avatar for Fieldagent ... a thinking/working video plays
// seamlessly when he sends, a celebrating one when he's done, an idle look-
// around when the chat has been quiet a while, then back to the still image".
// Built for Fieldagent first and for CARL's chat later; SuperCARL keeps his orb for
// now (Lenny's call), so only the Fieldagent page mounts one today.
//
// How it stays seamless: the still is always underneath; a clip plays in a
// <video> stacked on top that fades in once it is actually playing and fades
// out when it ends, so a swap never shows a blank or a jump cut. Clips should
// start and end on the still's pose. A state with no clip (or a clip that fails
// to load) simply keeps the still — so Lenny's videos can arrive one at a time
// by filling in a path below.
//
//   working    loops while he works (from send until his reply ends)
//   celebrate  plays once when a reply lands
//   idle       plays once after the chat has been quiet for `quietMs`
//
// mountAvatar(host, AVATARS.fieldagent) -> { set(state), destroy() }

export const AVATARS = {
  contentAgent: { name: 'ContentAgent', still: '/img/contentAgent/still.png', face: '/img/contentAgent/still.png', clips: { working: '/img/contentAgent/working.mp4', celebrate: '/img/contentAgent/celebrate.mp4', idle: '/img/contentAgent/idle.mp4' }, loop: { working: true }, quietMs: 180000 },
  chief: { name: 'The Chief', still: '/img/chief/still.png', face: '/img/chief/still.png', clips: { working: '/img/chief/working.mp4', celebrate: '/img/chief/celebrate.mp4', idle: '/img/chief/idle.mp4' }, loop: { working: true }, quietMs: 180000 },
  fieldagent: {
    name: 'Fieldagent',
    // The whole video frame (1280x720 originals cut to 976x720 around him, shown at 650x480): clipboard and all, never cropped.
    still: '/img/fieldagent/fieldagent-full.jpg',
    face: '/img/fieldagent/fieldagent-still.jpg', // tight face crop for small square marks (sidebar)
    aspect: 650 / 480,
    clips: { working: '/img/fieldagent/fieldagent-working-full.mp4', celebrate: null, idle: '/img/fieldagent/fieldagent-idle-full.mp4' },
    loop: { working: true },
    quietMs: 3 * 60_000,
    // Cut-out versions (backdrop removed, transparent): a PNG still and VP9-alpha WebM clips.
    // Used by mountAvatar(..., {cutout:true}) where the browser can show WebM transparency; Safari gets the same frame on white.
    alpha: { still: '/img/fieldagent/fieldagent-full.png', clips: { working: '/img/fieldagent/fieldagent-working-full.webm', idle: '/img/fieldagent/fieldagent-idle-full.webm' } },
  },
  larryDesktop: {
    name: 'Fieldagent',
    // Lenny's portrait renders retain every pixel of the 720 x 1280 video frame.
    still: '/img/fieldagent/fieldagent-body-still.jpg',
    aspect: 720 / 1280,
    clips: { working: '/img/fieldagent/fieldagent-working-body.mp4', celebrate: null, idle: '/img/fieldagent/fieldagent-idle-body.mp4' },
    loop: { working: true },
    quietMs: 3 * 60_000,
    alpha: {
      still: '/img/fieldagent/fieldagent-body-still.png',
      clips: { working: '/img/fieldagent/fieldagent-working-body.webm', idle: '/img/fieldagent/fieldagent-idle-body.webm' },
    },
  },
};

const CSS = `
.av { position: relative; flex: none; width: var(--av, 44px); height: var(--av, 44px); border-radius: 50%; overflow: hidden; background: var(--cl-raise2, #222); box-shadow: 0 0 0 1px var(--cl-line2, rgba(255,255,255,.12)); }
.av img, .av video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
.av video { opacity: 0; transition: opacity .35s ease; }
.av video.on { opacity: 1; }
.av[data-s=working]::after { content: ''; position: absolute; inset: 0; border-radius: 50%; box-shadow: inset 0 0 0 2px var(--cl-accent, #d97757); animation: avPulse 1.6s ease-in-out infinite; }
@keyframes avPulse { 50% { box-shadow: inset 0 0 0 2px transparent; } }
/* Cut-out: no circle, no box, just him. The still hides while a clip plays (both are transparent, so they would double up). */
.av.cut { border-radius: 0; overflow: visible; background: transparent; box-shadow: none; }
.av.cut img, .av.cut video { transition: none; }
.av.cut.vid img { opacity: 0; }
.av.cut[data-s=working]::after { content: none; }
.av.cut[data-s=working] img, .av.cut[data-s=working] video { animation: avGlow 1.6s ease-in-out infinite; }
@keyframes avGlow { 50% { filter: drop-shadow(0 0 6px var(--cl-accent, #d97757)); } }
/* Whole frame (aspect set): a box the video's own shape, nothing cropped. */
.av.full { width: calc(var(--av, 44px) * var(--av-ar, 1)); border-radius: 14px; }
.av.full img, .av.full video { object-fit: contain; }
.av.full.cut { border-radius: 0; }
@media (prefers-reduced-motion: reduce) { .av video { display: none; } .av[data-s=working]::after { animation: none; } .av.cut.vid img { opacity: 1; } .av.cut[data-s=working] img { animation: none; } }
`;

function injectCss() {
  if (document.getElementById('av-css')) return;
  const s = document.createElement('style');
  s.id = 'av-css';
  s.textContent = CSS;
  document.head.appendChild(s);
}

// Only a browser that shows WebM transparency gets the cut-out (Safari plays VP9 WebM but drops its alpha).
function alphaOk() {
  try {
    const ua = navigator.userAgent;
    if (/Safari/.test(ua) && !/Chrome|Chromium|Android|Edg\//.test(ua)) return false;
    return !!document.createElement('video').canPlayType('video/webm; codecs="vp9"');
  } catch { return false; }
}

export function mountAvatar(host, baseCfg, { size = 44, label, cutout = false } = {}) {
  injectCss();
  const cut = !!(cutout && baseCfg.alpha && alphaOk());
  const cfg = cut ? { ...baseCfg, still: baseCfg.alpha.still, clips: { ...baseCfg.clips, ...baseCfg.alpha.clips } } : baseCfg;
  const el = document.createElement('div');
  el.className = 'av' + (cut ? ' cut' : '') + (cfg.aspect && cutout ? ' full' : '');
  if (cfg.aspect && cutout) el.style.setProperty('--av-ar', String(cfg.aspect));
  el.dataset.s = 'still';
  el.style.setProperty('--av', `${size}px`);
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', label || cfg.name);
  el.innerHTML = `<img alt="" src="${cfg.still}" decoding="async"><video muted playsinline preload="none" aria-hidden="true"></video>`;
  host.appendChild(el);
  const video = el.querySelector('video');
  const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
  let state = 'still';
  let quiet = null;
  let playEpoch = 0;

  function toStill() {
    video.classList.remove('on');
    el.classList.remove('vid');
    state = 'still';
    el.dataset.s = 'still';
    armQuiet();
  }
  function armQuiet() {
    clearTimeout(quiet);
    if (cfg.clips.idle && cfg.quietMs) quiet = setTimeout(() => { if (state === 'still') set('idle'); }, cfg.quietMs);
  }
  video.addEventListener('playing', () => { video.classList.add('on'); el.classList.add('vid'); });
  video.addEventListener('ended', () => { if (!video.loop) toStill(); });
  video.addEventListener('error', () => { if (state !== 'still' && state !== 'working') toStill(); else { video.classList.remove('on'); el.classList.remove('vid'); } });

  /** 'working' | 'celebrate' | 'idle' | 'still' */
  function set(next) {
    clearTimeout(quiet);
    if (next === state && next !== 'celebrate') return;
    const epoch = ++playEpoch;
    const src = next === 'still' ? null : cfg.clips[next];
    if (next === 'still' || !src || reduced()) {
      // No clip for this state: the still stands in (and a working ring still shows he is busy).
      video.classList.remove('on');
      el.classList.remove('vid');
      try { video.pause(); } catch { /* nothing playing */ }
      state = next === 'working' ? 'working' : 'still';
      el.dataset.s = state;
      if (state === 'still') armQuiet();
      return;
    }
    state = next;
    el.dataset.s = next;
    video.classList.remove('on');
    el.classList.remove('vid');
    try { video.pause(); } catch { /* nothing playing */ }
    video.loop = !!(cfg.loop && cfg.loop[next]);
    if (video.getAttribute('src') !== src) video.src = src;
    try { video.currentTime = 0; } catch { /* not loaded yet */ }
    video.play().catch(() => { if (epoch === playEpoch) toStill(); });
  }

  armQuiet();
  return {
    el,
    set,
    destroy() { ++playEpoch; clearTimeout(quiet); try { video.pause(); } catch { /* gone */ } el.remove(); },
  };
}
