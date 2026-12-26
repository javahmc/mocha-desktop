'use strict';
/*
 * Mocha Desktop v5 — Module 5: LOCAL IMAGE GENERATION (main process).
 * ---------------------------------------------------------------------------
 * "New outfit / new scene" generation on Coffee's own RTX 3080 via a local
 * ComfyUI (default http://127.0.0.1:8188) or AUTOMATIC1111 WebUI
 * (default http://127.0.0.1:7860, needs --api). Nothing is ever auto-installed
 * and nothing leaves this PC: prompts, the optional reference image, and the
 * results only travel between Mocha and the configured local backend.
 *
 * What it does:
 *   - detectBackends()  health + model list for ComfyUI and A1111
 *   - requestGeneration({kind:'outfit'|'scene'|'portrait'|'custom', ...})
 *     queues ONE job at a time (VRAM + game FPS protection), polls progress,
 *     saves PNG + JSON sidecar into <userData>/generated/ and (for scenes,
 *     or when configured) copies into <userData>/ambient-generated/ with a
 *     manifest.json the ambient window can merge into its rotation.
 *   - Mocha's look is LOCKED in the prompt template (see MOCHA_STYLE) —
 *     requests only change outfit / scene / extras, never face/body/style.
 *   - Optional identity anchors, both off/empty by default:
 *       * LoRA slot        config.imageGenLora (Comfy LoraLoader node /
 *                          A1111 <lora:name:strength> prompt syntax)
 *       * Reference image  config.imageGenReferenceImage (path) +
 *                          config.imageGenIpAdapterEnabled (ComfyUI
 *                          IPAdapter_plus custom nodes) or A1111 ControlNet
 *                          IP-Adapter (config.imageGenA1111ControlNetModel).
 *   - No backend running -> friendly fallback bubble + setup guide text.
 *     Never installs, never downloads models, never phones home.
 *
 * Coordinator wiring: see INTEGRATION-v5-image-game.md. In short:
 *   const { createImageGen, registerImageGenIpc } = require('./modules/image-gen');
 *   const imageGen = createImageGen({ getConfig: () => config, userDataDir,
 *     send, say: (t) => send('mocha:quip', t) });
 *   registerImageGenIpc(ipcMain, imageGen);
 *
 * Pure helpers (prompt building, workflow building, parsers) are exported
 * for headless tests; the factory takes injectable fetch/fs/clock so the
 * whole flow can be tested with mocks and no GPU.
 */

const fsDefault = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ------------------------------ config ------------------------------ */
/* Flat keys, matching main.js DEFAULT_CONFIG / config.json conventions. */
const DEFAULTS = {
  imageGenEnabled: true,            // master switch; generation is on-request only
  imageGenBackend: 'auto',          // auto | comfyui | a1111 | off
  imageGenComfyUrl: 'http://127.0.0.1:8188',
  imageGenA1111Url: 'http://127.0.0.1:7860',
  imageGenCheckpoint: '',           // '' = first checkpoint the backend reports
  imageGenLora: '',                 // LoRA file/name slot, '' = none
  imageGenLoraStrength: 0.8,
  imageGenReferenceImage: '',       // path to a Mocha reference image, '' = none
  imageGenIpAdapterEnabled: false,  // ComfyUI: needs ComfyUI_IPAdapter_plus nodes
  imageGenIpAdapterPreset: 'PLUS FACE (portraits)',
  imageGenIpAdapterWeight: 0.75,
  imageGenA1111ControlNetModel: '', // A1111: ControlNet IP-Adapter model name
  imageGenSteps: 28,
  imageGenCfg: 6.5,
  imageGenSaveToAmbient: true,      // scenes (and outfits if asked) -> ambient rotation
  imageGenWorkflowPath: '',         // optional user ComfyUI API workflow JSON to patch
};

const FALLBACK_BUBBLE =
  'I tried to paint myself a new fit, but there\'s no local image brain ' +
  'running yet — start ComfyUI or A1111 and ask me again. Tray menu has ' +
  'the setup steps. No rush, I\'m cute in this outfit too. ☕️';

/* ------------------------- locked Mocha look ------------------------ */
/* Established reference (IDENTITY.md, approved 2026-12-26): sketchy
 * painterly Y2K, cute-girl-core face in every look, thick proportions with
 * a soft belly (no abs), smaller chest. Wardrobe/scene change ONLY. */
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
  'thick curvy proportions with a soft belly',
  'smaller chest',
  'silver hoop earrings',
  'layered silver jewelry',
  'belly chain',
  'Y2K strap details',
  'subtle butterfly and star Y2K accents',
  'palette of pink lavender baby blue silver chrome black warm brown espresso caramel and latte cream',
  'confident slightly mischievous expression',
].join(', ');

const MOCHA_NEGATIVE = [
  'photorealistic', '3d render', 'cgi', 'polished doll', 'chibi', 'child',
  'teenager', 'abs', 'muscular', 'flat stomach', 'skinny', 'huge chest',
  'straight hair', 'short hair', 'no bangs', 'bare forehead', 'plain makeup',
  'dull eyes', 'different character', 'face change', 'skin tone change',
  'bad anatomy', 'extra fingers', 'missing fingers', 'deformed hands',
  'extra limbs', 'blurry', 'low quality', 'watermark', 'text', 'logo',
].join(', ');

const OUTFIT_PRESETS = [
  'pink Y2K crop top, high-waisted bikini straps over baggy flared pants, white platform shoes, silver belly chain, star hair clips',
  'lavender baby tee and low-rise baggy cargo pants with chrome chain belt, pink headphones around neck, chunky sneakers',
  'baby blue velour tracksuit with rhinestone butterfly, cropped zip hoodie, silver hoops, glossy lip gloss',
  'black and pink pleated mini skirt with leg warmers, graphic baby tee, platform Mary Janes, layered necklaces',
  'espresso brown corset top with latte cream baggy parachute pants, gold and silver layered jewelry, tiny shoulder bag',
  'silver chrome puffer jacket over pink crop top, baggy denim with star patches, chunky boots',
  'cozy oversized caramel sweater dress, thigh-high socks, messy locs with butterfly clips, holding a coffee cup',
  'Y2K tennis-core fit, pink pleated skirt, cropped polo, visor, white platforms, belly chain',
];

const SCENE_PRESETS = [
  'pressing her face against the screen, cheeks squished on the glass, fourth-wall breaking, playful',
  'cozy bedroom at night, pink LED glow, plushies, fairy lights, laptop and coffee mug',
  'Orlando rooftop at golden hour, city skyline, warm breeze in her locs',
  'neon gaming room, RGB glow, gaming chair, cat on the desk, snacks',
  'coffee shop morning, latte art, sunbeams through the window, sketchbook open',
  'rainy window, fogged glass with a heart drawn in the fog, cozy sweater',
  'beach sunset, pastel sky, wind, holding an iced coffee',
  'pool day, inflatable float, sunglasses on her head, lemonade',
  'lofi study desk at night, warm lamp, headphones, notebook and stickers',
  'night drive, passenger seat, city lights bokeh, music vibes',
];

const KIND_DEFAULTS = {
  outfit:   { width: 832,  height: 1216, framing: 'full body fashion illustration, standing pose, simple pastel backdrop, outfit clearly visible head to shoes' },
  portrait: { width: 1024, height: 1024, framing: 'waist-up portrait, looking at viewer' },
  scene:    { width: 1216, height: 832,  framing: 'wide cinematic scene illustration, Mocha in the environment, ambient wallpaper composition with breathing room around her' },
  custom:   { width: 1024, height: 1024, framing: '' },
};

/* --------------------------- pure helpers --------------------------- */
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function cleanText(v, max = 400) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
}

function slugify(text, max = 40) {
  const s = cleanText(text, 120).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max)
    .replace(/-+$/, '');
  return s || 'mocha';
}

function normalizeBackendUrl(url, fallback) {
  const raw = cleanText(url || fallback, 200).replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+(:\d+)?(\/[^\s]*)?$/.test(raw)) return fallback;
  return raw;
}

function isLoopbackUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(String(url || ''));
}

function normalizeConfig(config) {
  const c = { ...DEFAULTS, ...(config || {}) };
  c.imageGenEnabled = c.imageGenEnabled !== false;
  if (!['auto', 'comfyui', 'a1111', 'off'].includes(c.imageGenBackend)) c.imageGenBackend = 'auto';
  c.imageGenComfyUrl = normalizeBackendUrl(c.imageGenComfyUrl, DEFAULTS.imageGenComfyUrl);
  c.imageGenA1111Url = normalizeBackendUrl(c.imageGenA1111Url, DEFAULTS.imageGenA1111Url);
  c.imageGenCheckpoint = cleanText(c.imageGenCheckpoint, 200);
  c.imageGenLora = cleanText(c.imageGenLora, 200);
  c.imageGenLoraStrength = clamp(isNum(c.imageGenLoraStrength) ? c.imageGenLoraStrength : 0.8, 0, 1.5);
  c.imageGenReferenceImage = cleanText(c.imageGenReferenceImage, 500);
  c.imageGenIpAdapterEnabled = !!c.imageGenIpAdapterEnabled;
  c.imageGenIpAdapterWeight = clamp(isNum(c.imageGenIpAdapterWeight) ? c.imageGenIpAdapterWeight : 0.75, 0, 1.5);
  c.imageGenSteps = Math.round(clamp(isNum(c.imageGenSteps) ? c.imageGenSteps : 28, 8, 60));
  c.imageGenCfg = clamp(isNum(c.imageGenCfg) ? c.imageGenCfg : 6.5, 1, 15);
  c.imageGenSaveToAmbient = c.imageGenSaveToAmbient !== false;
  return c;
}

/*
 * Build the locked-look prompt. Requests change outfit/scene/extra only.
 * opts: {kind, outfit, scene, extra|prompt, random} — outfit/scene fall back
 * to a preset (random pick via opts.pickIndex for deterministic tests).
 */
function buildMochaPrompt(opts = {}) {
  const kind = KIND_DEFAULTS[opts.kind] ? opts.kind : 'outfit';
  const pickPreset = (list) => {
    const i = Number.isInteger(opts.pickIndex)
      ? ((opts.pickIndex % list.length) + list.length) % list.length
      : Math.floor(Math.random() * list.length);
    return list[i];
  };
  let outfit = cleanText(opts.outfit);
  let scene = cleanText(opts.scene);
  const extra = cleanText(opts.extra || opts.prompt);
  if (kind === 'outfit' && !outfit) outfit = pickPreset(OUTFIT_PRESETS);
  if (kind === 'scene' && !scene) scene = pickPreset(SCENE_PRESETS);
  if (kind === 'scene' && !outfit) outfit = pickPreset(OUTFIT_PRESETS);
  if (kind === 'portrait' && !outfit && !scene) outfit = pickPreset(OUTFIT_PRESETS);

  const parts = [MOCHA_STYLE];
  if (outfit) parts.push('wearing ' + outfit);
  if (scene) parts.push(scene);
  if (KIND_DEFAULTS[kind].framing) parts.push(KIND_DEFAULTS[kind].framing);
  if (extra) parts.push(extra);
  parts.push('high quality illustration, detailed, cohesive character design');
  return {
    kind,
    outfit: outfit || null,
    scene: scene || null,
    positive: parts.join(', '),
    negative: MOCHA_NEGATIVE + (cleanText(opts.negativeExtra) ? ', ' + cleanText(opts.negativeExtra) : ''),
  };
}

function resolveSize(kind, opts = {}) {
  const base = KIND_DEFAULTS[kind] || KIND_DEFAULTS.custom;
  const snap = (v, fallback) => {
    const n = isNum(v) ? Math.round(v / 8) * 8 : fallback;
    return clamp(n, 384, 1536);
  };
  return { width: snap(opts.width, base.width), height: snap(opts.height, base.height) };
}

/*
 * ComfyUI API-format workflow (the graph POSTed to /prompt). Stock nodes
 * only unless LoRA / IP-Adapter slots are configured:
 *   - LoRA: LoraLoader (stock) spliced between checkpoint and CLIP encodes.
 *   - IP-Adapter: IPAdapterUnifiedLoader + IPAdapterAdvanced + LoadImage
 *     (ComfyUI_IPAdapter_plus custom nodes; reference must already be
 *     uploaded to ComfyUI's input folder — requestGeneration uploads it and
 *     passes the returned filename as opts.referenceFilename).
 * Node ids are stable strings so workflows/mocha-comfyui.json and this
 * builder stay the same shape.
 */
function buildComfyWorkflow(opts = {}) {
  const positive = cleanText(opts.positive, 3000) || MOCHA_STYLE;
  const negative = cleanText(opts.negative, 2000) || MOCHA_NEGATIVE;
  const checkpoint = cleanText(opts.checkpoint, 200) || 'REPLACE_WITH_YOUR_CHECKPOINT.safetensors';
  const seed = Number.isInteger(opts.seed) ? opts.seed : Math.floor(Math.random() * 2 ** 31);
  const { width, height } = resolveSize(opts.kind || 'outfit', opts);
  const steps = Math.round(clamp(isNum(opts.steps) ? opts.steps : 28, 8, 60));
  const cfg = clamp(isNum(opts.cfg) ? opts.cfg : 6.5, 1, 15);

  const wf = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: positive, clip: ['1', 1] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['1', 1] } },
    '4': { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    '5': {
      class_type: 'KSampler',
      inputs: {
        seed, steps, cfg,
        sampler_name: cleanText(opts.sampler, 40) || 'dpmpp_2m',
        scheduler: cleanText(opts.scheduler, 40) || 'karras',
        denoise: 1,
        model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0],
      },
    },
    '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    '7': { class_type: 'SaveImage', inputs: { filename_prefix: 'mocha', images: ['6', 0] } },
  };

  if (opts.lora) {
    wf['8'] = {
      class_type: 'LoraLoader',
      inputs: {
        lora_name: cleanText(opts.lora, 200),
        strength_model: clamp(isNum(opts.loraStrength) ? opts.loraStrength : 0.8, 0, 1.5),
        strength_clip: clamp(isNum(opts.loraStrength) ? opts.loraStrength : 0.8, 0, 1.5),
        model: ['1', 0], clip: ['1', 1],
      },
    };
    wf['2'].inputs.clip = ['8', 1];
    wf['3'].inputs.clip = ['8', 1];
    wf['5'].inputs.model = ['8', 0];
  }

  if (opts.ipAdapter && opts.referenceFilename) {
    wf['9'] = { class_type: 'LoadImage', inputs: { image: cleanText(opts.referenceFilename, 200) } };
    wf['10'] = {
      class_type: 'IPAdapterUnifiedLoader',
      inputs: {
        preset: cleanText(opts.ipAdapterPreset, 80) || DEFAULTS.imageGenIpAdapterPreset,
        model: wf['5'].inputs.model,
      },
    };
    wf['11'] = {
      class_type: 'IPAdapterAdvanced',
      inputs: {
        weight: clamp(isNum(opts.ipAdapterWeight) ? opts.ipAdapterWeight : 0.75, 0, 1.5),
        weight_type: 'linear',
        combine_embeds: 'concat',
        start_at: 0,
        end_at: 1,
        embeds_scaling: 'V only',
        model: ['10', 0], ipadapter: ['10', 1], image: ['9', 0],
      },
    };
    wf['5'].inputs.model = ['11', 0];
  }
  return wf;
}

/* Patch a user-supplied API workflow: replace checkpoint + prompt texts on
 * the first matching nodes, leave everything else (their LoRA/IP-Adapter
 * wiring) untouched. Returns a deep copy; throws on a non-workflow. */
function patchComfyWorkflow(template, opts = {}) {
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    throw new Error('workflow template is not a ComfyUI API workflow object');
  }
  const wf = JSON.parse(JSON.stringify(template));
  let clipSeen = 0;
  for (const node of Object.values(wf)) {
    if (!node || typeof node !== 'object') continue;
    if (node.class_type === 'CheckpointLoaderSimple' && opts.checkpoint) {
      node.inputs = node.inputs || {};
      node.inputs.ckpt_name = opts.checkpoint;
    }
    if (node.class_type === 'CLIPTextEncode' && node.inputs && typeof node.inputs.text === 'string') {
      // Convention (also used by workflows/mocha-comfyui.json): first
      // CLIPTextEncode = positive, second = negative.
      if (clipSeen === 0 && opts.positive) node.inputs.text = opts.positive;
      if (clipSeen === 1 && opts.negative) node.inputs.text = opts.negative;
      clipSeen += 1;
    }
    if (node.class_type === 'KSampler' && node.inputs && Number.isInteger(opts.seed)) {
      node.inputs.seed = opts.seed;
    }
  }
  return wf;
}

/* AUTOMATIC1111 txt2img payload. LoRA rides the prompt syntax; reference
 * image only via ControlNet IP-Adapter when a model is configured. */
function buildA1111Payload(opts = {}) {
  const { width, height } = resolveSize(opts.kind || 'outfit', opts);
  let prompt = cleanText(opts.positive, 3000) || MOCHA_STYLE;
  if (opts.lora) {
    const name = cleanText(opts.lora, 200).replace(/\.(safetensors|ckpt|pt)$/i, '');
    const strength = clamp(isNum(opts.loraStrength) ? opts.loraStrength : 0.8, 0, 1.5);
    prompt += ` <lora:${name}:${strength}>`;
  }
  const payload = {
    prompt,
    negative_prompt: cleanText(opts.negative, 2000) || MOCHA_NEGATIVE,
    seed: Number.isInteger(opts.seed) ? opts.seed : -1,
    steps: Math.round(clamp(isNum(opts.steps) ? opts.steps : 28, 8, 60)),
    cfg_scale: clamp(isNum(opts.cfg) ? opts.cfg : 6.5, 1, 15),
    width, height,
    sampler_name: cleanText(opts.sampler, 60) || 'DPM++ 2M Karras',
    batch_size: 1,
    n_iter: 1,
    restore_faces: false,
    tiling: false,
    override_settings: {},
  };
  if (opts.checkpoint) payload.override_settings.sd_model_checkpoint = cleanText(opts.checkpoint, 200);
  if (opts.controlNetModel && opts.referenceBase64) {
    payload.alwayson_scripts = {
      controlnet: {
        args: [{
          enabled: true,
          module: 'ip-adapter_clip_sd15',
          model: cleanText(opts.controlNetModel, 200),
          weight: clamp(isNum(opts.ipAdapterWeight) ? opts.ipAdapterWeight : 0.75, 0, 1.5),
          image: opts.referenceBase64,
          resize_mode: 'Crop and Resize',
          control_mode: 'Balanced',
        }],
      },
    };
  }
  return payload;
}

/* ------------------------------ parsers ------------------------------ */
function parseComfyModels(objectInfo) {
  // GET /object_info/CheckpointLoaderSimple ->
  // {CheckpointLoaderSimple:{input:{required:{ckpt_name:[["a.safetensors",...],{}]}}}}
  try {
    const node = objectInfo && objectInfo.CheckpointLoaderSimple;
    const list = node.input.required.ckpt_name[0];
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  } catch (_) { return []; }
}

function parseComfyLoras(objectInfo) {
  try {
    const node = objectInfo && objectInfo.LoraLoader;
    const list = node.input.required.lora_name[0];
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  } catch (_) { return []; }
}

function parseA1111Models(json) {
  if (!Array.isArray(json)) return [];
  return json.map((m) => (m && (m.title || m.model_name || m.filename)) || null)
    .filter((x) => typeof x === 'string' && x);
}

/* GET /history/{prompt_id} -> first output image descriptor or null. */
function parseComfyHistory(history, promptId) {
  const entry = history && (history[promptId] || Object.values(history)[0]);
  if (!entry) return null;
  if (entry.status && entry.status.status_str === 'error') {
    return { error: 'ComfyUI reported an error for this job (check its console).' };
  }
  const outputs = entry.outputs || {};
  for (const nodeOut of Object.values(outputs)) {
    const images = nodeOut && nodeOut.images;
    if (Array.isArray(images) && images.length) {
      const img = images[0];
      return { filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' };
    }
  }
  return null; // still running / queued
}

function outputFilename(job, now = Date.now()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const label = job.scene || job.outfit || job.kind || 'mocha';
  return `mocha-${job.kind || 'outfit'}-${stamp}-${slugify(label, 32)}.png`;
}

function setupGuide(backend) {
  const comfy = [
    'ComfyUI (recommended on the RTX 3080):',
    '1. Download the ComfyUI Windows portable build from github.com/comfyanonymous/ComfyUI and unzip it (e.g. C:\\AI\\ComfyUI).',
    '2. Put an SDXL illustration/anime-painterly checkpoint (.safetensors) in ComfyUI\\models\\checkpoints.',
    '3. Run run_nvidia_gpu.bat — it serves http://127.0.0.1:8188, which is exactly where Mocha looks.',
    '4. Optional identity anchors: a Mocha LoRA in models\\loras (set imageGenLora in config), and/or the ComfyUI_IPAdapter_plus custom node + a reference image (imageGenReferenceImage + imageGenIpAdapterEnabled).',
    '5. Ask Mocha for a "new outfit" or "new scene" — results land in %APPDATA%\\MochaDesktop\\generated.',
  ].join('\n');
  const a1111 = [
    'AUTOMATIC1111 WebUI:',
    '1. Install stable-diffusion-webui (github.com/AUTOMATIC1111/stable-diffusion-webui).',
    '2. Add --api to COMMANDLINE_ARGS in webui-user.bat, then launch — Mocha talks to http://127.0.0.1:7860.',
    '3. Put a checkpoint in models\\Stable-diffusion and pick it in the WebUI (or set imageGenCheckpoint).',
    '4. Optional: LoRA in models\\Lora (imageGenLora), ControlNet IP-Adapter model for the reference image (imageGenA1111ControlNetModel).',
  ].join('\n');
  if (backend === 'comfyui') return comfy;
  if (backend === 'a1111') return a1111;
  return comfy + '\n\n' + a1111 + '\n\nMocha never installs these for you — your PC, your call.';
}

/* ------------------------------ factory ------------------------------ */
function createImageGen(deps = {}) {
  const getConfig = deps.getConfig || (() => ({}));
  const userDataDir = deps.userDataDir || (() => path.join(process.cwd(), 'MochaDesktop'));
  const send = deps.send || (() => {});
  const say = deps.say || ((text) => send('mocha:quip', text));
  const fetchImpl = deps.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  const fs = deps.fsImpl || fsDefault;
  const now = deps.now || (() => Date.now());
  const log = deps.log || ((...a) => console.log('[mocha:image-gen]', ...a));
  const pollMs = deps.pollMs || 1500;
  const jobTimeoutMs = deps.jobTimeoutMs || 10 * 60 * 1000;

  const jobs = new Map();       // id -> job record
  const queue = [];             // queued job ids (single-flight GPU)
  let runningId = null;
  let detectCache = { at: 0, result: null };
  let stopped = false;

  const cfg = () => normalizeConfig(getConfig());
  const generatedDir = () => path.join(userDataDir(), 'generated');
  const ambientDir = () => path.join(userDataDir(), 'ambient-generated');

  function emit(type, job, extra = {}) {
    try {
      send('mocha:image-gen', {
        type,
        job: job ? publicJob(job) : null,
        ...extra,
      });
    } catch (_) { /* renderer gone; job still completes */ }
  }

  function publicJob(job) {
    return {
      id: job.id, kind: job.kind, outfit: job.outfit, scene: job.scene,
      status: job.status, progress: job.progress, backend: job.backend,
      seed: job.seed, file: job.file || null, ambientFile: job.ambientFile || null,
      error: job.error || null, createdAt: job.createdAt, finishedAt: job.finishedAt || null,
    };
  }

  async function fetchJson(url, opts = {}, timeoutMs = 2500) {
    if (!fetchImpl) throw new Error('no fetch available in this runtime');
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, { ...opts, signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
      return await res.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* -------- detection / health / models -------- */
  async function probeComfy(c) {
    const base = c.imageGenComfyUrl;
    try {
      const stats = await fetchJson(base + '/system_stats', {}, 1800);
      let checkpoints = [];
      let loras = [];
      try { checkpoints = parseComfyModels(await fetchJson(base + '/object_info/CheckpointLoaderSimple', {}, 2500)); } catch (_) {}
      try { loras = parseComfyLoras(await fetchJson(base + '/object_info/LoraLoader', {}, 2500)); } catch (_) {}
      const device = stats && Array.isArray(stats.devices) && stats.devices[0]
        ? cleanText(stats.devices[0].name, 80) : null;
      return { backend: 'comfyui', ok: true, url: base, loopback: isLoopbackUrl(base), checkpoints, loras, device };
    } catch (err) {
      return { backend: 'comfyui', ok: false, url: base, loopback: isLoopbackUrl(base), checkpoints: [], loras: [], error: err.message };
    }
  }

  async function probeA1111(c) {
    const base = c.imageGenA1111Url;
    try {
      const models = parseA1111Models(await fetchJson(base + '/sdapi/v1/sd-models', {}, 2500));
      return { backend: 'a1111', ok: true, url: base, loopback: isLoopbackUrl(base), checkpoints: models, loras: [] };
    } catch (err) {
      return { backend: 'a1111', ok: false, url: base, loopback: isLoopbackUrl(base), checkpoints: [], loras: [], error: err.message };
    }
  }

  async function detectBackends({ force = false } = {}) {
    const c = cfg();
    if (!force && detectCache.result && now() - detectCache.at < 30000) return detectCache.result;
    const [comfyui, a1111] = await Promise.all([probeComfy(c), probeA1111(c)]);
    let preferred = null;
    if (c.imageGenBackend === 'comfyui' && comfyui.ok) preferred = 'comfyui';
    else if (c.imageGenBackend === 'a1111' && a1111.ok) preferred = 'a1111';
    else if (c.imageGenBackend === 'auto') preferred = comfyui.ok ? 'comfyui' : (a1111.ok ? 'a1111' : null);
    const result = { comfyui, a1111, preferred, checkedAt: now() };
    detectCache = { at: now(), result };
    return result;
  }

  async function listModels(backend) {
    const det = await detectBackends({ force: true });
    const target = backend === 'a1111' ? det.a1111 : det.comfyui;
    return { backend: target.backend, ok: target.ok, checkpoints: target.checkpoints, loras: target.loras || [] };
  }

  function getStatus() {
    const c = cfg();
    return {
      enabled: c.imageGenEnabled && c.imageGenBackend !== 'off',
      backendPref: c.imageGenBackend,
      comfyUrl: c.imageGenComfyUrl,
      a1111Url: c.imageGenA1111Url,
      checkpoint: c.imageGenCheckpoint || null,
      lora: c.imageGenLora || null,
      referenceImage: c.imageGenReferenceImage || null,
      ipAdapterEnabled: c.imageGenIpAdapterEnabled,
      detected: detectCache.result
        ? { comfyui: detectCache.result.comfyui.ok, a1111: detectCache.result.a1111.ok, preferred: detectCache.result.preferred }
        : null,
      running: runningId,
      queued: queue.length,
      generatedDir: generatedDir(),
      ambientDir: ambientDir(),
    };
  }

  /* -------- saving -------- */
  function ensureDirs() {
    fs.mkdirSync(generatedDir(), { recursive: true });
    fs.mkdirSync(ambientDir(), { recursive: true });
  }

  function updateAmbientManifest(entry) {
    const manifestPath = path.join(ambientDir(), 'manifest.json');
    let manifest = { scenes: [] };
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && Array.isArray(parsed.scenes)) manifest = parsed;
    } catch (_) { /* first run */ }
    manifest.scenes = manifest.scenes.filter((s) => s && s.file !== entry.file);
    manifest.scenes.push(entry);
    manifest.scenes = manifest.scenes.slice(-60); // rotation pool cap
    manifest.updatedAt = new Date(now()).toISOString();
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    return manifest;
  }

  function listAmbientGenerated() {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(ambientDir(), 'manifest.json'), 'utf8'));
      if (!manifest || !Array.isArray(manifest.scenes)) return [];
      return manifest.scenes
        .filter((s) => s && s.file && fs.existsSync(path.join(ambientDir(), s.file)))
        .map((s) => ({
          id: 'generated-' + slugify(s.file.replace(/\.png$/i, ''), 48),
          name: s.name || 'Generated Mocha',
          file: path.join(ambientDir(), s.file),
          kind: s.kind || 'scene',
          day: 2, night: 2,
        }));
    } catch (_) { return []; }
  }

  function listGenerated(limit = 24) {
    try {
      return fs.readdirSync(generatedDir())
        .filter((f) => /\.png$/i.test(f))
        .sort().reverse().slice(0, clamp(limit, 1, 100))
        .map((f) => ({ file: path.join(generatedDir(), f), name: f }));
    } catch (_) { return []; }
  }

  function saveResult(job, pngBuffer) {
    ensureDirs();
    const filename = outputFilename(job, now());
    const file = path.join(generatedDir(), filename);
    fs.writeFileSync(file, pngBuffer);
    job.file = file;
    const sidecar = {
      kind: job.kind, outfit: job.outfit, scene: job.scene,
      positive: job.positive, negative: job.negative,
      backend: job.backend, checkpoint: job.checkpoint, seed: job.seed,
      width: job.width, height: job.height,
      createdAt: new Date(now()).toISOString(),
    };
    try { fs.writeFileSync(file.replace(/\.png$/i, '.json'), JSON.stringify(sidecar, null, 2)); } catch (_) {}
    const wantAmbient = job.saveToAmbient != null
      ? !!job.saveToAmbient
      : (cfg().imageGenSaveToAmbient && job.kind === 'scene');
    if (wantAmbient) {
      const ambientFile = path.join(ambientDir(), filename);
      fs.copyFileSync(file, ambientFile);
      job.ambientFile = ambientFile;
      updateAmbientManifest({
        file: filename,
        name: cleanText(job.scene || job.outfit || 'Generated Mocha', 60),
        kind: job.kind,
        createdAt: sidecar.createdAt,
      });
    }
    return file;
  }

  /* -------- ComfyUI generation -------- */
  async function uploadReferenceToComfy(c, base) {
    const refPath = c.imageGenReferenceImage;
    if (!refPath || !fs.existsSync(refPath)) return null;
    const bytes = fs.readFileSync(refPath);
    const name = 'mocha-reference' + (path.extname(refPath) || '.png');
    if (typeof FormData === 'undefined' || typeof Blob === 'undefined') return null;
    const form = new FormData();
    form.append('image', new Blob([bytes]), name);
    form.append('overwrite', 'true');
    const res = await fetchImpl(base + '/upload/image', { method: 'POST', body: form });
    if (!res.ok) throw new Error('reference upload failed: HTTP ' + res.status);
    const json = await res.json();
    return json && json.name ? json.name : name;
  }

  async function runComfy(job, c, det) {
    const base = c.imageGenComfyUrl;
    job.checkpoint = c.imageGenCheckpoint || det.comfyui.checkpoints[0] || '';
    if (!job.checkpoint) {
      throw new Error('ComfyUI is running but reports no checkpoints — drop one in models\\checkpoints.');
    }
    let referenceFilename = null;
    if (c.imageGenIpAdapterEnabled && c.imageGenReferenceImage) {
      referenceFilename = await uploadReferenceToComfy(c, base);
      if (!referenceFilename) log('IP-Adapter on but reference upload unavailable; continuing without it');
    }
    let workflow;
    if (c.imageGenWorkflowPath && fs.existsSync(c.imageGenWorkflowPath)) {
      const template = JSON.parse(fs.readFileSync(c.imageGenWorkflowPath, 'utf8'));
      workflow = patchComfyWorkflow(template, {
        checkpoint: job.checkpoint, positive: job.positive,
        negative: job.negative, seed: job.seed,
      });
    } else {
      workflow = buildComfyWorkflow({
        kind: job.kind, positive: job.positive, negative: job.negative,
        checkpoint: job.checkpoint, seed: job.seed,
        width: job.width, height: job.height,
        steps: c.imageGenSteps, cfg: c.imageGenCfg,
        lora: c.imageGenLora || null, loraStrength: c.imageGenLoraStrength,
        ipAdapter: c.imageGenIpAdapterEnabled,
        ipAdapterPreset: c.imageGenIpAdapterPreset,
        ipAdapterWeight: c.imageGenIpAdapterWeight,
        referenceFilename,
      });
    }
    job.workflow = workflow;
    const queued = await fetchJson(base + '/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: 'mocha-desktop-' + job.id }),
    }, 15000);
    if (!queued || !queued.prompt_id) {
      const detail = queued && queued.node_errors && Object.keys(queued.node_errors).length
        ? ' Node errors: ' + JSON.stringify(queued.node_errors).slice(0, 300) : '';
      throw new Error('ComfyUI did not accept the workflow.' + detail);
    }
    job.backendJobId = queued.prompt_id;
    job.status = 'running';
    job.progress = null; // ComfyUI % needs a websocket; we report stage honestly
    emit('progress', job, { stage: 'running' });

    const deadline = now() + jobTimeoutMs;
    while (!stopped && now() < deadline) {
      if (job.cancelled) {
        try { await fetchJson(base + '/interrupt', { method: 'POST' }, 3000); } catch (_) {}
        throw new Error('cancelled');
      }
      await sleep(pollMs);
      let history = null;
      try { history = await fetchJson(base + '/history/' + encodeURIComponent(job.backendJobId), {}, 5000); } catch (_) { continue; }
      const found = parseComfyHistory(history, job.backendJobId);
      if (found && found.error) throw new Error(found.error);
      if (found && found.filename) {
        const qs = new URLSearchParams({
          filename: found.filename, subfolder: found.subfolder || '', type: found.type || 'output',
        });
        const res = await fetchImpl(base + '/view?' + qs.toString());
        if (!res.ok) throw new Error('could not download result from ComfyUI: HTTP ' + res.status);
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) throw new Error('ComfyUI returned an empty image');
        return buf;
      }
      // Queue position as a coarse progress hint.
      try {
        const q = await fetchJson(base + '/queue', {}, 3000);
        const pending = (q && q.queue_pending) || [];
        const idx = pending.findIndex((item) => Array.isArray(item) && item[1] === job.backendJobId);
        job.progress = idx >= 0 ? 0 : null;
        emit('progress', job, { stage: idx >= 0 ? 'queued-in-backend' : 'running', queueAhead: Math.max(0, idx) });
      } catch (_) { /* progress is best-effort */ }
    }
    throw new Error(stopped ? 'app shutting down' : 'generation timed out');
  }

  /* -------- A1111 generation -------- */
  async function runA1111(job, c, det) {
    const base = c.imageGenA1111Url;
    job.checkpoint = c.imageGenCheckpoint || det.a1111.checkpoints[0] || '';
    let referenceBase64 = null;
    if (c.imageGenA1111ControlNetModel && c.imageGenReferenceImage && fs.existsSync(c.imageGenReferenceImage)) {
      referenceBase64 = fs.readFileSync(c.imageGenReferenceImage).toString('base64');
    }
    const payload = buildA1111Payload({
      kind: job.kind, positive: job.positive, negative: job.negative,
      checkpoint: job.checkpoint || null, seed: job.seed,
      width: job.width, height: job.height,
      steps: c.imageGenSteps, cfg: c.imageGenCfg,
      lora: c.imageGenLora || null, loraStrength: c.imageGenLoraStrength,
      controlNetModel: c.imageGenA1111ControlNetModel || null,
      referenceBase64, ipAdapterWeight: c.imageGenIpAdapterWeight,
    });
    job.status = 'running';
    emit('progress', job, { stage: 'running' });
    // Progress poller runs alongside the blocking txt2img call.
    let polling = true;
    const poller = (async () => {
      while (polling && !stopped) {
        await sleep(pollMs);
        if (!polling) break;
        try {
          const p = await fetchJson(base + '/sdapi/v1/progress', {}, 3000);
          if (p && isNum(p.progress)) {
            job.progress = clamp(p.progress, 0, 1);
            emit('progress', job, { stage: 'running' });
          }
        } catch (_) { /* best-effort */ }
        if (job.cancelled) {
          try { await fetchJson(base + '/sdapi/v1/interrupt', { method: 'POST' }, 3000); } catch (_) {}
        }
      }
    })();
    try {
      const result = await fetchJson(base + '/sdapi/v1/txt2img', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }, jobTimeoutMs);
      const b64 = result && Array.isArray(result.images) && result.images[0];
      if (!b64) throw new Error('A1111 returned no image');
      if (job.cancelled) throw new Error('cancelled');
      return Buffer.from(String(b64).replace(/^data:image\/\w+;base64,/, ''), 'base64');
    } finally {
      polling = false;
      poller.catch(() => {});
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /* -------- queue / request API -------- */
  async function runJob(job) {
    const c = cfg();
    try {
      const det = await detectBackends({ force: true });
      const backend = job.backendPref && job.backendPref !== 'auto'
        ? (det[job.backendPref] && det[job.backendPref].ok ? job.backendPref : null)
        : det.preferred;
      if (!backend) {
        job.status = 'unavailable';
        job.error = 'no local image backend running';
        job.finishedAt = now();
        emit('unavailable', job, { bubble: FALLBACK_BUBBLE, setupGuide: setupGuide() });
        say(FALLBACK_BUBBLE);
        return job;
      }
      job.backend = backend;
      job.status = 'starting';
      emit('progress', job, { stage: 'starting' });
      say(job.kind === 'scene'
        ? 'Painting a new scene on your GPU… give me a sec, Coffee ✦'
        : 'New fit loading… painting it on your GPU, one sec ✦');
      const png = backend === 'comfyui'
        ? await runComfy(job, c, det)
        : await runA1111(job, c, det);
      saveResult(job, png);
      job.status = 'done';
      job.progress = 1;
      job.finishedAt = now();
      emit('done', job);
      say(job.ambientFile
        ? 'Done! New scene saved and added to my ambient rotation. Rate the fit, Coffee ☕️'
        : 'Done! New look saved to my generated folder. Rate the fit, Coffee ☕️');
      return job;
    } catch (err) {
      job.status = job.cancelled ? 'cancelled' : 'error';
      job.error = err.message;
      job.finishedAt = now();
      emit('error', job);
      if (!job.cancelled) {
        say('The paint job hit a snag: ' + cleanText(err.message, 160));
      }
      log('job failed:', err.message);
      return job;
    } finally {
      runningId = null;
      const nextId = queue.shift();
      if (nextId && !stopped) {
        const next = jobs.get(nextId);
        if (next && next.status === 'queued') {
          runningId = next.id;
          runJob(next).catch(() => {});
        }
      }
    }
  }

  /*
   * requestGeneration({kind, outfit, scene, extra, seed, width, height,
   *                    backend, saveToAmbient}) -> job (public view).
   * Async completion arrives via 'mocha:image-gen' events + bubble.
   * Use whenDone(id) to await in main-process code/tests.
   */
  function requestGeneration(request = {}) {
    const c = cfg();
    const built = buildMochaPrompt(request);
    const size = resolveSize(built.kind, request);
    const job = {
      id: crypto.randomUUID ? crypto.randomUUID() : String(now()) + '-' + Math.random(),
      kind: built.kind,
      outfit: built.outfit,
      scene: built.scene,
      positive: built.positive,
      negative: built.negative,
      seed: Number.isInteger(request.seed) ? request.seed : Math.floor(Math.random() * 2 ** 31),
      width: size.width,
      height: size.height,
      backendPref: ['comfyui', 'a1111', 'auto'].includes(request.backend) ? request.backend : c.imageGenBackend,
      backend: null,
      checkpoint: null,
      status: 'queued',
      progress: null,
      file: null,
      ambientFile: null,
      error: null,
      cancelled: false,
      saveToAmbient: typeof request.saveToAmbient === 'boolean' ? request.saveToAmbient : null,
      createdAt: now(),
      finishedAt: null,
    };
    if (!c.imageGenEnabled || c.imageGenBackend === 'off') {
      job.status = 'unavailable';
      job.error = 'image generation is turned off in config';
      job.finishedAt = now();
      jobs.set(job.id, job);
      emit('unavailable', job, { bubble: 'Local image gen is switched off in my config, Coffee.' });
      say('Local image gen is switched off in my config, Coffee.');
      return publicJob(job);
    }
    if (queue.length >= 3) {
      job.status = 'error';
      job.error = 'generation queue is full (one at a time on the GPU)';
      job.finishedAt = now();
      jobs.set(job.id, job);
      emit('error', job);
      return publicJob(job);
    }
    jobs.set(job.id, job);
    // Keep the job table small; finished jobs are on disk anyway.
    if (jobs.size > 40) {
      for (const [id, j] of jobs) {
        if (jobs.size <= 40) break;
        if (['done', 'error', 'cancelled', 'unavailable'].includes(j.status)) jobs.delete(id);
      }
    }
    emit('queued', job, { queueAhead: queue.length + (runningId ? 1 : 0) });
    if (runningId) {
      queue.push(job.id);
    } else {
      runningId = job.id;
      runJob(job).catch(() => {});
    }
    return publicJob(job);
  }

  function whenDone(id, timeoutMs = jobTimeoutMs + 30000) {
    return new Promise((resolve) => {
      const started = now();
      const check = () => {
        const job = jobs.get(id);
        if (!job) return resolve(null);
        if (['done', 'error', 'cancelled', 'unavailable'].includes(job.status)) {
          return resolve(publicJob(job));
        }
        if (now() - started > timeoutMs) return resolve(publicJob(job));
        setTimeout(check, 25);
      };
      check();
    });
  }

  function cancelJob(id) {
    const job = jobs.get(id);
    if (!job) return false;
    if (job.status === 'queued') {
      job.status = 'cancelled';
      job.cancelled = true;
      const i = queue.indexOf(id);
      if (i >= 0) queue.splice(i, 1);
      emit('error', job);
      return true;
    }
    if (job.status === 'running' || job.status === 'starting') {
      job.cancelled = true; // pollers interrupt the backend
      return true;
    }
    return false;
  }

  function stop() {
    stopped = true;
    queue.length = 0;
    if (runningId) cancelJob(runningId);
  }

  return {
    requestGeneration,
    whenDone,
    cancelJob,
    detectBackends,
    listModels,
    getStatus,
    listGenerated,
    listAmbientGenerated,
    getJob: (id) => (jobs.get(id) ? publicJob(jobs.get(id)) : null),
    setupGuide: () => setupGuide(),
    stop,
    // exposed for coordinator/tests
    _jobs: jobs,
  };
}

/* IPC registration helper — coordinator calls once after creating the module.
 * Channels: mocha:image-gen-request (invoke), mocha:image-gen-status (invoke),
 * mocha:image-gen-detect (invoke), mocha:image-gen-cancel (send),
 * mocha:image-gen-list (invoke). Events out: mocha:image-gen. */
function registerImageGenIpc(ipcMain, imageGen, hooks = {}) {
  ipcMain.handle('mocha:image-gen-request', (_e, request) =>
    imageGen.requestGeneration(request || {}));
  ipcMain.handle('mocha:image-gen-status', () => imageGen.getStatus());
  ipcMain.handle('mocha:image-gen-detect', async () => {
    const det = await imageGen.detectBackends({ force: true });
    return {
      preferred: det.preferred,
      comfyui: { ok: det.comfyui.ok, url: det.comfyui.url, checkpoints: det.comfyui.checkpoints, loras: det.comfyui.loras, device: det.comfyui.device || null },
      a1111: { ok: det.a1111.ok, url: det.a1111.url, checkpoints: det.a1111.checkpoints },
      setupGuide: det.preferred ? null : imageGen.setupGuide(),
    };
  });
  ipcMain.handle('mocha:image-gen-list', () => ({
    generated: imageGen.listGenerated(),
    ambient: imageGen.listAmbientGenerated(),
  }));
  ipcMain.on('mocha:image-gen-cancel', (_e, id) => imageGen.cancelJob(id));
  if (hooks.openFolder) {
    ipcMain.on('mocha:image-gen-open-folder', () => hooks.openFolder());
  }
}

module.exports = {
  createImageGen,
  registerImageGenIpc,
  DEFAULTS,
  FALLBACK_BUBBLE,
  MOCHA_STYLE,
  MOCHA_NEGATIVE,
  OUTFIT_PRESETS,
  SCENE_PRESETS,
  KIND_DEFAULTS,
  buildMochaPrompt,
  buildComfyWorkflow,
  patchComfyWorkflow,
  buildA1111Payload,
  parseComfyModels,
  parseComfyLoras,
  parseA1111Models,
  parseComfyHistory,
  normalizeConfig,
  normalizeBackendUrl,
  isLoopbackUrl,
  slugify,
  outputFilename,
  resolveSize,
  setupGuide,
};
