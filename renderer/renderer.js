'use strict';
/* Mocha Desktop renderer — animation states, bubble, quips, drag. */

const CLIPS = {
  idle: 'idle.webm',
  working: 'working.webm',
  making: 'making.webm',
  milestone: 'milestone.webm',
  // v5.5.19: dance v3 — full redraw from the canonical reference as a
  // 12-keyframe animated WebP (12fps sprite loop). The old dance.webm
  // was washed-out/ghostly at the source and is retired for pet dance
  // states; WebP because this machine's ffmpeg drops WebM alpha.
  dancing: 'dance-anim.webp', // mid-tier (90-125 BPM) dedicated dance
  'dance-slow': 'dance-anim.webp', // <90 sway/groove: CSS variant until Studio render assigned
  'dance-mid': 'dance-anim.webp',  // 90-125 bounce: v3 sprite loop
  'dance-fast': 'dance-anim.webp', // >125 hype/jump: CSS variant until Studio render assigned
  waking: 'waking.webm',
  // v5.3 Animation Studio assignable states (defaults until a render is assigned)
  sleepy: 'idle.webm',
  drag: 'waking.webm',
  startup: 'waking.webm',
  // v5.5.11: transient state the idle animation engine points at the
  // picked pool clip; never a resting state.
  'idle-clip': 'idle.webm',
};
// v5.3: Animation Studio assignments override built-in clips per state.
// Values are absolute paths under %APPDATA%\MochaDesktop\animations\.
let clipAssignments = {};
function applyClipAssignments(assignments) {
  if (!assignments || typeof assignments !== 'object') return;
  clipAssignments = assignments;
  for (const [state, entry] of Object.entries(assignments)) {
    const file = typeof entry === 'string' ? entry : entry && (entry.file || entry.path);
    if (file && state in CLIPS) CLIPS[state] = file;
  }
  // v5.5.11: idle-tier assignments join the idle pool (see idle engine).
  if (typeof rebuildIdlePool === 'function') rebuildIdlePool();
  // If the visible state just got a new clip, swap to it live.
  if (assignments[currentState]) playState(currentState, { force: true });
}

const QUIPS = [
  'Coffee. COFFEE. Look at me. ☕️',
  'I\'m not procrastinating, I\'m ✨supervising✨.',
  'That code isn\'t going to write itself. Well. I might.',
  'Hydrate. Yes, you. I saw that.',
  'We ball. But make it Y2K.',
  'One yes is all we need, remember?',
  'Drag me somewhere with a view next time.',
  'Bangs: covering forehead. Standards: covering everything else.',
  'You clicked me, so legally this is a meeting now.',
  'Luck rewards the moving man. Keep moving.',
  'I live on your desktop now. Rent is due in compliments.',
  'That\'s my working face. The laptop does the rest.',
];

const GREETINGS = {
  morning: 'Morning, Coffee ☕️ I woke up cute, obviously. What are we building?',
  day: 'Hey Coffee ☕️ I\'m on your desktop now. Talk to me in the bubble.',
  evening: 'Evening, Coffee ☕️ Still here, still cute. What\'s next?',
  night: 'It\'s late, Coffee… I\'m sleepy but I\'m not leaving. One more thing, then rest?',
};
// v5.5.19: the Voice Lab "Pre-cache voice lines" run must include the
// startup greetings — voice-local.js folds window.MOCHA_EXTRA_VOICE_LINES
// into the pre-cache set alongside the MochaVoice banks.
window.MOCHA_EXTRA_VOICE_LINES = Object.values(GREETINGS);

const $ = (id) => document.getElementById(id);
const appEl = $('app');
const bubbleEl = $('bubble');
const messageEl = $('message');
const statusEl = $('status-line');
const promptEl = $('prompt');
const sendBtn = $('send');
const stillEl = $('still');
const walkEl = $('walk-cycle');
const skipEl = $('skip-cycle');
const danceImg = $('dance-cycle');
const zzzEl = $('zzz');
const stateDot = $('state-dot');
const videos = [$('video-a'), $('video-b')];

let assetsBase = '';
let currentState = 'waking';
let activeVideo = 0;
let pendingCount = 0;
let manualUntil = 0;       // tray-chosen animation holds briefly
let burstTimer = null;
let pendingTimer = null;
let quipIndex = Math.floor(Math.random() * QUIPS.length);
let sleepy = false;
let activityStatus = 'disconnected';
let unreadCount = 0;
let attachment = null; // {name, dataUrl}
let bubbleWanted = true; // gremlin perch tucks bubble temporarily
let fullBodyOn = true;
let currentScale = 1;
let initGremlin = null;

function assetUrl(file) {
  // Built-in clips are bare filenames under assets/; studio assignments are
  // absolute paths (Windows or POSIX) or already file:// URLs.
  if (/^file:\/\//i.test(file)) return file;
  const isAbs = /^[a-zA-Z]:[\\/]/.test(file) || file.startsWith('/');
  const p = (isAbs ? file : assetsBase + '/' + file).replace(/\\/g, '/');
  // v5.5: never percent-encode the Windows drive colon (C%3A broke installed
  // build asset loads -> invisible Mocha). Encode segments, keep "C:" intact.
  const segs = p.split('/').map((seg, i) =>
    (i === 0 && /^[a-zA-Z]:$/.test(seg)) ? seg : encodeURIComponent(seg));
  return 'file://' + (p.startsWith('/') ? '' : '/') + segs.join('/');
}

function isSleepyHour(d = new Date()) {
  const h = d.getHours();
  return h >= 23 || h < 5;
}

function setMessage(text, { thinking = false } = {}) {
  messageEl.textContent = text;
  messageEl.classList.toggle('thinking', thinking);
  messageEl.scrollTop = 0;
  // Idea batch R: emotion expressions classify displayed reply text.
  if (window.MochaIdeasR) window.MochaIdeasR.onText(text);
}

function setStatus(text) {
  statusEl.textContent = text || '';
}

/* v5.5.2 ephemeral speech bubble: quips/speech pop near her, auto-dismiss
 * (tray-configurable, default 8s, 0=sticky), fade out, click dismisses,
 * queue max 2. Prompt/input bubble stays separate and persistent.
 * DND suppresses (main also gates mocha:quip; this covers local quips). */
let speechSeconds = 8;
let speechDnd = false;
const speechQueue = [];
let speechTimer = null;
let speechCurrent = null;
function showSpeech(text, opts = {}) {
  // Idea batch R: emotion expressions classify quip/speech text too.
  if (text && window.MochaIdeasR) window.MochaIdeasR.onText(text);
  if (!text || speechDnd) return;
  if (speechQueue.length >= 2) speechQueue.shift();
  speechQueue.push({ text: String(text), reply: !!opts.reply });
  if (!speechCurrent) nextSpeech();
}
function nextSpeech() {
  const el = $('speech'); if (!el) return;
  speechCurrent = speechQueue.shift() || null;
  clearTimeout(speechTimer);
  if (!speechCurrent) { el.classList.remove('show'); el.hidden = true; return; }
  $('speech-text').textContent = speechCurrent.text;
  $('speech-expand').hidden = !speechCurrent.reply;
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('show'));
  if (speechSeconds > 0) {
    speechTimer = setTimeout(dismissSpeech, speechSeconds * 1000);
  }
}
function dismissSpeech() {
  const el = $('speech'); if (!el || !speechCurrent) return;
  clearTimeout(speechTimer);
  el.classList.add('fading'); el.classList.remove('show');
  setTimeout(() => { el.classList.remove('fading'); speechCurrent = null; nextSpeech(); }, 360);
}
document.addEventListener('DOMContentLoaded', () => {
  const el = $('speech');
  if (el) el.addEventListener('click', (e) => {
    if (e.target.id === 'speech-expand') {
      bubbleEl.classList.remove('hidden');
      if (window.mocha.markRead) window.mocha.markRead();
      taskCenter.hidden = false;
    }
    dismissSpeech();
  });
});
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:speech-duration', (sec) => { speechSeconds = Number(sec) || 0; });
  window.mocha.on('mocha:privacy', (p) => { if (p) speechDnd = !!p.dnd; if (p && typeof p.deepSleep === 'boolean') idleAnim.deepSleep = p.deepSleep; if (speechDnd) { speechQueue.length = 0; dismissSpeech(); } });
}

/* v5: Piper local voice when ready, speechSynthesis otherwise. */
function speakMocha(event, text, opts) {
  if (window.mochaVoiceLocal
      && (mochaVoiceLocal.getState().piperReady
        || mochaVoiceLocal.getState().voiceLabReady)) {
    return mochaVoiceLocal.speakLine(event, text, opts);
  }
  if (window.MochaVoice) return MochaVoice.speak(event, text, opts);
  return false;
}

/* Animation state machine: exactly ONE visible layer at a time.
 * The still image is only a fallback before first clip / on clip error —
 * it must hide once a clip is active or she doubles (still behind a
 * transparent clip in a different pose). Generation token kills stale
 * canplay races from rapid switches (sit/perch/dance/drag interrupts).
 *
 * Priority: drag transform > interaction override (poke/burst/manual,
 * resumes after ~3.5s) > music dance > underlying (working if a prompt
 * is pending, else activity/idle/sleepy). Interactions are temporary:
 * after they end she returns to whatever she was doing before. */
let animGen = 0;
let musicDancing = false;
let forcedDance = false; // v5.5.2 tray/Ctrl+Shift+D manual dance
let danceTier = 'mid';
function danceState() { return 'dance-' + danceTier; }
let overrideUntil = 0;
let resumeTimer = null;
const RESUME_DELAY_MS = 3500;

function underlyingState() {
  if (pendingCount > 0) return 'working';
  if (musicDancing || forcedDance) return danceState();
  const map = typeof ACTIVITY_ANIM !== 'undefined' ? ACTIVITY_ANIM : null;
  const base = map && map[activityStatus] && map[activityStatus] !== 'milestone'
    ? map[activityStatus] : 'idle';
  // Assigned sleepy render takes over late-night idle.
  if (base === 'idle' && sleepy && clipAssignments.sleepy) return 'sleepy';
  return base;
}
function scheduleResume(delayMs) {
  overrideUntil = Date.now() + (delayMs || RESUME_DELAY_MS);
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    overrideUntil = 0;
    if (!dragPhys.active) playState(underlyingState());
  }, delayMs || RESUME_DELAY_MS);
}
/* v5.5.10 — Coffee's toggle spec, no legs-layer composite in EITHER mode:
 *  - Full-body ON  = the genuine full-body assets only (mocha-still.webp —
 *    the same full-body still from the initial correct sighting — plus the
 *    full-body dance clip). Waist-up state clips are NOT composited with a
 *    legs layer; states without a genuine full-body clip show the full-body
 *    still. Studio-assigned clips are genuine single assets and still play.
 *  - Full-body OFF = waist-up presentation (perch stage, clips cropped
 *    waist-up, still cropped waist-up). No legs layer either. */
const WAIST_UP_STATES = ['idle', 'working', 'making', 'milestone', 'waking', 'sleepy', 'drag'];
function playState(state, { force = false } = {}) {
  if (!CLIPS[state]) return;
  if (state === currentState && !force
      && videos[activeVideo].classList.contains('active')) { applyRate(); return; }
  const gen = ++animGen;
  currentState = state;
  // v5.5: dance clip is alpha-keyed transparent WebM — no stage card.
  $('stage').classList.remove('dance-stage');
  const isDance = state.startsWith('dance');
  $('stage').classList.toggle('full-body', fullBodyOn);
  $('stage').classList.toggle('dance-full', isDance);
  if (fullBodyOn && WAIST_UP_STATES.includes(state) && !clipAssignments[state]) {
    // Genuine full-body mode: the full-body still IS standard Mocha for
    // states that only exist as waist-up clips. No composite, no seam.
    videos.forEach((v) => { v.classList.remove('active'); v.pause(); });
    danceImg.classList.remove('active');
    stillEl.style.opacity = '1';
    updateBubbleAnchor();
    const conf0 = $('dance-confetti');
    if (conf0) conf0.hidden = state !== 'milestone';
    stateDot.className = state === 'working' || state === 'making'
      ? 'working'
      : state === 'milestone' ? 'milestone' : '';
    stateDot.title = state;
    return;
  }
  const conf = $('dance-confetti');
  if (conf) conf.hidden = !isDance;
  const assigned = clipAssignments[state];
  $('stage').classList.toggle('clip-blend-screen',
    !!(assigned && typeof assigned === 'object' && assigned.keyed === false));
  stateDot.className = state === 'working' || state === 'making'
    ? 'working'
    : state === 'milestone' ? 'milestone' : '';
  stateDot.title = state;

  // v5.5.19: image clips (animated WebP) — the dance v3 sprite loop.
  // A <video> can't play an animated WebP, so image clips get their own
  // layer, mirroring the walk/skip treatment. Tempo: the WebP's frame
  // timing is baked (12fps groove); BPM tiers still switch states and
  // the music engine's host bounce carries the tempo feel.
  if (/\.webp$/i.test(String(CLIPS[state] || ''))) {
    videos.forEach((v) => { v.classList.remove('active'); v.pause(); });
    const url = assetUrl(CLIPS[state]);
    if (danceImg.dataset.src !== url) {
      danceImg.dataset.src = url;
      danceImg.src = url; // (re)setting src restarts the loop cleanly
    }
    danceImg.classList.add('active');
    stillEl.style.opacity = '0'; // image clip owns the stage now
    updateBubbleAnchor();
    return;
  }
  danceImg.classList.remove('active');

  const next = videos[1 - activeVideo];
  const prev = videos[activeVideo];
  next.oncanplay = null;
  next.onerror = null;
  next.src = assetUrl(CLIPS[state]);
  next.loop = true;
  next.muted = true;
  const start = () => {
    if (gen !== animGen) return; // superseded switch: never stack layers
    videos.forEach((v) => { if (v !== next) v.classList.remove('active'); });
    next.classList.add('active');
    stillEl.style.opacity = '0'; // clip owns the stage now
    activeVideo = videos.indexOf(next);
    applyRate();
    updateBubbleAnchor();
    setTimeout(() => {
      if (gen === animGen && prev !== videos[activeVideo]) {
        prev.pause();
        prev.removeAttribute('src');
        prev.load();
      }
    }, 400);
  };
  next.oncanplay = start;
  next.onerror = () => {
    if (gen !== animGen) return;
    videos.forEach((v) => v.classList.remove('active'));
    stillEl.style.opacity = '1'; // fallback still, single layer
    updateBubbleAnchor();
  };
  next.play().catch(() => { /* autoplay muted should be fine */ });
  // Safety: if canplay already fired from cache, start on next frame.
  if (next.readyState >= 3) requestAnimationFrame(start);
}

function applyRate() {
  const v = videos[activeVideo];
  v.playbackRate = sleepy && currentState === 'idle' ? 0.55 : 1;
}

/* v5.5.18 — bubble anchor (Coffee: "the bubbles are a little high up").
 * In full-body mode the stage is 5:7 but the built-in assets are square
 * (clips 480×480 / 720×720, the old still 1600×1600): contain-fit anchors
 * them to the stage bottom, leaving an empty band above her head — and
 * the prompt bubble, pinned to the window top, floated far above her.
 * Now the bubble shifts down by the band height (via --bubble-shift,
 * which the ephemeral speech bubble and the Zzz also offset by) so it
 * hugs her head. Tall art (the new still, walk/skip cycles) fills the
 * stage, so the shift computes to 0 and nothing moves. Waist-up mode
 * is unchanged. */
function presentationAspect() {
  const stage = $('stage');
  if (stage.classList.contains('walking')) {
    const img = !skipEl.hidden ? skipEl : walkEl;
    if (img && img.naturalWidth > 0) return img.naturalWidth / img.naturalHeight;
  }
  if (danceImg && danceImg.classList.contains('active')
      && danceImg.naturalWidth > 0) {
    return danceImg.naturalWidth / danceImg.naturalHeight;
  }
  const v = videos[activeVideo];
  if (v && v.classList.contains('active') && v.videoWidth > 0) {
    return v.videoWidth / v.videoHeight;
  }
  if (stillEl && stillEl.naturalWidth > 0) return stillEl.naturalWidth / stillEl.naturalHeight;
  return null;
}
function updateBubbleAnchor() {
  let shift = 0;
  if (fullBodyOn) {
    const stage = $('stage');
    const aspect = presentationAspect();
    const sw = stage.clientWidth, sh = stage.clientHeight;
    if (aspect && sw > 0 && sh > 0) {
      const dispH = Math.min(sh, sw / aspect);
      shift = Math.max(0, Math.round(sh - dispH - 12)); // 12px: tail + breathing room
    }
  }
  document.documentElement.style.setProperty('--bubble-shift', shift + 'px');
}

function restingState() {
  return underlyingState();
}

function burst(state, ms, then) {
  clearTimeout(burstTimer);
  playState(state, { force: true });
  burstTimer = setTimeout(() => {
    playState(then || underlyingState());
    scheduleResume(RESUME_DELAY_MS);
  }, ms);
  overrideUntil = Date.now() + ms + RESUME_DELAY_MS;
}

/* ================= v5.5.11 rarity-weighted idle animations =================
 * In full-body mode the resting presentation is the still — she stands but
 * doesn't move. This engine fixes that: every random 20–60s (configurable)
 * she plays ONE clip from a rarity-weighted pool, then settles back to the
 * still/breathing. Tiers: common 70% · uncommon 22% · rare 8%. No
 * immediate repeats. Studio renders assigned to idle-common /
 * idle-uncommon / idle-rare join that tier's pool (and are favoured 2:1
 * inside it — Coffee rendered them on purpose).
 *
 * Gates (all must pass): feature enabled · resting state is idle (no
 * prompt pending, no music dance — dancing always wins — no manual
 * override) · not typing in the prompt · not dragging · DND off · gaming
 * perf mode off · not deep-sleep (activity 'sleepy' / privacy flag) ·
 * document visible. */
const IDLE_TIER_WEIGHTS = { common: 70, uncommon: 22, rare: 8 };
const IDLE_POOL_BUILTINS = {
  common: [
    { id: 'builtin-sway', label: 'Idle sway', kind: 'clip', file: 'idle.webm', maxMs: 8000 },
    { id: 'builtin-stretch', label: 'Stretch', kind: 'clip', file: 'waking.webm', maxMs: 8000 },
  ],
  uncommon: [],
  rare: [
    { id: 'builtin-dance-burst', label: 'Mini dance burst', kind: 'clip', file: 'dance-anim.webp', maxMs: 5000 },
    { id: 'builtin-eat', label: 'Snack break', kind: 'overlay', overlay: 'eat', maxMs: 5200 },
    { id: 'builtin-parade', label: 'Cat parade peek', kind: 'overlay', overlay: 'parade', maxMs: 6000 },
  ],
};
let idlePool = { common: [], uncommon: [], rare: [] };
function rebuildIdlePool() {
  idlePool = { common: [], uncommon: [], rare: [] };
  for (const tier of Object.keys(IDLE_POOL_BUILTINS)) {
    for (const e of IDLE_POOL_BUILTINS[tier]) idlePool[tier].push({ ...e, weight: 1 });
    const asg = clipAssignments['idle-' + tier];
    const file = typeof asg === 'string' ? asg : asg && (asg.file || asg.path);
    if (file) {
      idlePool[tier].push({
        id: 'studio-' + tier, label: 'Studio render', kind: 'clip',
        file, maxMs: 12000, weight: 2,
      });
    }
  }
}
rebuildIdlePool();

const idleAnim = {
  enabled: true, minSec: 20, maxSec: 60,
  timer: null, playing: false, lastId: '', finishTimer: null, deepSleep: false,
};
function pickIdleEntry(rng) {
  const rand = typeof rng === 'function' ? rng : Math.random;
  // Weighted tier pick among NON-EMPTY tiers only.
  const tiers = Object.keys(IDLE_TIER_WEIGHTS)
    .filter((t) => idlePool[t] && idlePool[t].length);
  if (!tiers.length) return null;
  let total = 0;
  for (const t of tiers) total += IDLE_TIER_WEIGHTS[t];
  let roll = rand() * total;
  let tier = tiers[tiers.length - 1];
  for (const t of tiers) { roll -= IDLE_TIER_WEIGHTS[t]; if (roll <= 0) { tier = t; break; } }
  let entries = idlePool[tier];
  // No immediate repeats when the tier offers a choice.
  if (entries.length > 1) {
    const fresh = entries.filter((e) => e.id !== idleAnim.lastId);
    if (fresh.length) entries = fresh;
  }
  let wTotal = 0;
  for (const e of entries) wTotal += e.weight || 1;
  let wRoll = rand() * wTotal;
  for (const e of entries) { wRoll -= (e.weight || 1); if (wRoll <= 0) return e; }
  return entries[entries.length - 1];
}
function idleAnimAllowed() {
  if (!idleAnim.enabled || idleAnim.playing) return false;
  if (document.hidden) return false;
  if (document.body.classList.contains('perf-mode')) return false; // gaming/DND freeze
  if (speechDnd) return false;                                     // DND
  if (idleAnim.deepSleep || activityStatus === 'sleepy') return false; // deep sleep
  if (dragPhys.active) return false;
  if (Date.now() < overrideUntil) return false;                     // burst/manual override
  if (document.activeElement === promptEl || !!promptEl.value.trim()) return false; // typing
  return underlyingState() === 'idle'; // covers pending prompts + music dance (dance wins)
}
function scheduleIdleClip() {
  clearTimeout(idleAnim.timer);
  if (!idleAnim.enabled) return;
  const lo = Math.max(5, idleAnim.minSec);
  const hi = Math.max(lo, idleAnim.maxSec);
  const delay = (lo + Math.random() * (hi - lo)) * 1000;
  idleAnim.timer = setTimeout(idleAnimTick, delay);
}
function idleAnimTick() {
  if (!idleAnim.enabled) return;
  if (!idleAnimAllowed()) { scheduleIdleClip(); return; }
  const entry = pickIdleEntry();
  if (!entry) { scheduleIdleClip(); return; }
  playIdleEntry(entry);
}
function playIdleEntry(entry) {
  idleAnim.playing = true;
  idleAnim.lastId = entry.id;
  clearTimeout(idleAnim.finishTimer);
  if (entry.kind === 'overlay') {
    let fired = false;
    try {
      if (entry.overlay === 'eat' && window.MochaIdeasR && window.MochaIdeasR.doEat) {
        window.MochaIdeasR.doEat(); fired = true;
      } else if (entry.overlay === 'parade' && window.MochaGremlin
          && window.MochaGremlin.catParade) {
        fired = window.MochaGremlin.catParade('idle-peek') !== false;
      }
    } catch (_) { fired = false; }
    if (!fired) { idleAnim.playing = false; scheduleIdleClip(); return; }
    idleAnim.finishTimer = setTimeout(finishIdleClip, entry.maxMs || 5000);
    return;
  }
  CLIPS['idle-clip'] = entry.file;
  playState('idle-clip', { force: true });
  // One-shot: un-loop the active clip once it is actually running; the
  // 'ended' listener (registered once below) finishes the cycle. The
  // maxMs timeout is the backstop for clips that loop anyway.
  const unloop = setInterval(() => {
    if (currentState !== 'idle-clip') { clearInterval(unloop); return; }
    const v = videos[activeVideo];
    if (v && v.classList.contains('active') && v.readyState >= 2) {
      v.loop = false;
      clearInterval(unloop);
    }
  }, 150);
  idleAnim.finishTimer = setTimeout(finishIdleClip, entry.maxMs || 8000);
}
function finishIdleClip() {
  clearTimeout(idleAnim.finishTimer);
  if (!idleAnim.playing) return;
  idleAnim.playing = false;
  // Only restore if the idle clip still owns the stage — a prompt, a
  // dance or a drag may have taken over meanwhile.
  if (currentState === 'idle-clip') playState(underlyingState(), { force: true });
  scheduleIdleClip();
}
videos.forEach((v) => v.addEventListener('ended', () => {
  if (idleAnim.playing && currentState === 'idle-clip') finishIdleClip();
}));
/* v5.5.18 bubble anchor: recompute once the presentation's intrinsic
 * size is known (still/outfit art load, clip metadata arrival). */
if (stillEl) stillEl.addEventListener('load', updateBubbleAnchor);
if (danceImg) danceImg.addEventListener('load', updateBubbleAnchor);
videos.forEach((v) => v.addEventListener('loadedmetadata', updateBubbleAnchor));
function applyIdleAnimConfig(cfg) {
  if (!cfg) return;
  if (typeof cfg.enabled === 'boolean') idleAnim.enabled = cfg.enabled;
  if (Number.isFinite(cfg.minSec)) idleAnim.minSec = Math.min(600, Math.max(5, cfg.minSec));
  if (Number.isFinite(cfg.maxSec)) idleAnim.maxSec = Math.min(900, Math.max(5, cfg.maxSec));
  if (idleAnim.maxSec < idleAnim.minSec) idleAnim.maxSec = idleAnim.minSec;
  if (!idleAnim.enabled) {
    clearTimeout(idleAnim.timer);
    if (idleAnim.playing && currentState === 'idle-clip') finishIdleClip();
  } else {
    scheduleIdleClip();
  }
}
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:idle-anim-config', applyIdleAnimConfig);
}
// v5.5.11: confetti-dot backdrop is opt-in (tray "Confetti dots",
// default OFF → soft gradient wash in styles.css).
function applyConfettiDots(on) {
  const st = $('stage');
  if (st) st.classList.toggle('dots-on', on === true);
}
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:confetti-dots', (p) => applyConfettiDots(p && p.on));
}
window.MochaIdleAnim = {
  pool: () => JSON.parse(JSON.stringify(idlePool)),
  _test: { pickIdleEntry, idleAnimAllowed, applyIdleAnimConfig, rebuildIdlePool },
};

function refreshSleepy() {
  sleepy = isSleepyHour();
  zzzEl.hidden = !sleepy;
  applyRate();
}

/* ---------- prompt flow ---------- */
async function sendPrompt() {
  const text = promptEl.value.trim();
  if (!text && !attachment) return;
  if (text && !attachment && window.MochaImageGen
      && window.MochaImageGen.tryHandleBubbleText(text)) {
    promptEl.value = '';
    return; // handled locally on the GPU; never sent to the bridge
  }
  if (text && !attachment && window.mochaBrainLocal) {
    // Hybrid routing + local:/cloud: prefix override (main classifies).
    let route = null;
    try { route = await window.mocha.brainRoute({ text }); } catch (_) {}
    if (route && route.route === 'local'
        && mochaBrainLocal.getState().mode === 'hybrid'
        && !mochaBrainLocal.getState().ready) {
      route = { route: 'cloud', text: route.text }; // hybrid fallback
    }
    if (route && route.route === 'local') {
      promptEl.value = '';
      playState('working');
      const res = await mochaBrainLocal.ask(route.text); // streams, labeled local
      playState(res && res.ok ? 'milestone' : 'idle');
      return;
    }
    if (route && (route.text !== text || mochaBrainLocal.getState().mode === 'hybrid')) {
      // cloud: prefix stripped before bridge
      promptEl.value = '';
      pendingCount += 1;
      playState('working');
      setMessage('On it', { thinking: true });
      await window.mocha.sendPrompt({ text: route.text, image: null });
      return;
    }
  }
  const image = attachment;
  promptEl.value = '';
  clearAttachment();
  pendingCount += 1;
  playState('working');
  setMessage('On it', { thinking: true });
  setStatus('');
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    if (pendingCount > 0) {
      setStatus('Still working on it in the background — I\'ll pop the reply here when it lands.');
    }
  }, 90000);
  await window.mocha.sendPrompt({ text, image });
}

sendBtn.addEventListener('click', sendPrompt);
promptEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendPrompt();
  }
});
$('open-muse').addEventListener('click', () => window.mocha.openMuse());

window.mocha.on('mocha:prompt-ack', ({ message, pendingCount: count }) => {
  pendingCount = count;
  setMessage(message);
  playState(restingState());
});

window.mocha.on('mocha:reply', ({ text, pendingCount: count, seenNow }) => {
  pendingCount = count;
  clearTimeout(pendingTimer);
  setStatus('');
  setMessage(text);
  showSpeech(text.length > 140 ? text.slice(0, 140) + '…' : text, { reply: true });
  if (seenNow !== false) bubbleEl.classList.remove('hidden');
  burst('milestone', 3200);
  if (window.MochaVoice) speakMocha('reply');
  if (!initGremlin || initGremlin.catParadeOnReply !== false) {
    window.dispatchEvent(new CustomEvent('mocha:celebrate', { detail: { reason: 'reply' } }));
  }
});

window.mocha.on('mocha:animate', ({ state, manual }) => {
  if (manual) manualUntil = Date.now() + 15000;
  if (state === 'dancing') { // tray Dance test: tier clip + confetti
    playState(danceState(), { force: true });
    scheduleResume(8000);
  } else if (state === 'milestone' || state === 'waking') burst(state, 3200);
  else {
    playState(state, { force: true });
    scheduleResume(RESUME_DELAY_MS); // sit/perch/wander interrupt, then resume
  }
});

window.mocha.on('mocha:force-dance', () => {
  forcedDance = !forcedDance;
  if (forcedDance) { playState(danceState(), { force: true }); showSpeech('Dance break ♪'); }
  else playState(underlyingState(), { force: true });
});
setInterval(() => { // forced dance yields to typing/prompt
  if (forcedDance && (pendingCount > 0 || promptEl.value.trim())) {
    forcedDance = false; playState(underlyingState(), { force: true });
  }
}, 1000);
window.mocha.on('mocha:perf-mode', ({ active }) => {
  if (active) forcedDance = false;
  // v5.4 gaming/DND: freeze clips near-zero GPU; resume cleanly after.
  document.body.classList.toggle('perf-mode', !!active);
  videos.forEach((v) => { if (active) v.pause(); });
  if (!active) playState(restingState(), { force: true });
});

window.mocha.on('mocha:studio-assignments', (assignments) => {
  applyClipAssignments(assignments);
});

window.mocha.on('mocha:bubble', (visible) => {
  bubbleWanted = visible;
  bubbleEl.classList.toggle('hidden', !visible);
  renderBubbleEye(visible);
  if (visible) { promptEl.focus(); window.mocha.markRead(); }
});

/* Wardrobe Wear This: swap the still (and idle presentation, which is the
 * still in full-body mode) to the worn outfit's art immediately. Animated
 * state clips stay Signature until a Studio render is assigned. */
window.mocha.on('mocha:outfit', (payload) => {
  if (!payload || !payload.stillDataUrl) return;
  stillEl.dataset.fallback = '';
  stillEl.src = payload.stillDataUrl;
});

window.mocha.on('mocha:size', (key) => {
  appEl.className = 'size-' + key;
});

window.mocha.on('mocha:status', (text) => {
  if (text) setStatus(text);
});

window.mocha.on('mocha:restored', ({ pendingCount: count }) => {
  pendingCount = count;
  playState('working');
  setStatus(count === 1
    ? 'Picking back up: 1 prompt from before is still queued — I\'m watching for the reply.'
    : `Picking back up: ${count} prompts from before are still queued — I'm watching for replies.`);
});

// Ctrl+Q while the bubble is focused = full clean exit (same as tray Quit).
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'q') {
    e.preventDefault();
    window.mocha.quit();
  }
});

/* ---------- drag + click quips ---------- */
/* v5.2 drag animation: she dangles from the cursor — pendulum swing driven
 * by drag velocity/acceleration, legs-kick wobble, stretch while held,
 * landing squash + annoyed-cute quip on drop. CSS transform physics on the
 * existing clip (no new asset needed); transform-origin at the grab point
 * near her head so the body swings below it like she's held by the scruff. */
const DRAG_QUIPS = [
  'put me DOWN 😭',
  'COFFEE. I am not luggage!!',
  'Okay okay I\'m awake, I\'m AWAKE 😭',
  'The disrespect?? In my own desktop??',
  'I have legs for a reason, sir.',
  'Dizzy. I\'m dizzy. Happy now?',
  'You drag me like a browser tab 😭',
  'Fine. FINE. New spot. I like it here actually.',
];
let dragQuipIndex = Math.floor(Math.random() * DRAG_QUIPS.length);
const dragPhys = { active: false, angle: 0, angVel: 0, velX: 0, velY: 0, raf: 0, lastT: 0, moved: 0 };
function dragPhysicsFrame(t) {
  const stage = $('stage');
  const dt = Math.min(0.05, (t - dragPhys.lastT) / 1000 || 0.016);
  dragPhys.lastT = t;
  // Pendulum: gravity pulls to vertical, drag velocity kicks it sideways.
  const gravity = -28 * Math.sin(dragPhys.angle);
  const damping = -3.2 * dragPhys.angVel;
  dragPhys.angVel += (gravity + damping) * dt;
  dragPhys.angle += dragPhys.angVel * dt;
  dragPhys.velX *= Math.exp(-dt / 0.12);
  dragPhys.velY *= Math.exp(-dt / 0.12);
  const kick = Math.sin(t / 90) * Math.min(1, Math.abs(dragPhys.velX) / 900 + 0.25); // legs kicking
  const stretch = 1 + Math.min(0.06, Math.abs(dragPhys.velY) / 9000);
  const squashX = 1 - (stretch - 1) * 0.6 + kick * 0.012;
  stage.style.transformOrigin = '50% 12%';
  stage.style.transform =
    'rotate(' + (dragPhys.angle * 57.3).toFixed(2) + 'deg)'
    + ' scale(' + squashX.toFixed(3) + ', ' + stretch.toFixed(3) + ')'
    + ' translateY(' + (kick * 3).toFixed(1) + 'px)';
  if (dragPhys.active || Math.abs(dragPhys.angle) > 0.004 || Math.abs(dragPhys.angVel) > 0.02) {
    dragPhys.raf = requestAnimationFrame(dragPhysicsFrame);
  } else {
    stage.style.transform = '';
    stage.style.transformOrigin = '';
    stage.classList.remove('dragging');
  }
}
function dragStart() {
  dragPhys.active = true;
  dragPhys.moved = 0;
  $('stage').classList.add('dragging');
  cancelAnimationFrame(dragPhys.raf);
  dragPhys.lastT = performance.now();
  dragPhys.raf = requestAnimationFrame(dragPhysicsFrame);
}
function dragMove(dx, dy, dtMs) {
  dragPhys.moved += Math.abs(dx) + Math.abs(dy);
  const dt = Math.max(dtMs, 1) / 1000;
  const vx = dx / dt; const vy = dy / dt;
  // Acceleration of the hand torques the pendulum (swing opposite travel).
  dragPhys.angVel += ((vx - dragPhys.velX) / 2600) * -1;
  dragPhys.angVel = Math.max(-6, Math.min(6, dragPhys.angVel));
  dragPhys.velX = vx; dragPhys.velY = vy;
}
function dragEnd() {
  dragPhys.active = false;
  const stage = $('stage');
  if (dragPhys.moved >= 40) {
    // Landing squash + quip (only for a real drag, not a click).
    stage.classList.remove('landing');
    void stage.offsetWidth;
    stage.classList.add('landing');
    setTimeout(() => stage.classList.remove('landing'), 550);
    if (pendingCount === 0 && document.activeElement !== promptEl) {
      showSpeech(DRAG_QUIPS[dragQuipIndex % DRAG_QUIPS.length]);
      dragQuipIndex += 1;
    }
    scheduleResume(RESUME_DELAY_MS); // back to working/idle/music after play
  }
}
function makeDraggable(el, { onClick } = {}) {
  let dragging = false;
  let moved = 0;
  let lastX = 0;
  let lastY = 0;
  let lastT = 0;
  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    moved = 0;
    if (window.MochaGremlin) window.MochaGremlin.notifyUserDrag();
    lastX = e.screenX;
    lastY = e.screenY;
    lastT = performance.now();
    dragStart();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.screenX - lastX;
    const dy = e.screenY - lastY;
    if (dx || dy) {
      moved += Math.abs(dx) + Math.abs(dy);
      lastX = e.screenX;
      lastY = e.screenY;
      const t = performance.now();
      dragMove(dx, dy, t - lastT);
      lastT = t;
      window.mocha.drag(dx, dy);
    }
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    window.mocha.dragEnd();
    dragEnd();
    if (moved < 6 && onClick) onClick();
  });
}

makeDraggable($('stage'), {
  onClick: () => {
    // Idea batch R: a head-pat click already fired its own quip/effects.
    if (window.MochaIdeasR && window.MochaIdeasR.consumePat()) return;
    showSpeech(QUIPS[quipIndex % QUIPS.length]);
    quipIndex += 1;
    if (pendingCount === 0 && Date.now() > manualUntil) burst('milestone', 2400);
  },
});
makeDraggable($('bubble-header'));

document.addEventListener('contextmenu', (e) => {
  if (e.target === promptEl) return; // keep text-field menu
  e.preventDefault();
  window.mocha.contextMenu();
});

/* ---------- boot ---------- */
(async () => {
  const init = await window.mocha.init();
  initGremlin = init.gremlin || null;
  assetsBase = init.assetsDir;
  if (window.MochaVoice) {
    MochaVoice.init({
      enabled: !init.voice || init.voice.enabled,
      volume: init.voice ? init.voice.volume : 0.8,
      quietHours: !init.voice || init.voice.quietHours,
      isTyping: () => document.activeElement === promptEl || !!promptEl.value.trim(),
    });
  }
  if (window.MochaWeather) {
    MochaWeather.init($('stage'), { enabled: init.weatherWindow !== false, showTemp: false });
  }
  initMusic(init.music || {});
  initGremlinModule(init.gremlin || {});
  initGooseModule(init.goose || {});
  if (window.mochaVoiceLocal) {
    mochaVoiceLocal.init({
      bridge: window.mocha,
      promptEl,
      micBtn: $('mic'),
      setStatus,
      enabled: !init.voice || init.voice.enabled,
      volume: init.voice ? init.voice.volume : 0.8,
      quietHours: !init.voice || init.voice.quietHours,
      wakeEnabled: !!(init.voiceLocal && init.voiceLocal.wakeEnabled),
      onWake: () => { playState('waking'); },
    });
  }
  if (window.mochaBrainLocal) {
    mochaBrainLocal.init({
      bridge: window.mocha,
      setMessage,
      setStatus,
      mode: init.brain && init.brain.mode,
    });
  }
  if (window.MochaImageGen) {
    window.MochaImageGen.init({
      say: (text) => showSpeech(text),
      setStatus,
      request: (req) => window.mocha.imageGenRequest(req),
      detect: () => window.mocha.imageGenDetect(),
      openFolder: () => window.mocha.imageGenOpenFolder(),
      onEvent: (cb) => window.mocha.on('mocha:image-gen', cb),
    });
  }
  if (window.MochaGameCommentary) {
    window.MochaGameCommentary.init({
      say: (text) => showSpeech(text),
      isBusy: () => document.activeElement === promptEl
        || !!promptEl.value.trim() || pendingCount > 0,
      onEvent: (cb) => window.mocha.on('mocha:game-commentary', cb),
      catParade: (reason) => {
        if (window.MochaGremlin) window.MochaGremlin.catParade(reason || 'game-win');
      },
      voice: (event, text) => speakMocha(event, text),
      manual: (action, game) => window.mocha.gameCommentaryManual(action, game),
      setEnabled: (enabled) => window.mocha.gameCommentarySetEnabled(enabled),
      getState: () => window.mocha.gameCommentaryState(),
    });
  }
  appEl.className = 'size-' + init.size;
  bubbleEl.classList.toggle('hidden', !init.bubbleVisible);
  if (init.studioAssignments) applyClipAssignments(init.studioAssignments);
  stillEl.onerror = () => {
    if (!stillEl.dataset.fallback) {
      stillEl.dataset.fallback = '1';
      stillEl.src = '../assets/mocha-still.webp'; // asar-relative fallback
    } else { stillEl.style.visibility = 'hidden'; } // never broken-image icon
  };
  stillEl.src = init.stillDataUrl || assetUrl('mocha-still.webp');
  if (walkEl) { // v5.5.11 walk cycle (ships in clips-pack overlay)
    walkEl.onload = () => { walkEl.dataset.ok = '1'; };
    walkEl.onerror = () => { walkEl.hidden = true; };
    walkEl.src = assetUrl('walk-anim.webp');
  }
  if (skipEl) { // v5.5.13 skip cycle v2 (clips-pack overlay)
    skipEl.onload = () => { skipEl.dataset.ok = '1'; };
    skipEl.onerror = () => { skipEl.hidden = true; };
    skipEl.src = assetUrl('skip-anim.webp');
  }
  if (init.layout) applyLayout(init.layout);
  if (window.ResizeObserver) {
    new ResizeObserver(() => {
      if (!bubbleEl.classList.contains('hidden')) {
        window.mocha.reportBubbleHeight(bubbleEl.offsetHeight);
      }
    }).observe(bubbleEl);
  }
  renderBubbleEye(init.bubbleVisible !== false);
  if (init.activity) renderActivity(init.activity);
  renderUnread(init.unreadCount || 0, false);
  if (typeof init.speechBubbleSeconds === 'number') speechSeconds = init.speechBubbleSeconds;
  if (init.privacy) speechDnd = !!init.privacy.dnd;
  // v5.5.11 idle animations: config from main (tray toggle + interval).
  if (init.idleAnim) applyIdleAnimConfig(init.idleAnim);
  applyConfettiDots(init.confettiDots === true);
  scheduleIdleClip();

  refreshSleepy();
  setInterval(refreshSleepy, 60000);

  const hour = new Date().getHours();
  const greeting = sleepy ? GREETINGS.night
    : hour < 12 ? GREETINGS.morning
    : hour < 18 ? GREETINGS.day
    : GREETINGS.evening;
  setMessage(greeting);
  if (window.MochaVoice) {
    const bootHour = new Date().getHours();
    if (bootHour >= 7 && bootHour < 23) speakMocha('wake');
    else if (sleepy) speakMocha('goodnight', null, { userInitiated: true });
  }
  if (!init.bridgeConfigured) {
    setStatus('Bridge not set up: tray menu → "Bridge setup / reconnect" once, then prompts run silently.');
  } else if (init.pendingCount > 0) {
    pendingCount = init.pendingCount;
  }

  playState('waking', { force: true });
  burstTimer = setTimeout(() => playState(restingState()), 3400);
  promptEl.focus();
})();

function applyLayout(layout) {
  if (!layout) return;
  const prevFullBody = fullBodyOn;
  fullBodyOn = layout.fullBody !== false;
  if (layout.scale) { currentScale = layout.scale;
    const sl = $('size-slider'); if (sl) sl.value = Math.round(currentScale * 100); }
  if (layout.stageHeight) {
    document.documentElement.style.setProperty('--stage-h', layout.stageHeight + 'px');
  }
  $('stage').classList.toggle('full-body', fullBodyOn);
  $('stage').classList.toggle('dance-full', currentState.startsWith('dance'));
  // A full-body toggle flip swaps the presentation (genuine full-body vs
  // waist-up): re-run the current state so it takes effect immediately.
  // Plain resizes must NOT restart clips, so only on an actual flip.
  if (currentState && prevFullBody !== fullBodyOn) playState(currentState, { force: true });
  updateBubbleAnchor();
}
window.mocha.on('mocha:layout', applyLayout);
/* v5.5 quick resize: corner drag, Ctrl+wheel, bubble slider.
 * Aspect locked by main geometry; full body preserved; scale persisted. */
(function initResize() {
  const clamp = (v) => Math.min(1.6, Math.max(0.7, v));
  let quipAt = 0;
  const preview = (scale, final) => {
    currentScale = clamp(scale);
    window.mocha.resize(currentScale, !!final);
    if (Date.now() - quipAt > 1200) {
      quipAt = Date.now();
      setStatus(currentScale >= 1.45 ? 'XL Mocha loading… 😭'
        : currentScale <= 0.8 ? 'tiny Mocha, still that girl'
        : 'sizing… ' + Math.round(currentScale * 100) + '%');
    }
  };
  const slider = $('size-slider');
  if (slider) {
    slider.addEventListener('input', () => preview(slider.value / 100, false));
    slider.addEventListener('change', () => preview(slider.value / 100, true));
  }
  const stage = $('stage');
  if (stage) stage.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    preview(currentScale + (e.deltaY < 0 ? 0.05 : -0.05), true);
  }, { passive: false });
  const handle = $('resize-handle');
  if (handle) handle.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX; const startY = e.clientY; const startScale = currentScale;
    const move = (ev) => preview(startScale + ((ev.clientX - startX) + (ev.clientY - startY)) / 420, false);
    const up = (ev) => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      preview(currentScale, true);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
})();
/* v5.5 mechanic update mode */
window.mocha.on('mocha:update-state', (u) => {
  const panel = $('update-panel'); const mech = $('mechanic');
  // Unmissable top progress bar: visible even with the bubble closed.
  const topBar = $('update-progress-top');
  if (topBar && u) {
    if (u.status === 'downloading') {
      const pct = Math.max(0, Math.min(100, Math.round(u.percent || 0)));
      topBar.hidden = false;
      $('update-progress-fill').style.width = pct + '%';
      $('update-progress-label').textContent = '🔧 updating to v' + (u.version || '') + '… ' + pct + '%';
    } else if (u.status === 'ready') {
      topBar.hidden = false;
      $('update-progress-fill').style.width = '100%';
      $('update-progress-label').textContent = '✅ update ready — restarting soon…';
      setTimeout(() => { topBar.hidden = true; }, 12000);
    } else if (u.status === 'up-to-date' || u.status === 'error' || u.status === 'idle') {
      topBar.hidden = true;
    }
  }
  if (!panel || !u) return;
  const typing = document.activeElement === promptEl && promptEl.value.trim();
  if (u.status === 'downloading') {
    mech.hidden = false; panel.hidden = false;
    $('update-actions').hidden = true;
    $('update-label').textContent = '🔧 upgrading myself… v' + (u.version || '');
    $('update-fill').style.width = (u.percent || 0) + '%';
    if (!typing && !u.busy) setState('working', { force: true });
  } else if (u.status === 'ready') {
    mech.hidden = false; panel.hidden = false;
    $('update-fill').style.width = '100%';
    $('update-label').textContent = 'Update v' + (u.version || '') + ' ready — restart me?';
    $('update-actions').hidden = !!(u.quiet || u.busy || typing);
    if (u.quiet) { const b = $('stage-badge'); if (b) { b.hidden = false; b.textContent = '↑'; } }
  } else if (u.status === 'up-to-date' || u.status === 'error') {
    mech.hidden = true; panel.hidden = true;
  }
});
const urBtn = $('update-restart'); const ulBtn = $('update-later');
if (urBtn) urBtn.addEventListener('click', async () => {
  const r = await window.mocha.updateRestart();
  if (!r || !r.ok) setStatus('Not restarting mid-task — finish up first, then hit Restart.');
});
if (ulBtn) ulBtn.addEventListener('click', () => {
  window.mocha.updateLater();
  $('update-panel').hidden = true; $('mechanic').hidden = true;
  setStatus('Okay, later. I install on quit, or tray → Restart to update.');
});
const dlCancelBtn = $('download-cancel');
if (dlCancelBtn) {
  dlCancelBtn.addEventListener('click', () => {
    window.mocha.cancelVoiceSetup();
    dlCancelBtn.hidden = true;
    setStatus('Download cancelled — partial file kept, setup resumes where it left off.');
  });
  window.mocha.on('mocha:voice-local-progress', (p) => {
    const active = p && p.phase !== 'done' && p.phase !== 'error';
    dlCancelBtn.hidden = !active;
  });
}
/* ---------- idea batch R bridge (renderer/ideas-r.js) ---------- */
/* Read-only access to the speech/busy state batch R needs; defined here
 * because showSpeech/speechDnd/pendingCount/dragPhys are renderer-local.
 * Closures run lazily at call time, after the whole script has loaded. */
window.MochaIdeasBridge = {
  showSpeech: (text) => showSpeech(text),
  isDnd: () => speechDnd,
  isBusy: () => pendingCount > 0 || dragPhys.active
    || document.activeElement === promptEl || !!promptEl.value.trim(),
};

/* ---------- behavior engine hooks ---------- */
const stageEl = $('stage');
window.mocha.on('mocha:quip', (text) => {
  // Ephemeral speech bubble: never steals the prompt bubble or typing.
  showSpeech(text);
  if (window.MochaVoice) speakMocha('idle', text);
});
/* v5.6 watch-together (YouTube): main sends {text, title, ts} — couch
 * commentary in the same ephemeral speech bubble, no voice line (she is
 * commenting, not announcing). */
window.mocha.on('mocha:watch', (payload) => {
  const text = payload && typeof payload.text === 'string' ? payload.text : '';
  if (text) showSpeech(text);
});
window.mocha.on('mocha:behavior', ({ flip, walking, moveType }) => {
  if (typeof flip === 'boolean') stageEl.classList.toggle('flipped', flip);
  if (typeof walking === 'boolean') {
    stageEl.classList.toggle('walking', walking);
    // v5.5.11/v5.5.13: real cycle frames while wandering (walk, or the
    // rarer skip when main's mischief-weighted pick calls for it). If the
    // wanted art is missing, fall back to the other cycle; if neither
    // loaded, keep the still visible (no-walk-art) — never invisible.
    let showEl = null;
    if (walking) {
      const want = moveType === 'skip' ? skipEl : walkEl;
      const other = moveType === 'skip' ? walkEl : skipEl;
      showEl = (want && want.dataset.ok === '1') ? want
        : (other && other.dataset.ok === '1' ? other : null);
    }
    if (walkEl) walkEl.hidden = showEl !== walkEl;
    if (skipEl) skipEl.hidden = showEl !== skipEl;
    stageEl.classList.toggle('no-walk-art', walking && !showEl);
    updateBubbleAnchor();
  }
});
function reportTyping() {
  window.mocha.typing(document.activeElement === promptEl, !!promptEl.value.trim());
}
promptEl.addEventListener('focus', reportTyping);
promptEl.addEventListener('blur', reportTyping);
promptEl.addEventListener('input', reportTyping);
document.addEventListener('mousedown', () => {
  idleAnim.deepSleep = false; // real interaction ends any deep-sleep pause
  window.mocha.interacted();
  if (window.MochaVoice) MochaVoice.noteInteraction();
  if (window.mochaVoiceLocal) mochaVoiceLocal.noteInteraction();
});

/* ---------- eye toggle = prompt bubble show/hide (v5.5.10) ----------
 * Coffee's rebind: the eye icon toggles ONLY the big prompt/input bubble.
 * The small ephemeral speech quips are untouched and always on.
 * Screen-aware screenshots are controlled from the tray menu ONLY now.
 * Indicator: eye open + green dot = bubble shown; eye slashed + grey dot
 * (on the stage chip that appears while the bubble is hidden) = hidden. */
const eyeBtn = $('eye-toggle');
const eyeStageBtn = $('eye-toggle-stage');
const captureCue = $('capture-cue');
function renderBubbleEye(visible) {
  document.body.classList.toggle('bubble-hidden', !visible);
  eyeBtn.classList.toggle('off', !visible);
  eyeBtn.setAttribute('aria-pressed', String(!!visible));
  eyeBtn.title = visible
    ? 'Prompt bubble: SHOWN — click to hide it (her quips still pop up)'
    : 'Prompt bubble: HIDDEN — click to show it';
  if (eyeStageBtn) {
    eyeStageBtn.classList.toggle('off', !visible);
    eyeStageBtn.setAttribute('aria-pressed', String(!!visible));
    eyeStageBtn.title = 'Prompt bubble: HIDDEN — click to show it';
  }
}
[eyeBtn, eyeStageBtn].forEach((btn) => {
  if (!btn) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    window.mocha.toggleBubble();
  });
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
});
window.mocha.on('mocha:capture-cue', () => {
  captureCue.hidden = false;
  captureCue.style.animation = 'none';
  void captureCue.offsetWidth;
  captureCue.style.animation = '';
  setTimeout(() => { captureCue.hidden = true; }, 1450);
});


/* ---------- v2: activity status + unread + task center ---------- */
const activityLabel = $('activity-label');
const unreadBadge = $('unread-badge');
const stageBadge = $('stage-badge');
const taskCenter = $('task-center');
const taskListEl = $('task-list');
const taskEmpty = $('task-empty');
const tasksToggle = $('tasks-toggle');

const ACTIVITY_ANIM = {
  idle: 'idle', thinking: 'working', making: 'making',
  happy: 'milestone', sleepy: 'idle', syncing: 'idle', disconnected: 'idle',
};

function renderUnread(count, bounce) {
  unreadCount = count || 0;
  const label = unreadCount > 9 ? '9+' : String(unreadCount);
  unreadBadge.hidden = unreadCount === 0;
  stageBadge.hidden = unreadCount === 0;
  unreadBadge.textContent = label;
  stageBadge.textContent = label;
  if (bounce && unreadCount > 0) {
    stageEl.classList.remove('bounce');
    void stageEl.offsetWidth;
    stageEl.classList.add('bounce');
    setTimeout(() => stageEl.classList.remove('bounce'), 2300);
  }
}

function renderTasks(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  taskListEl.innerHTML = '';
  taskEmpty.style.display = list.length ? 'none' : '';
  for (const t of list) {
    const li = document.createElement('li');
    const chip = document.createElement('span');
    chip.className = 'task-chip ' + (t.status || 'queued');
    chip.textContent = t.status === 'on-it' ? 'on it' : (t.status || 'queued');
    li.appendChild(chip);
    const promptSpan = document.createElement('span');
    promptSpan.textContent = (t.prompt || '(screen-aware comment)').slice(0, 110);
    li.appendChild(promptSpan);
    if (t.reply) {
      const replyDiv = document.createElement('div');
      replyDiv.className = 'task-reply';
      replyDiv.textContent = '↳ ' + t.reply.slice(0, 160);
      li.appendChild(replyDiv);
    }
    taskListEl.appendChild(li);
  }
}

function renderActivity(a) {
  if (!a) return;
  activityStatus = a.status || 'idle';
  activityLabel.textContent = a.label || activityStatus;
  activityLabel.title = 'Mocha activity: ' + (a.label || activityStatus);
  stateDot.className = activityStatus;
  stateDot.title = activityStatus;
  if (typeof a.pendingCount === 'number') pendingCount = a.pendingCount;
  if (typeof a.unreadCount === 'number') renderUnread(a.unreadCount, false);
  renderTasks(a.tasks);
  // Character follows presence when not wandering/typing/manual.
  const typing = document.activeElement === promptEl || promptEl.value.trim();
  if (!typing && !stageEl.classList.contains('walking') && Date.now() > manualUntil
      && Date.now() > overrideUntil && !musicDancing && !dragPhys.active) {
    const anim = ACTIVITY_ANIM[activityStatus] || 'idle';
    if (anim === 'milestone') {
      if (currentState !== 'milestone') burst('milestone', 3200);
    } else if (currentState !== anim) {
      playState(anim);
    }
  }
}

window.mocha.on('mocha:activity', renderActivity);
window.mocha.on('mocha:unread', ({ count, bounce }) => renderUnread(count, bounce));

tasksToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  taskCenter.hidden = !taskCenter.hidden;
  tasksToggle.setAttribute('aria-expanded', String(!taskCenter.hidden));
});
tasksToggle.addEventListener('mousedown', (e) => e.stopPropagation());
window.addEventListener('focus', () => {
  if (!bubbleEl.classList.contains('hidden')) window.mocha.markRead();
});

/* ---------- v2: image drag-drop / paste ---------- */
const attachmentChip = $('attachment-chip');
const attachmentThumb = $('attachment-thumb');
const attachmentName = $('attachment-name');
const dropHint = $('drop-hint');

function setAttachment(file) {
  if (!file || !file.type || !file.type.startsWith('image/')) {
    setStatus('That was not an image — drop a screenshot or picture on me.');
    return;
  }
  if (file.size > 8 * 1024 * 1024) {
    setStatus('That image is over 8 MB — crop it smaller and drop it again.');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    attachment = { name: file.name || 'image.png', dataUrl: String(reader.result) };
    attachmentThumb.src = attachment.dataUrl;
    attachmentName.textContent = attachment.name;
    attachmentChip.hidden = false;
    setStatus('Image attached — add a note if you want, then Send.');
    promptEl.focus();
  };
  reader.readAsDataURL(file);
}

function clearAttachment() {
  attachment = null;
  attachmentChip.hidden = true;
  attachmentThumb.removeAttribute('src');
}
$('attachment-remove').addEventListener('click', clearAttachment);

let dragDepth = 0;
document.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth += 1;
  dropHint.hidden = false;
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropHint.hidden = true;
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropHint.hidden = true;
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) setAttachment(file);
});
promptEl.addEventListener('paste', (e) => {
  const items = (e.clipboardData && e.clipboardData.items) || [];
  for (const item of items) {
    if (item.type && item.type.startsWith('image/')) {
      e.preventDefault();
      setAttachment(item.getAsFile());
      return;
    }
  }
});

/* ---------- v5: local voice draft (whisper, review before send) ---------- */
const micBtn = $('mic');
micBtn.hidden = false;
micBtn.addEventListener('mousedown', (e) => e.stopPropagation());
micBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (window.mochaVoiceLocal) mochaVoiceLocal.toggleDictation();
});


/* ---------- v4 modules: music dancing, gremlin, voice, weather ---------- */
function musicBusy() {
  // v5.5.2: mere prompt focus is NOT busy (boot auto-focus blocked dance
  // forever). Only actual typed text / pending / drag / walking pauses her.
  return pendingCount > 0
    || dragPhys.active
    || !!promptEl.value.trim()
    || stageEl.classList.contains('walking')
    || Date.now() < manualUntil;
}

function initMusic(music) {
  if (!window.MochaMusic) return;
  window.MochaMusic.init({
    container: stageEl,
    videos,
    panelEl: $('music-panel'),
    isBusy: musicBusy,
    say: (text) => { if (!musicBusy()) showSpeech(text); },
    onDanceStart: () => { musicDancing = true; if (pendingCount === 0) playState(danceState()); },
    onDanceTier: (tier) => {
      danceTier = tier;
      // Smooth crossfade: playState dual-video swaps with fade (styles.css .clip).
      if (musicDancing && pendingCount === 0 && Date.now() > overrideUntil) {
        playState(danceState());
      }
    },
    onDanceStop: () => { musicDancing = false; playState(underlyingState()); applyRate(); },
    onError: (err) => {
      setStatus(err.message);
      window.MochaMusic.showPanel(true);
    },
    onStateChange: (st) => window.mocha.musicReport({
      running: st.running, mode: st.mode, dancing: st.dancing, bpm: st.bpm,
      debug: { energy: st.energy, bass: st.bass, classification: st.classification,
        musicScore: st.musicScore, tonal: st.tonal, bpmConfidence: st.bpmConfidence,
        danceTier: st.danceTier, clipDancing: st.clipDancing, sensitivity: st.sensitivity,
        audioContextState: st.audioContextState, error: st.error,
        lastTrigger: st.lastTrigger, busy: musicBusy() },
    }),
    onConfigChange: (patch) => window.mocha.musicSave(patch),
    sensitivity: music.sensitivity,
    manualBpm: music.manualBpm,
    source: music.source,
    autoStart: music.enabled !== false,
  });
  window.addEventListener('mocha:drop', () => {
    speakMocha('musicDrop');
  });
  window.addEventListener('mocha:energy', (e) => {
    if (window.mocha && window.mocha.musicEnergy && e.detail) {
      window.mocha.musicEnergy({ bass: e.detail.bass, energy: e.detail.energy });
    }
  });
}

window.mocha.on('mocha:music', ({ action, value, persist }) => {
  if (!window.MochaMusic) return;
  if (action === 'start') window.MochaMusic.start(value, { persist: persist !== false });
  else if (action === 'stop') window.MochaMusic.stop({ persist: persist !== false });
  else if (action === 'sensitivity') window.MochaMusic.setSensitivity(value);
  else if (action === 'panel') window.MochaMusic.togglePanel();
});

function initGremlinModule(gremlin) {
  if (!window.MochaGremlin || gremlin.enabled === false) return;
  window.MochaGremlin.init({
    petEl: stageEl,
    say: (text) => showSpeech(text),
    confetti: () => burst('milestone', 2600),
    moveWindowTo: (x, y, o) => window.mocha.gremlinMoveTo(x, y, o && o.durationMs),
    returnHome: () => window.mocha.gremlinReturnHome(),
    getPetBounds: () => window.mocha.gremlinPetBounds(),
    getCursor: () => window.mocha.gremlinCursor(),
    isBusy: () => document.activeElement === promptEl
      || !!promptEl.value.trim() || pendingCount > 0,
    onForegroundWindow: (cb) => window.mocha.on('mocha:foreground-window', cb),
    onPerchChange: (perched) => {
      bubbleEl.classList.toggle('hidden', perched || !bubbleWanted);
      renderBubbleEye(!perched && bubbleWanted);
    },
    mischief: gremlin.mischief || 'normal',
    windowPerchEnabled: gremlin.windowPerch !== false,
    bannerText: '',
  });
  window.mocha.on('mocha:gremlin', ({ command, level, force }) => {
    if (!window.MochaGremlin) return;
    if (command === 'cat-parade') {
      window.MochaGremlin.catParade('tray', { force: !!force });
      if (window.MochaVoice) speakMocha('catParade');
    } else if (command === 'cursor-toy') window.MochaGremlin.throwCursorToy();
    else if (command === 'icon-mischief') window.MochaGremlin.iconMischief();
    else if (command === 'perch-off') window.MochaGremlin.setWindowPerchEnabled(false);
    else if (command === 'mischief') window.MochaGremlin.setMischief(level);
  });
  window.addEventListener('mocha:celebrate', () => {
    if (window.MochaVoice) speakMocha('catParade');
  });
}

/* ---------- GOOSE MODE (idea 3, LAST): opt-in chaos, OFF by default ----------
 * init.goose.enabled only arrives true when Coffee persisted the tray
 * opt-in. All beats are visual overlays inside this window (goose.js);
 * the fake cursor is a DOM prop — the real cursor is never touched.
 * Gates: DND (speechDnd), perf/gaming (main adds .perf-mode to <body>
 * for perf mode AND DND stillness, incl. fullscreen games), typing /
 * pending prompts, and boss-hidden (hidden window => document.hidden,
 * checked inside goose.js; isBossHidden mirrors it here). */
function initGooseModule(goose) {
  if (!window.MochaGoose) return;
  window.MochaGoose.init({
    petEl: stageEl,
    say: (text) => showSpeech(text),
    isBusy: () => document.activeElement === promptEl
      || !!promptEl.value.trim() || pendingCount > 0 || dragPhys.active,
    isDnd: () => speechDnd,
    isPerf: () => document.body.classList.contains('perf-mode'),
    isGaming: () => document.body.classList.contains('perf-mode'),
    isBossHidden: () => document.hidden,
    // Esc inside goose.js requests this: persist OFF through the same
    // privacy-set path the tray toggle uses, so both stay in sync.
    onDisableRequest: () => {
      if (window.mocha.privacySet) window.mocha.privacySet('gooseModeEnabled', false);
    },
    enabled: goose.enabled === true, // strict: default FALSE
    minMs: goose.minMs,
    maxMs: goose.maxMs,
  });
  window.mocha.on('mocha:goose-config', (cfg) => {
    if (window.MochaGoose && cfg) window.MochaGoose.setEnabled(cfg.enabled === true);
  });
}

window.mocha.on('mocha:voice', ({ event, text, userInitiated }) => {
  if (event && window.MochaVoice) speakMocha(event, text, { userInitiated: !!userInitiated });
});
window.mocha.on('mocha:voice-config', (cfg) => {
  if (typeof cfg.enabled === 'boolean' && window.MochaVoice) MochaVoice.setEnabled(cfg.enabled);
  if (typeof cfg.quietHours === 'boolean' && window.MochaVoice) MochaVoice.setQuietHours(cfg.quietHours);
  if (window.mochaVoiceLocal) {
    if (typeof cfg.enabled === 'boolean') mochaVoiceLocal.setEnabled(cfg.enabled);
    if (typeof cfg.volume === 'number') mochaVoiceLocal.setVolume(cfg.volume);
  }
  if (typeof cfg.weatherWindow === 'boolean' && window.MochaWeather) {
    MochaWeather.setEnabled(cfg.weatherWindow);
  }
});
window.addEventListener('mocha:weather', (e) => {
  if (!window.MochaVoice || !e.detail) return;
  const { condition, goldenHour, changed } = e.detail;
  if (changed && changed.includes('condition')
      && ['rain', 'drizzle', 'storm'].includes(condition)) speakMocha('rain');
  if (changed && changed.includes('goldenHour') && goldenHour) speakMocha('goldenHour');
});
