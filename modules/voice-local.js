'use strict';
/*
 * Mocha Desktop v5 — modules/voice-local.js (MAIN process)
 * ---------------------------------------------------------------------------
 * Local voice, no cloud, no Python:
 *   TTS  Piper (rhasspy/piper 2023.11.14-2 Windows zip, frozen but
 *        self-contained: piper.exe + onnxruntime/espeak-ng DLLs + data)
 *        + en_US-amy-medium voice (HuggingFace rhasspy/piper-voices).
 *   STT  whisper.cpp CPU build (whisper-bin-x64.zip, ggml-org/whisper.cpp
 *        releases) + ggml-base.en.bin for dictation.
 *   Wake "Hey Mocha" via ggml-tiny.en.bin on short VAD-gated mic chunks
 *        transcribed by the same whisper-cli (see renderer/voice-local.js).
 *        Honest trade-off: reuses one binary/model family and ships today,
 *        but it is NOT a dedicated keyword spotter (openWakeWord/sherpa-onnx
 *        KWS would be lower-CPU and lower-latency; both add a second runtime
 *        + model format). Expect ~1-3s detection latency and occasional
 *        misses/false hits. Mic is OFF unless Coffee flips the toggle.
 *
 * Layout under <userData> (= %APPDATA%\MochaDesktop on Coffee's PC):
 *   models/piper/…            piper.exe (found recursively) + voices/*.onnx
 *   models/whisper/…          whisper-cli.exe (found recursively)
 *   models/whisper/ggml-*.bin STT models
 *   cache/piper-tts/*.wav     synthesized voice lines (hash-named, pruned)
 *   tmp/                      mic WAVs live here for seconds, then deleted.
 *                             Mic audio is NEVER stored long-term, logged,
 *                             or transmitted anywhere. Downloads below are
 *                             the only network traffic this module makes,
 *                             and only when setup() is explicitly invoked.
 *
 * Coordinator wiring: see INTEGRATION-v5-voice-brain.md. This module never
 * requires electron itself — ipcMain/send/userDataDir are injected, so the
 * pure logic unit-tests headlessly (helpers/test-voice-brain.js).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

/* ---------------- pinned download sources (verified 2026-12-26) -------- */
const DOWNLOADS = {
  piperZip: {
    // Last rhasspy/piper release with a standalone Windows binary; the
    // maintained successor (piper1-gpl) ships only a Python wheel.
    url: 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip',
    approxMb: 22,
  },
  piperVoice: {
    name: 'en_US-amy-medium', // feminine US voice, medium quality
    onnx: 'https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/amy/medium/en_US-amy-medium.onnx',
    json: 'https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/amy/medium/en_US-amy-medium.onnx.json',
    approxMb: 63,
  },
  whisperZip: {
    // Resolved at setup time via the GitHub API (asset name is stable);
    // pinned fallback if the API is unreachable/rate-limited. CPU build on
    // purpose: the CUDA zip is ~700MB and base/tiny run fine on Ryzen.
    api: 'https://api.github.com/repos/ggml-org/whisper.cpp/releases/latest',
    asset: 'whisper-bin-x64.zip',
    fallbackUrl: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.4/whisper-bin-x64.zip',
    approxMb: 9,
  },
  whisperModels: {
    'base.en': {
      file: 'ggml-base.en.bin', approxMb: 148,
      url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin',
    },
    'tiny.en': {
      file: 'ggml-tiny.en.bin', approxMb: 78,
      url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en.bin',
    },
    'small.en': { // optional upgrade, only if Coffee asks (setup opts)
      file: 'ggml-small.en.bin', approxMb: 488,
      url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin',
    },
  },
};

/* ---------------- pure helpers (unit-tested) ---------------- */

// Bubble text carries emoji/sparkles; TTS should not pronounce them.
// (Same rule as renderer/voice.js speakable().)
function speakable(text) {
  return String(text || '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2726}\u{2728}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600); // voice lines are one-liners, not essays
}

// whisper-cli stdout -> clean transcript. With -nt -np stdout is just text,
// but older builds / stray prints still get filtered defensively.
function cleanTranscript(stdout) {
  return String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\[[\d:.,\s\-–>]+\]\s*/, '').trim())
    .filter((l) => l && !/^(whisper_|ggml_|main:|system_info|load time|falling back)/i.test(l))
    .join(' ')
    .replace(/\[(?:BLANK_AUDIO|inaudible|music|silence)\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// "Hey Mocha" matcher for wake chunks. Whisper-tiny mishears her name, so
// accept close variants — but require the "hey/hi/ok" lead-in so plain
// conversation mentioning Mocha doesn't summon her. Returns the command
// tail after the phrase ('' if just the wake phrase), or null.
const WAKE_RE = /\b(?:hey|hi|okay|ok|yo)[\s,!.]+(?:mocha|moka|mokka|mochaa+|moecha|macha|motcha)\b[\s,!.]*/i;
function matchWakePhrase(transcript) {
  const m = WAKE_RE.exec(String(transcript || ''));
  if (!m) return null;
  return String(transcript).slice(m.index + m[0].length).trim();
}

function buildPiperArgs({ modelPath, outPath, lengthScale }) {
  const args = ['--model', modelPath, '--output_file', outPath,
    '--sentence_silence', '0.25'];
  if (typeof lengthScale === 'number' && lengthScale > 0) {
    args.push('--length_scale', String(lengthScale));
  }
  return args;
}

function buildWhisperArgs({ modelPath, wavPath, threads, purpose }) {
  const args = ['-m', modelPath, '-f', wavPath,
    '-l', 'en', '-nt', '-np', '-t', String(threads || 4)];
  // Wake chunks: greedy + no temperature fallback = fastest possible answer.
  // Dictation keeps defaults for accuracy.
  if (purpose === 'wake') args.push('-bo', '1', '-bs', '1', '-nf');
  return args;
}

function isWavBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length > 44
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WAVE';
}

// Bounded recursive search (zip layouts vary: piper/piper.exe,
// Release/whisper-cli.exe, flat, …). Never follows symlinks.
function findFileRecursive(dir, names, maxDepth) {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const stack = [{ dir, depth: 0 }];
  while (stack.length) {
    const { dir: d, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch (_) { continue; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isFile() && wanted.has(e.name.toLowerCase())) return full;
      if (e.isDirectory() && depth < (maxDepth == null ? 4 : maxDepth)) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return null;
}

function listFilesRecursive(dir, ext, maxDepth) {
  const out = [];
  const stack = [{ dir, depth: 0 }];
  while (stack.length) {
    const { dir: d, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch (_) { continue; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isFile() && e.name.toLowerCase().endsWith(ext)) out.push(full);
      else if (e.isDirectory() && depth < (maxDepth == null ? 4 : maxDepth)) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return out.sort();
}

/* v5.5 persistence: a model counts as installed only if present AND
 * plausibly complete (size floor). Valid files are NEVER re-downloaded;
 * setup state manifest lives beside models in %APPDATA%\MochaDesktop. */
const MIN_SIZES = { exe: 10000, onnx: 1024*1024, json: 100,
  'base.en': 10*1024*1024, 'tiny.en': 5*1024*1024, 'small.en': 40*1024*1024 };
function validFile(p, minBytes) {
  try { return !!p && fs.statSync(p).size >= (minBytes || 1); } catch (_) { return false; }
}
function sha256File(p) {
  return new Promise((resolve) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(p);
    rs.on('data', (d) => h.update(d));
    rs.on('end', () => resolve(h.digest('hex')));
    rs.on('error', () => resolve(null));
  });
}

/* ---------------- downloader (resume .part via Range, cancellable) ---- */
function downloadFile(url, destPath, onProgress, redirectsLeft, control) {
  const left = redirectsLeft == null ? 8 : redirectsLeft;
  const ctl = control || {};
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const part = destPath + '.part';
    let offset = 0;
    try { offset = fs.statSync(part).size; } catch (_) {}
    const headers = { 'User-Agent': 'MochaDesktop/5.5 (local voice setup)' };
    if (offset > 0) headers.Range = 'bytes=' + offset + '-';
    const req = https.get(url, { headers }, (res) => {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (left <= 0) return reject(new Error('Too many redirects for ' + url));
        return resolve(downloadFile(new URL(res.headers.location, url).toString(),
          destPath, onProgress, left - 1, ctl));
      }
      if (res.statusCode === 416 && offset > 0) { // .part already complete
        res.resume();
        try { fs.renameSync(part, destPath); return resolve(destPath); }
        catch (err) { return reject(err); }
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume();
        return reject(new Error(`Download failed (HTTP ${res.statusCode}): ${url}`));
      }
      const resumed = res.statusCode === 206 && offset > 0;
      if (!resumed) offset = 0;
      const total = (Number(res.headers['content-length']) || 0) + offset;
      let received = offset;
      let lastReport = 0;
      const out = fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' });
      ctl.cancel = () => { try { req.destroy(new Error('Download cancelled')); } catch (_) {} };
      if (ctl.cancelled) return ctl.cancel();
      res.on('data', (chunk) => {
        received += chunk.length;
        const now = Date.now();
        if (onProgress && (now - lastReport > 250 || received === total)) {
          lastReport = now;
          onProgress({ received, total, resumed,
            pct: total ? Math.round((received / total) * 100) : null });
        }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => {
        try { fs.renameSync(part, destPath); resolve(destPath); }
        catch (err) { reject(err); }
      }));
      out.on('error', reject);
      res.on('error', (err) => { out.close(); reject(err); }); // .part kept for resume
    });
    ctl.cancel = () => { try { req.destroy(new Error('Download cancelled')); } catch (_) {} };
    if (ctl.cancelled) ctl.cancel();
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('Download timed out: ' + url)));
  });
}

async function resolveWhisperZipUrl(fetchImpl) {
  try {
    const res = await fetchImpl(DOWNLOADS.whisperZip.api, {
      headers: { 'User-Agent': 'MochaDesktop/5.0', Accept: 'application/vnd.github+json' },
    });
    if (res && res.ok) {
      const json = await res.json();
      const asset = (json.assets || []).find(
        (a) => a.name === DOWNLOADS.whisperZip.asset);
      if (asset && asset.browser_download_url) return asset.browser_download_url;
    }
  } catch (_) { /* fall through to pinned */ }
  return DOWNLOADS.whisperZip.fallbackUrl;
}

/* ---------------- main factory ---------------- */
function createVoiceLocal(opts) {
  const o = opts || {};
  const userDataDir = o.userDataDir
    || path.join(process.env.APPDATA || os.homedir(), 'MochaDesktop');
  const getConfig = typeof o.getConfig === 'function' ? o.getConfig : () => ({});
  const spawnImpl = o.spawnImpl || spawn;
  const fetchImpl = o.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const downloadImpl = o.downloadImpl || downloadFile;
  const platform = o.platform || process.platform;

  const piperDir = path.join(userDataDir, 'models', 'piper');
  const whisperDir = path.join(userDataDir, 'models', 'whisper');
  const ttsCacheDir = path.join(userDataDir, 'cache', 'piper-tts');
  const tmpDir = path.join(userDataDir, 'tmp');

  let setupInFlight = null;
  let setupControl = null;
  const activeProcs = new Set();

  function cfg(key, fallback) {
    const c = getConfig() || {};
    return c[key] === undefined ? fallback : c[key];
  }

  function detect() {
    const piperExe = findFileRecursive(piperDir,
      platform === 'win32' ? ['piper.exe'] : ['piper', 'piper.exe']);
    const voices = listFilesRecursive(piperDir, '.onnx')
      .filter((f) => validFile(f, MIN_SIZES.onnx) && validFile(f + '.json', MIN_SIZES.json))
      .map((f) => ({ name: path.basename(f, '.onnx'), path: f }));
    const preferred = cfg('voicePiperVoice', DOWNLOADS.piperVoice.name);
    const voice = voices.find((v) => v.name === preferred) || voices[0] || null;
    const whisperExe = findFileRecursive(whisperDir,
      platform === 'win32'
        ? ['whisper-cli.exe', 'main.exe']
        : ['whisper-cli', 'main', 'whisper-cli.exe']);
    const sttModels = {};
    for (const key of Object.keys(DOWNLOADS.whisperModels)) {
      const p = path.join(whisperDir, DOWNLOADS.whisperModels[key].file);
      sttModels[key] = validFile(p, MIN_SIZES[key]) ? p : null;
    }
    return {
      piper: { exe: validFile(piperExe, MIN_SIZES.exe) ? piperExe : null, voices, voice,
        ready: !!(validFile(piperExe, MIN_SIZES.exe) && voice) },
      whisper: { exe: validFile(whisperExe, MIN_SIZES.exe) ? whisperExe : null, models: sttModels,
        dictationReady: !!(validFile(whisperExe, MIN_SIZES.exe) && (sttModels['base.en'] || sttModels['small.en'])),
        wakeReady: !!(validFile(whisperExe, MIN_SIZES.exe) && sttModels['tiny.en']) },
      dirs: { piperDir, whisperDir },
    };
  }

  function status() {
    const d = detect();
    return {
      ok: true,
      engine: d.piper.ready ? 'piper' : 'speechSynthesis-fallback',
      piperReady: d.piper.ready,
      piperVoice: d.piper.voice ? d.piper.voice.name : null,
      piperVoices: d.piper.voices.map((v) => v.name),
      sttReady: d.whisper.dictationReady,
      wakeReady: d.whisper.wakeReady,
      wakeEnabled: cfg('voiceWakeWordEnabled', false) === true, // default OFF
      setupRunning: !!setupInFlight,
      modelsDir: path.join(userDataDir, 'models'),
      missing: [
        !d.piper.exe && 'piper binary',
        !d.piper.voice && 'piper voice (' + DOWNLOADS.piperVoice.name + ')',
        !d.whisper.exe && 'whisper.cpp binary',
        !d.whisper.models['base.en'] && 'ggml-base.en.bin (dictation)',
        !d.whisper.models['tiny.en'] && 'ggml-tiny.en.bin (wake word)',
      ].filter(Boolean),
    };
  }

  function runProcess(exe, args, { stdinText, timeoutMs, cwd } = {}) {
    return new Promise((resolve) => {
      let proc;
      try {
        proc = spawnImpl(exe, args, { cwd: cwd || path.dirname(exe),
          windowsHide: true });
      } catch (err) {
        return resolve({ ok: false, error: String(err && err.message || err) });
      }
      activeProcs.add(proc);
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        try { proc.kill(); } catch (_) {}
        finish({ ok: false, error: 'Timed out after ' + timeoutMs + 'ms' });
      }, timeoutMs || 30000);
      function finish(result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeProcs.delete(proc);
        resolve({ stdout, stderr: stderr.slice(-2000), ...result });
      }
      if (proc.stdout) proc.stdout.on('data', (d) => { stdout += d; });
      if (proc.stderr) proc.stderr.on('data', (d) => { stderr += d; });
      proc.on('error', (err) => finish({ ok: false,
        error: String(err && err.message || err) }));
      proc.on('close', (code) => finish(code === 0
        ? { ok: true, code }
        : { ok: false, code, error: 'Exit code ' + code }));
      if (proc.stdin) {
        proc.stdin.on('error', () => {});
        if (stdinText) proc.stdin.write(stdinText);
        proc.stdin.end();
      }
    });
  }

  function pruneTtsCache(maxFiles) {
    try {
      const files = fs.readdirSync(ttsCacheDir)
        .filter((f) => f.endsWith('.wav'))
        .map((f) => ({ f, m: fs.statSync(path.join(ttsCacheDir, f)).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      for (const { f } of files.slice(maxFiles || 60)) {
        try { fs.unlinkSync(path.join(ttsCacheDir, f)); } catch (_) {}
      }
    } catch (_) {}
  }

  /* Synthesize one line. Returns { ok, engine:'piper', fileUrl, path } or
   * { ok:false, engine:'speechSynthesis-fallback', error } — renderer then
   * speaks it with the Web Speech API. Never throws. */
  async function synthesize(text, synthOpts) {
    const clean = speakable(text);
    if (!clean) return { ok: false, engine: 'none', error: 'Empty text' };
    const d = detect();
    if (!d.piper.ready) {
      return { ok: false, engine: 'speechSynthesis-fallback',
        error: 'Piper not set up yet (tray → Set up local voice)' };
    }
    const lengthScale = (synthOpts && synthOpts.lengthScale)
      || cfg('voicePiperLengthScale', 0.95); // a touch brisk, like her
    const hash = crypto.createHash('sha1')
      .update(d.piper.voice.name + '|' + lengthScale + '|' + clean)
      .digest('hex').slice(0, 24);
    fs.mkdirSync(ttsCacheDir, { recursive: true });
    const outPath = path.join(ttsCacheDir, hash + '.wav');
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 1000) {
      return { ok: true, engine: 'piper', cached: true,
        path: outPath, fileUrl: pathToFileURL(outPath).toString() };
    }
    const tmpOut = outPath + '.tmp.wav';
    const res = await runProcess(d.piper.exe,
      buildPiperArgs({ modelPath: d.piper.voice.path,
        outPath: tmpOut, lengthScale }),
      { stdinText: clean + '\n', timeoutMs: 30000 });
    if (!res.ok || !fs.existsSync(tmpOut)) {
      try { fs.unlinkSync(tmpOut); } catch (_) {}
      return { ok: false, engine: 'speechSynthesis-fallback',
        error: 'Piper failed: ' + (res.error || 'no output')
          + (res.stderr ? ' — ' + res.stderr.split('\n').pop() : '') };
    }
    fs.renameSync(tmpOut, outPath);
    pruneTtsCache(60);
    return { ok: true, engine: 'piper', cached: false,
      path: outPath, fileUrl: pathToFileURL(outPath).toString() };
  }

  /* Transcribe a 16kHz mono WAV buffer (renderer encodes it).
   * purpose: 'dictation' (base/small.en) | 'wake' (tiny.en).
   * The temp file is deleted in finally — mic audio is not retained. */
  async function transcribe(wavBuffer, purpose) {
    const kind = purpose === 'wake' ? 'wake' : 'dictation';
    if (!isWavBuffer(wavBuffer)) {
      return { ok: false, error: 'Expected a WAV buffer from the renderer' };
    }
    if (wavBuffer.length > 25 * 1024 * 1024) {
      return { ok: false, error: 'Recording too long (25MB cap)' };
    }
    const d = detect();
    const modelPath = kind === 'wake'
      ? d.whisper.models['tiny.en']
      : (d.whisper.models[cfg('voiceSttModel', 'base.en')]
        || d.whisper.models['base.en'] || d.whisper.models['small.en']);
    if (!d.whisper.exe || !modelPath) {
      return { ok: false, error: kind === 'wake'
        ? 'Wake model not set up yet (tray → Set up local voice)'
        : 'Whisper not set up yet (tray → Set up local voice)' };
    }
    fs.mkdirSync(tmpDir, { recursive: true });
    const wavPath = path.join(tmpDir,
      'mic-' + kind + '-' + crypto.randomBytes(6).toString('hex') + '.wav');
    try {
      fs.writeFileSync(wavPath, wavBuffer);
      const threads = Math.max(2, Math.min(8, (os.cpus() || []).length - 1 || 4));
      const res = await runProcess(d.whisper.exe,
        buildWhisperArgs({ modelPath, wavPath, threads, purpose: kind }),
        { timeoutMs: kind === 'wake' ? 20000 : 90000 });
      if (!res.ok) {
        return { ok: false, error: 'Whisper failed: ' + (res.error || 'unknown') };
      }
      const text = cleanTranscript(res.stdout);
      const out = { ok: true, text, purpose: kind };
      if (kind === 'wake') {
        const tail = matchWakePhrase(text);
        out.wake = tail !== null;
        out.command = tail || '';
      }
      return out;
    } finally {
      try { fs.unlinkSync(wavPath); } catch (_) {}
    }
  }

  function unzip(zipPath, destDir) {
    // No new npm deps: Windows ships Expand-Archive. (Dev boxes on other
    // platforms get an honest error; Coffee's target is Windows.)
    if (platform !== 'win32') {
      return Promise.resolve({ ok: false,
        error: 'Auto-unzip is Windows-only (Expand-Archive). Extract '
          + zipPath + ' into ' + destDir + ' manually.' });
    }
    fs.mkdirSync(destDir, { recursive: true });
    const esc = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    return runProcess('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath ${esc(zipPath)} `
        + `-DestinationPath ${esc(destDir)} -Force`],
      { timeoutMs: 180000, cwd: destDir });
  }

  async function writeManifest() {
    try {
      const d = detect();
      const files = [d.piper.exe, d.piper.voice && d.piper.voice.path,
        d.piper.voice && d.piper.voice.path + '.json', d.whisper.exe,
        ...Object.values(d.whisper.models)].filter(Boolean);
      const entries = {};
      for (const f of files) {
        entries[path.relative(userDataDir, f)] = {
          size: fs.statSync(f).size, sha256: await sha256File(f) };
      }
      const manifestPath = path.join(userDataDir, 'models', 'setup-state.json');
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
      fs.writeFileSync(manifestPath, JSON.stringify(
        { version: 1, updatedAt: new Date().toISOString(), files: entries }, null, 2));
    } catch (_) { /* manifest is advisory; size-validated detect is authority */ }
  }
  function cancelSetup() {
    if (!setupControl) return { ok: false, error: 'No download running' };
    setupControl.cancelled = true;
    if (setupControl.cancel) setupControl.cancel();
    return { ok: true, cancelled: true };
  }

  /* First-run setup. EXPLICIT ONLY (tray click / Coffee asks) — nothing
   * here runs on boot. Idempotent: existing files are skipped.
   * opts: { includeStt=true, includeWake=true, includeSmall=false,
   *         onProgress({phase,label,received,total,pct}) } */
  function setup(setupOpts) {
    if (setupInFlight) return setupInFlight;
    const so = setupOpts || {};
    const report = (p) => { try { so.onProgress && so.onProgress(p); } catch (_) {} };
    setupControl = { cancelled: false, cancel: null };
    const ctl = setupControl;
    const dl = (url, dest, progress) =>
      downloadImpl(url, dest, progress, undefined, ctl);
    setupInFlight = (async () => {
      const steps = [];
      const d0 = detect();
      try {
        if (!d0.piper.exe) steps.push('piper-binary');
        if (!d0.piper.voice) steps.push('piper-voice');
        if (so.includeStt !== false || so.includeWake !== false) {
          if (!d0.whisper.exe) steps.push('whisper-binary');
        }
        if (so.includeStt !== false && !d0.whisper.models['base.en']) {
          steps.push('whisper-base.en');
        }
        if (so.includeWake !== false && !d0.whisper.models['tiny.en']) {
          steps.push('whisper-tiny.en');
        }
        if (so.includeSmall && !d0.whisper.models['small.en']) {
          steps.push('whisper-small.en');
        }
        if (!steps.length) {
          report({ phase: 'done', label: 'Local voice already set up' });
          return { ok: true, alreadyReady: true, status: status() };
        }
        for (const step of steps) {
          report({ phase: step, label: 'Downloading ' + step + '…', pct: 0 });
          const progress = (p) => report({ phase: step,
            label: 'Downloading ' + step + '…', ...p });
          if (step === 'piper-binary') {
            const zip = path.join(piperDir, 'piper_windows_amd64.zip');
            await dl(DOWNLOADS.piperZip.url, zip, progress);
            report({ phase: step, label: 'Extracting Piper…' });
            const un = await unzip(zip, piperDir);
            if (!un.ok) throw new Error(un.error);
            try { fs.unlinkSync(zip); } catch (_) {}
          } else if (step === 'piper-voice') {
            const vDir = path.join(piperDir, 'voices');
            await dl(DOWNLOADS.piperVoice.onnx,
              path.join(vDir, DOWNLOADS.piperVoice.name + '.onnx'), progress);
            await dl(DOWNLOADS.piperVoice.json,
              path.join(vDir, DOWNLOADS.piperVoice.name + '.onnx.json'), progress);
          } else if (step === 'whisper-binary') {
            const url = fetchImpl
              ? await resolveWhisperZipUrl(fetchImpl)
              : DOWNLOADS.whisperZip.fallbackUrl;
            const zip = path.join(whisperDir, 'whisper-bin-x64.zip');
            await dl(url, zip, progress);
            report({ phase: step, label: 'Extracting whisper.cpp…' });
            const un = await unzip(zip, whisperDir);
            if (!un.ok) throw new Error(un.error);
            try { fs.unlinkSync(zip); } catch (_) {}
          } else if (step.startsWith('whisper-')) {
            const key = step.slice('whisper-'.length);
            const m = DOWNLOADS.whisperModels[key];
            await dl(m.url, path.join(whisperDir, m.file), progress);
          }
          report({ phase: step, label: step + ' done', pct: 100 });
        }
        await writeManifest();
        const st = status();
        report({ phase: 'done',
          label: st.piperReady
            ? 'Local voice ready — Mocha has her real voice now'
            : 'Setup finished but something is still missing: '
              + st.missing.join(', ') });
        return { ok: st.piperReady, status: st };
      } catch (err) {
        const msg = String(err && err.message || err);
        report({ phase: 'error', label: 'Setup hiccup: ' + msg });
        return { ok: false, error: msg, status: status() };
      } finally {
        setupInFlight = null;
        setupControl = null;
      }
    })();
    return setupInFlight;
  }

  /* IPC registration — coordinator calls this once (see INTEGRATION doc).
   * send(channel, payload) is main.js's existing helper. */
  function registerIpc(ipcMain, send, hooks) {
    const h = hooks || {};
    ipcMain.handle('mocha:voice-local-status', () => status());
    ipcMain.handle('mocha:voice-local-setup', async (_e, payload) => {
      return setup({
        includeStt: !payload || payload.includeStt !== false,
        includeWake: !payload || payload.includeWake !== false,
        includeSmall: !!(payload && payload.includeSmall),
        onProgress: (p) => {
          if (send) send('mocha:voice-local-progress', p);
          if (h.onProgress) h.onProgress(p);
        },
      });
    });
    ipcMain.handle('mocha:voice-local-cancel-setup', () => cancelSetup());
    ipcMain.handle('mocha:voice-local-speak', (_e, payload) =>
      synthesize(payload && payload.text, payload || {}));
    ipcMain.handle('mocha:voice-local-transcribe', (_e, payload) => {
      const buf = payload && payload.wavBase64
        ? Buffer.from(payload.wavBase64, 'base64') : null;
      return transcribe(buf, payload && payload.purpose);
    });
    // Renderer reports wake hits so main can show Mocha / refresh tray.
    ipcMain.on('mocha:voice-local-wake', (_e, payload) => {
      if (h.onWake) h.onWake(payload || {});
    });
    ipcMain.on('mocha:voice-local-state', (_e, payload) => {
      if (h.onState) h.onState(payload || {});
    });
  }

  function dispose() {
    for (const proc of activeProcs) {
      try { proc.kill(); } catch (_) {}
    }
    activeProcs.clear();
  }

  return { status, detect, setup, cancelSetup, synthesize, transcribe,
    registerIpc, dispose, dirs: { piperDir, whisperDir, ttsCacheDir, tmpDir } };
}

module.exports = {
  createVoiceLocal,
  DOWNLOADS,
  _test: { speakable, cleanTranscript, matchWakePhrase,
    buildPiperArgs, buildWhisperArgs, isWavBuffer, validFile, MIN_SIZES, downloadFile,
    findFileRecursive, resolveWhisperZipUrl },
};
