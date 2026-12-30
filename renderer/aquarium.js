'use strict';
/*
 * Mocha Aquarium — M1 stage controller (T4/T5/T7) + the approved
 * integration treatment as a WebGL grade pass (aquarium-grade.js,
 * M1 close-out — replaces the CSS approximation, deviation 5).
 * Alive update (Phase 2): the follow camera (aquarium-camera.js)
 * transforms #world — room + Mocha + hotspots as one locked unit —
 * and the room-life layer (aquarium-life.js) gives the room its
 * own light: TV glow, projector, LED shimmer, weather glass.
 * Boot order is deliberate:
 *   1. Exit is bound FIRST — Esc / center-click always work, even
 *      if state loading or rendering fails (T8 exit-on-failure).
 *   2. Room state loads BEFORE the first interactive frame (C2a);
 *      the stage stays hidden until init resolves (3s timeout ->
 *      defaults + degraded log; the room still opens).
 *   3. Presence + walking run off aquarium-model.js geometry;
 *      room-object state runs off aquarium-state.js (single writer).
 *   4. The character layer renders through the grade canvas when
 *      WebGL is available; otherwise the stage falls back to the
 *      M1 CSS-filter approximation and records the degradation in
 *      the render-health registry ('stage-grade', F2).
 */
const M = window.AquariumModel;
const stage = document.getElementById('stage');
const worldEl = document.getElementById('world');
const roomEl = document.getElementById('room');
const variantEl = document.getElementById('variant');
const glassEl = document.getElementById('glassFx');
const lifeCanvas = document.getElementById('lifeCanvas');
const tvGlowEl = document.getElementById('tvGlow');
const tvScreenEl = document.getElementById('tvScreen');
const ctlCamera = document.getElementById('ctlCamera');
const ctlLife = document.getElementById('ctlLife');
const ctlWide = document.getElementById('ctlWide');
const shadowParts = {
  cast: document.getElementById('shadowCast'),
  ao: document.getElementById('shadowAo'),
  contact: document.getElementById('shadowContact'),
};
const stillEl = document.getElementById('still');
const videos = [document.getElementById('charA'), document.getElementById('charB')];
const gradeCanvas = document.getElementById('grade');
const fridgeHotspot = document.getElementById('fridgeHotspot');
const degradedEl = document.getElementById('degraded');
const ASSETS = '../assets/';
const IDLE_SUBSET = ['idle-breathing', 'idle-playful', 'idle-stretch', 'idle-bubblegum', 'idle-coffee'];
const BASE_CLIP = 'idle-breathing';
/* No-immediate-repeat idle memory (6.4.1 Defect 3): excludes the
 * last 2 clips played — by the picker OR externally (walk
 * arrivals) — via playClip's note() below. */
const idlePicker = M.createIdlePicker(IDLE_SUBSET, 2);

let store = null;
let booted = false;
let life = null; // aquarium-life.js room-life engine (Alive update)
let activeVideo = 0;
let currentClip = null;
let currentZone = 'bed';
let walking = false;
let idleTimer = null;
let wanderTimer = null;
let lastPlace = null;
let stageW = 0;

/* ---------- integration grade (WebGL treatment / CSS fallback) ---------- */
const gradePlan = (() => {
  let ok = false;
  try {
    const probe = document.createElement('canvas');
    ok = !!(window.WebGLRenderingContext
      && (probe.getContext('webgl') || probe.getContext('experimental-webgl')));
  } catch (_) { ok = false; }
  return window.AquariumGrade.planGrade(ok);
})();
let grade = null;            // renderer when mode is 'webgl'
let gradeReason = gradePlan.reason;
let gradeSourceVideo = null; // video element currently feeding the grade

function syncGradeBuffer(wPct, hPct) {
  if (!grade || !stageW) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(2, Math.round((wPct / 100) * stageW * dpr));
  const h = Math.max(2, Math.round((hPct / 100) * (stageW * 9 / 16) * dpr));
  if (gradeCanvas.width !== w || gradeCanvas.height !== h) {
    gradeCanvas.width = w; gradeCanvas.height = h;
  }
}
window.__aquariumGrade = {
  mode: () => (grade ? 'webgl' : 'css'),
  plan: gradePlan,
  sampleLayerLuminance: () => (grade ? grade.sampleLuminance() : null),
  params: () => (grade ? grade.currentParams() : null),
  // Diagnostics hook (same spirit as __aquariumFrameStats): lets a
  // harness bisect the grade stack with overridden params.
  setParams: (p) => { if (grade && p) grade.setParams(p); },
};

/* ---------- session config (Alive update) ----------
 * Durable defaults arrive from main via the loadFile query
 * (?camera= / ?roomlife=, from config aquariumCamera /
 * aquariumRoomLife — the dedicated preload stays exactly 3
 * channels, F4). Absent params (harness, direct loads) default
 * ON, matching the config defaults. In-stage controls flip the
 * live session; tray checkboxes set the durable default. */
const qs = new URLSearchParams(location.search);
const camEnabledCfg = qs.get('camera') !== '0';
const lifeEnabledCfg = qs.get('roomlife') !== '0';

/* ---------- follow camera (Alive update, Part A) ----------
 * aquarium-camera.js owns the decisions (rhythm, dead zones,
 * transit rule); this driver only eases the applied transform
 * toward the machine's target (exponential approach, tau 2.2s —
 * at 60fps the zoom reads as a slow drift, never a snap) and
 * writes it onto #world, the single locked unit. */
const camera = window.AquariumCamera.createCamera({ model: M, enabled: camEnabledCfg, zoneId: 'bed' });
const camApplied = { scale: 1, tx: 0, ty: 0 };
let camTarget = { scale: 1, tx: 0, ty: 0 };
let camFraming = window.AquariumCamera.WIDE_FRAMING;
let camLastFrame = 0;
function cameraLoop(now) {
  requestAnimationFrame(cameraLoop);
  const res = camera.tick(now, { zoneId: currentZone, walking });
  camFraming = res.framing;
  if (!booted || !stage.clientWidth || document.hidden) { camLastFrame = now; return; }
  const dt = Math.min(250, camLastFrame ? now - camLastFrame : 16);
  camLastFrame = now;
  camTarget = window.AquariumCamera.framingToTransform(M, res.framing, stage.clientWidth, stage.clientHeight);
  const a = 1 - Math.exp(-dt / 2200);
  for (const k of ['scale', 'tx', 'ty']) {
    camApplied[k] += (camTarget[k] - camApplied[k]) * a;
    if (Math.abs(camTarget[k] - camApplied[k]) < (k === 'scale' ? 0.0005 : 0.05)) camApplied[k] = camTarget[k];
  }
  worldEl.style.transform =
    `translate(${camApplied.tx.toFixed(2)}px, ${camApplied.ty.toFixed(2)}px) scale(${camApplied.scale.toFixed(4)})`;
}
requestAnimationFrame(cameraLoop);

function reflectControls() {
  ctlCamera.classList.toggle('on', camera.isEnabled());
  ctlLife.classList.toggle('on', life ? life.isEnabled() : lifeEnabledCfg);
}
function setCameraEnabled(on) { camera.setEnabled(on); reflectControls(); }
function setRoomLifeEnabled(on) { if (life) life.setEnabled(on); reflectControls(); }
ctlCamera.addEventListener('click', (e) => { e.stopPropagation(); setCameraEnabled(!camera.isEnabled()); });
ctlLife.addEventListener('click', (e) => { e.stopPropagation(); setRoomLifeEnabled(!(life && life.isEnabled())); });
ctlWide.addEventListener('click', (e) => { e.stopPropagation(); camera.requestWide(); });

/* ---------- exit first ---------- */
let exitRequested = false;
async function requestExit() {
  if (exitRequested) return;
  exitRequested = true;
  try { if (grade) grade.stop(); } catch (_) {}
  try { if (life) life.stop(); } catch (_) {}
  try { if (store) await store.flush(); } catch (_) {}
  try { window.aquarium.exit(); } catch (_) {}
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') requestExit();
  if ((e.key === 'f' || e.key === 'F') && booted && !walking) toggleFridge();
  if (e.key === '0' && booted) camera.requestWide();
  if ((e.key === 'c' || e.key === 'C') && booted) setCameraEnabled(!camera.isEnabled());
  if ((e.key === 'l' || e.key === 'L') && booted) setRoomLifeEnabled(!(life && life.isEnabled()));
});
stage.addEventListener('click', (e) => {
  // Center click exits (ambient convention); hotspots stopPropagation.
  const r = stage.getBoundingClientRect();
  const dx = Math.abs(e.clientX - (r.left + r.width / 2));
  const dy = Math.abs(e.clientY - (r.top + r.height / 2));
  if (dx < r.width * 0.09 && dy < r.height * 0.09) requestExit();
});

/* ---------- geometry ---------- */
function placeShadow(cx, feetY, charWidthPx) {
  const spec = M.treatmentShadowSpec(feetY, charWidthPx);
  const blurScale = (stageW || M.ROOM_W) / M.ROOM_W;
  for (const key of ['cast', 'ao', 'contact']) {
    const s = spec[key];
    const el = shadowParts[key];
    el.style.width = (s.widthPx / M.ROOM_W) * 100 + '%';
    el.style.height = (s.heightPx / M.ROOM_H) * 100 + '%';
    el.style.left = ((cx + s.offsetXPx) / M.ROOM_W) * 100 + '%';
    el.style.top = ((feetY + s.centerOffsetYPx) / M.ROOM_H) * 100 + '%';
    el.style.backgroundColor = `rgba(${s.color[0]},${s.color[1]},${s.color[2]},${s.alpha})`;
    el.style.filter = `blur(${Math.max(0.3, s.blurPx * blurScale).toFixed(2)}px)`;
  }
}

function placeChar(cx, feetY, clipId, flip) {
  const d = M.charDisplay(feetY, clipId);
  const wPct = (d.widthPx / M.ROOM_W) * 100;
  const hPct = (d.heightPx / M.ROOM_H) * 100;
  const leftPct = ((cx - d.widthPx / 2) / M.ROOM_W) * 100;
  const topPct = ((feetY - d.groundOffsetPx) / M.ROOM_H) * 100;
  for (const el of [...videos, stillEl, gradeCanvas]) {
    el.style.width = wPct + '%';
    el.style.height = hPct + '%';
    el.style.left = leftPct + '%';
    el.style.top = topPct + '%';
    el.classList.toggle('flip', !!flip);
  }
  syncGradeBuffer(wPct, hPct);
  placeShadow(cx, feetY, d.widthPx);
  lastPlace = { cx, feetY, clipId, flip: !!flip };
}
window.addEventListener('resize', () => {
  if (stage.clientWidth) stageW = stage.clientWidth;
  if (lastPlace) placeChar(lastPlace.cx, lastPlace.feetY, lastPlace.clipId, lastPlace.flip);
});

/* ---------- clip player (two-layer crossfade + still fallback) ---------- */
const frameStats = { presented: 0, startedAt: null };
function watchFrames(video) {
  if (!video.requestVideoFrameCallback) return;
  const cb = () => {
    frameStats.presented += 1;
    if (currentClip && videos[activeVideo] === video) video.requestVideoFrameCallback(cb);
  };
  video.requestVideoFrameCallback(cb);
}
window.__aquariumFrameStats = () => {
  const elapsed = frameStats.startedAt ? (performance.now() - frameStats.startedAt) / 1000 : 0;
  const expected = elapsed * 24; // shipped clips are 24fps
  return { presented: frameStats.presented, expected: Math.round(expected),
           droppedEst: Math.max(0, Math.round(expected - frameStats.presented)), elapsedSec: Math.round(elapsed) };
};

function showStill() {
  for (const v of videos) { v.classList.remove('active'); try { v.pause(); } catch (_) {} }
  // The still is a CSS-path render: yield the stage to it even in
  // WebGL mode (the grade canvas has no still source).
  stage.classList.remove('gl-on');
  gradeCanvas.classList.remove('active');
  stillEl.classList.add('active');
}
function playClip(clipId, { flip = false } = {}) {
  const zone = M.ZONES[currentZone];
  placeChar(zone.cx, zone.feetY, clipId, flip);
  const next = videos[1 - activeVideo];
  const prev = videos[activeVideo];
  next.src = ASSETS + clipId + '.webm';
  next.onerror = () => { console.warn('[aquarium] clip failed, still fallback:', clipId); showStill(); };
  const p = next.play();
  if (p) p.catch(() => showStill());
  next.classList.add('active');
  prev.classList.remove('active');
  setTimeout(() => { try { prev.pause(); } catch (_) {} }, 500);
  activeVideo = 1 - activeVideo;
  currentClip = clipId;
  idlePicker.note(clipId); // every start joins the repeat-exclusion window
  stillEl.classList.remove('active');
  if (grade) {
    // Grade canvas carries the picture; videos are texture sources.
    stage.classList.add('gl-on');
    gradeCanvas.classList.add('active');
    grade.setParams(window.AquariumGrade.paramsForZone(M, currentZone));
    if (gradeSourceVideo && gradeSourceVideo !== next) grade.crossfadeTo(next, 450);
    else grade.setSource(next);
    gradeSourceVideo = next;
  }
  if (!frameStats.startedAt) frameStats.startedAt = performance.now();
  watchFrames(next);
}

/* ---------- presence + walking ---------- */
function idleRotation() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!walking) playClip(idlePicker.next());
    idleRotation();
  }, 14000 + Math.random() * 6000);
}

function walkTo(zoneId) {
  if (walking || zoneId === currentZone || !M.ZONES[zoneId]) return;
  walking = true;
  const from = M.zoneDistance(currentZone);
  const to = M.zoneDistance(zoneId);
  /* Direction of TRAVEL along the path (+1 bed->kitchenette,
   * -1 back). Facing derives from this composed with the segment
   * direction via M.facingAt — v6.4.0 computed this value, never
   * used it, and faced her by the segment's intrinsic direction
   * instead, so every return leg moonwalked (6.4.1 Defect 2). */
  const travelDir = Math.sign(to.distance - from.distance) || 1;
  // Walk clip on the active layer, looping, flipped per direction.
  const v = videos[activeVideo];
  v.src = ASSETS + 'walk-video.webm';
  v.onerror = () => { console.warn('[aquarium] walk clip failed'); walking = false; playClip(BASE_CLIP); };
  const p = v.play(); if (p) p.catch(() => {});
  currentClip = 'walk-video';
  // Face the travel direction from the very first frame.
  const startPos = M.pointAt(from.distance);
  placeChar(startPos.x, startPos.y, 'walk-video', M.facingAt(from.distance, travelDir).flip);
  if (grade) {
    // Immediate source switch (the walk reuses the active layer,
    // no crossfade in the CSS path either); the wrap aim lerps
    // between zone params along the path — see step().
    grade.setSource(v);
    gradeSourceVideo = v;
  }
  const start = performance.now();
  const dur = Math.abs(to.distance - from.distance) / M.WALK_SPEED_PX_S * 1000;
  function step(now) {
    const t = Math.min(1, (now - start) / dur);
    const d = from.distance + (to.distance - from.distance) * t;
    const pos = M.pointAt(d);
    placeChar(pos.x, pos.y, 'walk-video', M.facingAt(d, travelDir).flip);
    if (grade) grade.setParams(window.AquariumGrade.paramsAtDistance(M, d));
    if (t < 1 && walking) { requestAnimationFrame(step); return; }
    currentZone = zoneId;
    walking = false;
    playClip(BASE_CLIP);
    scheduleWander();
  }
  requestAnimationFrame(step);
}

function scheduleWander() {
  clearTimeout(wanderTimer);
  wanderTimer = setTimeout(() => {
    walkTo(currentZone === 'bed' ? 'kitchenette' : 'bed');
  }, 55000 + Math.random() * 30000);
}

/* ---------- fridge (state via the store; art is a render phase) ---------- */
function renderFridge() {
  const open = store.get('fridge') === 'open';
  variantEl.classList.toggle('on', open);
  const health = store.getRenderHealth('fridge');
  degradedEl.hidden = health.status !== 'degraded';
}
function toggleFridge() {
  if (!store) return;
  store.dispatch({ object: 'fridge', set: store.get('fridge') === 'open' ? 'closed' : 'open' });
}
variantEl.addEventListener('error', () => {
  if (!store) return;
  // F2: logical state is untouched; rendering is recorded degraded.
  // The fridge stays clickable — dispatch never depends on art.
  store.setRenderHealth('fridge', false, 'variant-load-failed');
  console.warn('[aquarium] fridge variant failed to load — degraded rendering (state preserved)');
  renderFridge();
});
variantEl.addEventListener('load', () => {
  if (store) { store.setRenderHealth('fridge', true); renderFridge(); }
});

/* ---------- hotspots (positioned from the model, in %) ---------- */
function placeHotspot(el, rect) {
  el.style.left = (rect.x / M.ROOM_W) * 100 + '%';
  el.style.top = (rect.y / M.ROOM_H) * 100 + '%';
  el.style.width = (rect.w / M.ROOM_W) * 100 + '%';
  el.style.height = (rect.h / M.ROOM_H) * 100 + '%';
}
/* Room-life layers take their rects from aquarium-life.js
 * REGIONS (measured on the painting) — same % placement. */
function placeLifeLayers() {
  const R = window.AquariumLife.REGIONS;
  placeHotspot(glassEl, R.GLASS);
  glassEl.style.clipPath = R.GLASS_CLIP;
  placeHotspot(tvGlowEl, R.TV_GLOW);
  placeHotspot(tvScreenEl, R.TV_SCREEN);
}
placeHotspot(fridgeHotspot, M.FRIDGE.bbox);
fridgeHotspot.addEventListener('click', (e) => { e.stopPropagation(); if (booted) toggleFridge(); });
for (const [elId, zoneId] of [['bedHotspot', 'bed'], ['kitchenHotspot', 'kitchenette']]) {
  const z = M.ZONES[zoneId];
  const el = document.getElementById(elId);
  placeHotspot(el, { x: z.cx - 190, y: z.feetY - 560, w: 380, h: 580 });
  el.addEventListener('click', (e) => { e.stopPropagation(); if (booted) walkTo(zoneId); });
}

/* ---------- boot ---------- */
(async function boot() {
  try {
    store = window.AquariumState.createStore({
      bridge: window.aquarium,
      log: (...a) => console.warn(...a),
    });
    window.__aquarium = {
      store, model: M, walkTo,
      getZone: () => currentZone,
      isWalking: () => walking,
      camera: {
        state: () => camera.getState(),
        framing: () => camFraming,
        target: () => ({ ...camTarget }),
        applied: () => ({ ...camApplied }),
        setEnabled: setCameraEnabled,
        requestWide: () => camera.requestWide(),
        skip: () => camera.forceTransition(),
      },
      setCameraEnabled, setRoomLifeEnabled,
    };
    // C2a: state before the first interactive frame.
    await Promise.race([
      store.init(),
      new Promise((res) => setTimeout(res, 3000)),
    ]);
    renderFridge();
    store.subscribe(renderFridge);
    stage.hidden = false;
    stageW = stage.clientWidth || 0;
    // Integration grade: WebGL treatment if available, else the
    // CSS approximation — degradation is recorded, never hidden (F2).
    if (gradePlan.mode === 'webgl') {
      try {
        grade = window.AquariumGrade.createRenderer(gradeCanvas, {
          log: (...a) => console.warn(...a),
        });
      } catch (err) {
        console.warn('[aquarium] grade init threw, CSS fallback:', err);
        grade = null;
      }
      if (!grade) gradeReason = 'webgl-init-failed';
    }
    if (grade) {
      store.setRenderHealth('stage-grade', true);
      grade.setParams(window.AquariumGrade.paramsForZone(M, currentZone));
    } else {
      store.setRenderHealth('stage-grade', false, gradeReason || 'webgl-unavailable');
      console.warn('[aquarium] grade degraded: CSS approximation in use (' + (gradeReason || 'webgl-unavailable') + ')');
    }
    /* Room life (Alive update, Part B): light-only micro-motion
     * + Orlando weather on the glass. Failure here must never
     * cost the room: degrade to a still room and log it. */
    try {
      placeLifeLayers();
      life = window.AquariumLife.createRoomLife({
        lifeCanvas, tvCanvas: tvScreenEl, glowEl: tvGlowEl, glassEl,
        log: (...a) => console.warn(...a),
      });
      window.__aquariumLife = life;
      life.setEnabled(lifeEnabledCfg);
      life.start();
    } catch (err) {
      console.warn('[aquarium] room life failed to start (still room):', err);
      life = null;
    }
    reflectControls();
    const z = M.ZONES[currentZone];
    placeChar(z.cx, z.feetY, BASE_CLIP, false);
    playClip(BASE_CLIP);
    if (grade) grade.start();
    booted = true;
    idleRotation();
    scheduleWander();
    setTimeout(() => { document.getElementById('hint').style.opacity = '0'; }, 9000);
  } catch (err) {
    // Render failure must never trap the user: painting + exit remain.
    console.error('[aquarium] boot failed:', err);
    stage.hidden = false;
    booted = false;
  }
})();
