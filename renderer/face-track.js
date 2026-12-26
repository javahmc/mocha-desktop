'use strict';
/*
 * Mocha Desktop v5 — face tracking (renderer/face-track.js)
 * ==========================================================
 * window.MochaFace: webcam head-pose / expression tracking so ambient
 * Mocha can follow Coffee's head, mirror a smile, blink back, and
 * press her cheeks harder against the glass when he leans in.
 *
 * PRIVACY — read this first (same contract as music.js):
 *   - DEFAULT OFF. init() never opens the camera. Only an explicit
 *     setEnabled(true) / toggle click does, every session. The
 *     coordinator must NOT auto-restore it on boot (see integration
 *     doc) — Coffee turns it on, Coffee sees it on.
 *   - While the camera is on, a pulsing indicator pill is pinned to
 *     the window ("Camera on — local only"). It cannot be hidden by
 *     config; if the CSS file is missing, inline styles still show it.
 *   - Frames are processed in this renderer only, by MediaPipe Face
 *     Landmarker (WASM/GPU). No frame, landmark, or blendshape is
 *     stored, logged, or transmitted anywhere. The <video> element is
 *     never displayed (unless opts.preview, for debugging) and is
 *     removed on stop. Tracks are stopped on toggle-off, pagehide,
 *     and destroy() — the Windows camera light goes out.
 *   - Only derived scalars leave this module: yaw/pitch/roll, smile,
 *     blink, lean, face center/scale. Those go to local CustomEvents.
 *
 * Model route (CDN-free first):
 *   1. Bundled: assets/mediapipe/{vision_bundle.mjs, wasm/, 
 *      face_landmarker.task} shipped with the app (~14 MB SIMD-only;
 *      ambient assets are already ~103 MB, so this is rounding error).
 *   2. First-run download: if the bundle is absent, ask the main
 *      process via window.mocha.faceModelEnsure(onProgress) to fetch
 *      the same files into %APPDATA%\MochaDesktop\models\mediapipe\
 *      (SHA-256 verified, atomic rename — snippet in integration doc)
 *      and return file:// URLs. Progress is surfaced on the toggle.
 *   3. Neither available: a clear setup error state. This module
 *      NEVER silently falls back to a CDN — opts.allowCdn exists for
 *      dev only and defaults false.
 *
 * Public API: window.MochaFace
 *   init(opts)             wire hooks; does NOT start the camera
 *   setEnabled(bool)       explicit toggle; returns Promise<state>
 *   toggle()               flip; returns Promise<state>
 *   mountToggle(el)        render the built-in toggle button into el
 *   bindAmbient(opts)      {wallpaper, stageEl} expression mirroring
 *   onFace(fn)             subscribe to state; returns unsubscribe
 *   getState()             snapshot (below)
 *   destroy()              camera off, DOM removed, listeners cleared
 *
 * State: { enabled, running, loading, present, yaw, pitch, roll,
 *   smile, blink, browRaise, jawOpen, center:{x,y}, scale, lean,
 *   leanIn, lookingAtScreen, modelSource, error, updatedAt }
 *   yaw/pitch/roll are normalized -1..1 (signs: yaw>0 = Coffee turned
 *   toward screen-right from Mocha's point of view, pitch>0 = looking
 *   down, roll>0 = head tilted to his left). lean is 0..1 relative to
 *   a self-calibrating baseline face size; leanIn is the hysteretic
 *   boolean event state.
 *
 * Events (CustomEvent on window):
 *   mocha:face            every inference (~30 Hz) with full state
 *   mocha:face-found / mocha:face-lost
 *   mocha:face-lean       {leanIn, lean} on threshold crossings
 *   mocha:face-smile      {smile} when a smile starts
 *   mocha:face-blink      {blink} on close->open
 *   mocha:face-state      enable/disable/loading/error transitions
 *   mocha:face-error      {error, message}
 *
 * Pure math exported for headless tests (module.exports in Node).
 */
(function () {
  /* ---------------- pure math (headless-testable) ---------------- */

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const expSmooth = (cur, target, dtSec, tau) =>
    lerp(cur, target, 1 - Math.exp(-Math.max(0, dtSec) / Math.max(1e-4, tau)));

  // MediaPipe blendshapes arrive as [{categoryName, score}, ...].
  function blendshapeMap(categories) {
    const m = {};
    if (Array.isArray(categories)) {
      for (const c of categories) {
        if (c && c.categoryName) m[c.categoryName] = clamp(c.score || 0, 0, 1);
      }
    }
    return m;
  }
  function expressionFromBlendshapes(m) {
    const avg = (a, b) => ((m[a] || 0) + (m[b] || 0)) / 2;
    return {
      smile: clamp(avg('mouthSmileLeft', 'mouthSmileRight') * 1.15, 0, 1),
      blink: clamp(avg('eyeBlinkLeft', 'eyeBlinkRight'), 0, 1),
      browRaise: clamp(Math.max(m.browInnerUp || 0,
        avg('browOuterUpLeft', 'browOuterUpRight')), 0, 1),
      jawOpen: clamp(m.jawOpen || 0, 0, 1),
      cheekSquint: clamp(avg('cheekSquintLeft', 'cheekSquintRight'), 0, 1),
    };
  }

  /*
   * Head pose from MediaPipe's facial transformation matrix (4x4,
   * column-major Float32Array(16) or {data:[...]}). Returns normalized
   * yaw/pitch/roll in -1..1 (full scale ~= 45 degrees). Returns null
   * for a missing/degenerate matrix so callers can fall back to
   * landmark geometry.
   */
  function poseFromMatrix(mat) {
    const d = mat && (mat.data || mat);
    if (!d || d.length < 16) return null;
    // Rotation columns: right = d[0..2], up = d[4..6], back = d[8..10].
    const rx = d[0], ry = d[1], rz = d[2];
    const ux = d[4], uy = d[5], uz = d[6];
    const bx = d[8], by = d[9], bz = d[10];
    if (![rx, ry, rz, ux, uy, uz, bx, by, bz].every(Number.isFinite)) return null;
    const norm = Math.sqrt(bx * bx + by * by + bz * bz);
    if (norm < 1e-6) return null;
    // Forward (face direction) = -back. Yaw around Y, pitch around X.
    const fx = -bx / norm, fy = -by / norm, fz = -bz / norm;
    // Signs chosen to agree with analyzeLandmarks() and the documented
    // convention (yaw>0 = turned toward screen-right from Coffee's
    // POV). The camera mirrors him, so raw camera-space yaw/roll are
    // negated. If a given webcam/MediaPipe build disagrees on device,
    // flip via opts.signs instead of editing math.
    const yawRad = -Math.atan2(fx, -fz + 1e-9);
    const pitchRad = Math.asin(clamp(-fy, -1, 1));
    const rollRad = -Math.atan2(ry, uy);
    void rx; void rz; void ux; void uz;
    const FULL = Math.PI / 4; // 45 degrees = full deflection
    return {
      yaw: clamp(yawRad / FULL, -1, 1),
      pitch: clamp(pitchRad / FULL, -1, 1),
      roll: clamp(rollRad / FULL, -1, 1),
    };
  }

  /*
   * Landmark-geometry fallback pose + bbox. Landmarks are normalized
   * 0..1 image coords. Indices (FaceMesh 478): nose tip 1, left eye
   * outer 33, right eye outer 263, forehead 10, chin 152, cheeks
   * 234/454. Yaw from nose offset between the eyes; pitch from nose
   * position between forehead and chin.
   */
  function analyzeLandmarks(lm) {
    if (!Array.isArray(lm) || lm.length < 468) return null;
    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    for (const p of lm) {
      if (!p) continue;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const nose = lm[1], eyeL = lm[33], eyeR = lm[263];
    const fore = lm[10], chin = lm[152];
    const eyeMidX = (eyeL.x + eyeR.x) / 2;
    const eyeSpan = Math.max(1e-4, Math.abs(eyeR.x - eyeL.x));
    // Camera image is mirrored from Coffee's perspective; flip so
    // yaw>0 means "turned toward screen-right" for the wallpaper.
    const yaw = clamp(((nose.x - eyeMidX) / eyeSpan) * -1.6, -1, 1);
    const faceH = Math.max(1e-4, chin.y - fore.y);
    const pitch = clamp((((nose.y - fore.y) / faceH) - 0.52) * 2.4, -1, 1);
    const roll = clamp(Math.atan2(eyeR.y - eyeL.y, eyeR.x - eyeL.x)
      / (Math.PI / 4), -1, 1);
    return {
      yaw, pitch, roll,
      center: { x: (minX + maxX) / 2, y: (minY + maxY) / 2 },
      scale: clamp(maxX - minX, 0, 1),       // bbox width fraction
      bbox: { minX, minY, maxX, maxY },
    };
  }

  /*
   * Lean-in from face scale vs a slowly adapting baseline (where
   * Coffee normally sits). Baseline adapts only while not leaning, so
   * holding a lean doesn't teach it away. Pure-ish: state in/out.
   */
  function leanStep(state, scale, dtSec) {
    const s = state || { baseline: null, lean: 0, leanIn: false };
    if (s.baseline == null && scale > 0.02) s.baseline = scale;
    if (!s.baseline) return { baseline: null, lean: 0, leanIn: false, changed: false };
    const ratio = scale / s.baseline;         // 1 = normal distance
    const rawLean = clamp((ratio - 1.12) / 0.45, 0, 1);
    const lean = expSmooth(s.lean, rawLean, dtSec, 0.22);
    let leanIn = s.leanIn;
    if (!leanIn && lean > 0.45) leanIn = true;
    if (leanIn && lean < 0.22) leanIn = false;
    let baseline = s.baseline;
    if (!leanIn && rawLean < 0.1 && scale > 0.02) {
      baseline = expSmooth(s.baseline, scale, dtSec, 12); // very slow
    }
    return { baseline, lean, leanIn, changed: leanIn !== s.leanIn };
  }

  // Hysteretic threshold events for smile / blink.
  function thresholdStep(wasActive, value, onAt, offAt) {
    if (!wasActive && value >= onAt) return { active: true, fired: 'start' };
    if (wasActive && value <= offAt) return { active: false, fired: 'end' };
    return { active: wasActive, fired: null };
  }

  // One smoothing pass over a raw sample. dt in seconds.
  function smoothSample(prev, raw, dtSec) {
    if (!prev) return { ...raw };
    const pose = 0.09, expr = 0.07; // taus: pose steadier than smile
    return {
      yaw: expSmooth(prev.yaw, raw.yaw, dtSec, pose),
      pitch: expSmooth(prev.pitch, raw.pitch, dtSec, pose),
      roll: expSmooth(prev.roll, raw.roll, dtSec, pose),
      smile: expSmooth(prev.smile, raw.smile, dtSec, expr),
      blink: raw.blink, // blinks are fast; smoothing eats them
      browRaise: expSmooth(prev.browRaise, raw.browRaise, dtSec, expr),
      jawOpen: expSmooth(prev.jawOpen, raw.jawOpen, dtSec, expr),
      center: {
        x: expSmooth(prev.center.x, raw.center.x, dtSec, pose),
        y: expSmooth(prev.center.y, raw.center.y, dtSec, pose),
      },
      scale: expSmooth(prev.scale, raw.scale, dtSec, 0.15),
    };
  }

  const MODEL_FILES = {
    bundle: 'vision_bundle.mjs',
    wasmDir: 'wasm',
    model: 'face_landmarker.task',
    // face_landmarker float16 v1, 3,758,596 bytes. The main-process
    // downloader verifies this hash before first use (integration doc).
    modelSha256: '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff',
    modelBytes: 3758596,
    approxDownloadMB: 14, // SIMD wasm (~9.8) + bundle + model (3.76)
  };

  /* ---------------- runtime ---------------- */

  const S = {
    opts: {}, inited: false,
    enabled: false, running: false, loading: false,
    stream: null, video: null, landmarker: null,
    raf: 0, lastInferMs: 0, lastVideoTime: -1,
    sample: null, leanState: null,
    present: false, presentSince: 0, lostSince: 0,
    smileActive: false, blinkActive: false,
    modelSource: null, error: null, progress: null,
    indicator: null, toggleEls: [], listeners: new Set(),
    ambient: null, startToken: 0,
  };

  function emit(name, detail) {
    try { window.dispatchEvent(new CustomEvent('mocha:' + name, { detail })); }
    catch (_) {}
    if (name === 'face') {
      for (const fn of S.listeners) { try { fn(detail); } catch (_) {} }
    }
  }

  function getState() {
    const s = S.sample;
    return {
      enabled: S.enabled, running: S.running, loading: S.loading,
      present: S.present,
      yaw: s ? s.yaw : 0, pitch: s ? s.pitch : 0, roll: s ? s.roll : 0,
      smile: s ? s.smile : 0, blink: s ? s.blink : 0,
      browRaise: s ? s.browRaise : 0, jawOpen: s ? s.jawOpen : 0,
      center: s ? { ...s.center } : { x: 0.5, y: 0.5 },
      scale: s ? s.scale : 0,
      lean: S.leanState ? S.leanState.lean : 0,
      leanIn: !!(S.leanState && S.leanState.leanIn),
      lookingAtScreen: !!(S.present && s
        && Math.abs(s.yaw) < 0.45 && Math.abs(s.pitch) < 0.5),
      modelSource: S.modelSource, error: S.error,
      progress: S.progress, updatedAt: S.lastInferMs || null,
    };
  }

  function publishState() {
    emit('face-state', getState());
    renderToggles();
    renderIndicator();
  }

  /* ---- indicator + toggle UI ---- */

  function ensureIndicator() {
    if (S.indicator) return S.indicator;
    const el = document.createElement('div');
    el.className = 'mface-indicator';
    el.setAttribute('role', 'status');
    // Inline fallback positioning: the indicator must show even if
    // wallpaper-gl.css was not loaded in this window.
    el.style.cssText = 'position:fixed;top:14px;left:14px;z-index:9999;'
      + 'display:none;align-items:center;gap:8px;padding:6px 12px;'
      + 'border-radius:999px;font:600 12.5px "Segoe UI",system-ui,sans-serif;'
      + 'color:#fff5fa;background:rgba(46,10,34,.78);'
      + 'border:1px solid rgba(255,170,210,.5);pointer-events:none;';
    el.innerHTML = '<span class="mface-dot" style="width:9px;height:9px;'
      + 'border-radius:50%;background:#ff4d6d;display:inline-block"></span>'
      + '<span class="mface-label">Camera on — local only</span>';
    document.body.appendChild(el);
    S.indicator = el;
    return el;
  }

  function renderIndicator() {
    const el = ensureIndicator();
    const on = S.enabled && (S.running || S.loading);
    el.style.display = on ? 'flex' : 'none';
    el.hidden = !on;
    el.classList.toggle('mface-searching', on && !S.present);
    const label = el.querySelector('.mface-label');
    if (label) {
      label.textContent = S.loading
        ? (S.progress && S.progress.label) || 'Starting camera…'
        : S.present ? 'Camera on — local only' : 'Camera on — looking for you…';
    }
  }

  function renderToggles() {
    for (const btn of S.toggleEls) {
      btn.setAttribute('aria-pressed', S.enabled ? 'true' : 'false');
      btn.disabled = S.loading;
      const label = btn.querySelector('.mface-toggle-label');
      if (label) {
        label.textContent = S.loading
          ? ((S.progress && S.progress.label) || 'Loading face model…')
          : S.enabled ? 'Face tracking on' : 'Face tracking off';
      }
    }
  }

  function mountToggle(el) {
    if (!el) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mface-toggle';
    btn.setAttribute('aria-pressed', 'false');
    btn.title = 'Webcam head/expression tracking. Local only, nothing '
      + 'stored or sent. Off by default.';
    btn.innerHTML = '<span class="mface-toggle-label">Face tracking off</span>';
    btn.addEventListener('click', () => { toggle(); });
    el.appendChild(btn);
    S.toggleEls.push(btn);
    renderToggles();
    return btn;
  }

  /* ---- model loading (bundled -> APPDATA download -> error) ---- */

  function bundledUrls() {
    const base = S.opts.modelBasePath
      || (location.pathname.includes('/renderer/')
        ? '../assets/mediapipe/' : 'assets/mediapipe/');
    return {
      bundleUrl: base + MODEL_FILES.bundle,
      wasmPath: base + MODEL_FILES.wasmDir,
      modelPath: base + MODEL_FILES.model,
      source: 'bundled',
    };
  }

  async function resolveModelUrls() {
    if (S.opts.bundleUrl && S.opts.wasmPath && S.opts.modelPath) {
      return { bundleUrl: S.opts.bundleUrl, wasmPath: S.opts.wasmPath,
               modelPath: S.opts.modelPath, source: 'custom' };
    }
    // Probe the bundled route with a HEAD-ish fetch. file:// fetch in
    // Electron may reject even for existing files depending on web
    // security settings, so a failed probe is NOT proof of absence:
    // we still try the dynamic import, and only fall through to the
    // downloader if the import itself fails.
    return bundledUrls();
  }

  async function importLandmarker(urls) {
    // Dynamic import of the ESM bundle. In Electron file:// pages this
    // needs the bundle shipped as a real file (asar-unpacked), which
    // the integration doc covers.
    const mod = await import(/* @vite-ignore */ urls.bundleUrl);
    const FilesetResolver = mod.FilesetResolver;
    const FaceLandmarker = mod.FaceLandmarker;
    if (!FilesetResolver || !FaceLandmarker) {
      throw new Error('vision bundle missing FilesetResolver/FaceLandmarker');
    }
    const fileset = await FilesetResolver.forVisionTasks(urls.wasmPath);
    const make = (delegate) => FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: urls.modelPath, delegate },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    });
    try {
      return await make('GPU');   // RTX 3080: GPU delegate first
    } catch (_) {
      return make('CPU');          // still plenty for one face at 30 Hz
    }
  }

  async function loadLandmarker() {
    if (S.landmarker) return S.landmarker;
    const bundled = await resolveModelUrls();
    try {
      S.landmarker = await importLandmarker(bundled);
      S.modelSource = bundled.source;
      return S.landmarker;
    } catch (bundledErr) {
      // First-run download via main process (renderer cannot write to
      // %APPDATA%). Bridge contract in the integration doc.
      const bridge = window.mocha && window.mocha.faceModelEnsure;
      if (typeof bridge === 'function') {
        S.progress = { label: 'Downloading face model (~14 MB, one time)…', pct: 0 };
        publishState();
        const urls = await bridge((p) => {
          S.progress = {
            label: 'Downloading face model… '
              + Math.round((p && p.pct) || 0) + '%',
            pct: (p && p.pct) || 0,
          };
          renderToggles(); renderIndicator();
        });
        if (!urls || !urls.bundleUrl) {
          throw new Error('face model download did not return file URLs');
        }
        S.landmarker = await importLandmarker(urls);
        S.modelSource = 'downloaded';
        S.progress = null;
        return S.landmarker;
      }
      if (S.opts.allowCdn === true) {
        // Dev-only escape hatch, never the shipped default.
        const v = S.opts.cdnVersion || '0.10.14';
        S.landmarker = await importLandmarker({
          bundleUrl: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@'
            + v + '/vision_bundle.mjs',
          wasmPath: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@'
            + v + '/wasm',
          modelPath: 'https://storage.googleapis.com/mediapipe-models/'
            + 'face_landmarker/face_landmarker/float16/1/face_landmarker.task',
          source: 'cdn-dev',
        });
        S.modelSource = 'cdn-dev';
        return S.landmarker;
      }
      throw new Error('Face model not bundled and no downloader bridge. '
        + 'Ship assets/mediapipe/ or wire faceModelEnsure '
        + '(INTEGRATION-v5-wallpaper-face.md). Bundled load said: '
        + (bundledErr && bundledErr.message));
    }
  }

  /* ---- camera + inference loop ---- */

  function stopTracks() {
    if (S.stream) {
      for (const t of S.stream.getTracks()) { try { t.stop(); } catch (_) {} }
      S.stream = null;
    }
    if (S.video) {
      try { S.video.pause(); } catch (_) {}
      S.video.srcObject = null;
      if (!S.opts.preview && S.video.parentNode) S.video.remove();
      S.video = null;
    }
  }

  async function start() {
    const token = ++S.startToken;
    S.loading = true; S.error = null;
    publishState();
    try {
      const landmarker = await loadLandmarker();
      if (token !== S.startToken || !S.enabled) return getState();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('getUserMedia unavailable in this window');
      }
      S.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          width: { ideal: 640 }, height: { ideal: 480 },
          frameRate: { ideal: 30, max: 30 },
          facingMode: 'user',
        },
      });
      if (token !== S.startToken || !S.enabled) {
        stopTracks();
        return getState();
      }
      const video = document.createElement('video');
      video.muted = true; video.playsInline = true; video.autoplay = true;
      video.srcObject = S.stream;
      if (S.opts.preview) {
        video.className = 'mface-preview';
        video.style.cssText = 'position:fixed;right:14px;bottom:14px;'
          + 'width:192px;border-radius:12px;z-index:9998;'
          + 'transform:scaleX(-1);opacity:.9';
        document.body.appendChild(video);
      }
      S.video = video;
      await video.play();
      S.landmarker = landmarker;
      S.running = true; S.loading = false;
      S.lastInferMs = performance.now();
      publishState();
      loop();
    } catch (err) {
      stopTracks();
      S.running = false; S.loading = false;
      S.enabled = false;
      S.error = friendlyError(err);
      emit('face-error', { error: S.error, message: String(err && err.message || err) });
      publishState();
    }
    return getState();
  }

  function friendlyError(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError') {
      return 'Camera permission denied. Allow camera for Mocha Desktop '
        + 'in Windows Settings > Privacy > Camera, then toggle again.';
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      return 'No webcam found. Plug one in and toggle again.';
    }
    if (name === 'NotReadableError') {
      return 'Webcam is busy in another app. Close it there, then toggle again.';
    }
    return String((err && err.message) || err);
  }

  function stop() {
    S.startToken++;
    S.running = false; S.loading = false;
    if (S.raf) cancelAnimationFrame(S.raf);
    S.raf = 0;
    stopTracks();
    S.present = false; S.sample = null; S.leanState = null;
    S.smileActive = false; S.blinkActive = false;
    publishState();
    return getState();
  }

  function loop() {
    if (!S.running) return;
    S.raf = requestAnimationFrame(loop);
    if (document.hidden || !S.video || !S.landmarker) return;
    const now = performance.now();
    // ~30 Hz inference is plenty for head pose and halves GPU load.
    if (now - S.lastInferMs < 30) return;
    if (S.video.readyState < 2 || S.video.currentTime === S.lastVideoTime) return;
    S.lastVideoTime = S.video.currentTime;
    const dt = clamp((now - S.lastInferMs) / 1000, 0.001, 0.25);
    S.lastInferMs = now;
    let result = null;
    try {
      result = S.landmarker.detectForVideo(S.video, now);
    } catch (_) {
      return; // transient inference hiccup: skip frame, keep camera
    }
    handleResult(result, dt, now);
  }

  function handleResult(result, dt, now) {
    const landmarks = result && result.faceLandmarks
      && result.faceLandmarks[0];
    if (!landmarks) {
      if (S.present && now - S.lostSince > 600) {
        S.present = false;
        emit('face-lost', getState());
        renderIndicator();
      } else if (S.present && !S.lostSince) {
        S.lostSince = now;
      }
      if (!S.present) emit('face', getState());
      return;
    }
    S.lostSince = 0;
    const wasPresent = S.present;
    S.present = true;
    if (!wasPresent) {
      S.presentSince = now;
      S.leanState = null; // recalibrate baseline for this sitting
      emit('face-found', getState());
      renderIndicator();
    }

    const geo = analyzeLandmarks(landmarks);
    const matrix = result.facialTransformationMatrixes
      && result.facialTransformationMatrixes[0];
    const pose = poseFromMatrix(matrix) || geo;
    const blend = result.faceBlendshapes && result.faceBlendshapes[0]
      && result.faceBlendshapes[0].categories;
    const expr = expressionFromBlendshapes(blendshapeMap(blend));
    const signs = S.opts.signs || {};
    const raw = {
      yaw: pose.yaw * (signs.yaw === -1 ? -1 : 1),
      pitch: pose.pitch * (signs.pitch === -1 ? -1 : 1),
      roll: pose.roll * (signs.roll === -1 ? -1 : 1),
      smile: expr.smile, blink: expr.blink,
      browRaise: expr.browRaise, jawOpen: expr.jawOpen,
      center: geo.center, scale: geo.scale,
    };
    S.sample = smoothSample(S.sample, raw, dt);
    S.leanState = leanStep(S.leanState, S.sample.scale, dt);
    if (S.leanState.changed) {
      emit('face-lean', { leanIn: S.leanState.leanIn, lean: S.leanState.lean });
    }
    const smileStep = thresholdStep(S.smileActive, S.sample.smile, 0.45, 0.25);
    S.smileActive = smileStep.active;
    if (smileStep.fired === 'start') emit('face-smile', { smile: S.sample.smile });
    const blinkStep = thresholdStep(S.blinkActive, S.sample.blink, 0.55, 0.3);
    S.blinkActive = blinkStep.active;
    if (blinkStep.fired === 'end') emit('face-blink', { blink: S.sample.blink });

    const state = getState();
    emit('face', state);
    applyAmbient(state);
  }

  /* ---- ambient mirroring hooks ---- */

  function applyAmbient(state) {
    const a = S.ambient;
    if (!a) return;
    if (a.wallpaper && a.wallpaper.setFace) {
      try { a.wallpaper.setFace(state); } catch (_) {}
    }
    if (a.stageEl && a.stageEl.style) {
      a.stageEl.style.setProperty('--face-yaw', String(state.yaw));
      a.stageEl.style.setProperty('--face-pitch', String(state.pitch));
      a.stageEl.style.setProperty('--face-lean', String(state.lean));
      a.stageEl.style.setProperty('--face-smile', String(state.smile));
      a.stageEl.classList.toggle('mface-lean-in', state.leanIn);
      a.stageEl.classList.toggle('mface-smiling', state.smile > 0.45);
    }
    if (typeof a.onFace === 'function') {
      try { a.onFace(state); } catch (_) {}
    }
  }

  function bindAmbient(opts) {
    S.ambient = opts || null;
    return getState();
  }

  /* ---- public toggle ---- */

  async function setEnabled(on) {
    if (!!on === S.enabled && (S.running || S.loading || !on)) {
      return getState();
    }
    S.enabled = !!on;
    if (S.enabled) return start();
    return stop();
  }
  function toggle() { return setEnabled(!S.enabled); }

  function init(opts) {
    S.opts = opts || {};
    S.inited = true;
    ensureIndicator();
    renderIndicator();
    if (S.opts.toggleEl) mountToggle(S.opts.toggleEl);
    if (S.opts.ambient) bindAmbient(S.opts.ambient);
    // NOTE: opts.enabled is deliberately ignored. Camera start is an
    // explicit user action (setEnabled(true) from a toggle), never a
    // config restore. See privacy contract at the top of this file.
    window.addEventListener('pagehide', () => {
      if (S.enabled) { S.enabled = false; stop(); }
    });
    return getState();
  }

  function destroy() {
    S.enabled = false;
    stop();
    if (S.landmarker && S.landmarker.close) {
      try { S.landmarker.close(); } catch (_) {}
    }
    S.landmarker = null;
    if (S.indicator && S.indicator.parentNode) S.indicator.remove();
    S.indicator = null;
    for (const btn of S.toggleEls) if (btn.parentNode) btn.remove();
    S.toggleEls = [];
    S.listeners.clear();
    S.ambient = null;
  }

  const api = {
    version: '1.0.0',
    init, setEnabled, toggle, mountToggle, bindAmbient,
    onFace: (fn) => { S.listeners.add(fn); return () => S.listeners.delete(fn); },
    getState, destroy,
    MODEL_FILES,
    _pure: {
      clamp, lerp, expSmooth, blendshapeMap, expressionFromBlendshapes,
      poseFromMatrix, analyzeLandmarks, leanStep, thresholdStep,
      smoothSample, MODEL_FILES,
    },
  };

  if (typeof window !== 'undefined') window.MochaFace = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api._pure;
  }
})();
