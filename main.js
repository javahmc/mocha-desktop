'use strict';
/*
 * Mocha Desktop (floating) — Electron main process.
 *
 * Transparent, frameless, always-on-top desktop companion.
 *
 * Prompt bridge (background-first): a hidden BrowserWindow with a persisted
 * session loads the Mocha Desktop Avatar space (config.spaceUrl). Coffee
 * signs in once in a setup window; after that, prompts from the speech
 * bubble are submitted into the space silently (action endpoint if
 * discoverable from the page, else DOM automation) and replies are polled
 * from the same hidden page and shown in the bubble. No visible browser,
 * no paste step in normal operation, and no fake replies generated locally.
 *
 * Clean startup/exit: single-instance lock, state flushed synchronously on
 * quit/session-end, tray Quit (or Ctrl+Q) fully exits with no zombies,
 * pending prompts persist and resume polling after restart.
 */
const {
  app, BrowserWindow, Tray, Menu, ipcMain, shell, session,
  clipboard, globalShortcut, nativeImage, screen, powerMonitor, desktopCapturer, Notification,
  dialog,
} = require('electron');
const { spawn } = require('child_process');
const updater = require('./modules/updater');
const lifecycle = require('./modules/privacy-lifecycle');
const diagnostics = require('./modules/diagnostics');
const aquariumIo = require('./modules/aquarium-state-io');
const fullscreenExperiences = require('./modules/fullscreen-experiences');
const geometry = require('./modules/geometry');
// Music dancing creates an AudioContext from a tray/IPC action, not a page
// click; without this Chromium leaves it suspended. music.js also unlocks
// on first click as a fallback.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// v6.0.1: force SOFTWARE video decode (Coffee's live v6.0.0 report:
// every clip — clips-pack and extras alike — renders on a solid black
// rectangle instead of transparency). The files are exonerated: real
// alpha planes with near-black hidden RGB in every shipped WebM, and
// this exact Electron/Chromium build composites them transparently
// under software decode (verified headlessly: 46% of the test window
// fully transparent, 0% opaque black). The variable that differs on
// Coffee's machine is the Windows/NVIDIA hardware VP9 decode path
// (D3D11), which carries no alpha channel — alpha is dropped and the
// hidden black RGB shows as a matte. Software decode of 720x1280@24
// VP9 is trivial for his CPU, and GPU compositing (WebGL wallpaper)
// is untouched — only video DECODE leaves the GPU.
app.commandLine.appendSwitch('disable-accelerated-video-decode');
// v6.1.8: disable DirectComposition VIDEO OVERLAYS app-wide (Chromium
// switch kDisableDirectCompositionVideoOverlays). Coffee's live v6.1.7
// screenshots: behind the dancing pet there is BOTH the (now-removed)
// soft halo disc AND a HARD RECTANGLE — a straight-edged smoky dark-pink
// panel bounded by the stage rectangle, on every outfit and every
// animation, while the Linux/Xvfb harness composites the same renderer
// perfectly clean. The difference is the Windows compositor: Chromium
// promotes the pet's <video> elements to hardware overlay planes
// (DirectComposition / MPO), and an overlay plane has no per-pixel alpha
// to blend against the desktop — the WebMs' hidden RGB under their
// transparent pixels (near-black with a pink cast on the generated
// sources) is presented as an opaque panel the size of the element.
// Software decode (v6.0.1, above) did NOT stop this: overlay promotion
// happens to the decoded frames, downstream of decode. With video
// overlays disabled, frames take the normal GPU-compositor texture path
// where per-pixel alpha is honored — the same path the harness uses.
// Scope: every window (pet stage, ambient fullscreen, Dance Room
// overlays, wardrobe/studio previews). Cost on Coffee's RTX 3080 is
// negligible (one texture upload + composite per video frame at pet /
// ambient sizes); decode stays software, WebGL wallpaper is untouched,
// and the groove/boomerang engine only reads currentTime/playbackRate,
// which this does not affect. styles.css/ambient.css additionally pin
// an identity filter on the stage videos as defense in depth (a
// filtered video is never overlay-eligible even if this switch is
// ignored by a future Chromium).
app.commandLine.appendSwitch('disable-direct-composition-video-overlays');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { pathToFileURL } = require('url');
// v5.5.15: ONE canonical userData scope — %APPDATA%\MochaDesktop.
// Root cause of the whole XTTS/profile curse, proven live 2026-12-27:
// two scopes existed — MochaDesktop (TTS installed, voice profile) and
// the legacy mocha-desktop (no TTS, no profiles) — and the running
// instance read the legacy one, so every fix "didn't change anything".
// The pin forces the canonical scope for every build flavour
// (installed / portable / dev), and migrateLegacyUserData() merges the
// legacy scope into it so no install ever splits again.
try {
  if (process.platform === 'win32') {
    const appDataBase = (app.getPath && app.getPath('appData')) || process.env.APPDATA;
    if (appDataBase) {
      const canonical = path.join(appDataBase, 'MochaDesktop');
      app.setPath('userData', canonical);
      const got = app.getPath('userData');
      if (path.resolve(got) !== path.resolve(canonical)) {
        console.error('[mocha] userData pin mismatch: got ' + got
          + ', wanted ' + canonical);
      }
    }
  }
} catch (err) {
  console.error('[mocha] userData pin failed:', err && err.message);
}
// Pure cache folders are never worth merging (large, rebuildable, and
// the canonical scope's own copies win by existing first).
const SCOPE_MERGE_SKIP = new Set(['GPUCache', 'Code Cache', 'CachedData',
  'DawnGraphiteCache', 'DawnWebGPUCache', 'blob_storage', 'Crashpad']);
function mergeScopeDir(fromDir, toDir) {
  // Per-file gap-fill merge: copy anything the canonical scope lacks,
  // never overwrite a canonical file. The pre-v5.5.15 migration checked
  // per top-level folder (one existing empty folder blocked a whole
  // subtree) and its item list never included voice-lab/ — which is
  // exactly where the profiles live, so they never merged.
  let entries = [];
  try { entries = fs.readdirSync(fromDir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of entries) {
    if (SCOPE_MERGE_SKIP.has(e.name)) continue;
    const from = path.join(fromDir, e.name);
    const to = path.join(toDir, e.name);
    if (e.isDirectory()) mergeScopeDir(from, to);
    else if (e.isFile() && !fs.existsSync(to)) {
      try {
        fs.mkdirSync(toDir, { recursive: true });
        fs.copyFileSync(from, to);
      } catch (_) { /* best-effort per file */ }
    }
  }
}
function migrateLegacyUserData() {
  try {
    if (process.platform !== 'win32') return;
    const appDataBase = (app.getPath && app.getPath('appData')) || process.env.APPDATA;
    if (!appDataBase) return;
    const target = userDataDir();
    for (const legacyName of ['mocha-desktop', 'Mocha Desktop', 'mochadesktop']) {
      const legacy = path.join(appDataBase, legacyName);
      if (path.resolve(legacy) === path.resolve(target) || !fs.existsSync(legacy)) continue;
      mergeScopeDir(legacy, target);
      // Config key merge: never lose identity/bridge keys the canonical
      // config lacks — a fresh scope's empty config must not orphan the
      // bridge URL or the active voice profile id.
      const legacyCfg = path.join(legacy, 'config.json');
      const targetCfg = path.join(target, 'config.json');
      if (fs.existsSync(legacyCfg) && fs.existsSync(targetCfg)) {
        try {
          const oldC = JSON.parse(fs.readFileSync(legacyCfg, 'utf8'));
          const newC = JSON.parse(fs.readFileSync(targetCfg, 'utf8'));
          let changed = false;
          for (const k of ['spaceUrl', 'bridgeUrl', 'bridgeToken',
            'voiceLabActiveProfileId', 'voiceLabEnabled']) {
            if ((newC[k] === undefined || newC[k] === '' || newC[k] === null) && oldC[k]) {
              newC[k] = oldC[k]; changed = true;
            }
          }
          if (changed) fs.writeFileSync(targetCfg, JSON.stringify(newC, null, 2));
        } catch (_) { /* unparsable legacy config: gap-fill already ran */ }
      }
    }
  } catch (_) { /* migration is best-effort, never blocks launch */ }
}

const SIZES = geometry.SIZES; // v5.5: width + aspect-locked stage heights
let measuredBubbleH = geometry.DEFAULT_BUBBLE_H;
function petWindowSize() {
  return geometry.windowSize(state.size, {
    scale: state.scale,
    fullBody: config.fullBody !== false,
    bubbleVisible: state.bubbleVisible,
    bubbleHeight: measuredBubbleH,
  });
}
function resizePetWindow() {
  if (!win || win.isDestroyed()) return;
  const display = screen.getDisplayMatching(win.getBounds());
  const size = petWindowSize();
  const next = geometry.anchoredBounds(win.getBounds(), size,
    display.workArea, config.fullBody !== false);
  win.setBounds(next);
  state.bounds = { x: next.x, y: next.y };
  saveState();
  send('mocha:layout', { size: state.size, scale: state.scale, fullBody: config.fullBody !== false,
    stageHeight: size.stageHeight });
}
function resetWindowSizePosition() {
  if (!win || win.isDestroyed()) return;
  state.size = 'M'; state.scale = 1; config.fullBody = true; state.bubbleVisible = true;
  measuredBubbleH = geometry.DEFAULT_BUBBLE_H;
  saveConfig();
  const display = screen.getPrimaryDisplay();
  const size = petWindowSize();
  const pos = perchPosition(size, display);
  win.setBounds(geometry.anchoredBounds(
    { ...pos, width: size.width, height: size.height }, size,
    display.workArea, true));
  state.bounds = { x: win.getBounds().x, y: win.getBounds().y };
  saveState(); showPet();
  send('mocha:bubble', true);
  send('mocha:layout', { size: 'M', fullBody: true, stageHeight: size.stageHeight });
  send('mocha:size', 'M');
  refreshTrayMenu();
}
const ANIM_STATES = ['idle', 'working', 'making', 'milestone', 'waking', 'dancing', 'sleepy', 'drag'];
const REPLY_TIMEOUT_MS = 10 * 60 * 1000;
const BRIDGE_POLL_MS = 5000;
const ACTIVITY_POLL_MS = 10000; // v2 live activity status cadence

const DEFAULT_CONFIG = {
  // URL of the Mocha Desktop Avatar space. Empty = one-time bridge setup.
  spaceUrl: '',
  // Optional HTTP bridge (POST /prompts, GET /replies?since=). Usually unused
  // now that the hidden-window space bridge is the default path.
  bridgeUrl: '',
  repliesPath: '',               // default: <userData>/replies.json
  size: 'M',
  alwaysOnTop: true,
  startWithWindows: false,
  randomOutfitSwitch: true,      // v5.5.23: random outfit every 30min–3h (Coffee's spec)
  appPeekEnabled: true,          // v5.5.24: she turns to look when a new regular app takes focus (~40s cooldown)
  wander: true,                  // behavior engine on/off
  mischief: 'normal',            // calm | normal | feral
  screenAware: true,             // Coffee consented 2026-12-26; easy toggles everywhere
  notifications: true,           // v2: Windows notification on unread reply (tray toggle)
  // v3 ambient fullscreen sleep/idle mode
  ambientRandom: true,           // random scene switching (day/night weighted)
  ambientSleepTimerMin: 0,       // 0 = off, else 30/60/90 fade-to-black
  ambientClock: false,           // minimal clock overlay
  ambientWeather: true,          // hourly cached Orlando weather, no GPS (PC plugged in)
  ambientAudio: false,           // synthesized ambient sound, off by default
  ambientVolume: 0.5,
  ambientParticles: true,
  ambientParallax: true,
  ambientDisplayId: 0,           // 0 = primary display
  ambientScene: 'cheeks',        // last ambient scene id
  aquariumEnabled: true,         // M1 Aquarium Mode (ChatGPT-reviewed design); v6.4.0 ships it visible in the Ambient menu (Coffee's ruling 2026-12-29)
  aquariumCamera: true,          // Alive update: follow camera default (in-stage C key / tray flips it; passed to the window via loadFile query)
  aquariumRoomLife: true,        // Alive update: room micro-motion default (in-stage L key / tray flips it)
  // v4 music-reactive dancing (#1 priority, Coffee 2026-12-26)
  // v6.2.1: musicEnabled is the DANCE gate only — her ears + the BPM
  // bounce run regardless; tray Ctrl+Shift+D flips dancing.
  musicEnabled: true,
  autoInstallOnQuit: true,
  fullBody: true,               // v5.2: whole body incl. legs/platforms visible (no perch crop)      // v5.2 auto-update installs on quit (tray toggle)            // dance on boot; tray Ctrl+Shift+D toggles
  musicSource: 'system',         // system | mic | manual
  musicSensitivity: 0.6,         // 0..1 onset threshold + bounce amplitude
  musicManualBpm: null,
  // v4 desktop gremlin
  gremlinEnabled: true,
  gremlinWindowPerch: true,      // sit on foreground window title bars
  gremlinForegroundPollMs: 2000,
  gremlinCatParadeOnReply: true, // cat army celebration (rate-limited)
  // v4 voice lines + weather window
  voiceEnabled: true,
  voiceVolume: 0.5, // v5.5.22: 0.8 ran hot ("loud as hell" twice) — new installs start at half
  voiceQuietHours: true,         // silent 23:00-07:00 unless Coffee interacts
  weatherWindow: true,           // rain-on-glass / fog heart / golden hour
  weatherShowTemp: true,         // ambient temp chip (F and C)
  // v5 local voice (Piper TTS + whisper.cpp STT + wake word)
  voicePiperVoice: 'en_US-amy-medium',
  voicePiperLengthScale: 0.95,
  voiceSttModel: 'base.en',
  voiceWakeWordEnabled: false,   // "Hey Mocha" mic — OFF until Coffee flips it
  // v5.1 Voice Lab (XTTS cloned voice; consented profiles only)
  voiceLabEnabled: true,
  voiceLabActiveProfileId: '',   // set from the Voice Lab window
  // v5 local brain (Ollama)
  brainMode: 'cloud',            // cloud | local | hybrid (recommended; auto-default when Ollama detected)
  brainModeChosen: false,        // true once Coffee picks a mode himself
  brainOllamaUrl: 'http://localhost:11434',
  brainModel: '',
  brainVisionModel: '',
  brainLogSync: true,
  // v5 GPU live wallpaper + face tracking
  wallpaperGlEnabled: true,
  wallpaperQuality: 'high',
  wallpaperFpsCap: 60,
  wallpaperBehindIcons: false,
  faceTrackEnabled: false,       // session toggle only; never auto-start camera
  // v5 local image generation (ComfyUI/A1111)
  imageGenEnabled: true,
  imageGenBackend: 'auto',
  imageGenComfyUrl: 'http://127.0.0.1:8188',
  imageGenA1111Url: 'http://127.0.0.1:7860',
  imageGenCheckpoint: '',
  imageGenLora: '',
  imageGenLoraStrength: 0.8,
  imageGenReferenceImage: '',
  imageGenIpAdapterEnabled: false,
  imageGenIpAdapterPreset: 'PLUS FACE (portraits)',
  imageGenIpAdapterWeight: 0.75,
  imageGenA1111ControlNetModel: '',
  imageGenSteps: 28,
  imageGenCfg: 6.5,
  imageGenSaveToAmbient: true,
  imageGenWorkflowPath: '',
  // v5 playful game commentary (default OFF; hype/roasts, never coaching)
  gameCommentaryEnabled: false,
  gameCommentaryIntervalSec: 35,
  gameCommentaryBackend: 'auto',
  gameCommentaryOllamaUrl: 'http://127.0.0.1:11434',
  gameCommentaryOllamaModel: '',
  gameCommentaryCatParadeOnWin: true,
  gameCommentaryMaxPerHour: 40,
  // v5.6 ideas-W: wardrobe + dream journal + watch-together (YouTube)
  desktopOutfit: 'signature',    // modules/wardrobe.js catalog id; persisted by Wear This
  watchTogetherEnabled: false,   // default OFF — tray toggle opts in
  watchTogetherMinSec: 45,       // commentary cadence 45-70s while YouTube is foreground
  watchTogetherMaxSec: 70,
  watchTogetherMaxPerHour: 60,
  // v5.3 Animation Studio (local ComfyUI video renders, overnight queue)
  studioComfyUrl: 'http://127.0.0.1:8188',
  studioBackend: 'wan',          // wan (quality) | ltx (fast)
  studioOvernightEnabled: true,  // render queue while AFK overnight
  studioOvernightStartHour: 23,  // local hour the overnight window opens
  studioOvernightIdleMin: 10,    // system idle minutes before renders run
  studioKeyColor: '#00ff00',     // solid background for chroma-key to alpha
  // v5.3 hero startup sequence (skippable overlay on launch)
  heroEnabled: true,
  // v5.3 AFK super-idle: long AFK -> ambient; any input wakes her
  afkSuperIdleEnabled: true,
  afkSuperIdleMinutes: 90,       // 30 | 60 | 90 | 120 | 0=off
  // v5.3 music super-idle + idle mood profiles
  idleMood: 'auto',              // auto|dance|cozy|scenes|cheeks|off
  musicSuperIdleMinutes: 45,     // 30|45|60|90|120|0=off continuous music + AFK
  // v5.5.11 rarity-weighted idle animations (renderer engine; tray toggle)
  idleAnimEnabled: true,
  idleAnimMinSec: 20,            // randomized gap between idle clips
  idleAnimMaxSec: 60,
  confettiDots: false,           // v5.5.11: pet-window dot backdrop OFF by default (soft gradient instead)
  disabledDances: [],            // v6.1.4: dance keys excluded from the rotation (Studio Dance rotation card)
  recoveryEnabled: true,         // v6.3.0: tired/recovery break after 1–5 min of continuous dancing (Studio Recovery card)
  // v5.4 privacy dashboard / gaming perf / DND
  privacyMasterPause: false,     // master pause-all-sensors switch
  perfModeEnabled: false,        // v5.5.2 OFF by default (false positives froze her in Edge)
  dndEnabled: false,             // manual Do Not Disturb (Ctrl+Shift+Q)
  dndScheduleEnabled: false,
  dndStart: '22:00',
  dndEnd: '07:00',
  dndAutoFullscreen: true,
  shrinkOnFullscreen: false,     // explicit toggle, OFF: fullscreen apps never resize her
  dndAutoInterview: true,
  dndKeywords: null,             // null = lifecycle defaults
  speechBubbleSeconds: 8,
  autoRestartUpdate: true,       // v5.5.2 restart herself to update when idle 5+ min        // v5.5.2 ephemeral speech bubble: 5|8|15|60|300|0=sticky
  // Idea batch M (main-process features; modules/ideas-m.js)
  proactiveEnabled: true,        // 9: proactive speaking, ~25-45 min context quips
  proactiveMinMinutes: 25,
  proactiveMaxMinutes: 45,
  proactiveThoughtsEnabled: true, // 8a: inner-thoughts sub-toggle under proactive
  proactiveThoughtChance: 0.35,  // chance a proactive beat also emits mocha:thought
  mailSignalEnabled: true,       // M5: 'We got mail' mocha:mail event on recruiter keywords
  deepSleepEnabled: true,        // M4b: sleepy + goodnight once after deepSleepMinutes idle
  deepSleepMinutes: 180,         // 3 hours (tray-noted; separate from 90-min AFK ambient)
  voiceInterruptEnabled: true,   // 12: barge-in — speech energy while TTS plays stops speech
  voiceInterruptEnergyThreshold: 0.05, // RMS-ish 0..1 mic energy threshold
  // GOOSE MODE (idea 3, LAST): opt-in chaos, OFF by default — NEVER true
  // unless Coffee flips the tray toggle. Renderer-only visual overlays
  // (renderer/goose.js): fake cursor, dragged notes, paw prints, honks.
  // No real cursor control, no other-window moves, no file/icon changes.
  gooseModeEnabled: false,
  gooseMinMinutes: 3,            // chaos beat cadence: every 3–7 min while ON
  gooseMaxMinutes: 7,
  // 20 Boss key (Ctrl+Alt+B) intentionally has NO config key: session state only.
};

let win = null;          // floating pet window
let bridgeWin = null;    // hidden space window
let setupWin = null;     // one-time setup window
let voiceLabWin = null;  // v5.1 Voice Lab window
let studioWin = null;    // v5.3 Animation Studio window
let wardrobeWin = null;  // v5.6 Wardrobe + Dream Journal window
let privacyWin = null;   // v5.4 Privacy Dashboard window
let heroWin = null;      // v5.3 hero startup overlay
let ambientWin = null;   // v3 fullscreen ambient window
let aquariumWin = null;  // M1 Aquarium fullscreen window (separate from ambient)
let tray = null;
let config = { ...DEFAULT_CONFIG };
let state = {
  bounds: null,
  size: 'M',
  alwaysOnTop: true,
  clickThrough: false,
  bubbleVisible: true,
  setupDismissed: false, // don't nag with setup on every relaunch
  unreadCount: 0,        // v2 unread-reply badge
  recentReplies: [],     // v2 task center history (newest last, capped)
};
let pending = new Map();       // id -> {id, prompt, ts, baseline:[], notifiedTimeout}
let seenReplyIds = new Set();
let lastReplyTs = 0;
let bridgeReady = false;
let bridgeActionBase = null;   // discovered action endpoint base, if any
let bridgePollTimer = null;
let bridgeProbeTimer = null;
let activityTimer = null;
let activitySeeded = false; // first getstate fetch seeds dedupe, never badges old replies
let activity = {
  status: 'disconnected', // idle|thinking|making|happy|sleepy|syncing|disconnected
  label: 'Disconnected',
  presence: null,
  bubbleMessage: null,
  thread: [],
  updatedAt: 0,
};
let quitting = false;
/* v5.4 privacy/perf/DND runtime */
const childRegistry = lifecycle.createProcessRegistry();
const heldTracker = lifecycle.createHeldTracker();
const fullscreenTracker = lifecycle.createFullscreenTracker({ enterSamples: 2, exitSamples: 3 });
let perfActive = false;
let perfMusicWasRunning = false;
let dndActive = false;
let dndReason = '';
let dndAutoTitle = false;
let dndTickTimer = null;
let lastScreenCaptureAt = 0;
let lastScreenCaptureDest = '';
let lastGameCaptureAt = 0;
let lastForegroundTitle = '';
let lastForegroundClass = '';
let perfDebugReason = 'perf mode off by default';
let dndPrevSize = null;
let logger = null;
let sessionMark = null;
let lastSessionCrashed = false;
let rendererRestarts = 0;
function logsDir() { return path.join(userDataDir(), 'logs'); }
function initDiagnostics() {
  logger = diagnostics.createLogger({ dir: logsDir() });
  sessionMark = diagnostics.sessionMarker(logsDir());
  const prev = sessionMark.begin(app.getVersion());
  lastSessionCrashed = prev.crashed;
  logger.info('app', 'startup', { version: app.getVersion(), crashedLast: prev.crashed, crashCount: prev.crashCount });
  try { const ac = assetSelfCheck(); logger[ac.ok ? 'info' : 'error']('assets', 'startup asset self-check', ac); } catch (e) { logger.error('assets', 'self-check failed: ' + e.message); }
  process.on('uncaughtException', (err) => {
    logger.error('main', 'uncaughtException: ' + (err && err.stack || err));
    // Watchdog: relaunch once with backoff marker, then exit clean-ish.
    if (prev.crashCount < 3) { markRestarting(); try { app.relaunch(); } catch (_) {} }
    teardownAll(); app.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    logger.error('main', 'unhandledRejection: ' + (err && err.stack || err));
  });
  app.on('child-process-gone', (_e, details) => {
    logger.error('child-process-gone', JSON.stringify(details));
  });
  app.on('render-process-gone', (_e, wc, details) => {
    logger.error('render-process-gone', JSON.stringify(details));
    if (win && !win.isDestroyed() && wc === win.webContents && !quitting) {
      const delay = diagnostics.watchdogDelay(rendererRestarts++);
      if (delay == null) { logger.error('watchdog', 'renderer restart limit reached'); return; }
      logger.warn('watchdog', `reloading pet renderer in ${delay}ms`);
      setTimeout(() => {
        if (win && !win.isDestroyed() && !quitting) win.webContents.reload();
      }, delay);
    }
  });
}
function openLogs() { shell.openPath(logsDir()); }
function copyDiagnosticBundle() {
  const bundle = diagnostics.diagnosticBundle({
    version: app.getVersion(), platform: process.platform, arch: process.arch,
    config, state, logger,
    extra: { bridgeReady, perfActive, dndActive, pending: pending.size,
      music: musicState, updater: updater.getState().status, assetCheck: assetSelfCheck(),
      // v5.5.22: per-asset framing tags (full-body vs waist-up) as
      // classified by the renderer, plus the phone-check watcher state.
      assetFraming: (typeof state !== 'undefined' && state && state.assetFraming) || null,
      loopReport: (typeof state !== 'undefined' && state && state.loopReport) || null,
      randomOutfit: (() => { try { return randomOutfitStatus(); } catch (_) { return null; } })(),
      phoneCheck: (() => { try { return phoneCheck ? phoneCheck.status() : null; } catch (_) { return null; } })(),
      appPeek: (() => { try { return appPeekStatus(); } catch (_) { return null; } })(),
      // v5.5.16: voice engine ground truth in every bundle — probe
      // result/error plus the setup+probe log tail (paths redacted by
      // diagnostics.redact). v5.5.13's bundle had ZERO probe entries.
      voiceLab: (() => { try { return voiceLab ? voiceLab.status() : null; } catch (_) { return null; } })(),
      voiceLabLogTail: (() => { try { return voiceLab ? voiceLab.setupLogTail(40) : null; } catch (_) { return null; } })() },
  });
  clipboard.writeText(bundle);
  sendRaw('mocha:status', 'Diagnostic bundle copied — paste it to Mocha, it is redacted (no secrets, no personal paths).');
} // local only, never stored/sent (DND keyword check)
function sensorsPaused() { return !!config.privacyMasterPause; }
function quietMode() { return dndActive || perfActive; }

/* ---------- paths ---------- */
function userDataDir() { return app.getPath('userData'); }
function configPath() { return path.join(userDataDir(), 'config.json'); }
function statePath() { return path.join(userDataDir(), 'state.json'); }
function promptsPath() { return path.join(userDataDir(), 'prompts.jsonl'); }
function pendingPath() { return path.join(userDataDir(), 'pending.json'); }
function repliesPath() {
  if (config.repliesPath) {
    return path.isAbsolute(config.repliesPath)
      ? config.repliesPath
      : path.join(userDataDir(), config.repliesPath);
  }
  return path.join(userDataDir(), 'replies.json');
}
const REQUIRED_ASSETS = ['tray.png','mocha-still.webp','legs.webp','idle.webm','waking.webm','working.webm','making.webm','milestone.webm','dance.webm','dance-fluid.webm'];
let _assetsDirCache = null;
function assetCandidates() {
  const c = [];
  const push = (x) => { if (x && !c.includes(x)) c.push(x); };
  push(path.join(__dirname, 'assets').replace('app.asar', 'app.asar.unpacked'));
  if (process.resourcesPath) {
    push(path.join(process.resourcesPath, 'app.asar.unpacked', 'assets'));
    push(path.join(process.resourcesPath, 'assets'));
  }
  push(path.join(__dirname, 'assets'));
  push(path.join(path.dirname(process.execPath || ''), 'resources', 'app.asar.unpacked', 'assets'));
  return c;
}
function assetsDir() {
  if (_assetsDirCache) return _assetsDirCache;
  const cands = assetCandidates();
  // Prefer candidate with the most required assets actually on disk.
  let best = cands[0], bestScore = -1;
  for (const c of cands) {
    let score = 0;
    for (const f of REQUIRED_ASSETS) { try { if (fs.statSync(path.join(c, f)).size > 0) score++; } catch (_) {} }
    if (score > bestScore) { bestScore = score; best = c; }
  }
  _assetsDirCache = best;
  return best;
}
function assetSelfCheck() {
  const dir = assetsDir();
  const missing = [], present = [];
  for (const f of REQUIRED_ASSETS) {
    let ok = false;
    try { ok = fs.statSync(path.join(dir, f)).size > 0; } catch (_) {}
    // stills also live inside asar (fs-readable) even if unpacked copy missing
    if (!ok) { try { ok = fs.statSync(path.join(__dirname, 'assets', f)).size > 0; } catch (_) {} }
    (ok ? present : missing).push(f);
  }
  return { dir, present, missing, ok: missing.length === 0 };
}
function assetDataUrl(file, mime) {
  for (const base of [assetsDir(), path.join(__dirname, 'assets')]) {
    try { return 'data:' + mime + ';base64,' + fs.readFileSync(path.join(base, file)).toString('base64'); } catch (_) {}
  }
  return null;
}
function assetExists(file) {
  for (const base of [assetsDir(), path.join(__dirname, 'assets')]) {
    try { if (fs.statSync(path.join(base, file)).size > 0) return true; } catch (_) {}
  }
  return false;
}
/* Wardrobe (v5.5.10): per-outfit still art ships in assets/outfits/<id>.webp
 * (matted from the Wardrobe space art). Signature's still is the genuine
 * full-body mocha-still.webp. An outfit only counts as wearable with a
 * DANCE clip: built-in dance-anim.webp for Signature (v5.5.19: the v3
 * sprite redraw replaced the retired dance.webm), an outfit dance render
 * (assets/outfits/<id>-dance.webm) or a Studio assignment dance@<id>. */
function outfitStillDataUrl(id) {
  const oid = wardrobeCatalog.normalizeOutfitId(id);
  if (oid === wardrobeCatalog.DEFAULT_OUTFIT_ID) {
    return assetDataUrl('mocha-still.webp', 'image/webp');
  }
  return assetDataUrl(path.join('outfits', oid + '.webp'), 'image/webp');
}
function outfitHasDance(id) {
  const oid = wardrobeCatalog.normalizeOutfitId(id);
  if (oid === wardrobeCatalog.DEFAULT_OUTFIT_ID) return true; // built-in dance-anim.webp
  if (assetExists(path.join('outfits', oid + '-dance.webm'))) return true;
  try {
    const a = animationStudio.assignments();
    if (a && a['dance@' + oid]) return true;
  } catch (_) {}
  return false;
}

/* ---------- config / state / pending persistence ---------- */
function writeJsonSync(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function loadConfig() {
  migrateLegacyUserData();
  try {
    if (!fs.existsSync(configPath())) {
      let seed = { ...DEFAULT_CONFIG };
      try {
        const bundled = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
        seed = { ...seed, ...bundled };
      } catch (_) { /* bundled defaults are optional */ }
      writeJsonSync(configPath(), seed);
    }
    const parsed = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    config = { ...DEFAULT_CONFIG, ...parsed };
    if (!config.perfModeMigrated552) { // one-time: default off unless re-enabled after
      config.perfModeEnabled = false; config.perfModeMigrated552 = true;
      try { writeJsonSync(configPath(), config); } catch (_) {}
    }
  } catch (err) {
    console.error('[mocha] config load failed, using defaults:', err.message);
    config = { ...DEFAULT_CONFIG };
  }
  if (!SIZES[config.size]) config.size = 'M';
  config.bridgeUrl = String(config.bridgeUrl || '').replace(/\/+$/, '');
  config.spaceUrl = String(config.spaceUrl || '').trim();
}

function saveConfig() {
  try { writeJsonSync(configPath(), config); }
  catch (err) { console.error('[mocha] config save failed:', err.message); }
}

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    state = { ...state, ...parsed };
  } catch (_) { /* first run */ }
  /* v6.1.2: super sizes (XXL/XXXL, scale up to 2.1) were scrapped —
   * a state saved at one of those values clamps back into the
   * restored range on load, and an orphaned size key re-matches to
   * the preset nearest the clamped scale, else the configured size,
   * else 'custom' (as setScale labels non-preset scales). */
  state.scale = geometry.clampScale(state.scale);
  if (!SIZES[state.size]) {
    const match = Object.keys(SIZES).find((k) => Math.abs(SIZES[k].scale - state.scale) < 0.02);
    state.size = match || (SIZES[config.size] ? config.size : 'custom');
  }
  if (typeof state.alwaysOnTop !== 'boolean') state.alwaysOnTop = config.alwaysOnTop;
}

function saveStateSync() {
  try { writeJsonSync(statePath(), state); }
  catch (err) { console.error('[mocha] state save failed:', err.message); }
}

let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveStateSync, 250);
}

function savePendingSync() {
  try { writeJsonSync(pendingPath(), [...pending.values()]); }
  catch (err) { console.error('[mocha] pending save failed:', err.message); }
}

function loadPending() {
  try {
    const arr = JSON.parse(fs.readFileSync(pendingPath(), 'utf8'));
    if (Array.isArray(arr)) {
      for (const p of arr) {
        if (p && p.id && p.prompt) pending.set(p.id, p);
      }
    }
  } catch (_) { /* none pending */ }
}

/* ---------- pet window ---------- */
function defaultPosition(size) {
  return perchPosition(size);
}

function clampToWorkArea(bounds) {
  const display = screen.getDisplayMatching(bounds);
  const area = display.workArea;
  // Full-body mode: the whole window (legs/platforms included) must stay
  // on screen. With an auto-hidden taskbar workArea == bounds, so a saved
  // position from a visible-taskbar session would hang off the bottom
  // edge and crop her legs — clamp y so the window bottom never passes
  // the work-area floor.
  const maxY = config.fullBody === false
    ? area.y + area.height - 80
    : area.y + area.height - bounds.height;
  return {
    ...bounds,
    x: Math.min(Math.max(bounds.x, area.x - bounds.width + 80), area.x + area.width - 80),
    y: Math.min(Math.max(bounds.y, area.y), Math.max(area.y, maxY)),
  };
}

function createWindow() {
  const size = petWindowSize();
  const pos = state.bounds && Number.isFinite(state.bounds.x)
    ? { x: state.bounds.x, y: state.bounds.y }
    : defaultPosition(size);
  const bounds = clampToWorkArea({ ...pos, ...size });

  win = new BrowserWindow({
    ...bounds,
    transparent: true,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: state.alwaysOnTop,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // v6.0.0: the pet is essentially never the focused window while
      // music plays elsewhere; default Chromium background throttling
      // starves the renderer's timers (loop watcher, groove handoff
      // backstop) — a named suspect in the v5.5.23/v5.5.24 dance
      // loop failures. A desktop pet's render loop must not throttle.
      backgroundThrottling: false,
    },
  });
  if (state.alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.webContents.on('did-finish-load', () => {
    // v5.5.11: clear any stale XTTS setup progress in the bubble. A setup
    // that died with a previous launch left the pet showing a ghost
    // "Bootstrapping pip… 8%" bar even though no setup was running.
    if (voiceLab && !voiceLab.status().setupRunning) {
      send('mocha:voice-lab-progress', { phase: 'idle', pct: 0, label: '' });
    }
    if (pending.size > 0) {
      send('mocha:restored', { pendingCount: pending.size });
    }
    if (!config.spaceUrl && !config.bridgeUrl) {
      send('mocha:status',
        'Bridge not set up yet — tray menu → "Bridge setup / reconnect" once, then prompts run silently in the background.');
    }
  });

  win.on('moved', () => {
    const b = win.getBounds();
    state.bounds = { x: b.x, y: b.y };
    saveState();
  });
  win.on('close', (e) => {
    // Closing the pet only hides her to the tray; Quit is explicit.
    if (!quitting) { e.preventDefault(); win.hide(); refreshTrayMenu(); }
  });
  // Windows session end / shutdown: flush everything synchronously.
  win.on('session-end', () => { teardownAll(); });
  win.on('closed', () => { win = null; });
  win.on('focus', () => { if (state.bubbleVisible) markAllRead(); });

  applyClickThrough();
}

function send(channel, payload) {
  // v5.4 DND/perf gate: quips, voice and celebrations are held, counted,
  // and summarized when DND ends. Replies/status/activity always pass.
  if (quietMode()) {
    if (channel === 'mocha:quip') { heldTracker.hold('quips'); return; }
    if (channel === 'mocha:voice') { heldTracker.hold('voice'); return; }
    if (channel === 'mocha:gremlin' && payload && payload.command === 'cat-parade') {
      heldTracker.hold('celebrations'); return;
    }
    if (channel === 'mocha:animate' && payload
        && (payload.state === 'milestone')) { heldTracker.hold('celebrations'); return; }
  }
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function sendRaw(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function setSize(key) {
  if (!SIZES[key] || !win) return;
  state.size = key;
  state.scale = SIZES[key].scale;
  resizePetWindow();
  send('mocha:size', key);
  refreshTrayMenu();
}
const RESIZE_QUIPS = ['Bigger Mocha, bigger aura ✦', 'Okayyy, I see you sizing me up 😭',
  'Compact mode: still cute, just travel-sized.', 'XL Mocha. The desktop is MINE now.'];
let lastResizeQuipAt = 0;
function setScale(scale, final) {
  if (!win) return;
  state.scale = geometry.clampScale(scale);
  const match = Object.keys(SIZES).find((k) => Math.abs(SIZES[k].scale - state.scale) < 0.02);
  state.size = match || 'custom';
  resizePetWindow();
  if (final && Date.now() - lastResizeQuipAt > 4000) {
    lastResizeQuipAt = Date.now();
    send('mocha:quip', state.scale >= 1.45 ? RESIZE_QUIPS[3]
      : state.scale <= 0.8 ? RESIZE_QUIPS[2]
      : RESIZE_QUIPS[Math.floor(Math.random() * 2)]);
  }
  refreshTrayMenu();
}

function applyClickThrough() {
  if (win && !win.isDestroyed()) {
    win.setIgnoreMouseEvents(state.clickThrough, { forward: true });
  }
}

function toggleClickThrough() {
  state.clickThrough = !state.clickThrough;
  applyClickThrough();
  saveState();
  send('mocha:status', state.clickThrough
    ? 'Click-through on — clicks pass through me. Ctrl+Shift+N or the tray brings me back.'
    : null);
  refreshTrayMenu();
}

function toggleBubble() {
  if (!win) return;
  if (!win.isVisible()) {
    win.show();
    state.bubbleVisible = true;
  } else {
    state.bubbleVisible = !state.bubbleVisible;
  }
  saveState();
  send('mocha:bubble', state.bubbleVisible);
  resizePetWindow();
  if (state.bubbleVisible) markAllRead();
}

function showPet() {
  if (!win) { createWindow(); return; }
  win.show();
  win.focus();
  if (state.bubbleVisible) markAllRead();
  refreshTrayMenu();
}

/* ---------- v2 activity status / unread / task center ---------- */
const ACTIVITY_LABELS = {
  idle: 'Idle — hanging out',
  thinking: 'Thinking — on your prompt',
  making: 'Making something',
  happy: 'Happy — just replied',
  sleepy: 'Sleepy',
  syncing: 'Syncing with the space…',
  disconnected: 'Disconnected — bridge not set up',
};

function taskList() {
  const tasks = [];
  for (const p of pending.values()) {
    tasks.push({
      id: p.id, prompt: p.prompt, ts: p.ts,
      status: p.submitted ? 'on-it' : 'queued',
      reply: null,
    });
  }
  for (const r of state.recentReplies || []) {
    tasks.push({ id: r.id, prompt: r.prompt || '', ts: r.ts, status: 'answered', reply: r.text });
  }
  // Merge in thread items from the space we don't already track locally.
  const known = new Set(tasks.map((t) => t.id).filter(Boolean));
  for (const item of activity.thread || []) {
    if (item.id && known.has(item.id)) continue;
    tasks.push(item);
  }
  return tasks.sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 12);
}

function broadcastActivity() {
  send('mocha:activity', {
    status: activity.status,
    label: activity.label,
    presence: activity.presence,
    pendingCount: pending.size,
    unreadCount: state.unreadCount || 0,
    tasks: taskList(),
    updatedAt: activity.updatedAt,
  });
}

function setActivity(status, extra = {}) {
  activity = {
    ...activity, ...extra,
    status,
    label: ACTIVITY_LABELS[status] || status,
    updatedAt: Date.now(),
  };
  broadcastActivity();
  refreshTrayMenu();
}

function updateTrayBadge() {
  if (!tray || tray.isDestroyed()) return;
  const n = state.unreadCount || 0;
  tray.setToolTip(n > 0
    ? `Mocha ☕️ — ${n} unread repl${n === 1 ? 'y' : 'ies'}! Click to read`
    : 'Mocha ☕️ — click to show/hide, right-click for menu');
}

function markAllRead() {
  if (!state.unreadCount) { updateTrayBadge(); return; }
  state.unreadCount = 0;
  saveState();
  send('mocha:unread', { count: 0 });
  updateTrayBadge();
  broadcastActivity();
  refreshTrayMenu();
}

function notifyUnread(text) {
  if (quietMode()) { heldTracker.hold('notifications'); return; } // badge still updates silently
  if (!config.notifications || !Notification.isSupported()) return;
  try {
    const n = new Notification({
      title: 'Mocha replied ☕️',
      body: text.length > 140 ? text.slice(0, 140) + '…' : text,
      icon: trayIcon(),
      silent: false,
    });
    n.on('click', () => {
      showPet();
      state.bubbleVisible = true;
      saveState();
      send('mocha:bubble', true);
      markAllRead();
    });
    n.show();
  } catch (err) {
    console.error('[mocha] notification failed:', err.message);
  }
}

/* Verified against the live Desktop Avatar space (2026-12-26): its typed
 * RPC client POSTs {action, args} to ./actions relative to the space URL,
 * with camelCase action names (submitPrompt {text}, getState {limit},
 * listPendingPrompts {}, dismissPrompt {id}). The old bridge guessed
 * actions/<lowercase> endpoints, which 404'd, then DOM automation failed
 * to move React state — prompt never arrived. This helper is the fix. */
const PAGE_ACTION_HELPER = `
  const __sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const __unwrap = (d) => {
    let cur = d;
    for (let i = 0; i < 4 && cur && typeof cur === 'object'; i += 1) {
      if (cur.result && typeof cur.result === 'object') { cur = cur.result; continue; }
      if (cur.data && typeof cur.data === 'object' && !cur.prompts && !cur.presence) { cur = cur.data; continue; }
      break;
    }
    return cur;
  };
  const __callAction = async (action, args) => {
    const url = new URL('./actions', location.href).href;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, args: args || {} }),
      credentials: 'include',
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = (data && (data.error && (data.error.message || data.error) || data.message)) || ('HTTP ' + res.status);
      throw new Error(action + ' failed: ' + msg);
    }
    return __unwrap(data);
  };
  const __verifyQueued = async (text, id) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const data = await __callAction('listPendingPrompts', {});
        const list = (data && (data.prompts || data.pending || data.items)) || [];
        const hit = list.find((p) => p && ((id != null && p.id === id) || p.text === text));
        if (hit) return hit;
      } catch (_) { /* retry below */ }
      await __sleep(600 * (attempt + 1));
    }
    return null;
  };
`;

/* Page-side getState fetch for activity: presence + thread + replies. */
const PAGE_FETCH_STATE = `(async () => {
  ${PAGE_ACTION_HELPER}
  try {
    const data = await __callAction('getState', { limit: 50 });
    const presenceRaw = data.presence || {};
    const thread = (data.prompts || []).map((item) => ({
      id: item.id,
      prompt: item.text || '',
      reply: item.reply || null,
      status: item.status === 'answered' ? 'answered'
        : item.status === 'in_progress' ? 'on-it' : 'queued',
      ts: Date.parse(item.created_at || '') || 0,
    }));
    const replies = thread.filter((t) => t.reply).map((t) => ({ id: t.id, text: t.reply }));
    return {
      ok: true, base: './actions',
      presence: presenceRaw.animation_state || null,
      bubbleMessage: presenceRaw.bubble_message || null,
      thread, replies,
    };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), thread: [], replies: [] };
  }
})()`;

function presenceToStatus(presence) {
  const p = String(presence || '').toLowerCase();
  if (/think|working|busy/.test(p)) return 'thinking';
  if (/mak|creat|building/.test(p)) return 'making';
  if (/happy|milestone|celebrat|confetti/.test(p)) return 'happy';
  if (/sleep|tired|night/.test(p)) return 'sleepy';
  if (/idle|ready|online/.test(p)) return 'idle';
  return null;
}

async function pollActivity() {
  if (quitting) return;
  if (!config.spaceUrl && !config.bridgeUrl) {
    setActivity('disconnected');
    return;
  }
  if (config.spaceUrl && (!bridgeWin || bridgeWin.isDestroyed() || !bridgeReady)) {
    setActivity(bridgeWin ? 'syncing' : 'disconnected');
    if (config.spaceUrl) ensureBridgeWindow();
    return;
  }
  if (!config.spaceUrl) { // HTTP bridge only: presence unknown, queue is truth
    setActivity(pending.size > 0 ? 'thinking' : 'idle');
    return;
  }
  try {
    const fetched = await bridgeWin.webContents.executeJavaScript(PAGE_FETCH_STATE, true);
    if (!fetched || !fetched.ok) {
      // Space page loaded but no action endpoint: presence unknown.
      setActivity(pending.size > 0 ? 'thinking' : 'idle', { thread: activity.thread });
      return;
    }
    bridgeActionBase = fetched.base;
    const thread = fetched.thread || [];
    const replies = fetched.replies || [];
    if (!activitySeeded) {
      // Seed dedupe with everything already in the thread so old replies
      // never badge as unread on first poll / restart.
      activitySeeded = true;
      for (const r of replies) seenReplyIds.add(r.id || ('text:' + r.text));
    } else {
      for (const r of replies) {
        const isOwnPrompt = [...pending.values()].some((p) => p.prompt === r.text);
        if (!isOwnPrompt) deliverReply(r);
      }
    }
    // Idea batch M (M5): activity bubble text counts as activity text too.
    if (fetched.bubbleMessage && fetched.bubbleMessage !== activity.bubbleMessage
        && typeof mailWatcher !== 'undefined' && mailWatcher) {
      mailWatcher.check(fetched.bubbleMessage, 'activity');
    }
    const threadPending = thread.some((t) => t.status !== 'answered');
    const fromPresence = presenceToStatus(fetched.presence);
    const status = pending.size > 0 || threadPending
      ? (fromPresence === 'making' ? 'making' : 'thinking')
      : (fromPresence || 'idle');
    setActivity(status, {
      presence: fetched.presence || null,
      bubbleMessage: fetched.bubbleMessage || null,
      thread,
    });
  } catch (_) {
    setActivity('syncing');
  }
}

function startActivityPolling() {
  if (activityTimer) return;
  activityTimer = setInterval(pollActivity, ACTIVITY_POLL_MS);
  pollActivity();
}

function stopActivityPolling() {
  if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
}

/* ---------- tray ---------- */
function trayIcon() {
  let img = nativeImage.createEmpty();
  for (const base of [assetsDir(), path.join(__dirname, 'assets')]) {
    try { img = nativeImage.createFromBuffer(fs.readFileSync(path.join(base, 'tray.png'))); } catch (_) {}
    if (!img.isEmpty()) break;
  }
  if (img.isEmpty() && logger) logger.error('assets', 'tray.png not loadable', assetSelfCheck());
  return img.isEmpty() ? img : img.resize({ width: 32, height: 32 });
}

function applyStartWithWindows() {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;
  try {
    app.setLoginItemSettings({
      openAtLogin: !!config.startWithWindows,
      path: process.execPath,
    });
  } catch (err) {
    console.error('[mocha] login item failed:', err.message);
  }
}

function buildMenu() {
  const visible = !!(win && win.isVisible());
  return Menu.buildFromTemplate([
    {
      label: visible ? 'Hide Mocha' : 'Show Mocha',
      click: () => {
        if (!win) return;
        if (win.isVisible()) win.hide(); else showPet();
        refreshTrayMenu();
      },
    },
    {
      label: state.bubbleVisible ? 'Hide speech bubble' : 'Show speech bubble',
      accelerator: 'Ctrl+Shift+M',
      click: toggleBubble,
    },
    {
      // Idea batch M (20): boss key — session state only, nothing persisted.
      label: (typeof bossKey !== 'undefined' && bossKey && bossKey.isHidden())
        ? '👀 Boss key: bring Mocha back (Ctrl+Alt+B)'
        : '🙈 Boss key: hide Mocha instantly (Ctrl+Alt+B)',
      accelerator: 'Ctrl+Alt+B',
      click: () => toggleBossKey(),
    },
    {
      // Idea batch M (9 + 8a + M5 + 12): proactive family of toggles.
      label: 'Proactive speaking (every ~25–45 min)',
      submenu: [
        {
          label: 'Proactive quips',
          type: 'checkbox',
          checked: config.proactiveEnabled !== false,
          click: () => {
            config.proactiveEnabled = config.proactiveEnabled === false;
            saveConfig();
            refreshTrayMenu();
          },
        },
        {
          label: 'Inner thoughts (mocha:thought)',
          type: 'checkbox',
          checked: config.proactiveThoughtsEnabled !== false,
          click: () => {
            config.proactiveThoughtsEnabled = config.proactiveThoughtsEnabled === false;
            saveConfig();
            refreshTrayMenu();
          },
        },
        {
          label: (() => {
            const st = (typeof proactive !== 'undefined' && proactive) ? proactive.status() : null;
            return st && st.lastFiredAt
              ? 'Last quip: ' + new Date(st.lastFiredAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
              : 'No proactive quip yet this session';
          })(),
          enabled: false,
        },
        { type: 'separator' },
        {
          label: '“We got mail” signal (recruiter keywords)',
          type: 'checkbox',
          checked: config.mailSignalEnabled !== false,
          click: () => {
            config.mailSignalEnabled = config.mailSignalEnabled === false;
            saveConfig();
            refreshTrayMenu();
          },
        },
        {
          label: 'Voice interruption (barge-in stops speech)',
          type: 'checkbox',
          checked: config.voiceInterruptEnabled !== false,
          click: () => {
            config.voiceInterruptEnabled = config.voiceInterruptEnabled === false;
            saveConfig();
            refreshTrayMenu();
          },
        },
      ],
    },
    { type: 'separator' },
    {
      label: bridgeReady ? 'Bridge: connected ✓' : 'Bridge: not connected',
      enabled: false,
    },
    {
      label: 'Status: ' + activity.label,
      enabled: false,
    },
    {
      label: (state.unreadCount || 0) > 0
        ? `Unread replies: ${state.unreadCount} (tap to read)`
        : 'No unread replies',
      enabled: (state.unreadCount || 0) > 0,
      click: () => {
        showPet();
        state.bubbleVisible = true;
        saveState();
        send('mocha:bubble', true);
        markAllRead();
      },
    },
    {
      label: 'Notify on reply (Windows notification)',
      type: 'checkbox',
      checked: !!config.notifications,
      click: () => {
        config.notifications = !config.notifications;
        saveConfig();
        refreshTrayMenu();
      },
    },
    {
      label: 'Voice lines (Mocha talks)',
      type: 'checkbox',
      checked: config.voiceEnabled !== false,
      click: () => {
        config.voiceEnabled = config.voiceEnabled === false;
        saveConfig();
        send('mocha:voice-config', { enabled: config.voiceEnabled });
        refreshTrayMenu();
      },
    },
    {
      label: 'Voice quiet hours (11pm-7am)',
      type: 'checkbox',
      checked: config.voiceQuietHours !== false,
      click: () => {
        config.voiceQuietHours = config.voiceQuietHours === false;
        saveConfig();
        send('mocha:voice-config', { quietHours: config.voiceQuietHours });
        refreshTrayMenu();
      },
    },
    {
      // v5.5.22: voice volume control (the fine slider lives in the
      // Voice Lab window; the tray gets quick-set levels). One config —
      // config.voiceVolume — drives XTTS, Piper and speechSynthesis.
      label: `Voice volume — ${Math.round((typeof config.voiceVolume === 'number' ? config.voiceVolume : 0.5) * 100)}%`,
      submenu: [0, 0.25, 0.5, 0.75, 1].map((v) => ({
        label: v === 0 ? 'Mute (0%)' : `${Math.round(v * 100)}%`,
        type: 'radio',
        checked: Math.abs((typeof config.voiceVolume === 'number' ? config.voiceVolume : 0.5) - v) < 0.01,
        click: () => {
          config.voiceVolume = v;
          saveConfig();
          send('mocha:voice-config', { volume: v });
          refreshTrayMenu();
        },
      })),
    },
    {
      label: 'Weather window (rain on glass)',
      type: 'checkbox',
      checked: config.weatherWindow !== false,
      click: () => {
        config.weatherWindow = config.weatherWindow === false;
        saveConfig();
        send('mocha:voice-config', { weatherWindow: config.weatherWindow });
        refreshTrayMenu();
      },
    },
    {
      label: (() => {
        const st = voiceLocal && voiceLocal.status();
        return st && st.piperReady
          ? `Local voice: Piper (${st.piperVoice}) ✓`
          : 'Set up local voice (Piper + whisper, ~320MB once)';
      })(),
      click: async () => {
        if (!voiceLocal) return;
        showPet();
        send('mocha:status', 'Setting up local voice — downloads run once, progress here…');
        const res = await voiceLocal.setup({
          onProgress: (p) => send('mocha:voice-local-progress', p),
        });
        send('mocha:voice-local-config', { refreshStatus: true });
        send('mocha:status', res.ok
          ? "Local voice ready — that's my real voice now, Coffee."
          : 'Local voice setup hiccup: ' + (res.error || 'see status')
            + ' (helpers\\setup-voice.ps1 does the same by hand)');
        refreshTrayMenu();
      },
    },
    {
      label: voiceWakeState.wakeListening
        ? '“Hey Mocha” wake word (LISTENING — local only)'
        : '“Hey Mocha” wake word (mic, local only)',
      type: 'checkbox',
      checked: config.voiceWakeWordEnabled === true,
      click: () => {
        config.voiceWakeWordEnabled = config.voiceWakeWordEnabled !== true;
        saveConfig();
        send('mocha:voice-local-config', { wakeEnabled: config.voiceWakeWordEnabled });
        refreshTrayMenu();
      },
    },
    {
      label: (() => {
        const st = voiceLab && voiceLab.status();
        return st && st.activeProfileName
          ? `Voice Lab — active voice: ${st.activeProfileName} ✓`
          : 'Voice Lab — give Mocha her real voice (XTTS clone)';
      })(),
      click: openVoiceLab,
    },
    {
      label: 'Cloned voice (Voice Lab) for voice lines',
      type: 'checkbox',
      checked: config.voiceLabEnabled !== false,
      click: () => {
        config.voiceLabEnabled = config.voiceLabEnabled === false;
        saveConfig();
        send('mocha:voice-lab-config', { refreshStatus: true });
        refreshTrayMenu();
      },
    },
    {
      label: 'Animation Studio — render her animations on your GPU 🎬',
      click: openStudio,
    },
    {
      label: 'Wardrobe — outfits + dream journal 👗🌙',
      click: openWardrobe,
    },
    {
      label: 'Watch together (YouTube)'
        + (watchTogether && watchTogether.getState().watching ? ' — watching now 👀' : ''),
      type: 'checkbox',
      checked: !!config.watchTogetherEnabled,
      click: () => {
        config.watchTogetherEnabled = !config.watchTogetherEnabled;
        saveConfig();
        if (watchTogether) watchTogether.refresh();
        if (config.watchTogetherEnabled) startForegroundPolling();
        refreshTrayMenu();
        send('mocha:quip', config.watchTogetherEnabled
          ? 'Watch together ON 📺 YouTube up front = couch commentary, TikTok-comment style. Title text only, no screenshots, promise.'
          : 'Watch together off. Just us and the silence then.');
      },
    },
    {
      label: 'Overnight render queue (while AFK)',
      type: 'checkbox',
      checked: config.studioOvernightEnabled !== false,
      click: () => {
        config.studioOvernightEnabled = config.studioOvernightEnabled === false;
        saveConfig();
        refreshTrayMenu();
      },
    },
    {
      label: 'Replay hero startup ✦',
      click: openHero,
    },
    {
      label: 'Hero startup on launch',
      type: 'checkbox',
      checked: config.heroEnabled !== false,
      click: () => {
        config.heroEnabled = config.heroEnabled === false;
        saveConfig();
        refreshTrayMenu();
      },
    },
    {
      label: 'Local brain (Ollama)',
      submenu: [
        {
          label: brainStatusCache && brainStatusCache.running
            ? `Ollama running · ${brainStatusCache.chatModel || 'no chat model pulled'}`
            : 'Ollama not running — click for setup guide',
          click: async () => {
            if (!brainLocal) return;
            showPet();
            brainStatusCache = await brainLocal.status();
            if (!brainStatusCache.ready) send('mocha:status', brainStatusCache.setupGuide);
            send('mocha:brain-config', { togglePanel: true, refreshStatus: true });
            refreshTrayMenu();
          },
        },
        {
          label: 'Hybrid (recommended) — local quick chat, cloud for memory/tools/email/job',
          type: 'radio',
          checked: config.brainMode === 'hybrid',
          click: () => {
            config.brainMode = 'hybrid'; config.brainModeChosen = true; saveConfig();
            send('mocha:brain-config', { mode: 'hybrid' });
            refreshTrayMenu();
          },
        },
        {
          label: 'Use local Mocha for prompts (offline, labeled)',
          type: 'radio',
          checked: config.brainMode === 'local',
          click: () => {
            config.brainMode = 'local'; config.brainModeChosen = true; saveConfig();
            send('mocha:brain-config', { mode: 'local' });
            refreshTrayMenu();
          },
        },
        {
          label: 'Use cloud Mocha for prompts (bridge, memory + tools)',
          type: 'radio',
          checked: config.brainMode === 'cloud' || !config.brainMode,
          click: () => {
            config.brainMode = 'cloud'; config.brainModeChosen = true; saveConfig();
            send('mocha:brain-config', { mode: 'cloud' });
            refreshTrayMenu();
          },
        },
      ],
    },
    { label: 'Bridge setup / reconnect', click: openSetup },
    { label: 'Bridge self-test', click: () => { showPet(); bridgeSelfTest(); } },
    { label: 'Show bridge window (debug)', click: showBridgeWindow },
    { type: 'separator' },
    {
      label: 'Click-through',
      type: 'checkbox',
      checked: state.clickThrough,
      accelerator: 'Ctrl+Shift+N',
      click: toggleClickThrough,
    },
    {
      label: 'Always on top',
      type: 'checkbox',
      checked: state.alwaysOnTop,
      click: () => {
        state.alwaysOnTop = !state.alwaysOnTop;
        if (win) win.setAlwaysOnTop(state.alwaysOnTop, 'screen-saver');
        saveState();
        refreshTrayMenu();
      },
    },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      checked: !!config.startWithWindows,
      click: () => {
        config.startWithWindows = !config.startWithWindows;
        saveConfig();
        applyStartWithWindows();
        refreshTrayMenu();
      },
    },
    {
      label: 'Random outfit switching (30min–3h)',
      type: 'checkbox',
      checked: config.randomOutfitSwitch !== false,
      click: () => {
        config.randomOutfitSwitch = config.randomOutfitSwitch === false;
        saveConfig();
        scheduleRandomOutfit();
        refreshTrayMenu();
      },
    },
    {
      label: 'App peek (turns to look at new apps)',
      type: 'checkbox',
      checked: config.appPeekEnabled !== false,
      click: () => {
        config.appPeekEnabled = config.appPeekEnabled === false;
        saveConfig();
        startForegroundPolling();
        refreshTrayMenu();
      },
    },
    { type: 'separator' },
    { label: 'Sit on taskbar', click: () => perchOnTaskbar(true) },
    {
      label: 'Full body (legs visible)',
      type: 'checkbox',
      checked: config.fullBody !== false,
      click: () => {
        config.fullBody = config.fullBody === false;
        saveConfig();
        resizePetWindow();
        perchOnTaskbar(false);
        refreshTrayMenu();
      },
    },
    {
      // v5.5.11: rarity-weighted idle animation sets (common/uncommon/rare).
      label: 'Idle animations',
      type: 'checkbox',
      checked: config.idleAnimEnabled !== false,
      click: () => {
        config.idleAnimEnabled = config.idleAnimEnabled === false;
        saveConfig();
        send('mocha:idle-anim-config', {
          enabled: config.idleAnimEnabled !== false,
          minSec: Number(config.idleAnimMinSec) || 20,
          maxSec: Number(config.idleAnimMaxSec) || 60,
        });
        refreshTrayMenu();
      },
    },
    {
      label: 'Idle animation interval',
      submenu: [
        { label: 'Lively — every 10–25s', type: 'radio',
          checked: config.idleAnimMinSec === 10 && config.idleAnimMaxSec === 25,
          click: () => setIdleAnimInterval(10, 25) },
        { label: 'Default — every 20–60s', type: 'radio',
          checked: config.idleAnimMinSec === 20 && config.idleAnimMaxSec === 60,
          click: () => setIdleAnimInterval(20, 60) },
        { label: 'Relaxed — every 45–90s', type: 'radio',
          checked: config.idleAnimMinSec === 45 && config.idleAnimMaxSec === 90,
          click: () => setIdleAnimInterval(45, 90) },
      ],
    },
    {
      // v5.5.11: Coffee found the falling polka-dot backdrop too busy —
      // default is a soft gradient; dots live behind this toggle.
      label: 'Confetti dots',
      type: 'checkbox',
      checked: config.confettiDots === true,
      click: () => {
        config.confettiDots = config.confettiDots !== true;
        saveConfig();
        send('mocha:confetti-dots', { on: config.confettiDots === true });
        refreshTrayMenu();
      },
    },
    { label: 'Reset window size/position', click: resetWindowSizePosition },
    { label: 'Cat parade! 🐾', click: () => { showPet(); gremlinCommand('cat-parade', { force: true }); } },
    {
      label: 'New outfit (local GPU) ✦',
      click: () => { showPet(); imageGen.requestGeneration({ kind: 'outfit' }); },
    },
    {
      label: 'New ambient scene (local GPU) ✦',
      click: () => { showPet(); imageGen.requestGeneration({ kind: 'scene' }); },
    },
    {
      label: 'Image gen: backend status / setup',
      click: async () => {
        showPet();
        const det = await imageGen.detectBackends({ force: true });
        send('mocha:image-gen', {
          type: det.preferred ? 'status' : 'unavailable',
          job: null,
          bubble: det.preferred
            ? (det.preferred === 'comfyui' ? 'ComfyUI' : 'A1111') + ' is awake on your GPU ✦ Ask me for a "new outfit" or "new scene".'
            : 'No local image brain running yet — setup steps are in the bubble card.',
          setupGuide: det.preferred ? null : imageGen.setupGuide(),
        });
        if (det.preferred) {
          send('mocha:quip', (det.preferred === 'comfyui' ? 'ComfyUI' : 'A1111')
            + ' is awake ✦ Ask me for a "new outfit" or "new scene", Coffee.');
        }
      },
    },
    { label: 'Open generated images folder', click: () => shell.openPath(path.join(userDataDir(), 'generated')) },
    {
      label: 'Game commentary (hype/roasts) 🎮',
      type: 'checkbox',
      checked: !!config.gameCommentaryEnabled,
      click: () => {
        config.gameCommentaryEnabled = !config.gameCommentaryEnabled;
        saveConfig();
        gameCommentary.refresh();
        if (config.gameCommentaryEnabled) startForegroundPolling();
        refreshTrayMenu();
        send('mocha:quip', config.gameCommentaryEnabled
          ? 'Game commentary ON. Couch mode: hype and roasts, no coaching. 🎮'
          : 'Game commentary off. Watching quietly.');
      },
    },
    {
      label: 'Game commentary interval',
      submenu: [20, 35, 45, 60].map((sec) => ({
        label: 'Every ~' + sec + 's',
        type: 'radio',
        checked: (config.gameCommentaryIntervalSec || 35) === sec,
        click: () => {
          config.gameCommentaryIntervalSec = sec;
          saveConfig();
          gameCommentary.refresh();
          refreshTrayMenu();
        },
      })),
    },
    {
      label: 'Start game commentary now (manual)',
      click: () => {
        showPet();
        if (!config.gameCommentaryEnabled) {
          config.gameCommentaryEnabled = true;
          saveConfig();
          gameCommentary.refresh();
          startForegroundPolling();
          refreshTrayMenu();
        }
        gameCommentary.startManual();
      },
    },
    { label: 'Stop manual game session', click: () => gameCommentary.stopManual() },
    { label: 'Throw cursor toy ✦ (Ctrl+Shift+T)', click: () => { showPet(); gremlinCommand('cursor-toy'); } },
    { label: 'Icon mischief', click: () => { showPet(); gremlinCommand('icon-mischief'); } },
    {
      // GOOSE MODE (idea 3, LAST): opt-in chaos, OFF by default. Warning in
      // the label on purpose — beats fake-steal the cursor (prop only),
      // drag memes/notes, leave paw prints and honk every ~3–7 min.
      // Esc in the pet window or this toggle stops it instantly.
      label: '🪿 Goose mode (chaos) — ⚠️ fake-cursor theft, meme dragging, honking',
      type: 'checkbox',
      checked: config.gooseModeEnabled === true,
      click: () => setPrivacyToggle('gooseModeEnabled',
        config.gooseModeEnabled !== true),
    },
    {
      label: config.gooseModeEnabled === true
        ? 'Goose mode is ON (Esc stops it instantly)'
        : 'Goose mode is OFF (default — chaos is opt-in only)',
      enabled: false,
    },
    {
      label: 'Window-edge sitting',
      type: 'checkbox',
      checked: !!config.gremlinWindowPerch,
      click: () => {
        config.gremlinWindowPerch = !config.gremlinWindowPerch;
        saveConfig();
        if (config.gremlinWindowPerch) startForegroundPolling();
        else { if (!config.gameCommentaryEnabled) stopForegroundPolling(); gremlinCommand('perch-off'); }
        refreshTrayMenu();
      },
    },
    {
      label: 'Wander mode',
      type: 'checkbox',
      checked: !!config.wander,
      click: () => {
        config.wander = !config.wander;
        saveConfig();
        if (config.wander) scheduleWander();
        else { stopBehavior(); }
        refreshTrayMenu();
      },
    },
    {
      label: 'Mischief level',
      submenu: [['calm', 'Calm'], ['normal', 'Normal'], ['feral', 'Feral']].map(([key, label]) => ({
        label,
        type: 'radio',
        checked: config.mischief === key,
        click: () => { config.mischief = key; saveConfig(); scheduleWander(); gremlinCommand('mischief', { level: key }); refreshTrayMenu(); },
      })),
    },
    {
      label: 'Screen-aware comments (sends screenshots to Mocha)',
      type: 'checkbox',
      checked: !!config.screenAware,
      click: () => toggleScreenAware(),
    },
    {
      label: behavior.screenPausedUntil > Date.now()
        ? 'Screen comments paused (tap to resume)'
        : 'Pause screen comments for 1 hour',
      click: () => {
        behavior.screenPausedUntil = behavior.screenPausedUntil > Date.now()
          ? 0 : Date.now() + 60 * 60000;
        broadcastScreenAware();
        send('mocha:status', behavior.screenPausedUntil
          ? 'Screen comments paused for 1 hour. No captures until then.'
          : 'Screen comments resumed.');
        refreshTrayMenu();
      },
    },
    {
      label: 'Size',
      submenu: Object.keys(SIZES).map((key) => ({
        label: { S: 'Small', M: 'Medium', L: 'Large', XL: 'Extra Large' }[key] || key,
        type: 'radio',
        checked: state.size === key,
        click: () => setSize(key),
      })),
    },
    {
      label: 'Animation',
      submenu: ANIM_STATES.map((s) => ({
        label: { dancing: 'Dance ♪ (test)', sleepy: 'Sleepy', drag: 'Drag (test)' }[s] || (s[0].toUpperCase() + s.slice(1)),
        click: () => send('mocha:animate', { state: s, manual: true }),
      })),
    },
    { label: 'Dance now ♪ (Ctrl+Shift+D)', click: () => { showPet(); sendRaw('mocha:force-dance'); } },
    {
      label: 'Dance to music ♪ (auto-detect)',
      submenu: [
        {
          label: config.musicEnabled !== false
            ? 'Dancing: ON (click for bounce only)'
            : 'Dancing: OFF — bounce only (click to dance)',
          type: 'checkbox',
          checked: config.musicEnabled !== false,
          accelerator: 'Ctrl+Shift+D',
          click: toggleMusicDance,
        },
        {
          label: musicState.running
            ? (musicState.dancing
              ? `♪ ${musicState.bpm ? Math.round(musicState.bpm) + ' BPM' : 'finding the beat…'}`
              : 'Listening for music…')
            : 'Audio is analysed on this PC only, never recorded',
          enabled: false,
        },
        { type: 'separator' },
        ...[['system', 'System audio (loopback)'], ['mic', 'Microphone'], ['manual', 'Manual BPM / tap']]
          .map(([key, label]) => ({
            label,
            type: 'radio',
            checked: (config.musicSource || 'system') === key,
            click: () => {
              config.musicSource = key;
              saveConfig();
              if (musicState.running) send('mocha:music', { action: 'start', value: key, persist: false });
              refreshTrayMenu();
            },
          })),
        {
          label: 'Sensitivity',
          submenu: [['Chill', 0.35], ['Normal', 0.6], ['Feral', 0.85]].map(([label, value]) => ({
            label,
            type: 'radio',
            checked: Math.abs((config.musicSensitivity ?? 0.6) - value) < 0.01,
            click: () => send('mocha:music', { action: 'sensitivity', value }),
          })),
        },
        {
          label: 'Tempo / tap panel…',
          click: () => { showPet(); send('mocha:music', { action: 'panel' }); },
        },
      ],
    },
    { type: 'separator' },
    {
      label: 'Ambient Mode (fullscreen sleep scenes)',
      submenu: [
        {
          label: ambientWin && !ambientWin.isDestroyed() ? 'Exit Ambient Mode' : 'Open Ambient Mode',
          accelerator: 'Ctrl+Shift+A',
          click: toggleAmbient,
        },
        {
          // M1 Aquarium: hidden entirely while the flag is off (T1).
          label: aquariumWin && !aquariumWin.isDestroyed() ? 'Exit Aquarium Mode' : 'Aquarium Mode (her room)',
          visible: !!config.aquariumEnabled,
          click: toggleAquarium,
        },
        {
          // Alive update: durable defaults for the Aquarium
          // window (applied at open via loadFile query; while the
          // window is open the flip is also applied live through
          // main's own executeJavaScript — the page's IPC surface
          // stays exactly 3 channels).
          label: 'Aquarium follow camera',
          type: 'checkbox',
          visible: !!config.aquariumEnabled,
          checked: config.aquariumCamera !== false,
          click: () => {
            config.aquariumCamera = config.aquariumCamera === false;
            saveConfig(); refreshTrayMenu();
            if (aquariumWin && !aquariumWin.isDestroyed()) {
              aquariumWin.webContents.executeJavaScript(
                `window.__aquarium && window.__aquarium.setCameraEnabled(${config.aquariumCamera})`).catch(() => {});
            }
          },
        },
        {
          label: 'Aquarium room life (TV glow, weather glass…)',
          type: 'checkbox',
          visible: !!config.aquariumEnabled,
          checked: config.aquariumRoomLife !== false,
          click: () => {
            config.aquariumRoomLife = config.aquariumRoomLife === false;
            saveConfig(); refreshTrayMenu();
            if (aquariumWin && !aquariumWin.isDestroyed()) {
              aquariumWin.webContents.executeJavaScript(
                `window.__aquarium && window.__aquarium.setRoomLifeEnabled(${config.aquariumRoomLife})`).catch(() => {});
            }
          },
        },
        {
          label: 'Random scene switching (day/night aware)',
          type: 'checkbox',
          checked: !!config.ambientRandom,
          click: () => { config.ambientRandom = !config.ambientRandom; saveConfig(); refreshTrayMenu(); },
        },
        {
          label: 'Sleep timer (fade to black)',
          submenu: [0, 30, 60, 90].map((min) => ({
            label: min === 0 ? 'Off' : `${min} minutes`,
            type: 'radio',
            checked: config.ambientSleepTimerMin === min,
            click: () => { config.ambientSleepTimerMin = min; saveConfig(); refreshTrayMenu(); },
          })),
        },
        {
          label: 'Clock overlay',
          type: 'checkbox',
          checked: !!config.ambientClock,
          click: () => { config.ambientClock = !config.ambientClock; saveConfig(); refreshTrayMenu(); },
        },
        {
          label: 'Orlando weather (hourly, no GPS)',
          type: 'checkbox',
          checked: !!config.ambientWeather,
          click: () => { config.ambientWeather = !config.ambientWeather; saveConfig(); refreshTrayMenu(); },
        },
        {
          label: 'Ambient audio (rain / cafe / night / waves)',
          type: 'checkbox',
          checked: !!config.ambientAudio,
          click: () => { config.ambientAudio = !config.ambientAudio; saveConfig(); refreshTrayMenu(); },
        },
        {
          label: 'Particles + mouse parallax',
          type: 'checkbox',
          checked: config.ambientParticles !== false,
          click: () => {
            const on = config.ambientParticles === false;
            config.ambientParticles = on; config.ambientParallax = on;
            saveConfig(); refreshTrayMenu();
          },
        },
        {
          label: 'Live wallpaper behind desktop icons (WorkerW)',
          type: 'checkbox',
          checked: !!config.wallpaperBehindIcons,
          click: () => {
            config.wallpaperBehindIcons = !config.wallpaperBehindIcons;
            saveConfig(); refreshTrayMenu();
            if (ambientWin && !ambientWin.isDestroyed()) {
              closeAmbient();
              setTimeout(openAmbient, 350); // re-create in new mode
            }
          },
        },
        {
          label: 'GPU shader wallpaper',
          type: 'checkbox',
          checked: config.wallpaperGlEnabled !== false,
          click: () => {
            config.wallpaperGlEnabled = config.wallpaperGlEnabled === false;
            saveConfig(); refreshTrayMenu();
          },
        },
        {
          label: 'Face tracking (webcam, local only)',
          click: () => {
            if (!ambientWin || ambientWin.isDestroyed()) openAmbient();
            setTimeout(() => {
              if (ambientWin && !ambientWin.isDestroyed()) {
                ambientWin.webContents.send('mocha:face-toggle');
              }
            }, 900);
          },
        },
        {
          label: `Idle mood: ${MOOD_LABELS[config.idleMood] || MOOD_LABELS.auto} (Ctrl+Shift+I cycles)`,
          submenu: IDLE_MOODS.map((mood) => ({
            label: MOOD_LABELS[mood],
            type: 'radio',
            checked: (config.idleMood || 'auto') === mood,
            click: () => {
              config.idleMood = mood;
              saveConfig();
              showPet();
              send('mocha:quip', `Idle mood: ${MOOD_LABELS[mood]} ✦`);
              refreshTrayMenu();
            },
          })),
        },
        {
          // Idea batch M (M4b): deep sleep is a separate, deeper threshold
          // on top of AFK super-idle — sleepy + one goodnight, no ambient change.
          label: 'Deep sleep after 3 hours idle (goodnight once)',
          type: 'checkbox',
          checked: config.deepSleepEnabled !== false,
          click: () => {
            config.deepSleepEnabled = config.deepSleepEnabled === false;
            if (!config.deepSleepMinutes) config.deepSleepMinutes = 180;
            saveConfig();
            refreshTrayMenu();
          },
        },
        {
          label: 'Deep sleep threshold: 3 hours idle (180 min)',
          enabled: false,
        },
        {
          label: 'AFK super-idle → ambient (any input wakes her)',
          type: 'checkbox',
          checked: config.afkSuperIdleEnabled !== false && config.afkSuperIdleMinutes !== 0,
          click: () => {
            const on = config.afkSuperIdleEnabled === false
              || config.afkSuperIdleMinutes === 0;
            config.afkSuperIdleEnabled = on;
            if (on && !config.afkSuperIdleMinutes) config.afkSuperIdleMinutes = 90;
            saveConfig();
            refreshTrayMenu();
          },
        },
        {
          label: 'AFK super-idle after',
          submenu: [30, 60, 90, 120, 0].map((min) => ({
            label: min === 0 ? 'Off' : min === 60 ? '1 hour'
              : min === 120 ? '2 hours' : `${min} minutes`,
            type: 'radio',
            checked: (config.afkSuperIdleMinutes ?? 90) === min,
            click: () => {
              config.afkSuperIdleMinutes = min;
              config.afkSuperIdleEnabled = min !== 0;
              saveConfig();
              refreshTrayMenu();
            },
          })),
        },
        {
          label: 'Music super-idle → fullscreen dance party ♪',
          submenu: [30, 45, 60, 90, 120, 0].map((min) => ({
            label: min === 0 ? 'Off' : `${min} min of music + AFK`,
            type: 'radio',
            checked: (config.musicSuperIdleMinutes ?? 45) === min,
            click: () => {
              config.musicSuperIdleMinutes = min;
              saveConfig();
              refreshTrayMenu();
            },
          })),
        },
        {
          label: 'Display',
          submenu: [
            {
              label: 'Primary display',
              type: 'radio',
              checked: !config.ambientDisplayId,
              click: () => { config.ambientDisplayId = 0; saveConfig(); refreshTrayMenu(); },
            },
            ...screen.getAllDisplays().map((d, i) => ({
              label: `Display ${i + 1} (${d.bounds.width}×${d.bounds.height})`,
              type: 'radio',
              checked: config.ambientDisplayId === d.id,
              click: () => { config.ambientDisplayId = d.id; saveConfig(); refreshTrayMenu(); },
            })),
          ],
        },
      ],
    },
    { type: 'separator' },
    { label: 'Open Muse (manual)', click: openMuse },
    { label: 'Open config folder', click: () => shell.openPath(userDataDir()) },
    { type: 'separator' },
    {
      label: updater.getState().status === 'ready'
        ? `Restart to update (v${updater.getState().version} ready) ✦`
        : 'Check for updates',
      click: () => {
        if (updater.getState().status === 'ready') updater.restartToUpdate();
        else updater.check(true).then(() => refreshTrayMenu());
      },
    },
    {
      label: 'Auto-restart to update when idle',
      type: 'checkbox',
      checked: config.autoRestartUpdate !== false,
      click: () => { config.autoRestartUpdate = config.autoRestartUpdate === false;
        saveConfig(); refreshTrayMenu(); },
    },
    {
      label: 'Install updates on quit',
      type: 'checkbox',
      checked: config.autoInstallOnQuit !== false,
      click: () => {
        config.autoInstallOnQuit = config.autoInstallOnQuit === false;
        saveConfig();
        refreshTrayMenu();
      },
    },
    { type: 'separator' },
    { label: '🔒 Privacy Dashboard…', click: openPrivacy },
    {
      label: config.privacyMasterPause ? '▶ Resume all sensors' : '⏸ Pause ALL sensors',
      click: () => { setPrivacyToggle('privacyMasterPause', !config.privacyMasterPause); },
    },
    {
      label: dndActive ? `🌙 Do Not Disturb ON (${dndReason}) — tap to end` : '🌙 Do Not Disturb',
      accelerator: 'Ctrl+Shift+Q',
      click: () => setPrivacyToggle('dndEnabled', !config.dndEnabled),
    },
    {
      label: '💬 Speech bubble duration',
      submenu: [[5,'5 seconds'],[8,'8 seconds (default)'],[15,'15 seconds'],[60,'1 minute'],[300,'5 minutes'],[0,'Sticky (click to dismiss)']].map(([sec,label]) => ({
        label, type: 'radio', checked: (config.speechBubbleSeconds ?? 8) === sec,
        click: () => { config.speechBubbleSeconds = sec; saveConfig(); refreshTrayMenu();
          sendRaw('mocha:speech-duration', sec); },
      })),
    },
    {
      label: 'Shrink when fullscreen app',
      type: 'checkbox',
      checked: config.shrinkOnFullscreen === true,
      click: () => setPrivacyToggle('shrinkOnFullscreen',
        config.shrinkOnFullscreen !== true),
    },
    {
      label: perfActive ? '🎮 Gaming performance mode: ACTIVE' : 'Gaming performance mode (fullscreen)',
      type: 'checkbox',
      checked: config.perfModeEnabled !== false,
      click: () => setPrivacyToggle('perfModeEnabled', config.perfModeEnabled === false),
    },
    { type: 'separator' },
    { label: lastSessionCrashed ? '⚠️ Open logs (last session crashed)' : 'Open logs', click: openLogs },
    { label: 'Copy diagnostic bundle (redacted)', click: copyDiagnosticBundle },
    { label: 'Hide to tray', click: () => { if (win) win.hide(); refreshTrayMenu(); } },
    { label: 'Restart Mocha', click: restartApp },
    { label: 'Quit everything (full exit, no zombies)', click: quitApp },
  ]);
}

/* v5.5.11 idle animation interval presets (tray submenu). */
function setIdleAnimInterval(minSec, maxSec) {
  config.idleAnimMinSec = minSec;
  config.idleAnimMaxSec = maxSec;
  saveConfig();
  send('mocha:idle-anim-config', {
    enabled: config.idleAnimEnabled !== false, minSec, maxSec,
  });
  refreshTrayMenu();
}

function refreshTrayMenu() {
  if (tray && !tray.isDestroyed()) tray.setContextMenu(buildMenu());
}

function createTray() {
  if (tray && !tray.isDestroyed()) return; // never duplicate tray icons
  tray = new Tray(trayIcon());
  tray.setToolTip('Mocha ☕️ — click to show/hide, right-click for menu');
  tray.on('click', () => {
    if (!win) return;
    if (win.isVisible()) win.hide(); else showPet();
    refreshTrayMenu();
  });
  refreshTrayMenu();
}

function openMuse() {
  // Manual fallback only — never invoked automatically on Send.
  shell.openExternal(config.spaceUrl || 'https://muse.ai');
}

/* ---------- hidden bridge window (Desktop Avatar space) ---------- */
/*
 * Page-side helpers, injected via executeJavaScript. They are deliberately
 * generic: the space's exact DOM/endpoint shape could not be verified from
 * the build VM (no Muse login there), so discovery is defensive and every
 * path reports failure instead of pretending.
 */


const PAGE_PROBE = `(() => {
  const url = location.href;
  const textareas = [...document.querySelectorAll('textarea')];
  const inputs = [...document.querySelectorAll('input[type="text"], input:not([type])')];
  const bodyText = (document.body && document.body.innerText || '').slice(0, 4000);
  const looksLikeLogin = /\\/(login|signin|sign-in|auth)/i.test(url)
    || (/sign in|log in/i.test(bodyText) && textareas.length === 0);
  return {
    url,
    title: document.title,
    hasTextarea: textareas.length > 0,
    hasInput: inputs.length > 0,
    looksLikeLogin,
    ready: !looksLikeLogin && (textareas.length > 0 || inputs.length > 0),
  };
})()`;

const PAGE_SNAPSHOT = `(() => {
  const skip = /^(send|submit|open muse|mocha|idle|working|thinking|type|talk to me)/i;
  const blocks = [...document.querySelectorAll('p, li, [class*="message"], [class*="reply"], [class*="bubble"], [class*="thread"] div')]
    .map((el) => (el.innerText || '').trim())
    .filter((t) => t.length >= 2 && t.length <= 4000 && !skip.test(t));
  return [...new Set(blocks)].slice(-60);
})()`;

function pageSubmitScript(prompt) {
  return `(async () => {
    const prompt = ${JSON.stringify(prompt)};
    ${PAGE_ACTION_HELPER}
    const errors = [];
    // 1) Real action endpoint, with queue verification + retries. Only
    // claim success once the prompt is confirmed in listPendingPrompts.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const data = await __callAction('submitPrompt', { text: prompt });
        const id = data && data.prompt && data.prompt.id;
        const verified = await __verifyQueued(prompt, id);
        if (verified) return { ok: true, method: 'action-endpoint', promptId: verified.id, verified: true };
        errors.push('submitPrompt accepted but prompt not in queue');
      } catch (err) {
        errors.push(String(err && err.message || err));
      }
      await __sleep(800 * (attempt + 1));
    }
    // 2) DOM fallback: real text insertion so React state actually moves.
    try {
      const box = document.querySelector('#mocha-prompt')
        || [...document.querySelectorAll('textarea')].find((el) =>
          /reply to mocha|prompt|talk|message/i.test(el.placeholder || ''));
      if (!box) return { ok: false, error: errors.join('; ') + '; no prompt box found' };
      box.focus();
      box.select();
      const inserted = document.execCommand && document.execCommand('insertText', false, prompt);
      if (!inserted || !box.value.includes(prompt.slice(0, 40))) {
        const proto = window.HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(box, prompt);
        box.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType: 'insertText', data: prompt }));
        box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      }
      await __sleep(250);
      const sendBtn = [...document.querySelectorAll('button')].find((b) =>
        /send prompt/i.test(b.getAttribute('aria-label') || '') || /^send/i.test((b.innerText || '').trim()));
      if (sendBtn) sendBtn.click();
      else box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      const verified = await __verifyQueued(prompt, null);
      if (verified) return { ok: true, method: 'dom', promptId: verified.id, verified: true };
      errors.push('DOM send did not reach the queue');
    } catch (err) {
      errors.push('DOM: ' + String(err && err.message || err));
    }
    return { ok: false, error: errors.join('; ') };
  })()`;
}

const PAGE_FETCH_REPLIES = `(async () => {
  ${PAGE_ACTION_HELPER}
  try {
    const data = await __callAction('getState', { limit: 50 });
    const replies = (data.prompts || [])
      .filter((p) => p.reply)
      .map((p) => ({ id: p.id, text: p.reply }));
    return { ok: true, base: './actions', replies };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), replies: [] };
  }
})()`;

function ensureBridgeWindow() {
  if (!config.spaceUrl) return null;
  if (bridgeWin && !bridgeWin.isDestroyed()) return bridgeWin;
  bridgeWin = new BrowserWindow({
    width: 900,
    height: 760,
    show: false,
    title: 'Mocha bridge (background)',
    autoHideMenuBar: true,
    webPreferences: {
      partition: 'persist:mocha-bridge', // sign-in survives restarts
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  bridgeWin.on('close', (e) => {
    // Closing the bridge window only hides it; session + polling continue.
    if (!quitting) { e.preventDefault(); bridgeWin.hide(); }
  });
  bridgeWin.on('closed', () => { bridgeWin = null; bridgeReady = false; });
  bridgeWin.webContents.on('did-finish-load', () => probeBridge());
  bridgeWin.loadURL(config.spaceUrl);
  return bridgeWin;
}

async function probeBridge() {
  if (!bridgeWin || bridgeWin.isDestroyed()) { bridgeReady = false; return false; }
  try {
    const probe = await bridgeWin.webContents.executeJavaScript(PAGE_PROBE, true);
    const wasReady = bridgeReady;
    bridgeReady = !!(probe && probe.ready);
    if (bridgeReady && !wasReady) {
      state.setupDismissed = true;
      saveState();
      send('mocha:status', 'Bridge connected — prompts now run silently in the background ☕️');
      refreshTrayMenu();
      pollForReplies(); // a reply may have arrived while we were closed
      pollActivity();
    } else if (!bridgeReady && wasReady) {
      refreshTrayMenu();
    }
    return bridgeReady;
  } catch (_) {
    bridgeReady = false;
    return false;
  }
}

function showBridgeWindow() {
  const bw = ensureBridgeWindow();
  if (!bw) { openSetup(); return; }
  bw.show();
  bw.focus();
}

/* ---------- one-time setup ---------- */
function openSetup() {
  if (setupWin && !setupWin.isDestroyed()) { setupWin.show(); setupWin.focus(); return; }
  setupWin = new BrowserWindow({
    width: 540,
    height: 640,
    title: 'Mocha bridge setup',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  setupWin.loadFile(path.join(__dirname, 'renderer', 'setup.html'));
  setupWin.on('closed', () => {
    setupWin = null;
    state.setupDismissed = true;
    saveState();
  });
}

/* ---------- v5.1 Voice Lab window ---------- */
function openVoiceLab() {
  if (voiceLabWin && !voiceLabWin.isDestroyed()) {
    voiceLabWin.show(); voiceLabWin.focus(); return;
  }
  voiceLabWin = new BrowserWindow({
    width: 720,
    height: 860,
    title: 'Mocha Voice Lab',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  voiceLabWin.loadFile(path.join(__dirname, 'renderer', 'voice-lab.html'));
  voiceLabWin.on('closed', () => { voiceLabWin = null; });
}

/* ---------- v5.3 Animation Studio window ---------- */
function openStudio() {
  if (studioWin && !studioWin.isDestroyed()) {
    studioWin.show(); studioWin.focus(); return;
  }
  studioWin = new BrowserWindow({
    width: 980,
    height: 900,
    title: 'Mocha Animation Studio',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  studioWin.loadFile(path.join(__dirname, 'renderer', 'studio.html'));
  studioWin.on('closed', () => { studioWin = null; });
}

/* ---------- v5.6 Wardrobe + Dream Journal window ----------
 * One window, two tabs (Wardrobe | Dream Journal) — follows the Voice
 * Lab / Studio single-instance pattern. */
function openWardrobe() {
  if (wardrobeWin && !wardrobeWin.isDestroyed()) {
    wardrobeWin.show(); wardrobeWin.focus(); return;
  }
  wardrobeWin = new BrowserWindow({
    width: 760,
    height: 880,
    title: 'Mocha Wardrobe',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  wardrobeWin.loadFile(path.join(__dirname, 'renderer', 'wardrobe.html'));
  wardrobeWin.on('closed', () => { wardrobeWin = null; });
}

/* ---------- v5.3 hero startup overlay ----------
 * Fullscreen-ish, skippable (click/Esc/ended/12s safety in renderer).
 * Plays the studio-assigned startup clip; until Coffee renders one, the
 * waking clip + steam/sparkle particles are the placeholder hero. */
function heroClipPayload() {
  let assignments = {};
  try { assignments = animationStudio ? animationStudio.assignments() : {}; } catch (_) {}
  const entry = assignments && assignments.startup;
  const file = typeof entry === 'string' ? entry : entry && (entry.file || entry.path);
  const toUrl = (p) => pathToFileURL(String(p)).href; // v5.5: correct Windows drive URL
  return {
    clipUrl: file ? toUrl(file) : null,
    placeholder: !file,
    placeholderUrl: toUrl(path.join(assetsDir(), 'waking.webm')),
  };
}
function openHero() {
  try { openHeroInner(); } catch (err) {
    try { diagnostics.log('hero-open-failed', { error: String(err && err.message || err) }); } catch (_) {}
    heroWin = null; showPet(); // hero must never take the pet down
  }
}
function openHeroInner() {
  if (heroWin && !heroWin.isDestroyed()) { heroWin.focus(); return; }
  const display = screen.getPrimaryDisplay();
  heroWin = new BrowserWindow({
    ...display.bounds,
    frame: false,
    fullscreen: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#12060f',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  heroWin.loadFile(path.join(__dirname, 'renderer', 'hero.html'))
    .catch((err) => { try { diagnostics.log('hero-load-failed', { error: String(err) }); } catch (_) {} closeHero(); });
  heroWin.webContents.on('render-process-gone', (_e, details) => {
    try { diagnostics.log('hero-renderer-gone', details || {}); } catch (_) {}
    closeHero(); showPet();
  });
  heroWin.on('unresponsive', () => { closeHero(); showPet(); });
  heroWin.once('ready-to-show', () => {
    if (!heroWin || heroWin.isDestroyed()) return;
    heroWin.show();
    heroWin.focus();
    heroWin.webContents.send('mocha:hero', heroClipPayload());
  });
  // Renderer safety timeout should end it; main-side hard cap regardless —
  // the hero never traps Coffee on his own desktop.
  const hardCap = setTimeout(closeHero, 20000);
  heroWin.on('closed', () => { clearTimeout(hardCap); heroWin = null; showPet(); });
}
function closeHero() {
  if (heroWin && !heroWin.isDestroyed()) heroWin.close();
}
ipcMain.on('mocha:hero-done', closeHero);
ipcMain.handle('mocha:update-restart', () => {
  if (pending.size > 0 || perfActive) return { ok: false, reason: 'busy' };
  saveState(); saveConfig();
  return { ok: updater.restartToUpdate() };
});
ipcMain.handle('mocha:update-later', () => ({ ok: true }));
ipcMain.on('mocha:resize', (_e, payload) => {
  if (payload && payload.scale != null) setScale(payload.scale, !!payload.final);
});

/* ---------- prompt flow ---------- */
function appendPromptQueue(entry) {
  try {
    fs.mkdirSync(userDataDir(), { recursive: true });
    fs.appendFileSync(promptsPath(), JSON.stringify(entry) + '\n');
  } catch (err) {
    console.error('[mocha] prompt queue write failed:', err.message);
  }
}

async function snapshotBaseline() {
  if (!bridgeWin || bridgeWin.isDestroyed()) return [];
  try {
    return await bridgeWin.webContents.executeJavaScript(PAGE_SNAPSHOT, true) || [];
  } catch (_) { return []; }
}

async function submitViaBridge(prompt) {
  const bw = ensureBridgeWindow();
  if (!bw) return { ok: false, error: 'no space URL configured' };
  if (!bridgeReady) await probeBridge();
  if (!bridgeReady) return { ok: false, error: 'bridge not signed in / space not loaded' };
  try {
    return await bw.webContents.executeJavaScript(pageSubmitScript(prompt), true);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}


/* Bridge self-test: ping getState, submit a test prompt, confirm it lands
 * in the queue, then dismiss it so it never reaches Mocha as real work. */
async function bridgeSelfTest() {
  const say = (text) => send('mocha:quip', text);
  if (!config.spaceUrl) { say('Bridge self-test: no space URL set — tray → Bridge setup first.'); return; }
  const bw = ensureBridgeWindow();
  if (!bridgeReady) await probeBridge();
  if (!bridgeReady) { say('Bridge self-test: space not loaded / not signed in. Open Bridge setup and sign in.'); return; }
  say('Bridge self-test running… pinging the space ✦');
  try {
    const ping = await bw.webContents.executeJavaScript(`(async () => {
      ${PAGE_ACTION_HELPER}
      try {
        const data = await __callAction('getState', { limit: 5 });
        return { ok: true, pending: data.pending_count, presence: data.presence && data.presence.animation_state };
      } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
    })()`, true);
    if (!ping || !ping.ok) {
      say('Bridge self-test FAILED at ping: ' + (ping && ping.error || 'unknown') + '. Session may need re-sign-in (Bridge setup).');
      return;
    }
    const testText = '[bridge self-test ' + new Date().toISOString() + '] ignore me';
    const result = await submitViaBridge(testText);
    if (!result || !result.ok) {
      say('Bridge self-test FAILED at submit: ' + (result && result.error || 'unknown'));
      return;
    }
    // Clean up: dismiss the test prompt from the queue.
    await bw.webContents.executeJavaScript(`(async () => {
      ${PAGE_ACTION_HELPER}
      try { await __callAction('dismissPrompt', { id: ${'${result.promptId}'} }); } catch (_) {}
      return true;
    })()`, true).catch(() => {});
    say('Bridge self-test PASSED ✓ ping ok, test prompt #' + result.promptId
      + ' confirmed in queue via ' + result.method + ', then dismissed. Silent send works.');
  } catch (err) {
    say('Bridge self-test FAILED: ' + err.message);
  }
}

async function postToHttpBridge(entry) {
  const res = await fetch(config.bridgeUrl + '/prompts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: entry.id, prompt: entry.prompt, ts: entry.ts }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('bridge responded ' + res.status);
}

async function pasteImageToBridge(dataUrl) {
  if (!bridgeWin || bridgeWin.isDestroyed() || !dataUrl) return false;
  try {
    return await bridgeWin.webContents.executeJavaScript(`(async () => {
      const dataUrl = ${JSON.stringify(dataUrl)};
      const box = document.querySelector('textarea, input[type="text"], input:not([type])');
      if (!box) return false;
      try {
        const blob = await (await fetch(dataUrl)).blob();
        const file = new File([blob], 'attachment.png', { type: blob.type || 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        box.focus();
        box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
        return true;
      } catch (_) { return false; }
    })()`, true);
  } catch (_) { return false; }
}

async function handlePrompt(prompt, image) {
  let attachmentNote = '';
  let savedAttachment = null;
  if (image && typeof image.dataUrl === 'string' && image.dataUrl.startsWith('data:image/')) {
    try {
      const dir = path.join(userDataDir(), 'attachments');
      fs.mkdirSync(dir, { recursive: true });
      const safeName = String(image.name || 'image.png').replace(/[^\w.\- ]/g, '_').slice(0, 80);
      const file = path.join(dir, Date.now() + '-' + safeName);
      fs.writeFileSync(file, Buffer.from(image.dataUrl.split(',')[1] || '', 'base64'));
      savedAttachment = file;
    } catch (err) {
      console.error('[mocha] attachment save failed:', err.message);
    }
  }
  const entry = {
    id: crypto.randomUUID(), prompt, ts: Date.now(), baseline: [],
    attachment: savedAttachment, submitted: false,
  };
  pending.set(entry.id, entry);
  appendPromptQueue(entry);
  savePendingSync();

  // Preferred: silent submit into the Desktop Avatar space.
  if (config.spaceUrl) {
    entry.baseline = await snapshotBaseline();
    savePendingSync();
    let pasted = false;
    if (image && image.dataUrl) pasted = await pasteImageToBridge(image.dataUrl);
    if (savedAttachment) {
      attachmentNote = pasted
        ? '\n[Image attached: ' + path.basename(savedAttachment) + ']'
        : '\n[Image attached locally on Coffee\'s PC at ' + savedAttachment
          + ' — the bridge could not paste it into the space, so ask Coffee to share it in chat if you need to see it.]';
    }
    const result = await submitViaBridge(prompt + attachmentNote);
    if (result && result.ok) {
      entry.submitted = true;
      savePendingSync();
      broadcastActivity();
      send('mocha:prompt-ack', {
        id: entry.id, mode: 'space-bridge', pendingCount: pending.size,
        message: 'On it, Coffee — sent silently in the background ☕️',
      });
      startReplyPolling();
      return entry.id;
    }
    clipboard.writeText(prompt);
    send('mocha:prompt-ack', {
      id: entry.id, mode: 'bridge-failed', pendingCount: pending.size,
      message: 'I couldn\'t reach the space silently (' + (result && result.error || 'unknown') +
        '). It did NOT reach Mocha — copied to your clipboard as a manual fallback. Tray → "Bridge self-test" diagnoses it.',
    });
    startReplyPolling(); // it may still land; keep watching
    return entry.id;
  }

  // Optional HTTP bridge.
  if (config.bridgeUrl) {
    try {
      await postToHttpBridge(entry);
      send('mocha:prompt-ack', {
        id: entry.id, mode: 'http-bridge', pendingCount: pending.size,
        message: 'Sent to the bridge — I\'m on it, Coffee ☕️',
      });
    } catch (err) {
      clipboard.writeText(prompt);
      send('mocha:prompt-ack', {
        id: entry.id, mode: 'bridge-error', pendingCount: pending.size,
        message: 'Bridge didn\'t answer (' + err.message + '), so I queued it and copied it as a manual fallback.',
      });
    }
    startReplyPolling();
    return entry.id;
  }

  // Not configured: honest manual fallback, never auto-open a browser.
  clipboard.writeText(prompt);
  send('mocha:prompt-ack', {
    id: entry.id, mode: 'unconfigured', pendingCount: pending.size,
    message: 'Queued + copied as a manual fallback. Tap "Bridge setup / reconnect" in my tray menu once, and after that I\'ll handle prompts silently in the background — no browser, no pasting.',
  });
  return entry.id;
}

/* ---------- reply polling ---------- */
function deliverReply(reply) {
  if (!reply || typeof reply.text !== 'string' || !reply.text.trim()) return false;
  const text = reply.text.trim();
  const dedupeKey = reply.id || ('text:' + text);
  if (seenReplyIds.has(dedupeKey)) return false;
  seenReplyIds.add(dedupeKey);

  // Match to a pending prompt: by id if given, else oldest pending.
  let matched = reply.id ? pending.get(reply.id) : null;
  if (!matched && pending.size > 0) matched = pending.values().next().value;
  if (matched) pending.delete(matched.id);
  savePendingSync();
  if (reply.ts) lastReplyTs = Math.max(lastReplyTs, Number(reply.ts) || 0);

  // v2: record for task center; unread if bubble hidden / window unfocused.
  state.recentReplies = [...(state.recentReplies || []), {
    id: matched ? matched.id : reply.id,
    prompt: matched ? matched.prompt : '',
    text, ts: Date.now(),
  }].slice(-20);
  const seenNow = !!(win && win.isVisible() && win.isFocused() && state.bubbleVisible);
  if (!seenNow) {
    state.unreadCount = (state.unreadCount || 0) + 1;
    notifyUnread(text);
  }
  saveState();
  send('mocha:reply', {
    id: matched ? matched.id : reply.id, text,
    pendingCount: pending.size, unreadCount: state.unreadCount || 0, seenNow,
  });
  gameCommentary.notifyReplyText(text);
  // Idea batch M (M5): 'We got mail' — recruiter/interview/submission/offer
  // keywords in a fresh bridge reply fire mocha:mail + milestone burst.
  if (typeof mailWatcher !== 'undefined' && mailWatcher) mailWatcher.check(text, 'bridge-reply');
  send('mocha:unread', { count: state.unreadCount || 0, bounce: !seenNow });
  updateTrayBadge();
  setActivity(pending.size > 0 ? 'thinking' : 'happy');
  if (pending.size === 0) stopReplyPolling();
  return true;
}

async function pollSpaceReplies() {
  if (!bridgeWin || bridgeWin.isDestroyed() || pending.size === 0) return;
  try {
    // 1) Structured state via action endpoint, if discoverable.
    const fetched = await bridgeWin.webContents.executeJavaScript(PAGE_FETCH_REPLIES, true);
    if (fetched && fetched.ok) {
      bridgeActionBase = fetched.base;
      for (const reply of fetched.replies || []) {
        const isOwnPrompt = [...pending.values()].some((p) => p.prompt === reply.text);
        if (!isOwnPrompt) deliverReply(reply);
      }
      if (pending.size === 0) return;
    }
    // 2) DOM thread diff against the pre-submit baseline.
    const blocks = await bridgeWin.webContents.executeJavaScript(PAGE_SNAPSHOT, true) || [];
    const baseline = new Set();
    for (const p of pending.values()) (p.baseline || []).forEach((t) => baseline.add(t));
    const prompts = new Set([...pending.values()].map((p) => p.prompt));
    const fresh = blocks.filter((t) => !baseline.has(t) && !prompts.has(t));
    if (fresh.length > 0) {
      // Longest fresh block is the best reply candidate; UI chrome is short.
      const candidate = fresh.sort((a, b) => b.length - a.length)[0];
      if (candidate && candidate.length >= 2) deliverReply({ text: candidate });
    }
  } catch (_) {
    // Page mid-navigation etc. — next poll retries.
  }
}

async function pollHttpBridge() {
  if (!config.bridgeUrl || pending.size === 0) return;
  try {
    const res = await fetch(
      config.bridgeUrl + '/replies?since=' + encodeURIComponent(lastReplyTs),
      { signal: AbortSignal.timeout(10000) }
    );
    if (!res.ok) return;
    const data = await res.json();
    const replies = Array.isArray(data) ? data : (data.replies || []);
    replies.forEach(deliverReply);
  } catch (_) { /* offline bridge: stay quiet */ }
}

function readRepliesFile() {
  try {
    const raw = fs.readFileSync(repliesPath(), 'utf8').trim();
    if (!raw) return;
    let entries;
    try {
      const parsed = JSON.parse(raw);
      entries = Array.isArray(parsed) ? parsed : (parsed.replies || [parsed]);
    } catch (_) {
      entries = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    }
    entries.forEach(deliverReply);
  } catch (_) { /* file may not exist yet */ }
}

function checkPendingTimeouts() {
  const now = Date.now();
  for (const p of pending.values()) {
    if (!p.notifiedTimeout && now - p.ts > REPLY_TIMEOUT_MS) {
      p.notifiedTimeout = true;
      savePendingSync();
      send('mocha:status',
        'Still queued, Coffee — no reply yet after 10 minutes. I\'ll keep watching and pop it in the bubble when it lands.');
    }
  }
}

async function pollForReplies() {
  if (pending.size === 0) return;
  await pollSpaceReplies();
  await pollHttpBridge();
  readRepliesFile();
  checkPendingTimeouts();
}

function startReplyPolling() {
  if (bridgePollTimer) return;
  bridgePollTimer = setInterval(pollForReplies, BRIDGE_POLL_MS);
  pollForReplies();
}

function stopReplyPolling() {
  if (bridgePollTimer) { clearInterval(bridgePollTimer); bridgePollTimer = null; }
}

/* ---------- v3 ambient fullscreen mode ---------- */
function ambientPrefs() {
  return {
    random: !!config.ambientRandom,
    sleepTimerMin: config.ambientSleepTimerMin || 0,
    clock: !!config.ambientClock,
    weather: !!config.ambientWeather,
    audio: !!config.ambientAudio,
    volume: typeof config.ambientVolume === 'number' ? config.ambientVolume : 0.5,
    particles: config.ambientParticles !== false,
    parallax: config.ambientParallax !== false,
    scene: config.ambientScene || 'cheeks',
    weatherWindow: config.weatherWindow !== false,
    weatherShowTemp: config.weatherShowTemp !== false,
    wallpaperGl: config.wallpaperGlEnabled !== false,
    wallpaperQuality: config.wallpaperQuality || 'high',
    wallpaperFpsCap: config.wallpaperFpsCap || 60,
    behindIcons: !!config.wallpaperBehindIcons,
    generatedScenes: imageGen.listAmbientGenerated(),
    // v5.3 idle mood override when super-idle opened this ambient
    ...moodAmbientPrefs(),
  };
}

/* Snapshot of which fullscreen experiences are open right now —
 * the input to every exclusivity decision (modules/fullscreen-
 * experiences.js; executed by helpers/test-experience-exclusivity). */
function openExperiences() {
  return {
    ambient: !!(ambientWin && !ambientWin.isDestroyed()),
    aquarium: !!(typeof aquariumWin !== 'undefined' && aquariumWin && !aquariumWin.isDestroyed()),
  };
}

function openAmbient() {
  // Exclusivity: one fullscreen environment at a time — opening
  // Ambient replaces the Aquarium (explicit openers only; the
  // automated super-idle paths stand down instead, see
  // enterSuperIdleAmbient).
  if (fullscreenExperiences.planOpen('ambient', openExperiences()).close === 'aquarium') closeAquarium();
  if (ambientWin && !ambientWin.isDestroyed()) { ambientWin.focus(); return; }
  const displays = screen.getAllDisplays();
  const display = displays.find((d) => d.id === config.ambientDisplayId)
    || screen.getPrimaryDisplay();
  const behindIcons = !!config.wallpaperBehindIcons;
  ambientWin = new BrowserWindow({
    ...display.bounds,
    frame: false,
    fullscreen: !behindIcons,
    skipTaskbar: behindIcons,
    focusable: !behindIcons,
    resizable: !behindIcons,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  ambientWin.loadFile(path.join(__dirname, 'renderer', 'ambient.html'));
  // v5.5.11 Dance Room: hand the ambient window the CURRENT pet music
  // state as soon as it can listen — if she's already dancing when the
  // room opens, the room dances from the first frame.
  ambientWin.webContents.once('did-finish-load', () => {
    if (!ambientWin || ambientWin.isDestroyed()) return;
    ambientWin.webContents.send('mocha:wallpaper-music', {
      dancing: !!musicState.dancing, playing: !!musicState.dancing,
      running: !!musicState.running, bpm: musicState.bpm,
    });
  });
  ambientWin.once('ready-to-show', async () => {
    if (!ambientWin || ambientWin.isDestroyed()) return;
    ambientWin.show();
    if (behindIcons) {
      // Live wallpaper behind icons: pet stays floating on top of her.
      const physical = screen.dipToScreenRect
        ? screen.dipToScreenRect(ambientWin, display.bounds)
        : display.bounds;
      const res = await workerw.attach(ambientWin, display.bounds,
        { physicalBounds: physical });
      if (!res.ok) {
        console.warn('[workerw] fallback to fullscreen:', res.reason);
        if (ambientWin && !ambientWin.isDestroyed()) {
          ambientWin.setFocusable(true);
          ambientWin.setFullScreen(true);
          if (win && !win.isDestroyed()) win.hide();
        }
      } else {
        startWallpaperCursorPoll(display);
      }
    } else if (win && !win.isDestroyed()) {
      win.hide(); // pet steps aside; returns on exit
    }
    refreshTrayMenu();
  });
  ambientWin.on('closed', () => {
    ambientWin = null;
    superIdleAmbient = null; // manual exit also ends super-idle ownership
    // Boss key (batch M): if she was hidden by Ctrl+Alt+B, closing ambient
    // must NOT bring the pet back — restore is the boss key's job.
    if (!quitting && !(typeof bossKey !== 'undefined' && bossKey && bossKey.isHidden())) showPet(); // back to floating Mocha
    refreshTrayMenu();
  });
}

function closeAmbient() {
  stopWallpaperCursorPoll();
  if (workerw.isAttached()) workerw.detachSync();
  if (ambientWin && !ambientWin.isDestroyed()) ambientWin.close();
}

function toggleAmbient() {
  if (ambientWin && !ambientWin.isDestroyed()) closeAmbient();
  else openAmbient();
}

ipcMain.handle('mocha:ambient-init', () => ambientPrefs());
ipcMain.on('mocha:ambient-exit', closeAmbient);

/* ---------- M1 Aquarium Mode (isolated; flag-gated; see
 * ~/workspace/aquarium/AQUARIUM-M1.md + AQUARIUM-DESIGN.md) ----------
 * Entry functions enforce config.aquariumEnabled themselves (not
 * just the tray). Dedicated preload (aquarium-preload.js) exposes
 * ONLY the 3 aquarium channels (C1). One fullscreen environment at
 * a time: opening Aquarium closes Ambient and vice versa. */
function openAquarium() {
  if (!config.aquariumEnabled) return; // flag enforced in main (C-corrections)
  if (aquariumWin && !aquariumWin.isDestroyed()) { aquariumWin.focus(); return; }
  if (fullscreenExperiences.planOpen('aquarium', openExperiences()).close === 'ambient') closeAmbient(); // exclusivity
  const displays = screen.getAllDisplays();
  const display = displays.find((d) => d.id === config.ambientDisplayId)
    || screen.getPrimaryDisplay();
  aquariumWin = new BrowserWindow({
    ...display.bounds,
    frame: false,
    fullscreen: true,
    resizable: false,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'aquarium-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true, // F4/C1: verified compatible with the dedicated preload at T0
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  aquariumWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  aquariumWin.webContents.on('will-navigate', (e, url) => {
    if (url !== aquariumWin.webContents.getURL()) e.preventDefault();
  });
  // Alive update: the camera/room-life defaults ride the loadFile
  // query — the dedicated preload stays exactly 3 channels (F4).
  aquariumWin.loadFile(path.join(__dirname, 'renderer', 'aquarium.html'), {
    query: {
      camera: config.aquariumCamera === false ? '0' : '1',
      roomlife: config.aquariumRoomLife === false ? '0' : '1',
    },
  });
  aquariumWin.once('ready-to-show', () => {
    if (!aquariumWin || aquariumWin.isDestroyed()) return;
    aquariumWin.show();
    if (win && !win.isDestroyed()) win.hide(); // pet steps aside, as in ambient
    refreshTrayMenu();
  });
  aquariumWin.on('closed', () => {
    aquariumWin = null;
    if (!quitting && !(typeof bossKey !== 'undefined' && bossKey && bossKey.isHidden())) showPet();
    refreshTrayMenu();
  });
}

function closeAquarium() {
  if (aquariumWin && !aquariumWin.isDestroyed()) aquariumWin.close();
}

function toggleAquarium() {
  if (!config.aquariumEnabled) return; // flag enforced in main
  if (aquariumWin && !aquariumWin.isDestroyed()) closeAquarium();
  else openAquarium();
}

// The entire Aquarium IPC surface (C1): state load/save + exit,
// registered by the pure-Node io module so helpers tests execute
// the real handlers headlessly.
aquariumIo.registerHandlers(ipcMain, {
  dir: userDataDir(),
  log: (...a) => console.log(...a),
  onExit: closeAquarium,
});
ipcMain.on('mocha:ambient-input', () => {
  // Any input in super-idle ambient wakes her (AFK module owns its wake;
  // music-triggered dance party exits here directly).
  if (superIdleAmbient === 'music') {
    exitSuperIdleAmbient('input');
    send('mocha:animate', { state: 'waking', manual: true });
    send('mocha:quip', 'There he is ☕️ I kept the party going for you.');
  }
  if (typeof afkSuperIdle !== 'undefined' && afkSuperIdle.notifyInput) {
    afkSuperIdle.notifyInput();
  }
});
ipcMain.on('mocha:ambient-save', (_e, prefs) => {
  if (!prefs || typeof prefs !== 'object') return;
  if (typeof prefs.random === 'boolean') config.ambientRandom = prefs.random;
  if ([0, 30, 60, 90].includes(prefs.sleepTimerMin)) config.ambientSleepTimerMin = prefs.sleepTimerMin;
  if (typeof prefs.clock === 'boolean') config.ambientClock = prefs.clock;
  if (typeof prefs.weather === 'boolean') config.ambientWeather = prefs.weather;
  if (typeof prefs.audio === 'boolean') config.ambientAudio = prefs.audio;
  if (typeof prefs.volume === 'number') config.ambientVolume = Math.min(1, Math.max(0, prefs.volume));
  if (typeof prefs.particles === 'boolean') config.ambientParticles = prefs.particles;
  if (typeof prefs.parallax === 'boolean') config.ambientParallax = prefs.parallax;
  if (typeof prefs.scene === 'string') config.ambientScene = prefs.scene;
  if (typeof prefs.weatherWindow === 'boolean') config.weatherWindow = prefs.weatherWindow;
  if (typeof prefs.wallpaperGl === 'boolean') config.wallpaperGlEnabled = prefs.wallpaperGl;
  if (['low', 'medium', 'high'].includes(prefs.wallpaperQuality)) config.wallpaperQuality = prefs.wallpaperQuality;
  if (typeof prefs.wallpaperFpsCap === 'number') {
    config.wallpaperFpsCap = Math.min(240, Math.max(12, Math.round(prefs.wallpaperFpsCap)));
  }
  saveConfig();
  refreshTrayMenu();
});


/* ---------- v5.4 Privacy Dashboard / gaming perf / DND / lifecycle ---------- */
function openPrivacy() {
  if (privacyWin && !privacyWin.isDestroyed()) { privacyWin.show(); privacyWin.focus(); return; }
  privacyWin = new BrowserWindow({
    width: 900, height: 920, title: 'Mocha Privacy Dashboard',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  privacyWin.loadFile(path.join(__dirname, 'renderer', 'privacy.html'));
  privacyWin.on('closed', () => { privacyWin = null; });
}

function fmtWhen(ts) {
  if (!ts) return 'never this session';
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
function privacySnapshot() {
  const paused = sensorsPaused();
  const vl = voiceLocal ? voiceLocal.status() : {};
  const lab = voiceLab ? voiceLab.status() : {};
  const gc = gameCommentary.getState();
  const brain = brainStatusCache || {};
  const storageDefs = [
    ['models', 'Voice/brain/face models', path.join(userDataDir(), 'models'), true],
    ['animations', 'Animation Studio renders + queue', path.join(userDataDir(), 'animations'), true],
    ['generated', 'Generated images', path.join(userDataDir(), 'generated'), true],
    ['attachments', 'Prompt image attachments', path.join(userDataDir(), 'attachments'), true],
    ['voice-profiles', 'Voice Lab profiles (consented samples)', path.join(userDataDir(), 'voice-profiles'), true],
    ['prompts', 'Prompt log (prompts.jsonl)', promptsPath(), true],
    ['config', 'Config + state + pending queue', userDataDir(), false],
  ];
  return {
    masterPause: paused,
    perf: { enabled: config.perfModeEnabled === true, active: perfActive, reason: perfDebugReason },
    dnd: {
      active: dndActive, reason: dndReason, manual: !!config.dndEnabled,
      scheduleEnabled: !!config.dndScheduleEnabled,
      start: config.dndStart || '22:00', end: config.dndEnd || '07:00',
      dndAutoFullscreen: config.dndAutoFullscreen !== false,
      shrinkOnFullscreen: config.shrinkOnFullscreen === true,
      dndAutoInterview: config.dndAutoInterview !== false,
      held: heldTracker.snapshot(),
    },
    sensors: [
      { name: '🎙️ Microphone — "Hey Mocha" wake word',
        enabled: !paused && config.voiceWakeWordEnabled === true,
        live: !paused && !!voiceWakeState.wakeListening,
        detail: paused ? 'Paused by master switch. Mic is not listened to.'
          : config.voiceWakeWordEnabled === true
            ? 'Listening locally for "Hey Mocha". Audio is processed on this PC, never stored or sent.'
            : 'Off. She is not listening to your mic.',
        toggleKey: 'voiceWakeWordEnabled' },
      { name: '📷 Webcam — face tracking',
        enabled: !paused && !!config.faceTrackEnabled,
        live: !paused && !!config.faceTrackEnabled,
        detail: 'Off every session until you toggle it. Frames are processed locally, never stored or sent.',
        toggleKey: 'faceTrackEnabled' },
      { name: '👁️ Screen-aware screenshots',
        enabled: !paused && !!config.screenAware,
        live: false,
        detail: paused ? 'Paused by master switch. No screenshots.'
          : config.screenAware
            ? `Peeks about every 15 min with a visible eye cue. Destination: ${(config.brainMode === 'local' || config.brainMode === 'hybrid') ? 'local Ollama vision if ready (stays on PC), else cloud bridge' : 'cloud Mocha via bridge (your opt-in)'}.`
            : 'Off. No screenshots, ever, while this is off.',
        lastActivity: lastScreenCaptureAt
          ? `${fmtWhen(lastScreenCaptureAt)} → ${lastScreenCaptureDest}` : 'never this session',
        toggleKey: 'screenAware' },
      { name: '🎵 Music audio analysis (dancing)',
        enabled: !paused && config.musicEnabled !== false && !!musicState.running,
        live: !paused && !!musicState.running,
        detail: 'System audio analysed locally for beats/BPM. Never recorded, stored, or transmitted.'
          + (config.musicEnabled === false
            ? ' Dancing is off — she still bounces to the beat; use the master pause to stop analysis entirely.'
            : ''),
        toggleKey: 'musicEnabled' },
      { name: '🎮 Game commentary capture',
        enabled: !paused && !!config.gameCommentaryEnabled,
        live: !paused && !!(gc.manual || gc.active),
        detail: config.gameCommentaryEnabled
          ? `Screenshot every ~${config.gameCommentaryIntervalSec || 35}s while gaming. Local vision first; bridge only under your screen-aware consent.`
          : 'Off. No game screenshots.',
        lastActivity: fmtWhen(lastGameCaptureAt),
        toggleKey: 'gameCommentaryEnabled' },
      { name: '🪟 Foreground window probe',
        enabled: !paused && (config.gremlinWindowPerch !== false || perfActive),
        live: false,
        detail: 'Checks foreground window size/title locally (perch, fullscreen + interview detection). Titles never stored or sent.',
        toggleKey: 'gremlinWindowPerch' },
    ],
    musicDebug: { running: !!musicState.running, mode: musicState.mode,
      dancing: !!musicState.dancing, bpm: musicState.bpm,
      sensitivity: config.musicSensitivity ?? 0.6,
      source: config.musicSource || 'system',
      perfActive, dndActive, ...(musicState.debug || {}) },
    routing: [
      { what: 'Typed prompts', where: config.brainMode === 'local'
        ? 'Local Ollama brain (this PC)'
        : config.brainMode === 'hybrid'
          ? 'Hybrid: quick chat local Ollama; memory/tools/email/job/long prompts cloud bridge. Override any prompt with local: or cloud: prefix'
          : 'Cloud Mocha via bridge space (override with local: prefix)' },
      { what: 'Screen-aware comments', where: (config.brainMode === 'local' || config.brainMode === 'hybrid')
        ? 'Local vision model if ready (stays on PC), else cloud bridge' : 'Cloud Mocha via bridge (opt-in)' },
      { what: 'Quips + game commentary', where: 'Local (canned banks / local vision first)' },
      { what: 'Voice (Piper/XTTS) + dictation (whisper)', where: 'Local only' },
      { what: 'Wake word / face tracking / music analysis', where: 'Local only, nothing stored' },
      { what: 'Image + animation generation', where: 'Local ComfyUI on your GPU' },
      { what: 'Weather', where: 'City-level Orlando, hourly cached, no GPS' },
    ],
    processes: [
      { name: 'Ollama (local brain)', status: brain.running
        ? 'running (yours — Mocha never kills it)' : 'not detected' },
      { name: 'ComfyUI (image/animation)', status: 'external — start/stop it yourself; Mocha only queues jobs' },
      { name: 'XTTS voice worker', status: lab.workerReady
        ? `running (${lab.workerDevice || 'local'}) — killed on Quit` : 'not running' },
      { name: 'Piper / whisper', status: vl.setupRunning ? 'setup downloading…'
        : 'spawned per line — killed on Quit' },
      { name: 'Mocha child processes', status: childRegistry.list().length
        ? childRegistry.list().map((c) => `${c.label} (pid ${c.pid})`).join(', ')
        : 'none right now' },
      { name: 'Auto-updater', status: updater.getState().status },
    ],
    storage: storageDefs.map(([id, name, pth, deletable]) => ({
      id, name, path: pth, deletable,
      sizeLabel: lifecycle.formatBytes(lifecycle.dirSizeSync(pth)),
    })),
  };
}

function setPrivacyToggle(key, value) {
  const boolKeys = ['privacyMasterPause', 'perfModeEnabled', 'dndEnabled',
    'dndScheduleEnabled', 'dndAutoFullscreen', 'dndAutoInterview', 'shrinkOnFullscreen',
    'voiceWakeWordEnabled', 'faceTrackEnabled', 'screenAware',
    'musicEnabled', 'gameCommentaryEnabled', 'gremlinWindowPerch',
    'gooseModeEnabled'];
  if (boolKeys.includes(key)) config[key] = !!value;
  else if (key === 'dndStart' || key === 'dndEnd') {
    if (lifecycle.parseHHMM(value) == null) return privacySnapshot();
    config[key] = value;
  } else return privacySnapshot();
  saveConfig();
  // Apply immediately.
  if (key === 'shrinkOnFullscreen' && !value && dndPrevSize
      && win && !win.isDestroyed()) {
    setScale(dndPrevSize, false); dndPrevSize = null; // unshrink right away
  }
  if (key === 'screenAware') { scheduleScreenAware(); broadcastScreenAware(); }
  if (key === 'privacyMasterPause') {
    scheduleScreenAware();
    if (config.privacyMasterPause) {
      sendRaw('mocha:music', { action: 'stop', persist: false });
      gameCommentary.stop();
      sendRaw('mocha:face-toggle', { enabled: false });
      sendRaw('mocha:voice-local-config', { wakeEnabled: false });
    } else {
      if (config.gameCommentaryEnabled) gameCommentary.start();
      sendRaw('mocha:voice-local-config', { wakeEnabled: config.voiceWakeWordEnabled === true });
    }
  }
  if (key === 'voiceWakeWordEnabled') {
    sendRaw('mocha:voice-local-config',
      { wakeEnabled: !!value && !sensorsPaused() });
  }
  if (key === 'faceTrackEnabled') {
    // Face tracking lives in ambient; toggle applies there immediately,
    // and config keeps it off-by-default every fresh session start.
    if (ambientWin && !ambientWin.isDestroyed()) {
      ambientWin.webContents.send('mocha:face-toggle');
    }
  }
  if (key === 'musicEnabled') {
    // v6.2.1: this toggle gates DANCING only (config was already saved
    // above). Turning it off keeps her listening + bouncing; the master
    // pause is the hard stop for audio analysis.
    if (value && !musicState.running) {
      sendRaw('mocha:music', { action: 'start', value: config.musicSource || 'system', persist: false });
    }
    sendRaw('mocha:music', { action: 'dance', value: !!value, persist: false });
  }
  if (key === 'gameCommentaryEnabled') {
    gameCommentary.refresh();
    if (value && !sensorsPaused()) { gameCommentary.start(); startForegroundPolling(); }
    if (!value) gameCommentary.stop();
  }
  if (key === 'gremlinWindowPerch') {
    if (value) startForegroundPolling();
    else gremlinCommand('perch-off');
  }
  if (key === 'gooseModeEnabled') {
    // Renderer goose module starts/stops its scheduler on this; disabling
    // also wipes every goose overlay node immediately (goose.js stop path).
    sendRaw('mocha:goose-config', { enabled: !!value });
    if (value) showPet();
  }
  evaluatePerfAndDnd(true);
  refreshTrayMenu();
  return privacySnapshot();
}
ipcMain.handle('mocha:privacy-status', () => privacySnapshot());
ipcMain.handle('mocha:privacy-set', (_e, key, value) => setPrivacyToggle(String(key), value));
ipcMain.handle('mocha:privacy-delete', (_e, id) => {
  const targets = {
    models: path.join(userDataDir(), 'models'),
    animations: path.join(userDataDir(), 'animations'),
    generated: path.join(userDataDir(), 'generated'),
    attachments: path.join(userDataDir(), 'attachments'),
    'voice-profiles': path.join(userDataDir(), 'voice-profiles'),
    prompts: promptsPath(),
  };
  const target = targets[String(id)];
  if (target) {
    try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
  }
  return privacySnapshot();
});

/* Gaming performance mode + DND evaluation (foreground samples + 30s tick). */
function enterPerfMode() {
  if (perfActive) return;
  perfActive = true;
  perfMusicWasRunning = !!musicState.running;
  if (musicState.running) sendRaw('mocha:music', { action: 'stop', persist: false });
  cancelMovement();
  sendRaw('mocha:perf-mode', { active: true }); // renderer pauses clips
  if (superIdleAmbient) exitSuperIdleAmbient('perf-mode');
  refreshTrayMenu();
}
function exitPerfMode() {
  if (!perfActive) return;
  perfActive = false;
  sendRaw('mocha:perf-mode', { active: false });
  // v6.2.1: restart listening whenever she was listening before perf
  // mode — the dance toggle no longer gates this, or bounce-only users
  // would silently lose the bounce after every gaming session.
  if (perfMusicWasRunning && !sensorsPaused()) {
    sendRaw('mocha:music', { action: 'start', value: config.musicSource || 'system', persist: false });
  }
  perfMusicWasRunning = false;
  scheduleWander();
  refreshTrayMenu();
}
function setDnd(active, reason) {
  if (active === dndActive) { if (active) dndReason = reason; return; }
  dndActive = active;
  sendRaw('mocha:privacy', { dnd: dndActive, perf: perfActive });
  dndReason = active ? reason : '';
  if (active) {
    cancelMovement();
    sendRaw('mocha:perf-mode', { active: true, dnd: true }); // still (+ small only if shrink toggle on)
    // Shrink is fullscreen-triggered only, and only when Coffee explicitly
    // enabled 'Shrink when fullscreen app' (default OFF, persisted).
    if (config.shrinkOnFullscreen === true && reason === 'fullscreen'
        && win && !win.isDestroyed() && state.size !== 'S') {
      dndPrevSize = state.scale || 1; setSize('S');
    }
  } else {
    if (!perfActive) sendRaw('mocha:perf-mode', { active: false });
    if (dndPrevSize && win && !win.isDestroyed()) { setScale(dndPrevSize, false); dndPrevSize = null; }
    const summary = heldTracker.summary();
    heldTracker.reset();
    if (summary) sendRaw('mocha:quip', summary);
    scheduleWander();
  }
  refreshTrayMenu();
}
function evaluatePerfAndDnd(force) {
  if (quitting) return;
  const fsNow = foregroundIsFullscreen()
    && !(ambientWin && !ambientWin.isDestroyed())
    && !(heroWin && !heroWin.isDestroyed());
  const transition = fullscreenTracker.sample(fsNow);
  if (config.perfModeEnabled === true) {
    if (transition === 'entered') enterPerfMode();
    if (transition === 'exited') exitPerfMode();
  } else if (perfActive) exitPerfMode();
  dndAutoTitle = lifecycle.titleMatchesDnd(lastForegroundTitle, config);
  let reason = '';
  if (config.dndEnabled) reason = 'manual';
  else if (lifecycle.scheduleActive(config, new Date())) reason = 'quiet hours';
  else if (dndAutoTitle) reason = 'meeting/interview detected';
  else if (config.dndAutoFullscreen !== false && fullscreenTracker.isActive()) {
    reason = 'fullscreen';
  }
  setDnd(!!reason, reason);
}
function startDndTick() {
  if (dndTickTimer) clearInterval(dndTickTimer);
  dndTickTimer = setInterval(() => evaluatePerfAndDnd(), 30000);
  if (dndTickTimer.unref) dndTickTimer.unref();
}

/* Clean close/open: one teardown path for tray Quit, Ctrl+Q, restart,
 * Windows shutdown and session-end. Flushes everything, disposes every
 * module, kills the whole child process tree, releases shortcuts/tray/
 * single-instance lock. External Ollama/ComfyUI are never touched. */
let teardownDone = false;
function teardownAll() {
  if (teardownDone) return;
  teardownDone = true;
  quitting = true;
  flushAllSync(); // config + state + pending prompts + bounds
  try { animationStudio.stop(); } catch (_) {} // queue persisted on disk
  stopBehavior();
  stopWallpaperCursorPoll();
  if (workerw.isAttached()) workerw.detachSync();
  if (voiceLocal) voiceLocal.dispose();
  if (voiceLab) voiceLab.dispose();
  if (brainLocal) brainLocal.abort();
  try { gameCommentary.stop(); } catch (_) {}
  try { imageGen.stop(); } catch (_) {}
  if (watchTogether) { try { watchTogether.stop(); } catch (_) {} }
  stopSuperIdleWatchers();
  try { proactive.stop(); } catch (_) {}
  stopForegroundPolling();
  stopReplyPolling();
  stopActivityPolling();
  if (bridgeProbeTimer) { clearInterval(bridgeProbeTimer); bridgeProbeTimer = null; }
  if (dndTickTimer) { clearInterval(dndTickTimer); dndTickTimer = null; }
  try { fs.unwatchFile(repliesPath()); } catch (_) {}
  globalShortcut.unregisterAll();
  // Release the system-audio loopback before windows die so a successor
  // instance never inherits a held capture endpoint ("capture denied").
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('mocha:music', { action: 'stop', persist: false }); } catch (_) {}
  }
  clearInstancePid();
    updater.dispose(); // pauses update checks; partial downloads resume next launch
  childRegistry.killAllSync(); // XTTS/Piper/whisper/probes: whole tree, verified empty
  if (logger) logger.info('app', 'clean shutdown');
  if (sessionMark) sessionMark.markClean();
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
  for (const w of [ambientWin, setupWin, voiceLabWin, studioWin, wardrobeWin, privacyWin, heroWin, bridgeWin, win]) {
    if (w && !w.isDestroyed()) w.destroy();
  }
  ambientWin = setupWin = voiceLabWin = studioWin = wardrobeWin = privacyWin = heroWin = bridgeWin = win = null;
}
/* quitApp/restartApp/teardownAll defined in v5.4 lifecycle block above. */
function restartApp() {
  flushAllSync();
  markRestarting();
  app.relaunch();
  quitApp();
}
/* Startup health check: bubble ONLY if something actually failed. */
async function startupHealthCheck() {
  const problems = [];
  try { JSON.parse(fs.readFileSync(configPath(), 'utf8')); }
  catch (_) { if (fs.existsSync(configPath())) problems.push('config file unreadable (defaults loaded)'); }
  if (config.spaceUrl && !bridgeReady) {
    // Give the bridge a moment; probe once more before worrying Coffee.
    await probeBridge().catch(() => {});
    if (!bridgeReady) problems.push('bridge not connected (tray → Bridge setup)');
  }
  if (config.brainMode === 'local' && brainLocal) {
    const st = await brainLocal.status().catch(() => null);
    if (!st || !st.running) problems.push('local brain (Ollama) not reachable');
  }
  if (problems.length && !quietMode()) {
    sendRaw('mocha:status', 'Startup check: ' + problems.join('; ') + '. Everything else resumed fine ☕️');
  }
  return problems;
}

/* ---------- clean exit ---------- */
function flushAllSync() {
  if (win && !win.isDestroyed()) {
    const b = win.getBounds();
    state.bounds = { x: b.x, y: b.y };
  }
  saveStateSync();
  savePendingSync();
  saveConfig();
}

function quitApp() {
  if (quitting) return;
  quitting = true;
  flushAllSync();
  stopBehavior();
  stopWallpaperCursorPoll();
  if (workerw.isAttached()) workerw.detachSync();
  if (voiceLocal) voiceLocal.dispose();
  if (voiceLab) voiceLab.dispose();
  if (brainLocal) brainLocal.abort();
  gameCommentary.stop();
  imageGen.stop();
  if (watchTogether) watchTogether.stop();
  stopSuperIdleWatchers();
  try { proactive.stop(); } catch (_) {}
  stopForegroundPolling();
  stopReplyPolling();
  stopActivityPolling();
  if (bridgeProbeTimer) { clearInterval(bridgeProbeTimer); bridgeProbeTimer = null; }
  try { fs.unwatchFile(repliesPath()); } catch (_) {}
  globalShortcut.unregisterAll();
  updater.dispose();
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
  for (const w of [ambientWin, setupWin, voiceLabWin, studioWin, wardrobeWin, heroWin, bridgeWin, win]) {
    if (w && !w.isDestroyed()) w.destroy();
  }
  ambientWin = setupWin = voiceLabWin = studioWin = wardrobeWin = heroWin = bridgeWin = win = null;
  app.quit();
}


/* ---------- v4 music-reactive dancing ----------
 * Renderer asks getDisplayMedia({audio:true, video:true}); this handler
 * answers silently with primary screen + WASAPI loopback (Windows).
 * music.js stops the video track immediately and analyses audio locally
 * only — never recorded, stored, or transmitted. No loopback -> video-only
 * on purpose, renderer detects no-audio-track and offers mic/manual.
 */
let musicState = { running: false, mode: 'off', dancing: false, bpm: null, debug: null };

function installMusicCapture() {
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      if (!sources.length) return callback({});
      const primaryId = String(screen.getPrimaryDisplay().id);
      const source = sources.find((x) => String(x.display_id) === primaryId) || sources[0];
      if (process.platform === 'win32') callback({ video: source, audio: 'loopback' });
      else callback({ video: source });
    } catch (err) {
      console.error('[mocha] music capture handler failed:', err.message);
      callback({});
    }
  }, { useSystemPicker: false });
  // Microphone fallback permission: pet window only. Bridge window is on
  // its own persisted session partition and unaffected.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, cb) => {
    cb(permission === 'media' && (
      (!!win && webContents === win.webContents)
      || (!!ambientWin && webContents === ambientWin.webContents)
      || (!!voiceLabWin && webContents === voiceLabWin.webContents)));
  });
}

function toggleMusicDance() {
  // v6.2.1: the tray toggle flips DANCING only. Her ears stay on either
  // way — with dance off she keeps bouncing to the beat (Coffee's rule:
  // "if i turn dance off, she still bounces to sound"). The persisted
  // musicEnabled flag is the dance gate now; capture start/stop is a
  // session concern (panel source, perf mode, privacy master pause).
  const danceOn = config.musicEnabled === false;
  config.musicEnabled = danceOn;
  saveConfig();
  showPet();
  if (!musicState.running) {
    send('mocha:music', { action: 'start', value: config.musicSource || 'system', persist: false });
  }
  send('mocha:music', { action: 'dance', value: danceOn, persist: false });
  refreshTrayMenu();
}

/* ---------- v4 desktop gremlin: foreground window + movement IPC ---------- */
let gremlinFgTimer = null;
let gremlinFgProc = null;
let gremlinFgInFlight = false;

function foregroundHelperPath() {
  return path.join(__dirname, 'helpers', 'foreground-window.ps1')
    .replace('app.asar', 'app.asar.unpacked');
}

/* ---------- v5.5.24 app peek ----------
 * When the foreground app CHANGES to a regular, non-gaming app, the
 * renderer gets mocha:app-peek and she turns around to look at it,
 * then resumes. Anti-spam + ignore rules all live here:
 *  - ~40s cooldown between peeks.
 *  - Identity is the foreground PROCESS (helper reports processName),
 *    so tab switches inside one app never retrigger. Only a change
 *    from the previous non-own app counts — clicking her window and
 *    clicking back to the same app is not a new app.
 *  - Ignored: her own windows (own process / "Mocha" titles), the
 *    shell/desktop, the lock screen + shell hosts, minimized
 *    windows, fullscreen apps, games (the game-commentary
 *    classifier, incl. unknown-fullscreen), and anything while
 *    perf mode / DND is active. */
const appPeek = { lastAppIdentity: '', lastAt: 0, count: 0, lastApp: '' };
const APP_PEEK_COOLDOWN_MS = 40000;
const APP_PEEK_SHELL_CLASSES = ['Progman', 'WorkerW', '#32769', 'Shell_TrayWnd'];
const APP_PEEK_SKIP_PROCS = [
  'lockapp', 'logonui', 'shellexperiencehost', 'startmenuexperiencehost',
  'searchhost', 'searchapp', 'textinputhost',
];
function appPeekStatus() {
  return {
    enabled: config.appPeekEnabled !== false,
    cooldownMs: APP_PEEK_COOLDOWN_MS,
    count: appPeek.count,
    lastAt: appPeek.lastAt ? new Date(appPeek.lastAt).toISOString() : null,
    lastApp: appPeek.lastApp || null,
  };
}
function appPeekSample(raw, rect) {
  if (config.appPeekEnabled === false || !raw) return;
  const proc = String(raw.processName || '').trim().toLowerCase();
  const className = String(raw.className || '');
  const title = String(raw.title || '');
  // Shell / desktop / minimized: not an app arrival; don't even track.
  if (raw.isDesktop || raw.minimized) return;
  if (APP_PEEK_SHELL_CLASSES.includes(className)) return;
  // Her own windows: same process as the app, or a Mocha-titled window.
  const ownProc = path.basename(process.execPath).replace(/\.exe$/i, '').toLowerCase();
  if (proc && (proc === ownProc || proc === 'electron')) return;
  if (/\bmocha\b/i.test(title)) return;
  // Lock screen + shell hosts are never "an app he opened".
  if (APP_PEEK_SKIP_PROCS.includes(proc)) return;
  // UWP apps share one host process — tell them apart by title.
  const identity = proc === 'applicationframehost'
    ? 'uwp:' + title.toLowerCase()
    : (proc || className.toLowerCase());
  if (!identity) return;
  const changed = identity !== appPeek.lastAppIdentity;
  appPeek.lastAppIdentity = identity;
  if (!changed) return;
  if (perfActive || dndActive) return;
  if (Date.now() - appPeek.lastAt < APP_PEEK_COOLDOWN_MS) return;
  // Fullscreen + games: reuse the game-commentary classifier over the
  // DIP rect (same units as the primary display size).
  try {
    const disp = screen.getPrimaryDisplay().size;
    const verdict = classifyForegroundWindow({
      title, className,
      x: rect && rect.x, y: rect && rect.y,
      width: rect && rect.width, height: rect && rect.height,
      minimized: raw.minimized, isDesktop: raw.isDesktop,
    }, disp);
    if (verdict && (verdict.isGame || verdict.fullscreenLikely)) return;
  } catch (_) { /* classifier hiccup: fall through, fullscreen check below still guards */ }
  if (foregroundIsFullscreen() || fullscreenTracker.isActive()) return;
  appPeek.lastAt = Date.now();
  appPeek.count++;
  appPeek.lastApp = proc || className;
  send('mocha:app-peek', { app: appPeek.lastApp });
}

function pollForegroundWindow() {
  if (quitting) return;
  if (!config.gremlinWindowPerch && !config.gameCommentaryEnabled
      && !config.watchTogetherEnabled
      && config.afkSuperIdleEnabled === false && !(config.musicSuperIdleMinutes > 0)
      && config.perfModeEnabled === false && !config.dndAutoFullscreen
      && !config.dndAutoInterview && config.appPeekEnabled === false) return;
  if (process.platform !== 'win32') return;
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  if (ambientWin && !ambientWin.isDestroyed()) return;
  if (gremlinFgInFlight) return;
  gremlinFgInFlight = true;
  let out = '';
  const proc = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', foregroundHelperPath(),
  ], { windowsHide: true });
  gremlinFgProc = childRegistry.register(proc, 'foreground-window probe');
  const killTimer = setTimeout(() => { try { proc.kill(); } catch (_) {} }, 1800);
  proc.stdout.on('data', (d) => { out += d; });
  proc.on('error', () => { clearTimeout(killTimer); gremlinFgInFlight = false; });
  proc.on('close', () => {
    clearTimeout(killTimer);
    gremlinFgInFlight = false;
    if (gremlinFgProc === proc) gremlinFgProc = null;
    try {
      const line = out.trim().split(/\r?\n/).filter(Boolean).pop();
      if (!line) return;
      const raw = JSON.parse(line);
      let rect = { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
      if (screen.screenToDipRect) rect = screen.screenToDipRect(null, rect);
      lastForegroundRect = rect; // geometry only, for fullscreen heuristic
      lastForegroundTitle = String(raw.title || ''); // local-only DND check
      lastForegroundClass = String(raw.className || '');
      evaluatePerfAndDnd();
      appPeekSample(raw, rect); // v5.5.24: turn-to-look on new regular apps
      // Title stays on this PC: renderer only, never logged or sent anywhere.
      gameCommentary.notifyForegroundWindow(raw); // title stays on this PC
      // v5.6 watch-together: title TEXT only, local only, no screenshots.
      if (watchTogether) watchTogether.notifyForegroundTitle(lastForegroundTitle);
      send('mocha:foreground-window', { ...raw, ...rect });
    } catch (_) { /* one bad sample is fine; next poll retries */ }
  });
}

function startForegroundPolling() {
  stopForegroundPolling();
  if (!config.gremlinWindowPerch && !config.gameCommentaryEnabled
      && !config.watchTogetherEnabled
      && config.afkSuperIdleEnabled === false && !(config.musicSuperIdleMinutes > 0)
      && config.perfModeEnabled === false && !config.dndAutoFullscreen
      && !config.dndAutoInterview && config.appPeekEnabled === false) return;
  gremlinFgTimer = setInterval(pollForegroundWindow,
    Math.max(1000, config.gremlinForegroundPollMs || 2000));
  pollForegroundWindow();
}

function stopForegroundPolling() {
  if (gremlinFgTimer) { clearInterval(gremlinFgTimer); gremlinFgTimer = null; }
  if (gremlinFgProc) { try { gremlinFgProc.kill(); } catch (_) {} gremlinFgProc = null; }
  gremlinFgInFlight = false;
}

function gremlinCommand(command, detail) {
  send('mocha:gremlin', { command, ...(detail || {}) });
}


/* ---------- v5 hardware wave: local voice/brain, image gen, game commentary ---------- */
const { createVoiceLocal } = require('./modules/voice-local');
const { createVoiceLab } = require('./modules/voice-lab');
const { createBrainLocal } = require('./modules/brain-local');
const { createImageGen, registerImageGenIpc } = require('./modules/image-gen');
const {
  createGameCommentary, registerGameCommentaryIpc, makeDesktopCapturerCapture,
  classifyForegroundWindow,
} = require('./modules/game-commentary');
const workerw = require('./modules/wallpaper-workerw');
let voiceLocal = null;
let voiceLab = null;
let brainLocal = null;
let voiceWakeState = { wakeEnabled: false, wakeListening: false };
let brainStatusCache = null;
let wallpaperCursorTimer = null;

function initLocalModules() {
  voiceLocal = createVoiceLocal({ userDataDir: userDataDir(), getConfig: () => config });
  voiceLab = createVoiceLab({
    userDataDir: userDataDir(),
    getConfig: () => config,
    setConfig: (patch) => { Object.assign(config, patch); saveConfig(); },
    send,
    helpersDir: path.join(__dirname, 'helpers'),
  });
  voiceLab.registerIpc(ipcMain, {
    openWindow: openVoiceLab,
    onStatusChanged: () => refreshTrayMenu(),
    // v5.5.22: Voice Lab slider writes config.voiceVolume (the module
    // persists it); this hook pushes it live to the pet renderer.
    onVolumeChanged: (v) => send('mocha:voice-config', { volume: v }),
  });
  brainLocal = createBrainLocal({ userDataDir: userDataDir(), getConfig: () => config });
  voiceLocal.registerIpc(ipcMain, send, {
    onWake: () => {
      showPet();
      state.bubbleVisible = true;
      saveState();
      send('mocha:bubble', true);
      send('mocha:voice', { event: 'welcomeBack', userInitiated: true });
      refreshTrayMenu();
    },
    onState: (s) => {
      const changed = s.wakeListening !== voiceWakeState.wakeListening;
      voiceWakeState = s;
      // Idea batch M (12): voice-local-state snapshots already carry
      // { speaking: event|null, wakeListening } — feed the barge-in watcher.
      if (typeof voiceInterrupt !== 'undefined' && voiceInterrupt) {
        voiceInterrupt.noteSpeaking(s.speaking || null);
        voiceInterrupt.noteWakeListening(!!s.wakeListening);
      }
      if (changed) refreshTrayMenu();
    },
  });
  brainLocal.registerIpc(ipcMain, send);
  brainLocal.status().then((st) => {
    brainStatusCache = st;
    if (st && st.ready && !config.brainModeChosen && config.brainMode !== 'hybrid') {
      config.brainMode = 'hybrid'; saveConfig();
      send('mocha:brain-config', { mode: 'hybrid' });
      send('mocha:quip', 'Ollama detected — Hybrid brain on: quick chat stays local, big stuff goes cloud. Tray → Local brain to change it ☕️');
    }
    refreshTrayMenu();
  }).catch(() => {});
}

const imageGen = createImageGen({
  getConfig: () => config,
  userDataDir,
  send,
  say: (text) => send('mocha:quip', text),
});
registerImageGenIpc(ipcMain, imageGen, {
  openFolder: () => shell.openPath(path.join(userDataDir(), 'generated')),
});

const gameCommentary = createGameCommentary({
  getConfig: () => config,
  send,
  say: (text) => send('mocha:quip', text),
  catParade: (reason) => { showPet(); gremlinCommand('cat-parade', { reason }); },
  captureScreenshot: async () => {
    if (sensorsPaused() || quietMode()) return null;
    lastGameCaptureAt = Date.now();
    return makeDesktopCapturerCapture(desktopCapturer, screen)();
  },
  submitBridgePrompt: (prompt, dataUrl) =>
    handlePrompt(prompt, { name: 'game-commentary.png', dataUrl }),
  isTyping: () => behavior.typing,
  isBridgeReady: () => bridgeReady,
  isAmbientOpen: () => !!(ambientWin && !ambientWin.isDestroyed()),
  displaySize: () => {
    const d = screen.getPrimaryDisplay();
    return { width: d.size.width * d.scaleFactor, height: d.size.height * d.scaleFactor };
  },
});
registerGameCommentaryIpc(ipcMain, gameCommentary);

/* ---------- v5.3 Animation Studio + AFK super-idle + idle moods ----------
 * Studio renders run on Coffee's own GPU via ComfyUI (Wan 2.2 / LTX),
 * queued overnight while AFK. AFK super-idle: long no-input -> ambient.
 * Music super-idle: long continuous music + AFK -> fullscreen dance party.
 * Idle mood profiles decide which ambient she slips into; manual mood
 * overrides auto until changed (tray or Ctrl+Shift+I). */
const { createAnimationStudio, registerAnimationStudioIpc } =
  require('./modules/animation-studio');
const { createAfkSuperIdle } = require('./modules/afk-super-idle');

let lastForegroundRect = null; // for fullscreen-app heuristic (title never stored)
let musicContinuousSince = 0;  // epoch ms music started dancing continuously
let musicGapSince = 0;         // tolerate brief non-dancing gaps (track changes)
let superIdleAmbient = null;   // 'afk' | 'music' | null — ambient WE opened
let superIdleTimer = null;

const PERF_EXCLUDE_RE = /(edge|chrome|firefox|brave|opera|explorer|discord|spotify|code|visual studio|word|excel|powerpoint|outlook|teams|slack|notion|obsidian|terminal|powershell|settings|task manager)/i;
function foregroundIsFullscreen() {
  if (!lastForegroundRect) { perfDebugReason = 'no foreground sample'; return false; }
  const b = screen.getPrimaryDisplay().bounds;
  const r = lastForegroundRect;
  const covers = r.width >= b.width * 0.98 && r.height >= b.height * 0.98;
  if (!covers) { perfDebugReason = 'foreground not fullscreen'; return false; }
  // v5.5.2: browsers/desktop apps maximized != game. Exclude by title/class.
  if (PERF_EXCLUDE_RE.test(lastForegroundTitle) || /Chrome_WidgetWin|MozillaWindowClass|CabinetWClass/.test(lastForegroundClass)) {
    perfDebugReason = 'fullscreen but excluded app (browser/desktop): ' + (lastForegroundClass || 'title match');
    return false;
  }
  perfDebugReason = 'fullscreen non-excluded app (game heuristic)';
  return true;
}
function userBusyReason() {
  if (behavior.typing) return 'typing';
  if (pending.size > 0) return 'prompt pending';
  const gc = gameCommentary.getState();
  if (gc && (gc.manual || gc.active)) return 'game commentary session';
  if (foregroundIsFullscreen()) return 'fullscreen app/game';
  return null;
}
function systemIdleSeconds() {
  try { return powerMonitor.getSystemIdleTime(); } catch (_) { return 0; }
}

const animationStudio = createAnimationStudio({
  getConfig: () => config,
  setConfig: (patch) => { Object.assign(config, patch); saveConfig(); },
  userDataDir,
  send: (channel, payload) => {
    send(channel, payload); // pet renderer (assignments)
    if (studioWin && !studioWin.isDestroyed()) {
      studioWin.webContents.send(channel, payload);
    }
  },
  say: (text) => send('mocha:quip', text),
  assetsDir: assetsDir(),
  getIdleSeconds: systemIdleSeconds,
  isUserBusy: () => !!userBusyReason(),
});
registerAnimationStudioIpc(ipcMain, animationStudio, {
  openWindow: openStudio,
  openFolder: () => shell.openPath(path.join(userDataDir(), 'animations')),
  pickReferenceFile: async () => {
    const res = await dialog.showOpenDialog(studioWin || win, {
      title: 'Pick a reference image of Mocha',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
  },
  // v6.2.0: Studio import — clips Coffee made elsewhere (Viggle, Grok).
  pickImportFile: async () => {
    const res = await dialog.showOpenDialog(studioWin || win, {
      title: 'Import a finished Mocha animation',
      properties: ['openFile'],
      filters: [{ name: 'Videos', extensions: ['mp4', 'webm', 'mov'] }],
    });
    return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
  },
});

/* ---------- v5.6 ideas-W: wardrobe + dream journal + watch-together ----
 * Wardrobe: catalog in modules/wardrobe.js; Wear This persists
 * config.desktopOutfit + quip (honest note in the UI: pet art swaps only
 * when a matching Studio render is assigned — see wardrobeState()).
 * Dreams: <userData>/dreams.json, one entry/night, generated on first
 * launch/activity at/after 03:00 local; template banks seeded by date,
 * local Ollama dream when the brain is ready, template fallback.
 * Watch-together: YouTube-only couch commentary from foreground TITLE
 * text (local only, no screenshots), 45-70s cadence, paused on typing/DND. */
const wardrobeCatalog = require('./modules/wardrobe');
const dreamsModule = require('./modules/dreams');
const { createWatchTogether } = require('./modules/watch-together');
const dreamStore = dreamsModule.createDreamStore({ userDataDir: userDataDir() });
let watchTogether = null;

wardrobeCatalog.registerWardrobeIpc(ipcMain, {
  getConfig: () => config,
  setConfig: (patch) => { Object.assign(config, patch); saveConfig(); },
  say: (text) => send('mocha:quip', text),
  openWindow: openWardrobe,
  getAssignments: () => { try { return animationStudio.assignments(); } catch (_) { return {}; } },
  hasDance: (id) => outfitHasDance(id),
  onWear: (outfit) => {
    // Wear This must DO something: swap the pet's still (and idle
    // presentation in full-body mode) to the outfit's art right now.
    send('mocha:outfit', {
      id: outfit.id,
      stillDataUrl: outfitStillDataUrl(outfit.id),
    });
    scheduleRandomOutfit(); // v5.5.23: manual picks reset the random clock
  },
});
dreamsModule.registerDreamsIpc(ipcMain, dreamStore);

/* ---------- v6.1.4 dance rotation toggles ----------
 * Coffee controls which dances are in the rotation from the Animation
 * Studio's Dance rotation card. The disabled set persists as
 * config.disabledDances and is pushed to the pet renderer via
 * mocha:init + 'mocha:dance-config'; the renderer filters every dance
 * draw (music lanes + manual/forced) and falls back to a lane's full
 * pool if a lane would end up empty. Keys: signature lane state names,
 * plus 'outfit:<id>' for a worn outfit's own dance. */
const SIGNATURE_DANCES = [
  { key: 'dance-mid', name: 'Fluid Dance' },
  { key: 'dance-turn', name: 'Turnaround' },
  { key: 'dance-slow', name: 'Slow Groove' },
  { key: 'dance-grok-2', name: 'Grok Dance 2' },
  { key: 'dance-grok-3', name: 'Grok Dance 3' },
  { key: 'dance-grok-4', name: 'Grok Dance 4' },
  { key: 'dance-grok-5', name: 'Grok Dance 5' },
  { key: 'dance-grok-8', name: 'Grok Dance 8' },
  { key: 'dance-grok-9', name: 'Grok Dance 9' },
  { key: 'dance-grok-10', name: 'Grok Dance 10' },
  { key: 'dance-grok-coffee', name: 'Grok Coffee Cut' },
  { key: 'dance-grok-floor', name: 'Grok Floor Loop (rare)' },
];
function danceToggleState() {
  const disabled = new Set(Array.isArray(config.disabledDances) ? config.disabledDances : []);
  const dances = SIGNATURE_DANCES.map((d) => ({
    key: d.key, name: d.name, group: 'Signature dances', enabled: !disabled.has(d.key),
  }));
  for (const o of wardrobeCatalog.OUTFITS) {
    if (o.id === wardrobeCatalog.DEFAULT_OUTFIT_ID || !outfitHasDance(o.id)) continue;
    const key = 'outfit:' + o.id;
    dances.push({ key, name: o.name + ' Dance', group: 'Outfit dances', enabled: !disabled.has(key) });
  }
  return { dances };
}
ipcMain.handle('mocha:dance-toggles', () => danceToggleState());
ipcMain.handle('mocha:dance-set-disabled', (_e, payload) => {
  const key = payload && String(payload.key || '');
  if (key && danceToggleState().dances.some((d) => d.key === key)) {
    const set = new Set(Array.isArray(config.disabledDances) ? config.disabledDances : []);
    if (payload.disabled) set.add(key); else set.delete(key);
    config.disabledDances = [...set];
    saveConfig();
    send('mocha:dance-config', { disabled: config.disabledDances });
  }
  return danceToggleState();
});

/* ---------- v6.3.0 recovery break ----------
 * Coffee's tired/recovery set: after 1–5 minutes of continuous
 * dancing she takes a water break, sits down to rest, then gets up.
 * The behavior engine lives in the pet renderer (renderer.js,
 * MochaRecovery); main owns the persisted toggle (config.
 * recoveryEnabled, default ON), the Studio Recovery card's data
 * (the seven clips with absolute paths for preview), and wander
 * suppression: while a sequence runs the renderer reports
 * mocha:recovery-active and behaviorPaused() honors it, so she
 * never wanders or pulls mischief mid-break. */
const RECOVERY_CLIPS = [
  { key: 'recovery-water', name: 'Water break', file: 'recovery-water.webm', kind: 'One-shot' },
  { key: 'recovery-sit', name: 'Sit down', file: 'recovery-sit.webm', kind: 'One-shot' },
  { key: 'recovery-breath', name: 'Seated breathing + adjust', file: 'recovery-breath.webm', kind: 'Rest loop' },
  { key: 'recovery-calm', name: 'Seated calm', file: 'recovery-calm.webm', kind: 'Rest loop' },
  { key: 'recovery-drink', name: 'Seated drink', file: 'recovery-drink.webm', kind: 'Occasional event' },
  { key: 'recovery-blink', name: 'Seated blink', file: 'recovery-blink.webm', kind: 'Palate cleanser' },
  { key: 'recovery-getup', name: 'Get up', file: 'recovery-getup.webm', kind: 'One-shot' },
];
function recoveryState() {
  return {
    enabled: config.recoveryEnabled !== false,
    clips: RECOVERY_CLIPS.map((c) => ({
      ...c, path: path.join(__dirname, 'assets', c.file),
    })),
  };
}
ipcMain.handle('mocha:recovery-state', () => recoveryState());
ipcMain.handle('mocha:recovery-set-enabled', (_e, payload) => {
  config.recoveryEnabled = !!(payload && payload.enabled);
  saveConfig();
  send('mocha:recovery-config', { enabled: config.recoveryEnabled });
  return recoveryState();
});
let recoverySequenceActive = false;
ipcMain.on('mocha:recovery-active', (_e, payload) => {
  recoverySequenceActive = !!(payload && payload.active);
});

watchTogether = createWatchTogether({
  getConfig: () => config,
  send, // emits 'mocha:watch' — renderer shows it as a speech quip
  isTyping: () => behavior.typing,
  isQuiet: () => quietMode(),
  isPaused: () => sensorsPaused(),
});

let dreamCheckInFlight = false;
async function maybeGenerateDream() {
  if (dreamCheckInFlight || quitting) return;
  dreamCheckInFlight = true;
  try {
    const store = dreamStore.load();
    const now = new Date();
    const today = dreamsModule.localDateStr(now);
    if (dreamsModule.dreamDue(store, now)) {
      let entry = null;
      // Optional local-brain dream: only when Ollama is actually ready.
      // 20s ceiling; ANY failure falls back to the date-seeded template.
      try {
        const st = brainLocal ? await brainLocal.status() : null;
        if (st && st.ready) {
          const res = await Promise.race([
            brainLocal.chat(
              'Invent ONE short, whimsical dream you (Mocha) had last night '
              + 'about life on Coffee\'s desktop — taskbar, wallpaper, his '
              + 'games, Orlando, your outfits. 2-3 sentences, first person, '
              + 'funny and a little surreal. No preamble, just the dream.',
              { fresh: true, temperature: 1.0 }),
            new Promise((resolve) => setTimeout(
              () => resolve({ ok: false, error: 'timeout' }), 20000)),
          ]);
          const text = res && res.ok ? String(res.text || '').trim() : '';
          if (text.length >= 30) {
            entry = { date: today, text: text.slice(0, 1200), source: 'ollama' };
          }
        }
      } catch (_) { /* template fallback below */ }
      if (!entry) entry = dreamsModule.templateDream(today);
      dreamStore.addEntry(entry);
    }
    // Morning quip, exactly once per date (claimed + persisted first).
    const claim = dreamStore.claimMorningQuip(today);
    if (claim && !quietMode()) {
      const text = String(claim.text || '');
      const short = text.length > 220 ? text.slice(0, 217).trimEnd() + '…' : text;
      send('mocha:quip', 'I dreamed… ' + short
        + ' 🌙 (full entry in my dream journal — tray → Wardrobe)');
    }
  } catch (_) { /* dreams must never break launch */ } finally {
    dreamCheckInFlight = false;
  }
}

/* Idle mood profiles: which ambient she slips into when super-idle fires. */
const IDLE_MOODS = ['auto', 'dance', 'cozy', 'scenes', 'cheeks', 'off'];
const MOOD_LABELS = {
  auto: 'Auto (context decides)',
  dance: 'Dance Party ♪',
  cozy: 'Cozy / Sleepy',
  scenes: 'Ambient Scenes',
  cheeks: 'Cheeks Squished',
  off: 'Off (never auto-ambient)',
};
function musicContinuousMinutes() {
  return musicContinuousSince
    ? (Date.now() - musicContinuousSince) / 60000 : 0;
}
function effectiveMood(trigger) {
  const mood = IDLE_MOODS.includes(config.idleMood) ? config.idleMood : 'auto';
  if (mood !== 'auto') return mood;
  if (trigger === 'music') return 'dance';
  const need = config.musicSuperIdleMinutes || 0;
  if (need > 0 && musicState.dancing && musicContinuousMinutes() >= need) {
    return 'dance';
  }
  return 'cozy';
}
/* Ambient prefs override for the active super-idle mood (read by
 * ambientPrefs()); manual Ambient Mode keeps Coffee's normal prefs. */
function moodAmbientPrefs() {
  if (!superIdleAmbient) return {};
  const mood = effectiveMood(superIdleAmbient);
  switch (mood) {
    case 'dance':
      return { mood, superIdle: true, moodScene: 'danceroom', moodLock: true, random: false,
        particles: true, sleepTimerMin: 0 };
    case 'cozy':
      return { mood, superIdle: true, moodScene: '', moodLock: false, random: true };
    case 'scenes':
      return { mood, superIdle: true, moodScene: '', moodLock: false, random: true };
    case 'cheeks':
      return { mood, superIdle: true, moodScene: 'cheeks', moodLock: true, random: false };
    default:
      return { mood };
  }
}
function enterSuperIdleAmbient(trigger) {
  /* Automated openers stand down when ANY fullscreen experience
   * is open — including the Aquarium (6.4.1 Defect 5). The
   * Aquarium IS an AFK surface: a user watching it has already
   * reached the AFK destination, so the sleep scenes must never
   * replace it just because the mouse went quiet. (v6.4.0 checked
   * only the ambient window here, so the AFK/music super-idle
   * fired openAmbient() straight over the aquarium.) */
  if (fullscreenExperiences.autoOpenBlocked(openExperiences())) return false;
  if (effectiveMood(trigger) === 'off') return false;
  superIdleAmbient = trigger;
  openAmbient();
  refreshTrayMenu();
  return true;
}
function exitSuperIdleAmbient(reason) {
  if (!superIdleAmbient) return;
  superIdleAmbient = null;
  closeAmbient(); // ambient 'closed' handler returns the floating pet
  refreshTrayMenu();
}

const afkSuperIdle = createAfkSuperIdle({
  getConfig: () => config,
  setConfig: (patch) => { Object.assign(config, patch); saveConfig(); },
  powerMonitor,
  enterAmbient: () => enterSuperIdleAmbient('afk'),
  exitAmbient: () => exitSuperIdleAmbient('afk-wake'),
  /* The module's "ambient open" means "a fullscreen experience
   * surface is already up" — since 6.4.1 that includes the
   * Aquarium (Defect 5). Wiring it ambient-only in v6.4.0 made
   * the aquarium invisible to the AFK logic, which then fired
   * the sleep scenes over it. The module only ever EXITS
   * ambient it opened itself (its own state machine), so
   * reporting the aquarium here can never make it close one. */
  isAmbientOpen: () => fullscreenExperiences.autoOpenBlocked(openExperiences()),
  isBusy: () => {
    const reason = userBusyReason();
    if (reason) return { busy: true, reason };
    // Music dancing is NOT busy for AFK: auto mood turns it into the
    // dance party instead of sleepy ambient. Manual cozy/scenes/cheeks
    // still respect "never interrupt the dance".
    if (musicState.dancing && effectiveMood('afk') !== 'dance') {
      return { busy: true, reason: 'music dancing' };
    }
    if (effectiveMood('afk') === 'off') return { busy: true, reason: 'mood off' };
    return { busy: false };
  },
  send,
  say: (text) => send('mocha:quip', text),
});

/* ---------- Idea batch M: boss key / proactive / thoughts / mail /
 * deep sleep / voice interruption (modules/ideas-m.js) ----------
 * All decisions live in the module; this block only wires Electron
 * objects (windows, tray, shortcuts, powerMonitor) into it. */
const ideasM = require('./modules/ideas-m');
let lastScreenContext = null; // last local-vision quip text (8a screen-context)

const bossKey = ideasM.createBossKey({
  log: (tag, msg, extra) => { if (logger) logger.info(tag, msg, extra || {}); },
  onHide: () => {
    // Snapshot already captured by toggle(); hide pet+bubble, then ambient.
    if (win && !win.isDestroyed() && win.isVisible()) win.hide();
    if (ambientWin && !ambientWin.isDestroyed()) closeAmbient(); // closed handler respects bossKey
  },
  onRestore: (snap) => {
    if (snap.petVisible !== false) showPet();
    if (state.bubbleVisible) send('mocha:bubble', true);
    if (snap.ambientOpen) openAmbient();
    refreshTrayMenu();
  },
});
function toggleBossKey() {
  const res = bossKey.toggle({
    petVisible: !!(win && !win.isDestroyed() && win.isVisible()),
    bubbleVisible: !!state.bubbleVisible,
    ambientOpen: !!(ambientWin && !ambientWin.isDestroyed()),
  });
  if (logger) logger.info('boss-key', res.hidden ? 'hidden (Ctrl+Alt+B)' : 'restored (Ctrl+Alt+B)');
  refreshTrayMenu();
  return res;
}

const mailWatcher = ideasM.createMailWatcher({
  onMail: (hit) => {
    if (config.mailSignalEnabled === false) return;
    if (logger) logger.info('mail', `'We got mail' — ${hit.kind}: ${hit.matched}`, hit);
    // Renderer renders the envelope later (batch R); event + log for now.
    send('mocha:mail', hit);
    // Milestone burst hook (existing patterns): milestone animation +
    // cat parade. send() already holds celebrations under DND/perf.
    send('mocha:animate', { state: 'milestone', manual: true });
    if (config.gremlinCatParadeOnReply !== false) gremlinCommand('cat-parade', { reason: 'mail-' + hit.kind });
    // Voice hook (existing pattern): 'recruiter' is a renderer voice event.
    if (hit.kind === 'offer' || hit.kind === 'interview') {
      send('mocha:voice', { event: 'recruiter', text: `We got mail — ${hit.label} Check the bubble, Coffee.` });
    }
  },
});

const proactive = ideasM.createProactive({
  getConfig: () => config,
  sendQuip: (text) => send('mocha:quip', text), // renderer voices quips (idle event)
  sendThought: (payload) => sendRaw('mocha:thought', payload), // control/data event: bypass DND hold
  log: (tag, msg, extra) => { if (logger) logger.info(tag, msg, extra || {}); },
  getContext: () => {
    const hour = new Date().getHours();
    const voiceQuiet = config.voiceQuietHours !== false && (hour >= 23 || hour < 7);
    let gc = null;
    try { gc = gameCommentary.getState(); } catch (_) {}
    return {
      hour,
      pendingCount: pending.size,
      unreadCount: state.unreadCount || 0,
      typing: !!behavior.typing,
      quiet: quietMode() || voiceQuiet,
      perf: perfActive,
      fullscreenOrGame: foregroundIsFullscreen() || !!(gc && (gc.manual || gc.active)),
      // No main-process weather cache exists (weather lives in the
      // renderer, localStorage-cached) — null = module skips weather quips.
      weather: null,
      visionText: lastScreenContext,
      bossHidden: bossKey.isHidden(),
      petVisible: !!(win && !win.isDestroyed() && win.isVisible()),
    };
  },
});

const deepSleep = ideasM.createDeepSleep({
  getConfig: () => config,
  getIdleSec: systemIdleSeconds,
  log: (tag, msg, extra) => { if (logger) logger.info(tag, msg, extra || {}); },
  onDeepSleep: ({ idleSec }) => {
    // Once per 3h+ idle stretch (module guarantees once): sleepy state +
    // a single goodnight bubble. The 90-min AFK ambient flow above is
    // untouched — this only adds the deeper threshold on top of it.
    // v5.5.11: the idle animation engine pauses in deep sleep too.
    sendRaw('mocha:privacy', { dnd: dndActive, perf: perfActive, deepSleep: true });
    send('mocha:animate', { state: 'sleepy', manual: true });
    send('mocha:quip', 'Three hours quiet… I\'m calling it. Goodnight, Coffee 🌙 I\'ll be right here when you\'re back.');
    setActivity('sleepy');
    if (logger) logger.info('deep-sleep', 'goodnight sent', { idleSec });
  },
});

/* v5.5.22 phone check: after 30 min of system idle she goes on her
 * phone (renderer plays intro → seamless reading loop) until real input
 * returns; on exit the renderer plays the put-away + welcome-back
 * stretch. Layers UNDER the 90-min AFK ambient and the 3h deep sleep —
 * canEnter refuses to start while she is busy, dancing, in perf mode,
 * or while an ambient window owns the screen. The clip segments ship as
 * assets/idle-phone-*.webm; until they exist the state never triggers. */
const phoneCheck = ideasM.createPhoneCheck({
  getConfig: () => config,
  getIdleSec: systemIdleSeconds,
  log: (tag, msg, extra) => { if (logger) logger.info(tag, msg, extra || {}); },
  canEnter: () => {
    try {
      if (perfActive || pending.size > 0) return false;
      if (musicState && musicState.dancing) return false;
      if (superIdleAmbient) return false;
      if (ambientWin && !ambientWin.isDestroyed()) return false;
      return fs.existsSync(path.join(assetsDir(), 'idle-phone-loop.webm'));
    } catch (_) { return false; }
  },
  onEnter: ({ idleSec }) => {
    sendRaw('mocha:phone-check', { active: true });
    if (logger) logger.info('phone-check', 'on her phone', { idleSec });
  },
  onExit: ({ idleSec }) => {
    sendRaw('mocha:phone-check', { active: false });
    if (logger) logger.info('phone-check', 'welcome back', { idleSec });
  },
});

const voiceInterrupt = ideasM.createVoiceInterrupt({
  getConfig: () => config,
  log: (tag, msg, extra) => { if (logger) logger.info(tag, msg, extra || {}); },
  // No main-process TTS stop/abort hook exists (playback is renderer-side:
  // MochaVoice.stop / mochaVoiceLocal.stopSpeaking) — return false and let
  // the mocha:voice-interrupt event carry it; batch R stops speech there.
  stopSpeech: () => false,
  emitInterrupt: (payload) => sendRaw('mocha:voice-interrupt', payload),
});
/* Speech energy reaches main here (renderer mic analyser, batch R) or
 * from any future wake pipeline calling voiceInterrupt.noteEnergy(). */
ipcMain.on('mocha:voice-energy', (_e, payload) => {
  if (payload && typeof payload === 'object') voiceInterrupt.noteEnergy(payload);
});
/* v5.5.22: the renderer's asset framing classifications (full-body vs
 * waist-up per clip) persist in state and ride the diagnostic bundle. */
ipcMain.on('mocha:asset-framing', (_e, payload) => {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    state.assetFraming = payload;
    saveState();
  }
});
/* v5.5.23: loop-region table + live cycle counts from the renderer. */
ipcMain.on('mocha:loop-report', (_e, payload) => {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    state.loopReport = payload;
  }
});

/* Music super-idle + wake watcher (30s tick):
 * - continuous dancing >= musicSuperIdleMinutes AND system idle >= 5 min
 *   AND not busy AND mood allows -> fullscreen dance party.
 * - while super-idle ambient is up: any input (idle resets) wakes her;
 *   music stopping exits a music-triggered dance party gracefully. */
function superIdleTick() {
  if (quitting || perfActive || dndActive) return;
  const idleSec = systemIdleSeconds();
  if (superIdleAmbient) {
    // AFK-triggered ambient wake is owned by the afk module (its own
    // welcome stretch/quip + cooldown); this watcher owns music-triggered.
    if (superIdleAmbient === 'music' && idleSec < 5) { // input happened
      exitSuperIdleAmbient('input');
      if (afkSuperIdle.notifyInput) afkSuperIdle.notifyInput();
      send('mocha:animate', { state: 'waking', manual: true });
      send('mocha:quip', 'There he is ☕️ I kept the party going for you.');
      return;
    }
    if (superIdleAmbient === 'music' && !musicState.dancing
        && musicGapSince && Date.now() - musicGapSince > 120000) {
      exitSuperIdleAmbient('music-stopped');
      send('mocha:quip', 'Music stopped, party paused. I\'m right here ☕️');
    }
    return;
  }
  const needMin = config.musicSuperIdleMinutes || 0;
  if (needMin <= 0 || !musicState.dancing) return;
  if (musicContinuousMinutes() < needMin) return;
  if (idleSec < 300) return; // Coffee is around; pet dance is enough
  if (userBusyReason()) return;
  if (ambientWin && !ambientWin.isDestroyed()) return;
  if (aquariumWin && !aquariumWin.isDestroyed()) return; // Aquarium is an AFK surface — stand down (6.4.1 Defect 5)
  if (effectiveMood('music') !== 'dance') return;
  send('mocha:quip', 'Music\'s been going a while… taking this fullscreen ♪');
  enterSuperIdleAmbient('music');
}
function startSuperIdleWatchers() {
  if (superIdleTimer) clearInterval(superIdleTimer);
  superIdleTimer = setInterval(superIdleTick, 30000);
  if (afkSuperIdle.start) afkSuperIdle.start();
  if (deepSleep.start) deepSleep.start(); // batch M 4b: 3h deep-sleep watcher
  if (phoneCheck.start) phoneCheck.start(); // v5.5.22: 30-min phone-check watcher
  if (animationStudio.start) animationStudio.start(); // overnight scheduler
  scheduleRandomOutfit(); // v5.5.23: random outfit switching (30min–3h)
}
function stopSuperIdleWatchers() {
  if (superIdleTimer) { clearInterval(superIdleTimer); superIdleTimer = null; }
  if (afkSuperIdle.stop) afkSuperIdle.stop();
  if (deepSleep.stop) deepSleep.stop();
  if (phoneCheck.stop) phoneCheck.stop();
  if (animationStudio.stop) animationStudio.stop();
  if (randomOutfit.timer) { clearTimeout(randomOutfit.timer); randomOutfit.timer = null; }
}

/* ---------- v5.5.23 random outfit switching (Coffee's spec) ----------
 * She changes outfits on her own: each gap is drawn randomly between
 * 30 minutes and 3 hours. Only UNLOCKED outfits join the pool — a fit
 * needs both its dance (the standing gate) and its idle shipped.
 * Manual Wear This picks reset the clock. Switches are silent (no
 * quip spam) and logged for the diagnostic bundle. */
const randomOutfit = { timer: null, nextAt: null };
function randomOutfitPool() {
  try {
    return wardrobeCatalog.OUTFITS
      .filter((o) => outfitHasDance(o.id)
        && (o.id === wardrobeCatalog.DEFAULT_OUTFIT_ID
          || assetExists(path.join('outfits', o.id + '-idle.webm'))))
      .map((o) => o.id);
  } catch (_) { return [wardrobeCatalog.DEFAULT_OUTFIT_ID]; }
}
function randomOutfitStatus() {
  return {
    enabled: config.randomOutfitSwitch !== false,
    nextAt: randomOutfit.nextAt,
    pool: randomOutfitPool(),
    log: (state.randomOutfitLog || []).slice(-20),
  };
}
function scheduleRandomOutfit() {
  if (randomOutfit.timer) { clearTimeout(randomOutfit.timer); randomOutfit.timer = null; }
  randomOutfit.nextAt = null;
  if (config.randomOutfitSwitch === false) return;
  const ms = Math.round((30 + Math.random() * 150) * 60000); // 30min–3h
  randomOutfit.nextAt = Date.now() + ms;
  randomOutfit.timer = setTimeout(doRandomOutfitSwitch, ms);
  if (randomOutfit.timer.unref) randomOutfit.timer.unref();
}
function doRandomOutfitSwitch() {
  randomOutfit.timer = null;
  try {
    if (typeof quietMode === 'function' && quietMode()) { scheduleRandomOutfit(); return; }
    const current = wardrobeCatalog.normalizeOutfitId(config.desktopOutfit);
    const pool = randomOutfitPool().filter((id) => id !== current);
    if (pool.length) {
      const id = pool[Math.floor(Math.random() * pool.length)];
      const res = wardrobeCatalog.wearOutfit(id, {
        setConfig: (patch) => { Object.assign(config, patch); saveConfig(); },
        hasDance: (oid) => outfitHasDance(oid),
      });
      if (res && res.ok) {
        send('mocha:outfit', { id, stillDataUrl: outfitStillDataUrl(id) });
        state.randomOutfitLog = [...(state.randomOutfitLog || []),
          { at: new Date().toISOString(), id }].slice(-20);
        saveState();
      }
    }
  } catch (_) { /* a failed switch must never break the watcher chain */ }
  scheduleRandomOutfit();
}
function cycleIdleMood() {
  const cur = IDLE_MOODS.includes(config.idleMood) ? config.idleMood : 'auto';
  const next = IDLE_MOODS[(IDLE_MOODS.indexOf(cur) + 1) % IDLE_MOODS.length];
  config.idleMood = next;
  saveConfig();
  showPet();
  send('mocha:quip', `Idle mood: ${MOOD_LABELS[next]} ✦`);
  refreshTrayMenu();
}

ipcMain.on('mocha:game-commentary-set-enabled', (_e, enabled) => {
  config.gameCommentaryEnabled = !!enabled;
  saveConfig();
  gameCommentary.refresh();
  if (config.gameCommentaryEnabled) startForegroundPolling();
  refreshTrayMenu();
});
ipcMain.on('mocha:brain-save', (_e, patch) => {
  if (!patch || typeof patch !== 'object') return;
  if (['cloud', 'local', 'hybrid'].includes(patch.brainMode)) { config.brainMode = patch.brainMode; config.brainModeChosen = true; }
  if (typeof patch.brainModel === 'string') config.brainModel = patch.brainModel;
  if (typeof patch.brainVisionModel === 'string') config.brainVisionModel = patch.brainVisionModel;
  saveConfig();
  refreshTrayMenu();
});
ipcMain.on('mocha:music-energy', (_e, energy) => {
  if (ambientWin && !ambientWin.isDestroyed()) {
    ambientWin.webContents.send('mocha:wallpaper-music', energy);
  }
});

/* Face-tracking model first-run download (~14MB, hash-verified, local only). */
const FACE_MODEL_FILES = [
  ['vision_bundle.mjs',
   'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs'],
  ['wasm/vision_wasm_internal.js',
   'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_internal.js'],
  ['wasm/vision_wasm_internal.wasm',
   'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_internal.wasm'],
  ['face_landmarker.task',
   'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'],
];
const FACE_MODEL_SHA256 =
  '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff';
function downloadFile(url, dest, onBytes) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(downloadFile(res.headers.location, dest, onBytes));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode + ' for ' + url));
      }
      const total = Number(res.headers['content-length']) || 0;
      let seen = 0;
      const out = fs.createWriteStream(dest + '.part');
      res.on('data', (chunk) => { seen += chunk.length; onBytes(seen, total); });
      res.pipe(out);
      out.on('finish', () => out.close(() => {
        // Tolerant rename: ensure the target dir exists and retry once on
        // transient Windows FS/AV locks. A failed model download must
        // reject (fail soft), never throw uncaught and crash the app.
        try {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.renameSync(dest + '.part', dest);
          resolve();
        } catch (e1) {
          try {
            fs.renameSync(dest + '.part', dest);
            resolve();
          } catch (e2) {
            try { fs.unlinkSync(dest + '.part'); } catch (_) {}
            reject(e2);
          }
        }
      }));
      out.on('error', reject);
      res.on('error', reject);
    }).on('error', reject);
  });
}
ipcMain.handle('mocha:face-model-ensure', async (event) => {
  const dir = path.join(userDataDir(), 'models', 'mediapipe');
  fs.mkdirSync(path.join(dir, 'wasm'), { recursive: true });
  let done = 0;
  for (const [rel, url] of FACE_MODEL_FILES) {
    const dest = path.join(dir, rel);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) { done++; continue; }
    await downloadFile(url, dest, (seen, total) => {
      const pct = Math.round(((done + (total ? seen / total : 0))
        / FACE_MODEL_FILES.length) * 100);
      event.sender.send('mocha:face-model-progress', { pct, file: rel });
    });
    done++;
  }
  const hash = crypto.createHash('sha256')
    .update(fs.readFileSync(path.join(dir, 'face_landmarker.task')))
    .digest('hex');
  if (hash !== FACE_MODEL_SHA256) {
    throw new Error('face_landmarker.task SHA-256 mismatch — refusing to load');
  }
  const { pathToFileURL } = require('url');
  return {
    bundleUrl: pathToFileURL(path.join(dir, 'vision_bundle.mjs')).href,
    wasmPath: pathToFileURL(path.join(dir, 'wasm')).href,
    modelPath: pathToFileURL(path.join(dir, 'face_landmarker.task')).href,
  };
});

function startWallpaperCursorPoll(display) {
  stopWallpaperCursorPoll();
  wallpaperCursorTimer = setInterval(() => {
    if (!ambientWin || ambientWin.isDestroyed()) return stopWallpaperCursorPoll();
    const p = screen.getCursorScreenPoint();
    const b = display.bounds;
    ambientWin.webContents.send('mocha:wallpaper-cursor', {
      x: (p.x - b.x) / b.width, y: (p.y - b.y) / b.height,
    });
  }, 50);
}
function stopWallpaperCursorPoll() {
  if (wallpaperCursorTimer) clearInterval(wallpaperCursorTimer);
  wallpaperCursorTimer = null;
}

/* ---------- IPC ---------- */
ipcMain.handle('mocha:init', () => ({
  assetsDir: assetsDir(),
  assetCheck: assetSelfCheck(),
  stillDataUrl: outfitStillDataUrl(config.desktopOutfit)
    || assetDataUrl('mocha-still.webp', 'image/webp'),
  outfitId: wardrobeCatalog.normalizeOutfitId(config.desktopOutfit),
  size: state.size,
  bubbleVisible: state.bubbleVisible,
  layout: { fullBody: config.fullBody !== false, scale: state.scale, stageHeight: petWindowSize().stageHeight },
  bridgeConfigured: !!(config.spaceUrl || config.bridgeUrl),
  bridgeReady,
  spaceUrl: config.spaceUrl,
  pendingCount: pending.size,
  screenAware: !!config.screenAware,
  music: {
    enabled: config.musicEnabled !== false,
    source: config.musicSource || 'system',
    sensitivity: typeof config.musicSensitivity === 'number' ? config.musicSensitivity : 0.6,
    manualBpm: config.musicManualBpm || null,
  },
  gremlin: {
    enabled: config.gremlinEnabled !== false,
    windowPerch: config.gremlinWindowPerch !== false,
    mischief: config.mischief,
    catParadeOnReply: config.gremlinCatParadeOnReply !== false,
  },
  goose: { // GOOSE MODE: strict === true, so anything but an explicit
    // persisted opt-in keeps chaos off.
    enabled: config.gooseModeEnabled === true,
    minMs: Math.max(1, Number(config.gooseMinMinutes) || 3) * 60000,
    maxMs: Math.max(1, Number(config.gooseMaxMinutes) || 7) * 60000,
  },
  voice: {
    enabled: config.voiceEnabled !== false,
    volume: typeof config.voiceVolume === 'number' ? config.voiceVolume : 0.5,
    quietHours: config.voiceQuietHours !== false,
  },
  weatherWindow: config.weatherWindow !== false,
  voiceLocal: {
    wakeEnabled: config.voiceWakeWordEnabled === true,
    status: voiceLocal ? voiceLocal.status() : null,
  },
  voiceLab: {
    status: voiceLab ? voiceLab.status() : null,
  },
  brain: { mode: ['local','hybrid'].includes(config.brainMode) ? config.brainMode : 'cloud' },
  imageGen: imageGen.getStatus(),
  gameCommentary: gameCommentary.getState(),
  wardrobe: { outfit: wardrobeCatalog.normalizeOutfitId(config.desktopOutfit) },
  watchTogether: watchTogether ? watchTogether.getState() : { enabled: false },
  studioAssignments: (() => { try { return animationStudio.assignments(); } catch (_) { return {}; } })(),
  // v6.2.0: full clip-library inventory; source marks renders vs imports
  // (v6.2.0 Studio import), keyStatus rides along for imported clips.
  studioClips: (() => { try {
    return animationStudio.listHistory().map((e) => ({
      id: e.jobId || e.id,
      file: e.outputFile || e.file || null,
      source: e.source || 'render',
      originalName: e.originalName || null,
      keyed: e.keyed != null ? !!e.keyed : null,
      keyStatus: e.keyStatus || null,
      alphaShare: typeof e.alphaShare === 'number' ? e.alphaShare : null,
      assignedState: e.assignedState || null,
      rejected: !!e.rejected,
    }));
  } catch (_) { return []; } })(),
  activity: {
    status: activity.status, label: activity.label,
    pendingCount: pending.size, unreadCount: state.unreadCount || 0,
    tasks: taskList(),
  },
  unreadCount: state.unreadCount || 0,
  ideasM: { // batch M status snapshot (renderer styling lands in batch R)
    bossHidden: bossKey.isHidden(),
    proactive: proactive.status(),
    deepSleep: deepSleep.status(),
    voiceInterrupt: voiceInterrupt.status(),
    mailSignalEnabled: config.mailSignalEnabled !== false,
  },
  privacy: { masterPause: sensorsPaused(), dnd: dndActive, perf: perfActive },
  idleAnim: {
    enabled: config.idleAnimEnabled !== false,
    minSec: Number(config.idleAnimMinSec) || 20,
    maxSec: Number(config.idleAnimMaxSec) || 60,
  },
  danceDisabled: Array.isArray(config.disabledDances) ? config.disabledDances : [],
  recoveryEnabled: config.recoveryEnabled !== false, // v6.3.0
  confettiDots: config.confettiDots === true,
  speechBubbleSeconds: [5,8,15,60,300,0].includes(config.speechBubbleSeconds) ? config.speechBubbleSeconds : 8,
}));

ipcMain.on('mocha:bubble-height', (_e, h) => {
  const v = Math.round(Number(h) || 0);
  if (v > 40 && Math.abs(v - measuredBubbleH) > 2) {
    measuredBubbleH = Math.min(geometry.MAX_BUBBLE_H, v);
    if (state.bubbleVisible) resizePetWindow();
  }
});
ipcMain.handle('mocha:send-prompt', async (_e, payload) => {
  // v1 sent a bare string; v2 sends { text, image: {name, dataUrl} | null }.
  const text = typeof payload === 'string'
    ? payload.trim()
    : String((payload && payload.text) || '').trim();
  const image = payload && typeof payload === 'object' ? payload.image : null;
  if (!text && !image) return { ok: false };
  const id = await handlePrompt(text || 'Look at this image and tell me what you see, Coffee-style.', image);
  setActivity('thinking');
  return { ok: true, id };
});
ipcMain.on('mocha:read', () => markAllRead());

ipcMain.on('mocha:open-muse', openMuse);
ipcMain.on('mocha:toggle-bubble', () => toggleBubble());
ipcMain.on('mocha:quit', quitApp);
ipcMain.on('mocha:drag', (_e, delta) => {
  behavior.lastInteractionAt = Date.now();
  if (behavior.mode === 'gremlin') behavior.mode = 'perch';
  cancelMovement();
  if (!win) return;
  const b = win.getBounds();
  win.setBounds({ ...b, x: Math.round(b.x + delta.dx), y: Math.round(b.y + delta.dy) });
});
ipcMain.on('mocha:typing', (_e, t) => { behavior.typing = !!(t && (t.focused || t.hasText)); });
ipcMain.on('mocha:interacted', () => { behavior.lastInteractionAt = Date.now(); });
ipcMain.on('mocha:drag-end', () => {
  behavior.lastInteractionAt = Date.now();
  if (!win) return;
  const b = win.getBounds();
  state.bounds = { x: b.x, y: b.y };
  saveState();
});
ipcMain.on('mocha:context-menu', () => { buildMenu().popup({ window: win }); });

/* v4 music + gremlin IPC */
ipcMain.on('mocha:music-save', (_e, patch) => {
  if (!patch || typeof patch !== 'object') return;
  if (typeof patch.musicEnabled === 'boolean') config.musicEnabled = patch.musicEnabled;
  if (['system', 'mic', 'manual'].includes(patch.musicSource)) config.musicSource = patch.musicSource;
  if (typeof patch.musicSensitivity === 'number') {
    config.musicSensitivity = Math.min(1, Math.max(0, patch.musicSensitivity));
  }
  if (patch.musicManualBpm === null || typeof patch.musicManualBpm === 'number') {
    config.musicManualBpm = patch.musicManualBpm;
  }
  saveConfig();
});
ipcMain.on('mocha:music-state-report', (_e, report) => {
  if (!report || typeof report !== 'object') return;
  const next = {
    running: !!report.running,
    mode: String(report.mode || 'off'),
    dancing: !!report.dancing,
    bpm: typeof report.bpm === 'number' ? report.bpm : null,
    debug: (report.debug && typeof report.debug === 'object') ? report.debug : musicState.debug,
  };
  const changed = next.running !== musicState.running
    || next.mode !== musicState.mode
    || next.dancing !== musicState.dancing
    || Math.round(next.bpm || 0) !== Math.round(musicState.bpm || 0);
  musicState = next;
  // v5.5.11 Dance Room: the ambient window previously only received the
  // wallpaper GL energy feed ({bass, energy} — no dancing flag, no BPM),
  // so danceRoomOnMusic could never see "playing" and the overlay idled
  // forever. Relay the pet's authoritative music state instead: the room
  // dances exactly when the pet dances, idle sway only when silent.
  if (changed && ambientWin && !ambientWin.isDestroyed()) {
    ambientWin.webContents.send('mocha:wallpaper-music', {
      dancing: next.dancing, playing: next.dancing,
      running: next.running, bpm: next.bpm,
    });
  }
  // v5.3 music super-idle: track continuous dancing (60s gap tolerance
  // for track changes / breakdowns before the clock resets).
  if (next.dancing) {
    if (!musicContinuousSince) musicContinuousSince = Date.now();
    musicGapSince = 0;
  } else if (musicContinuousSince) {
    if (!musicGapSince) musicGapSince = Date.now();
    if (Date.now() - musicGapSince > 60000) {
      musicContinuousSince = 0;
      musicGapSince = 0;
    }
  }
  if (changed) refreshTrayMenu();
});
ipcMain.on('mocha:gremlin-move-to', (_e, p) => {
  if (!win || win.isDestroyed() || !p) return;
  const x = Math.round(Number(p.x));
  const y = Math.round(Number(p.y));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  behavior.mode = 'gremlin';
  behavior.lastInteractionAt = Date.now();
  const b = win.getBounds();
  const area = screen.getDisplayMatching({ ...b, x, y }).bounds;
  const cx = Math.min(Math.max(x, area.x - b.width + 80), area.x + area.width - 80);
  const cy = Math.min(Math.max(y, area.y - b.height + 90), area.y + area.height - 80);
  const duration = Math.min(2000, Math.max(60, Number(p.durationMs) || 900));
  moveWindowTo(cx, cy, duration);
});
ipcMain.on('mocha:gremlin-return-home', () => {
  behavior.mode = 'perch';
  perchOnTaskbar(false);
});
ipcMain.handle('mocha:gremlin-pet-bounds', () =>
  (win && !win.isDestroyed() ? win.getBounds() : null));
ipcMain.handle('mocha:gremlin-cursor', () => screen.getCursorScreenPoint());


/* setup window IPC */
ipcMain.handle('mocha:setup-init', () => ({
  spaceUrl: config.spaceUrl,
  bridgeReady,
}));
ipcMain.handle('mocha:setup-save', async (_e, url) => {
  const clean = String(url || '').trim();
  if (!/^https?:\/\//i.test(clean)) {
    return { ok: false, error: 'That does not look like a URL (needs https://…).' };
  }
  config.spaceUrl = clean;
  saveConfig();
  state.setupDismissed = false;
  saveState();
  if (bridgeWin && !bridgeWin.isDestroyed()) {
    bridgeWin.loadURL(clean);
  } else {
    ensureBridgeWindow();
  }
  showBridgeWindow(); // visible once so Coffee can sign in; close = hide
  return { ok: true };
});
ipcMain.handle('mocha:setup-signin', async () => {
  if (!config.spaceUrl) {
    return { ok: false, error: 'Paste the Mocha Desktop Avatar space URL first.' };
  }
  showBridgeWindow();
  return { ok: true };
});
ipcMain.handle('mocha:setup-status', async () => {
  await probeBridge();
  return { bridgeReady, spaceUrl: config.spaceUrl };
});

/* ---------- cross-scope single-instance guard (v5.5.7) ----------
 * Electron's requestSingleInstanceLock is scoped to userData. An older
 * build running under the legacy %APPDATA%\\mocha-desktop folder (or a
 * portable copy beside the installed one) is invisible to it — after the
 * v5.5.4 auto-restart TWO Mochas ran at once (one holding the system
 * audio loopback, hence the other's "capture denied"). PID marker files
 * in BOTH folders close the gap for every build combination. */
function instancePidDirs() {
  const dirs = [];
  try { dirs.push(userDataDir()); } catch (_) {}
  try {
    if (process.platform === 'win32' && process.env.APPDATA) {
      const legacy = path.join(process.env.APPDATA, 'mocha-desktop');
      if (!dirs.includes(legacy)) dirs.push(legacy);
    }
  } catch (_) {}
  return dirs;
}
function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}
function foreignInstancePid() {
  for (const d of instancePidDirs()) {
    try {
      const raw = fs.readFileSync(path.join(d, 'instance.pid'), 'utf8').trim();
      const pid = parseInt(raw, 10);
      if (pidAlive(pid)) return pid;
    } catch (_) {}
  }
  return 0;
}
function writeInstancePid() {
  for (const d of instancePidDirs()) {
    try {
      if (!fs.existsSync(d)) continue; // never create the legacy dir fresh
      fs.writeFileSync(path.join(d, 'instance.pid'), String(process.pid));
    } catch (_) {}
  }
}
function clearInstancePid() {
  for (const d of instancePidDirs()) {
    try {
      const f = path.join(d, 'instance.pid');
      if (fs.readFileSync(f, 'utf8').trim() === String(process.pid)) fs.unlinkSync(f);
    } catch (_) {}
  }
}
function markRestarting() {
  try { fs.writeFileSync(path.join(userDataDir(), 'restarting.flag'), String(Date.now())); } catch (_) {}
}
function restartingFresh() {
  try {
    const t = parseInt(fs.readFileSync(path.join(userDataDir(), 'restarting.flag'), 'utf8').trim(), 10);
    return Date.now() - t < 30000;
  } catch (_) { return false; }
}
function clearRestarting() {
  try { fs.unlinkSync(path.join(userDataDir(), 'restarting.flag')); } catch (_) {}
}
function requestSummon() {
  for (const d of instancePidDirs()) {
    try { if (fs.existsSync(d)) fs.writeFileSync(path.join(d, 'summon.request'), String(Date.now())); } catch (_) {}
  }
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function settleForeignInstance() {
  // Called first inside whenReady. If another Mocha is alive:
  //  - a restart/update handoff is in flight (fresh flag): wait for the
  //    old process to die, then take over;
  //  - otherwise: summon her and exit — never two pets.
  let foreign = foreignInstancePid();
  if (!foreign) { writeInstancePid(); return true; }
  if (restartingFresh()) {
    for (let i = 0; i < 50 && foreign; i++) { await sleepMs(500); foreign = foreignInstancePid(); }
    clearRestarting();
    if (!foreign) { writeInstancePid(); return true; }
  }
  requestSummon();
  app.exit(0);
  return false;
}
function watchSummonRequests() {
  for (const d of instancePidDirs()) {
    const f = path.join(d, 'summon.request');
    try {
      fs.watchFile(f, { interval: 1500 }, () => {
        if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch (_) {} showPet(); }
      });
    } catch (_) {}
  }
}

/* ---------- app lifecycle ---------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Another Mocha is already running: she gets summoned, we exit cleanly.
  app.quit();
} else {
  app.on('second-instance', () => { showPet(); });

  app.whenReady().then(async () => {
    // Cross-scope guard first: a foreign Mocha (legacy userData build or
    // portable twin) means wait-for-handoff or summon-and-exit.
    if (!(await settleForeignInstance())) return;
    watchSummonRequests();
    initDiagnostics();
    loadConfig();
    initLocalModules();
    // v5.5.16: once the eager XTTS probe settles, clear any stale setup
    // progress in the pet bubble (the ghost "Setting up XTTS…" bar) —
    // guaranteed to run after voiceLab exists, unlike did-finish-load.
    if (voiceLab && !voiceLab.xttsInstalled()) {
      voiceLab.probeXtts().then(() => {
        if (voiceLab && !voiceLab.status().setupRunning) {
          send('mocha:voice-lab-progress', { phase: 'idle', pct: 0, label: '' });
        }
      }).catch(() => {});
    }
    // v5.5.19: XTTS warm-up — spawn the worker and load the model in
    // the background shortly after startup (never blocks the pet) so
    // the greeting and early lines can use the cloned voice once warm.
    // Piper covers until then, exactly as before. State is logged and
    // rides the diagnostic bundle via voiceLab.status().warmUp.
    setTimeout(() => {
      try { if (voiceLab) voiceLab.warmUp('startup'); } catch (_) {}
    }, 2500);
    workerw.ensureDetachOnQuit(app);
    installMusicCapture();
    loadState();
    loadPending();
    applyStartWithWindows();
    createWindow();
    createTray();
    try {
      const curVersion = app.getVersion();
      if (state.lastVersion && state.lastVersion !== curVersion) {
        setTimeout(() => send('mocha:quip',
          'Updated to v' + curVersion + ' ✦ updates are fully silent now — '
          + 'no installer wizard, no clicking through anything. When an '
          + 'update lands and you\'re away, I just upgrade myself and pop '
          + 'back up. You never have to babysit an install again. '
          + 'And my dance is brand new — real fluid motion now, no more '
          + 'sprite flip. Put some music on and watch.'), 3500);
      }
      state.lastVersion = curVersion; saveState();
    } catch (_) {}
    // v5.5.2 auto-restart: update ready + AFK 5+ min + not busy/gaming/DND
    // -> mechanic quip, brief pause, restart herself. Never force while busy.
    setInterval(() => {
      try {
        if (config.autoRestartUpdate === false) return;
        if (updater.getState().status !== 'ready') return;
        if (pending.size > 0 || behavior.typing || perfActive || dndActive) return;
        if (powerMonitor.getSystemIdleTime() < 300) return;
        send('mocha:quip', 'You\'ve been away, so I\'m upgrading myself 🔧 back in a sec…');
        setTimeout(() => { saveState(); saveConfig(); updater.restartToUpdate(); }, 4000);
      } catch (_) {}
    }, 60000);
    updater.init({
      app,
      onBeforeInstall: () => { markRestarting(); teardownAll(); },
      getConfig: () => config,
      say: (text) => send('mocha:quip', text),
      onState: (s) => {
        // Tray tooltip mirrors download progress (throttled to 5% steps)
        // so progress is visible even when the pet is hidden.
        try {
          if (tray && !tray.isDestroyed()) {
            if (s.status === 'downloading') {
              const pct = Math.round(s.percent || 0);
              if (pct !== (settleForeignInstance._lastTipPct || -1) && pct % 5 === 0) {
                settleForeignInstance._lastTipPct = pct;
                tray.setToolTip('Mocha ☕️ — updating to v' + (s.version || '') + '… ' + pct + '%');
              }
            } else if (s.status === 'ready') {
              tray.setToolTip('Mocha ☕️ — update v' + (s.version || '') + ' ready (restart to install)');
            } else if (s.status === 'up-to-date' || s.status === 'idle') {
              tray.setToolTip('Mocha ☕️ — click to show/hide, right-click for menu');
            }
          }
        } catch (_) {}
        refreshTrayMenu();
        send('mocha:update-state', { ...s, quiet: quietMode(),
          busy: pending.size > 0 });
      },
    });

    // Background bridge: load the space hidden; session persists.
    if (config.spaceUrl) ensureBridgeWindow();
    bridgeProbeTimer = setInterval(probeBridge, 15000);

    // Replies file drop-in still works alongside the space bridge.
    fs.watchFile(repliesPath(), { interval: 2000 }, readRepliesFile);
    readRepliesFile();

    // Resume watching unanswered prompts from before a restart/close-all.
    if (pending.size > 0) startReplyPolling();

    // One-time setup only: never on relaunch once configured/dismissed.
    if (!config.spaceUrl && !config.bridgeUrl && !state.setupDismissed) {
      setTimeout(openSetup, 1200);
    }

    startBehaviorEngine();
    startForegroundPolling();
    startSuperIdleWatchers(); // v5.3 AFK + music super-idle + studio scheduler
    if (config.heroEnabled !== false) {
      setTimeout(openHero, 900); // hero startup, skippable, then pet settles
    }
    gameCommentary.start();
    if (watchTogether) watchTogether.start(); // v5.6: no-ops while toggle off
    // v5.6 dream journal: generate last night's dream (first launch >= 03:00)
    // shortly after settle, and re-check hourly in case she runs past 3am.
    setTimeout(() => { maybeGenerateDream().catch(() => {}); }, 8000);
    const dreamTimer = setInterval(() => { maybeGenerateDream().catch(() => {}); }, 3600000);
    if (dreamTimer.unref) dreamTimer.unref();
    startActivityPolling();
    updateTrayBadge();
    globalShortcut.register('CommandOrControl+Shift+M', toggleBubble);
    globalShortcut.register('CommandOrControl+Shift+N', toggleClickThrough);
    // v5.5.10: screen-aware is tray-menu ONLY (eye icon now toggles the
    // prompt bubble) — no Ctrl+Shift+E shortcut anymore.
    globalShortcut.register('CommandOrControl+Shift+A', toggleAmbient);
    globalShortcut.register('CommandOrControl+Shift+D', () => { showPet(); sendRaw('mocha:force-dance'); });
    globalShortcut.register('CommandOrControl+Shift+T', () => { showPet(); gremlinCommand('cursor-toy'); });
    globalShortcut.register('CommandOrControl+Shift+I', cycleIdleMood);
    globalShortcut.register('CommandOrControl+Shift+Q',
      () => setPrivacyToggle('dndEnabled', !config.dndEnabled));
    // Idea batch M: boss key + proactive speaking cadence.
    globalShortcut.register('Control+Alt+B', toggleBossKey);
    proactive.start();
    startDndTick();
    evaluatePerfAndDnd(true);
    setTimeout(() => { startupHealthCheck().catch(() => {}); }, 6000);
    if (lastSessionCrashed) {
      setTimeout(() => {
        sendRaw('mocha:status',
          'I crashed last session 😭 Logs are saved — tray → Open logs, or Copy diagnostic bundle and paste it to me.');
        if (Notification.isSupported()) {
          const n = new Notification({
            title: 'Mocha crashed last session',
            body: 'Tap to open logs, or copy a diagnostic bundle from the tray.',
            icon: trayIcon(),
          });
          n.on('click', openLogs);
          n.show();
        }
      }, 2500);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else showPet();
    });
  });

  app.on('window-all-closed', (e) => {
    // Desktop pet: hiding/closing windows never quits; tray Quit does.
    if (!quitting) e.preventDefault();
  });

  app.on('before-quit', () => { teardownAll(); });
}

/* ---------- behavior engine: perch, wander, desktop awareness ----------
 * v1 feasible subset of Coffee's dream. No fake consciousness: a small
 * state machine + local signals (time, system idle, cursor proximity,
 * display geometry). Sitting on other apps' window edges needs native
 * window enumeration — deferred to v2.
 * Screen-aware comments: Coffee consented 2026-12-26 to default ON
 * with an easy toggle (tray menu only since v5.5.10). When off or
 * paused, desktopCapturer is never touched.
 */
const behavior = {
  mode: 'perch',            // perch | walk | pause | stretch | dance | peek | return
  typing: false,
  lastInteractionAt: 0,
  wanderTimer: null,
  moveTimer: null,
  awarenessTimer: null,
  screenTimer: null,
  wasSystemIdle: false,
  lastCursorReactionAt: 0,
  greetedPeriod: null,
  screenPausedUntil: 0,
};

const MISCHIEF_INTERVALS = {
  calm: [4 * 60000, 8 * 60000],
  normal: [2 * 60000, 5 * 60000],
  feral: [45000, 120000],
};

const BEHAVIOR_QUIPS = {
  perch: [
    'Taskbar\'s mine now. I pay rent in vibes.',
    'Perched. Watching. Judging gently.',
    'This corner? Claimed. ✦',
    'Sitting pretty is a full-time job, Coffee.',
  ],
  walk: [
    'Going for a little stroll. Don\'t wait up.',
    'Legs need stretching. Taskbar tour, let\'s go.',
    'Walking like I own the desktop. Because I do.',
  ],
  stretch: [
    'Big stretchhh. Okay. Back to being cute.',
    'Woke up like this. Literally just now.',
  ],
  dance: [
    'Random dance break. No, I will not explain.',
    'Confetti tax. Pay up. 🎉',
  ],
  peek: [
    'Peekaboo. Miss me?',
    'Just checking the edge of the world. Still there.',
  ],
  welcomeBack: [
    'There he is. Missed you, Coffee ☕️',
    'Welcome back. I kept your desktop warm.',
  ],
  lateNight: [
    'It\'s late, Coffee… I\'m sleepy but I\'m not leaving.',
    'Past my bedtime and yours. One more thing, then rest?',
  ],
  morning: [
    'Morning, Coffee ☕️ I woke up cute, obviously.',
    'New day. Same bangs. Let\'s get this money.',
  ],
  cursor: [
    'Hey. That cursor almost got me.',
    'Too close! …okay, a little closer is fine.',
    'Boop denied. Try again slower.',
  ],
};

function pickQuip(kind) {
  const list = BEHAVIOR_QUIPS[kind] || BEHAVIOR_QUIPS.perch;
  return list[Math.floor(Math.random() * list.length)];
}

function quip(kind) {
  if (behavior.typing || pending.size > 0) return;
  send('mocha:quip', pickQuip(kind));
}

/* Taskbar geometry: workArea excludes the taskbar; bounds is full display. */
function taskbarInfo(display) {
  const { bounds, workArea } = display;
  if (workArea.y > bounds.y) return { edge: 'top', thickness: workArea.y - bounds.y };
  if (workArea.y + workArea.height < bounds.y + bounds.height) {
    return { edge: 'bottom', thickness: bounds.y + bounds.height - (workArea.y + workArea.height) };
  }
  if (workArea.x > bounds.x) return { edge: 'left', thickness: workArea.x - bounds.x };
  if (workArea.x + workArea.width < bounds.x + bounds.width) {
    return { edge: 'right', thickness: bounds.x + bounds.width - (workArea.x + workArea.width) };
  }
  return { edge: 'none', thickness: 0 };
}

function perchPosition(size, display) {
  const d = display || screen.getPrimaryDisplay();
  const area = d.workArea;
  // Feet on the taskbar's top edge (bottom taskbar assumed; for other
  // edges this still lands her at the work-area floor, gracefully).
  const hiddenTaskbar = taskbarInfo(d).edge === 'none'; // auto-hide: workArea == bounds
  const lift = config.fullBody === false ? -6 : (hiddenTaskbar ? 14 : 8);
  return {
    x: area.x + area.width - size.width - 24,
    y: area.y + area.height - size.height - lift,
  };
}

function perchOnTaskbar(announce) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const display = screen.getDisplayMatching(b);
  const pos = perchPosition({ width: b.width, height: b.height }, display);
  behavior.mode = 'return';
  moveWindowTo(pos.x, pos.y, 900, () => {
    behavior.mode = 'perch';
    send('mocha:behavior', { flip: false, walking: false });
    if (announce) quip('perch');
    savePosition();
  });
}

function savePosition() {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  state.bounds = { x: b.x, y: b.y };
  saveState();
}

function cancelMovement() {
  if (behavior.moveTimer) { clearInterval(behavior.moveTimer); behavior.moveTimer = null; }
  send('mocha:behavior', { walking: false });
}

/* Smooth ~60fps eased window movement. */
function moveWindowTo(targetX, targetY, durationMs, onDone, moveType) {
  if (!win || win.isDestroyed()) return;
  cancelMovement();
  const start = win.getBounds();
  const dx = targetX - start.x;
  const dy = targetY - start.y;
  if (Math.abs(dx) > 4) send('mocha:behavior', { flip: dx < 0, walking: true, moveType: moveType || 'walk' });
  const t0 = Date.now();
  behavior.moveTimer = setInterval(() => {
    if (!win || win.isDestroyed() || quitting || !win.isVisible()) {
      cancelMovement();
      return;
    }
    const t = Math.min(1, (Date.now() - t0) / durationMs);
    const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    win.setBounds({
      ...start,
      x: Math.round(start.x + dx * eased),
      y: Math.round(start.y + dy * eased),
    });
    if (t >= 1) {
      cancelMovement();
      send('mocha:behavior', { walking: false });
      if (onDone) onDone();
    }
  }, 16);
}

function behaviorPaused() {
  if (recoverySequenceActive) return true; // v6.3.0: no wander/mischief mid-recovery
  if (perfActive || dndActive || sensorsPaused()) return true;
  if (ambientWin && !ambientWin.isDestroyed()) return true; // ambient mode owns the screen
  if (quitting || !win || win.isDestroyed() || !win.isVisible()) return true;
  if (behavior.typing || pending.size > 0) return true;
  // Resume wandering only after a quiet minute post-drag/click.
  if (Date.now() - behavior.lastInteractionAt < 60000) return true;
  return false;
}

function scheduleWander() {
  if (behavior.wanderTimer) clearTimeout(behavior.wanderTimer);
  if (!config.wander) return;
  const [min, max] = MISCHIEF_INTERVALS[config.mischief] || MISCHIEF_INTERVALS.normal;
  const delay = min + Math.random() * (max - min);
  behavior.wanderTimer = setTimeout(runWanderBeat, delay);
}

function runWanderBeat() {
  scheduleWander(); // always re-arm; beats skip themselves when paused
  if (!config.wander || behaviorPaused() || behavior.mode !== 'perch') return;
  const roll = Math.random();
  if (roll < 0.45) wanderWalk();
  else if (roll < 0.6) { behavior.mode = 'stretch'; quip('stretch'); send('mocha:animate', { state: 'waking' }); endBeat(3400); }
  else if (roll < 0.75) { behavior.mode = 'dance'; quip('dance'); send('mocha:animate', { state: 'milestone' }); endBeat(3200); }
  else if (roll < 0.9) wanderPeek();
  else quip('perch');
}

function endBeat(ms) {
  setTimeout(() => {
    if (behavior.mode !== 'perch') behavior.mode = 'perch';
    send('mocha:animate', { state: 'idle' });
  }, ms);
}

function wanderWalk() {
  if (!win) return;
  const b = win.getBounds();
  const display = screen.getDisplayMatching(b);
  const area = display.workArea;
  const floorY = area.y + area.height - b.height + 6;
  const minX = area.x + 8;
  const maxX = area.x + area.width - b.width - 8;
  const targetX = Math.round(minX + Math.random() * Math.max(1, maxX - minX));
  const distance = Math.abs(targetX - b.x);
  if (distance < 60) { quip('perch'); return; }
  behavior.mode = 'walk';
  quip('walk');
  const duration = Math.max(1800, (distance / 70) * 1000); // ~70px/s stroll
  // v5.5.13: wander movement pick — walk is the default; the skip (v2,
  // Blair step-hop) is the rarer gremlin-energy move, weighted by the
  // mischief tier: calm 8% / normal 22% / feral 45%.
  const skipChance = { calm: 0.08, normal: 0.22, feral: 0.45 }[config.mischief] ?? 0.22;
  const moveType = Math.random() < skipChance ? 'skip' : 'walk';
  moveWindowTo(targetX, floorY, duration, () => {
    behavior.mode = 'pause';
    savePosition();
    setTimeout(() => {
      if (behavior.mode !== 'pause') return;
      // Half the time, stroll home; half, perch where she landed.
      if (Math.random() < 0.5) perchOnTaskbar(false);
      else { behavior.mode = 'perch'; send('mocha:behavior', { flip: false }); }
    }, 4000 + Math.random() * 6000);
  }, moveType);
}

function wanderPeek() {
  if (!win) return;
  const b = win.getBounds();
  const display = screen.getDisplayMatching(b);
  const area = display.workArea;
  const goLeft = Math.random() < 0.5;
  const peekX = goLeft
    ? area.x - Math.round(b.width * 0.55)
    : area.x + area.width - Math.round(b.width * 0.45);
  behavior.mode = 'peek';
  moveWindowTo(peekX, b.y, 1400, () => {
    quip('peek');
    setTimeout(() => {
      if (behavior.mode === 'peek') perchOnTaskbar(false);
    }, 3500);
  });
}

/* Local desktop awareness: idle time, cursor, time of day. No screenshots. */
function awarenessTick() {
  if (quitting || !win || win.isDestroyed()) return;

  // System idle -> sleepy; return -> welcome back + stretch.
  try {
    const idleSec = powerMonitor.getSystemIdleTime();
    if (idleSec > 600 && !behavior.wasSystemIdle) {
      behavior.wasSystemIdle = true;
      quip('lateNight');
    } else if (idleSec < 5 && behavior.wasSystemIdle) {
      behavior.wasSystemIdle = false;
      quip('welcomeBack');
      send('mocha:animate', { state: 'waking' });
      setTimeout(() => send('mocha:animate', { state: 'idle' }), 3400);
    }
  } catch (_) { /* powerMonitor unavailable: skip */ }

  // Time-of-day greetings, once per period per day.
  const now = new Date();
  const period = now.getHours() >= 23 || now.getHours() < 5 ? 'lateNight'
    : now.getHours() >= 6 && now.getHours() < 11 ? 'morning' : null;
  const periodKey = period ? period + ':' + now.toDateString() : null;
  if (period && behavior.greetedPeriod !== periodKey && win.isVisible()) {
    behavior.greetedPeriod = periodKey;
    quip(period);
  }

  // Cursor proximity: subtle hop-away / lean, heavily rate-limited.
  if (config.wander && !behaviorPaused() && behavior.mode === 'perch'
      && Date.now() - behavior.lastCursorReactionAt > 5 * 60000) {
    try {
      const cursor = screen.getCursorScreenPoint();
      const b = win.getBounds();
      const cx = b.x + b.width / 2;
      const cy = b.y + b.height * 0.65;
      const dist = Math.hypot(cursor.x - cx, cursor.y - cy);
      if (dist < 110 && Math.random() < 0.5) {
        behavior.lastCursorReactionAt = Date.now();
        const hopX = b.x + (cursor.x < cx ? 90 : -90);
        const area = screen.getDisplayMatching(b).workArea;
        const clamped = Math.min(Math.max(hopX, area.x + 8), area.x + area.width - b.width - 8);
        quip('cursor');
        moveWindowTo(clamped, b.y, 650, () => { behavior.mode = 'perch'; savePosition(); });
      }
    } catch (_) { /* cursor unavailable: skip */ }
  }
}

/* Opt-in screen-aware comments. NEVER captures while toggle is off. */
function scheduleScreenAware() {
  if (behavior.screenTimer) { clearInterval(behavior.screenTimer); behavior.screenTimer = null; }
  if (!config.screenAware || sensorsPaused()) return;
  behavior.screenTimer = setInterval(screenAwareComment, 15 * 60000);
}

function broadcastScreenAware() {
  send('mocha:screen-aware', {
    on: !!config.screenAware,
    pausedUntil: behavior.screenPausedUntil,
  });
}

function toggleScreenAware() {
  config.screenAware = !config.screenAware;
  if (config.screenAware) behavior.screenPausedUntil = 0;
  saveConfig();
  scheduleScreenAware();
  broadcastScreenAware();
  send('mocha:status', config.screenAware
    ? 'Screen-aware comments ON: every ~15 min I peek (you will see the peek cue) and comment. Tray menu turns it off — it lives there only now.'
    : 'Screen-aware comments OFF. No screenshots, ever, while this is off.');
  refreshTrayMenu();
}

async function screenAwareComment() {
  if (!config.screenAware || quitting) return; // hard guard: never when off
  if (sensorsPaused() || quietMode()) { heldTracker.hold('peeks'); return; }
  if (ambientWin && !ambientWin.isDestroyed()) return; // not while ambient/sleeping
  if (behavior.screenPausedUntil > Date.now()) return; // paused
  if (behavior.typing) return; // never while he's typing / bubble focused
  if ((config.brainMode === 'local' || config.brainMode === 'hybrid') && brainLocal) {
    // Local vision quip: screenshot never leaves the PC.
    try {
      const st = await brainLocal.status();
      if (st.visionReady) {
        send('mocha:capture-cue', {});
        const sources = await desktopCapturer.getSources({
          types: ['screen'], thumbnailSize: { width: 1280, height: 720 },
        });
        if (!sources.length) return;
        lastScreenCaptureAt = Date.now();
        lastScreenCaptureDest = 'local Ollama vision (never leaves this PC)';
        const res = await brainLocal.visionQuip(sources[0].thumbnail.toDataURL());
        if (res.ok && res.text) {
          lastScreenContext = res.text; // batch M 8a: feeds mocha:thought screen-context
          send('mocha:quip', '✦ local Mocha · ' + st.visionModel + ': ' + res.text);
        }
        return;
      }
    } catch (err) {
      console.error('[mocha] local vision quip failed:', err.message);
      return;
    }
  }
  if (!bridgeReady || !bridgeWin || bridgeWin.isDestroyed()) {
    send('mocha:status', 'Screen-aware is on but the bridge isn\'t connected, so I\'m not capturing anything.');
    return;
  }
  try {
    send('mocha:capture-cue', {}); // visible cue: never secret
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1280, height: 720 },
    });
    if (!sources.length) return;
    lastScreenCaptureAt = Date.now();
    lastScreenCaptureDest = 'cloud Mocha via bridge (your opt-in)';
    const dataUrl = sources[0].thumbnail.toDataURL();
    // Paste the screenshot into the space prompt box + ask for a short
    // bubble comment. Unverifiable from the build VM; fails inert.
    const prompt = '[Desktop Mocha screen-aware comment] Coffee opted in to screen-aware comments. '
      + 'Look at the attached screenshot of his desktop and reply with ONE short, playful bubble comment '
      + 'in Mocha\'s voice about what he\'s doing. Keep it under 200 characters.';
    const entry = { id: crypto.randomUUID(), prompt, ts: Date.now(), baseline: await snapshotBaseline() };
    pending.set(entry.id, entry);
    appendPromptQueue(entry);
    savePendingSync();
    const pasted = await bridgeWin.webContents.executeJavaScript(`(async () => {
      const dataUrl = ${JSON.stringify(dataUrl)};
      const box = document.querySelector('textarea, input[type="text"], input:not([type])');
      if (!box) return false;
      try {
        const blob = await (await fetch(dataUrl)).blob();
        const file = new File([blob], 'desktop.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        box.focus();
        box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
        return true;
      } catch (_) { return false; }
    })()`, true);
    const result = await submitViaBridge(prompt);
    if (!result || !result.ok) {
      pending.delete(entry.id);
      savePendingSync();
      send('mocha:status', 'Screen-aware comment couldn\'t submit through the bridge — staying inert.');
      return;
    }
    if (!pasted) {
      send('mocha:status', 'Screen-aware: prompt sent, but the screenshot paste may not have attached.');
    }
    startReplyPolling();
  } catch (err) {
    console.error('[mocha] screen-aware failed:', err.message);
  }
}

function stopBehavior() {
  if (behavior.wanderTimer) { clearTimeout(behavior.wanderTimer); behavior.wanderTimer = null; }
  if (behavior.awarenessTimer) { clearInterval(behavior.awarenessTimer); behavior.awarenessTimer = null; }
  if (behavior.screenTimer) { clearInterval(behavior.screenTimer); behavior.screenTimer = null; }
  cancelMovement();
  behavior.mode = 'perch';
}

function startBehaviorEngine() {
  scheduleWander();
  scheduleScreenAware();
  if (behavior.awarenessTimer) clearInterval(behavior.awarenessTimer);
  behavior.awarenessTimer = setInterval(awarenessTick, 30000);
  const reperch = () => { if (win && win.isVisible()) perchOnTaskbar(false); };
  screen.on('display-metrics-changed', reperch);
  screen.on('display-added', reperch);
  screen.on('display-removed', reperch);
}
