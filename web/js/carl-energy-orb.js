// carl-energy-orb.js — CARL's glowing energy orb, lifted from the Research App's
// Carl chat (research-app/js/carl-orb.js, read-only there; copied 2026-10-22 on
// Lenny's word: "swap the flat blue circle for the glowing energy orb… with all its effects").
// Same maths, palette and timings; only the wrapper changed: an ES module export instead of
// window.CarlOrb. API: createEnergyOrb(canvas, {size, pool, bleed, particles}) → {setState('idle'|
// 'listening'|'thinking'), pulse(), excite(on), start(), stop(), reduced, state}. Honours
// prefers-reduced-motion (no particles, no breath, one still frame).
/* ═══════════════════════════════════════════════════════════════
   CARL ORB  (window.CarlOrb)
   The real orb from carl.html — core, membrane, convection, limb,
   corona, floor light-pool, breath and levitation — lifted VERBATIM
   from that page's renderer and made mountable into any canvas at
   any size.

   Why this file exists: the persistent launcher used to be a flat CSS
   gradient circle pretending to be CARL, and js/carl-navbar-orb.js is
   a simplified 12-particle approximation. Neither is the orb. This is
   the orb. Same maths, same palette, same timings — only the radius
   and the ambient sizing are parameterised.

   SOURCE OF TRUTH: carl.html's drawOrb(). If that changes, port the
   change here; do not let the two drift into lookalikes.
   ═══════════════════════════════════════════════════════════════ */
const CarlOrb = (function () {
  'use strict';

  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const rand = (a, b) => a + Math.random() * (b - a);

  // carl.html's cubic-bezier solver, same control points for the collapse ease.
  function bezier(x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const fx = t => ((ax * t + bx) * t + cx) * t;
    const fy = t => ((ay * t + by) * t + cy) * t;
    return function (t) {
      let s = t;
      for (let i = 0; i < 5; i++) {
        const x = fx(s) - t;
        const d = (3 * ax * s + 2 * bx) * s + cx;
        if (Math.abs(x) < 1e-4 || !d) break;
        s -= x / d;
      }
      return fy(clamp(s, 0, 1));
    };
  }
  const EASE_COLLAPSE = bezier(.6, 0, .2, 1);

  // Floor light-pool sprite — one shared canvas for every orb instance.
  let poolSprite = null;
  function buildPoolSprite() {
    if (poolSprite) return poolSprite;
    poolSprite = document.createElement('canvas');
    poolSprite.width = 256; poolSprite.height = 64;
    const g = poolSprite.getContext('2d');
    const gr = g.createRadialGradient(128, 32, 0, 128, 32, 128);
    gr.addColorStop(0, 'rgba(138,199,222,.85)');
    gr.addColorStop(.5, 'rgba(138,199,222,.25)');
    gr.addColorStop(1, 'rgba(138,199,222,0)');
    g.save(); g.translate(128, 32); g.scale(1, .25); g.translate(-128, -32);
    g.fillStyle = gr; g.fillRect(0, -96, 256, 256); g.restore();
    return poolSprite;
  }

  /**
   * Mount a live orb into a canvas.
   * @param {HTMLCanvasElement} canvas
   * @param {{size?:number, particles?:number, pool?:boolean}} opts
   *        size     – CSS px of the square canvas (orb is ~46% of it)
   *        particles– interior convection count (scaled down for small orbs)
   *        pool     – draw the floor light-pool (off for tiny orbs; no floor)
   */
  function create(canvas, opts) {
    if (!canvas || !canvas.getContext) return null;
    opts = opts || {};
    const size = opts.size || 48;
    const withPool = opts.pool !== false;
    // BLEED. The halo reaches 1.9R and the corona adds a shadowBlur on top, so
    // a canvas sized to the orb chops the glow off against a hard square edge.
    // The canvas is drawn larger than the orb's nominal box and the extra is
    // pulled back with negative margins, so the light fades to nothing in-canvas.
    const bleed = opts.bleed == null ? 0.9 : opts.bleed;   // fraction of size added per side
    const REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const DPR = Math.min(2, window.devicePixelRatio || 1);
    const ctx = canvas.getContext('2d');

    const box = Math.round(size * (1 + bleed * 2));        // full canvas edge, CSS px
    const inset = Math.round((box - size) / 2);            // overhang per side
    canvas.width = Math.round(box * DPR);
    canvas.height = Math.round(box * DPR);
    canvas.style.width = box + 'px';
    canvas.style.height = box + 'px';
    canvas.style.margin = -inset + 'px';                   // keep the layout box at `size`

    // Radius in CSS px, measured against the ORB's box (not the bled canvas).
    const baseR = size * 0.30;

    const orb = {
      x: box / 2, y: box / 2, r: baseR, lean: 0,
      breathT: 0, period: 4.2,
      corona: 1, coronaT: 1, leanT: 0,
      collapse: 0, colFrom: 0, colTarget: 0, colT0: 0,
      wander: 0.35, wanderT: 0.35,      // figure-eight amplitude, swells on a dart
    };

    // Interior convection. carl.html uses 40–60; a small orb needs fewer or it
    // reads as noise rather than motion.
    const N = REDUCED ? 0 : (opts.particles || Math.max(10, Math.round(size * 0.42)));
    const inner = [];
    for (let i = 0; i < N; i++) inner.push({
      a: rand(.3, .92), b: rand(.3, .92),
      f1: rand(.10, .34), f2: rand(.10, .34),
      p1: rand(0, TAU), p2: rand(0, TAU),
      r: rand(1.2, 2.7) * (size / 180),      // particle size scales with the orb
      hot: Math.random() < .3, al: rand(.18, .42)
    });

    const pulses = [];
    function pulseLevel(t) {
      let v = 0;
      for (let i = pulses.length - 1; i >= 0; i--) {
        const a = t - pulses[i];
        if (a < 0) continue;
        if (a > 1.2) { pulses.splice(i, 1); continue; }
        v += a < 0.3 ? a / 0.3 : 1 - (a - 0.3) / 0.9;
      }
      return clamp(v, 0, 1);
    }

    let state = 'idle';        // idle | listening | thinking
    let raf = null, tLast = 0, tNow = 0, running = false;

    // ── drawOrb — carl.html's renderer, verbatim apart from `fxX`→`ctx` ──
    function drawOrb(t) {
      const { x, y, r } = orb;
      const breath = 0.5 - 0.5 * Math.cos(TAU * orb.breathT);
      const pl = pulseLevel(t);
      const cor = orb.corona;

      let dy = 0, dxx = 0;
      if (!REDUCED) {
        // Levitation. carl.html's two-term drift, plus a FIGURE-EIGHT: the
        // classic lemniscate is x = sin(θ), y = sin(2θ) — one horizontal cycle
        // per two vertical, which is what makes the path cross itself. Slow
        // (23s) and small, so it reads as a living hover rather than a wobble.
        const k = size / 180;                       // everything scales with the orb
        const th = TAU * t / 23;
        const fig = orb.wander;                     // 0..1, swells during a dart
        dxx = (3 * k) * Math.sin(TAU * t / 14.6 + 1.3) + (7 * k) * fig * Math.sin(th);
        dy  = (6 * k) * Math.sin(TAU * t / 9)       + (5 * k) * fig * Math.sin(2 * th);
      }
      const cx = (x + dxx) * DPR, cy = (y + dy + orb.lean) * DPR, R = r * DPR;

      if (withPool) {
        const poolY = (y + r * 1.62) * DPR;
        const poolW = R * 2.3, poolH = poolW * 0.25;
        ctx.globalAlpha = 0.05 + 0.03 * ((6 - dy) / 12) + pl * 0.03;
        ctx.drawImage(buildPoolSprite(), cx - poolW / 2, poolY - poolH / 2, poolW, poolH);
        ctx.globalAlpha = 1;
      }

      /* outer halo */
      const hg = ctx.createRadialGradient(cx, cy, R * 0.8, cx, cy, R * 1.9);
      const warmth = state === 'listening' ? 0.12 : 0.07;
      hg.addColorStop(0, 'rgba(138,199,222,' + ((warmth + breath * 0.05 + pl * 0.1) * cor).toFixed(3) + ')');
      hg.addColorStop(1, 'rgba(138,199,222,0)');
      ctx.fillStyle = hg; ctx.beginPath(); ctx.arc(cx, cy, R * 1.9, 0, TAU); ctx.fill();

      /* membrane — near-black glass disc: it is an OBJECT */
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU);
      ctx.fillStyle = '#0B0E14'; ctx.fill();

      /* core */
      const coreB = 0.72 + breath * 0.14 + pl * 0.35 - orb.collapse * 0.18;
      const cg = ctx.createRadialGradient(cx, cy - R * 0.06, 0, cx, cy - R * 0.06, R * 0.96);
      cg.addColorStop(0, 'rgba(228,244,255,' + clamp(coreB, 0, 1).toFixed(3) + ')');
      cg.addColorStop(0.24, 'rgba(138,199,222,' + clamp(coreB * 0.8, 0, 1).toFixed(3) + ')');
      cg.addColorStop(0.58, 'rgba(46,84,110,' + (0.32 + pl * 0.1).toFixed(3) + ')');
      cg.addColorStop(1, 'rgba(46,84,110,0)');
      ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.clip();
      ctx.fillStyle = cg; ctx.fillRect(cx - R, cy - R, R * 2, R * 2);

      /* interior convection */
      if (!REDUCED) {
        const col = EASE_COLLAPSE(clamp((tNow - orb.colT0) / 0.8, 0, 1));
        orb.collapse = lerp(orb.colFrom, orb.colTarget, col);
        const shrink = 1 - 0.85 * orb.collapse;
        const swirl = orb.collapse * 2.4;
        const cosS = Math.cos(swirl), sinS = Math.sin(swirl);
        const slow = 1 - orb.collapse * 0.9;
        ctx.globalCompositeOperation = 'lighter';
        for (const p of inner) {
          const lt = t * slow;
          const px = p.a * Math.sin(p.f1 * TAU * lt + p.p1);
          const py = p.b * Math.sin(p.f2 * TAU * lt + p.p2);
          const rx = (px * cosS - py * sinS) * R * 0.72 * shrink;
          const ry = (px * sinS + py * cosS) * R * 0.72 * shrink;
          ctx.globalAlpha = p.al * (0.8 + breath * 0.3 + pl * 0.6);
          ctx.fillStyle = p.hot ? '#E4F4FF' : '#8AC7DE';
          ctx.beginPath(); ctx.arc(cx + rx, cy + ry, Math.max(0.6, p.r * DPR * (0.8 + 0.4 * shrink)), 0, TAU); ctx.fill();
        }
        ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      }
      ctx.restore();

      /* specular arc at 10 o'clock — glass surface */
      ctx.beginPath();
      ctx.arc(cx, cy, R * 0.86, -2.62, -1.98);
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.lineWidth = Math.max(1, R * 0.055); ctx.lineCap = 'round'; ctx.stroke();

      /* limb + corona — cyan rim, luminance escalates, never hue */
      const rimA = clamp((0.30 + breath * 0.42 + pl * 0.28) * cor, 0.06, 1);
      ctx.save();
      ctx.shadowColor = 'rgba(138,199,222,' + (rimA * 0.9).toFixed(3) + ')';
      ctx.shadowBlur = (16 + breath * 14 + pl * 10) * DPR * cor * (size / 180);
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU);
      ctx.strokeStyle = 'rgba(138,199,222,' + rimA.toFixed(3) + ')';
      ctx.lineWidth = Math.max(1, 2 * DPR * (size / 120)); ctx.stroke();
      ctx.restore();
    }

    function frame(ms) {
      raf = requestAnimationFrame(frame);
      const t = ms / 1000;
      const dt = clamp(t - tLast, 0, 0.05); tLast = t; tNow = t;

      orb.corona = lerp(orb.corona, orb.coronaT, Math.min(1, dt * 3));
      orb.lean = lerp(orb.lean, orb.leanT, Math.min(1, dt * 3));
      orb.wander = lerp(orb.wander, orb.wanderT, Math.min(1, dt * 1.6));
      const targetPeriod = state === 'listening' ? 2.8 : 4.2;
      orb.period = lerp(orb.period, targetPeriod, Math.min(1, dt * 2));
      orb.breathT += dt / orb.period;

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawOrb(t);
    }

    function start() {
      if (running) return;
      running = true;
      tLast = performance.now() / 1000;
      raf = requestAnimationFrame(frame);
    }
    function stop() {
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = null;
    }

    // A still orb is a dead orb, but a hidden one must not burn battery.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop(); else start();
    });

    // Reduced motion: paint one frame and stop — the object still reads.
    if (REDUCED) { tNow = 0; ctx.clearRect(0, 0, canvas.width, canvas.height); drawOrb(0); }
    else start();

    return {
      setState(s) {
        if (s === state) return;
        state = s;
        orb.coronaT = s === 'thinking' ? 0.2 : (s === 'listening' ? 1.18 : 1);
        orb.leanT = s === 'listening' ? (6 * size / 180) : 0;
        orb.colFrom = orb.collapse;
        orb.colTarget = s === 'thinking' ? 1 : 0;
        orb.colT0 = tNow;
      },
      pulse() { pulses.push(tNow); },
      // Swell the figure-eight for a moment — used while the orb darts, so the
      // body is visibly swimming rather than being slid around like a sticker.
      excite(on) { orb.wanderT = on ? 1 : 0.35; },
      start, stop,
      get reduced() { return REDUCED; },
      get state() { return state; }
    };
  }

  return { create };
})();
export const createEnergyOrb = CarlOrb.create;
export default CarlOrb;
