'use strict';
/*
 * Mocha Desktop v5.3 — ANIMATION STUDIO backend (main process).
 * ---------------------------------------------------------------------------
 * Overnight / on-demand image-to-video rendering of new Mocha pet clips on
 * the user's own GPU via a local ComfyUI (default http://127.0.0.1:8188).
 * Two backends, both fully local, nothing leaves the PC:
 *   - 'wan'  Wan 2.2 I2V 14B GGUF (Q4_K_S high+low noise experts) — hero
 *            quality, slow (est. ~6-15 min for 81f @720p on an RTX 3080 10GB)
 *   - 'ltx'  LTX-Video 2B distilled fp8 — fast drafts (est. ~1-3 min)
 * Renders start from the locked Mocha reference art (assets/mocha-still.webp
 * or a user-picked reference), on a solid chroma background by default so
 * the clip can be keyed to transparent WebM (ffmpeg) for the pet renderer.
 *
 * Coordinator wiring (parent owns main.js / preload / renderer / config):
 *   const { createAnimationStudio, registerAnimationStudioIpc } =
 *     require('./modules/animation-studio');
 *   const studio = createAnimationStudio({
 *     getConfig: () => config,
 *     setConfig: (patch) => { Object.assign(config, patch); saveConfig(); },
 *     userDataDir,                       // () => app.getPath('userData')
 *     send,                              // (channel, payload) => pet window
 *     say: (t) => send('mocha:quip', t),
 *     assetsDir,                         // folder containing mocha-still.webp
 *     getIdleSeconds: () => powerMonitor.getSystemIdleTime(),
 *     isUserBusy: () => typing || promptPending || musicPlaying ||
 *                       gameRunning || fullscreenApp,
 *   });
 *   registerAnimationStudioIpc(ipcMain, studio, {
 *     openWindow: openStudioWindow,
 *     openFolder: (dir) => shell.openPath(dir),
 *     pickReferenceFile: async () => { ...dialog... return pathOrNull; },
 *   });
 *   studio.start();  // begins the 30s overnight scheduler tick
 *
 * Config keys read (parent adds defaults): studioComfyUrl, studioBackend
 * ('wan'|'ltx'), studioOvernightEnabled, studioOvernightStartHour (23),
 * studioOvernightIdleMin (10), studioKeyColor ('#00ff00').
 *
 * Storage under <userData>/animations/: queue.json, history.json,
 * assignments.json, clips/ (rendered outputs), refs/ (copied references).
 * v6.2.0: importFile()/importClip() bring externally made clips (Viggle,
 * Grok, …) into the same clips/ + history pipeline with source 'import' —
 * alpha WebMs pass through (decode-verified), opaque files go through
 * the same chromakey path as renders, failures land flagged, never lost.
 * A job left 'rendering' by a crash/quit is reloaded as 'interrupted' and
 * is automatically eligible again (front of queue) when the gate opens.
 *
 * Progress is POLLING based (GET /queue + /history/{id} every ~2s), no
 * websocket: progress % is an elapsed/estimate curve capped at 95% until
 * ComfyUI reports completion, so treat it as an ETA hint, not truth.
 *
 * Public-safe: no personal data, no network beyond the configured local
 * ComfyUI URL, never installs/downloads anything. setupGuide() returns the
 * manual install steps for the UI to show.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

/* ------------------------------ constants ------------------------------ */

const STUDIO_STATES = [
  'startup', 'idle', 'working', 'dance', 'dance-slow', 'dance-mid', 'dance-fast',
  'drag', 'sleepy', 'milestone', 'custom',
  // v5.5.11 rarity-weighted idle animation sets: assigning a render to one
  // of these adds it to that rarity tier of the pet's idle pool.
  'idle-common', 'idle-uncommon', 'idle-rare',
  // v6.3.0 recovery set: assignable like any state (the renderer's
  // recovery engine plays CLIPS['recovery-*'], so an assignment
  // overrides the built-in clip through the standard path).
  'recovery-water', 'recovery-sit', 'recovery-calm', 'recovery-drink',
  'recovery-blink', 'recovery-breath', 'recovery-getup',
];

/* v5.5.11 idle pool — built-in entries per rarity tier. The pet renderer
 * (renderer/renderer.js) carries the same table for playback; this copy
 * feeds the Studio status list so empty tiers are labelled honestly.
 * Entry kinds: 'clip' = built-in webm; 'overlay' = renderer effect
 * (cat parade). v5.5.22 retired the batch-R eating overlay entry — the
 * snack break is a real video clip now (idle-snack.webm). A Studio
 * assignment for a tier adds one 'studio' entry to that tier. */
const IDLE_TIERS = ['common', 'uncommon', 'rare'];
const IDLE_TIER_WEIGHTS = { common: 70, uncommon: 22, rare: 8 };
const IDLE_POOL_BUILTINS = {
  // v5.5.22 (mirrors the renderer pool): the video-generated living
  // idles are in — calm (common), stretch+yawn (common), playful
  // (uncommon), coffee sip (rare). The old eating overlay stays
  // retired; the fries VIDEO is its replacement (v6.3.0: bumped
  // rare -> uncommon, mirroring the renderer pool).
  common: [
    { id: 'builtin-calm', label: 'Calm idle', kind: 'clip', file: 'idle-fluid.webm' },
    { id: 'builtin-stretch', label: 'Stretch + yawn', kind: 'clip', file: 'idle-stretch.webm' },
  ],
  uncommon: [
    { id: 'builtin-playful', label: 'Playful (locs flip + nail check)', kind: 'clip', file: 'idle-playful.webm' },
    { id: 'builtin-snack', label: 'Snack (fries)', kind: 'clip', file: 'idle-snack.webm' },
  ],
  rare: [
    { id: 'builtin-coffee', label: 'Coffee sip', kind: 'clip', file: 'idle-coffee.webm' },
    { id: 'builtin-dance-burst', label: 'Mini dance burst (fluid dance clip)', kind: 'clip', file: 'dance-fluid.webm' },
    { id: 'builtin-parade', label: 'Cat parade peek (overlay)', kind: 'overlay', file: '' },
  ],
};
function idlePoolStatus(assignments) {
  const a = assignments || {};
  return IDLE_TIERS.map((tier) => {
    const entries = IDLE_POOL_BUILTINS[tier].map((e) => ({ ...e, source: 'built-in' }));
    const asg = a['idle-' + tier];
    const file = asg && (typeof asg === 'string' ? asg : (asg.file || asg.path));
    if (file) {
      entries.push({ id: 'studio-' + tier, label: 'Studio render', kind: 'studio', file, source: 'studio' });
    }
    return { tier, weight: IDLE_TIER_WEIGHTS[tier], entries, empty: entries.length === 0 };
  });
}

const CONFIG_DEFAULTS = {
  studioComfyUrl: 'http://127.0.0.1:8188',
  studioBackend: 'wan',
  studioOvernightEnabled: false,
  studioOvernightStartHour: 23,
  studioOvernightIdleMin: 10,
  studioKeyColor: '#00ff00',
};

/* Locked Mocha look (established reference): sketchy painterly Y2K, thick
 * proportions with a soft belly (no abs). Wardrobe/scene/action change ONLY. */
const MOCHA_STYLE = [
  'sketchy painterly Y2K Pinterest illustration',
  'cute girl core',
  'young adult Black woman',
  'warm rich mocha-brown skin',
  'long voluminous textured locs',
  'bangs covering forehead',
  'lots of Y2K makeup',
  'heavy dramatic upper and lower eyelashes',
  'pink eyeshadow',
  'blush across round cheeks and nose',
  'big round doe eyes with sparkle highlights',
  'tiny nose',
  'small glossy pout',
  'soft-glam adult proportions',
  'thick curvy proportions with a soft belly, no abs',
  'smaller chest',
  'pink Y2K outfit with belly chains',
  'silver hoop earrings',
  'layered silver jewelry',
  'subtle butterfly and star Y2K accents',
  'confident slightly mischievous expression',
].join(', ');

const DEFAULT_NEGATIVE = [
  'photorealistic', '3d render', 'cgi', 'polished doll', 'chibi', 'child',
  'teenager', 'abs', 'muscular', 'flat stomach', 'skinny', 'huge chest',
  'straight hair', 'short hair', 'no bangs', 'bare forehead', 'plain makeup',
  'dull eyes', 'different character', 'face change', 'skin tone change',
  'bad anatomy', 'extra fingers', 'missing fingers', 'deformed hands',
  'extra limbs', 'blurry', 'low quality', 'watermark', 'text', 'logo',
  'flickering', 'morphing', 'warped face', 'extra arms', 'extra legs',
].join(', ');

/* Tuned for RTX 3080 10GB. Frames are 4n+1 (Wan/LTX latent requirement).
 * estMinutes are ESTIMATES for ETA display only. */
const PRESETS = {
  draft: {
    id: 'draft', label: 'Draft 512×512 · 49f',
    width: 512, height: 512, fps: 16, frames: 49,
    estMinutes: { wan: 4, ltx: 1 },
    description: 'Fast look-check. LTX draft in about a minute.',
  },
  standard: {
    id: 'standard', label: 'Standard 640×640 · 81f',
    width: 640, height: 640, fps: 16, frames: 81,
    estMinutes: { wan: 10, ltx: 2.5 },
    description: 'Default pet clip: ~5s square loop, comfortable on 10GB.',
  },
  portrait: {
    id: 'portrait', label: 'Portrait 576×1024 · 81f',
    width: 576, height: 1024, fps: 16, frames: 81,
    estMinutes: { wan: 12, ltx: 3 },
    description: 'Full-body portrait for tall pet/ambient slots.',
  },
  hero: {
    id: 'hero', label: 'Hero 720×1280 · 81f',
    width: 720, height: 1280, fps: 16, frames: 81,
    estMinutes: { wan: 15, ltx: 4 },
    description: 'Startup/ambient hero shot. Wan overnight territory.',
  },
  landscape: {
    id: 'landscape', label: 'Landscape 1280×720 · 81f',
    width: 1280, height: 720, fps: 16, frames: 81,
    estMinutes: { wan: 15, ltx: 4 },
    description: 'Wide scene clip (driving, pool, ambient).',
  },
};

/* One-click overnight batch. Every prompt carries the locked style; the
 * chroma-background instruction is appended at build time when
 * keyBackground is true (scene presets keep their background). */
function presetPrompt(action) {
  return MOCHA_STYLE + ', ' + action;
}
const OVERNIGHT_PRESETS = [
  {
    id: 'hero-startup', label: 'Hero startup — steam swirl wake-up',
    state: 'startup', preset: 'hero', backend: 'wan', keyBackground: false,
    prompt: presetPrompt(
      'full body, cozy pastel cafe morning scene, a swirl of coffee steam ' +
      'curls around her as she stretches awake with both arms overhead, ' +
      'locs bouncing, sleepy blink turning into a bright mischievous grin, ' +
      'sparkle confetti bursts around her, then she lands in a confident ' +
      'idle pose facing camera, gentle bob, seamless settle into idle'),
  },
  {
    id: 'coffee-run', label: 'Coffee run — walking with cup',
    state: 'custom', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body walking in place toward camera holding an iced coffee cup ' +
      'with straw, happy determined stride, locs and belly chain swaying, ' +
      'free arm swinging, takes a quick sip mid-stride, loopable walk cycle'),
  },
  {
    id: 'drag-dangle', label: 'Drag dangle — kicking',
    state: 'drag', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body dangling in mid-air as if picked up by the back of her ' +
      'top, legs kicking playfully, arms flailing then crossing in mock ' +
      'annoyance, locs swinging, cheeky pout at camera, loopable dangle'),
  },
  {
    id: 'dance-variant', label: 'Dance variant — jersey club bounce',
    state: 'dance', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body dancing, bouncy jersey club groove, hips swaying, ' +
      'shoulder rolls, locs whipping side to side, finger guns then a ' +
      'spin, huge grin, rhythmic loopable dance cycle'),
  },
  {
    id: 'dance-slow', label: 'Dance slow (<90 BPM) — sway/groove',
    state: 'dance-slow', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body slow dancing, smooth sway and groove, hips rolling side ' +
      'to side, shoulders loose, locs swinging gently, eyes half-closed ' +
      'with a soft confident smile, unhurried loopable slow dance cycle'),
  },
  {
    id: 'dance-mid', label: 'Dance mid (90-125 BPM) — bounce',
    state: 'dance-mid', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body dancing, bouncy groove, knees bending on the beat, hips ' +
      'swaying, shoulder rolls, locs bouncing, finger guns and a spin, ' +
      'huge grin, rhythmic loopable dance cycle'),
  },
  {
    id: 'dance-fast', label: 'Dance fast (>125 BPM) — hype/jump',
    state: 'dance-fast', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body hype dancing, jumping on the beat, arms pumping, locs ' +
      'whipping, jersey club footwork, huge excited grin, confetti energy, ' +
      'fast loopable hype dance cycle'),
  },
  {
    id: 'idle-hair-touch', label: 'Idle (common) — hair touch + sway',
    state: 'idle-common', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body standing idle, gentle breathing sway, she tucks a loc ' +
      'behind her ear, glances sideways with a small smirk, shifts her ' +
      'weight hip to hip, then settles back to a neutral standing pose, ' +
      'seamless loopable idle cycle'),
  },
  {
    id: 'idle-sip-coffee', label: 'Idle (uncommon) — sip coffee + look around',
    state: 'idle-uncommon', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body standing idle, she lifts a tiny takeaway coffee cup, ' +
      'takes a slow sip through the straw, looks around the room with ' +
      'curious blinking eyes, little satisfied nod, lowers the cup and ' +
      'settles back to a neutral standing pose, loopable idle cycle'),
  },
  {
    id: 'idle-dance-burst', label: 'Idle (rare) — mini dance burst',
    state: 'idle-rare', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body standing idle, she suddenly breaks into a tiny 3-second ' +
      'dance burst, shoulder shimmy, hip pop, finger guns at camera, ' +
      'huge grin, then catches herself and settles back to a neutral ' +
      'standing pose like nothing happened, loopable idle cycle'),
  },
  {
    id: 'sleepy-yawn', label: 'Sleepy yawn',
    state: 'sleepy', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'upper body, huge sleepy yawn covering her mouth with one hand, ' +
      'eyes squeezing shut then half-open heavy lids, head nodding, ' +
      'shoulders slumping, slow drowsy sway, loopable'),
  },
  {
    id: 'pool-float', label: 'Pool float',
    state: 'custom', preset: 'landscape', backend: 'wan', keyBackground: false,
    prompt: presetPrompt(
      'relaxing on a pink inflatable pool float in a pastel resort pool, ' +
      'sunglasses pushed up into her locs, sipping a drink, gentle bobbing ' +
      'on sparkling blue water, lazy content smile, seamless loop'),
  },
  {
    id: 'driving-loop', label: 'Driving loop — seamless',
    state: 'custom', preset: 'landscape', backend: 'wan', keyBackground: false,
    prompt: presetPrompt(
      'driving a cute pastel convertible at golden hour, one hand on the ' +
      'wheel, locs flowing in the wind, singing along happily, palm trees ' +
      'and city lights passing in the background, seamless driving loop'),
  },
  {
    id: 'mechanic-update', label: 'Mechanic Mocha — update mode',
    state: 'custom', preset: 'standard', backend: 'wan', keyBackground: true,
    prompt: presetPrompt(
      'full body, pink overalls over star crop top, holding an oversized chrome wrench, '
      + 'fixing a glowing pink laptop, sparks and star confetti popping, tongue-out '
      + 'concentrated grin, locs in a high ponytail with star clips, loopable'),
  },
  {
    // Coffee-approved backlog: supply a reference dance video (single
    // person, full body, plain background, 5-10s); Wan Animate transfers
    // the motion onto locked Mocha art. Assign result to any BPM tier
    // (dance-slow/mid/fast) in the gallery. Needs referenceVideo, so it
    // is NOT part of the default overnight pack enqueue.
    id: 'tiktok-dance-transfer', label: 'TikTok dance transfer — your reference video → Mocha',
    state: 'dance-mid', preset: 'portrait', backend: 'wan', keyBackground: true,
    motionTransfer: true, requiresReferenceVideo: true,
    referenceVideoGuide: 'Single person, full body in frame, plain background, 5-10 seconds, steady camera. Your video stays on this PC; only the motion is transferred onto Mocha.',
    prompt: presetPrompt(
      'full body dancing, exactly following the reference dance motion and ' +
      'timing, locs and belly chain swinging with the movement, confident ' +
      'grin at camera, loopable dance cycle'),
  },
];

/* Model filenames the workflows expect (see setupGuide for sources). */
const MODELS = {
  wanHigh: 'wan2.2_i2v_high_noise_14B_Q4_K_S.gguf',
  wanLow: 'wan2.2_i2v_low_noise_14B_Q4_K_S.gguf',
  wanClip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
  wanVae: 'wan_2.1_vae.safetensors',
  ltxCheckpoint: 'ltxv-2b-0.9.8-distilled-fp8.safetensors',
  wanAnimate: 'wan2.2_animate_14B_Q4_K_S.gguf', // TikTok dance transfer
};

const REQUIRED_NODES = {
  wan: ['UnetLoaderGGUF', 'CLIPLoader', 'VAELoader', 'LoadImage',
    'CLIPTextEncode', 'WanImageToVideo', 'ModelSamplingSD3',
    'KSamplerAdvanced', 'VAEDecode', 'CreateVideo', 'SaveVideo'],
  animate: ['UnetLoaderGGUF', 'CLIPLoader', 'VAELoader', 'LoadImage',
    'LoadVideo', 'GetVideoComponents', 'WanAnimateToVideo',
    'CLIPTextEncode', 'KSamplerAdvanced', 'VAEDecode', 'CreateVideo', 'SaveVideo'],
  ltx: ['CheckpointLoaderSimple', 'LoadImage', 'CLIPTextEncode',
    'LTXVConditioning', 'LTXVImgToVideo', 'KSampler', 'VAEDecode',
    'CreateVideo', 'SaveVideo'],
};

/* --------------------------- prompt building --------------------------- */

function keyColorName(hex) {
  const h = String(hex || '#00ff00').toLowerCase();
  if (h === '#00ff00' || h === '#00e600' || h === '#00b140') return 'pure chroma green';
  if (h === '#0000ff') return 'pure chroma blue';
  if (h === '#ff00ff') return 'pure chroma magenta';
  return 'solid flat ' + h;
}

/* Final prompt sent to ComfyUI. keyBackground appends the solid chroma
 * instruction so ffmpeg chromakey (or the CSS fallback) can cut her out. */
function buildPrompt(job) {
  let p = String(job.prompt || '').trim();
  if (!p) p = presetPrompt('full body standing idle pose facing camera, gentle bob, blinking, loopable');
  if (job.keyBackground) {
    p += ', on a solid flat ' + keyColorName(job.keyColor) +
      ' background (' + (job.keyColor || '#00ff00') + '), plain uniform ' +
      'backdrop filling the entire background, no scenery, no floor line, ' +
      'no gradient, no shadows on the background, subject fully separated ' +
      'from the background with clean silhouette edges for chroma keying';
  }
  return p;
}

function buildNegative(job) {
  let n = String(job.negativePrompt || DEFAULT_NEGATIVE).trim();
  if (job.keyBackground) {
    n += ', detailed background, scenery, gradient background, floor, ' +
      'background shadows, green clothing, green hair, green skin tint';
  }
  return n;
}

/* ------------------------- import (v6.2.0) ----------------------------- */
/* Coffee makes clips outside the Studio now (Viggle motion transfer,
 * Grok, other tools). Import brings a finished video file into the same
 * library/assignment pipeline as a render: copied into clips/, keyed or
 * alpha-passed-through, and registered as a history entry with
 * source 'import'. */
const IMPORT_EXTS = ['.mp4', '.webm', '.mov'];
/* A WebM whose decoded alpha plane is at least this transparent counts
 * as carrying real alpha (pass it through untouched). A keyed result
 * whose transparent share lands outside [MIN, MAX] is a garbage key
 * (nothing keyed, or everything keyed) and is flagged, never trusted. */
const ALPHA_MIN_SHARE = 0.02;
const ALPHA_MAX_SHARE = 0.98;
function importDecision(ext, alphaShare) {
  if (String(ext || '').toLowerCase() === '.webm' &&
      alphaShare != null && alphaShare >= ALPHA_MIN_SHARE) {
    return 'passthrough';
  }
  return 'key';
}

function normJobDims(job) {
  const preset = PRESETS[job.preset] || PRESETS.standard;
  const frames = Math.max(9, Math.round(job.frames || preset.frames));
  return {
    width: Math.max(256, Math.round((job.width || preset.width) / 16) * 16),
    height: Math.max(256, Math.round((job.height || preset.height) / 16) * 16),
    fps: Math.max(8, Math.min(30, Math.round(job.fps || preset.fps))),
    // Wan/LTX latents want 4n+1 frames.
    frames: Math.floor((frames - 1) / 4) * 4 + 1,
    seed: Number.isFinite(job.seed) ? Math.floor(Math.abs(job.seed)) % 2147483647
      : Math.floor(Math.random() * 2147483647),
  };
}

/* ------------------------- workflow builders --------------------------- */
/* API-format graphs (the same shape shipped in workflows/*.json).         */

function buildWanWorkflow(job) {
  const d = normJobDims(job || {});
  const ref = (job && job.referenceFilename) || 'mocha-still.webp';
  const prefix = 'mocha-studio/' + ((job && job.state) || 'custom') +
    '-' + ((job && job.id) || 'clip');
  return {
    1: { class_type: 'UnetLoaderGGUF', inputs: { unet_name: MODELS.wanHigh } },
    2: { class_type: 'UnetLoaderGGUF', inputs: { unet_name: MODELS.wanLow } },
    3: { class_type: 'CLIPLoader', inputs: { clip_name: MODELS.wanClip, type: 'wan', device: 'default' } },
    4: { class_type: 'VAELoader', inputs: { vae_name: MODELS.wanVae } },
    5: { class_type: 'LoadImage', inputs: { image: ref } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: buildPrompt(job || {}), clip: ['3', 0] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: buildNegative(job || {}), clip: ['3', 0] } },
    8: {
      class_type: 'WanImageToVideo',
      inputs: {
        positive: ['6', 0], negative: ['7', 0], vae: ['4', 0],
        start_image: ['5', 0],
        width: d.width, height: d.height, length: d.frames, batch_size: 1,
      },
    },
    // Wan 2.2 shift; high-noise expert lays out motion, low-noise refines.
    9: { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: 8 } },
    10: { class_type: 'ModelSamplingSD3', inputs: { model: ['2', 0], shift: 8 } },
    11: {
      class_type: 'KSamplerAdvanced',
      inputs: {
        model: ['9', 0], positive: ['8', 0], negative: ['8', 1],
        latent_image: ['8', 2],
        add_noise: 'enable', noise_seed: d.seed,
        steps: 20, cfg: 3.5, sampler_name: 'euler', scheduler: 'simple',
        start_at_step: 0, end_at_step: 10, return_with_leftover_noise: 'enable',
      },
    },
    12: {
      class_type: 'KSamplerAdvanced',
      inputs: {
        model: ['10', 0], positive: ['8', 0], negative: ['8', 1],
        latent_image: ['11', 0],
        add_noise: 'disable', noise_seed: d.seed,
        steps: 20, cfg: 3.5, sampler_name: 'euler', scheduler: 'simple',
        start_at_step: 10, end_at_step: 20, return_with_leftover_noise: 'disable',
      },
    },
    13: { class_type: 'VAEDecode', inputs: { samples: ['12', 0], vae: ['4', 0] } },
    14: { class_type: 'CreateVideo', inputs: { images: ['13', 0], fps: d.fps } },
    // Core SaveVideo (recent ComfyUI). Older installs: swap 14+15 for
    // VHS_VideoCombine (ComfyUI-VideoHelperSuite) — see setupGuide().
    15: {
      class_type: 'SaveVideo',
      inputs: { video: ['14', 0], filename_prefix: prefix, format: 'mp4', codec: 'h264' },
    },
  };
}


/* Wan Animate motion transfer (TikTok dance preset): reference video
 * supplies pose/motion, locked Mocha still supplies identity. Node names
 * are ComfyUI core WanAnimate; if a build renames inputs, detect() names
 * the missing nodes and the job stays queued with the setup guide. */
function buildWanAnimateWorkflow(job) {
  const d = normJobDims(job || {});
  const ref = (job && job.referenceFilename) || 'mocha-still.webp';
  const refVideo = (job && job.referenceVideoFilename) || 'reference-dance.mp4';
  const prefix = 'mocha-studio/' + ((job && job.state) || 'dance-mid') +
    '-' + ((job && job.id) || 'clip');
  return {
    1: { class_type: 'UnetLoaderGGUF', inputs: { unet_name: MODELS.wanAnimate } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: MODELS.wanClip, type: 'wan', device: 'default' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: MODELS.wanVae } },
    4: { class_type: 'LoadImage', inputs: { image: ref } },
    5: { class_type: 'LoadVideo', inputs: { file: refVideo } },
    6: { class_type: 'GetVideoComponents', inputs: { video: ['5', 0] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: buildPrompt(job || {}), clip: ['2', 0] } },
    8: { class_type: 'CLIPTextEncode', inputs: { text: buildNegative(job || {}), clip: ['2', 0] } },
    9: {
      class_type: 'WanAnimateToVideo',
      inputs: {
        positive: ['7', 0], negative: ['8', 0], vae: ['3', 0],
        reference_image: ['4', 0], pose_video: ['6', 0],
        width: d.width, height: d.height, length: d.frames, batch_size: 1,
      },
    },
    10: { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: 8 } },
    11: {
      class_type: 'KSamplerAdvanced',
      inputs: {
        model: ['10', 0], positive: ['9', 0], negative: ['9', 1],
        latent_image: ['9', 2],
        add_noise: 'enable', noise_seed: d.seed,
        steps: 20, cfg: 3.5, sampler_name: 'euler', scheduler: 'simple',
        start_at_step: 0, end_at_step: 20, return_with_leftover_noise: 'disable',
      },
    },
    12: { class_type: 'VAEDecode', inputs: { samples: ['11', 0], vae: ['3', 0] } },
    13: { class_type: 'CreateVideo', inputs: { images: ['12', 0], fps: d.fps } },
    14: {
      class_type: 'SaveVideo',
      inputs: { video: ['13', 0], filename_prefix: prefix, format: 'mp4', codec: 'h264' },
    },
  };
}

function buildLtxWorkflow(job) {
  const d = normJobDims(job || {});
  const ref = (job && job.referenceFilename) || 'mocha-still.webp';
  const prefix = 'mocha-studio/' + ((job && job.state) || 'custom') +
    '-' + ((job && job.id) || 'clip');
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: MODELS.ltxCheckpoint } },
    2: { class_type: 'LoadImage', inputs: { image: ref } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: buildPrompt(job || {}), clip: ['1', 1] } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: buildNegative(job || {}), clip: ['1', 1] } },
    5: {
      class_type: 'LTXVConditioning',
      inputs: { positive: ['3', 0], negative: ['4', 0], frame_rate: d.fps },
    },
    6: {
      class_type: 'LTXVImgToVideo',
      inputs: {
        positive: ['5', 0], negative: ['5', 1], vae: ['1', 2],
        image: ['2', 0],
        width: d.width, height: d.height, length: d.frames,
        batch_size: 1, strength: 0.85,
      },
    },
    // Distilled LTX: few steps, cfg 1 (negative has little effect by design).
    7: {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0], positive: ['6', 0], negative: ['6', 1],
        latent_image: ['6', 2],
        seed: d.seed, steps: 8, cfg: 1,
        sampler_name: 'euler', scheduler: 'simple', denoise: 1,
      },
    },
    8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['1', 2] } },
    9: { class_type: 'CreateVideo', inputs: { images: ['8', 0], fps: d.fps } },
    10: {
      class_type: 'SaveVideo',
      inputs: { video: ['9', 0], filename_prefix: prefix, format: 'mp4', codec: 'h264' },
    },
  };
}

/* ------------------------------ setup guide ---------------------------- */

function setupGuide() {
  return [
    'MOCHA ANIMATION STUDIO — LOCAL COMFYUI SETUP (one-time, ~30-45 GB)',
    '',
    'Everything renders on your own GPU. Mocha never installs or downloads',
    'anything herself; these are the manual steps.',
    '',
    '1) COMFYUI PORTABLE (Windows)',
    '   - Download the portable build from github.com/comfyanonymous/ComfyUI',
    '     (Releases -> ComfyUI_windows_portable_nvidia.7z), unzip anywhere.',
    '   - Update it once (update\\update_comfyui.bat) — the studio needs the',
    '     core CreateVideo/SaveVideo nodes and Wan/LTX nodes from a recent',
    '     ComfyUI. Launch with run_nvidia_gpu.bat; it serves',
    '     http://127.0.0.1:8188 by default (studioComfyUrl).',
    '   - 10GB VRAM tips: do NOT add --lowvram (the GGUF loader offloads',
    '     smarter). If Windows/display stutters while rendering, add',
    '     --reserve-vram 1.5 to the launch line. Close games during hero',
    '     renders. (Block-swap is a WanVideoWrapper feature; the stock',
    '     WanImageToVideo + GGUF path here does not need it at Q4_K_S.)',
    '',
    '2) CUSTOM NODES (into ComfyUI\\custom_nodes\\, then restart ComfyUI)',
    '   - ComfyUI-GGUF (github.com/city96/ComfyUI-GGUF) — REQUIRED for Wan.',
    '     Clone it and pip install -r requirements.txt with the portable',
    '     python (python_embeded\\python.exe -m pip install -r ...).',
    '   - ComfyUI-VideoHelperSuite (github.com/Kosinkadink/',
    '     ComfyUI-VideoHelperSuite) — OPTIONAL fallback: only needed if your',
    '     ComfyUI lacks core CreateVideo/SaveVideo; then swap those two',
    '     nodes in workflows/*.json for VHS_VideoCombine',
    '     (format "video/h264-mp4", frame_rate = job fps, save_output true).',
    '   - LTX-Video nodes (LTXVImgToVideo etc.) are core ComfyUI now.',
    '',
    '3) MODELS — WAN 2.2 I2V GGUF (hero quality)',
    '   From huggingface.co/city96/Wan2.2-I2V-A14B-GGUF -> ComfyUI\\models\\unet\\:',
    '     ' + MODELS.wanHigh,
    '     ' + MODELS.wanLow,
    '   From huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
    '   (split_files/text_encoders + split_files/vae):',
    '     models\\clip\\' + MODELS.wanClip + '   (CLIPLoader type: wan)',
    '     models\\vae\\' + MODELS.wanVae,
    '',
    '4) MODELS — LTX-VIDEO FAST (drafts)',
    '   From huggingface.co/Lightricks/LTX-Video -> ComfyUI\\models\\checkpoints\\:',
    '     ' + MODELS.ltxCheckpoint,
    '   (Alternative: city96 LTX-Video GGUF Q8 via UnetLoaderGGUF + a T5',
    '   text encoder — the shipped workflow uses the fp8 checkpoint.)',
    '',
    '5) FFMPEG (optional, for transparent clips)',
    '   winget install Gyan.FFmpeg, then restart Mocha. With ffmpeg on PATH,',
    '   assigning a chroma clip auto-keys it to <name>-alpha.webm',
    '   (VP9 + alpha) for the pet renderer. Without it the mp4 is assigned',
    '   as-is with blend metadata "screen" — CSS fallback:',
    '     video { mix-blend-mode: screen; }  /* works best if you set',
    '     studioKeyColor to #000000; green-screen + screen blend is only a',
    '     rough stand-in, real keying needs ffmpeg. */',
    '',
    '6) TIKTOK DANCE TRANSFER (optional, Wan Animate)',
    '   Supply a reference dance video: single person, full body, plain',
    '   background, 5-10s, steady camera. Needs WanAnimateToVideo core',
    '   nodes + models\\unet\\' + MODELS.wanAnimate + ' (city96 GGUF).',
    '   Result is assignable to dance-slow / dance-mid / dance-fast.',
    '   Your reference video never leaves this PC.',
    '',
    '7) EXPECTED RENDER TIMES — RTX 3080 10GB (ESTIMATES, 81 frames)',
    '   - Wan 2.2 Q4_K_S 640x640: ~6-12 min; 720x1280 hero: ~10-15 min.',
    '   - LTX distilled 640x640: ~1-3 min; draft 512x512/49f: ~1 min.',
    '   That is why the overnight queue exists: queue the batch, sleep,',
    '   approve clips in the morning. First run of each backend is slower',
    '   (model load from disk).',
    '',
    'TROUBLESHOOTING',
    '   - "connected: false": ComfyUI is not running or studioComfyUrl is',
    '     wrong. Start run_nvidia_gpu.bat and hit Detect again.',
    '   - Missing nodes/models are listed by name in the studio status;',
    '     filenames must match EXACTLY (check for .gguf vs .safetensors).',
    '   - Out of VRAM: drop a preset size, close other GPU apps, or use',
    '     the LTX backend. Q4_K_S is already the 10GB-friendly quant.',
  ].join('\n');
}

/* ------------------------------ factory -------------------------------- */

function createAnimationStudio(opts) {
  const o = opts || {};
  const getConfig = typeof o.getConfig === 'function' ? o.getConfig : () => ({});
  const setConfig = typeof o.setConfig === 'function' ? o.setConfig : () => {};
  const userDataDir = typeof o.userDataDir === 'function' ? o.userDataDir
    : () => (typeof o.userDataDir === 'string' ? o.userDataDir : process.cwd());
  const send = typeof o.send === 'function' ? o.send : () => {};
  const say = typeof o.say === 'function' ? o.say : () => {};
  const assetsDir = o.assetsDir || path.join(__dirname, '..', 'assets');
  const getIdleSeconds = typeof o.getIdleSeconds === 'function' ? o.getIdleSeconds : null;
  const isUserBusy = typeof o.isUserBusy === 'function' ? o.isUserBusy : () => false;
  const fetchImpl = o.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const now = typeof o.nowImpl === 'function' ? o.nowImpl : () => Date.now();
  const pollMs = o.pollIntervalMs || 2000;
  const tickMs = o.schedulerIntervalMs || 30000;
  const sayMinIntervalMs = o.sayMinIntervalMs != null ? o.sayMinIntervalMs : 20000;
  const ffmpegPath = o.ffmpegPath === false ? null : (o.ffmpegPath || 'ffmpeg');

  function cfg() {
    let c = {};
    try { c = getConfig() || {}; } catch (_) { c = {}; }
    const out = Object.assign({}, CONFIG_DEFAULTS);
    for (const k of Object.keys(CONFIG_DEFAULTS)) {
      if (c[k] !== undefined && c[k] !== null && c[k] !== '') out[k] = c[k];
    }
    if (out.studioBackend !== 'ltx') out.studioBackend = 'wan';
    out.studioComfyUrl = String(out.studioComfyUrl).replace(/\/+$/, '');
    out.studioOvernightStartHour = Math.max(0, Math.min(23,
      Math.floor(Number(out.studioOvernightStartHour)) || 23));
    out.studioOvernightIdleMin = Math.max(0, Number(out.studioOvernightIdleMin) || 0);
    return out;
  }

  /* ------------------------------ storage ------------------------------ */
  function rootDir() { return path.join(userDataDir(), 'animations'); }
  function clipsDir() { return path.join(rootDir(), 'clips'); }
  function refsDir() { return path.join(rootDir(), 'refs'); }
  function ensureDirs() {
    for (const d of [rootDir(), clipsDir(), refsDir()]) {
      try { fs.mkdirSync(d, { recursive: true }); } catch (_) { /* surfaced on write */ }
    }
  }
  function readJson(file, fallback) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (_) { return fallback; }
  }
  function writeJsonAtomic(file, value) {
    ensureDirs();
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  }

  let jobs = [];
  let history = [];
  let assignments = {};
  let manualPaused = false;
  let manualOverride = false;   // "run now" — bypasses the overnight gate
  let manualOverrideAt = 0;     // override expires after 30 min unused
  let runningJobId = null;
  let currentPromptId = null;
  let interruptReason = null;   // 'cancel' | 'busy' while a render is live
  let lastDetect = null;        // {at, result}
  let lastSayAt = 0;
  let tickTimer = null;
  let pumping = false;
  const uploadCache = new Map(); // localPath|mtime|size -> comfy filename
  let ffmpegProbe = null;        // Promise<boolean>

  function persistQueue() {
    try {
      writeJsonAtomic(path.join(rootDir(), 'queue.json'),
        { version: 1, paused: manualPaused, jobs });
    } catch (e) { /* disk errors must not crash the pet */ void e; }
  }
  function persistHistory() {
    try {
      writeJsonAtomic(path.join(rootDir(), 'history.json'),
        { version: 1, entries: history });
    } catch (_) { /* see above */ }
  }
  function persistAssignments() {
    try {
      writeJsonAtomic(path.join(rootDir(), 'assignments.json'), assignments);
    } catch (_) { /* see above */ }
  }

  function load() {
    ensureDirs();
    const q = readJson(path.join(rootDir(), 'queue.json'), { jobs: [] });
    jobs = Array.isArray(q) ? q : (Array.isArray(q.jobs) ? q.jobs : []);
    manualPaused = !!(q && q.paused);
    const h = readJson(path.join(rootDir(), 'history.json'), { entries: [] });
    history = Array.isArray(h) ? h : (Array.isArray(h.entries) ? h.entries : []);
    const a = readJson(path.join(rootDir(), 'assignments.json'), {});
    assignments = (a && typeof a === 'object' && !Array.isArray(a)) ? a : {};
    let changed = false;
    for (const job of jobs) {
      if (job.status === 'rendering') {
        // Quit/crash mid-render: mark interrupted; it stays eligible and
        // re-runs from the front when the gate next opens / run-now.
        job.status = 'interrupted';
        job.interrupted = true;
        job.progress = 0;
        job.startedAt = null;
        job.error = 'Interrupted by app restart — will re-render.';
        changed = true;
      }
    }
    if (changed) persistQueue();
  }
  load();

  /* ------------------------------ helpers ------------------------------ */
  const clone = (v) => JSON.parse(JSON.stringify(v));
  function findJob(id) { return jobs.find((j) => j.id === id) || null; }
  function emitProgress(job) {
    try { send('mocha:studio-progress', clone(job)); } catch (_) { /* no window */ }
  }
  function sayThrottled(text, force) {
    const t = now();
    if (!force && t - lastSayAt < sayMinIntervalMs) return;
    lastSayAt = t;
    try { say(text); } catch (_) { /* bubble optional */ }
  }
  function estSecFor(presetId, backend) {
    const p = PRESETS[presetId] || PRESETS.standard;
    return Math.round((p.estMinutes[backend] || p.estMinutes.wan) * 60);
  }
  function eligibleJobs() {
    return jobs.filter((j) => j.status === 'queued' || j.status === 'interrupted');
  }

  /* --------------------------- overnight gate -------------------------- */
  function evaluateGate(atDate) {
    const c = cfg();
    const d = atDate || new Date(now());
    const hour = d.getHours();
    const inWindow = hour >= c.studioOvernightStartHour || hour < 7;
    let idleSec = null;
    if (getIdleSeconds) {
      try { idleSec = Number(getIdleSeconds()); } catch (_) { idleSec = null; }
      if (!Number.isFinite(idleSec)) idleSec = null;
    }
    // Unknown idle (no provider) does not block; isUserBusy still guards.
    const idleOk = idleSec === null || idleSec >= c.studioOvernightIdleMin * 60;
    let busy = false;
    try { busy = !!isUserBusy(); } catch (_) { busy = false; }
    const overrideLive = manualOverride && (now() - manualOverrideAt < 30 * 60 * 1000);
    const overnightOk = !!c.studioOvernightEnabled && inWindow && idleOk && !busy;
    return {
      open: !manualPaused && (overrideLive || overnightOk),
      overnightOk, manualOverride: overrideLive, paused: manualPaused,
      enabled: !!c.studioOvernightEnabled, inWindow, hour,
      startHour: c.studioOvernightStartHour,
      idleSec, idleNeededSec: c.studioOvernightIdleMin * 60, idleOk, busy,
    };
  }

  /* ------------------------------ enqueue ------------------------------ */
  function copyReference(refPath, jobId) {
    // Copy user-picked references under refs/ so the queue survives the
    // original moving. Returns the stored path (or original on failure).
    try {
      ensureDirs();
      const base = path.basename(refPath).replace(/[^\w.\-]+/g, '_');
      const dest = path.join(refsDir(), jobId + '-' + base);
      if (path.resolve(refPath) !== path.resolve(dest)) fs.copyFileSync(refPath, dest);
      return dest;
    } catch (_) { return refPath; }
  }

  function enqueue(input) {
    const inp = input || {};
    const c = cfg();
    const state = STUDIO_STATES.includes(inp.state) ? inp.state : 'custom';
    const backend = inp.backend === 'ltx' || inp.backend === 'wan'
      ? inp.backend : c.studioBackend;
    const presetId = PRESETS[inp.preset] ? inp.preset : 'standard';
    const preset = PRESETS[presetId];
    const id = inp.id || ('job-' + now().toString(36) + '-' +
      crypto.randomBytes(3).toString('hex'));
    let referenceImage = inp.referenceImage || inp.referencePath || 'locked';
    if (referenceImage !== 'locked') referenceImage = copyReference(referenceImage, id);
    const motionTransfer = !!inp.motionTransfer ||
      inp.presetId === 'tiktok-dance-transfer';
    let referenceVideo = inp.referenceVideo || inp.referenceVideoPath || null;
    if (referenceVideo) referenceVideo = copyReference(referenceVideo, id);
    const job = {
      id,
      prompt: String(inp.prompt || ''),
      negativePrompt: String(inp.negativePrompt || inp.negative || DEFAULT_NEGATIVE),
      state, backend, preset: presetId,
      presetId: inp.presetId || null,
      label: inp.label || null,
      width: inp.width || preset.width,
      height: inp.height || preset.height,
      fps: inp.fps || preset.fps,
      frames: inp.frames || preset.frames,
      seed: Number.isFinite(inp.seed) ? Math.floor(Math.abs(inp.seed))
        : Math.floor(Math.random() * 2147483647),
      referenceImage, motionTransfer, referenceVideo,
      keyBackground: inp.keyBackground != null ? !!inp.keyBackground
        : state !== 'startup',
      keyColor: inp.keyColor || c.studioKeyColor,
      status: 'queued',
      progress: 0,
      etaSec: estSecFor(presetId, backend),
      createdAt: new Date(now()).toISOString(),
      startedAt: null, finishedAt: null,
      outputFile: null, error: null,
      approved: false, rejected: false, interrupted: false,
    };
    jobs.push(job);
    persistQueue();
    emitProgress(job);
    void pump();
    return clone(job);
  }

  function enqueuePresets(ids, opts) {
    const o = opts || {};
    const wanted = (Array.isArray(ids) && ids.length
      ? OVERNIGHT_PRESETS.filter((p) => ids.includes(p.id))
      : OVERNIGHT_PRESETS)
      .filter((p) => !p.requiresReferenceVideo || o.referenceVideo);
    const added = [];
    for (const p of wanted) {
      const dupe = jobs.some((j) => j.presetId === p.id &&
        ['queued', 'rendering', 'interrupted', 'paused'].includes(j.status));
      if (dupe) continue;
      added.push(enqueue({
        prompt: p.prompt,
        state: p.motionTransfer && o.state ? o.state : p.state,
        preset: p.preset,
        backend: p.backend, keyBackground: p.keyBackground,
        presetId: p.id, label: p.label,
        motionTransfer: !!p.motionTransfer,
        referenceVideo: o.referenceVideo || null,
      }));
    }
    return added;
  }

  function cancel(jobId) {
    const job = findJob(jobId);
    if (!job) return { ok: false, error: 'unknown job' };
    if (job.status === 'rendering' && runningJobId === jobId) {
      interruptReason = 'cancel';
      void comfyInterrupt();
      // Poll loop finalises status; mark now so UI reacts instantly.
      job.status = 'cancelled';
      job.finishedAt = new Date(now()).toISOString();
    } else if (['queued', 'paused', 'interrupted'].includes(job.status)) {
      job.status = 'cancelled';
      job.finishedAt = new Date(now()).toISOString();
    } else {
      return { ok: false, error: 'job is ' + job.status };
    }
    persistQueue();
    emitProgress(job);
    return { ok: true, job: clone(job) };
  }

  function requeue(jobId) {
    const job = findJob(jobId);
    if (!job) return { ok: false, error: 'unknown job' };
    if (!['failed', 'cancelled', 'interrupted', 'paused', 'done'].includes(job.status)) {
      return { ok: false, error: 'job is ' + job.status };
    }
    job.status = 'queued';
    job.progress = 0;
    job.error = null;
    job.finishedAt = null;
    job.etaSec = estSecFor(job.preset, job.backend);
    persistQueue();
    emitProgress(job);
    void pump();
    return { ok: true, job: clone(job) };
  }

  function pause() {
    // Stop submitting new jobs; a live render finishes unless the user
    // cancels it (or overnight busy-interrupt fires).
    manualPaused = true;
    manualOverride = false;
    persistQueue();
    return snapshot();
  }
  function resume() {
    manualPaused = false;
    persistQueue();
    void pump();
    return snapshot();
  }
  function runNow() {
    manualPaused = false;
    manualOverride = true;
    manualOverrideAt = now();
    persistQueue();
    void pump();
    return snapshot();
  }

  /* --------------------------- ComfyUI client -------------------------- */
  async function comfyFetch(pathname, options, timeoutMs) {
    if (!fetchImpl) throw new Error('no fetch available in this runtime');
    const url = cfg().studioComfyUrl + pathname;
    let timer = null;
    let signal;
    if (typeof AbortController === 'function') {
      const ac = new AbortController();
      signal = ac.signal;
      timer = setTimeout(() => { try { ac.abort(); } catch (_) {} },
        timeoutMs || 10000);
      if (timer.unref) timer.unref();
    }
    try {
      return await fetchImpl(url, Object.assign({}, options || {}, { signal }));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async function comfyJson(pathname, options, timeoutMs) {
    const res = await comfyFetch(pathname, options, timeoutMs);
    if (!res || (res.ok === false)) {
      let detail = '';
      try { detail = res && res.text ? (await res.text()).slice(0, 300) : ''; }
      catch (_) { /* ignore */ }
      throw new Error('ComfyUI ' + pathname + ' -> HTTP ' +
        (res ? res.status : '?') + (detail ? ' ' + detail : ''));
    }
    return res.json();
  }
  async function comfyInterrupt() {
    try {
      await comfyFetch('/interrupt', { method: 'POST' }, 5000);
    } catch (_) { /* already gone */ }
  }

  function modelOptions(objectInfo, nodeClass, inputName) {
    // /object_info/<Node> -> {Node:{input:{required:{name:[[options],{}]}}}}
    try {
      const node = objectInfo && objectInfo[nodeClass];
      const spec = node && node.input && node.input.required &&
        node.input.required[inputName];
      if (Array.isArray(spec) && Array.isArray(spec[0])) return spec[0];
    } catch (_) { /* shape drift */ }
    return null;
  }

  async function detect(backendArg) {
    const c = cfg();
    const backend = backendArg === 'ltx' || backendArg === 'wan'
      ? backendArg : c.studioBackend;
    const base = {
      connected: false, ready: false, backend, url: c.studioComfyUrl,
      system: null,
      nodes: { present: [], missing: [] },
      models: { present: [], missing: [] },
      guide: null, error: null,
      checkedAt: new Date(now()).toISOString(),
    };
    let stats;
    try {
      stats = await comfyJson('/system_stats', null, 5000);
    } catch (e) {
      base.error = 'ComfyUI not reachable at ' + c.studioComfyUrl +
        ' (' + (e && e.message ? e.message : e) + ')';
      base.guide = setupGuide();
      lastDetect = { at: now(), result: base };
      return clone(base);
    }
    base.connected = true;
    try {
      const dev = stats && Array.isArray(stats.devices) ? stats.devices[0] : null;
      base.system = {
        os: stats && stats.system ? stats.system.os : null,
        comfyuiVersion: stats && stats.system
          ? (stats.system.comfyui_version || null) : null,
        device: dev ? (dev.name || dev.type || null) : null,
        vramTotal: dev ? (dev.vram_total || null) : null,
        vramFree: dev ? (dev.vram_free || null) : null,
      };
    } catch (_) { base.system = null; }

    // Per-node /object_info checks (avoids downloading the full graph).
    const infos = {};
    for (const nodeClass of REQUIRED_NODES[backend]) {
      try {
        const info = await comfyJson('/object_info/' + nodeClass, null, 8000);
        if (info && info[nodeClass]) {
          infos[nodeClass] = info;
          base.nodes.present.push(nodeClass);
        } else {
          base.nodes.missing.push(nodeClass);
        }
      } catch (_) {
        base.nodes.missing.push(nodeClass);
      }
    }
    const want = backend === 'wan'
      ? [
          ['UnetLoaderGGUF', 'unet_name', MODELS.wanHigh],
          ['UnetLoaderGGUF', 'unet_name', MODELS.wanLow],
          ['CLIPLoader', 'clip_name', MODELS.wanClip],
          ['VAELoader', 'vae_name', MODELS.wanVae],
        ]
      : [['CheckpointLoaderSimple', 'ckpt_name', MODELS.ltxCheckpoint]];
    for (const [nodeClass, inputName, file] of want) {
      const options = modelOptions(infos[nodeClass], nodeClass, inputName);
      if (!options) {
        // Node missing or shape unknown: report model as unverified-missing
        // only when its loader node is absent; otherwise leave to /prompt.
        if (base.nodes.missing.includes(nodeClass)) base.models.missing.push(file);
        else base.models.present.push(file + ' (unverified)');
      } else if (options.includes(file)) {
        base.models.present.push(file);
      } else if (backend === 'ltx' &&
          options.some((x) => /ltxv.*distilled/i.test(String(x)))) {
        base.models.present.push(file + ' (similar distilled checkpoint found)');
      } else {
        base.models.missing.push(file);
      }
    }
    base.ready = base.nodes.missing.length === 0 &&
      base.models.missing.length === 0;
    if (!base.ready) base.guide = setupGuide();
    lastDetect = { at: now(), result: base };
    return clone(base);
  }

  async function uploadReference(job) {
    const localPath = job.referenceImage === 'locked'
      ? path.join(assetsDir, 'mocha-still.webp')
      : job.referenceImage;
    if (!fs.existsSync(localPath)) {
      throw new Error(job.referenceImage === 'locked'
        ? 'Locked reference art missing: ' + localPath
        : 'Reference image missing: ' + localPath);
    }
    const stat = fs.statSync(localPath);
    const cacheKey = localPath + '|' + stat.mtimeMs + '|' + stat.size;
    if (uploadCache.has(cacheKey)) return uploadCache.get(cacheKey);
    const data = fs.readFileSync(localPath);
    const filename = path.basename(localPath);
    const ext = path.extname(filename).toLowerCase();
    const mime = ext === '.png' ? 'image/png'
      : ext === '.webp' ? 'image/webp'
      : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'application/octet-stream';
    // Manual multipart so this works identically in Electron, plain Node
    // and headless tests with a fake fetch.
    const boundary = '----mocha-studio-' + crypto.randomBytes(8).toString('hex');
    const head = Buffer.from(
      '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="image"; filename="' +
        filename.replace(/"/g, '') + '"\r\n' +
      'Content-Type: ' + mime + '\r\n\r\n');
    const tail = Buffer.from(
      '\r\n--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="type"\r\n\r\ninput\r\n' +
      '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n' +
      '--' + boundary + '--\r\n');
    const body = Buffer.concat([head, data, tail]);
    const res = await comfyJson('/upload/image', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
      body,
    }, 30000);
    const name = res && res.name ? res.name : filename;
    const comfyName = res && res.subfolder ? res.subfolder + '/' + name : name;
    uploadCache.set(cacheKey, comfyName);
    return comfyName;
  }

  function collectOutputs(historyEntry) {
    const files = [];
    const outputs = (historyEntry && historyEntry.outputs) || {};
    for (const nodeOut of Object.values(outputs)) {
      if (!nodeOut || typeof nodeOut !== 'object') continue;
      for (const key of ['videos', 'gifs', 'images', 'video']) {
        const arr = nodeOut[key];
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          if (item && item.filename) files.push(item);
        }
      }
    }
    // Prefer real video over poster frames.
    const rank = (f) => /\.(mp4|webm|mov)$/i.test(f.filename) ? 0
      : /\.gif$/i.test(f.filename) ? 1 : 2;
    return files.sort((a, b) => rank(a) - rank(b));
  }

  const sleep = (ms) => new Promise((r) => {
    const t = setTimeout(r, ms);
    if (t.unref) t.unref();
  });

  async function renderJob(job) {
    runningJobId = job.id;
    interruptReason = null;
    job.status = 'rendering';
    job.interrupted = false;
    job.progress = 0;
    job.error = null;
    job.startedAt = new Date(now()).toISOString();
    job.etaSec = estSecFor(job.preset, job.backend);
    persistQueue();
    emitProgress(job);
    const startedMs = now();
    const estMs = job.etaSec * 1000;
    // Wan renders on a 10GB-VRAM card legitimately run long (the 14B
    // model + text encoder exceed VRAM, so Comfy offloads to RAM) — a
    // healthy full-quality Wan job was killed at the old 30-min cap.
    // Wan jobs get a 120-minute floor. v6.1.7: LTX jobs get a
    // 60-minute floor too — a healthy LTX job (verified alive in
    // Comfy's queue) was killed at its 13-minute estimate leash.
    const timeoutMs = job.backend === 'ltx'
      ? Math.max(estMs * 3, estMs + 10 * 60 * 1000, 60 * 60 * 1000)
      : Math.max(estMs * 3, estMs + 10 * 60 * 1000, 120 * 60 * 1000);
    try {
      const referenceFilename = await uploadReference(job);
      let referenceVideoFilename = null;
      if (job.motionTransfer) {
        if (!job.referenceVideo) {
          throw new Error('TikTok dance transfer needs a reference video ' +
            '(single person, full body, plain background, 5-10s)');
        }
        referenceVideoFilename = await uploadReference(
          Object.assign({}, job, { referenceImage: job.referenceVideo }));
      }
      const workflowJob = Object.assign({}, job,
        { referenceFilename, referenceVideoFilename });
      const workflow = job.motionTransfer
        ? buildWanAnimateWorkflow(workflowJob)
        : job.backend === 'ltx'
          ? buildLtxWorkflow(workflowJob) : buildWanWorkflow(workflowJob);
      const submitted = await comfyJson('/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: workflow,
          client_id: 'mocha-studio-' + crypto.randomBytes(4).toString('hex'),
        }),
      }, 30000);
      if (submitted && submitted.node_errors &&
          Object.keys(submitted.node_errors).length) {
        throw new Error('ComfyUI rejected workflow: ' +
          JSON.stringify(submitted.node_errors).slice(0, 400));
      }
      currentPromptId = submitted && submitted.prompt_id;
      if (!currentPromptId) throw new Error('ComfyUI /prompt returned no prompt_id');

      let lastEmit = 0;
      let missingPolls = 0;
      for (;;) {
        if (interruptReason) {
          // cancel() already finalised the job; busy requeues at front
          // (it is still the earliest eligible job by createdAt order).
          if (interruptReason === 'busy' && job.status === 'rendering') {
            job.status = 'queued';
            job.interrupted = true;
            job.progress = 0;
            job.startedAt = null;
            job.error = 'Paused: you came back — will resume when idle.';
          }
          persistQueue();
          emitProgress(job);
          return job;
        }
        if (now() - startedMs > timeoutMs) {
          await comfyInterrupt();
          throw new Error('Render timed out after ' +
            Math.round(timeoutMs / 60000) + ' min (estimate was ' +
            Math.round(estMs / 60000) + ' min). Interrupted ComfyUI.');
        }
        await sleep(pollMs);
        let entry = null;
        try {
          const hist = await comfyJson(
            '/history/' + encodeURIComponent(currentPromptId), null, 10000);
          entry = hist && hist[currentPromptId];
        } catch (_) { entry = null; }
        if (entry && entry.outputs && Object.keys(entry.outputs).length) {
          const files = collectOutputs(entry);
          if (!files.length) throw new Error('Render finished with no output files.');
          const file = files[0];
          const qs = '?filename=' + encodeURIComponent(file.filename) +
            '&subfolder=' + encodeURIComponent(file.subfolder || '') +
            '&type=' + encodeURIComponent(file.type || 'output');
          const res = await comfyFetch('/view' + qs, null, 60000);
          if (!res || res.ok === false) {
            throw new Error('Downloading output failed: HTTP ' + (res && res.status));
          }
          const buf = Buffer.from(await res.arrayBuffer());
          ensureDirs();
          const ext = (path.extname(file.filename) || '.mp4').toLowerCase();
          const outPath = path.join(clipsDir(),
            job.id + '-' + job.state + ext);
          fs.writeFileSync(outPath, buf);
          job.status = 'done';
          job.progress = 1;
          job.etaSec = 0;
          job.outputFile = outPath;
          job.finishedAt = new Date(now()).toISOString();
          history.unshift({
            id: job.id, jobId: job.id, state: job.state,
            prompt: job.prompt, negativePrompt: job.negativePrompt,
            backend: job.backend, preset: job.preset, seed: job.seed,
            keyBackground: job.keyBackground, keyColor: job.keyColor,
            outputFile: outPath, file: outPath,
            createdAt: job.createdAt, finishedAt: job.finishedAt,
            approved: false, rejected: false, assignedState: null,
          });
          persistQueue();
          persistHistory();
          emitProgress(job);
          sayThrottled('New ' + job.state + ' clip rendered ☕️ ' +
            'Review it in Animation Studio when you are up.',
            eligibleJobs().length === 0);
          return job;
        }
        if (entry && entry.status && entry.status.completed &&
            entry.status.status_str === 'error') {
          const msgs = (entry.status.messages || [])
            .map((m) => JSON.stringify(m)).join(' ').slice(0, 400);
          throw new Error('ComfyUI render error: ' + msgs);
        }
        // Progress estimate + liveness via /queue.
        const elapsed = now() - startedMs;
        job.progress = Math.min(0.95, elapsed / Math.max(estMs, 1));
        job.etaSec = Math.max(15, Math.round((estMs - elapsed) / 1000));
        if (now() - lastEmit > 5000) {
          lastEmit = now();
          persistQueue();
          emitProgress(job);
          try {
            const q = await comfyJson('/queue', null, 8000);
            const ids = []
              .concat(q.queue_running || [], q.queue_pending || [])
              .map((item) => Array.isArray(item) ? item[1] : item && item.prompt_id);
            if (!ids.includes(currentPromptId) && !entry) {
              missingPolls += 1;
              if (missingPolls >= 6) {
                throw new Error('ComfyUI lost track of this render ' +
                  '(not in queue or history). It may have restarted.');
              }
            } else {
              missingPolls = 0;
            }
          } catch (e) {
            if (/lost track/.test(String(e && e.message))) throw e;
            /* transient queue read failure: keep polling history */
          }
        }
      }
    } catch (e) {
      if (interruptReason === 'cancel' || job.status === 'cancelled') {
        job.status = 'cancelled';
      } else if (interruptReason === 'busy') {
        job.status = 'queued';
        job.interrupted = true;
        job.progress = 0;
        job.startedAt = null;
      } else {
        job.status = 'failed';
        job.error = String((e && e.message) || e);
        job.finishedAt = new Date(now()).toISOString();
        sayThrottled('A ' + job.state + ' render failed — details in ' +
          'Animation Studio. The rest of the queue is safe.',
          eligibleJobs().length === 0);
      }
      persistQueue();
      emitProgress(job);
      return job;
    } finally {
      runningJobId = null;
      currentPromptId = null;
      interruptReason = null;
    }
  }

  /* ----------------------------- scheduler ----------------------------- */
  async function pump() {
    if (pumping || runningJobId) return;
    pumping = true;
    let ranAny = false;
    try {
      for (;;) {
        const gate = evaluateGate();
        if (!gate.open) break;
        const next = eligibleJobs()[0];
        if (!next) {
          // Run-now drains, then gate rules again. If nothing ran yet,
          // keep the override (30-min expiry) so enqueue-after-run-now
          // still goes immediately.
          if (ranAny) manualOverride = false;
          break;
        }
        // Don't burn the queue when ComfyUI is down: leave jobs queued,
        // surface the guide, retry on the next tick / run-now.
        const fresh = lastDetect && (now() - lastDetect.at < 60000) &&
          lastDetect.result.backend === next.backend;
        const det = fresh ? lastDetect.result : await detect(next.backend);
        if (!det.connected) {
          next.error = det.error;
          persistQueue();
          emitProgress(next);
          sayThrottled('Animation Studio: ComfyUI is not running, so ' +
            'renders are waiting in queue. Setup steps are in the studio.');
          break;
        }
        if (!det.ready) {
          next.error = 'Missing in ComfyUI — nodes: [' +
            det.nodes.missing.join(', ') + '] models: [' +
            det.models.missing.join(', ') + ']. See setup guide.';
          persistQueue();
          emitProgress(next);
          sayThrottled('Animation Studio is missing ComfyUI pieces for ' +
            next.backend.toUpperCase() + ' — the studio lists exactly what.');
          break;
        }
        ranAny = true;
        await renderJob(next);
        // Loop: gate re-evaluated before every submission, so overnight
        // closing / user returning stops NEW jobs (live one already done
        // or busy-interrupted by tick()).
      }
    } finally {
      pumping = false;
    }
  }

  function tick() {
    // Busy-interrupt: only for overnight-started renders. A manual
    // run-now render is never yanked because the user is present.
    if (runningJobId && !evaluateGate().manualOverride && !interruptReason) {
      let busy = false;
      try { busy = !!isUserBusy(); } catch (_) { busy = false; }
      if (busy) {
        interruptReason = 'busy';
        void comfyInterrupt();
      }
    }
    void pump();
    return evaluateGate();
  }

  function start() {
    if (tickTimer) return;
    tickTimer = setInterval(tick, tickMs);
    if (tickTimer.unref) tickTimer.unref();
    void pump();
  }
  function stop() {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
  }

  /* ------------------------ approve / assign --------------------------- */
  function historyEntryFor(jobId) {
    return history.find((h) => h.jobId === jobId || h.id === jobId) || null;
  }

  function approve(jobId) {
    const job = findJob(jobId);
    let entry = historyEntryFor(jobId);
    if (!job && !entry) return { ok: false, error: 'unknown job' };
    if (job && job.status !== 'done') {
      return { ok: false, error: 'job is ' + job.status + ', not done' };
    }
    if (!entry && job) {
      entry = {
        id: job.id, jobId: job.id, state: job.state, prompt: job.prompt,
        backend: job.backend, preset: job.preset, seed: job.seed,
        keyBackground: job.keyBackground, keyColor: job.keyColor,
        outputFile: job.outputFile, file: job.outputFile,
        createdAt: job.createdAt, finishedAt: job.finishedAt,
        approved: true, rejected: false, assignedState: null,
      };
      history.unshift(entry);
    }
    entry.approved = true;
    entry.rejected = false;
    if (job) { job.approved = true; job.rejected = false; }
    persistHistory();
    persistQueue();
    return { ok: true, entry: clone(entry) };
  }

  function reject(jobId) {
    const job = findJob(jobId);
    const entry = historyEntryFor(jobId);
    if (!job && !entry) return { ok: false, error: 'unknown job' };
    const files = new Set();
    if (job && job.outputFile) files.add(job.outputFile);
    if (entry && entry.outputFile) files.add(entry.outputFile);
    if (entry && entry.importCopy) files.add(entry.importCopy);
    for (const f of Array.from(files)) {
      files.add(f.replace(/(\.[^.]+)$/, '-alpha.webm'));
    }
    for (const f of files) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) { /* keep record */ }
    }
    if (entry) { entry.rejected = true; entry.approved = false; }
    if (job) {
      job.rejected = true;
      job.approved = false;
      job.outputFile = null; // history keeps the original path as record
    }
    let assignmentsChanged = false;
    for (const [state, a] of Object.entries(assignments)) {
      if (a && (a.jobId === jobId || a.id === jobId || files.has(a.file))) {
        delete assignments[state];
        assignmentsChanged = true;
      }
    }
    persistHistory();
    persistQueue();
    if (assignmentsChanged) {
      persistAssignments();
      try { send('mocha:studio-assignments', clone(assignments)); } catch (_) {}
    }
    return { ok: true };
  }

  function probeFfmpeg() {
    if (!ffmpegPath) return Promise.resolve(false);
    if (!ffmpegProbe) {
      ffmpegProbe = new Promise((resolve) => {
        try {
          execFile(ffmpegPath, ['-version'], { timeout: 8000 },
            (err) => resolve(!err));
        } catch (_) { resolve(false); }
      });
    }
    return ffmpegProbe;
  }

  function keyToAlpha(inputFile, keyColor) {
    // chromakey -> transparent VP9 WebM the pet renderer can composite.
    const out = inputFile.replace(/(\.[^.]+)$/, '-alpha.webm');
    if (out === inputFile) return Promise.resolve(null);
    const hex = String(keyColor || '#00ff00').replace('#', '0x');
    const filter = 'chromakey=' + hex + ':0.18:0.08,format=yuva420p';
    return new Promise((resolve) => {
      try {
        execFile(ffmpegPath, [
          '-y', '-i', inputFile,
          '-vf', filter,
          '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '28',
          '-an', out,
        ], { timeout: 10 * 60 * 1000 }, (err) => {
          resolve(!err && fs.existsSync(out) ? out : null);
        });
      } catch (_) { resolve(null); }
    });
  }

  function measureAlphaShare(file) {
    // Decode the alpha plane and measure the transparent share. The
    // decoder is FORCED to libvpx-vp9: ffmpeg's native VP9 decoder
    // ignores WebM alpha side-data and synthesises a fully opaque
    // plane, which would make every alpha WebM look opaque.
    // Resolves null when the file has no alpha plane / ffmpeg fails.
    if (!ffmpegPath) return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        execFile(ffmpegPath, [
          '-c:v', 'libvpx-vp9', '-i', file,
          '-vf', 'alphaextract', '-frames:v', '16',
          '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
        ], { timeout: 120000, maxBuffer: 512 * 1024 * 1024, encoding: 'buffer' },
        (err, stdout) => {
          if (err || !stdout || !stdout.length) return resolve(null);
          let transparent = 0;
          for (let i = 0; i < stdout.length; i++) {
            if (stdout[i] < 128) transparent += 1;
          }
          resolve(transparent / stdout.length);
        });
      } catch (_) { resolve(null); }
    });
  }

  async function assign(state, jobIdOrFile) {
    if (!STUDIO_STATES.includes(state)) {
      return { ok: false, error: 'unknown state: ' + state };
    }
    const job = findJob(jobIdOrFile);
    const entry = historyEntryFor(jobIdOrFile);
    let sourceFile = null;
    let prompt = '';
    let keyBackground = false;
    let keyColor = cfg().studioKeyColor;
    if (job || entry) {
      sourceFile = (job && job.outputFile) || (entry && entry.outputFile);
      prompt = (job && job.prompt) || (entry && entry.prompt) || '';
      keyBackground = !!((job && job.keyBackground) ||
        (entry && entry.keyBackground));
      keyColor = (job && job.keyColor) || (entry && entry.keyColor) || keyColor;
      if (!sourceFile) return { ok: false, error: 'job has no output file' };
    } else if (typeof jobIdOrFile === 'string' && jobIdOrFile) {
      sourceFile = jobIdOrFile; // direct file path assignment
    } else {
      return { ok: false, error: 'nothing to assign' };
    }
    if (!fs.existsSync(sourceFile)) {
      return { ok: false, error: 'file not found: ' + sourceFile };
    }
    let file = sourceFile;
    let keyed = false;
    let blend = 'normal';
    if (keyBackground && !/-alpha\.webm$/i.test(sourceFile)) {
      if (await probeFfmpeg()) {
        const alpha = await keyToAlpha(sourceFile, keyColor);
        if (alpha) { file = alpha; keyed = true; blend = 'normal'; }
        else blend = 'screen'; // keying failed: CSS fallback metadata
      } else {
        blend = 'screen'; // no ffmpeg: renderer CSS blend fallback
      }
    } else if (/-alpha\.webm$/i.test(sourceFile)) {
      keyed = true;
    }
    // Imported clips arrive pre-keyed (alpha pass-through or import-time
    // keying); the entry's verdict stands even when the file name does
    // not carry the -alpha.webm suffix (pass-through keeps its name).
    if (entry && entry.keyed === true) { keyed = true; blend = 'normal'; }
    const assignment = {
      file, path: file,           // renderer reads entry.file || entry.path
      sourceFile,
      id: job ? job.id : (entry ? entry.jobId : null),
      jobId: job ? job.id : (entry ? entry.jobId : null),
      state, prompt, keyed, blend, keyColor,
      updatedAt: new Date(now()).toISOString(),
    };
    assignments[state] = assignment;
    if (entry) {
      entry.approved = true;
      entry.rejected = false;
      entry.assignedState = state;
      persistHistory();
    }
    if (job) { job.approved = true; persistQueue(); }
    persistAssignments();
    try { send('mocha:studio-assignments', clone(assignments)); } catch (_) {}
    return { ok: true, assignment: clone(assignment), assignments: clone(assignments) };
  }

  /* ------------------------------ status ------------------------------- */
  function snapshot() {
    const c = cfg();
    const counts = {};
    for (const j of jobs) counts[j.status] = (counts[j.status] || 0) + 1;
    const det = lastDetect ? lastDetect.result : null;
    return {
      connected: det ? det.connected : null,
      ready: det ? det.ready : null,
      backend: c.studioBackend,
      comfyUrl: c.studioComfyUrl,
      config: c,
      overnight: {
        enabled: !!c.studioOvernightEnabled,
        startHour: c.studioOvernightStartHour,
        idleMin: c.studioOvernightIdleMin,
      },
      gate: evaluateGate(),
      paused: manualPaused,
      manualOverride,
      runningJobId,
      counts,
      queueLength: eligibleJobs().length,
      states: STUDIO_STATES.slice(),
      idlePool: idlePoolStatus(assignments),
      presets: clone(PRESETS),
      overnightPresets: clone(OVERNIGHT_PRESETS),
      assignments: clone(assignments),
      detect: det ? clone(det) : null,
      guide: det && !det.connected ? setupGuide()
        : det && !det.ready ? setupGuide() : null,
      dirs: { root: rootDir(), clips: clipsDir(), refs: refsDir() },
    };
  }

  async function getStatus(options) {
    const stale = !lastDetect || (now() - lastDetect.at > 30000);
    if ((!options || options.detect !== false) && stale) {
      await detect();
    }
    return snapshot();
  }

  function saveConfig(patch) {
    const inp = patch || {};
    const out = {};
    // Flat studio* keys.
    if (inp.studioComfyUrl != null) out.studioComfyUrl = String(inp.studioComfyUrl);
    if (inp.studioBackend === 'wan' || inp.studioBackend === 'ltx') {
      out.studioBackend = inp.studioBackend;
    }
    if (inp.studioOvernightEnabled != null) {
      out.studioOvernightEnabled = !!inp.studioOvernightEnabled;
    }
    if (inp.studioOvernightStartHour != null) {
      out.studioOvernightStartHour = Math.max(0, Math.min(23,
        Math.floor(Number(inp.studioOvernightStartHour)) || 0));
    }
    if (inp.studioOvernightIdleMin != null) {
      out.studioOvernightIdleMin = Math.max(0,
        Number(inp.studioOvernightIdleMin) || 0);
    }
    if (inp.studioKeyColor != null) out.studioKeyColor = String(inp.studioKeyColor);
    // Nested UI shape: {overnight:{enabled,startHour,idleMin}}.
    const on = inp.overnight;
    if (on && typeof on === 'object') {
      if (on.enabled != null) out.studioOvernightEnabled = !!on.enabled;
      if (on.startHour != null) {
        out.studioOvernightStartHour = Math.max(0, Math.min(23,
          Math.floor(Number(on.startHour)) || 0));
      }
      if (on.idleMin != null) {
        out.studioOvernightIdleMin = Math.max(0, Number(on.idleMin) || 0);
      }
    }
    // A few friendly aliases the UI may send.
    if (inp.comfyUrl != null) out.studioComfyUrl = String(inp.comfyUrl);
    if (inp.backend === 'wan' || inp.backend === 'ltx') out.studioBackend = inp.backend;
    if (inp.keyColor != null) out.studioKeyColor = String(inp.keyColor);
    if (Object.keys(out).length) {
      try { setConfig(out); } catch (_) { /* parent persistence optional */ }
      lastDetect = null; // url/backend may have changed
    }
    void pump();
    return snapshot();
  }

  async function pickReference(hooks) {
    const pick = hooks && hooks.pickReferenceFile;
    if (typeof pick !== 'function') {
      return { ok: false, error: 'No reference picker wired by parent.' };
    }
    const picked = await pick();
    if (!picked) return { ok: false, cancelled: true };
    ensureDirs();
    const base = path.basename(picked).replace(/[^\w.\-]+/g, '_');
    const dest = path.join(refsDir(),
      'ref-' + now().toString(36) + '-' + base);
    try { fs.copyFileSync(picked, dest); } catch (_) { return { ok: true, path: picked, referenceImage: picked }; }
    return { ok: true, path: dest, referenceImage: dest };
  }

  /* ------------------------------ import ------------------------------- */
  async function importFile(srcPath) {
    const picked = String(srcPath || '');
    const ext = path.extname(picked).toLowerCase();
    if (!IMPORT_EXTS.includes(ext)) {
      return { ok: false, error: 'Not a video the Studio can import — pick an .mp4, .webm or .mov file.' };
    }
    if (!fs.existsSync(picked)) {
      return { ok: false, error: 'file not found: ' + picked };
    }
    ensureDirs();
    const id = 'import-' + now().toString(36) + '-' +
      crypto.randomBytes(3).toString('hex');
    const originalName = path.basename(picked);
    const rawBase = path.basename(picked, path.extname(picked))
      .replace(/[^\w.\-]+/g, '_').slice(0, 60) || 'clip';
    // The id prefix makes the stored name collision-safe even when the
    // same file is imported twice.
    const stored = path.join(clipsDir(), id + '-' + rawBase + ext);
    try {
      fs.copyFileSync(picked, stored);
    } catch (e) {
      return { ok: false, error: 'Could not copy the file in: ' + ((e && e.message) || e) };
    }
    // Same post-processing a render gets: alpha pass-through when the
    // file already carries real alpha, otherwise the Studio chromakey
    // path on the configured key colour — decode-verified either way.
    // A failed/garbage key never blocks the import; the clip lands
    // flagged, and an unkeyed import keeps keyBackground so assign()
    // retries keying exactly like it does for a render.
    let file = stored;
    let keyed = false;
    let keyStatus = 'unkeyed';
    let alphaShare = null;
    const hasFfmpeg = await probeFfmpeg();
    if (!hasFfmpeg) {
      keyStatus = 'no-ffmpeg';
    } else {
      if (ext === '.webm') {
        alphaShare = await measureAlphaShare(stored);
        if (importDecision(ext, alphaShare) === 'passthrough') {
          keyed = true;
          keyStatus = 'alpha';
        }
      }
      if (!keyed) {
        const alphaFile = await keyToAlpha(stored, cfg().studioKeyColor);
        if (alphaFile) {
          const share = await measureAlphaShare(alphaFile);
          if (share != null && share >= ALPHA_MIN_SHARE &&
              share <= ALPHA_MAX_SHARE) {
            file = alphaFile;
            keyed = true;
            keyStatus = 'keyed';
            alphaShare = share;
          } else {
            keyStatus = 'key-failed';
            try { fs.unlinkSync(alphaFile); } catch (_) { /* keep copy */ }
          }
        } else {
          keyStatus = 'key-failed';
        }
      }
    }
    const stamp = new Date(now()).toISOString();
    const entry = {
      id, jobId: id, state: 'custom',
      prompt: 'Imported clip — ' + originalName,
      negativePrompt: '', backend: 'import', preset: null, seed: null,
      keyBackground: !keyed, keyColor: cfg().studioKeyColor,
      source: 'import', originalName, importCopy: stored,
      outputFile: file, file,
      keyed, keyStatus, alphaShare,
      createdAt: stamp, finishedAt: stamp,
      approved: false, rejected: false, assignedState: null,
    };
    history.unshift(entry);
    persistHistory();
    // The Studio window refreshes its gallery on finished progress
    // events; an import is instantly finished.
    try { send('mocha:studio-progress', { id, status: 'done', imported: true }); } catch (_) {}
    sayThrottled('New clip imported into the Animation Studio ☕️ ' +
      'Assign it to a state when you are ready.', true);
    return { ok: true, entry: clone(entry) };
  }

  async function importClip(hooks) {
    const pick = hooks && hooks.pickImportFile;
    if (typeof pick !== 'function') {
      return { ok: false, error: 'No import picker wired by parent.' };
    }
    const picked = await pick();
    if (!picked) return { ok: false, cancelled: true };
    return importFile(picked);
  }

  return {
    start, stop, tick, pump,
    enqueue, enqueuePresets, cancel, requeue, pause, resume, runNow,
    detect, getStatus, snapshot, saveConfig,
    approve, reject, assign, pickReference, importClip, importFile,
    listQueue: () => clone(jobs),
    listHistory: () => clone(history),
    getAssignments: () => clone(assignments),
    evaluateGate,
    dirs: () => ({ root: rootDir(), clips: clipsDir(), refs: refsDir() }),
    setupGuide,
  };
}

/* ------------------------------ IPC ------------------------------------ */

function registerAnimationStudioIpc(ipcMain, studio, hooks) {
  const h = hooks || {};
  const handle = (channel, fn) => ipcMain.handle(channel, fn);
  handle('mocha:studio-status', () => studio.getStatus());
  handle('mocha:studio-detect', async (_e, backend) => {
    const det = await studio.detect(backend);
    return Object.assign({}, det, { status: await studio.getStatus({ detect: false }) });
  });
  handle('mocha:studio-queue', () => studio.listQueue());
  handle('mocha:studio-enqueue', (_e, job) => studio.enqueue(job || {}));
  handle('mocha:studio-enqueue-presets', (_e, ids) => studio.enqueuePresets(ids));
  handle('mocha:studio-cancel', (_e, jobId) =>
    studio.cancel(typeof jobId === 'object' && jobId ? jobId.jobId || jobId.id : jobId));
  handle('mocha:studio-pause', () => studio.pause());
  handle('mocha:studio-resume', () => studio.resume());
  handle('mocha:studio-run-now', () => studio.runNow());
  handle('mocha:studio-history', () => studio.listHistory());
  handle('mocha:studio-approve', (_e, jobId) =>
    studio.approve(typeof jobId === 'object' && jobId ? jobId.jobId || jobId.id : jobId));
  handle('mocha:studio-reject', (_e, jobId) =>
    studio.reject(typeof jobId === 'object' && jobId ? jobId.jobId || jobId.id : jobId));
  handle('mocha:studio-assign', (_e, arg, maybeJob) => {
    // Accept {state, jobId|id|file|path} or (state, jobIdOrFile).
    if (arg && typeof arg === 'object') {
      return studio.assign(arg.state,
        arg.jobId || arg.id || arg.file || arg.path);
    }
    return studio.assign(arg, maybeJob);
  });
  handle('mocha:studio-assignments', () => studio.getAssignments());
  handle('mocha:studio-save-config', (_e, patch) => studio.saveConfig(patch || {}));
  handle('mocha:studio-open', () => {
    if (typeof h.openWindow === 'function') h.openWindow();
    return { ok: typeof h.openWindow === 'function' };
  });
  handle('mocha:studio-open-folder', () => {
    const dir = studio.dirs().clips;
    if (typeof h.openFolder === 'function') h.openFolder(dir);
    return { ok: typeof h.openFolder === 'function', path: dir };
  });
  handle('mocha:studio-pick-reference', () => studio.pickReference(h));
  handle('mocha:studio-import', () => studio.importClip(h));
}

module.exports = {
  createAnimationStudio,
  registerAnimationStudioIpc,
  STUDIO_STATES,
  IDLE_TIERS,
  IDLE_TIER_WEIGHTS,
  IDLE_POOL_BUILTINS,
  idlePoolStatus,
  OVERNIGHT_PRESETS,
  PRESETS,
  buildWanWorkflow,
  buildWanAnimateWorkflow,
  buildLtxWorkflow,
  setupGuide,
  // Extras for parent/tests; the contract above is the stable surface.
  MOCHA_STYLE,
  DEFAULT_NEGATIVE,
  MODELS,
  buildPrompt,
  buildNegative,
  IMPORT_EXTS,
  ALPHA_MIN_SHARE,
  ALPHA_MAX_SHARE,
  importDecision,
};
