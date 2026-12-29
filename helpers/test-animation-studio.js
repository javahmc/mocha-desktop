'use strict';
/* Headless tests for modules/animation-studio.js — fake ComfyUI fetch,
 * temp userData, no GPU/Electron. Run: node helpers/test-animation-studio.js */
const fs = require('fs');
const os = require('os');
const path = require('path');
const studioModule = require('../modules/animation-studio');
const {
  createAnimationStudio, registerAnimationStudioIpc, STUDIO_STATES,
  OVERNIGHT_PRESETS, PRESETS, buildWanWorkflow, buildWanAnimateWorkflow, buildLtxWorkflow, setupGuide,
  IMPORT_EXTS, ALPHA_MIN_SHARE, ALPHA_MAX_SHARE, importDecision,
} = studioModule;

let failures = 0;
function ok(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name +
    (cond || extra === undefined ? '' : ' :: ' + extra));
  if (!cond) failures += 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 5000);
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(10);
  }
  console.log('TIMEOUT waiting for ' + label);
  return false;
}
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-studio-test-'));
}
function makeAssets() {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'mocha-still.webp'), Buffer.from('fake-webp'));
  return dir;
}
function jsonRes(body, status) {
  return {
    ok: !status || status < 400, status: status || 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new TextEncoder().encode('fake-mp4').buffer,
  };
}

/* Fake ComfyUI: system_stats, object_info, upload, prompt, history, view. */
function fakeComfy(captured) {
  let promptCount = 0;
  const historyPolls = {};
  return async (url, options) => {
    const u = String(url);
    captured.calls.push(u);
    if (u.endsWith('/system_stats')) {
      return jsonRes({
        system: { os: 'win32', comfyui_version: '0.3.x' },
        devices: [{ name: 'RTX 3080', vram_total: 10737418240, vram_free: 9e9 }],
      });
    }
    const oi = u.match(/\/object_info\/(.+)$/);
    if (oi) {
      const node = decodeURIComponent(oi[1]);
      return jsonRes({
        [node]: {
          input: {
            required: {
              unet_name: [[
                'wan2.2_i2v_high_noise_14B_Q4_K_S.gguf',
                'wan2.2_i2v_low_noise_14B_Q4_K_S.gguf',
              ], {}],
              clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], {}],
              vae_name: [['wan_2.1_vae.safetensors'], {}],
              ckpt_name: [['ltxv-2b-0.9.8-distilled-fp8.safetensors'], {}],
            },
          },
        },
      });
    }
    if (u.endsWith('/upload/image')) {
      captured.uploadBody = options && options.body;
      return jsonRes({ name: 'mocha-still.webp', subfolder: '', type: 'input' });
    }
    if (u.endsWith('/prompt')) {
      captured.workflow = JSON.parse(options.body).prompt;
      promptCount += 1;
      return jsonRes({ prompt_id: 'p' + promptCount, node_errors: {} });
    }
    const hist = u.match(/\/history\/(.+)$/);
    if (hist) {
      const id = hist[1];
      historyPolls[id] = (historyPolls[id] || 0) + 1;
      if (historyPolls[id] < 2) return jsonRes({});
      return jsonRes({
        [id]: {
          outputs: {
            15: { videos: [{ filename: 'out.mp4', subfolder: 'mocha-studio', type: 'output' }] },
          },
          status: { completed: true, status_str: 'success' },
        },
      });
    }
    if (u.endsWith('/queue')) return jsonRes({ queue_running: [], queue_pending: [] });
    if (u.includes('/view?')) return jsonRes({});
    if (u.endsWith('/interrupt')) { captured.interrupted = true; return jsonRes({}); }
    return jsonRes({ error: 'unknown ' + u }, 404);
  };
}

function makeStudio(overrides) {
  const sent = [];
  const said = [];
  const config = Object.assign({
    studioComfyUrl: 'http://127.0.0.1:8188', studioBackend: 'wan',
    studioOvernightEnabled: false, studioOvernightStartHour: 23,
    studioOvernightIdleMin: 10, studioKeyColor: '#00ff00',
  }, (overrides && overrides.config) || {});
  const studio = createAnimationStudio(Object.assign({
    getConfig: () => config,
    setConfig: (patch) => Object.assign(config, patch),
    userDataDir: () => overrides.userData,
    send: (ch, payload) => sent.push({ ch, payload }),
    say: (t) => said.push(t),
    assetsDir: overrides.assetsDir,
    getIdleSeconds: () => 3600,
    isUserBusy: () => false,
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    pollIntervalMs: 5,
    sayMinIntervalMs: 0,
    ffmpegPath: false, // deterministic: exercise no-ffmpeg fallback
  }, overrides.extra || {}));
  return { studio, sent, said, config };
}

(async () => {
  const assetsDir = makeAssets();

  /* ---- workflow builders ---- */
  const job = {
    id: 'job-x', state: 'idle', preset: 'standard', width: 640, height: 640,
    fps: 16, frames: 81, seed: 4242, referenceFilename: 'mocha-still.webp',
    prompt: 'UNIQUE_PROMPT dancing', negativePrompt: 'UNIQUE_NEG',
    keyBackground: true, keyColor: '#00ff00',
  };
  const wan = buildWanWorkflow(job);
  const wanText = JSON.stringify(wan);
  ok('wan workflow has GGUF high+low experts',
    wanText.includes('wan2.2_i2v_high_noise_14B_Q4_K_S.gguf') &&
    wanText.includes('wan2.2_i2v_low_noise_14B_Q4_K_S.gguf') &&
    wanText.includes('UnetLoaderGGUF'));
  ok('wan workflow has umt5 clip (type wan) + wan vae',
    wanText.includes('umt5_xxl_fp8_e4m3fn_scaled.safetensors') &&
    wanText.includes('"type":"wan"') && wanText.includes('wan_2.1_vae.safetensors'));
  ok('wan workflow injects prompt/negative/size/frames/seed/ref',
    wanText.includes('UNIQUE_PROMPT') && wanText.includes('UNIQUE_NEG') &&
    wanText.includes('"width":640') && wanText.includes('"length":81') &&
    wanText.includes('"noise_seed":4242') && wanText.includes('mocha-still.webp'));
  ok('wan workflow appends chroma instruction when keyBackground',
    /chroma green background/.test(wanText));
  ok('wan workflow two-stage KSamplerAdvanced + WanImageToVideo + SaveVideo',
    wanText.includes('WanImageToVideo') &&
    (wanText.match(/KSamplerAdvanced/g) || []).length === 2 &&
    wanText.includes('CreateVideo') && wanText.includes('SaveVideo'));
  const noKey = JSON.stringify(buildWanWorkflow(
    Object.assign({}, job, { keyBackground: false })));
  ok('no chroma instruction when keyBackground false',
    !/chroma green background/.test(noKey));
  const ltx = buildLtxWorkflow(job);
  const ltxText = JSON.stringify(ltx);
  ok('ltx workflow has distilled checkpoint + LTXVImgToVideo + prompt/size',
    ltxText.includes('ltxv-2b-0.9.8-distilled-fp8.safetensors') &&
    ltxText.includes('LTXVImgToVideo') && ltxText.includes('UNIQUE_PROMPT') &&
    ltxText.includes('"length":81') && ltxText.includes('"seed":4242'));

  for (const file of ['wan22-i2v-gguf.json', 'ltx-video-fast.json']) {
    const parsed = JSON.parse(fs.readFileSync(
      path.join(__dirname, '..', 'workflows', file), 'utf8'));
    const types = Object.values(parsed).map((n) => n.class_type);
    ok('shipped workflow JSON parses: ' + file,
      types.includes('LoadImage') && types.includes('SaveVideo'), types.join(','));
  }

  ok('presets tuned + estMinutes per backend',
    PRESETS.draft.width === 512 && PRESETS.standard.frames === 81 &&
    PRESETS.hero.height === 1280 && PRESETS.landscape.width === 1280 &&
    PRESETS.standard.estMinutes.wan > PRESETS.standard.estMinutes.ltx);
  ok('states list', STUDIO_STATES.includes('startup') &&
    STUDIO_STATES.includes('custom') && STUDIO_STATES.length === 21 &&
    STUDIO_STATES.includes('dance-slow') && STUDIO_STATES.includes('dance-fast') &&
    STUDIO_STATES.includes('idle-common') && STUDIO_STATES.includes('idle-uncommon') &&
    STUDIO_STATES.includes('idle-rare') &&
    STUDIO_STATES.includes('recovery-water') && STUDIO_STATES.includes('recovery-getup'));
  ok('overnight presets: 15 incl BPM tiers + mechanic + tiktok transfer + idle tiers, locked style',
    OVERNIGHT_PRESETS.length === 15 &&
    OVERNIGHT_PRESETS.some((p) => p.id === 'tiktok-dance-transfer' &&
      p.motionTransfer && p.requiresReferenceVideo) &&
    ['dance-slow','dance-mid','dance-fast'].every((id) =>
      OVERNIGHT_PRESETS.some((p) => p.id === id && p.state === id)) &&
    OVERNIGHT_PRESETS.every((p) => /mocha-brown skin/.test(p.prompt) &&
      /locs/.test(p.prompt) && /soft belly, no abs/.test(p.prompt)) &&
    OVERNIGHT_PRESETS[0].keyBackground === false &&
    OVERNIGHT_PRESETS[0].state === 'startup');
  const aw = buildWanAnimateWorkflow({ id: 'j1', state: 'dance-fast',
    preset: 'portrait', referenceFilename: 'mocha-still.webp',
    referenceVideoFilename: 'ref.mp4', prompt: 'dance', keyBackground: true });
  ok('wan animate workflow: reference image + pose video nodes',
    Object.values(aw).some((n) => n.class_type === 'WanAnimateToVideo') &&
    Object.values(aw).some((n) => n.class_type === 'LoadVideo' &&
      n.inputs.file === 'ref.mp4'));
  const guide = setupGuide();
  ok('setupGuide covers nodes/models/folders/vram/times',
    guide.includes('ComfyUI-GGUF') && guide.includes('city96') &&
    guide.includes('models\\unet') && guide.includes('models\\clip') &&
    guide.includes('models\\vae') && guide.includes('LTX') &&
    /ESTIMATES/.test(guide) && guide.includes('--reserve-vram'));

  /* ---- enqueue / persist / aliases ---- */
  const userData = tmpDir();
  const a = makeStudio({ userData, assetsDir });
  const refFile = path.join(assetsDir, 'my-ref.png');
  fs.writeFileSync(refFile, Buffer.from('png'));
  const enq = a.studio.enqueue({
    prompt: 'idle bob', state: 'idle', negative: 'alias-neg',
    referencePath: refFile, seed: null,
  });
  ok('enqueue defaults + aliases (negative/referencePath/seed null)',
    enq.status === 'queued' && enq.negativePrompt === 'alias-neg' &&
    Number.isFinite(enq.seed) && enq.referenceImage.includes('refs') &&
    enq.keyBackground === true && enq.etaSec > 0, JSON.stringify(enq));
  const startup = a.studio.enqueue({ prompt: 'wake', state: 'startup' });
  ok('startup defaults keyBackground false', startup.keyBackground === false);
  const queueOnDisk = JSON.parse(fs.readFileSync(
    path.join(userData, 'animations', 'queue.json'), 'utf8'));
  ok('queue.json persisted', queueOnDisk.jobs.length === 2);
  const b = makeStudio({ userData, assetsDir });
  ok('queue survives restart', b.studio.listQueue().length === 2);
  // Simulate crash mid-render.
  queueOnDisk.jobs[0].status = 'rendering';
  fs.writeFileSync(path.join(userData, 'animations', 'queue.json'),
    JSON.stringify(queueOnDisk));
  const c = makeStudio({ userData, assetsDir });
  ok('rendering job reloads as interrupted (requeue-able)',
    c.studio.listQueue()[0].status === 'interrupted');
  const cancelRes = c.studio.cancel(c.studio.listQueue()[1].id);
  ok('cancel queued job', cancelRes.ok &&
    c.studio.listQueue()[1].status === 'cancelled');
  const presetJobs = c.studio.enqueuePresets();
  const presetJobs2 = c.studio.enqueuePresets();
  ok('enqueuePresets adds batch once (dedupe)',
    presetJobs.length === 14 && presetJobs2.length === 0,
    presetJobs.length + '/' + presetJobs2.length);

  /* ---- overnight gate ---- */
  const gateData = tmpDir();
  let busy = false;
  let idle = 3600;
  let fakeNow = new Date(2026, 11, 26, 23, 30).getTime();
  const g = makeStudio({
    userData: gateData, assetsDir,
    config: { studioOvernightEnabled: true },
    extra: {
      isUserBusy: () => busy,
      getIdleSeconds: () => idle,
      nowImpl: () => fakeNow,
    },
  });
  ok('gate open: overnight + idle + not busy',
    g.studio.evaluateGate().open === true);
  busy = true;
  ok('gate closed when user busy', g.studio.evaluateGate().open === false);
  busy = false; idle = 60;
  ok('gate closed when not idle long enough',
    g.studio.evaluateGate().open === false);
  idle = 3600; fakeNow = new Date(2026, 11, 26, 12, 0).getTime();
  ok('gate closed at midday', g.studio.evaluateGate().open === false);
  fakeNow = new Date(2026, 11, 27, 3, 0).getTime();
  ok('gate open after midnight (<7)', g.studio.evaluateGate().open === true);
  fakeNow = new Date(2026, 11, 26, 12, 0).getTime();
  g.studio.runNow();
  ok('run-now overrides overnight gate',
    g.studio.evaluateGate().open === true);
  g.studio.pause();
  ok('pause closes gate', g.studio.evaluateGate().open === false);

  /* ---- save-config nested overnight ---- */
  const sc = makeStudio({ userData: tmpDir(), assetsDir });
  sc.studio.saveConfig({ overnight: { enabled: true, startHour: 22, idleMin: 5 } });
  ok('saveConfig maps nested overnight',
    sc.config.studioOvernightEnabled === true &&
    sc.config.studioOvernightStartHour === 22 &&
    sc.config.studioOvernightIdleMin === 5, JSON.stringify(sc.config));
  sc.studio.saveConfig({ studioBackend: 'ltx', studioKeyColor: '#0000ff' });
  ok('saveConfig flat keys', sc.config.studioBackend === 'ltx' &&
    sc.config.studioKeyColor === '#0000ff');

  /* ---- no ComfyUI ---- */
  const nc = makeStudio({ userData: tmpDir(), assetsDir });
  const ncStatus = await nc.studio.getStatus();
  ok('no-ComfyUI status connected:false + guide',
    ncStatus.connected === false && /ComfyUI-GGUF/.test(ncStatus.guide));
  ok('status shape: presets map + states array',
    ncStatus.presets.standard.label && ncStatus.presets.standard.width === 640 &&
    Array.isArray(ncStatus.states) && ncStatus.states.includes('idle'));
  const ncJob = nc.studio.enqueue({ prompt: 'x', state: 'idle' });
  nc.studio.runNow();
  await waitFor(() => {
    const j = nc.studio.listQueue().find((x) => x.id === ncJob.id);
    return j && j.error;
  }, 'no-comfy error recorded');
  const ncAfter = nc.studio.listQueue().find((x) => x.id === ncJob.id);
  ok('no-ComfyUI job stays queued (not burned) with error',
    ncAfter.status === 'queued' && /not reachable/.test(ncAfter.error),
    JSON.stringify(ncAfter));

  /* ---- full render flow with fake ComfyUI ---- */
  const captured = { calls: [] };
  const r = makeStudio({
    userData: tmpDir(), assetsDir,
    extra: { fetchImpl: fakeComfy(captured) },
  });
  const det = await r.studio.detect('wan');
  ok('detect ready with fake ComfyUI', det.connected && det.ready,
    JSON.stringify(det.nodes) + JSON.stringify(det.models));
  const rJob = r.studio.enqueue({
    prompt: 'dance loop UNIQUE', state: 'dance', preset: 'draft', seed: 7,
  });
  r.studio.runNow();
  const done = await waitFor(() => {
    const j = r.studio.listQueue().find((x) => x.id === rJob.id);
    return j && j.status === 'done';
  }, 'render done');
  const doneJob = r.studio.listQueue().find((x) => x.id === rJob.id);
  ok('render completes, output downloaded to clips/',
    done && doneJob.outputFile && fs.existsSync(doneJob.outputFile) &&
    doneJob.outputFile.includes('clips') && doneJob.progress === 1,
    JSON.stringify(doneJob));
  ok('reference uploaded + workflow submitted with prompt',
    Buffer.isBuffer(captured.uploadBody) &&
    JSON.stringify(captured.workflow).includes('dance loop UNIQUE'));
  ok('progress events + say bubble on done',
    r.sent.some((s) => s.ch === 'mocha:studio-progress') && r.said.length >= 1);
  const hist = r.studio.listHistory();
  ok('history entry recorded unapproved',
    hist.length === 1 && hist[0].approved === false &&
    hist[0].jobId === rJob.id);
  const appr = r.studio.approve(rJob.id);
  ok('approve marks history', appr.ok &&
    r.studio.listHistory()[0].approved === true);
  const asg = await r.studio.assign('dance', rJob.id);
  ok('assign without ffmpeg: mp4 + keyed:false + blend screen',
    asg.ok && asg.assignment.keyed === false &&
    asg.assignment.blend === 'screen' &&
    asg.assignment.file === asg.assignment.path &&
    asg.assignment.id === rJob.id &&
    /dance loop/.test(asg.assignment.prompt), JSON.stringify(asg));
  ok('assignments sent to renderer + persisted',
    r.sent.some((s) => s.ch === 'mocha:studio-assignments' &&
      s.payload.dance && s.payload.dance.file) &&
    fs.existsSync(path.join(r.studio.dirs().root, 'assignments.json')));
  const outFile = doneJob.outputFile;
  const rej = r.studio.reject(rJob.id);
  ok('reject deletes output, keeps history, clears assignment',
    rej.ok && !fs.existsSync(outFile) &&
    r.studio.listHistory().length === 1 &&
    r.studio.listHistory()[0].rejected === true &&
    !r.studio.getAssignments().dance);

  /* ---- import (v6.2.0): decision unit tests ---- */
  ok('import exts are mp4/webm/mov',
    IMPORT_EXTS.join(',') === '.mp4,.webm,.mov');
  ok('importDecision: webm with real alpha passes through',
    importDecision('.webm', 0.52) === 'passthrough' &&
    importDecision('.webm', ALPHA_MIN_SHARE) === 'passthrough');
  ok('importDecision: opaque/unknown-alpha webm goes to keying',
    importDecision('.webm', 0) === 'key' &&
    importDecision('.webm', null) === 'key' &&
    importDecision('.WEBM', 0.01) === 'key');
  ok('importDecision: mp4/mov always key (no alpha passthrough)',
    importDecision('.mp4', 0.9) === 'key' &&
    importDecision('.mov', null) === 'key');

  /* ---- import without ffmpeg: lands flagged, assigns like a render ---- */
  const impData = tmpDir();
  const imp = makeStudio({ userData: impData, assetsDir });
  const srcDir = tmpDir();
  const viggleFile = path.join(srcDir, 'viggle dance!.mp4');
  fs.writeFileSync(viggleFile, Buffer.from('fake-mp4-bytes'));
  const impRes = await imp.studio.importFile(viggleFile);
  ok('import copies into clips/ with source import + original name',
    impRes.ok && impRes.entry.source === 'import' &&
    impRes.entry.originalName === 'viggle dance!.mp4' &&
    impRes.entry.outputFile.includes('clips') &&
    fs.existsSync(impRes.entry.outputFile) &&
    impRes.entry.outputFile !== viggleFile, JSON.stringify(impRes));
  ok('import without ffmpeg is flagged no-ffmpeg, unkeyed, keyBackground on',
    impRes.entry.keyStatus === 'no-ffmpeg' && impRes.entry.keyed === false &&
    impRes.entry.keyBackground === true);
  ok('import appears in history and survives restart',
    imp.studio.listHistory().length === 1 &&
    makeStudio({ userData: impData, assetsDir }).studio.listHistory()
      .filter((e) => e.source === 'import').length === 1);
  const impAssign = await imp.studio.assign('idle', impRes.entry.id);
  ok('imported clip assigns like a render (no-ffmpeg screen fallback)',
    impAssign.ok && impAssign.assignment.keyed === false &&
    impAssign.assignment.blend === 'screen' &&
    impAssign.assignment.jobId === impRes.entry.id,
    JSON.stringify(impAssign));
  const impStored = impRes.entry.outputFile;
  const impRej = imp.studio.reject(impRes.entry.id);
  ok('reject deletes the imported copy and clears its assignment',
    impRej.ok && !fs.existsSync(impStored) &&
    !imp.studio.getAssignments().idle);
  const badExt = await imp.studio.importFile(path.join(srcDir, 'notes.txt'));
  ok('import rejects non-video extensions',
    badExt.ok === false && /mp4/.test(badExt.error));
  const missing = await imp.studio.importFile(path.join(srcDir, 'gone.mp4'));
  ok('import reports a missing file', missing.ok === false);
  const cancelled = await imp.studio.importClip({
    pickImportFile: async () => null,
  });
  ok('import picker cancel is a quiet cancellation',
    cancelled.ok === false && cancelled.cancelled === true);
  const noHook = await imp.studio.importClip({});
  ok('import without a wired picker errors honestly',
    noHook.ok === false && /picker/.test(noHook.error));

  /* ---- import with real ffmpeg: alpha passthrough + keying ----------
   * Crafts tiny real media and exercises the decode-verified paths.
   * Skips (loudly) when ffmpeg is unavailable on this machine. */
  const { execFileSync } = require('child_process');
  let haveFfmpeg = true;
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); }
  catch (_) { haveFfmpeg = false; }
  if (!haveFfmpeg) {
    console.log('SKIP import ffmpeg tests (no ffmpeg on PATH)');
  } else {
    const mediaDir = tmpDir();
    const ff = (args) => execFileSync('ffmpeg', ['-y'].concat(args),
      { stdio: 'ignore' });
    // Uniform 40% alpha WebM (libvpx encode, yuva420p).
    const alphaWebm = path.join(mediaDir, 'transparent-src.webm');
    ff(['-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.5:r=10',
      '-vf', 'format=yuva420p,colorchannelmixer=aa=0.4',
      '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0',
      alphaWebm]);
    // Half chroma-green / half red MP4 (native mpeg4 encoder).
    const halfGreen = path.join(mediaDir, 'half-green.mp4');
    ff(['-f', 'lavfi', '-i', 'color=c=0x00ff00:s=32x64:d=0.5:r=10',
      '-f', 'lavfi', '-i', 'color=c=red:s=32x64:d=0.5:r=10',
      '-filter_complex', '[0][1]hstack', '-c:v', 'mpeg4',
      '-pix_fmt', 'yuv420p', halfGreen]);
    // Solid chroma-green MP4: keys to ~100% transparent = garbage key.
    const solidGreen = path.join(mediaDir, 'solid-green.mp4');
    ff(['-f', 'lavfi', '-i', 'color=c=0x00ff00:s=64x64:d=0.5:r=10',
      '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', solidGreen]);

    const ffs = makeStudio({
      userData: tmpDir(), assetsDir, extra: { ffmpegPath: 'ffmpeg' },
    });
    const aRes = await ffs.studio.importFile(alphaWebm);
    ok('alpha webm passes through untouched (decode-verified)',
      aRes.ok && aRes.entry.keyStatus === 'alpha' &&
      aRes.entry.keyed === true && aRes.entry.keyBackground === false &&
      aRes.entry.alphaShare >= ALPHA_MIN_SHARE &&
      aRes.entry.outputFile === aRes.entry.importCopy &&
      !/-alpha\.webm$/.test(aRes.entry.outputFile), JSON.stringify(aRes.entry));
    const aAssign = await ffs.studio.assign('dance', aRes.entry.id);
    ok('alpha import assigns as keyed (entry verdict honored)',
      aAssign.ok && aAssign.assignment.keyed === true &&
      aAssign.assignment.blend === 'normal' &&
      aAssign.assignment.file === aRes.entry.outputFile,
      JSON.stringify(aAssign));
    const kRes = await ffs.studio.importFile(halfGreen);
    ok('opaque mp4 is chroma-keyed at import (decode-verified share)',
      kRes.ok && kRes.entry.keyStatus === 'keyed' &&
      kRes.entry.keyed === true &&
      /-alpha\.webm$/.test(kRes.entry.outputFile) &&
      fs.existsSync(kRes.entry.outputFile) &&
      kRes.entry.alphaShare > 0.25 && kRes.entry.alphaShare < 0.75,
      JSON.stringify(kRes.entry));
    const gRes = await ffs.studio.importFile(solidGreen);
    ok('garbage key (everything keyed) is flagged, clip kept unkeyed',
      gRes.ok && gRes.entry.keyStatus === 'key-failed' &&
      gRes.entry.keyed === false &&
      gRes.entry.outputFile === gRes.entry.importCopy &&
      fs.existsSync(gRes.entry.outputFile) &&
      !fs.existsSync(gRes.entry.importCopy.replace(/(\.[^.]+)$/, '-alpha.webm')),
      JSON.stringify(gRes.entry));
  }

  /* ---- IPC surface ---- */
  const channels = [];
  const fakeIpc = { handle: (ch) => channels.push(ch) };
  registerAnimationStudioIpc(fakeIpc, r.studio, {
    openWindow: () => {}, openFolder: () => {},
    pickReferenceFile: async () => refFile,
  });
  const expected = [
    'mocha:studio-status', 'mocha:studio-detect', 'mocha:studio-queue',
    'mocha:studio-enqueue', 'mocha:studio-enqueue-presets',
    'mocha:studio-cancel', 'mocha:studio-pause', 'mocha:studio-resume',
    'mocha:studio-run-now', 'mocha:studio-history', 'mocha:studio-approve',
    'mocha:studio-reject', 'mocha:studio-assign', 'mocha:studio-assignments',
    'mocha:studio-save-config', 'mocha:studio-open',
    'mocha:studio-open-folder', 'mocha:studio-pick-reference',
    'mocha:studio-import',
  ];
  ok('all IPC channels registered',
    expected.every((ch) => channels.includes(ch)), channels.join(','));
  const picked = await r.studio.pickReference({
    pickReferenceFile: async () => refFile,
  });
  ok('pickReference copies into refs/',
    picked.ok && picked.path.includes('refs') && fs.existsSync(picked.path));

  if (failures) {
    console.error(failures + ' failures');
    process.exit(1);
  }
  console.log('animation-studio: all pass');
})().catch((e) => {
  console.error('TEST CRASH', e && e.stack || e);
  process.exit(1);
});
