'use strict';
/*
 * Mocha Desktop v5.1 — modules/voice-lab.js (MAIN process)
 * ---------------------------------------------------------------------------
 * Voice Lab: Mocha speaks in a consented cloned voice, fully local.
 *
 *   Engine   XTTS-v2 (Coqui TTS) in a persistent Python worker subprocess
 *            (helpers/xtts-worker.py), JSON-lines over stdin/stdout.
 *            CUDA on Coffee's RTX 3080 when available, CPU fallback.
 *   Setup    Explicit only (tray / Voice Lab button). helpers/setup-xtts.ps1
 *            builds %APPDATA%\MochaDesktop\models\xtts\ (full NuGet Python with headers
 *            3.11 + PyTorch CUDA + TTS) with progress lines parsed here and
 *            forwarded to the bubble + Voice Lab window. The XTTS model
 *            itself (~1.8GB) downloads on first worker start.
 *   Profiles %APPDATA%\MochaDesktop\voice-lab\profiles\<id>\
 *              profile.json   name, consent {confirmed, note, at}, source,
 *                             reference seconds/hash, createdAt
 *              reference.wav  normalized mono reference (renderer-decoded)
 *              samples\       original takes kept with the profile
 *              cache\         generated lines, hash-named by text
 *            Consent is REQUIRED at intake and stored with the profile.
 *            No profile can be created or activated without it. Samples
 *            and generated audio never leave this PC; delete removes the
 *            whole profile folder (samples + cache included).
 *   Playback synthesize(text, {waitMs}) — cache hit is instant; a miss
 *            starts background generation and only waits waitMs (voice
 *            lines pass ~1.5s, then Piper speaks now and the XTTS line
 *            is cached for next time; the Voice Lab test button waits).
 *
 * License note: XTTS-v2 weights are Coqui Public Model License (CPML),
 * non-commercial use. Fine for Coffee's personal desktop pet; not for
 * selling Mocha merch with this voice. The worker sets COQUI_TOS_AGREED=1
 * so first run doesn't hang on an interactive license prompt — the README
 * and Voice Lab window both state the terms plainly.
 *
 * This module never requires electron — ipcMain/send/config are injected,
 * so pure logic unit-tests headlessly (helpers/test-voice-lab.js).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const MIN_REFERENCE_SEC = 30;
const MAX_REFERENCE_SEC = 300; // 5 min; renderer trims longer uploads
const MAX_REFERENCE_BYTES = 64 * 1024 * 1024;
/* v5.5.11: pip bootstrap is setup pct <= 8. Silence there for this long
 * means the step is hung (network stall / blocked download), not slow —
 * the watchdog in setup() kills it and reports a real error. */
const BOOTSTRAP_MAX_PCT = 8;
const BOOTSTRAP_STALL_MS = 120000;

/* ---------------- pure helpers (unit-tested) ---------------- */

function speakable(text) {
  return String(text || '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2726}\u{2728}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

function slugifyProfileId(name, now) {
  const base = String(name || 'voice')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'voice';
  const stamp = (now || Date.now()).toString(36);
  return base + '-' + stamp;
}

function isSafeProfileId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
}

// Intake gate. Consent is not a formality here: without an explicit
// confirmation the profile does not get created, full stop.
function validateProfileIntake(input) {
  const o = input || {};
  const name = String(o.name || '').trim();
  if (!name) return { ok: false, error: 'Give the voice profile a name.' };
  if (name.length > 60) return { ok: false, error: 'Profile name is too long (60 chars max).' };
  if (o.consentConfirmed !== true) {
    return { ok: false, error: 'Consent confirmation is required: only clone a voice whose owner said yes (or a synthetic/licensed voice you have rights to).' };
  }
  const seconds = Number(o.referenceSeconds);
  if (!Number.isFinite(seconds) || seconds < MIN_REFERENCE_SEC) {
    return { ok: false, error: `Reference audio is too short — need at least ${MIN_REFERENCE_SEC}s of clean speech (60–120s is the sweet spot).` };
  }
  if (seconds > MAX_REFERENCE_SEC + 5) {
    return { ok: false, error: 'Reference audio is over 5 minutes — trim it to the cleanest 1–2 minutes.' };
  }
  if (!o.wavBase64 || typeof o.wavBase64 !== 'string') {
    return { ok: false, error: 'No reference audio attached.' };
  }
  return { ok: true, name, seconds };
}

function cacheKeyFor(profileId, referenceHash, text) {
  return crypto.createHash('sha1')
    .update(profileId + '|' + (referenceHash || '') + '|' + speakable(text))
    .digest('hex').slice(0, 24);
}

function isWavBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length > 44
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WAVE';
}

// Parse one progress line from setup-xtts.ps1: "MOCHA_PROGRESS|<pct>|<label>"
// or "MOCHA_DONE|<label>" / "MOCHA_ERROR|<label>". Anything else is log noise.
function parseSetupLine(line) {
  const s = String(line || '').trim();
  let m = /^MOCHA_PROGRESS\|(\d{1,3})\|(.*)$/.exec(s);
  if (m) return { phase: 'setup', pct: Math.min(100, Number(m[1])), label: m[2] };
  m = /^MOCHA_DONE\|(.*)$/.exec(s);
  if (m) return { phase: 'done', pct: 100, label: m[1] };
  m = /^MOCHA_ERROR\|(.*)$/.exec(s);
  if (m) return { phase: 'error', label: m[1] };
  return null;
}

/* ---------------- main factory ---------------- */
function createVoiceLab(opts) {
  const o = opts || {};
  const userDataDir = o.userDataDir
    || path.join(process.env.APPDATA || os.homedir(), 'MochaDesktop');
  const getConfig = typeof o.getConfig === 'function' ? o.getConfig : () => ({});
  const setConfig = typeof o.setConfig === 'function' ? o.setConfig : () => {};
  const send = typeof o.send === 'function' ? o.send : () => {};
  const spawnImpl = o.spawnImpl || spawn;
  const platform = o.platform || process.platform;
  const helpersDir = o.helpersDir || path.join(__dirname, '..', 'helpers');

  const labDir = path.join(userDataDir, 'voice-lab');
  const profilesDir = path.join(labDir, 'profiles');
  // v5.5.16: one factory-level log for setup AND readiness probes.
  // The v5.5.13 diagnostic bundle contained ZERO probe entries because
  // the probe never wrote anything — a silent probe is undiagnosable.
  const setupLogPath = path.join(labDir, 'setup-xtts.log');
  function labLog(line) {
    try {
      fs.mkdirSync(labDir, { recursive: true });
      fs.appendFileSync(setupLogPath,
        '[' + new Date().toISOString() + '] ' + line + '\n');
    } catch (_) { /* logging must never break the lab */ }
  }
  function setupLogTail(n) {
    try {
      const lines = fs.readFileSync(setupLogPath, 'utf8').split('\n');
      return lines.slice(-(n || 40)).join('\n');
    } catch (_) { return ''; }
  }

  // v5.5.11 userData divergence: Electron's userData root differs by
  // build flavour (installed productName "MochaDesktop" vs portable /
  // dev "mocha-desktop"), so profiles and the XTTS install created under
  // one root are invisible to the other — live evidence: config carried
  // voiceLabActiveProfileId "mocha-homegirl-…" while Voice Lab showed
  // "No profiles yet". Legacy sibling roots are adopted below.
  const legacyDirs = Array.isArray(o.legacyUserDataDirs)
    ? o.legacyUserDataDirs.slice()
    : ['MochaDesktop', 'mocha-desktop']
      .filter((n) => n !== path.basename(userDataDir))
      .map((n) => path.join(path.dirname(userDataDir), n));

  let xttsDir = path.join(userDataDir, 'models', 'xtts');
  const pythonExeFor = (dir) => platform === 'win32'
    ? path.join(dir, 'python', 'python.exe')
    : path.join(dir, 'python', 'bin', 'python');
  // If this root has no XTTS python but a legacy root does, use theirs.
  if (!fs.existsSync(pythonExeFor(xttsDir))) {
    for (const legacy of legacyDirs) {
      const cand = path.join(legacy, 'models', 'xtts');
      if (fs.existsSync(pythonExeFor(cand))) { xttsDir = cand; break; }
    }
  }
  const pythonExe = pythonExeFor(xttsDir);
  const workerScript = path.join(helpersDir, 'xtts-worker.py')
    .replace('app.asar', 'app.asar.unpacked');
  const setupScript = path.join(helpersDir, 'setup-xtts.ps1')
    .replace('app.asar', 'app.asar.unpacked');

  let worker = null;          // { proc, ready, device, buffer, pending:Map }
  let workerStarting = null;  // promise
  let setupInFlight = null;
  let pregenerateInFlight = null;
  // v5.5.19: launch warm-up + pre-cache progress, both surfaced via
  // status() so the diagnostic bundle carries them.
  let warmUpState = { state: 'idle', startedAt: 0, readyAt: 0, error: '' };
  let pregenerateProgress = { active: false, pct: 0, label: '',
    done: 0, failed: 0, total: 0, finishedAt: 0 };
  const inflight = new Map(); // cacheKey -> Promise<result>

  function cfg(key, fallback) {
    const c = getConfig() || {};
    return c[key] === undefined ? fallback : c[key];
  }

  /* ---------------- profiles ---------------- */

  function profileDir(id) { return path.join(profilesDir, id); }

  // v5.5.11: adopt profiles created under a legacy userData root (see
  // legacyDirs above). Copies (never moves) any profile folder this root
  // lacks, after validating its profile.json, so listing, activation,
  // worker reference paths and caches all work from the primary root.
  let legacyAdopted = false;
  function adoptLegacyProfiles() {
    if (legacyAdopted) return 0;
    legacyAdopted = true;
    let count = 0;
    for (const legacy of legacyDirs) {
      const lp = path.join(legacy, 'voice-lab', 'profiles');
      let ids = [];
      try {
        ids = fs.readdirSync(lp, { withFileTypes: true })
          .filter((e) => e.isDirectory()).map((e) => e.name);
      } catch (_) { continue; }
      for (const id of ids) {
        if (!isSafeProfileId(id)) continue;
        const dest = profileDir(id);
        if (fs.existsSync(dest)) continue;
        try {
          const p = JSON.parse(fs.readFileSync(
            path.join(lp, id, 'profile.json'), 'utf8'));
          if (!p || p.id !== id) continue;
          fs.cpSync(path.join(lp, id), dest, { recursive: true });
          count++;
        } catch (_) { /* skip unreadable legacy profile */ }
      }
    }
    return count;
  }

  function readProfile(id) {
    if (!isSafeProfileId(id)) return null;
    try {
      const p = JSON.parse(fs.readFileSync(
        path.join(profileDir(id), 'profile.json'), 'utf8'));
      if (!p || p.id !== id) return null;
      p.referenceExists = fs.existsSync(path.join(profileDir(id), 'reference.wav'));
      return p;
    } catch (_) { return null; }
  }

  function listProfiles() {
    adoptLegacyProfiles();
    let ids = [];
    try {
      ids = fs.readdirSync(profilesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (_) { /* none yet */ }
    return ids.map(readProfile).filter(Boolean)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .map((p) => ({
        id: p.id, name: p.name, source: p.source || 'upload',
        referenceSeconds: p.referenceSeconds || null,
        consentNote: (p.consent && p.consent.note) || '',
        createdAt: p.createdAt || null,
        referenceExists: !!p.referenceExists,
        cachedLines: countCache(p.id),
      }));
  }

  function countCache(id) {
    try {
      return fs.readdirSync(path.join(profileDir(id), 'cache'))
        .filter((f) => f.endsWith('.wav')).length;
    } catch (_) { return 0; }
  }

  function activeProfile() {
    adoptLegacyProfiles();
    const id = cfg('voiceLabActiveProfileId', '');
    if (!id) return null;
    const p = readProfile(id);
    // A profile without recorded consent is never usable, even if the
    // config points at it (hand-edited config, restored backup, …).
    if (!p || !p.consent || p.consent.confirmed !== true || !p.referenceExists) {
      return null;
    }
    return p;
  }

  function createProfile(input) {
    const v = validateProfileIntake(input);
    if (!v.ok) return v;
    let wav;
    try { wav = Buffer.from(input.wavBase64, 'base64'); }
    catch (_) { return { ok: false, error: 'Reference audio could not be decoded.' }; }
    if (!isWavBuffer(wav)) {
      return { ok: false, error: 'Reference audio must arrive as WAV (the Voice Lab converts uploads/recordings for you).' };
    }
    if (wav.length > MAX_REFERENCE_BYTES) {
      return { ok: false, error: 'Reference audio file is too large.' };
    }
    const id = slugifyProfileId(v.name);
    const dir = profileDir(id);
    fs.mkdirSync(path.join(dir, 'samples'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'reference.wav'), wav);
    // Keep the original takes with the profile when the renderer sends them.
    const takes = Array.isArray(input.takes) ? input.takes.slice(0, 24) : [];
    takes.forEach((t, i) => {
      try {
        if (t && t.wavBase64) {
          const b = Buffer.from(t.wavBase64, 'base64');
          if (isWavBuffer(b) && b.length <= MAX_REFERENCE_BYTES) {
            fs.writeFileSync(path.join(dir, 'samples',
              'take-' + String(i + 1).padStart(2, '0') + '.wav'), b);
          }
        }
      } catch (_) { /* a bad take never blocks the profile */ }
    });
    const profile = {
      id,
      name: v.name,
      source: ['upload', 'recorded', 'synthetic'].includes(input.source)
        ? input.source : 'upload',
      referenceSeconds: Math.round(v.seconds * 10) / 10,
      referenceHash: crypto.createHash('sha1').update(wav).digest('hex').slice(0, 16),
      consent: {
        confirmed: true,
        note: String(input.consentNote || '').trim().slice(0, 500),
        at: new Date().toISOString(),
      },
      createdAt: Date.now(),
    };
    fs.writeFileSync(path.join(dir, 'profile.json'),
      JSON.stringify(profile, null, 2) + '\n');
    return { ok: true, profile: listProfiles().find((p) => p.id === id) };
  }

  function setActiveProfile(id) {
    if (!id) {
      setConfig({ voiceLabActiveProfileId: '' });
      return { ok: true, activeProfileId: '' };
    }
    const p = readProfile(id);
    if (!p) return { ok: false, error: 'That voice profile does not exist.' };
    if (!p.consent || p.consent.confirmed !== true) {
      return { ok: false, error: 'That profile has no consent on record, so it cannot be activated.' };
    }
    if (!p.referenceExists) {
      return { ok: false, error: 'That profile is missing its reference audio.' };
    }
    setConfig({ voiceLabActiveProfileId: id });
    return { ok: true, activeProfileId: id };
  }

  function deleteProfile(id) {
    if (!isSafeProfileId(id)) return { ok: false, error: 'Bad profile id.' };
    const dir = profileDir(id);
    // Belt and braces: only ever delete inside profilesDir.
    if (!path.resolve(dir).startsWith(path.resolve(profilesDir) + path.sep)) {
      return { ok: false, error: 'Refusing to delete outside the voice-lab folder.' };
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); }
    catch (err) { return { ok: false, error: String(err && err.message || err) }; }
    if (cfg('voiceLabActiveProfileId', '') === id) {
      setConfig({ voiceLabActiveProfileId: '' });
    }
    return { ok: true };
  }

  /* ---------------- XTTS setup ---------------- */

  function xttsInstalled() {
    try {
      return fs.statSync(pythonExe).size > 10000
        && fs.statSync(path.join(xttsDir, 'installed.json')).size > 10;
    } catch (_) { return false; }
  }

  // v5.5.11: readiness probes REALITY, not just the setup script's
  // completion marker. Live evidence: Coffee completed the whole install
  // by hand (pip: "Successfully installed TTS-0.22.0", torch 2.3.1+cu121)
  // yet the marker was never written, so the Lab said "not set up yet"
  // forever. If the xtts python can import TTS + torch, the engine IS
  // ready — and the probe self-heals the marker so everything downstream
  // (worker, status, tray) agrees.
  let xttsProbe = null;        // null = unknown, true/false = probed
  let xttsProbePromise = null;
  let xttsProbeError = '';     // v5.5.16: failure reason, surfaced in status + bundle
  let xttsProbeAt = 0;
  let xttsProbeStdout = '';    // v5.5.16: shown verbatim in the Engine card
  let xttsProbeStderr = '';
  function healMarker() {
    try {
      fs.mkdirSync(xttsDir, { recursive: true });
      fs.writeFileSync(path.join(xttsDir, 'installed.json'), JSON.stringify({
        probed: true, at: new Date().toISOString(),
        note: 'Existing install detected via import probe (TTS + torch '
          + 'importable); marker written by voice-lab self-heal.',
      }, null, 2));
    } catch (_) { /* marker is a cache; probe result still counts */ }
  }
  function probeXtts(force) {
    if (!force && xttsProbe !== null) return Promise.resolve(xttsProbe);
    if (!force && xttsProbePromise) return xttsProbePromise;
    if (force) { xttsProbe = null; xttsProbeError = ''; }
    xttsProbePromise = new Promise((resolve) => {
      let done = false;
      const finish = (v, reason) => {
        if (done) return;
        done = true;
        xttsProbe = v;
        xttsProbeAt = Date.now();
        if (v) {
          xttsProbeError = '';
          healMarker();
          labLog('probe: OK — TTS + torch importable, engine READY '
            + '(marker healed; cached setup state invalidated)');
          // Invalidate any cached setup state in open windows: the
          // engine is ready NOW, whatever a stale status said before.
          reportProgress({ phase: 'done', pct: 100,
            label: 'XTTS ready — detected your existing install' });
          try { send('mocha:voice-lab-config', { refreshStatus: true }); } catch (_) {}
        } else {
          xttsProbeError = reason || 'import test failed';
          labLog('probe: FAILED — ' + xttsProbeError);
        }
        resolve(v);
      };
      if (!fs.existsSync(pythonExe)) {
        return finish(false, 'xtts python not found at the expected path');
      }
      labLog('probe: running import test (import TTS, torch)…');
      let proc;
      try {
        proc = spawnImpl(pythonExe,
          ['-c', 'import TTS, torch; print("mocha-xtts-ok")'],
          { windowsHide: true });
      } catch (err) {
        return finish(false, 'spawn failed: ' + String(err && err.message || err));
      }
      let out = '';
      let errTail = '';
      const timer = setTimeout(() => {
        try { proc.kill(); } catch (_) {}
        finish(false, 'import test timed out after 90s');
      }, 90000);
      if (timer.unref) timer.unref();
      if (proc.stdout) proc.stdout.on('data', (d) => {
        out += d;
        xttsProbeStdout = out.slice(-400);
      });
      if (proc.stderr) proc.stderr.on('data', (d) => {
        errTail = (errTail + d).split('\n').slice(-6).join('\n');
        xttsProbeStderr = errTail.slice(-800);
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        finish(false, 'spawn error: ' + String(err && err.message || err));
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && out.includes('mocha-xtts-ok')) return finish(true);
        finish(false, 'exit ' + code + (errTail.trim()
          ? ' — ' + errTail.trim().split('\n').slice(-2).join(' | ') : ''));
      });
    });
    return xttsProbePromise;
  }
  function effectiveInstalled() { return xttsInstalled() || xttsProbe === true; }

  function status() {
    const active = activeProfile();
    // Lazily probe when the marker says "not installed" — the Voice Lab
    // window polls status, so a detected install surfaces within a poll.
    if (!xttsInstalled() && xttsProbe === null) probeXtts();
    return {
      ok: true,
      enabled: cfg('voiceLabEnabled', true) !== false,
      // v5.5.22: the one voice volume (config.voiceVolume) — the Voice
      // Lab slider reads it from here and writes it via set-volume IPC.
      volume: cfg('voiceVolume', 0.5),
      xttsInstalled: effectiveInstalled(),
      xttsProbed: xttsProbe,
      xttsProbeError: xttsProbeError || undefined,
      xttsProbeAt: xttsProbeAt || undefined,
      xttsProbeStdout: xttsProbeStdout || undefined,
      xttsProbeStderr: xttsProbeStderr || undefined,
      xttsProbeRunning: !!xttsProbePromise && xttsProbe === null,
      xttsDir,
      workerReady: !!(worker && worker.ready),
      workerDevice: worker && worker.ready ? worker.device : null,
      warmUp: { ...warmUpState },
      pregenerateProgress: { ...pregenerateProgress },
      setupRunning: !!setupInFlight,
      pregenerating: !!pregenerateInFlight,
      activeProfileId: active ? active.id : '',
      activeProfileName: active ? active.name : null,
      profiles: listProfiles(),
      // Ready = she can actually speak in the cloned voice right now-ish
      // (worker may still need its first model load).
      ready: cfg('voiceLabEnabled', true) !== false
        && effectiveInstalled() && !!active,
    };
  }

  function reportProgress(p) {
    send('mocha:voice-lab-progress', p);
  }

  function setup(setupOpts) {
    if (setupInFlight) return setupInFlight;
    const so = setupOpts || {};
    const onProgress = (p) => {
      reportProgress(p);
      if (so.onProgress) { try { so.onProgress(p); } catch (_) {} }
    };
    if (platform !== 'win32') {
      return Promise.resolve({ ok: false,
        error: 'XTTS setup script is Windows-only (Coffee\'s PC is the target).' });
    }
    if (xttsInstalled() && !so.force) {
      onProgress({ phase: 'done', pct: 100, label: 'XTTS already set up' });
      return Promise.resolve({ ok: true, alreadyReady: true, status: status() });
    }
    if (!so.force) {
      // v5.5.11: before running the installer, probe reality — if TTS +
      // torch already import (e.g. Coffee finished the install by hand),
      // setup short-circuits to done and the marker self-heals.
      return probeXtts().then((probed) => {
        if (probed) {
          onProgress({ phase: 'done', pct: 100,
            label: 'XTTS already set up — detected your existing install' });
          return { ok: true, alreadyReady: true, detected: true, status: status() };
        }
        return runSetupScript();
      });
    }
    return runSetupScript();

    function runSetupScript() {
    setupInFlight = new Promise((resolve) => {
      fs.mkdirSync(xttsDir, { recursive: true });
      onProgress({ phase: 'setup', pct: 1,
        label: 'Setting up XTTS voice cloning — big one-time download (~5GB with CUDA), progress here…' });
      let proc;
      try {
        proc = spawnImpl('powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', setupScript, '-InstallDir', xttsDir],
          { windowsHide: true });
      } catch (err) {
        setupInFlight = null;
        return resolve({ ok: false, error: String(err && err.message || err) });
      }
      // v5.5.11: log EVERY line the setup subprocess prints (not just the
      // MOCHA_* protocol lines) to voice-lab/setup-xtts.log — when a step
      // hangs, the log shows exactly which command it was sitting on.
      const logLine = labLog;
      logLine('--- setup started (script: ' + setupScript + ') ---');
      let tail = '';
      let maxPct = 0;
      let lastProgressAt = Date.now();
      const onData = (d) => {
        tail = (tail + d.toString()).slice(-4000);
        for (const line of d.toString().split(/\r?\n/)) {
          if (line.trim()) logLine(line);
          const p = parseSetupLine(line);
          if (p) {
            if (typeof p.pct === 'number') {
              maxPct = Math.max(maxPct, p.pct);
              lastProgressAt = Date.now();
            }
            onProgress(p);
          }
        }
      };
      if (proc.stdout) proc.stdout.on('data', onData);
      if (proc.stderr) proc.stderr.on('data', onData);
      // v5.5.11 bootstrap watchdog: the pip bootstrap phase (pct <= 8)
      // must not sit silent forever — live evidence: pip was ALREADY
      // installed yet the UI parked at "Bootstrapping pip… 8%" with no
      // timeout and no error. 120s without progress past bootstrap =
      // stalled: kill the process and surface a real error.
      const stallMs = Number(so.stallMs) > 0 ? Number(so.stallMs) : BOOTSTRAP_STALL_MS;
      const watchdogMs = Math.min(5000, Math.max(50, Math.floor(stallMs / 2)));
      let settled = false;
      const watchdog = setInterval(() => {
        if (settled) return;
        if (maxPct <= BOOTSTRAP_MAX_PCT
            && Date.now() - lastProgressAt > stallMs) {
          settled = true;
          clearInterval(watchdog);
          logLine('--- WATCHDOG: no progress past bootstrap (pct '
            + maxPct + ') for ' + Math.round(stallMs / 1000)
            + 's — killing setup process ---');
          try { proc.kill(); } catch (_) {}
          setupInFlight = null;
          onProgress({ phase: 'error',
            label: 'XTTS setup stalled at "Bootstrapping pip" — killed it. '
              + 'Details in voice-lab\\setup-xtts.log; try Set up XTTS again.' });
          resolve({ ok: false, stalled: true,
            error: 'Setup stalled during pip bootstrap (no progress for '
              + Math.round(stallMs / 1000) + 's). See setup-xtts.log.',
            status: status() });
        }
      }, watchdogMs);
      if (watchdog && typeof watchdog.unref === 'function') watchdog.unref();
      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        setupInFlight = null;
        resolve({ ok: false, error: String(err && err.message || err) });
      });
      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        logLine('--- setup exited (code ' + code + ') ---');
        setupInFlight = null;
        const finishWith = (ok) => {
          onProgress(ok
            ? { phase: 'done', pct: 100, label: 'XTTS ready — pick or record a voice in the Voice Lab' }
            : { phase: 'error', label: 'XTTS setup hiccup (exit ' + code + '). helpers\\setup-xtts.ps1 does the same by hand.' });
          resolve({ ok, code, error: ok ? null : tail.split('\n').slice(-3).join(' '),
            status: status() });
        };
        if (code === 0 && xttsInstalled()) return finishWith(true);
        if (code === 0) {
          // Script exited clean but the marker is missing — trust the
          // import probe over the marker (v5.5.11 readiness rule).
          xttsProbe = null; xttsProbePromise = null;
          probeXtts().then((p) => finishWith(p));
        } else finishWith(false);
      });
    });
    return setupInFlight;
    }
  }

  /* ---------------- XTTS worker (persistent subprocess) ---------------- */

  function startWorker() {
    if (worker && worker.ready) return Promise.resolve(worker);
    if (workerStarting) return workerStarting;
    if (!effectiveInstalled()) {
      // Marker may just be missing — probe reality before refusing.
      return probeXtts().then((p) => {
        if (!p) throw new Error('XTTS not set up yet (Voice Lab → Set up XTTS)');
        return startWorker();
      });
    }
    workerStarting = new Promise((resolve, reject) => {
      let proc;
      try {
        proc = spawnImpl(pythonExe, [workerScript], {
          cwd: xttsDir,
          windowsHide: true,
          env: {
            ...process.env,
            // XTTS-v2 weights: Coqui Public Model License (non-commercial).
            // Personal desktop-pet use; stated in README + Voice Lab.
            COQUI_TOS_AGREED: '1',
            TTS_HOME: path.join(xttsDir, 'model-cache'),
            PYTHONIOENCODING: 'utf-8',
          },
        });
      } catch (err) {
        workerStarting = null;
        return reject(err);
      }
      const w = { proc, ready: false, device: null, buffer: '',
        pending: new Map(), seq: 0 };
      worker = w;
      const bootTimer = setTimeout(() => {
        // First start downloads the ~1.8GB model; give it real time.
        if (!w.ready) {
          try { proc.kill(); } catch (_) {}
          if (worker === w) worker = null;
          workerStarting = null;
          reject(new Error('XTTS worker timed out starting (model download may still be running — try again)'));
        }
      }, 30 * 60 * 1000);
      if (proc.stdout) {
        proc.stdout.on('data', (d) => {
          w.buffer += d.toString();
          let idx;
          while ((idx = w.buffer.indexOf('\n')) >= 0) {
            const line = w.buffer.slice(0, idx).trim();
            w.buffer = w.buffer.slice(idx + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch (_) { continue; }
            if (msg.type === 'progress') {
              reportProgress({ phase: 'model', label: msg.label || 'Loading XTTS model…' });
            } else if (msg.type === 'ready') {
              w.ready = true;
              w.device = msg.device || 'cpu';
              clearTimeout(bootTimer);
              workerStarting = null;
              reportProgress({ phase: 'done', pct: 100,
                label: 'Cloned voice ready (' + w.device.toUpperCase() + ')' });
              resolve(w);
            } else if (msg.type === 'result' && msg.id != null) {
              const p = w.pending.get(msg.id);
              if (p) { w.pending.delete(msg.id); p(msg); }
            }
          }
        });
      }
      if (proc.stderr) {
        proc.stderr.on('data', (d) => {
          const s = d.toString().trim();
          if (s) console.error('[mocha-xtts]', s.slice(0, 500));
        });
      }
      proc.on('error', (err) => {
        clearTimeout(bootTimer);
        if (worker === w) worker = null;
        workerStarting = null;
        for (const p of w.pending.values()) {
          p({ ok: false, error: String(err && err.message || err) });
        }
        w.pending.clear();
        if (!w.ready) reject(err);
      });
      proc.on('close', (code) => {
        clearTimeout(bootTimer);
        const wasReady = w.ready;
        if (worker === w) worker = null;
        workerStarting = null;
        for (const p of w.pending.values()) {
          p({ ok: false, error: 'XTTS worker exited (code ' + code + ')' });
        }
        w.pending.clear();
        if (!wasReady) {
          reject(new Error('XTTS worker exited during startup (code ' + code + ')'));
        }
      });
    });
    return workerStarting;
  }

  /* v5.5.19: launch warm-up. The worker used to load lazily on the
   * first line, so the startup greeting ALWAYS fell to Piper — the
   * model takes far longer than the renderer's ~1.5s XTTS grace.
   * Main calls this shortly after startup; it spawns the worker and
   * loads the model in the background (never blocks the pet). Piper
   * covers until warm; once warm, greetings and early lines hit the
   * cache/warm worker. Every transition is logged to the Voice Lab
   * log and exposed in status() for the diagnostic bundle. */
  function warmUp(reason) {
    if (warmUpState.state === 'warming' || warmUpState.state === 'ready') {
      return Promise.resolve({ ok: true, already: warmUpState.state });
    }
    const skip = (why) => {
      warmUpState = { state: 'skipped', startedAt: Date.now(), readyAt: 0, error: why };
      labLog('warmup: skipped — ' + why);
      return Promise.resolve({ ok: false, skipped: true, error: why });
    };
    if (platform !== 'win32') return skip('not Windows');
    if (cfg('voiceLabEnabled', true) === false) return skip('Voice Lab disabled');
    if (cfg('voiceEnabled', true) === false) return skip('voice disabled');
    const profile = activeProfile();
    if (!profile || !profile.consent || profile.consent.confirmed !== true) {
      return skip('no consented active profile');
    }
    warmUpState = { state: 'warming', startedAt: Date.now(), readyAt: 0, error: '' };
    labLog('warmup: starting worker in background (' + (reason || 'startup')
      + ', profile ' + profile.id + ')');
    reportProgress({ phase: 'model', label: 'Warming up cloned voice…' });
    return startWorker().then((w) => {
      warmUpState = { state: 'ready', startedAt: warmUpState.startedAt,
        readyAt: Date.now(), error: '' };
      labLog('warmup: ready on ' + (w.device || 'cpu') + ' in '
        + (warmUpState.readyAt - warmUpState.startedAt) + 'ms');
      return { ok: true, device: w.device };
    }).catch((err) => {
      const msg = String(err && err.message || err);
      warmUpState = { state: 'failed', startedAt: warmUpState.startedAt,
        readyAt: 0, error: msg };
      labLog('warmup: FAILED — ' + msg);
      return { ok: false, error: msg };
    });
  }

  async function workerGenerate(profile, text, outPath) {
    const w = await startWorker();
    const id = ++w.seq;
    const result = new Promise((resolve) => {
      const timer = setTimeout(() => {
        w.pending.delete(id);
        resolve({ ok: false, error: 'XTTS generation timed out' });
      }, 5 * 60 * 1000);
      w.pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    });
    w.proc.stdin.write(JSON.stringify({
      id,
      text,
      speakerWav: path.join(profileDir(profile.id), 'reference.wav'),
      outPath,
      language: 'en',
    }) + '\n');
    return result;
  }

  /* Synthesize one line in the active profile's voice.
   * opts.waitMs: how long to wait for a cache miss before returning
   * { ok:false, pending:true } (generation continues and caches).
   * Voice lines pass ~1500 (Piper covers now); test lines wait fully. */
  async function synthesize(text, synthOpts) {
    const so = synthOpts || {};
    const clean = speakable(text);
    if (!clean) return { ok: false, engine: 'none', error: 'Empty text' };
    if (cfg('voiceLabEnabled', true) === false) {
      return { ok: false, engine: 'xtts-disabled', error: 'Voice Lab is off' };
    }
    const profile = so.profileId ? readProfile(so.profileId) : activeProfile();
    if (!profile || !profile.consent || profile.consent.confirmed !== true) {
      return { ok: false, engine: 'xtts-no-profile',
        error: 'No consented voice profile active' };
    }
    if (!effectiveInstalled()) {
      const probed = await probeXtts();
      if (!probed) {
        return { ok: false, engine: 'xtts-not-setup',
          error: 'XTTS not set up yet (Voice Lab → Set up XTTS)' };
      }
    }
    const key = cacheKeyFor(profile.id, profile.referenceHash, clean);
    const cacheDir = path.join(profileDir(profile.id), 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const outPath = path.join(cacheDir, key + '.wav');
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 1000) {
      return { ok: true, engine: 'xtts', cached: true, profileId: profile.id,
        path: outPath, fileUrl: pathToFileURL(outPath).toString() };
    }
    if (!inflight.has(key)) {
      const tmpOut = outPath + '.tmp.wav';
      const job = (async () => {
        try {
          const res = await workerGenerate(profile, clean, tmpOut);
          if (!res.ok || !fs.existsSync(tmpOut)) {
            try { fs.unlinkSync(tmpOut); } catch (_) {}
            return { ok: false, engine: 'xtts-failed',
              error: res.error || 'XTTS produced no audio' };
          }
          fs.renameSync(tmpOut, outPath);
          return { ok: true, engine: 'xtts', cached: false,
            profileId: profile.id, path: outPath,
            fileUrl: pathToFileURL(outPath).toString() };
        } catch (err) {
          try { fs.unlinkSync(tmpOut); } catch (_) {}
          return { ok: false, engine: 'xtts-failed',
            error: String(err && err.message || err) };
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, job);
    }
    const job = inflight.get(key);
    const waitMs = typeof so.waitMs === 'number' ? so.waitMs : 1500;
    if (waitMs <= 0) return { ok: false, pending: true, engine: 'xtts-generating' };
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(
        { ok: false, pending: true, engine: 'xtts-generating' }), waitMs);
    });
    const res = await Promise.race([job, timeout]);
    clearTimeout(timer);
    return res;
  }

  /* Pre-generate the core quip bank in the background so everyday lines
   * are instant cache hits. Sequential on purpose: one GPU, no thrash. */
  function pregenerate(lines, profileId) {
    if (pregenerateInFlight) return pregenerateInFlight;
    const clean = [...new Set((Array.isArray(lines) ? lines : [])
      .map(speakable).filter(Boolean))].slice(0, 200);
    pregenerateProgress = { active: true, pct: 0,
      label: 'Pre-caching voice lines…', done: 0, failed: 0,
      total: clean.length, finishedAt: 0 };
    labLog('pregenerate: start — ' + clean.length + ' lines');
    pregenerateInFlight = (async () => {
      let done = 0;
      let failed = 0;
      for (const line of clean) {
        const res = await synthesize(line,
          { profileId, waitMs: 5 * 60 * 1000 });
        if (res.ok) done++; else failed++;
        pregenerateProgress = { active: true,
          pct: Math.round(((done + failed) / Math.max(1, clean.length)) * 100),
          // Coffee's format: a live "X / Y lines cached" count.
          label: `Pre-caching voice lines — ${done} / ${clean.length} lines cached`,
          done, failed, total: clean.length, finishedAt: 0 };
        reportProgress({ phase: 'pregenerate',
          pct: pregenerateProgress.pct,
          label: pregenerateProgress.label });
      }
      pregenerateProgress = { active: false, pct: 100,
        label: `Pre-cache done — ${done} / ${clean.length} lines cached`
          + (failed ? ` (${failed} failed)` : ''),
        done, failed, total: clean.length, finishedAt: Date.now() };
      labLog('pregenerate: done — ' + done + ' cached, ' + failed + ' failed');
      reportProgress({ phase: 'done', pct: 100,
        label: pregenerateProgress.label });
      return { ok: failed === 0, done, failed, total: clean.length };
    })().finally(() => { pregenerateInFlight = null; });
    return pregenerateInFlight;
  }

  /* ---------------- IPC ---------------- */
  function registerIpc(ipcMain, hooks) {
    const h = hooks || {};
    ipcMain.handle('mocha:voice-lab-status', () => status());
    // v5.5.22: Voice Lab volume slider. One config drives every voice
    // path; main's hook pushes it live to the pet renderer.
    ipcMain.handle('mocha:voice-lab-set-volume', (_e, payload) => {
      const v = Math.min(1, Math.max(0, Number(payload && payload.volume)));
      if (!Number.isFinite(v)) return { ok: false, error: 'bad volume' };
      setConfig({ voiceVolume: v });
      if (h.onVolumeChanged) h.onVolumeChanged(v);
      return { ok: true, volume: v, status: status() };
    });
    ipcMain.handle('mocha:voice-lab-probe', async () => {
      await probeXtts(true);
      if (h.onStatusChanged) h.onStatusChanged();
      return status();
    });
    ipcMain.handle('mocha:voice-lab-setup', async (_e, payload) => {
      const res = await setup({ force: !!(payload && payload.force) });
      if (h.onStatusChanged) h.onStatusChanged();
      return res;
    });
    ipcMain.handle('mocha:voice-lab-create-profile', (_e, payload) => {
      const res = createProfile(payload || {});
      if (res.ok && h.onStatusChanged) h.onStatusChanged();
      return res;
    });
    ipcMain.handle('mocha:voice-lab-set-active', (_e, payload) => {
      const res = setActiveProfile(payload && payload.id);
      if (res.ok) {
        send('mocha:voice-lab-config', { refreshStatus: true });
        if (h.onStatusChanged) h.onStatusChanged();
        // Warm the cache with the core bank via the pet renderer, which
        // owns the line banks (renderer/voice.js).
        if (res.activeProfileId) send('mocha:voice-lab-pregenerate', {});
      }
      return res;
    });
    ipcMain.handle('mocha:voice-lab-delete-profile', (_e, payload) => {
      const res = deleteProfile(payload && payload.id);
      if (res.ok) {
        send('mocha:voice-lab-config', { refreshStatus: true });
        if (h.onStatusChanged) h.onStatusChanged();
      }
      return res;
    });
    ipcMain.handle('mocha:voice-lab-speak', (_e, payload) =>
      synthesize(payload && payload.text, {
        profileId: payload && payload.profileId,
        waitMs: payload && typeof payload.waitMs === 'number'
          ? payload.waitMs : 1500,
      }));
    ipcMain.handle('mocha:voice-lab-pregenerate', (_e, payload) =>
      pregenerate(payload && payload.lines, payload && payload.profileId));
    // v5.5.19: "Pre-cache voice lines" (Voice Lab button). The full
    // line banks live in the pet renderer (renderer/voice.js), so this
    // fires the same relay used on profile activation — the pet
    // renderer answers with every bank (greetings included) and the
    // pregenerate above does the caching. Progress is tracked in
    // status().pregenerateProgress, which the Voice Lab polls.
    ipcMain.handle('mocha:voice-lab-pregenerate-all', async () => {
      const st = status();
      if (!st.ready) {
        return { ok: false,
          error: 'Needs XTTS set up and a consented profile active first' };
      }
      if (pregenerateInFlight) return { ok: true, alreadyRunning: true };
      labLog('pregenerate: full pre-cache requested from Voice Lab');
      send('mocha:voice-lab-pregenerate', {});
      return { ok: true, started: true };
    });
    ipcMain.handle('mocha:voice-lab-open', () => {
      // Coffee's spec, literally: "just make it check the folder first
      // before installing." Opening the Voice Lab ALWAYS re-tests the
      // existing xtts python (import TTS + torch) before anything else —
      // pass = setup complete, no downloads, no bootstrap. A previous
      // failure is re-probed too (he may have fixed things by hand).
      if (!xttsInstalled()) {
        labLog('probe: Voice Lab opened — check-first probe');
        probeXtts(xttsProbe === false);
      }
      if (h.openWindow) h.openWindow();
      return { ok: true };
    });
  }

  function dispose() {
    if (worker && worker.proc) {
      try { worker.proc.stdin.end(); } catch (_) {}
      try { worker.proc.kill(); } catch (_) {}
    }
    worker = null;
  }

  // v5.5.16: probe EAGERLY at creation — the engine's real state must be
  // known within seconds of launch, not whenever some window happens to
  // poll status. (v5.5.13's bundle showed zero probe attempts because
  // the probe only started lazily and logged nothing.)
  if (platform === 'win32' && !xttsInstalled() && fs.existsSync(pythonExe)) {
    labLog('probe: eager startup probe scheduled');
    probeXtts();
  }

  return { status, setup, synthesize, pregenerate, warmUp, createProfile,
    setActiveProfile, deleteProfile, listProfiles, activeProfile,
    xttsInstalled, probeXtts, effectiveInstalled, adoptLegacyProfiles,
    setupLogTail, registerIpc, dispose,
    dirs: { labDir, profilesDir, xttsDir } };
}

module.exports = {
  createVoiceLab,
  MIN_REFERENCE_SEC,
  MAX_REFERENCE_SEC,
  _test: { speakable, slugifyProfileId, isSafeProfileId,
    validateProfileIntake, cacheKeyFor, isWavBuffer, parseSetupLine,
    BOOTSTRAP_MAX_PCT, BOOTSTRAP_STALL_MS },
};
