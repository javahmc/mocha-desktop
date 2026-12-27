'use strict';
/*
 * Mocha Ambient — fullscreen sleep/idle scenes.
 * Runs inside Electron (window.mocha bridge) or any fullscreen browser
 * (standalone ambient.html fallback: prefs in localStorage, Esc exits
 * fullscreen). Scene art lives in assets/ambient/.
 */

const BASE = location.pathname.includes('/renderer/')
  ? '../assets/ambient/'
  : 'assets/ambient/';

const SCENES = [
  { id: 'cheeks',  name: 'Cheeks Squished',   file: 'ambient-cheeks.webp',  video: 'ambient-cheeks.mp4',  kb: '',        day: 2, night: 3 },
  { id: 'bedroom', name: 'Cozy Bedroom Night', file: 'ambient-bedroom.webp', video: 'ambient-bedroom.mp4', kb: 'kb-zoom', day: 1, night: 4 },
  { id: 'pool',    name: 'Pool Day',           file: 'ambient-pool.webp',    video: 'ambient-pool.mp4',    kb: 'kb-left', day: 4, night: 1 },
  { id: 'drive',   name: 'Sunset Drive',       file: 'ambient-drive.webp',   video: 'ambient-drive.mp4',   kb: 'kb-right', day: 3, night: 2 },
  { id: 'coffee',  name: 'Coffee Shop Morning', file: 'ambient-coffee.webp', video: 'ambient-coffee.mp4',  kb: 'kb-zoom', day: 4, night: 1 },
  { id: 'gaming',  name: 'Neon Gaming Night',  file: 'ambient-gaming.webp',  video: 'ambient-gaming.mp4',  kb: 'kb-left', day: 2, night: 4 },
  { id: 'rain',    name: 'Rainy Window',       file: 'ambient-rain.webp',    video: 'ambient-rain.mp4',    kb: 'kb-zoom', day: 2, night: 4 },
  { id: 'rooftop', name: 'Rooftop City Night', file: 'ambient-rooftop.webp', video: 'ambient-rooftop.mp4', kb: 'kb-right', day: 1, night: 4 },
  { id: 'beach',   name: 'Beach Sunset',       file: 'ambient-beach.webp',   video: 'ambient-beach.mp4',   kb: 'kb-left', day: 4, night: 2 },
  { id: 'study',   name: 'Lofi Study Desk',    file: 'ambient-study.webp',   video: 'ambient-study.mp4',   kb: 'kb-zoom', day: 3, night: 3 },
  // v5.3 music super-idle hero dance: weight 0 = mood-only, never random.
  // v5.5.11: the Dance Room gets its OWN background slot —
  // assets/ambient/ambient-danceroom.webp (dedicated high-rise night art,
  // generated separately and dropped into that exact path). Until the
  // file exists it falls back to the bedroom art; resolveDanceRoomArt()
  // probes for it and swaps live the moment it appears.
  { id: 'danceroom', name: 'Dance Room ♪',    file: 'ambient-bedroom.webp', filePref: 'ambient-danceroom.webp', video: '', kb: '', day: 2, night: 3 },
];

const prefs = {
  random: true,        // random scene switching
  sleepTimerMin: 0,    // 0 = off, else 30/60/90
  sleepSequence: false, // UNDECIDED idea, OFF by default: sleep timer end -> goes-to-bed scene instead of black
  danceRoomClip: 'auto', // auto = shuffle within BPM tier; or a specific clip key
  clock: false,        // minimal clock overlay
  weather: true,       // hourly cached Orlando weather tint (no GPS); PC is plugged in
  audio: false,        // ambient sound loops (synthesized, off by default)
  volume: 0.5,
  particles: true,     // sparkle/rain/steam particle overlay
  parallax: true,      // mouse parallax
  scene: 'cheeks',  // saved 'dance' (removed Dance Party) migrates to 'danceroom' at load
  weatherWindow: true, // v4 rain-on-glass / fog heart overlay
  weatherShowTemp: true,
  mood: 'auto',        // v5.3 idle mood profile (auto|dance|cozy|scenes|cheeks|off)
  moodScene: '',       // scene forced by mood/super-idle ('' = none)
  moodLock: false,     // mood holds its scene (no random switching)
  wallpaperGl: true,   // v5 GPU shader wallpaper layer
  wallpaperQuality: 'high',
  wallpaperFpsCap: 60,
  behindIcons: false,  // WorkerW live wallpaper mode
};

const $ = (id) => document.getElementById(id);
const layers = [$('layerA'), $('layerB')];
let activeLayer = 0;
let currentIdx = 0;
let switchTimer = null;
let sleepTimer = null;
let blackedOut = false;
let hintTimer = null;
let nameTimer = null;

function isNight(d = new Date()) {
  const h = d.getHours();
  return h >= 19 || h < 6;
}

function savePrefs() {
  try { localStorage.setItem('mocha-ambient-prefs', JSON.stringify(prefs)); } catch (_) {}
  if (window.mocha && window.mocha.ambientSave) window.mocha.ambientSave({ ...prefs });
}

function loadLocalPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('mocha-ambient-prefs') || 'null');
    if (p) Object.assign(prefs, p);
  } catch (_) {}
}

/* ---------- scene rendering ---------- */
function sceneSrc(file) {
  // Generated scenes live in %APPDATA% (absolute path -> file URL).
  if (/^[a-zA-Z]:[\\/]/.test(file) || file.startsWith('/')) {
    return 'file:///' + file.replace(/\\/g, '/');
  }
  return BASE + file;
}

function sceneMedia(scene) {
  // Prefer a looping video when one ships for the scene; the still is the
  // poster and the fallback if the video is missing or fails to load.
  const wrap = document.createElement('div');
  wrap.style.cssText = 'width:100%;height:100%';
  const img = document.createElement('img');
  img.src = sceneSrc(scene.file);
  img.alt = scene.name;
  wrap.appendChild(img);
  if (scene.id === 'danceroom') {
    // A PLACE, not a transparent party: bedroom bg + Mocha overlay clip.
    // Idle clip when no music; dance clip (BPM tier) when music plays.
    wrap.classList.add('danceroom');
    wrap.style.position = 'relative';
    const glow = document.createElement('div');
    glow.className = 'danceroom-glow';
    wrap.appendChild(glow);
    const ov = document.createElement('video');
    ov.className = 'danceroom-overlay';
    ov.muted = true; ov.loop = true; ov.playsInline = true; ov.autoplay = true;
    ov.src = sceneSrc('../idle.webm'); // living idle joins in the follow-up release
    ov.addEventListener('error', () => ov.remove());
    // v5.5.23 loop regions (Coffee's rule, same table as the pet
    // renderer): a dance clip's settle-to-pose ending must never
    // loop — when the overlay is playing a region clip, wrap inside
    // the groove. The overlay is a single element, so the wrap is a
    // seek at the phase-matched point (measured near-identical
    // frames); non-region clips keep the native loop.
    ov.addEventListener('timeupdate', () => {
      const base = (ov.currentSrc || '').split('/').pop();
      const region = DANCE_LOOP_REGIONS[base];
      if (region && ov.currentTime >= region.end - 0.04) {
        try { ov.currentTime = region.start; } catch (_) {}
      }
    });
    ov.addEventListener('ended', () => {
      const base = (ov.currentSrc || '').split('/').pop();
      const region = DANCE_LOOP_REGIONS[base];
      if (region) {
        try { ov.currentTime = region.start; ov.play().catch(() => {}); } catch (_) {}
      }
    });
    wrap.appendChild(ov);
    // v5.5.19: dance v3 is an animated WebP — a <video> can't play it,
    // so the dancer gets a sibling <img> overlay for dance clips; the
    // video keeps the idle sway. danceRoomOnMusic toggles between them.
    const ovImg = document.createElement('img');
    ovImg.className = 'danceroom-overlay-img';
    ovImg.alt = '';
    ovImg.hidden = true;
    ovImg.addEventListener('error', () => ovImg.remove());
    wrap.appendChild(ovImg);
    const pr = ov.play(); if (pr && pr.catch) pr.catch(() => {});
  }
  if (scene.id === 'cheeks') {
    // Procedural life for the glass scene (true render comes via Studio):
    // breathing scale, slow smudge drift, periodic blink overlay.
    wrap.classList.add('cheeks-fx');
    const smudge = document.createElement('div');
    smudge.className = 'cheeks-smudge';
    wrap.appendChild(smudge);
    const blink = document.createElement('div');
    blink.className = 'cheeks-blink';
    wrap.appendChild(blink);
  }
  if (scene.video) {
    const vid = document.createElement('video');
    vid.src = sceneSrc(scene.video);
    vid.poster = sceneSrc(scene.file);
    vid.autoplay = true; vid.loop = true; vid.muted = true;
    vid.playsInline = true;
    vid.style.cssText = 'position:absolute;inset:0;opacity:0;transition:opacity 1.8s ease';
    vid.addEventListener('canplay', () => {
      vid.style.opacity = '1'; img.style.visibility = 'hidden';
      // v6.1.0: this scene is genuinely video-backed — the DOM
      // video owns the stage (see applyGlCover).
      if (scene._videoOk !== true) { scene._videoOk = true; applyGlCover(); }
    });
    vid.addEventListener('error', () => {
      // Named but not shipped (rain/rooftop/beach) or undecodable:
      // the scene is still-backed, so the GL layer may cover it.
      scene._videoOk = false;
      vid.remove();
      applyGlCover();
    });
    // Playback watchdog: loop attr alone is not enough — if the video
    // ends or stalls while its layer is visible, restart it.
    vid.addEventListener('ended', () => {
      try { vid.currentTime = 0; const pr = vid.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (_) {}
    });
    wrap.style.position = 'relative';
    wrap.appendChild(vid);
    const p = vid.play();
    if (p && p.catch) p.catch(() => {});
  }
  return wrap;
}

/* v5.5.11: probe for the Dance Room's dedicated background
 * (assets/ambient/ambient-danceroom.webp). While it's missing, the scene
 * keeps the bedroom fallback; the moment the file loads, the scene's art
 * swaps — including live, if the room is currently on screen. */
let danceRoomArtResolved = false;
function resolveDanceRoomArt() {
  const scene = SCENES.find((s) => s.id === 'danceroom');
  if (!scene || !scene.filePref || danceRoomArtResolved) return;
  const probe = new Image();
  probe.onload = () => {
    danceRoomArtResolved = true;
    scene.file = scene.filePref;
    if (SCENES[currentIdx] === scene) showScene(currentIdx, false);
  };
  probe.onerror = () => { /* dedicated art not dropped in yet — fallback stays */ };
  probe.src = sceneSrc(scene.filePref);
}

/* ---------- v6.1.0 GL cover coordinator ----------
 * THE BUG (Coffee's live video): with the GPU wallpaper layer
 * healthy, the bedroom scene rendered as a frozen still with only
 * the GL fireflies flickering. Cause: boot paused every layer video
 * the moment GL engaged, and the GL canvas (z-index above the
 * layers) textured the scene's POSTER still — so the scenes' real
 * looping videos never played on any healthy-GL launch, ever.
 * The rule now: a scene with real DOM motion owns the stage. That
 * is every scene whose named video actually loads (cheeks, bedroom,
 * pool, drive, coffee, gaming, study) plus the Dance Room (overlay
 * clips). GL only covers genuinely still-backed scenes (rain,
 * rooftop, beach — their named mp4s don't ship, the video element
 * errors out) where its shader motion is the only life available.
 * A scene whose video hasn't resolved yet gets the benefit of the
 * doubt (treated as motion); the video's own canplay/error handlers
 * in sceneMedia settle it and re-run this coordinator. */
function sceneDomMotion(scene) {
  if (!scene) return false;
  if (scene.id === 'danceroom') return true;
  if (scene._videoOk === true) return true;
  if (scene.video && scene._videoOk !== false) return true; // pending
  return false;
}
function glCoverWanted() {
  if (!prefs.wallpaperGl || !window.MochaWallpaperGL) return false;
  const gl = window.MochaWallpaperGL;
  if (!gl.getState) return false;
  const st = gl.getState();
  if (!st || st.failed || !st.inited) return false;
  return !sceneDomMotion(SCENES[currentIdx]);
}
function applyGlCover() {
  const stage = $('stage');
  if (!stage) return;
  const gl = window.MochaWallpaperGL;
  const cover = glCoverWanted();
  stage.classList.toggle('mwgl-active', cover);
  stage.classList.toggle('gl-dom', !cover);
  if (gl && gl.setEnabled && gl.getState) {
    const st = gl.getState();
    if (st && st.inited && !st.failed) {
      try { gl.setEnabled(cover); } catch (_) {}
    }
  }
  // DOM videos: the visible layer's play when the DOM owns the
  // stage; everything else pauses (hidden layers, covered stage).
  document.querySelectorAll('.layer video').forEach((v) => {
    const layer = v.closest ? v.closest('.layer') : null;
    const visible = !!(layer && layer.classList.contains('visible'));
    if (!cover && visible) {
      if (v.paused) { const pr = v.play(); if (pr && pr.catch) pr.catch(() => {}); }
    } else {
      v.pause();
    }
  });
}

function showScene(idx, announce = true) {
  currentIdx = ((idx % SCENES.length) + SCENES.length) % SCENES.length;
  const scene = SCENES[currentIdx];
  if (scene.id === 'danceroom') resolveDanceRoomArt();
  prefs.scene = scene.id;
  const next = layers[1 - activeLayer];
  const cur = layers[activeLayer];
  next.className = 'layer' + (scene.kb ? ' ' + scene.kb : '');
  next.innerHTML = '';
  next.appendChild(sceneMedia(scene));
  // force reflow so the crossfade transition runs
  void next.offsetWidth;
  next.classList.add('visible');
  cur.classList.remove('visible');
  activeLayer = 1 - activeLayer;
  if (announce) {
    const el = $('sceneName');
    el.textContent = scene.name;
    el.classList.add('show');
    clearTimeout(nameTimer);
    nameTimer = setTimeout(() => el.classList.remove('show'), 4200);
  }
  savePrefs();
  if (window.MochaWallpaperGL) MochaWallpaperGL.setScene(scene.id);
  // v6.1.0: the cover coordinator owns the video play/pause pass —
  // the incoming scene's video plays unless the GL layer is
  // legitimately covering a still-backed scene (see applyGlCover).
  applyGlCover();
  if (prefs.audio) startAudio();
}

function pickWeighted() {
  const night = isNight();
  const curFile = SCENES[currentIdx] && SCENES[currentIdx].file;
  const pool = [];
  SCENES.forEach((s, i) => {
    if (i === currentIdx) return;
    // v5.5.10: bedroom and danceroom share the same background file —
    // alternating between them read as "the same scene twice". Never
    // follow a scene with another scene using the identical art file.
    if (curFile && s.file === curFile) return;
    const w = night ? s.night : s.day;
    for (let k = 0; k < w; k++) pool.push(i);
  });
  if (!pool.length) return (currentIdx + 1) % SCENES.length;
  return pool[Math.floor(Math.random() * pool.length)];
}

function scheduleSwitch() {
  clearTimeout(switchTimer);
  if (!prefs.random || prefs.moodLock) return;
  const delay = (2 + Math.random() * 3) * 60 * 1000; // 2–5 min
  switchTimer = setTimeout(() => {
    if (!blackedOut) showScene(pickWeighted());
    scheduleSwitch();
  }, delay);
}

/* ---------- day / night ---------- */
function applyDayNight() {
  const now = new Date();
  const h = now.getHours() + now.getMinutes() / 60;
  let dim = 0, warm = 0;
  if (h >= 22 || h < 5) { dim = 0.34; warm = 0.85; }        // deep night
  else if (h >= 20 || h < 6) { dim = 0.20; warm = 0.6; }    // evening
  else if (h >= 18 || h < 7) { dim = 0.08; warm = 0.35; }   // dusk / dawn
  if (h >= 0 && h < 5) dim = 0.46;                            // after midnight: deeper
  $('dim').style.opacity = String(dim);
  $('warmth').style.opacity = String(warm);
}

/* ---------- clock ---------- */
function tickClock() {
  const el = $('clock');
  el.hidden = !prefs.clock;
  if (!prefs.clock) return;
  const now = new Date();
  let h = now.getHours();
  const m = String(now.getMinutes()).padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  el.textContent = `${h}:${m} ${ampm}`;
}

/* ---------- weather (optional, hourly cached, no GPS) ---------- */
async function applyWeather() {
  const rain = $('rain');
  if (!prefs.weather) { rain.classList.remove('on'); return; }
  try {
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem('mocha-ambient-weather') || 'null'); } catch (_) {}
    if (!cached || Date.now() - cached.ts > 60 * 60 * 1000) {
      // Orlando, FL — fixed city lookup, no location tracking.
      const url = 'https://api.open-meteo.com/v1/forecast?latitude=28.5383&longitude=-81.3792&current=weather_code,precipitation';
      const res = await fetch(url);
      const data = await res.json();
      cached = { ts: Date.now(), code: data.current.weather_code, precip: data.current.precipitation };
      try { localStorage.setItem('mocha-ambient-weather', JSON.stringify(cached)); } catch (_) {}
    }
    const rainy = cached.precip > 0 || [51, 53, 55, 61, 63, 65, 80, 81, 82, 95, 96, 99].includes(cached.code);
    rain.classList.toggle('on', rainy);
  } catch (_) {
    rain.classList.remove('on'); // offline: stay pretty, stay quiet
  }
}

/* ---------- sleep timer ---------- */
function armSleepTimer() {
  clearTimeout(sleepTimer);
  if (!prefs.sleepTimerMin) return;
  sleepTimer = setTimeout(() => {
    if (prefs.sleepSequence) {
      // Goes-to-bed: transition to the sleepwear (bedroom) scene, deep
      // dim, no blackout. Toggle is OFF by default (B key in hint bar).
      const bed = SCENES.findIndex((x) => x.id === 'bedroom');
      if (bed >= 0) showScene(bed);
      document.body.classList.add('sleep-sequence-on');
      flashHint('Sleep sequence: goodnight, Coffee 🌙 (any key wakes)');
      blackedOut = true; // reuse wake-on-input path, minus the black
      return;
    }
    blackedOut = true;
    $('blackout').classList.add('on');
  }, prefs.sleepTimerMin * 60 * 1000);
}

function wake() {
  if (!blackedOut) return false;
  blackedOut = false;
  document.body.classList.remove('sleep-sequence-on');
  $('blackout').classList.remove('on');
  armSleepTimer();
  return true;
}

function cycleSleepTimer() {
  const options = [0, 30, 60, 90];
  const i = options.indexOf(prefs.sleepTimerMin);
  prefs.sleepTimerMin = options[(i + 1) % options.length];
  armSleepTimer();
  savePrefs();
  flashHint(prefs.sleepTimerMin
    ? `Sleep timer: fade to black in ${prefs.sleepTimerMin} min`
    : 'Sleep timer off');
}

/* ---------- burn-in micro-drift ---------- */
let parallaxTarget = { x: 0, y: 0 };
let parallaxNow = { x: 0, y: 0 };
function driftLoop(t) {
  const x = Math.sin(t / 47000) * 5;
  const y = Math.cos(t / 59000) * 4;
  parallaxNow.x += (parallaxTarget.x - parallaxNow.x) * 0.03;
  parallaxNow.y += (parallaxTarget.y - parallaxNow.y) * 0.03;
  const px = prefs.parallax ? parallaxNow.x : 0;
  const py = prefs.parallax ? parallaxNow.y : 0;
  layers.forEach((l, i) => {
    const depth = i === activeLayer ? 1 : 0.6;
    l.style.transform = `translate(${(x + px * depth).toFixed(2)}px, ${(y + py * depth).toFixed(2)}px)`;
  });
  drawParticles(t);
  seedParticles();
  if (prefs.audio) startAudio();
  requestAnimationFrame(driftLoop);
}

/* ---------- particles: sparkles, rain, steam, fireflies ---------- */
const particleCanvas = () => $('particles');
let particles = [];
function seedParticles() {
  const c = particleCanvas();
  c.width = window.innerWidth; c.height = window.innerHeight;
  particles = Array.from({ length: 90 }, () => ({
    x: Math.random() * c.width,
    y: Math.random() * c.height,
    r: 0.8 + Math.random() * 2.2,
    vx: (Math.random() - 0.5) * 0.16,
    vy: -0.05 - Math.random() * 0.22,
    phase: Math.random() * Math.PI * 2,
  }));
}
window.addEventListener('resize', seedParticles);

function particleMode() {
  const id = SCENES[currentIdx].id;
  if (id === 'rain' || $('rain').classList.contains('on')) return 'rain';
  if (id === 'coffee' || id === 'study') return 'steam';
  if (id === 'bedroom' || id === 'rooftop') return 'fireflies';
  return 'sparkles';
}

function drawParticles(t) {
  const c = particleCanvas();
  if (!c) return;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  if (!prefs.particles || blackedOut) return;
  const mode = particleMode();
  for (const p of particles) {
    if (mode === 'rain') {
      p.y += 9 + p.r * 3; p.x -= 2.2;
      ctx.strokeStyle = 'rgba(190,215,255,0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x + 3, p.y + 14); ctx.stroke();
    } else {
      p.x += p.vx + Math.sin(t / 2400 + p.phase) * 0.12;
      p.y += p.vy * (mode === 'steam' ? 1.6 : 1);
      const tw = 0.35 + 0.65 * Math.abs(Math.sin(t / 1600 + p.phase));
      const color = mode === 'fireflies' ? '255,214,150' : mode === 'steam' ? '255,244,238' : '255,205,235';
      ctx.fillStyle = `rgba(${color},${(mode === 'steam' ? 0.10 : 0.55) * tw})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, mode === 'steam' ? p.r * 5 : p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    if (p.y < -20) { p.y = c.height + 10; p.x = Math.random() * c.width; }
    if (p.y > c.height + 20) { p.y = -10; p.x = Math.random() * c.width; }
    if (p.x < -20) p.x = c.width + 10;
    if (p.x > c.width + 20) p.x = -10;
  }
}

/* ---------- ambient audio (synthesized loops, off by default) ---------- */
let audioCtx = null, audioNodes = null, cricketTimer = null;
function audioMode() {
  const id = SCENES[currentIdx].id;
  if (id === 'rain' || $('rain').classList.contains('on')) return 'rain';
  if (id === 'coffee' || id === 'study') return 'cafe';
  if (id === 'pool' || id === 'beach') return 'waves';
  return 'night';
}
function stopAudio() {
  clearInterval(cricketTimer); cricketTimer = null;
  if (audioNodes) { try { audioNodes.src.stop(); } catch (_) {} audioNodes = null; }
}
function startAudio() {
  stopAudio();
  if (!prefs.audio) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const len = audioCtx.sampleRate * 4;
    const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
    const data = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) { // pinkish noise
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      data[i] = last * 3.2;
    }
    const src = audioCtx.createBufferSource();
    src.buffer = buf; src.loop = true;
    const filter = audioCtx.createBiquadFilter();
    const gain = audioCtx.createGain();
    const mode = audioMode();
    if (mode === 'rain') { filter.type = 'bandpass'; filter.frequency.value = 1400; filter.Q.value = 0.4; }
    else if (mode === 'cafe') { filter.type = 'bandpass'; filter.frequency.value = 520; filter.Q.value = 0.7; }
    else if (mode === 'waves') { filter.type = 'lowpass'; filter.frequency.value = 640; }
    else { filter.type = 'lowpass'; filter.frequency.value = 320; }
    gain.gain.value = prefs.volume * 0.16;
    if (mode === 'waves') { // slow swell
      const lfo = audioCtx.createOscillator(); lfo.frequency.value = 0.09;
      const lfoGain = audioCtx.createGain(); lfoGain.gain.value = prefs.volume * 0.07;
      lfo.connect(lfoGain); lfoGain.connect(gain.gain); lfo.start();
    }
    src.connect(filter); filter.connect(gain); gain.connect(audioCtx.destination);
    src.start();
    audioNodes = { src, gain };
    if (mode === 'night') { // crickets
      cricketTimer = setInterval(() => {
        if (!prefs.audio || !audioCtx) return;
        const o = audioCtx.createOscillator(); o.frequency.value = 4200 + Math.random() * 600;
        const g = audioCtx.createGain();
        g.gain.setValueAtTime(0, audioCtx.currentTime);
        g.gain.linearRampToValueAtTime(prefs.volume * 0.012, audioCtx.currentTime + 0.03);
        g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.22);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(); o.stop(audioCtx.currentTime + 0.25);
      }, 1400);
    }
  } catch (_) { /* audio unavailable: stay silent */ }
}

function hintText() {
  return '← → scenes  ·  R random  ·  T sleep timer  ·  B sleep sequence: '
    + (prefs.sleepSequence ? 'ON' : 'OFF')
    + '  ·  C clock  ·  A audio  ·  P particles: ' + (prefs.particles ? 'ON' : 'OFF') + '  ·  V dance clip  ·  Esc / click center to exit';
}

/* ---------- Dance Room ---------- */
// Auto mode: shuffle per BPM tier — clips assigned to slow/mid/fast
// shuffle within the current tier, switching as BPM changes. Manual
// pick (V key) pins one clip. Studio-rendered dance clips slot in by
// assigning dance-slow/mid/fast states (files land in assets/).
const DANCE_TIERS = {
  // v5.5.24: the signature dance in the room is the pre-rendered
  // boomerang groove file — the overlay's native `loop` is seamless
  // by construction (see the pet renderer's GROOVE_LOOPS note). The
  // seek-based region wrap below no longer applies to it.
  slow: ['../dance-slow-groove.webm'],
  // v5.5.25: the turn-around groove joins the mid-tier shuffle.
  mid: ['../dance-groove.webm', '../dance-turn-groove.webm'],
  fast: ['../dance-groove.webm'],
};
/* v5.5.23: groove loop regions for dance clips in the room (mirror
 * of the pet renderer's LOOP_REGIONS — keep the two tables in sync).
 * Intro plays once; [start, end] loops. Applies to any overlay clip
 * whose basename matches, including outfit dances slotted in via
 * Studio assignment or a pin. */
const DANCE_LOOP_REGIONS = {
  // 'dance-fluid.webm' retired from this table in v5.5.24: the room
  // now plays the boomerang groove file natively (DANCE_TIERS above).
  'pink-satin-dance.webm': { start: 0.83, end: 3.33 },
  'y2k-baddie-dance.webm': { start: 0.67, end: 4.50 },
  'lavender-mini-dance.webm': { start: 1.54, end: 4.62 },
  'baby-blue-chrome-dance.webm': { start: 1.71, end: 4.58 },
  'goth-y2k-dance.webm': { start: 1.17, end: 4.25 },
};
let danceRoomTier = ''; let danceRoomLastClip = '';
function danceRoomPickClip(bpm) {
  // Pins saved against retired dance clips follow the dance to its
  // current fluid-video form (v5.5.22; dance.webm → v3 WebP → fluid).
  if (prefs.danceRoomClip === '../dance.webm'
      || prefs.danceRoomClip === '../dance-anim.webp'
      || prefs.danceRoomClip === '../dance-fluid.webm') {
    prefs.danceRoomClip = '../dance-groove.webm';
  }
  const tier = bpm < 90 ? 'slow' : (bpm <= 125 ? 'mid' : 'fast');
  if (prefs.danceRoomClip !== 'auto') return { tier, clip: prefs.danceRoomClip };
  const pool = DANCE_TIERS[tier] || DANCE_TIERS.mid;
  let clip = pool[Math.floor(Math.random() * pool.length)];
  if (pool.length > 1 && clip === danceRoomLastClip) {
    clip = pool[(pool.indexOf(clip) + 1) % pool.length];
  }
  return { tier, clip };
}
function danceRoomOnMusic(e) {
  const ov = document.querySelector('.layer.visible .danceroom-overlay');
  if (!ov) return;
  const ovImg = document.querySelector('.layer.visible .danceroom-overlay-img');
  // v5.5.11: the pet's music engine state is authoritative — main relays
  // {dancing, bpm} from mocha:music-state-report (and once on ambient
  // load). The room dances exactly when the pet dances; idle sway only
  // when truly silent. Legacy wallpaper-energy events carry no dancing
  // flag — fall back to an energy heuristic for those. V key pin wins.
  let playing;
  if (e && (typeof e.dancing === 'boolean' || typeof e.playing === 'boolean')) {
    playing = !!(e.dancing || e.playing);
  } else {
    playing = !!(e && typeof e.energy === 'number' && e.energy > 0.05);
  }
  if (!playing) {
    if (ovImg) ovImg.hidden = true;
    ov.hidden = false;
    if (!ov.src.includes('idle.webm')) { ov.src = sceneSrc('../idle.webm'); const pr = ov.play(); if (pr && pr.catch) pr.catch(() => {}); }
    danceRoomTier = '';
    return;
  }
  const bpm = e.bpm || 120;
  const { tier, clip } = danceRoomPickClip(bpm);
  const want = sceneSrc(clip);
  // .webp dance clips (Studio assignments) play on the <img> overlay;
  // the built-in dance is a video since v5.5.22 and takes the video
  // path below (loop + playbackRate by BPM tier).
  if (/\.webp$/i.test(clip)) {
    if (!ovImg) return;
    if (tier !== danceRoomTier || danceRoomLastClip !== clip) {
      danceRoomTier = tier; danceRoomLastClip = clip;
      ovImg.src = want; // reassigning restarts the sprite loop
    }
    ov.pause();
    ov.hidden = true;
    ovImg.hidden = false;
    return;
  }
  if (ovImg) ovImg.hidden = true;
  ov.hidden = false;
  if (tier !== danceRoomTier || !ov.src.includes(clip.split('/').pop())) {
    danceRoomTier = tier; danceRoomLastClip = clip;
    ov.src = want;
  }
  ov.playbackRate = Math.min(1.6, Math.max(0.6, bpm / 120));
  if (ov.paused) { const pr = ov.play(); if (pr && pr.catch) pr.catch(() => {}); }
}

/* ---------- eye tracking: REMOVED in v5.5.11 ----------
 * Coffee's verdict after seeing it live: dot pupils render as googly
 * circles floating on her face — overlays cannot do natural eye
 * movement. Real eye movement needs the art itself layered/rigged.
 * Do not re-attempt with dots. (Backlog note in BACKLOG-IDEAS-VERDICTS.md.) */

/* ---------- interaction ---------- */
function flashHint(text) {
  const el = $('hint');
  if (text) el.textContent = text;
  el.classList.add('show');
  document.body.classList.add('show-cursor');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => {
    el.classList.remove('show');
    document.body.classList.remove('show-cursor');
    el.textContent = hintText();
  }, 3600);
}

function exitAmbient() {
  if (window.mocha && window.mocha.ambientExit) {
    window.mocha.ambientExit();
  } else if (document.fullscreenElement) {
    document.exitFullscreen();
  }
}

document.addEventListener('keydown', (e) => {
  if (wake()) { e.preventDefault(); return; }
  switch (e.key) {
    case 'Escape': exitAmbient(); break;
    case 'ArrowRight': case ' ': showScene(currentIdx + 1); scheduleSwitch(); break;
    case 'ArrowLeft': showScene(currentIdx - 1); scheduleSwitch(); break;
    case 'r': case 'R':
      prefs.random = !prefs.random; scheduleSwitch(); savePrefs();
      flashHint(prefs.random ? 'Random scene switching on' : 'Random switching off — this scene stays');
      break;
    case 't': case 'T': cycleSleepTimer(); break;
    case 'v': case 'V': {
      const opts = ['auto', '../dance-groove.webm'];
      const i = opts.indexOf(prefs.danceRoomClip);
      prefs.danceRoomClip = opts[(i + 1) % opts.length]; savePrefs();
      flashHint(prefs.danceRoomClip === 'auto'
        ? 'Dance Room clips: Auto (shuffle per BPM tier)'
        : 'Dance Room clip pinned: ' + prefs.danceRoomClip.split('/').pop());
      break;
    }
    case 'b': case 'B':
      prefs.sleepSequence = !prefs.sleepSequence; savePrefs();
      flashHint('Sleep sequence ' + (prefs.sleepSequence
        ? 'ON — sleep timer end takes her to bed (sleepwear scene)'
        : 'OFF — sleep timer fades to black'));
      break;
    case 'c': case 'C':
      prefs.clock = !prefs.clock; tickClock(); savePrefs();
      flashHint(prefs.clock ? 'Clock on' : 'Clock off');
      break;
    case 'a': case 'A':
      prefs.audio = !prefs.audio; startAudio(); savePrefs();
      flashHint(prefs.audio ? 'Ambient audio on (+ / − volume)' : 'Ambient audio off');
      break;
    case '+': case '=':
      prefs.volume = Math.min(1, prefs.volume + 0.1); startAudio(); savePrefs();
      flashHint(`Volume ${Math.round(prefs.volume * 100)}%`);
      break;
    case '-': case '_':
      prefs.volume = Math.max(0, prefs.volume - 0.1); startAudio(); savePrefs();
      flashHint(`Volume ${Math.round(prefs.volume * 100)}%`);
      break;
    case 'p': case 'P':
      prefs.particles = !prefs.particles; savePrefs();
      // The visible particles usually come from the GPU wallpaper layer,
      // which captured prefs.particles at init — propagate the toggle or
      // P appears to do nothing. Canvas layer honors prefs directly.
      if (window.MochaWallpaperGL && MochaWallpaperGL.setParticles) {
        MochaWallpaperGL.setParticles(prefs.particles);
      }
      flashHint(prefs.particles ? 'Particles ON' : 'Particles OFF');
      break;
    case 'w': case 'W':
      prefs.weather = !prefs.weather; applyWeather();
      if (window.MochaWeather) {
        MochaWeather.setEnabled(prefs.weather && prefs.weatherWindow !== false);
      }
      savePrefs();
      flashHint(prefs.weather ? 'Orlando weather on (hourly, no GPS)' : 'Weather off');
      break;
    case 'g': case 'G':
      prefs.wallpaperGl = !prefs.wallpaperGl; savePrefs();
      flashHint(prefs.wallpaperGl
        ? 'GPU wallpaper on (reopen ambient to apply)'
        : 'GPU wallpaper off (reopen ambient to apply)');
      break;
    case 'f': case 'F':
      if (window.MochaFace) {
        MochaFace.toggle().then((st) => flashHint(st.enabled
          ? 'Face tracking on — local only, indicator top-left'
          : (st.error || 'Face tracking off')));
      }
      break;
    default: flashHint();
  }
});

document.addEventListener('click', (e) => {
  if (wake()) return;
  const x = e.clientX / window.innerWidth;
  if (x < 0.15) { showScene(currentIdx - 1); scheduleSwitch(); }
  else if (x > 0.85) { showScene(currentIdx + 1); scheduleSwitch(); }
  else exitAmbient();
});

/* v5.3 super-idle: any input wakes her back to the pet. Only when this
 * ambient was opened by AFK/music super-idle (prefs.superIdle), with a
 * short grace so the opening transition itself doesn't self-wake. */
const ambientOpenedAt = Date.now();
let superIdleInputSent = false;
function notifySuperIdleInput() {
  if (!prefs.superIdle || superIdleInputSent) return;
  if (Date.now() - ambientOpenedAt < 3000) return;
  superIdleInputSent = true;
  if (window.mocha && window.mocha.ambientInput) window.mocha.ambientInput();
}
document.addEventListener('keydown', notifySuperIdleInput);

let lastMouseHint = 0;
document.addEventListener('mousemove', (e) => {
  notifySuperIdleInput();
  parallaxTarget.x = ((e.clientX / window.innerWidth) - 0.5) * -22;
  parallaxTarget.y = ((e.clientY / window.innerHeight) - 0.5) * -14;
  if (wake()) return;
  const now = Date.now();
  if (now - lastMouseHint > 8000) { lastMouseHint = now; flashHint(); }
});

/* ---------- boot ---------- */
async function boot() {
  loadLocalPrefs();
  if (window.mocha && window.mocha.ambientInit) {
    try {
      const fromApp = await window.mocha.ambientInit();
      if (fromApp) Object.assign(prefs, fromApp);
    } catch (_) {}
  }
  (prefs.generatedScenes || []).forEach((sc) => {
    if (!SCENES.some((x) => x.id === sc.id)) SCENES.push({ ...sc, kb: 'kb-zoom' });
  });
  const startIdx = Math.max(0, SCENES.findIndex(
    (s) => s.id === (prefs.moodScene || prefs.scene)));
  showScene(startIdx);
  applyDayNight();
  tickClock();
  applyWeather();
  if (window.MochaWeather) {
    MochaWeather.init($('stage'), {
      enabled: prefs.weather && prefs.weatherWindow !== false,
      showTemp: prefs.weatherShowTemp !== false,
    });
  }
  if (window.MochaWallpaperGL && prefs.wallpaperGl) {
    const st = MochaWallpaperGL.init($('stage'), {
      scene: SCENES[currentIdx].id,
      quality: prefs.wallpaperQuality,
      fpsCap: prefs.wallpaperFpsCap,
      particles: prefs.particles,
      parallax: prefs.parallax,
      onFallback: (reason) => {
        console.warn('[wallpaper-gl] fallback:', reason);
        // v6.1.0: GL is failed now, so the coordinator uncovers and
        // plays the visible layer's video.
        applyGlCover();
        flashHint('GPU wallpaper unavailable — classic ambient');
      },
    });
    if (!st.failed) {
      // v6.1.0: do NOT blanket-pause the scene videos here — the
      // cover coordinator decides per scene (video-backed scenes
      // keep their video and GL stays out of the way).
      applyGlCover();
    }
  }
  if (window.MochaFace) {
    MochaFace.init({ ambient: {
      wallpaper: window.MochaWallpaperGL || null,
      stageEl: $('stage'),
    }});
  }
  // Ambient startup reliability: GL attach is a lottery on some launches
  // (canvas present but loop stalled -> frozen poster, no particles).
  // Verify the GL loop is actually producing frames shortly after launch;
  // if not, tear it down deterministically and run classic mode: visible
  // scene video playing + canvas particles per prefs.
  setTimeout(() => {
    const gl = window.MochaWallpaperGL;
    const stage = $('stage');
    if (gl && prefs.wallpaperGl && stage.classList.contains('mwgl-active')) {
      const st = gl.getState();
      if (!st.running || !(st.fps > 0)) {
        console.warn('[ambient] GL stalled at startup, falling back to classic');
        try { gl.destroy(); } catch (_) {}
        stage.classList.remove('mwgl-active');
      } else if (gl.setParticles) {
        gl.setParticles(prefs.particles); // particles state consistent per launch
      }
    }
    // v6.1.0: settle the final cover state (post-watchdog) through
    // the coordinator — it plays the visible layer's videos whenever
    // the DOM owns the stage.
    applyGlCover();
  }, 900);
  if (prefs.behindIcons) document.body.classList.add('mwgl-behind-icons');
  if (window.mocha && window.mocha.on) {
    window.mocha.on('mocha:wallpaper-music', (e) => {
      if (window.MochaWallpaperGL) MochaWallpaperGL.setMusic(e);
      if (SCENES[currentIdx] && SCENES[currentIdx].id === 'danceroom') {
        danceRoomOnMusic(e);
      }
    });
    window.mocha.on('mocha:wallpaper-cursor', (c) => {
      if (window.MochaWallpaperGL) MochaWallpaperGL.setCursor(c.x, c.y);
    });
    window.mocha.on('mocha:face-toggle', () => {
      if (window.MochaFace) MochaFace.toggle();
    });
  }
  window.addEventListener('mocha:face-lean', (e) => {
    if (e.detail && e.detail.leanIn) flashHint('oh hi. closer. ☕️');
  });
  scheduleSwitch();
  armSleepTimer();
  seedParticles();
  if (prefs.audio) startAudio();
  requestAnimationFrame(driftLoop);
  flashHint();
  setInterval(() => { applyDayNight(); tickClock(); }, 30000);
  setInterval(applyWeather, 60 * 60 * 1000);
}

boot();
