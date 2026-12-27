'use strict';
/*
 * Mocha Desktop v5 — GPU live wallpaper (renderer/wallpaper-gl.js)
 * =================================================================
 * window.MochaWallpaperGL: a WebGL1 ambient layer that sits ABOVE the
 * existing ambient <img>/<video> layers and BELOW weather-window /
 * clock / hint. When it is running and healthy it covers those layers
 * (they keep running underneath as the instant fallback); when WebGL
 * is unavailable, the context is lost, a shader fails to compile, or a
 * scene texture fails to load, it hides itself, fires onFallback, and
 * the v3/v4 ambient art shows through untouched. It never throws into
 * ambient.js.
 *
 * What the shader does with a flat scene still (assets/ambient/*.webp):
 *   - fullscreen quad, cover-fit UVs, slow Ken Burns zoom + micro-drift
 *     (burn-in protection, same spirit as ambient.js driftLoop)
 *   - parallax depth approximated from luminance: bright areas are
 *     treated as nearer and shift more with the mouse / slow drift;
 *     a blurred, counter-shifted second sample sells the depth split
 *     (dual-texture-offset trick without needing a depth map asset)
 *   - dynamic lighting uniforms: time-of-day dim/warmth (mirrors
 *     ambient.js applyDayNight), weather tint + intensity (from
 *     window.MochaWeather.getContext() / 'mocha:weather'), music
 *     bass/energy glow pulse (from 'mocha:energy' / MochaMusic)
 *   - cheeks scene: cursor-proximity "press" — the image warps toward
 *     the cursor with a radial magnification + slight scale-up, so she
 *     reads as pressing harder against the glass near your cursor;
 *     face-track lean-in (setFace) drives the same press harder
 *   - crossfade between scenes (2.4 s, matching ambient.css)
 *   - GPU point particles (rain / sparkles / fireflies / steam),
 *     positions computed entirely in the vertex shader from per-point
 *     seeds — zero per-frame CPU particle work, zero buffer uploads
 *
 * Performance contract (Coffee: RTX 3080, 32" 1080p):
 *   - fpsCap (default 60, settable 24..240; 144 is fine on his panel)
 *     enforced by skipping rAF ticks, not by busy-waiting
 *   - quality presets cap devicePixelRatio + particle count; 'auto'
 *     steps down once if frames run long, never steps back up mid-run
 *   - pauses on document.hidden; honors prefers-reduced-motion with a
 *     static frame (scene changes still render one frame)
 *
 * Usage (coordinator wiring: INTEGRATION-v5-wallpaper-face.md):
 *   MochaWallpaperGL.init(document.getElementById('stage'),
 *     { scene: 'cheeks', quality: 'high', fpsCap: 60,
 *       onFallback: (reason) => { ... } });
 *   MochaWallpaperGL.setScene('bedroom');        // id or {id,file}
 *   MochaWallpaperGL.setFace(faceState);         // from MochaFace
 *   MochaWallpaperGL.getState();
 *
 * Pure math is exported for headless tests (module.exports in Node,
 * MochaWallpaperGL._pure in the browser). No DOM is touched at load.
 */
(function () {
  /* ---------------- pure math (headless-testable) ---------------- */

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smoothstep = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };
  // Frame-rate independent exponential smoothing. tau = seconds to ~63%.
  const expSmooth = (cur, target, dtSec, tau) =>
    lerp(cur, target, 1 - Math.exp(-Math.max(0, dtSec) / Math.max(1e-4, tau)));

  // Deterministic RNG so particle seeds are stable across reloads/tests.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Scene id -> still + particle mode. Mirrors renderer/ambient.js SCENES
  // and particleMode(); keep in sync if scenes are added there. Videos
  // stay with the fallback layers — GL textures use the .webp stills
  // (a <video> texture upload per frame at 1080p is possible on a 3080
  // but buys little over shader motion; see integration doc).
  const SCENE_ART = {
    cheeks:  { file: 'ambient-cheeks.webp',  particles: 'sparkles' },
    bedroom: { file: 'ambient-bedroom.webp', particles: 'fireflies' },
    pool:    { file: 'ambient-pool.webp',    particles: 'sparkles' },
    drive:   { file: 'ambient-drive.webp',   particles: 'sparkles' },
    coffee:  { file: 'ambient-coffee.webp',  particles: 'steam' },
    gaming:  { file: 'ambient-gaming.webp',  particles: 'sparkles' },
    rain:    { file: 'ambient-rain.webp',    particles: 'rain' },
    rooftop: { file: 'ambient-rooftop.webp', particles: 'fireflies' },
    beach:   { file: 'ambient-beach.webp',   particles: 'sparkles' },
    study:   { file: 'ambient-study.webp',   particles: 'steam' },
  };
  const PARTICLE_MODE_ID = { sparkles: 0, rain: 1, fireflies: 2, steam: 3 };

  function particleModeFor(sceneId, weather) {
    // Real Orlando rain overrides the scene's native particles, exactly
    // like ambient.js particleMode() + the #rain overlay.
    const c = weather && weather.condition;
    if (c === 'rain' || c === 'drizzle' || c === 'storm') return 'rain';
    const art = SCENE_ART[sceneId];
    return art ? art.particles : 'sparkles';
  }

  /*
   * Lighting uniforms from clock + weather + music. Pure: pass an hour
   * (0..24 float), a MochaWeather context (or null), music {bass,energy}.
   * dim/warmth mirror ambient.js applyDayNight() so GL and fallback
   * layers agree when one hands off to the other.
   */
  function computeLighting(hour, weather, music) {
    const h = ((hour % 24) + 24) % 24;
    let dim = 0, warm = 0;
    if (h >= 22 || h < 5) { dim = 0.34; warm = 0.85; }
    else if (h >= 20 || h < 6) { dim = 0.20; warm = 0.6; }
    else if (h >= 18 || h < 7) { dim = 0.08; warm = 0.35; }
    if (h >= 0 && h < 5) dim = 0.46;

    // Weather tint: [r,g,b] multiplier + desaturation amount.
    let tint = [1, 1, 1], desat = 0, weatherIntensity = 0;
    const cond = weather && weather.condition;
    weatherIntensity = clamp((weather && weather.intensity) || 0, 0, 1);
    if (cond === 'rain' || cond === 'drizzle' || cond === 'storm') {
      tint = [0.86, 0.92, 1.08]; desat = 0.18 + 0.2 * weatherIntensity;
      dim = clamp(dim + 0.08 * weatherIntensity, 0, 0.6);
    } else if (cond === 'fog') {
      tint = [0.95, 0.97, 1.02]; desat = 0.35;
    } else if (cond === 'cloudy' || cond === 'partly-cloudy') {
      desat = 0.08;
    } else if (cond === 'snow') {
      tint = [0.96, 0.98, 1.06]; desat = 0.1;
    }
    if (weather && weather.goldenHour) { warm = clamp(warm + 0.45, 0, 1); }

    const bass = clamp((music && music.bass) || 0, 0, 1);
    const energy = clamp((music && music.energy) || 0, 0, 1);
    return {
      dim, warm, tint, desat, weatherIntensity,
      // Music glow: a soft pink/lavender lift that breathes with bass.
      // Capped low — ambient is for sleeping, not a rave. (Mostly.)
      musicGlow: clamp(bass * 0.10 + energy * 0.05, 0, 0.16),
      musicPulse: bass,
    };
  }

  // Cover-fit: scale UVs so the texture covers the viewport, centered.
  function coverScale(viewAspect, texAspect) {
    if (!(viewAspect > 0) || !(texAspect > 0)) return [1, 1];
    return viewAspect > texAspect
      ? [1, texAspect / viewAspect]   // viewport wider: crop top/bottom
      : [viewAspect / texAspect, 1];  // viewport taller: crop sides
  }

  /*
   * Cheeks press strength 0..1. Cursor proximity to screen center
   * (where her face is in the cheeks art) + face-track lean-in.
   * cursor is normalized 0..1 with origin top-left.
   */
  function pressStrength(cursor, lean, isCheeks) {
    if (!isCheeks) return clamp((lean || 0) * 0.35, 0, 0.35);
    let prox = 0;
    if (cursor && typeof cursor.x === 'number') {
      const dx = cursor.x - 0.5, dy = cursor.y - 0.46;
      const dist = Math.sqrt(dx * dx + dy * dy);
      prox = 1 - smoothstep(0.08, 0.55, dist);
    }
    return clamp(prox * 0.75 + clamp(lean || 0, 0, 1) * 0.65, 0, 1);
  }

  // FPS cap gate: render this rAF tick or skip it?
  function shouldRender(lastRenderMs, nowMs, fpsCap) {
    if (!fpsCap || fpsCap <= 0) return true;
    // 1ms epsilon so a 60Hz panel with cap 60 doesn't drop every
    // other frame to timer jitter (16.66ms budget vs 16.7ms ticks).
    return nowMs - lastRenderMs >= 1000 / fpsCap - 1;
  }

  const QUALITY = {
    low:    { dprCap: 1,    particles: 500,  blurSamples: 1, grain: 0 },
    medium: { dprCap: 1.25, particles: 1400, blurSamples: 4, grain: 1 },
    high:   { dprCap: 1.5,  particles: 2600, blurSamples: 4, grain: 1 },
  };
  function qualityPreset(name, devicePixelRatio) {
    const q = QUALITY[name] || QUALITY.high;
    return {
      name: QUALITY[name] ? name : 'high',
      dpr: clamp(Math.min(devicePixelRatio || 1, q.dprCap), 0.5, 2),
      particles: q.particles,
      blurSamples: q.blurSamples,
      grain: q.grain,
    };
  }

  /*
   * CPU mirror of the vertex-shader particle motion, for headless
   * tests and as documentation of the motion model. The GPU path does
   * the same math from seeds; this never runs per-frame in the app.
   * seed: [x0, y0, speed, phase] each 0..1. Returns {x, y, alpha}
   * in 0..1 screen space (y down, matching gl_PointCoord thinking).
   */
  function particleAt(seed, mode, tSec) {
    const [x0, y0, speed, phase] = seed;
    const wrap = (v) => v - Math.floor(v);
    if (mode === 'rain') {
      const fall = 0.55 + speed * 0.7;               // screens/sec
      return {
        x: wrap(x0 - tSec * 0.06 * (0.5 + speed)),   // wind slant
        y: wrap(y0 + tSec * fall),
        alpha: 0.25 + speed * 0.4,
      };
    }
    if (mode === 'fireflies') {
      return {
        x: wrap(x0 + Math.sin(tSec * 0.11 + phase * 6.283) * 0.035),
        y: wrap(y0 + Math.cos(tSec * 0.09 + phase * 6.283) * 0.03 - tSec * 0.004),
        alpha: Math.pow(0.5 + 0.5 * Math.sin(tSec * (0.6 + speed) + phase * 6.283), 2),
      };
    }
    if (mode === 'steam') {
      const rise = 0.02 + speed * 0.035;
      const y = wrap(y0 - tSec * rise);
      return {
        x: wrap(x0 + Math.sin(tSec * 0.3 + phase * 6.283 + y * 4) * 0.02),
        y,
        alpha: 0.10 * Math.sin(Math.PI * clamp(y, 0, 1)),
      };
    }
    // sparkles: slow rise + twinkle
    return {
      x: wrap(x0 + Math.sin(tSec * 0.16 + phase * 6.283) * 0.012),
      y: wrap(y0 - tSec * (0.008 + speed * 0.02)),
      alpha: 0.3 + 0.7 * Math.abs(Math.sin(tSec * (0.8 + speed * 1.4) + phase * 6.283)),
    };
  }

  function seedParticles(count, rngSeed) {
    const rand = mulberry32(rngSeed == null ? 0xC0FFEE : rngSeed);
    const out = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      out[i * 4] = rand(); out[i * 4 + 1] = rand();
      out[i * 4 + 2] = rand(); out[i * 4 + 3] = rand();
    }
    return out;
  }

  /* ---------------- shaders ---------------- */

  const VERT_QUAD = `
    attribute vec2 aPos;
    varying vec2 vUv;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      gl_Position = vec4(aPos, 0.0, 1.0);
    }`;

  // One fragment shader, two textures (crossfade), luminance-depth
  // parallax, cheeks press warp, lighting grade. WebGL1 / GLSL ES 1.0.
  const FRAG_SCENE = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uTexA;      // outgoing scene
    uniform sampler2D uTexB;      // incoming scene
    uniform float uMix;           // 0 = A, 1 = B
    uniform vec2 uCoverA;         // cover-fit UV scale per texture
    uniform vec2 uCoverB;
    uniform vec2 uParallax;       // -1..1 mouse + drift, already smoothed
    uniform float uTime;
    uniform float uDim;
    uniform float uWarm;
    uniform vec3 uTint;
    uniform float uDesat;
    uniform float uMusicGlow;
    uniform float uMusicPulse;
    uniform vec2 uCursor;         // 0..1, y down (converted in JS)
    uniform float uPress;         // 0..1 cheeks press
    uniform float uGrain;
    uniform vec2 uResolution;

    vec2 coverUv(vec2 uv, vec2 cover, float zoom) {
      vec2 c = (uv - 0.5) * cover / zoom + 0.5;
      return c;
    }
    float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

    vec3 sampleScene(sampler2D tex, vec2 uv, vec2 cover, float zoom) {
      vec2 base = coverUv(uv, cover, zoom);
      // Depth from luminance of a first tap: bright = near.
      float depth = luma(texture2D(tex, base).rgb);
      vec2 shift = uParallax * (0.004 + depth * 0.016);
      // Near layer shifts with parallax; a blurred far layer counter-
      // shifts. 4-tap blur only where it matters (the far sample).
      vec3 nearC = texture2D(tex, base + shift).rgb;
      vec2 farUv = base - shift * 0.7;
      vec2 px = 2.5 / uResolution;
      vec3 farC = (
        texture2D(tex, farUv + vec2(px.x, 0.0)).rgb +
        texture2D(tex, farUv - vec2(px.x, 0.0)).rgb +
        texture2D(tex, farUv + vec2(0.0, px.y)).rgb +
        texture2D(tex, farUv - vec2(0.0, px.y)).rgb) * 0.25;
      return mix(farC, nearC, smoothstep(0.15, 0.75, depth));
    }

    void main() {
      vec2 uv = vUv;
      // Cheeks press: warp toward the cursor (radial magnification
      // around it) + global scale-up. Eyes-follow illusion: the whole
      // face leans a few px toward the cursor as press grows.
      vec2 toCursor = uCursor - uv;
      float d = length(toCursor * vec2(uResolution.x / uResolution.y, 1.0));
      float bulge = uPress * 0.10 * exp(-d * d * 6.0);
      uv -= toCursor * bulge;
      uv += (uCursor - 0.5) * uPress * 0.012;
      float zoom = (1.045 + 0.02 * sin(uTime * 0.021)) * (1.0 + uPress * 0.035)
                 * (1.0 + uMusicPulse * 0.006);

      vec3 col = sampleScene(uTexA, uv, uCoverA, zoom);
      if (uMix > 0.001) {
        col = mix(col, sampleScene(uTexB, uv, uCoverB, zoom),
                  smoothstep(0.0, 1.0, uMix));
      }

      // Grade: weather tint/desat, day-night dim + warmth, music glow.
      float l = luma(col);
      col = mix(col, vec3(l), uDesat);
      col *= uTint;
      col = mix(col, col * vec3(1.10, 0.94, 0.82), uWarm * 0.55);
      col *= (1.0 - uDim * 0.72);
      col += vec3(1.0, 0.62, 0.85) * uMusicGlow * (0.35 + 0.65 * l);
      // Vignette to match ambient.css.
      float vig = smoothstep(1.25, 0.45, length((vUv - 0.5) * 1.6));
      col *= mix(0.62, 1.0, vig);
      if (uGrain > 0.5) {
        float g = fract(sin(dot(vUv * uResolution + uTime,
                          vec2(12.9898, 78.233))) * 43758.5453);
        col += (g - 0.5) * 0.012;
      }
      gl_FragColor = vec4(col, 1.0);
    }`;

  const VERT_PARTICLES = `
    attribute vec4 aSeed;         // x0, y0, speed, phase (0..1)
    uniform float uTime;
    uniform float uMode;          // 0 sparkles 1 rain 2 fireflies 3 steam
    uniform float uPixelRatio;
    uniform float uIntensity;     // weather intensity / global alpha
    varying float vAlpha;
    varying float vMode;
    float wrap01(float v) { return v - floor(v); }
    void main() {
      float x0 = aSeed.x, y0 = aSeed.y, speed = aSeed.z, phase = aSeed.w;
      vec2 p; float size; float alpha;
      if (uMode < 0.5) {                       // sparkles
        p = vec2(wrap01(x0 + sin(uTime * 0.16 + phase * 6.283) * 0.012),
                 wrap01(y0 - uTime * (0.008 + speed * 0.02)));
        alpha = 0.3 + 0.7 * abs(sin(uTime * (0.8 + speed * 1.4) + phase * 6.283));
        size = 2.0 + speed * 3.5;
      } else if (uMode < 1.5) {                // rain
        p = vec2(wrap01(x0 - uTime * 0.06 * (0.5 + speed)),
                 wrap01(y0 + uTime * (0.55 + speed * 0.7)));
        alpha = 0.25 + speed * 0.4;
        size = 14.0 + speed * 16.0;            // streak length via point size
      } else if (uMode < 2.5) {                // fireflies
        p = vec2(wrap01(x0 + sin(uTime * 0.11 + phase * 6.283) * 0.035),
                 wrap01(y0 + cos(uTime * 0.09 + phase * 6.283) * 0.03
                        - uTime * 0.004));
        float tw = 0.5 + 0.5 * sin(uTime * (0.6 + speed) + phase * 6.283);
        alpha = tw * tw;
        size = 5.0 + speed * 7.0;
      } else {                                 // steam
        float y = wrap01(y0 - uTime * (0.02 + speed * 0.035));
        p = vec2(wrap01(x0 + sin(uTime * 0.3 + phase * 6.283 + y * 4.0) * 0.02), y);
        alpha = 0.10 * sin(3.14159 * clamp(y, 0.0, 1.0));
        size = 46.0 + speed * 70.0;
      }
      vAlpha = alpha * uIntensity;
      vMode = uMode;
      // p is y-down screen space; clip space is y-up.
      gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
      gl_PointSize = size * uPixelRatio;
    }`;

  const FRAG_PARTICLES = `
    precision mediump float;
    varying float vAlpha;
    varying float vMode;
    void main() {
      vec2 pc = gl_PointCoord - 0.5;
      float a; vec3 col;
      if (vMode < 0.5) {                       // sparkle: soft dot + cross
        float d = length(pc) * 2.0;
        float cross = max(0.0, 1.0 - abs(pc.x) * 14.0)
                    + max(0.0, 1.0 - abs(pc.y) * 14.0);
        a = (smoothstep(1.0, 0.0, d) * 0.7 + cross * 0.35) * vAlpha;
        col = vec3(1.0, 0.80, 0.92);
      } else if (vMode < 1.5) {                // rain streak
        float line = smoothstep(0.09, 0.0, abs(pc.x + pc.y * 0.18));
        a = line * smoothstep(0.5, 0.1, abs(pc.y)) * vAlpha;
        col = vec3(0.75, 0.84, 1.0);
      } else if (vMode < 2.5) {                // firefly glow
        float d = length(pc) * 2.0;
        a = pow(smoothstep(1.0, 0.0, d), 2.0) * vAlpha;
        col = vec3(1.0, 0.84, 0.58);
      } else {                                 // steam puff
        float d = length(pc) * 2.0;
        a = smoothstep(1.0, 0.0, d) * vAlpha;
        col = vec3(1.0, 0.96, 0.93);
      }
      if (a < 0.004) discard;
      gl_FragColor = vec4(col, a);
    }`;

  /* ---------------- runtime state ---------------- */

  const S = {
    inited: false, running: false, failed: false, failReason: null,
    container: null, canvas: null, gl: null,
    opts: {},
    sceneId: 'cheeks', pendingSceneId: null,
    texA: null, texB: null, aspectA: 16 / 9, aspectB: 16 / 9,
    mix: 1, mixStart: 0, // mix animates 0->1 over crossfadeMs
    qualityName: 'high', quality: qualityPreset('high', 1),
    fpsCap: 60, raf: 0, lastRenderMs: 0, startMs: 0,
    frameMsAvg: 16.7, autoQuality: true, autoSteppedDown: false,
    cursor: { x: 0.5, y: 0.5 }, cursorSeen: false,
    parallax: { x: 0, y: 0 }, press: 0, pressTarget: 0,
    weather: null, music: { bass: 0, energy: 0 }, musicAt: 0,
    face: null, reducedMotion: false, basePath: null,
    listenersBound: false, programs: null, buffers: null,
    fpsFrames: 0, fpsWindowStart: 0, fps: 0,
  };

  function emit(name, detail) {
    try { window.dispatchEvent(new CustomEvent('mocha:' + name, { detail })); }
    catch (_) {}
  }

  function fail(reason) {
    if (S.failed) return;
    S.failed = true; S.failReason = reason; S.running = false;
    if (S.raf) cancelAnimationFrame(S.raf);
    S.raf = 0;
    if (S.canvas) S.canvas.classList.add('mwgl-failed');
    if (S.container) S.container.classList.add('mwgl-fallback');
    // The v3/v4 layers underneath are untouched and simply show again.
    emit('wallpaper-fallback', { reason });
    if (typeof S.opts.onFallback === 'function') {
      try { S.opts.onFallback(reason); } catch (_) {}
    }
  }

  function compile(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error('shader compile: ' + log);
    }
    return sh;
  }
  function program(gl, vs, fs) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('program link: ' + gl.getProgramInfoLog(p));
    }
    const uniforms = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      uniforms[info.name] = gl.getUniformLocation(p, info.name);
    }
    return { prog: p, uniforms };
  }

  function makeTexture(gl, img) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // NPOT stills (1920x1080-ish webp): clamp + linear, no mipmaps.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    return tex;
  }

  function sceneUrl(scene) {
    if (typeof scene === 'string') {
      const art = SCENE_ART[scene];
      return art ? S.basePath + art.file : null;
    }
    if (scene && scene.url) return scene.url;
    if (scene && scene.file) return S.basePath + scene.file;
    if (scene && scene.id) return sceneUrl(scene.id);
    return null;
  }

  function loadScene(scene, isFirst) {
    const id = typeof scene === 'string' ? scene : (scene && scene.id) || S.sceneId;
    const url = sceneUrl(scene);
    if (!url) return;
    S.pendingSceneId = id;
    const img = new Image();
    img.onload = () => {
      if (!S.gl || S.failed) return;
      try {
        const tex = makeTexture(S.gl, img);
        const aspect = img.naturalWidth / Math.max(1, img.naturalHeight);
        if (isFirst || !S.texA) {
          S.texA = tex; S.aspectA = aspect; S.mix = 1;
          S.sceneId = id;
          if (S.canvas) S.canvas.classList.add('mwgl-on');
        } else {
          // Current B (or A if settled) becomes outgoing A.
          if (S.texB && S.mix >= 1) {
            if (S.texA) S.gl.deleteTexture(S.texA);
            S.texA = S.texB; S.aspectA = S.aspectB;
          }
          S.texB = tex; S.aspectB = aspect;
          S.mix = 0; S.mixStart = performance.now();
          S.sceneId = id;
        }
        S.pendingSceneId = null;
        if (S.reducedMotion) renderFrame(performance.now(), true);
      } catch (err) { fail('texture: ' + err.message); }
    };
    img.onerror = () => {
      // A missing still must not kill a working wallpaper; only the
      // very first scene failing means full fallback.
      if (isFirst || !S.texA) fail('scene texture failed: ' + url);
      S.pendingSceneId = null;
    };
    img.src = url;
  }

  function resize() {
    if (!S.canvas || !S.container) return;
    const rect = S.container.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width * S.quality.dpr));
    const h = Math.max(1, Math.round(rect.height * S.quality.dpr));
    if (S.canvas.width !== w || S.canvas.height !== h) {
      S.canvas.width = w; S.canvas.height = h;
      if (S.gl) S.gl.viewport(0, 0, w, h);
    }
  }

  function renderFrame(nowMs, force) {
    const gl = S.gl;
    if (!gl || S.failed || !S.texA) return;
    resize();
    const tSec = (nowMs - S.startMs) / 1000;
    const dt = clamp((nowMs - (S.lastRenderMs || nowMs)) / 1000, 0, 0.1);
    S.lastRenderMs = nowMs;

    // Crossfade progress.
    if (S.mix < 1) {
      S.mix = clamp((nowMs - S.mixStart) / (S.opts.crossfadeMs || 2400), 0, 1);
    }

    // Parallax: mouse target (mirrors ambient.js -22/-14px feel,
    // normalized) + slow Lissajous drift for burn-in / aliveness.
    const driftX = Math.sin(nowMs / 47000) * 0.18;
    const driftY = Math.cos(nowMs / 59000) * 0.14;
    let tx = driftX, ty = driftY;
    if (S.cursorSeen && S.opts.parallax !== false) {
      tx += (S.cursor.x - 0.5) * -0.9;
      ty += (S.cursor.y - 0.5) * -0.6;
    }
    // Face head pose nudges parallax too (she follows your head).
    if (S.face && S.face.present) {
      tx += clamp(S.face.yaw || 0, -1, 1) * 0.35;
      ty += clamp(S.face.pitch || 0, -1, 1) * 0.22;
    }
    const tau = S.reducedMotion ? 0.001 : 0.45;
    S.parallax.x = expSmooth(S.parallax.x, S.reducedMotion ? 0 : tx, dt || 0.016, tau);
    S.parallax.y = expSmooth(S.parallax.y, S.reducedMotion ? 0 : ty, dt || 0.016, tau);

    const lean = S.face && S.face.present ? (S.face.lean || 0) : 0;
    S.pressTarget = pressStrength(
      S.cursorSeen ? S.cursor : null, lean, S.sceneId === 'cheeks');
    S.press = expSmooth(S.press, S.pressTarget, dt || 0.016, 0.28);

    // Music decays to silence if energy events stop arriving.
    const musicFresh = nowMs - S.musicAt < 1500;
    const music = musicFresh ? S.music : { bass: 0, energy: 0 };
    const now = new Date();
    const light = computeLighting(
      now.getHours() + now.getMinutes() / 60, S.weather, music);

    const viewAspect = S.canvas.width / Math.max(1, S.canvas.height);
    const { prog, uniforms: u } = S.programs.scene;
    gl.disable(gl.BLEND);
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, S.buffers.quad);
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, S.texA);
    gl.uniform1i(u.uTexA, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, S.texB || S.texA);
    gl.uniform1i(u.uTexB, 1);
    gl.uniform1f(u.uMix, S.texB ? S.mix : 0);
    gl.uniform2fv(u.uCoverA, coverScale(viewAspect, S.aspectA));
    gl.uniform2fv(u.uCoverB, coverScale(viewAspect, S.aspectB));
    gl.uniform2f(u.uParallax, S.parallax.x, -S.parallax.y);
    gl.uniform1f(u.uTime, S.reducedMotion ? 0 : tSec);
    gl.uniform1f(u.uDim, light.dim);
    gl.uniform1f(u.uWarm, light.warm);
    gl.uniform3fv(u.uTint, light.tint);
    gl.uniform1f(u.uDesat, light.desat);
    gl.uniform1f(u.uMusicGlow, light.musicGlow);
    gl.uniform1f(u.uMusicPulse, light.musicPulse);
    // Cursor y: DOM is y-down, vUv is y-up (texture flipped on upload).
    gl.uniform2f(u.uCursor, S.cursor.x, 1 - S.cursor.y);
    gl.uniform1f(u.uPress, S.press);
    gl.uniform1f(u.uGrain, S.quality.grain);
    gl.uniform2f(u.uResolution, S.canvas.width, S.canvas.height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disableVertexAttribArray(aPos);

    // Particles.
    if (S.opts.particles !== false && !S.reducedMotion) {
      const mode = particleModeFor(S.sceneId, S.weather);
      const pp = S.programs.particles;
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(pp.prog);
      gl.bindBuffer(gl.ARRAY_BUFFER, S.buffers.seeds);
      const aSeed = gl.getAttribLocation(pp.prog, 'aSeed');
      gl.enableVertexAttribArray(aSeed);
      gl.vertexAttribPointer(aSeed, 4, gl.FLOAT, false, 0, 0);
      gl.uniform1f(pp.uniforms.uTime, tSec);
      gl.uniform1f(pp.uniforms.uMode, PARTICLE_MODE_ID[mode]);
      gl.uniform1f(pp.uniforms.uPixelRatio, S.quality.dpr);
      const intensity = mode === 'rain'
        ? clamp(0.45 + light.weatherIntensity * 0.75, 0.45, 1.2)
        : 1;
      gl.uniform1f(pp.uniforms.uIntensity, intensity);
      gl.drawArrays(gl.POINTS, 0,
        Math.min(S.quality.particles, S.buffers.seedCount));
      gl.disableVertexAttribArray(aSeed);
      gl.disable(gl.BLEND);
    }

    // FPS bookkeeping + one-way auto quality step-down.
    S.fpsFrames++;
    if (nowMs - S.fpsWindowStart >= 1000) {
      S.fps = S.fpsFrames * 1000 / Math.max(1, nowMs - S.fpsWindowStart);
      S.fpsFrames = 0; S.fpsWindowStart = nowMs;
      if (S.autoQuality && !S.autoSteppedDown && S.fpsCap >= 60
          && S.fps < S.fpsCap * 0.72 && nowMs - S.startMs > 6000) {
        const order = ['low', 'medium', 'high'];
        const i = order.indexOf(S.qualityName);
        if (i > 0) {
          S.autoSteppedDown = true;
          setQuality(order[i - 1]);
          emit('wallpaper-quality', { quality: S.qualityName, auto: true });
        }
      }
    }
    void force;
  }

  function loop(nowMs) {
    if (!S.running || S.failed) return;
    S.raf = requestAnimationFrame(loop);
    if (document.hidden) return;
    if (!shouldRender(S.lastRenderMs, nowMs, S.fpsCap)) return;
    renderFrame(nowMs);
  }

  function start() {
    if (S.failed || !S.inited) return getState();
    if (S.reducedMotion) { renderFrame(performance.now(), true); return getState(); }
    if (!S.running) {
      S.running = true;
      S.lastRenderMs = 0;
      S.raf = requestAnimationFrame(loop);
    }
    return getState();
  }
  function stop() {
    S.running = false;
    if (S.raf) cancelAnimationFrame(S.raf);
    S.raf = 0;
    return getState();
  }

  function setQuality(name) {
    if (!QUALITY[name]) return getState();
    S.qualityName = name;
    S.quality = qualityPreset(name, window.devicePixelRatio || 1);
    resize();
    return getState();
  }
  function setFpsCap(fps) {
    S.fpsCap = clamp(Math.round(fps) || 60, 12, 240);
    return getState();
  }

  function bindListeners() {
    if (S.listenersBound) return;
    S.listenersBound = true;
    window.addEventListener('mousemove', (e) => {
      S.cursor.x = clamp(e.clientX / Math.max(1, window.innerWidth), 0, 1);
      S.cursor.y = clamp(e.clientY / Math.max(1, window.innerHeight), 0, 1);
      S.cursorSeen = true;
    }, { passive: true });
    window.addEventListener('resize', () => {
      resize();
      if (S.reducedMotion) renderFrame(performance.now(), true);
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) S.lastRenderMs = 0; // no dt jump on return
    });
    // Weather + music + face arrive as the same CustomEvents the rest
    // of v4 already speaks; polling getContext() once covers boot order.
    window.addEventListener('mocha:weather', (e) => { S.weather = e.detail; });
    window.addEventListener('mocha:energy', (e) => {
      if (e.detail) {
        S.music = { bass: e.detail.bass || 0, energy: e.detail.energy || 0 };
        S.musicAt = performance.now();
      }
    });
    window.addEventListener('mocha:face', (e) => { S.face = e.detail; });
    if (window.MochaWeather && window.MochaWeather.getContext) {
      try { S.weather = window.MochaWeather.getContext(); } catch (_) {}
    }
  }

  function init(container, opts) {
    S.opts = opts || {};
    if (!container) { fail('no container'); return getState(); }
    S.container = container;
    S.basePath = S.opts.basePath
      || (location.pathname.includes('/renderer/')
        ? '../assets/ambient/' : 'assets/ambient/');
    S.fpsCap = clamp(Math.round(S.opts.fpsCap) || 60, 12, 240);
    S.autoQuality = S.opts.autoQuality !== false;
    S.qualityName = QUALITY[S.opts.quality] ? S.opts.quality : 'high';
    S.quality = qualityPreset(S.qualityName, window.devicePixelRatio || 1);
    const mq = window.matchMedia
      && window.matchMedia('(prefers-reduced-motion: reduce)');
    S.reducedMotion = !!(mq && mq.matches) || S.opts.reducedMotion === true;

    if (!S.canvas) {
      S.canvas = document.createElement('canvas');
      S.canvas.className = 'mwgl-canvas';
      S.canvas.setAttribute('aria-hidden', 'true');
      container.appendChild(S.canvas);
      S.canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        fail('webgl context lost');
      });
    }

    try {
      S.gl = S.canvas.getContext('webgl', {
        alpha: false, antialias: false, depth: false, stencil: false,
        powerPreference: 'high-performance', preserveDrawingBuffer: false,
      }) || S.canvas.getContext('experimental-webgl');
    } catch (_) { S.gl = null; }
    if (!S.gl) { fail('webgl unavailable'); return getState(); }

    try {
      const gl = S.gl;
      S.programs = {
        scene: program(gl, VERT_QUAD, FRAG_SCENE),
        particles: program(gl, VERT_PARTICLES, FRAG_PARTICLES),
      };
      const quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.bufferData(gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const maxParticles = QUALITY.high.particles;
      const seeds = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, seeds);
      gl.bufferData(gl.ARRAY_BUFFER, seedParticles(maxParticles),
        gl.STATIC_DRAW);
      S.buffers = { quad, seeds, seedCount: maxParticles };
    } catch (err) {
      fail(err.message);
      return getState();
    }

    S.inited = true;
    S.startMs = performance.now();
    S.fpsWindowStart = S.startMs;
    bindListeners();
    resize();
    loadScene(S.opts.scene || 'cheeks', true);
    if (S.opts.enabled !== false) start();
    return getState();
  }

  function getState() {
    return {
      inited: S.inited, running: S.running, failed: S.failed,
      failReason: S.failReason, sceneId: S.sceneId,
      quality: S.qualityName, fpsCap: S.fpsCap, fps: Math.round(S.fps),
      press: Math.round(S.press * 100) / 100,
      particleMode: particleModeFor(S.sceneId, S.weather),
      reducedMotion: S.reducedMotion,
    };
  }

  function destroy() {
    stop();
    if (S.gl) {
      if (S.texA) S.gl.deleteTexture(S.texA);
      if (S.texB) S.gl.deleteTexture(S.texB);
      const lose = S.gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    }
    if (S.canvas && S.canvas.parentNode) S.canvas.remove();
    S.canvas = null; S.gl = null; S.texA = S.texB = null;
    S.inited = false; S.failed = false; S.failReason = null;
  }

  const api = {
    version: '1.0.0',
    init, start, stop, destroy, getState, setQuality, setFpsCap,
    setScene: (scene) => { if (!S.failed) loadScene(scene, false); return getState(); },
    setWeather: (ctx) => { S.weather = ctx; return getState(); },
    setMusic: (m) => {
      S.music = { bass: (m && m.bass) || 0, energy: (m && m.energy) || 0 };
      S.musicAt = performance.now();
      return getState();
    },
    setCursor: (x, y) => {
      S.cursor = { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
      S.cursorSeen = true;
      return getState();
    },
    setFace: (face) => { S.face = face; return getState(); },
    setEnabled: (on) => (on ? start() : stop()),
    setParticles: (on) => { S.opts.particles = !!on; return getState(); },
    isSupported: () => {
      try {
        const c = document.createElement('canvas');
        return !!(c.getContext('webgl') || c.getContext('experimental-webgl'));
      } catch (_) { return false; }
    },
    _pure: {
      clamp, lerp, smoothstep, expSmooth, mulberry32, SCENE_ART,
      particleModeFor, computeLighting, coverScale, pressStrength,
      shouldRender, qualityPreset, particleAt, seedParticles,
    },
  };

  if (typeof window !== 'undefined') window.MochaWallpaperGL = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api._pure;
  }
})();
