'use strict';
/*
 * Aquarium room life — micro-motion for the room itself (Alive
 * update, Phase 2 of the 6.4.x batch). Coffee's note on 6.4.0:
 * "she's walking through a still image" — the room needed a pulse
 * of its own.
 *
 * EFFECTS / EMISSIVE LAYER ONLY — the category both design
 * reviews blessed (AQUARIUM-PLAN: steam, TV glow, weather,
 * particles). Nothing character-shaped, nothing that pretends to
 * be an object. Everything here is light: a TV's glow, a galaxy
 * projector breathing on a ceiling that is ALREADY painted as a
 * galaxy, LED shimmer on strips that are ALREADY painted in,
 * weather on the glass (the app's existing MochaWeather module),
 * a rare plane in the sky OUTSIDE the glass, tower beacons.
 *
 * Zero new <video> elements (decoder budget, design §6B): two 2D
 * canvases (one room-wide at half resolution for ceiling/LED/
 * plane/beacons, one small for the TV screen) + one gradient div
 * for the TV spill. All regions measured on the final painting
 * (2560x1440) — see REGIONS.
 *
 * Pure parts (regions, plane schedule, weather mapping) are
 * exported for helpers/test-aquarium-alive.js; the canvas engine
 * only exists in the browser.
 */
(function (global) {
  /* ---- measured on assets/aquarium/room-main.webp ----
   * TV panel (the black screen with the painted doodle):
   * x 1552..1804, y 582..737. Ceiling galaxy band: y 0..~285.
   * Glass run: x 290..2100, y 245..770 (pillar at x 1933..2050
   * crosses the band — the weather container is clip-pathed
   * around it, see GLASS_CLIP). LED strip arc sags along the
   * window tops: y ~244 at the edges, ~275 mid-room; red on the
   * left of x~1450, violet on the right. */
  const REGIONS = {
    TV_SCREEN: { x: 1552, y: 582, w: 252, h: 155 },
    TV_GLOW: { x: 1490, y: 540, w: 700, h: 560, cx: 1679, cy: 665 },
    GLASS: { x: 290, y: 245, w: 1810, h: 525 },
    // clip-path for the weather container: full rect minus the
    // pillar strip (pillar rel. x 1643..1760 of 1810 = 90.8%..97.2%)
    GLASS_CLIP: 'polygon(0 0, 90.8% 0, 90.8% 100%, 97.2% 100%, 97.2% 0, 100% 0, 100% 100%, 0 100%)',
    CEILING: { x: 60, y: 0, w: 2440, h: 285 },
    SKY: { x: 290, y: 285, w: 1760, h: 110 }, // plane cruise band (inside the glass span)
    LED_ARC: [[0, 244], [420, 260], [900, 273], [1400, 275], [1900, 259], [2300, 241], [2560, 227]],
    LED_SPLIT_X: 1450,
    TOWERS: [
      { x: 1776, y: 336, phase: 0.0 },  // the tall spire, center-right
      { x: 1312, y: 444, phase: 2.1 },
      { x: 492, y: 466, phase: 4.2 },   // left skyline
    ],
  };

  /* Plane schedule: a crossing every 15–35 min (~2/hour — present
   * if you live with the room, never a show). Crossing the sky
   * band at ~40 room-px/s takes ~48s. */
  const PLANE = { gapMs: [900000, 2100000], speedPxS: 40 };
  function nextPlaneGapMs(rng) {
    const r = typeof rng === 'function' ? rng : Math.random;
    return PLANE.gapMs[0] + r() * (PLANE.gapMs[1] - PLANE.gapMs[0]);
  }
  function planeCrossingMs() {
    return ((REGIONS.SKY.w + 120) / PLANE.speedPxS) * 1000;
  }
  function planeXAt(t01, dir) {
    const span = REGIONS.SKY.w + 120;
    const x = REGIONS.SKY.x - 60 + t01 * span;
    return dir > 0 ? x : REGIONS.SKY.x + REGIONS.SKY.w + 60 - t01 * span;
  }

  /* Weather mapping — mirrors renderer/weather-window.js CODE_MAP
   * semantics (same WMO table values) so the aquarium reads the
   * same sky the pet does. The DATA in-page comes from the real
   * MochaWeather module; this map exists so the behavior is
   * executable-testable and the life engine can gate its own
   * elements (e.g. no plane schedule change, beacons dim in fog). */
  const CODE_MAP = {
    0: ['clear', 0], 1: ['clear', 0], 2: ['partly-cloudy', 0], 3: ['cloudy', 0],
    45: ['fog', 0.7], 48: ['fog', 0.9],
    51: ['drizzle', 0.25], 53: ['drizzle', 0.4], 55: ['drizzle', 0.55],
    56: ['drizzle', 0.4], 57: ['drizzle', 0.55],
    61: ['rain', 0.5], 63: ['rain', 0.75], 65: ['rain', 1],
    66: ['rain', 0.6], 67: ['rain', 0.85],
    71: ['snow', 0.4], 73: ['snow', 0.65], 75: ['snow', 0.9], 77: ['snow', 0.35],
    80: ['rain', 0.55], 81: ['rain', 0.8], 82: ['rain', 1],
    85: ['snow', 0.5], 86: ['snow', 0.8],
    95: ['storm', 0.9], 96: ['storm', 1], 99: ['storm', 1],
  };
  function conditionForCode(code) {
    const hit = CODE_MAP[code];
    return hit ? { condition: hit[0], intensity: hit[1] }
               : { condition: 'unknown', intensity: 0 };
  }
  function fxForContext(ctx) {
    if (!ctx) return { rain: false, stars: false, golden: 0 };
    return {
      rain: ctx.condition === 'rain' || ctx.condition === 'drizzle' || ctx.condition === 'storm',
      stars: !ctx.isDay && (ctx.condition === 'clear' || ctx.condition === 'partly-cloudy'),
      golden: ctx.goldenHour ? 1 : 0,
    };
  }

  /* ================= browser engine ================= */
  function createRoomLife(deps) {
    const log = (deps && deps.log) || (() => {});
    const rng = (deps && deps.rng) || Math.random;
    const lifeCanvas = deps.lifeCanvas;
    const tvCanvas = deps.tvCanvas;
    const glowEl = deps.glowEl;
    const glassEl = deps.glassEl;
    const lctx = lifeCanvas.getContext('2d');
    const tctx = tvCanvas.getContext('2d');
    const reduced = typeof window !== 'undefined' && window.matchMedia
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let enabled = true;
    let running = false;
    let raf = null;
    let lastDraw = 0;
    let weatherInited = false;

    /* ceiling projector blobs + stars (seeded once) */
    const blobs = [
      { bx: 520, by: 120, r: 330, hue: 265, wob: 0.021, ph: 0.5 },
      { bx: 1180, by: 90, r: 400, hue: 218, wob: 0.016, ph: 2.4 },
      { bx: 1780, by: 130, r: 310, hue: 322, wob: 0.019, ph: 4.1 },
      { bx: 2280, by: 80, r: 260, hue: 282, wob: 0.024, ph: 5.3 },
    ];
    const ceilStars = Array.from({ length: 44 }, () => ({
      x: REGIONS.CEILING.x + rng() * REGIONS.CEILING.w,
      y: 8 + rng() * 240, r: 1.4 + rng() * 1.6,
      ph: rng() * Math.PI * 2, sp: 0.3 + rng() * 0.9,
    }));
    /* LED arc length table for the traveling pulse */
    const arcSegs = [];
    let arcTotal = 0;
    for (let i = 0; i < REGIONS.LED_ARC.length - 1; i++) {
      const [x1, y1] = REGIONS.LED_ARC[i]; const [x2, y2] = REGIONS.LED_ARC[i + 1];
      const len = Math.hypot(x2 - x1, y2 - y1);
      arcSegs.push({ x1, y1, x2, y2, len, start: arcTotal });
      arcTotal += len;
    }
    function arcPoint(u) {
      const d = ((u % 1) + 1) % 1 * arcTotal;
      for (const s of arcSegs) {
        if (d <= s.start + s.len || s === arcSegs[arcSegs.length - 1]) {
          const t = s.len ? (d - s.start) / s.len : 0;
          return { x: s.x1 + (s.x2 - s.x1) * t, y: s.y1 + (s.y2 - s.y1) * t };
        }
      }
      return { x: 0, y: 0 };
    }

    /* TV scene families: slow hue drift, crossfaded every
     * ~26–44s. Dark by design — the painted doodle stays the
     * screen's brightest resident; this is light playing, not a
     * replacement picture (screen blend: black adds nothing). */
    const TV_FAMILIES = [
      { name: 'indigo', hues: [248, 275, 308] },
      { name: 'rose', hues: [332, 288, 18] },
      { name: 'teal', hues: [186, 216, 258] },
      { name: 'amber', hues: [30, 334, 262] },
    ];
    let tvFam = 0; let tvPrev = 0; let tvBlend = 1; let tvNextAt = 26 + rng() * 18;
    const tvBlobs = [
      { bx: 0.30, by: 0.42, r: 95, wob: 0.11, ph: 0.0 },
      { bx: 0.68, by: 0.55, r: 115, wob: 0.09, ph: 2.2 },
      { bx: 0.50, by: 0.30, r: 70, wob: 0.13, ph: 4.4 },
    ];

    /* plane state */
    let plane = null; // { start (sec), dir }
    let nextPlaneAt = null; // sec timestamp, set on start()

    function drawCeiling(t) {
      for (const b of blobs) {
        const x = b.bx + (reduced ? 0 : Math.sin(t * b.wob + b.ph) * 70);
        const y = b.by + (reduced ? 0 : Math.cos(t * b.wob * 0.8 + b.ph) * 20);
        const g = lctx.createRadialGradient(x, y, 0, x, y, b.r);
        g.addColorStop(0, `hsla(${b.hue}, 85%, 60%, 0.10)`);
        g.addColorStop(1, 'hsla(0, 0%, 0%, 0)');
        lctx.fillStyle = g;
        lctx.fillRect(x - b.r, y - b.r, b.r * 2, b.r * 2);
      }
      for (const s of ceilStars) {
        const tw = reduced ? 0.16 : 0.08 + 0.20 * (0.5 + 0.5 * Math.sin(t * s.sp + s.ph));
        lctx.globalAlpha = tw;
        lctx.fillStyle = '#dfe6ff';
        lctx.beginPath(); lctx.arc(s.x, s.y, s.r, 0, Math.PI * 2); lctx.fill();
      }
      lctx.globalAlpha = 1;
    }

    function drawLed(t) {
      const pts = REGIONS.LED_ARC;
      const grad = lctx.createLinearGradient(0, 0, 2560, 0);
      grad.addColorStop(0, '#ff2438'); grad.addColorStop(0.5, '#f43fb0');
      grad.addColorStop(0.75, '#9a4dff'); grad.addColorStop(1, '#5f6cff');
      lctx.save();
      lctx.beginPath();
      lctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length - 1; i++) {
        const mx = (pts[i][0] + pts[i + 1][0]) / 2; const my = (pts[i][1] + pts[i + 1][1]) / 2;
        lctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
      }
      lctx.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
      lctx.strokeStyle = grad;
      lctx.lineWidth = 13;
      lctx.shadowColor = 'rgba(255, 80, 160, 0.8)';
      lctx.shadowBlur = 16;
      lctx.globalAlpha = reduced ? 0.10 : 0.10 + 0.035 * Math.sin(t * 0.85);
      lctx.stroke();
      lctx.restore();
      if (!reduced) {
        const p = arcPoint(t * 0.008);
        const g = lctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 70);
        g.addColorStop(0, 'rgba(255, 210, 235, 0.12)');
        g.addColorStop(1, 'rgba(255, 210, 235, 0)');
        lctx.fillStyle = g;
        lctx.fillRect(p.x - 70, p.y - 70, 140, 140);
      }
    }

    function drawTowers(t) {
      for (const tw of REGIONS.TOWERS) {
        const pulse = Math.pow(Math.max(0, Math.sin(t * (Math.PI * 2 / 2.6) + tw.phase)), 3);
        if (pulse <= 0.02) continue;
        const g = lctx.createRadialGradient(tw.x, tw.y, 0, tw.x, tw.y, 11);
        g.addColorStop(0, `rgba(255, 70, 70, ${0.20 * pulse})`);
        g.addColorStop(1, 'rgba(255, 70, 70, 0)');
        lctx.fillStyle = g;
        lctx.fillRect(tw.x - 11, tw.y - 11, 22, 22);
        lctx.globalAlpha = 0.55 * pulse;
        lctx.fillStyle = '#ff5050';
        lctx.beginPath(); lctx.arc(tw.x, tw.y, 3, 0, Math.PI * 2); lctx.fill();
        lctx.globalAlpha = 1;
      }
    }

    function drawPlane(t) {
      if (!plane) return;
      const dur = planeCrossingMs() / 1000;
      const p = (t - plane.start) / dur;
      if (p > 1) { plane = null; nextPlaneAt = t + nextPlaneGapMs(rng) / 1000; return; }
      const x = planeXAt(p, plane.dir);
      const y = 318 + Math.sin(p * Math.PI) * -8;
      lctx.save();
      lctx.translate(x, y);
      lctx.scale(plane.dir, 1);
      lctx.fillStyle = 'rgba(8, 8, 16, 0.88)';
      lctx.beginPath(); lctx.ellipse(0, 0, 16, 3.6, 0, 0, Math.PI * 2); lctx.fill();
      lctx.beginPath(); // tail fin
      lctx.moveTo(-12, -1); lctx.lineTo(-19, -9); lctx.lineTo(-9, -3); lctx.closePath(); lctx.fill();
      lctx.beginPath(); // wing
      lctx.moveTo(1, 1); lctx.lineTo(9, 8); lctx.lineTo(-3, 3); lctx.closePath(); lctx.fill();
      // nav lights: red tail, white nose strobe
      lctx.globalAlpha = 0.85; lctx.fillStyle = '#ff4040';
      lctx.beginPath(); lctx.arc(-15, 1.5, 1.8, 0, Math.PI * 2); lctx.fill();
      const strobe = (t * 1000) % 1300 < 90;
      if (strobe) {
        lctx.globalAlpha = 0.95; lctx.fillStyle = '#ffffff';
        lctx.beginPath(); lctx.arc(16, 0, 2.4, 0, Math.PI * 2); lctx.fill();
        const g = lctx.createRadialGradient(16, 0, 0, 16, 0, 12);
        g.addColorStop(0, 'rgba(255,255,255,0.35)'); g.addColorStop(1, 'rgba(255,255,255,0)');
        lctx.fillStyle = g; lctx.fillRect(4, -12, 24, 24);
      }
      lctx.restore();
      lctx.globalAlpha = 1;
    }

    function drawTv(t) {
      const W = tvCanvas.width; const H = tvCanvas.height;
      if (t > tvNextAt) {
        tvPrev = tvFam;
        do { tvFam = Math.floor(rng() * TV_FAMILIES.length); } while (tvFam === tvPrev);
        tvBlend = 0; tvNextAt = t + 26 + rng() * 18;
      }
      if (tvBlend < 1) tvBlend = Math.min(1, tvBlend + 1 / (5 * 30)); // ~5s at 30fps
      tctx.globalCompositeOperation = 'source-over';
      tctx.fillStyle = '#04050a';
      tctx.fillRect(0, 0, W, H);
      tctx.globalCompositeOperation = 'lighter';
      const hues = TV_FAMILIES[tvFam].hues.map((h, i) => {
        const a = TV_FAMILIES[tvPrev].hues[i];
        let d = h - a; if (d > 180) d -= 360; if (d < -180) d += 360;
        return a + d * tvBlend;
      });
      tvBlobs.forEach((b, i) => {
        const x = (b.bx + (reduced ? 0 : Math.sin(t * b.wob + b.ph) * 0.05)) * W;
        const y = (b.by + (reduced ? 0 : Math.cos(t * b.wob * 0.9 + b.ph) * 0.06)) * H;
        const g = tctx.createRadialGradient(x, y, 0, x, y, b.r);
        g.addColorStop(0, `hsla(${hues[i]}, 85%, 52%, 0.50)`);
        g.addColorStop(1, 'hsla(0, 0%, 0%, 0)');
        tctx.fillStyle = g;
        tctx.fillRect(0, 0, W, H);
      });
      tctx.globalCompositeOperation = 'source-over';
      // glow spill follows the scene: level breathes with the
      // blob energy, hue follows the lead blob.
      const level = 0.45 + 0.30 * (0.5 + 0.5 * Math.sin(t * 0.23)) * (0.5 + 0.5 * Math.sin(t * 0.071 + 2));
      const hue = hues[0];
      const gx = ((REGIONS.TV_GLOW.cx - REGIONS.TV_GLOW.x) / REGIONS.TV_GLOW.w) * 100;
      const gy = ((REGIONS.TV_GLOW.cy - REGIONS.TV_GLOW.y) / REGIONS.TV_GLOW.h) * 100;
      glowEl.style.background =
        `radial-gradient(ellipse 58% 52% at ${gx}% ${gy}%, hsla(${hue}, 90%, 64%, ${0.16 + 0.13 * level}) 0%, hsla(${hue}, 90%, 58%, ${0.05 + 0.05 * level}) 55%, transparent 78%)`;
    }

    function frame(nowMs) {
      raf = null;
      if (!running) return;
      raf = requestAnimationFrame(frame);
      if (document.hidden) return;
      if (nowMs - lastDraw < 33) return; // ~30fps is plenty for light
      lastDraw = nowMs;
      const t = nowMs / 1000;
      if (!plane && nextPlaneAt != null && t >= nextPlaneAt && !reduced) {
        plane = { start: t, dir: rng() < 0.5 ? 1 : -1 };
      }
      lctx.setTransform(0.5, 0, 0, 0.5, 0, 0);
      lctx.clearRect(0, 0, 2560, 1440);
      drawCeiling(t);
      drawLed(t);
      drawTowers(t);
      drawPlane(t);
      drawTv(t);
    }

    function applyVisibility() {
      const d = enabled ? '' : 'none';
      lifeCanvas.style.display = d;
      tvCanvas.style.display = d;
      glowEl.style.display = d;
      glassEl.style.display = d;
    }

    return {
      start() {
        if (running) return;
        running = true;
        if (window.MochaWeather && glassEl && !weatherInited) {
          try {
            window.MochaWeather.init(glassEl, { showTemp: false, enabled });
            weatherInited = true;
          } catch (err) { log('[aquarium] weather init failed:', err); }
        } else if (window.MochaWeather && weatherInited) {
          window.MochaWeather.setEnabled(enabled);
        }
        if (nextPlaneAt == null) nextPlaneAt = performance.now() / 1000 + nextPlaneGapMs(rng) / 1000;
        applyVisibility();
        raf = requestAnimationFrame(frame);
      },
      stop() {
        running = false;
        if (raf) cancelAnimationFrame(raf);
        raf = null;
        if (window.MochaWeather && weatherInited) window.MochaWeather.stop();
      },
      setEnabled(on) {
        enabled = !!on;
        applyVisibility();
        if (window.MochaWeather && weatherInited) window.MochaWeather.setEnabled(enabled);
        if (enabled && running && !raf) raf = requestAnimationFrame(frame);
      },
      isEnabled: () => enabled,
      /* Harness hook: put a plane in the sky right now. */
      forcePlane() {
        plane = { start: performance.now() / 1000, dir: 1 };
        return true;
      },
      weatherCtx() {
        try { return window.MochaWeather ? window.MochaWeather.getContext() : null; }
        catch (_) { return null; }
      },
      sampleState() {
        return { enabled, running, planeActive: !!plane, tvFamily: TV_FAMILIES[tvFam].name, reduced };
      },
    };
  }

  const api = {
    REGIONS, PLANE, CODE_MAP,
    nextPlaneGapMs, planeCrossingMs, planeXAt,
    conditionForCode, fxForContext,
    createRoomLife: typeof document !== 'undefined' ? createRoomLife : null,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.AquariumLife = api;
})(typeof window !== 'undefined' ? window : globalThis);
