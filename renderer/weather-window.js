'use strict';
/*
 * Mocha Weather Window — renderer/weather-window.js (+ weather-window.css)
 * ---------------------------------------------------------------------------
 * window.MochaWeather: Orlando weather as a living window overlay.
 * Rain streaks down the glass, a fog patch blooms in the corner and an
 * invisible finger draws a heart in it, storms breathe a soft lightning
 * glow, golden hour warms the whole frame, clear nights twinkle.
 *
 * Data: Open-Meteo public API (no key, no GPS — fixed Orlando coordinates,
 * Coffee's PC is plugged in at home). Cached in localStorage; fetched at
 * most once an hour; offline = keep the last known sky, or no effects at
 * all. Never throws, never blocks, pointer-events: none throughout.
 *
 * Usage:
 *   MochaWeather.init(document.getElementById('stage'),
 *     { showTemp: true, enabled: true,
 *       onWeather: (ctx, prev) => { ... } });
 *   MochaWeather.getContext()
 *     → { condition, code, tempF, tempC, isDay, goldenHour,
 *         intensity, updatedAt, stale }
 *   window.addEventListener('mocha:weather', (e) => e.detail)
 *
 * The 'mocha:weather' event fires on first load and whenever condition /
 * goldenHour / isDay changes (detail.changed lists what moved), so voice
 * lines ("rain's starting"), wardrobe weighting, and ambient scene picks
 * can react without polling. A slow 60s tick re-checks golden hour against
 * sunrise/sunset even between hourly fetches.
 *
 * Manners: pauses when the document is hidden, honors
 * prefers-reduced-motion (static droplets/stars/heart, no lightning),
 * lightning is a rare low-intensity glow — never a strobe.
 */

(function () {
  const LAT = 28.54;
  const LON = -81.38;
  const CACHE_KEY = 'mocha-weather-window-v1';
  const HOUR_MS = 60 * 60 * 1000;
  const API_URL = 'https://api.open-meteo.com/v1/forecast'
    + '?latitude=' + LAT + '&longitude=' + LON
    + '&current=temperature_2m,weather_code,is_day,precipitation'
    + '&daily=sunrise,sunset&timezone=America%2FNew_York&forecast_days=1';

  /* WMO weather codes (Open-Meteo) → condition + effect intensity 0..1.
   * Snow codes are handled gracefully (soft white drift) even though
   * Orlando will basically never send them. */
  const CODE_MAP = {
    0: ['clear', 0], 1: ['clear', 0], 2: ['partly-cloudy', 0],
    3: ['cloudy', 0],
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
  const CONDITION_LABEL = {
    clear: 'Clear', 'partly-cloudy': 'Partly cloudy', cloudy: 'Cloudy',
    fog: 'Foggy', drizzle: 'Drizzle', rain: 'Rain', snow: 'Snow',
    storm: 'Thunderstorm', unknown: '',
  };

  function conditionForCode(code) {
    const hit = CODE_MAP[code];
    return hit
      ? { condition: hit[0], intensity: hit[1] }
      : { condition: 'unknown', intensity: 0 };
  }

  const state = {
    inited: false,
    running: false,
    enabled: true,
    showTemp: false,
    onWeather: null,
    container: null,
    root: null, canvas: null, ctx2d: null,
    goldenEl: null, lightningEl: null, fogEl: null, heartEl: null,
    tempEl: null,
    data: null,          // { ts, code, tempC, isDay, precip, sunrise, sunset }
    context: null,       // last published getContext() shape
    drops: [], stars: [], flakes: [],
    raf: null, lastFrameAt: 0,
    refreshTimer: null, tickTimer: null,
    heartTimer: null, lightningTimer: null,
    reducedMotion: false,
    fetching: false,
    w: 0, h: 0, dpr: 1,
  };

  /* ---------------- DOM ---------------- */

  const HEART_PATH = 'M50 84 C20 60 8 42 8 27 C8 13 18 5 30 5 '
    + 'C40 5 47 11 50 19 C53 11 60 5 70 5 C82 5 92 13 92 27 '
    + 'C92 42 80 60 50 84 Z';

  function buildDom(container) {
    if (getComputedStyle(container).position === 'static') {
      container.style.position = 'relative';
    }
    const root = document.createElement('div');
    root.className = 'mw-root';
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML =
      '<div class="mw-golden"></div>'
      + '<canvas class="mw-canvas"></canvas>'
      + '<div class="mw-lightning"></div>'
      + '<div class="mw-fog">'
      +   '<svg class="mw-heart" viewBox="0 0 100 92" fill="none">'
      +     '<path pathLength="100" d="' + HEART_PATH + '"/></svg>'
      + '</div>'
      + '<div class="mw-temp" hidden></div>';
    container.appendChild(root);

    state.root = root;
    state.canvas = root.querySelector('.mw-canvas');
    state.ctx2d = state.canvas.getContext('2d');
    state.goldenEl = root.querySelector('.mw-golden');
    state.lightningEl = root.querySelector('.mw-lightning');
    state.fogEl = root.querySelector('.mw-fog');
    state.heartEl = root.querySelector('.mw-heart');
    state.tempEl = root.querySelector('.mw-temp');
    resize();
  }

  function resize() {
    if (!state.container || !state.canvas) return;
    const rect = state.container.getBoundingClientRect();
    state.w = Math.max(1, rect.width);
    state.h = Math.max(1, rect.height);
    // Cap DPR: fullscreen rain at full retina is a GPU bonfire for nothing.
    state.dpr = Math.min(1.25, window.devicePixelRatio || 1);
    state.canvas.width = Math.round(state.w * state.dpr);
    state.canvas.height = Math.round(state.h * state.dpr);
    seedStars();
    if (state.reducedMotion) drawStaticFrame();
  }

  /* ---------------- data ---------------- */

  function readCache() {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (c && typeof c.ts === 'number' && typeof c.code === 'number') return c;
    } catch (_) {}
    return null;
  }

  function writeCache(data) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch (_) {}
  }

  async function fetchWeather() {
    if (state.fetching) return null;
    state.fetching = true;
    try {
      const res = await fetch(API_URL);
      if (!res.ok) return null;
      const json = await res.json();
      const cur = json && json.current;
      if (!cur || typeof cur.weather_code !== 'number') return null;
      const daily = json.daily || {};
      const data = {
        ts: Date.now(),
        code: cur.weather_code,
        tempC: typeof cur.temperature_2m === 'number' ? cur.temperature_2m : null,
        isDay: cur.is_day === 1,
        precip: typeof cur.precipitation === 'number' ? cur.precipitation : 0,
        sunrise: (daily.sunrise && daily.sunrise[0]) || null,
        sunset: (daily.sunset && daily.sunset[0]) || null,
      };
      writeCache(data);
      return data;
    } catch (_) {
      return null; // offline: stay pretty, stay quiet
    } finally {
      state.fetching = false;
    }
  }

  /* Golden hour: the warm shoulder around sunrise/sunset. Uses the API's
   * daily times when we have them; falls back to a rough Orlando clock
   * window so the tint still works offline on first run. */
  function goldenState(now) {
    const d = state.data;
    const windows = [];
    if (d && d.sunrise) {
      const t = new Date(d.sunrise).getTime();
      if (Number.isFinite(t)) windows.push([t - 10 * 60000, t + 50 * 60000]);
    }
    if (d && d.sunset) {
      const t = new Date(d.sunset).getTime();
      if (Number.isFinite(t)) windows.push([t - 50 * 60000, t + 10 * 60000]);
    }
    if (!windows.length) {
      const base = new Date(now); base.setHours(0, 0, 0, 0);
      const at = (h, m) => base.getTime() + (h * 60 + m) * 60000;
      windows.push([at(6, 20), at(7, 40)], [at(18, 20), at(19, 50)]);
    }
    for (const [from, to] of windows) {
      if (now >= from && now <= to) {
        // 0 at the edges, 1 in the middle — drives tint opacity.
        const mid = (from + to) / 2;
        const half = (to - from) / 2;
        return { golden: true, strength: 1 - Math.abs(now - mid) / half };
      }
    }
    return { golden: false, strength: 0 };
  }

  function buildContext() {
    const d = state.data;
    const now = Date.now();
    const g = goldenState(now);
    if (!d) {
      return {
        condition: 'unknown', code: null, tempF: null, tempC: null,
        isDay: new Date().getHours() >= 7 && new Date().getHours() < 19,
        goldenHour: g.golden, intensity: 0, updatedAt: null, stale: true,
      };
    }
    const { condition, intensity } = conditionForCode(d.code);
    return {
      condition,
      code: d.code,
      tempC: d.tempC == null ? null : Math.round(d.tempC),
      tempF: d.tempC == null ? null : Math.round(d.tempC * 9 / 5 + 32),
      isDay: !!d.isDay,
      goldenHour: g.golden,
      intensity,
      updatedAt: d.ts,
      stale: now - d.ts > HOUR_MS,
    };
  }

  function publish() {
    const prev = state.context;
    const ctx = buildContext();
    state.context = ctx;
    applyEffects(ctx);

    const changed = [];
    if (!prev || prev.condition !== ctx.condition) changed.push('condition');
    if (!prev || prev.goldenHour !== ctx.goldenHour) changed.push('goldenHour');
    if (!prev || prev.isDay !== ctx.isDay) changed.push('isDay');
    if (!changed.length) return;

    const detail = { ...ctx, prev: prev || null, changed };
    try {
      window.dispatchEvent(new CustomEvent('mocha:weather', { detail }));
    } catch (_) {}
    if (state.onWeather) {
      try { state.onWeather(ctx, prev || null); } catch (_) {}
    }
  }

  /* ---------------- effects ---------------- */

  function wantsRain(ctx) {
    return ctx.condition === 'rain' || ctx.condition === 'drizzle'
      || ctx.condition === 'storm';
  }
  function wantsFog(ctx) {
    // Real fog, or condensation on the glass while it rains — that's when
    // the heart shows up. Cute is the point.
    return ctx.condition === 'fog' || wantsRain(ctx);
  }
  function wantsStars(ctx) {
    return !ctx.isDay
      && (ctx.condition === 'clear' || ctx.condition === 'partly-cloudy');
  }
  function wantsSnow(ctx) { return ctx.condition === 'snow'; }

  function applyEffects(ctx) {
    if (!state.root) return;
    const g = goldenState(Date.now());
    state.goldenEl.style.opacity = g.golden
      ? String(0.25 + 0.55 * g.strength) : '0';
    state.fogEl.classList.toggle('mw-on', wantsFog(ctx));
    if (wantsFog(ctx)) scheduleHeart();
    else { clearTimeout(state.heartTimer); state.heartTimer = null; }

    if (ctx.condition === 'storm' && !state.reducedMotion) scheduleLightning();
    else {
      clearTimeout(state.lightningTimer);
      state.lightningTimer = null;
      state.lightningEl.classList.remove('mw-flash');
    }

    if (state.showTemp && ctx.tempF != null) {
      const label = CONDITION_LABEL[ctx.condition] || '';
      state.tempEl.textContent = 'Orlando ' + ctx.tempF + '°F · ' + ctx.tempC + '°C'
        + (label ? ' · ' + label : '');
      state.tempEl.hidden = false;
    } else {
      state.tempEl.hidden = true;
    }

    if (state.reducedMotion) drawStaticFrame();
    else ensureLoop();
  }

  /* The invisible finger: every so often, the heart draws itself in the
   * fog, holds a moment, then melts back. CSS does the stroke animation;
   * JS just decides when. */
  function scheduleHeart() {
    if (state.heartTimer) return; // already armed; the 60s tick re-calls us
    if (!state.running || document.hidden) return;
    const draw = () => {
      state.heartTimer = null;
      if (!state.fogEl.classList.contains('mw-on')) return;
      state.heartEl.classList.remove('mw-draw');
      void state.heartEl.getBoundingClientRect(); // restart CSS animation
      state.heartEl.classList.add('mw-draw');
      state.heartTimer = setTimeout(draw, 40000 + Math.random() * 50000);
    };
    // First heart soon after the fog blooms; then occasionally.
    state.heartTimer = setTimeout(draw, 2500 + Math.random() * 4000);
  }

  /* Storm glow: rare, slow, low — a breath of light, never a strobe.
   * Max opacity lives in CSS (0.16) and pulses are ~1s fades. */
  function scheduleLightning() {
    if (state.lightningTimer) return;
    if (!state.running || document.hidden) return;
    state.lightningTimer = setTimeout(() => {
      state.lightningTimer = null;
      state.lightningEl.classList.remove('mw-flash');
      void state.lightningEl.getBoundingClientRect();
      state.lightningEl.classList.add('mw-flash');
      scheduleLightning();
    }, 18000 + Math.random() * 30000);
  }

  /* ---- canvas: rain on glass / stars / snow ---- */

  function seedStars() {
    const n = Math.min(160, Math.round(state.w * state.h / 14000));
    state.stars = Array.from({ length: n }, () => ({
      x: Math.random() * state.w,
      y: Math.random() * state.h * 0.85,
      r: 0.6 + Math.random() * 1.3,
      phase: Math.random() * Math.PI * 2,
      speed: 0.4 + Math.random() * 1.2,
    }));
  }

  function spawnDrop(intensity) {
    return {
      x: Math.random() * state.w,
      y: Math.random() * state.h * 0.7,
      r: 0.8 + Math.random() * 1.8,
      vy: 0,
      sliding: false,
      wobble: Math.random() * Math.PI * 2,
      grow: (0.15 + Math.random() * 0.5) * (0.4 + intensity),
    };
  }

  function ensureLoop() {
    if (state.raf || !state.running || document.hidden) return;
    state.lastFrameAt = performance.now();
    state.raf = requestAnimationFrame(frame);
  }

  function frame(nowMs) {
    state.raf = null;
    if (!state.running || document.hidden) return;
    const dt = Math.min(0.05, (nowMs - state.lastFrameAt) / 1000);
    state.lastFrameAt = nowMs;
    draw(dt, nowMs / 1000);
    // Only keep the loop alive while something is actually moving.
    const ctx = state.context;
    if (ctx && (wantsRain(ctx) || wantsStars(ctx) || wantsSnow(ctx))) {
      state.raf = requestAnimationFrame(frame);
    }
  }

  function draw(dt, t) {
    const c = state.ctx2d;
    const ctx = state.context;
    if (!c || !ctx) return;
    c.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    c.clearRect(0, 0, state.w, state.h);

    if (wantsStars(ctx)) {
      for (const s of state.stars) {
        const tw = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * s.speed + s.phase));
        c.globalAlpha = tw * 0.85;
        c.fillStyle = '#e8ecff';
        c.beginPath();
        c.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        c.fill();
      }
      c.globalAlpha = 1;
    }

    if (wantsSnow(ctx)) {
      const target = Math.round(40 + ctx.intensity * 90);
      while (state.flakes.length < target) {
        state.flakes.push({
          x: Math.random() * state.w, y: Math.random() * -state.h,
          r: 1 + Math.random() * 2.4, vy: 22 + Math.random() * 36,
          sway: Math.random() * Math.PI * 2,
        });
      }
      state.flakes.length = Math.min(state.flakes.length, target);
      c.fillStyle = 'rgba(255,255,255,.85)';
      for (const f of state.flakes) {
        f.y += f.vy * dt;
        f.x += Math.sin(t + f.sway) * 14 * dt;
        if (f.y > state.h + 4) { f.y = -4; f.x = Math.random() * state.w; }
        c.beginPath();
        c.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        c.fill();
      }
    } else {
      state.flakes = [];
    }

    if (wantsRain(ctx)) {
      const target = Math.min(150,
        Math.round((30 + ctx.intensity * 110) * Math.min(1, state.w / 900 + 0.35)));
      while (state.drops.length < target) state.drops.push(spawnDrop(ctx.intensity));
      if (state.drops.length > target) state.drops.length = target;

      for (const d of state.drops) {
        if (!d.sliding) {
          d.r += d.grow * dt;
          if (d.r > 2.6 + Math.random() * 1.6) d.sliding = true;
        } else {
          d.vy = Math.min(240, d.vy + 320 * dt * (0.5 + ctx.intensity));
          d.y += d.vy * dt;
          d.x += Math.sin(t * 6 + d.wobble) * 9 * dt;
          d.r = Math.max(1.1, d.r - dt * 0.55);
          // the wet trail it leaves behind
          c.strokeStyle = 'rgba(190,215,255,.20)';
          c.lineWidth = d.r * 0.9;
          c.lineCap = 'round';
          c.beginPath();
          c.moveTo(d.x, d.y - Math.min(46, d.vy * 0.22));
          c.lineTo(d.x, d.y);
          c.stroke();
          if (d.y > state.h + 6 || d.r <= 1.12) {
            Object.assign(d, spawnDrop(ctx.intensity));
            continue;
          }
        }
        // droplet body: pale glass bead with a bright catch-light
        const grad = c.createRadialGradient(
          d.x - d.r * 0.35, d.y - d.r * 0.35, d.r * 0.1,
          d.x, d.y, d.r);
        grad.addColorStop(0, 'rgba(255,255,255,.75)');
        grad.addColorStop(0.55, 'rgba(190,215,255,.28)');
        grad.addColorStop(1, 'rgba(160,190,235,.10)');
        c.fillStyle = grad;
        c.beginPath();
        c.arc(d.x, d.y, d.r, 0, Math.PI * 2);
        c.fill();
      }
    } else {
      state.drops = [];
    }
  }

  // Reduced motion: one still frame — droplets resting on the glass,
  // stars fixed — then silence. No loop, no flashes, heart pre-drawn faint.
  function drawStaticFrame() {
    const ctx = state.context;
    if (!ctx || !state.ctx2d) return;
    if (wantsRain(ctx) && !state.drops.length) {
      const n = Math.round(24 + ctx.intensity * 50);
      for (let i = 0; i < n; i++) {
        const d = spawnDrop(ctx.intensity);
        d.r = 1.2 + Math.random() * 2;
        state.drops.push(d);
      }
    }
    draw(0, 1.7);
    state.heartEl.classList.toggle('mw-static', wantsFog(ctx));
  }

  /* ---------------- lifecycle ---------------- */

  async function refresh(force) {
    const cached = readCache();
    const fresh = cached && (Date.now() - cached.ts < HOUR_MS);
    if (fresh && !force) {
      state.data = cached;
      publish();
      scheduleRefresh();
      return getContext();
    }
    const fetched = await fetchWeather();
    if (fetched) state.data = fetched;
    else if (cached) state.data = cached; // stale sky beats no sky
    publish();
    scheduleRefresh();
    return getContext();
  }

  function scheduleRefresh() {
    clearTimeout(state.refreshTimer);
    if (!state.running) return;
    const age = state.data ? Date.now() - state.data.ts : HOUR_MS;
    // Wake up just after the cache turns an hour old (+ small jitter so
    // pet + ambient windows don't fetch in lockstep).
    const wait = Math.max(60000, HOUR_MS - age) + Math.random() * 30000;
    state.refreshTimer = setTimeout(() => refresh(false), wait);
  }

  function start() {
    if (!state.inited || state.running) return;
    state.running = true;
    if (state.root) state.root.style.display = state.enabled ? '' : 'none';
    refresh(false);
    // Golden-hour / day-night transitions happen between hourly fetches.
    clearInterval(state.tickTimer);
    state.tickTimer = setInterval(() => publish(), 60000);
    ensureLoop();
  }

  function stop() {
    state.running = false;
    clearTimeout(state.refreshTimer);
    clearTimeout(state.heartTimer); state.heartTimer = null;
    clearTimeout(state.lightningTimer); state.lightningTimer = null;
    clearInterval(state.tickTimer);
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = null;
  }

  function setEnabled(on) {
    state.enabled = !!on;
    if (state.root) state.root.style.display = state.enabled ? '' : 'none';
    if (state.enabled) { start(); publish(); }
    else stop();
  }

  function getContext() {
    return state.context ? { ...state.context } : buildContext();
  }

  function init(containerEl, opts) {
    const o = opts || {};
    if (!containerEl) return api;
    if (typeof o.enabled === 'boolean') state.enabled = o.enabled;
    if (typeof o.showTemp === 'boolean') state.showTemp = o.showTemp;
    if (typeof o.onWeather === 'function') state.onWeather = o.onWeather;

    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    state.reducedMotion = mq.matches;
    if (!state._mqListening) {
      state._mqListening = true;
      const onChange = (e) => {
        state.reducedMotion = e.matches;
        if (e.matches) {
          if (state.raf) cancelAnimationFrame(state.raf);
          state.raf = null;
          drawStaticFrame();
        } else {
          state.heartEl && state.heartEl.classList.remove('mw-static');
          ensureLoop();
        }
      };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
    }

    if (!state.inited || state.container !== containerEl) {
      if (state.root && state.root.parentNode) state.root.remove();
      state.container = containerEl;
      buildDom(containerEl);
      state.inited = true;
      if (!state._resizeListening) {
        state._resizeListening = true;
        window.addEventListener('resize', resize);
        document.addEventListener('visibilitychange', () => {
          if (document.hidden) {
            if (state.raf) cancelAnimationFrame(state.raf);
            state.raf = null;
            clearTimeout(state.heartTimer); state.heartTimer = null;
            clearTimeout(state.lightningTimer); state.lightningTimer = null;
          } else if (state.running) {
            publish(); // re-arm heart/lightning/loop for current sky
            ensureLoop();
          }
        });
      }
    }
    if (state.enabled) start();
    else if (state.root) state.root.style.display = 'none';
    return api;
  }

  const api = {
    init,
    start,
    stop,
    setEnabled,
    refresh: () => refresh(false),
    getContext,
    conditionForCode, // exposed for tests / wardrobe weighting
  };

  window.MochaWeather = api;
})();
