// Brief FX — the voice visuals for the Morning Brief stage.
//
// One factory, seven techniques, every one already built for a voice somewhere
// in the stack and collected here so the brief can give each project its own:
//   orb     — CARL's orb (AgentHub welcome port: membrane, convection, corona,
//             heartbeat rings while speaking, figure-eight levitation) · Marcus
//   silk    — Lily's silk ribbons
//   aurora  — Lauren (AgentHub voice picker v2, never shipped)
//   mercury — Ronald · liquid metal blob
//   crystal — Gemma · rotating cut-crystal bipyramid
//   swarm   — Arlo · murmuration cloud
//   ink     — Caroline · watercolour bloom
//
// createStage(canvas, { fx, hex }) → { frame(tSec, amp), resize(), set({fx,hex}), destroy() }
// `amp` is 0..1 speech amplitude from a decoded envelope (never Web Audio on the
// playing element — see aloud-core.js for why). Paint only; no audio here.

const TAU = Math.PI * 2;
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

const hexToRgb = (h) => { const n = parseInt(String(h).replace('#', ''), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
const rgbStr = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const light = (c, amt) => [Math.min(255, c[0] + amt), Math.min(255, c[1] + amt), Math.min(255, c[2] + amt)];
const dark = (c, f) => [c[0] * f, c[1] * f, c[2] * f];
const lift10 = (c) => [c[0] + (255 - c[0]) * 0.1, c[1] + (255 - c[1]) * 0.1, c[2] + (255 - c[2]) * 0.1];
const smooth = (x) => (x < 0 ? 0 : x > 1 ? 1 : x * x * (3 - 2 * x));

export const FX_IDS = ['orb', 'silk', 'aurora', 'mercury', 'crystal', 'swarm', 'ink'];
export const FX_LABEL = { orb: 'CARL orb', silk: 'Silk', aurora: 'Aurora', mercury: 'Liquid metal', crystal: 'Cut crystal', swarm: 'Murmuration', ink: 'Ink bloom' };

export function createStage(canvas, opts = {}) {
  const ctx = canvas.getContext('2d');
  let fx = FX_IDS.includes(opts.fx) ? opts.fx : 'orb';
  let hue = hexToRgb(opts.hex || '#5b9dff');
  let W = 0, H = 0, DPR = 1, cx = 0, cy = 0, R0 = 60;
  let transAt = -1;

  // ── per-effect persistent state ──
  const ELEC = 0.7;
  const orbInner = [];
  const orbPulses = [];
  const orbWaves = [];
  let orbBreathT = 0, orbLastT = 0, orbLastWaveT = -99, orbWavePhase = 0;
  const ribbons = Array.from({ length: reduce ? 5 : 10 }, (_, i) => ({
    ph: i * 0.65, amp: 0.5 + (i % 3) * 0.14, speed: 0.5 + i * 0.045, thick: 0.2 + (i % 4) * 0.045,
  }));
  let swarm = [], ink = [];

  function seedOrbInner() {
    if (orbInner.length) return;
    const N = reduce ? 0 : 36;
    for (let i = 0; i < N; i++) {
      orbInner.push({
        a: 0.3 + Math.random() * 0.62, b: 0.3 + Math.random() * 0.62,
        f1: 0.10 + Math.random() * 0.24, f2: 0.10 + Math.random() * 0.24,
        p1: Math.random() * TAU, p2: Math.random() * TAU,
        r: 1.2 + Math.random() * 1.5, hot: Math.random() < 0.3,
        al: (0.18 + Math.random() * 0.24) * ELEC,
      });
    }
  }
  function seedSwarm() {
    swarm = Array.from({ length: reduce ? 120 : 300 }, () => ({ x: cx + (Math.random() - .5) * R0, y: cy + (Math.random() - .5) * R0, vx: 0, vy: 0, ph: Math.random() * 7 }));
  }
  function seedInk() {
    ink = Array.from({ length: reduce ? 26 : 44 }, () => ({ a: Math.random() * 7, r: Math.random() * R0, life: Math.random() * 120, max: 90 + Math.random() * 90, sp: .5 + Math.random(), dx: (Math.random() - .5) * .4, dy: (Math.random() - .5) * .4 }));
  }
  function orbPulseLevel(t) {
    let v = 0;
    for (let i = orbPulses.length - 1; i >= 0; i--) {
      const age = t - orbPulses[i];
      if (age < 0) continue;
      if (age > 1.2) { orbPulses.splice(i, 1); continue; }
      v += age < 0.3 ? age / 0.3 : 1 - (age - 0.3) / 0.9;
    }
    return Math.max(0, Math.min(1, v));
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    W = Math.max(1, r.width); H = Math.max(1, r.height);
    DPR = Math.min(devicePixelRatio || 1, 2);
    canvas.width = W * DPR; canvas.height = H * DPR;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    cx = W / 2; cy = H / 2; R0 = Math.min(W, H) * 0.2;
    if (!swarm.length) seedSwarm();
    if (!ink.length) seedInk();
  }

  // ===== ORB (CARL) =====
  function fxOrb(t, a, speaking) {
    seedOrbInner();
    const dt = orbLastT ? Math.min(0.05, Math.max(0, t - orbLastT)) : 0.016;
    orbLastT = t;
    const period = speaking ? 2.8 : 4.2;
    orbBreathT += dt / period;
    const breath = 0.5 - 0.5 * Math.cos(TAU * orbBreathT);
    if (speaking && a > 0.22 && (orbPulses.length === 0 || t - orbPulses[orbPulses.length - 1] > 0.22)) orbPulses.push(t);
    if (speaking) {
      const gap = orbWavePhase === 0 ? 0.48 : 0.16;
      if (t - orbLastWaveT >= gap) {
        orbWaves.push({ t, s: 0.55 + a * 0.55 + (orbWavePhase === 0 ? 0.12 : 0), dub: orbWavePhase === 1 });
        orbLastWaveT = t; orbWavePhase = orbWavePhase === 0 ? 1 : 0;
      }
    } else orbWavePhase = 0;
    const pl = Math.max(orbPulseLevel(t), speaking ? a * 0.85 : 0);
    const cor = 1 + (speaking ? a * 0.12 * ELEC : 0);
    const size = R0 * 2.2, k = size / 180, wander = 0.35 + a * 0.45, th = TAU * t / 23;
    let dxx = 0, dy = 0;
    if (!reduce) {
      dxx = (3 * k) * Math.sin(TAU * t / 14.6 + 1.3) + (7 * k) * wander * Math.sin(th);
      dy = (6 * k) * Math.sin(TAU * t / 9) + (5 * k) * wander * Math.sin(2 * th);
    }
    const ox = cx + dxx, oy = cy + dy;
    const R = R0 * (0.92 + breath * 0.04 + a * 0.06);
    const mint = hue, mintHi = light(hue, 95), mintMid = lift10(light(hue, 28)), mintDeep = lift10(dark(hue, 0.38));
    const mintCore = lift10([Math.min(255, hue[0] + 130), Math.min(255, hue[1] + 70), Math.min(255, hue[2] + 55)]);

    ctx.globalCompositeOperation = 'source-over';
    const warmth = (0.07 + a * 0.05) * ELEC;
    const hg = ctx.createRadialGradient(ox, oy, R * 0.8, ox, oy, R * 1.9);
    hg.addColorStop(0, rgbStr(mint, (warmth + breath * 0.05 + pl * 0.1) * cor));
    hg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = hg; ctx.beginPath(); ctx.arc(ox, oy, R * 1.9, 0, TAU); ctx.fill();

    ctx.beginPath(); ctx.arc(ox, oy, R, 0, TAU); ctx.fillStyle = '#0B0E14'; ctx.fill();

    ctx.save(); ctx.beginPath(); ctx.arc(ox, oy, R, 0, TAU); ctx.clip();
    const coreB = 0.79 + breath * 0.14 + pl * 0.35 * ELEC;
    const cg = ctx.createRadialGradient(ox, oy - R * 0.06, 0, ox, oy - R * 0.06, R * 0.96);
    cg.addColorStop(0, rgbStr(mintCore, Math.min(1, coreB)));
    cg.addColorStop(0.24, rgbStr(mintMid, Math.min(1, coreB * 0.8)));
    cg.addColorStop(0.58, rgbStr(mintDeep, 0.35 + pl * 0.1 * ELEC));
    cg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = cg; ctx.fillRect(ox - R, oy - R, R * 2, R * 2);
    if (!reduce && orbInner.length) {
      ctx.globalCompositeOperation = 'lighter';
      for (const p of orbInner) {
        const rx = p.a * Math.sin(p.f1 * TAU * t + p.p1) * R * 0.72;
        const ry = p.b * Math.sin(p.f2 * TAU * t + p.p2) * R * 0.72;
        ctx.globalAlpha = p.al * (0.8 + breath * 0.3 + pl * 0.6) * (0.85 + a * 0.35);
        ctx.fillStyle = p.hot ? rgbStr(mintCore, 1) : rgbStr(mint, 1);
        ctx.beginPath(); ctx.arc(ox + rx, oy + ry, Math.max(0.6, p.r * (0.9 + a * 0.25)), 0, TAU); ctx.fill();
      }
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    }
    ctx.restore();

    ctx.beginPath(); ctx.arc(ox, oy, R * 0.86, -2.62, -1.98);
    ctx.strokeStyle = 'rgba(255,255,255,' + (0.12 * ELEC).toFixed(3) + ')';
    ctx.lineWidth = Math.max(1, R * 0.055); ctx.lineCap = 'round'; ctx.stroke();

    const rimA = Math.max(0.06, Math.min(1, (0.30 + breath * 0.42 + pl * 0.28) * cor * ELEC));
    ctx.save();
    ctx.shadowColor = rgbStr(mint, rimA * 0.9);
    ctx.shadowBlur = (16 + breath * 14 + pl * 10) * cor * ELEC * (size / 180) * 2.2;
    ctx.beginPath(); ctx.arc(ox, oy, R, 0, TAU);
    ctx.strokeStyle = rgbStr(mint, rimA); ctx.lineWidth = Math.max(1.5, 2.2 * (size / 120)); ctx.stroke();
    ctx.restore();

    ctx.globalCompositeOperation = 'lighter';
    ctx.beginPath(); ctx.arc(ox, oy, R * (1.08 + breath * 0.03 + a * 0.04), 0, TAU);
    ctx.strokeStyle = rgbStr(mintHi, 0.08 + pl * 0.1 * ELEC); ctx.lineWidth = 1.2; ctx.stroke();

    for (let i = orbWaves.length - 1; i >= 0; i--) {
      const w = orbWaves[i], age = t - w.t, life = w.dub ? 0.72 : 0.95;
      if (age > life) { orbWaves.splice(i, 1); continue; }
      const fade = 1 - age / life, ease = fade * fade;
      const rr = R * (1.14 + age * (w.dub ? 1.55 : 1.85));
      const alpha = ease * w.s * (w.dub ? 0.32 : 0.42) * ELEC;
      ctx.beginPath(); ctx.arc(ox, oy, rr, 0, TAU); ctx.strokeStyle = rgbStr(mintHi, alpha); ctx.lineWidth = Math.max(1, (w.dub ? 1.6 : 2.2) * fade); ctx.stroke();
      ctx.beginPath(); ctx.arc(ox, oy, rr + R * 0.045, 0, TAU); ctx.strokeStyle = rgbStr(mint, alpha * 0.45); ctx.lineWidth = Math.max(0.8, 1.1 * fade); ctx.stroke();
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  // ===== SILK (Lily) =====
  function fxSilk(t, a) {
    ctx.globalCompositeOperation = 'lighter';
    const x0 = cx - R0 * 2.8, x1 = cx + R0 * 2.8;
    for (let b = 0; b < ribbons.length; b++) {
      const rb = ribbons[b];
      const yb = cy + Math.sin(t * 0.32 + rb.ph) * R0 * 0.1 + (b - ribbons.length / 2) * R0 * 0.085;
      ctx.beginPath();
      for (let x = x0; x <= x1; x += 5) {
        const p = (x - cx) / R0;
        const y = yb + Math.sin(p * 0.85 + t * rb.speed + rb.ph) * R0 * rb.amp * (0.5 + a * 0.55)
          + Math.sin(p * 2.2 - t * 0.48 + rb.ph * 1.2) * R0 * 0.09 + Math.cos(p * 0.35 + t * 0.18) * R0 * 0.035;
        x === x0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      const g = ctx.createLinearGradient(x0, 0, x1, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(0.18, rgbStr(light(hue, 30), 0.06 + a * 0.08));
      g.addColorStop(0.5, rgbStr(light(hue, 55), 0.32 + a * 0.38)); g.addColorStop(0.82, rgbStr(light(hue, 30), 0.06 + a * 0.08));
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.strokeStyle = g; ctx.lineWidth = R0 * rb.thick * (0.85 + a * 0.4); ctx.lineCap = 'round';
      ctx.shadowColor = rgbStr(hue, 0.65); ctx.shadowBlur = reduce ? 8 : 20; ctx.stroke(); ctx.shadowBlur = 0;
    }
    const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, R0 * (1.15 + a * 0.3));
    core.addColorStop(0, rgbStr(light(hue, 70), 0.2 + a * 0.18)); core.addColorStop(0.5, rgbStr(hue, 0.08 + a * 0.08)); core.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = core; ctx.beginPath(); ctx.arc(cx, cy, R0 * 1.35, 0, TAU); ctx.fill();
    for (let i = 0; i < (reduce ? 12 : 24); i++) {
      const ang = t * 0.22 + i * 0.85, rr = R0 * (0.35 + 0.75 * (0.5 + 0.5 * Math.sin(t * 0.55 + i)));
      const x = cx + Math.cos(ang) * rr * 1.4, y = cy + Math.sin(ang * 1.05) * rr * 0.7, tw = 0.4 + 0.6 * Math.sin(t * 2 + i);
      ctx.beginPath(); ctx.arc(x, y, 1 + tw * 1.3 + a * 0.5, 0, TAU); ctx.fillStyle = rgbStr(light(hue, 80), 0.12 + tw * 0.35); ctx.fill();
    }
  }

  // ===== AURORA (Lauren) =====
  function fxAurora(t, a) {
    ctx.globalCompositeOperation = 'lighter';
    const bands = reduce ? 3 : 5, x0 = cx - R0 * 2.5, x1 = cx + R0 * 2.5;
    for (let b = 0; b < bands; b++) {
      const yb = cy + (b - (bands - 1) / 2) * R0 * 0.36, k = 1 - Math.abs(b - (bands - 1) / 2) / bands * 0.5;
      ctx.beginPath();
      for (let x = x0; x <= x1; x += 7) {
        const p = (x - cx) / R0;
        const y = yb + Math.sin(p * 0.85 + t * 0.8 + b) * R0 * 0.2 * (0.6 + a) + Math.sin(p * 2.2 - t * 0.55 + b * 1.7) * R0 * 0.09;
        x === x0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      const g = ctx.createLinearGradient(x0, 0, x1, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(.5, rgbStr(light(hue, 40), 0.5 + a * 0.4)); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.strokeStyle = g; ctx.lineWidth = R0 * (0.32 + a * 0.55) * k; ctx.lineCap = 'round';
      ctx.shadowColor = rgbStr(hue, 0.9); ctx.shadowBlur = reduce ? 10 : 26; ctx.stroke(); ctx.shadowBlur = 0;
    }
  }

  // ===== MERCURY (Ronald) =====
  function blobPath(t, a, lobes, jig) {
    const N = 96; ctx.beginPath();
    for (let i = 0; i <= N; i++) {
      const ang = i / N * TAU + t * 0.05;
      const r = R0 * 1.12 * (1 + 0.06 * Math.sin(ang * lobes + t * 0.4) + 0.04 * Math.sin(ang * 3 - t * 0.3) + a * jig * Math.sin(ang * 3 + t * 2));
      const x = cx + Math.cos(ang) * r, y = cy + Math.sin(ang) * r; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
  }
  function fxMercury(t, a) {
    ctx.globalCompositeOperation = 'source-over';
    blobPath(t, a, 2, 0.1); ctx.save(); ctx.clip();
    const vg = ctx.createLinearGradient(0, cy - R0 * 1.5, 0, cy + R0 * 1.5);
    vg.addColorStop(0, rgbStr(light(hue, 150), 1)); vg.addColorStop(.33, rgbStr(hue, 0.95)); vg.addColorStop(.5, rgbStr(dark(hue, .4), 1));
    vg.addColorStop(.6, 'rgb(14,16,22)'); vg.addColorStop(.78, rgbStr(hue, 0.75)); vg.addColorStop(1, rgbStr(light(hue, 110), 1));
    ctx.fillStyle = vg; ctx.fillRect(cx - R0 * 2, cy - R0 * 2, R0 * 4, R0 * 4);
    const sx = cx - R0 * 0.32 + Math.sin(t * 0.5) * R0 * 0.18, sy = cy - R0 * 0.42;
    const sp = ctx.createRadialGradient(sx, sy, 0, sx, sy, R0 * (0.65 + a * 0.2));
    sp.addColorStop(0, 'rgba(255,255,255,0.9)'); sp.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sp; ctx.fillRect(cx - R0 * 2, cy - R0 * 2, R0 * 4, R0 * 4);
    ctx.restore();
    blobPath(t, a, 2, 0.1); ctx.strokeStyle = rgbStr(light(hue, 140), 0.55); ctx.lineWidth = 2; ctx.stroke();
    ctx.globalCompositeOperation = 'lighter';
    const bloom = ctx.createRadialGradient(cx, cy, R0 * 0.4, cx, cy, R0 * (1.9 + a * 0.4));
    bloom.addColorStop(0, rgbStr(hue, 0.12 + a * 0.1)); bloom.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = bloom; ctx.beginPath(); ctx.arc(cx, cy, R0 * 2, 0, TAU); ctx.fill();
  }

  // ===== CRYSTAL (Gemma) =====
  function fxCrystal(t, a) {
    ctx.globalCompositeOperation = 'source-over';
    const tr = a * 0.8;
    const rim = 12, rot = t * 0.55, ry = R0 * (1.0 + a * 0.14), rx = R0 * (1.0 + a * 0.14);
    const P = []; for (let i = 0; i < rim; i++) { const ang = i / rim * TAU + rot; P.push([cx + Math.cos(ang) * rx, cy + Math.sin(ang) * ry * 0.5, Math.cos(ang)]); }
    const top = [cx, cy - ry * 1.02, 0], bot = [cx, cy + ry * 1.02, 0], La = -0.7;
    const facets = [];
    for (let i = 0; i < rim; i++) {
      const p = P[i], q = P[(i + 1) % rim];
      const ma = Math.atan2((p[1] + q[1]) / 2 - cy, (p[0] + q[0]) / 2 - cx);
      const shade = (v) => 0.28 + 0.72 * Math.max(0, Math.cos(v - La));
      facets.push({ z: (p[2] + q[2]), tri: [top, p, q], s: shade(ma) * 0.9 + 0.1 * (p[2] + 1) / 2 });
      facets.push({ z: (p[2] + q[2]) - 0.05, tri: [bot, p, q], s: shade(ma) * 0.55 });
    }
    facets.sort((A, B) => A.z - B.z);
    for (const f of facets) {
      ctx.beginPath(); ctx.moveTo(f.tri[0][0], f.tri[0][1]); ctx.lineTo(f.tri[1][0], f.tri[1][1]); ctx.lineTo(f.tri[2][0], f.tri[2][1]); ctx.closePath();
      ctx.fillStyle = rgbStr(light(dark(hue, .6), f.s * 130), 0.92); ctx.fill();
      ctx.strokeStyle = rgbStr(light(hue, 120), 0.35 + tr * 0.4); ctx.lineWidth = 1; ctx.stroke();
    }
    ctx.globalCompositeOperation = 'lighter';
    const core = ctx.createRadialGradient(cx - R0 * 0.15, cy - R0 * 0.15, 0, cx, cy, R0 * 0.7);
    core.addColorStop(0, 'rgba(255,255,255,' + (0.35 + a * 0.4) + ')'); core.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = core; ctx.beginPath(); ctx.arc(cx, cy, R0 * 0.7, 0, TAU); ctx.fill();
  }

  // ===== SWARM (Arlo) =====
  function fxSwarm(t, a) {
    ctx.globalCompositeOperation = 'lighter';
    const bs = a, spread = R0 * (1.15 + a * 0.85), swirl = t * 0.28;
    for (const p of swarm) {
      const pa = p.ph + swirl, pr = spread * (0.32 + 0.68 * (0.5 + 0.5 * Math.sin(p.ph * 3.1 + t * 0.6)));
      const tx = cx + Math.cos(pa) * pr, ty = cy + Math.sin(pa) * pr * 0.9;
      let ax = (tx - p.x) * 0.022 + Math.cos(t * 1.7 + p.ph) * 0.14;
      let ay = (ty - p.y) * 0.022 + Math.sin(t * 1.45 + p.ph * 1.3) * 0.14;
      if (bs > 0.5) { const dx = p.x - cx, dy = p.y - cy, d = Math.hypot(dx, dy) || 1; ax += dx / d * bs * 0.7; ay += dy / d * bs * 0.7; }
      p.vx = (p.vx + ax) * 0.9; p.vy = (p.vy + ay) * 0.9; p.x += p.vx; p.y += p.vy;
      const sp = Math.min(1, Math.hypot(p.vx, p.vy) * 0.5);
      ctx.beginPath(); ctx.arc(p.x, p.y, 1.2 + a * 1.4 + sp * 0.8, 0, TAU);
      ctx.fillStyle = rgbStr(light(hue, sp * 80), 0.32 + sp * 0.45); ctx.fill();
    }
  }

  // ===== INK (Caroline) =====
  function fxInk(t, a) {
    ctx.globalCompositeOperation = 'lighter';
    for (const q of ink) {
      q.r += (0.35 + a * 1.3) * q.sp; q.life++;
      if (q.life > q.max) { q.life = 0; q.r = R0 * 0.1; q.a = Math.random() * 7; q.dx = (Math.random() - .5) * .5; q.dy = (Math.random() - .5) * .5; }
      const x = cx + Math.cos(q.a) * q.r + q.dx * q.life, y = cy + Math.sin(q.a) * q.r * 0.85 + q.dy * q.life;
      const lifeK = Math.sin(q.life / q.max * Math.PI), rad = R0 * (0.25 + q.r / R0 * 0.28);
      const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
      g.addColorStop(0, rgbStr(light(hue, 20), 0.22 * lifeK * (0.7 + a))); g.addColorStop(0.6, rgbStr(hue, 0.07 * lifeK)); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, rad, 0, TAU); ctx.fill();
    }
    const cb = ctx.createRadialGradient(cx, cy, 0, cx, cy, R0 * 0.9);
    cb.addColorStop(0, rgbStr(light(hue, 60), 0.2 + a * 0.2)); cb.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = cb; ctx.beginPath(); ctx.arc(cx, cy, R0 * 0.9, 0, TAU); ctx.fill();
  }

  const RENDER = { orb: fxOrb, silk: fxSilk, aurora: fxAurora, mercury: fxMercury, crystal: fxCrystal, swarm: fxSwarm, ink: fxInk };

  let amp = 0;
  /** Paint one frame. t in seconds, level 0..1 (raw envelope), speaking = audio playing. */
  function frame(t, level, speaking) {
    if (!W) resize();
    const target = speaking ? Math.min(1, level * 1.15) : (reduce ? 0.06 : 0.1 + 0.05 * Math.sin(t * 1.05));
    amp += (target - amp) * 0.18;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'source-over';
    const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(W, H) * 0.65);
    bg.addColorStop(0, rgbStr(hue, 0.1 + amp * 0.07)); bg.addColorStop(0.5, rgbStr(hue, 0.03)); bg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
    const appear = transAt < 0 ? 1 : smooth(Math.min(1, (t - transAt) / 0.45));
    ctx.globalAlpha = appear;
    (RENDER[fx] || fxOrb)(t, amp, !!speaking);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  function set(o = {}) {
    if (o.fx && FX_IDS.includes(o.fx) && o.fx !== fx) { fx = o.fx; transAt = performance.now() / 1000; }
    if (o.hex) hue = hexToRgb(o.hex);
  }
  function destroy() { swarm = []; ink = []; orbInner.length = 0; }

  resize();
  return { frame, resize, set, destroy, get fx() { return fx; } };
}
