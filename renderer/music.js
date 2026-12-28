'use strict';
/*
 * Mocha Desktop v4 — music-reactive dancing (renderer/music.js)
 * ==============================================================
 * Mocha hears the music Coffee is playing and dances to it: a dedicated
 * dance clip (assets/dance.mp4, distinct from milestone) speeds up/slows
 * down with the BPM, she bounces on the beat, throws a
 * bigger move on bass hits, and confetti pops on the drop.
 *
 * PRIVACY — read this first:
 *   Audio is analysed LOCALLY and ONLY locally. The capture stream feeds a
 *   Web Audio AnalyserNode; nothing is recorded, stored, buffered to disk,
 *   or transmitted anywhere. The analyser is deliberately NEVER connected
 *   to ctx.destination (that would echo system audio back out). The video
 *   track that getDisplayMedia insists on is stopped immediately, before
 *   analysis even starts — Mocha never sees the screen through this module.
 *   (Screen-aware comments are a separate, separately-consented feature.)
 *
 * Capture route (primary): navigator.mediaDevices.getDisplayMedia with
 * { audio: true, video: true }. In Electron this is answered silently by
 * the main-process session.setDisplayMediaRequestHandler, which returns the
 * primary screen source with audio: 'loopback' (Windows WASAPI loopback of
 * the default playback device). See INTEGRATION-music.md for the exact
 * main.js handler. No picker, no prompt in the normal case.
 *
 * Fallbacks, in order of preference (never auto-switched — Coffee chooses):
 *   1. Microphone input (getUserMedia) — hears the room/speakers.
 *   2. Manual BPM slider + tap-tempo — dances to a metronome.
 *   3. External BPM (setExternalBpm) — e.g. Spotify now-playing tempo fed
 *      in by the bridge presence layer; also used as a prior while capture
 *      runs, so the displayed BPM is sane before beat confidence builds.
 *
 * Public API: window.MochaMusic
 *   init(opts)            wire hooks (see below); call once after boot
 *   start(source?)        'system' | 'mic' | 'manual' | 'external'
 *   stop()                release capture, ease back to idle
 *   setSource(source)     switch + start
 *   setDanceEnabled(b)    v6.2.1: gate the full DANCE only. The ears and
 *                         the BPM bounce keep running either way — turning
 *                         dance off never stops her bouncing to a beat.
 *   setSensitivity(0..1)  onset threshold + dance amplitude (persisted)
 *   setManualBpm(bpm|null)  manual metronome tempo (persisted); null clears
 *   tapTempo()            tap along; returns estimated BPM or null
 *   setExternalBpm(bpm|null, meta?)  Spotify/bridge tempo hook
 *   onBeat/onDrop/onEnergy(fn)       subscribe; returns unsubscribe fn
 *   togglePanel()/showPanel(bool)    built-in fallback control panel
 *   getState()            snapshot for tray/status/debug
 *   destroy()
 *
 * Events (CustomEvent on window, detail payloads documented at emit sites):
 *   mocha:beat, mocha:drop, mocha:energy (throttled ~10 Hz),
 *   mocha:music-error, mocha:music-state, mocha:music-quip
 *
 * init(opts):
 *   container     element that receives the dance transform (the #stage)
 *   video|videos  clip element(s) whose playbackRate syncs to BPM, or
 *   getVideos()   () => [elements] if the active clip changes
 *   panelEl       optional element the fallback panel renders into
 *   isBusy()      true while Coffee is typing / a reply is pending /
 *                 Mocha is walking — she will not dance over that
 *   say(text)     speech-bubble line for genre quips (rate-limited here,
 *                 but the coordinator should still guard typing state)
 *   onDanceStart() / onDanceStop()  switch to milestone clip / back to rest
 *   onConfetti(detail)  custom confetti; omit for the built-in burst
 *   onBeat/onDrop/onEnergy/onError/onStateChange  callbacks (mirror events)
 *   onConfigChange(patch)  persist {musicEnabled (= DANCE enabled since
 *                 v6.2.1 — listening/bounce are not governed by it),
 *                 musicSource, musicSensitivity, musicManualBpm}
 *   sensitivity, manualBpm, source, autoStart  restored config values
 *   danceEnabled  restored dance toggle (default true)
 *   builtinConfetti (default true), reducedMotion (default: media query)
 */
(function () {
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const now = () => performance.now();

  const FFT_SIZE = 2048;
  const BPM_MIN = 60;
  const BPM_MAX = 180;
  const SILENCE_MS = 4000;        // quiet this long -> ease back to idle
  const LOUD_SUSTAIN_MS = 800;    // (legacy) loudness sustain
  // v5.2 music-vs-sound classifier: full dance requires a sustained,
  // regular beat (BPM confidence), enough beats in the window, and
  // harmonic/tonal energy, held for a confirm window. Random sound
  // effects, voices and notifications only earn a subtle sway.
  const CLASSIFY_WINDOW_MS = 6000;   // beats counted over this window
  /* v5.4 BPM tiers: slow <90 sway/groove, mid 90-125 bounce, fast >125
   * hype/jump. Hysteresis bands (±6 BPM) + 2.5s dwell stop flicker when
   * a track hovers on a boundary. Existing dance clip = mid tier; slow/
   * fast use CSS motion variants until Studio renders replace them. */
  const TIER_NATIVE_BPM = { slow: 75, mid: 110, fast: 140 };
  const TIER_MOTION = {
    slow: { amp: 0.55, sway: 1.5, rotate: 1.4, squash: 0.5 },
    mid: { amp: 1, sway: 1, rotate: 1, squash: 1 },
    fast: { amp: 1.45, sway: 0.7, rotate: 1.25, squash: 1.5 },
  };
  function tierForBpm(bpm, current) {
    if (!bpm || !isFinite(bpm)) return current || 'mid';
    if (current === 'slow') return bpm >= 96 ? (bpm > 131 ? 'fast' : 'mid') : 'slow';
    if (current === 'fast') return bpm <= 119 ? (bpm < 84 ? 'slow' : 'mid') : 'fast';
    if (current === 'mid') return bpm < 84 ? 'slow' : bpm > 131 ? 'fast' : 'mid';
    return bpm < 90 ? 'slow' : bpm > 125 ? 'fast' : 'mid';
  }
  const NO_BEAT_EXIT_MS = 4000;      // no beat this long -> leave dance
  function confirmMs() { return 4200 - S.sensitivity * 2400; }        // 4.2s strict .. 1.8s eager
  function scoreThreshold() { return 0.64 - S.sensitivity * 0.20; }   // 0.64 .. 0.44
  function minBeats() { return Math.round(8 - S.sensitivity * 3); }   // 8 .. 5 beats / 6s
  const DROP_COOLDOWN_MS = 12000;
  const QUIP_MIN_GAP_MS = 3 * 60 * 1000;  // max 1 quip / 3 min, hard cap
  const QUIP_EARLIEST_MS = 45000;         // into a dance session

  const QUIPS = {
    slow: [
      'Slow groove. I can work with this, Coffee. ☕️',
      'Chill tempo, cute tempo. We\'re just swaying now.',
      'This is a latte-pace song and I respect it.',
      'Soft beat, soft Mocha. Don\'t tell anyone.',
    ],
    groove: [
      'Okayyy, this one has a little bounce to it. ✦',
      'I\'m not dancing, I\'m ✨supervising✨ to the beat.',
      'Desktop pet by day, backup dancer by chorus.',
      'You picked this song knowing I\'d do this. Admit it.',
    ],
    fast: [
      'JERSEY CLUB TEMPO. Coffee, you know what you did. ☕️',
      'This BPM is illegal in at least three group chats.',
      'Fast feet, faster locs. Keep up!',
      'Bounce music makes my whole Y2K heart happy. ✦',
    ],
    heavyBass: [
      'That bass just rearranged my pixels. Again. Please.',
      'Subwoofer said hi. My whole stage felt it.',
      'Heavy bass, heavier standards. This passes.',
      'The floor is shaking and honestly? So am I. On purpose.',
    ],
    drop: [
      'THE DROP. Confetti was legally required. ✦',
      'There it is!! I felt that one in my bangs.',
      'Drop so good I forgot I\'m a desktop pet.',
    ],
  };

  const S = {
    opts: {},
    inited: false,
    running: false,
    mode: 'off',              // off | system | mic | manual | external
    source: 'system',         // last requested capture source
    sensitivity: 0.6,
    manualBpm: null,
    externalBpm: null,
    externalMeta: null,

    ctx: null,
    analyser: null,
    srcNode: null,
    stream: null,
    freq: null,
    prevFreq: null,
    timeDomain: null,
    raf: 0,
    lastFrameAt: 0,
    startToken: 0,            // invalidates in-flight start() calls

    energy: 0, bass: 0, mid: 0, treble: 0, rms: 0, flux: 0,
    syntheticEnergy: 0,       // metronome modes: pulse that decays
    fluxHist: [],             // {t, v} ~3 s window for adaptive threshold
    bassHist: [],

    beats: [],                // recent beat timestamps (capture modes)
    beatCount: 0,
    lastBeatAt: 0,
    detectedBpm: null,
    bpmConfidence: 0,
    tiltSign: 1,

    dancing: false,           // music present + not busy (transform active)
    danceEnabled: true,       // v6.2.1: the persisted "dance" toggle. Gates
                              // ONLY the full dance (clip + dance state);
                              // beat detection and the host bounce ignore it.
    bounceOnly: false,        // derived per-frame: bouncing, dance off
    musicScore: 0,            // classifier score 0..1
    tonal: 0,                 // smoothed harmonic/tonal energy 0..1
    classification: 'quiet',  // quiet | sound | music
    classifySince: 0,         // score above threshold since (confirm timer)
    swayLevel: 0,             // subtle sway for non-music sound
    musicConfirmed: false,    // sustained loudness seen, not yet 4 s quiet
    clipDancing: false,       // onDanceStart fired, onDanceStop not yet
    danceLevel: 0,            // 0..1 eased amplitude envelope
    danceSince: 0,
    danceTier: 'mid',
    lastTrigger: 'not started',
    tierCandidate: null,
    tierCandidateSince: 0,
    notDancingSince: 0,
    loudSince: 0,
    lastLoudAt: 0,
    bounce: 0,
    bounceVel: 0,
    swayPhase: 0,
    tilt: 0,
    glow: 0,
    lastRate: 0,
    lastRateAt: 0,
    transformDirty: false,

    dropCount: 0,
    lastDropAt: -Infinity,    // performance.now() starts near 0 at load;
                              // 0 would fake a cooldown for the first 12 s
    lowSince: 0,              // breakdown start (drop detector armed state)
    lowAvg: 0,                // mean energy during the breakdown
    fluxPeak: 0,              // decaying recent spectral-flux maximum
    peakEnergy: 0,
    peakAt: 0,

    metronome: { timer: 0, nextAt: 0, bpm: 0 },
    taps: [],
    lastQuipAt: -Infinity,    // same performance.now() clock caveat
    nextQuipCheckAt: 0,
    quipIndex: {},
    lastEnergyEmitAt: 0,
    lastPanelAt: 0,
    error: null,
    startedAt: 0,
    listeners: { beat: new Set(), drop: new Set(), energy: new Set() },
    panel: { el: null, els: {} },
    unlockBound: false,
  };

  /* ---------------- events / callbacks ---------------- */

  function emit(name, detail) {
    try {
      window.dispatchEvent(new CustomEvent('mocha:' + name, { detail }));
    } catch (_) { /* CustomEvent always exists in Electron; belt+braces */ }
    const cbName = {
      beat: 'onBeat', drop: 'onDrop', energy: 'onEnergy',
      'music-error': 'onError', 'music-state': 'onStateChange',
    }[name];
    if (cbName && typeof S.opts[cbName] === 'function') {
      try { S.opts[cbName](detail); } catch (err) { console.error('[music]', err); }
    }
    if (S.listeners[name]) {
      S.listeners[name].forEach((fn) => {
        try { fn(detail); } catch (err) { console.error('[music]', err); }
      });
    }
  }

  function subscribe(name) {
    return (fn) => {
      if (typeof fn !== 'function') return () => {};
      S.listeners[name].add(fn);
      return () => S.listeners[name].delete(fn);
    };
  }

  function configChanged() {
    if (typeof S.opts.onConfigChange !== 'function') return;
    try {
      S.opts.onConfigChange({
        // v6.2.1: musicEnabled persists the DANCE toggle, not whether the
        // module happens to be running. Start/stop are session events
        // (panel source, perf mode, privacy pause) and must not flip the
        // persisted dance preference.
        musicEnabled: S.danceEnabled,
        musicSource: S.mode === 'external' ? S.source : (S.mode === 'off' ? S.source : S.mode),
        musicSensitivity: S.sensitivity,
        musicManualBpm: S.manualBpm,
      });
    } catch (err) { console.error('[music] onConfigChange', err); }
  }

  function fail(reason, message) {
    S.error = { reason, message, at: Date.now() };
    // detail: { reason, message, fallback: 'mic'|'manual', state }
    emit('music-error', {
      reason,
      message,
      fallback: reason === 'mic-denied' || reason === 'mic-failed' ? 'manual' : 'mic',
      state: getState(),
    });
    emitState();
    return getState();
  }

  function emitState() {
    emit('music-state', getState());
    syncPanel();
  }

  /* ---------------- derived values ---------------- */

  function effectiveBpm() {
    if (S.mode === 'manual') return S.manualBpm;
    if (S.mode === 'external') return S.externalBpm;
    if (S.detectedBpm && S.bpmConfidence >= 0.3) return S.detectedBpm;
    return S.externalBpm || S.detectedBpm || S.manualBpm || null;
  }

  function energyGate() {
    // Higher sensitivity hears quieter music as "music".
    return 0.075 - S.sensitivity * 0.045; // 0.075 .. 0.030
  }

  function isBusy() {
    try { return typeof S.opts.isBusy === 'function' && !!S.opts.isBusy(); }
    catch (_) { return false; }
  }

  function reducedMotion() {
    if (typeof S.opts.reducedMotion === 'boolean') return S.opts.reducedMotion;
    return !!(window.matchMedia
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function videoEls() {
    if (typeof S.opts.getVideos === 'function') {
      try { return (S.opts.getVideos() || []).filter(Boolean); } catch (_) { return []; }
    }
    if (Array.isArray(S.opts.videos)) return S.opts.videos.filter(Boolean);
    return S.opts.video ? [S.opts.video] : [];
  }

  /* ---------------- init / panel ---------------- */

  function init(opts) {
    S.opts = Object.assign({}, S.opts, opts || {});
    if (typeof S.opts.sensitivity === 'number') {
      S.sensitivity = clamp(S.opts.sensitivity, 0, 1);
    }
    if (typeof S.opts.manualBpm === 'number') {
      S.manualBpm = clamp(Math.round(S.opts.manualBpm), BPM_MIN, BPM_MAX);
    }
    if (S.opts.source) S.source = S.opts.source;
    if (typeof S.opts.danceEnabled === 'boolean') S.danceEnabled = S.opts.danceEnabled;
    const host = S.opts.container;
    if (host && host.classList) host.classList.add('mocha-music-host');
    if (S.opts.panelEl && S.panel.el !== S.opts.panelEl) buildPanel(S.opts.panelEl);
    S.inited = true;
    syncPanel();
    if (S.opts.autoStart && !S.running) {
      // Fire and forget: failures surface as mocha:music-error, never throw
      // into the renderer's boot path.
      start(S.source).catch((err) => console.error('[music] autoStart', err));
    }
    return api;
  }

  function buildPanel(el) {
    S.panel.el = el;
    el.classList.add('mocha-music-panel');
    el.innerHTML = [
      '<div class="mmp-title"><span>✦</span> Dance to music</div>',
      '<div class="mmp-row mmp-sources" role="group" aria-label="Music source">',
      '  <button type="button" data-src="system">System audio</button>',
      '  <button type="button" data-src="mic">Microphone</button>',
      '  <button type="button" data-src="manual">Manual BPM</button>',
      '  <button type="button" data-src="off">Off</button>',
      '</div>',
      '<label class="mmp-row mmp-slider">',
      '  <span>Tempo</span>',
      '  <input type="range" class="mmp-bpm" min="60" max="180" step="1" />',
      '  <output class="mmp-bpm-out"></output>',
      '  <button type="button" class="mmp-tap" title="Tap along to the song">Tap</button>',
      '</label>',
      '<label class="mmp-row mmp-slider">',
      '  <span>Sensitivity</span>',
      '  <input type="range" class="mmp-sens" min="0" max="100" step="1" />',
      '  <output class="mmp-sens-out"></output>',
      '</label>',
      '<div class="mmp-status" aria-live="polite"></div>',
      '<div class="mmp-note">Audio is analysed on this PC only — never recorded or sent anywhere.</div>',
    ].join('');
    const q = (sel) => el.querySelector(sel);
    S.panel.els = {
      bpm: q('.mmp-bpm'), bpmOut: q('.mmp-bpm-out'),
      sens: q('.mmp-sens'), sensOut: q('.mmp-sens-out'),
      status: q('.mmp-status'), tap: q('.mmp-tap'),
      srcBtns: Array.from(el.querySelectorAll('[data-src]')),
    };
    S.panel.els.srcBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const src = btn.getAttribute('data-src');
        if (src === 'off') stop();
        else start(src);
      });
    });
    S.panel.els.bpm.addEventListener('input', (e) => {
      const bpm = Number(e.target.value);
      // Sliding only takes over if manual mode is already dancing; otherwise
      // it just stages the tempo for the Manual/Tap buttons.
      if (S.mode === 'manual') setManualBpm(bpm);
      else { S.manualBpm = clamp(Math.round(bpm), BPM_MIN, BPM_MAX); syncPanel(); configChanged(); }
    });
    S.panel.els.sens.addEventListener('input', (e) => {
      setSensitivity(Number(e.target.value) / 100);
    });
    S.panel.els.tap.addEventListener('click', () => tapTempo());
    syncPanel();
  }

  function syncPanel() {
    const els = S.panel.els;
    if (!S.panel.el || !els.bpm) return;
    const bpm = S.manualBpm || effectiveBpm() || 120;
    if (document.activeElement !== els.bpm) els.bpm.value = String(Math.round(bpm));
    els.bpmOut.textContent = Math.round(bpm) + ' BPM';
    if (document.activeElement !== els.sens) {
      els.sens.value = String(Math.round(S.sensitivity * 100));
    }
    els.sensOut.textContent = Math.round(S.sensitivity * 100) + '%';
    els.srcBtns.forEach((btn) => {
      const src = btn.getAttribute('data-src');
      const active = S.running ? src === S.mode : src === 'off';
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const st = getState();
    els.status.textContent = S.error && !S.running
      ? S.error.message
      : !S.running
        ? 'Off — pick a source and put a song on.'
        : (st.dancing ? 'Dancing' : st.bouncing ? 'Bouncing (dance off)' : 'Listening')
          + (st.bpm ? ' · ' + Math.round(st.bpm) + ' BPM' : ' · finding the beat…')
          + ' · energy ' + Math.round(st.energy * 100) + '%';
  }

  function showPanel(show) {
    if (!S.panel.el) return false;
    S.panel.el.hidden = show === false;
    if (!S.panel.el.hidden) syncPanel();
    return !S.panel.el.hidden;
  }

  /* ---------------- capture ---------------- */

  function stopStreamTracks() {
    if (S.stream) {
      S.stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
      S.stream = null;
    }
    if (S.srcNode) { try { S.srcNode.disconnect(); } catch (_) {} S.srcNode = null; }
    S.analyser = null;
  }

  function ensureContext() {
    if (!S.ctx || S.ctx.state === 'closed') {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      S.ctx = new AC({ latencyHint: 'interactive' });
    }
    if (S.ctx.state === 'suspended') {
      // Autoplay policy can leave a boot-time context suspended; resume now
      // and again on Coffee's first click/keypress anywhere in the window.
      S.ctx.resume().catch(() => {});
      if (!S.unlockBound) {
        S.unlockBound = true;
        const unlock = () => { if (S.ctx) S.ctx.resume().catch(() => {}); };
        window.addEventListener('pointerdown', unlock, { once: true });
        window.addEventListener('keydown', unlock, { once: true });
      }
    }
    return S.ctx;
  }

  async function acquireStream(source) {
    const md = navigator.mediaDevices;
    if (!md) throw Object.assign(new Error('mediaDevices unavailable'), { reason: 'unsupported' });
    if (source === 'mic') {
      if (!md.getUserMedia) {
        throw Object.assign(new Error('Microphone capture is not available here.'), { reason: 'unsupported' });
      }
      try {
        // Raw input: echo cancellation / noise suppression / AGC would all
        // mangle music. Nothing is played back, so feedback is impossible.
        return await md.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
          video: false,
        });
      } catch (err) {
        const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
        throw Object.assign(
          new Error(denied
            ? 'Microphone was blocked. Windows Settings → Privacy → Microphone, allow desktop apps — or use Manual BPM.'
            : 'Microphone capture failed (' + (err && err.name || 'unknown') + '). Manual BPM still works.'),
          { reason: denied ? 'mic-denied' : 'mic-failed' });
      }
    }
    // Primary route: system audio. Electron's main process answers this via
    // setDisplayMediaRequestHandler with the primary screen + 'loopback'
    // audio (see INTEGRATION-music.md). video:true is required by the API
    // shape Electron expects; the video track is stopped immediately below.
    if (!md.getDisplayMedia) {
      throw Object.assign(new Error('System-audio capture is not available in this build.'), { reason: 'unsupported' });
    }
    let stream;
    try {
      stream = await md.getDisplayMedia({ audio: true, video: true });
    } catch (err) {
      const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      throw Object.assign(
        new Error(denied
          ? 'System-audio capture was denied. Try the microphone, or dance to a manual BPM.'
          : 'System-audio capture failed (' + (err && err.name || 'unknown') + '). Try the microphone or Manual BPM.'),
        { reason: denied ? 'denied' : 'capture-failed' });
    }
    // Mocha dances to sound, she does not watch the screen through this.
    stream.getVideoTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
      throw Object.assign(
        new Error('No loopback audio came back (this Windows/output-device combo may not support it). Microphone or Manual BPM will still get her dancing.'),
        { reason: 'no-audio-track' });
    }
    return stream;
  }

  async function start(source, startOpts) {
    const src = source || S.source || 'system';
    if (src === 'manual' && !S.manualBpm) S.manualBpm = 120;
    if (src === 'external' && !S.externalBpm) {
      return fail('no-external-bpm', 'No external tempo yet — nothing playing, or the bridge has not reported one.');
    }
    const token = ++S.startToken;
    stopMetronome();
    stopStreamTracks();
    S.error = null;

    if (src === 'system' || src === 'mic') {
      let stream;
      try {
        stream = await acquireStream(src);
      } catch (err) {
        if (token !== S.startToken) return getState();
        S.running = false;
        S.mode = 'off';
        endDance('capture-failed');
        // Deliberately NOT persisted as "disabled": a transient failure
        // (output device switched, privacy toggle) should not silently
        // turn the feature off forever. Tray state reads getState().
        return fail(err.reason || 'capture-failed', err.message || String(err));
      }
      if (token !== S.startToken) { // stop()/start() raced us: release quietly
        stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
        return getState();
      }
      const ctx = ensureContext();
      if (!ctx) {
        stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
        S.running = false;
        S.mode = 'off';
        return fail('unsupported', 'Web Audio is not available in this build.');
      }
      S.stream = stream;
      S.srcNode = ctx.createMediaStreamSource(stream);
      S.analyser = ctx.createAnalyser();
      S.analyser.fftSize = FFT_SIZE;
      S.analyser.smoothingTimeConstant = 0.45; // responsive; we smooth ourselves
      S.analyser.minDecibels = -90;
      S.analyser.maxDecibels = -10;
      S.freq = new Uint8Array(S.analyser.frequencyBinCount);
      S.prevFreq = new Float32Array(S.analyser.frequencyBinCount);
      S.timeDomain = new Uint8Array(S.analyser.fftSize);
      // Analysis only. NEVER connect the analyser to ctx.destination.
      S.srcNode.connect(S.analyser);
      const track = stream.getAudioTracks()[0];
      if (track) {
        track.addEventListener('ended', () => {
          if (S.stream === stream && S.running) {
            stop({ persist: false });
            fail('track-ended', 'The audio source ended (output device switched?). Toggle dance off/on to re-grab it.');
          }
        });
      }
    } else {
      ensureContext(); // harmless; keeps resume/unlock behaviour uniform
    }

    S.mode = src;
    S.source = src === 'external' ? S.source : src;
    S.running = true;
    S.startedAt = Date.now();
    resetAnalysis();
    if (src === 'manual' || src === 'external') {
      startMetronome(
        src === 'manual' ? S.manualBpm : S.externalBpm,
        startOpts && typeof startOpts.firstBeatDelayMs === 'number'
          ? startOpts.firstBeatDelayMs : 60);
    }
    startLoop();
    if (!startOpts || startOpts.persist !== false) configChanged();
    emitState();
    return getState();
  }

  function stop(stopOpts) {
    S.startToken += 1;
    stopMetronome();
    stopStreamTracks();
    if (S.raf) cancelAnimationFrame(S.raf);
    S.raf = 0;
    S.running = false;
    S.mode = 'off';
    endDance('stopped');
    if (S.ctx && S.ctx.state !== 'closed') {
      // Close outright: releases the loopback endpoint and any Windows
      // capture indicator. A fresh context is cheap on next start.
      const ctx = S.ctx;
      S.ctx = null;
      ctx.close().catch(() => {});
    }
    if (!stopOpts || stopOpts.persist !== false) configChanged();
    emitState();
    return getState();
  }

  function resetAnalysis() {
    S.energy = S.bass = S.mid = S.treble = S.rms = S.flux = 0;
    S.syntheticEnergy = 0;
    S.fluxHist = [];
    S.bassHist = [];
    if (S.prevFreq) S.prevFreq.fill(0);
    S.beats = [];
    S.detectedBpm = null;
    S.bpmConfidence = 0;
    S.loudSince = 0;
    S.lastLoudAt = 0;
    S.musicConfirmed = false;
    S.peakEnergy = 0;
    S.peakAt = 0;
    S.lowSince = 0;
    S.lowAvg = 0;
    S.fluxPeak = 0;
  }

  /* ---------------- metronome (manual / external / tap) ---------------- */

  function startMetronome(bpm, firstDelayMs) {
    stopMetronome();
    if (!bpm) return;
    const firstDelay = typeof firstDelayMs === 'number' ? firstDelayMs : 60;
    S.metronome.bpm = clamp(bpm, BPM_MIN, BPM_MAX);
    S.metronome.nextAt = now() + firstDelay;
    const tick = () => {
      if (!S.running || (S.mode !== 'manual' && S.mode !== 'external')) return;
      handleBeat(now(), 0.85, S.mode);
      S.metronome.nextAt += 60000 / S.metronome.bpm;
      const delay = Math.max(0, S.metronome.nextAt - now());
      S.metronome.timer = setTimeout(tick, delay);
    };
    S.metronome.timer = setTimeout(tick, firstDelay);
  }

  function stopMetronome() {
    if (S.metronome.timer) clearTimeout(S.metronome.timer);
    S.metronome.timer = 0;
  }

  function retimeMetronome(bpm) {
    // Keep phase: only the interval from the next beat changes.
    S.metronome.bpm = clamp(bpm, BPM_MIN, BPM_MAX);
  }

  /* ---------------- analysis ---------------- */

  function startLoop() {
    if (S.raf) return;
    S.lastFrameAt = now();
    const frame = () => {
      S.raf = requestAnimationFrame(frame);
      const t = now();
      const dt = clamp((t - S.lastFrameAt) / 1000, 0.001, 0.1);
      S.lastFrameAt = t;
      if (S.analyser && (S.mode === 'system' || S.mode === 'mic')) analyse(t, dt);
      else decaySynthetic(dt);
      updateDanceState(t);
      renderDance(t, dt);
      maybeQuip(t);
      if (t - S.lastEnergyEmitAt >= 100) {
        S.lastEnergyEmitAt = t;
        if (t - (S.lastDebugEmitAt || 0) >= 500) { S.lastDebugEmitAt = t; emitState(); }
        // detail: { energy, bass, mid, treble, bpm, dancing, source }
        emit('energy', {
          energy: S.energy, bass: S.bass, mid: S.mid, treble: S.treble,
          bpm: effectiveBpm(), dancing: S.dancing, source: S.mode,
        });
        if (S.panel.el && !S.panel.el.hidden && t - S.lastPanelAt >= 250) {
          S.lastPanelAt = t;
          syncPanel();
        }
      }
    };
    S.raf = requestAnimationFrame(frame);
  }

  function bandEnergy(freq, binHz, loHz, hiHz) {
    const lo = Math.max(1, Math.floor(loHz / binHz));
    const hi = Math.min(freq.length - 1, Math.ceil(hiHz / binHz));
    if (hi <= lo) return 0;
    let sumSq = 0;
    for (let i = lo; i <= hi; i += 1) {
      const v = freq[i] / 255;
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / (hi - lo + 1));
  }

  function analyse(t, dt) {
    const an = S.analyser;
    an.getByteFrequencyData(S.freq);
    an.getByteTimeDomainData(S.timeDomain);
    const binHz = (S.ctx ? S.ctx.sampleRate : 48000) / FFT_SIZE;

    const bass = bandEnergy(S.freq, binHz, 20, 250);
    const mid = bandEnergy(S.freq, binHz, 250, 4000);
    const treble = bandEnergy(S.freq, binHz, 4000, 12000);
    let sumSq = 0;
    for (let i = 0; i < S.timeDomain.length; i += 1) {
      const v = (S.timeDomain[i] - 128) / 128;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / S.timeDomain.length);

    // Spectral flux (positive changes only), bass-weighted: kick drums and
    // bass drops live low, and that is what a desktop pet should bounce to.
    let flux = 0;
    let weightSum = 0;
    const bassBins = Math.ceil(250 / binHz);
    for (let i = 1; i < S.freq.length; i += 1) {
      const v = S.freq[i] / 255;
      const diff = v - S.prevFreq[i];
      const w = i <= bassBins ? 2.2 : 1;
      if (diff > 0) flux += diff * w;
      weightSum += w;
      S.prevFreq[i] = v;
    }
    flux /= weightSum;
    S.flux = flux;
    S.fluxPeak = Math.max(flux, S.fluxPeak * Math.exp(-dt / 0.15));

    // Energy envelope: fast attack, slow release (feels like the song).
    const raw = clamp(bass * 0.5 + mid * 0.35 + treble * 0.15, 0, 1);
    const tau = raw > S.energy ? 0.05 : 0.45;
    const a = 1 - Math.exp(-dt / tau);
    S.energy = lerp(S.energy, raw, a);
    const bandTau = 0.12;
    const ba = 1 - Math.exp(-dt / bandTau);
    S.bass = lerp(S.bass, bass, ba);
    S.mid = lerp(S.mid, mid, ba);
    S.treble = lerp(S.treble, treble, ba);
    S.rms = rms;
    // Harmonic/tonal energy: share of 100Hz-4kHz magnitude sitting in
    // spectral peaks. Music (notes/chords) concentrates energy in peaks;
    // noise, clicks and most effects spread it flat.
    {
      const loBin = Math.max(2, Math.floor(100 / binHz));
      const hiBin = Math.min(S.freq.length - 2, Math.ceil(4000 / binHz));
      let total = 0; let peak = 0;
      for (let i = loBin; i <= hiBin; i += 1) {
        const v = S.freq[i] / 255;
        total += v;
        if (v > S.freq[i - 1] / 255 && v >= S.freq[i + 1] / 255 && v > 0.08) peak += v;
      }
      const tonalRaw = total > 0.5 ? clamp((peak / total - 0.08) / 0.30, 0, 1) : 0;
      S.tonal = lerp(S.tonal, tonalRaw, 1 - Math.exp(-dt / 0.6));
    }

    if (S.energy > S.peakEnergy || t - S.peakAt > 30000) {
      S.peakEnergy = Math.max(S.energy, t - S.peakAt > 30000 ? S.energy : S.peakEnergy);
      if (S.energy >= S.peakEnergy) S.peakAt = t;
    }

    // Loudness bookkeeping for start/stop dancing.
    if (raw > energyGate() || rms > 0.02) {
      if (!S.loudSince) S.loudSince = t;
      S.lastLoudAt = t;
    } else if (t - S.lastLoudAt > 1500) {
      S.loudSince = 0;
    }

    // Histories (pruned to their windows).
    S.fluxHist.push({ t, v: flux });
    S.bassHist.push({ t, v: bass });
    while (S.fluxHist.length && t - S.fluxHist[0].t > 3000) S.fluxHist.shift();
    while (S.bassHist.length && t - S.bassHist[0].t > 3000) S.bassHist.shift();

    detectOnset(t, flux, bass);
    detectDrop(t, bass, flux);
  }

  function decaySynthetic(dt) {
    S.syntheticEnergy *= Math.exp(-dt / 0.28);
    S.energy = lerp(S.energy, 0.18 + S.syntheticEnergy * 0.5, 1 - Math.exp(-dt / 0.1));
    S.bass = S.syntheticEnergy * 0.8;
    S.mid = S.syntheticEnergy * 0.45;
    S.treble = S.syntheticEnergy * 0.25;
    if (S.running) S.lastLoudAt = now(); // metronome never "goes silent"
  }

  function histStats(hist) {
    if (!hist.length) return { mean: 0, std: 0 };
    let mean = 0;
    hist.forEach((h) => { mean += h.v; });
    mean /= hist.length;
    let varSum = 0;
    hist.forEach((h) => { varSum += (h.v - mean) * (h.v - mean); });
    return { mean, std: Math.sqrt(varSum / hist.length) };
  }

  function detectOnset(t, flux, bass) {
    if (S.fluxHist.length < 20) return; // let the adaptive baseline settle
    const bpm = effectiveBpm();
    const refractory = bpm
      ? clamp(0.45 * (60000 / bpm), 230, 420)
      : 280;
    if (t - S.lastBeatAt < refractory) return;

    const fs = histStats(S.fluxHist);
    const bs = histStats(S.bassHist);
    // Sensitivity 0 -> strict (mean + 2.2σ), 1 -> eager (mean + 0.8σ).
    const k = 2.2 - S.sensitivity * 1.4;
    const fluxThresh = fs.mean + k * fs.std + 0.004;
    const bassThresh = bs.mean + k * bs.std + 0.05;
    const fluxHit = flux > fluxThresh;
    const bassHit = bass > bassThresh && bass > 0.22;
    if (!fluxHit && !bassHit) return;
    // A beat needs either a real bass thump or broad spectral movement —
    // a lone hi-hat tick should not make her bounce.
    if (!bassHit && bass < 0.14) return;

    const strength = clamp(
      0.45 * (flux / Math.max(fluxThresh, 1e-4) - 1)
      + 0.55 * clamp(bass, 0, 1)
      + 0.25,
      0.25, 1);
    handleBeat(t, strength, S.mode);
  }

  function handleBeat(t, strength, kind) {
    const prev = S.lastBeatAt;
    S.lastBeatAt = t;
    S.beatCount += 1;
    S.tiltSign *= -1;
    S.tilt = S.tiltSign * (1.2 + strength * 2.4);
    S.glow = clamp(0.35 + strength * 0.65, 0, 1);
    if (kind === 'manual' || kind === 'external') {
      S.syntheticEnergy = clamp(0.55 + strength * 0.45, 0, 1);
    }
    // Spring impulse: bass-heavy beats throw her higher.
    const bassBoost = kind === 'system' || kind === 'mic' ? clamp(S.bass, 0, 1) : 0.6;
    S.bounceVel += (2.6 + strength * 3.4 + bassBoost * 2.2) * S.danceLevel;

    if ((kind === 'system' || kind === 'mic') && prev) {
      S.beats.push(t);
      while (S.beats.length > 24) S.beats.shift();
      estimateBpm();
    }
    // detail: { bpm, bpmConfidence, strength, energy, bass, at, source, beatCount }
    emit('beat', {
      bpm: effectiveBpm(),
      bpmConfidence: S.bpmConfidence,
      strength,
      energy: S.energy,
      bass: S.bass,
      at: t,
      source: kind,
      beatCount: S.beatCount,
    });
  }

  function estimateBpm() {
    if (S.beats.length < 4) return;
    const intervals = [];
    for (let i = 1; i < S.beats.length; i += 1) {
      let iv = S.beats[i] - S.beats[i - 1];
      // Fold missed/double beats into the plausible tempo window once.
      if (iv > 1000 && iv <= 2000) iv /= 2;
      else if (iv >= 167 && iv < 333) iv *= 2;
      if (iv >= 60000 / BPM_MAX && iv <= 60000 / BPM_MIN) intervals.push(iv);
    }
    if (intervals.length < 3) return;
    const recent = intervals.slice(-14).sort((a, b) => a - b);
    const median = recent[Math.floor(recent.length / 2)];
    const deviations = recent.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
    const mad = deviations[Math.floor(deviations.length / 2)];
    const bpm = clamp(60000 / median, BPM_MIN, BPM_MAX);
    S.bpmConfidence = clamp(
      (1 - (mad / median) * 4) * clamp(recent.length / 6, 0, 1), 0, 1);
    // Smooth so the clip rate glides instead of jittering every beat.
    S.detectedBpm = S.detectedBpm && S.bpmConfidence >= 0.3
      ? lerp(S.detectedBpm, bpm, 0.35)
      : bpm;
  }

  function detectDrop(t, bass, flux) {
    // A drop = a real breakdown (sustained low energy) after the song has
    // already shown it can go loud, then a sudden bass surge. Tracked as an
    // armed state rather than a lookback window: a window evaluated after
    // the surge starts is polluted by the surge itself within ~350 ms.
    if (!S.dancing && !S.clipDancing) { S.lowSince = 0; return; }
    if (S.peakEnergy < 0.32 || t - S.peakAt > 30000) { S.lowSince = 0; return; }
    const lowCeiling = Math.min(0.2, S.peakEnergy * 0.45);
    if (S.energy < lowCeiling) {
      if (!S.lowSince) { S.lowSince = t; S.lowAvg = S.energy; }
      else S.lowAvg = lerp(S.lowAvg, S.energy, 0.04);
      return;
    }
    if (!S.lowSince) return;
    const breakdownMs = t - S.lowSince;
    const armed = breakdownMs >= 1700 && breakdownMs <= 20000;
    const surge = bass > Math.max(0.55, S.lowAvg * 2.6)
      && S.energy > S.lowAvg + 0.22
      && Math.max(flux, S.fluxPeak) > 0.008;
    if (!armed || !surge || t - S.lastDropAt < DROP_COOLDOWN_MS) {
      // Energy is back up without a drop (gradual build, next verse):
      // disarm so a later loud moment cannot inherit this breakdown.
      if (S.energy > 0.3 || breakdownMs > 20000) S.lowSince = 0;
      return;
    }
    S.lowSince = 0;
    S.lastDropAt = t;
    S.dropCount += 1;
    S.bounceVel += 7.5 * Math.max(S.danceLevel, 0.6);
    S.glow = 1;
    const detail = {
      bpm: effectiveBpm(), energy: S.energy, bass, at: t,
      source: S.mode, dropCount: S.dropCount,
    };
    // detail: { bpm, energy, bass, at, source, dropCount }
    emit('drop', detail);
    confetti(detail);
    maybeQuip(t, 'drop');
  }

  /* ---------------- dance controller ---------------- */

  function classify(t) {
    // Returns 'music' only for a sustained regular beat + tonal energy.
    const beatsInWindow = S.beats.filter((b) => t - b <= CLASSIFY_WINDOW_MS).length;
    const beatDensity = clamp(beatsInWindow / Math.max(minBeats(), 1), 0, 1);
    S.musicScore = clamp(
      0.45 * S.bpmConfidence + 0.25 * beatDensity + 0.30 * S.tonal, 0, 1);
    const loud = !!(S.loudSince && t - S.lastLoudAt < 1500);
    if (!loud) { S.classification = 'quiet'; S.classifySince = 0; return S.classification; }
    const passes = S.musicScore >= scoreThreshold()
      && beatsInWindow >= minBeats()
      && S.bpmConfidence >= 0.45
      && S.tonal >= 0.25;
    if (passes) {
      if (!S.classifySince) S.classifySince = t;
      if (t - S.classifySince >= confirmMs()) S.classification = 'music';
      else if (S.classification !== 'music') S.classification = 'sound';
    } else {
      S.classifySince = 0;
      // Hysteresis: once dancing, stay until the beat actually stops.
      if (!(S.classification === 'music' && t - S.lastBeatAt < NO_BEAT_EXIT_MS)) {
        S.classification = 'sound';
      }
    }
    if (S.classification === 'music' && t - S.lastBeatAt >= NO_BEAT_EXIT_MS) {
      S.classification = loud ? 'sound' : 'quiet';
      S.classifySince = 0;
    }
    return S.classification;
  }

  function updateDanceState(t) {
    const capture = S.mode === 'system' || S.mode === 'mic';
    if (capture) {
      // Manual/external BPM bypass the classifier: Coffee asked for it.
      S.musicConfirmed = classify(t) === 'music';
    } else {
      S.classification = S.running ? 'music' : 'quiet';
      S.musicConfirmed = S.running;
    }
    const busy = isBusy();
    // v6.2.1: the dance toggle gates ONLY this escalation. Beat detection
    // (and therefore the bounce in renderDance) runs regardless.
    const desired = S.running && S.danceEnabled && S.musicConfirmed && !busy;
    S.lastTrigger = !S.running ? 'capture off'
      : S.classification === 'quiet' ? 'quiet — no audio level heard (check loopback/output device)'
      : !S.musicConfirmed ? `hearing sound, classifier ${S.classification} score ${S.musicScore.toFixed(2)} (need ${scoreThreshold().toFixed(2)}), conf ${S.bpmConfidence.toFixed(2)}, tonal ${S.tonal.toFixed(2)}`
      : busy ? 'music confirmed but busy (typing/pending/drag/walking/manual)'
      : !S.danceEnabled ? 'music confirmed — dance off, bouncing only ♪'
      : 'music confirmed — dancing ♪';
    if (desired && !S.dancing) {
      S.dancing = true;
      S.danceSince = t;
      S.nextQuipCheckAt = t + QUIP_EARLIEST_MS;
      if (!S.clipDancing) {
        S.clipDancing = true;
        if (typeof S.opts.onDanceStart === 'function') {
          try { S.opts.onDanceStart(getState()); } catch (err) { console.error('[music]', err); }
        }
      }
      emitState();
    } else if (!desired && S.dancing) {
      S.dancing = false;
      S.notDancingSince = t;
      emitState();
    }
    // Clip returns to rest after ~4 s of silence, or 2.5 s of being busy —
    // brief typing pauses the bounce without thrashing the animation state.
    if (S.clipDancing && !S.dancing) {
      const quietFor = capture && S.lastLoudAt ? t - S.lastLoudAt : 0;
      if (!S.running || quietFor >= SILENCE_MS || t - S.notDancingSince >= 2500) {
        S.clipDancing = false;
        restoreRates();
        if (typeof S.opts.onDanceStop === 'function') {
          try { S.opts.onDanceStop(getState()); } catch (err) { console.error('[music]', err); }
        }
        emitState();
      }
    }
  }

  function restoreRates() {
    videoEls().forEach((v) => { try { v.playbackRate = 1; } catch (_) {} });
    S.lastRate = 1;
  }

  function endDance(reason) {
    S.dancing = false;
    S.musicConfirmed = false;
    if (S.clipDancing) {
      S.clipDancing = false;
      if (typeof S.opts.onDanceStop === 'function') {
        try { S.opts.onDanceStop(getState()); } catch (err) { console.error('[music]', err); }
      }
    }
    restoreRates();
    const host = S.opts.container;
    if (host) {
      host.classList.remove('mocha-dancing', 'dance-tier-slow', 'dance-tier-mid', 'dance-tier-fast');
      host.style.transform = '';
      host.style.setProperty('--dance-amp', '0px');
      host.style.setProperty('--dance-glow', '0');
    }
    S.danceLevel = 0;
    S.bounce = 0;
    S.bounceVel = 0;
    S.bounceOnly = false;
    S.transformDirty = false;
    void reason;
  }

  function renderDance(t, dt) {
    const host = S.opts.container;
    // Ease in over ~0.35 s, out over ~0.9 s; taper during quiet gaps so a
    // track change settles her instead of freezing mid-bounce.
    // Non-music sound (effects/voices/notifications): subtle sway only,
    // no clip switch, no full dance.
    const swayTarget = (!S.dancing && S.classification === 'sound' && !isBusy()) ? 0.16 : 0;
    S.swayLevel = lerp(S.swayLevel, swayTarget, 1 - Math.exp(-dt / 0.5));
    // v6.2.1 bounce-only mode: dance toggle OFF but music confirmed — the
    // host bounce rides the beat at full level (beat-spring impulses in
    // handleBeat scale with danceLevel, so the bounce lands exactly as it
    // does while dancing), but S.dancing stays false, so the dance clip,
    // drop confetti and genre quips never engage.
    const bounceOnly = !S.danceEnabled && S.musicConfirmed && !isBusy();
    S.bounceOnly = bounceOnly;
    let target = S.dancing ? 1 : (bounceOnly ? 1 : S.swayLevel);
    if ((S.dancing || bounceOnly) && (S.mode === 'system' || S.mode === 'mic') && S.lastLoudAt) {
      const quietFor = t - S.lastLoudAt;
      if (quietFor > 1500) target *= clamp(1 - (quietFor - 1500) / 2500, 0, 1);
    }
    const tau = target > S.danceLevel ? 0.35 : 0.9;
    S.danceLevel = lerp(S.danceLevel, target, 1 - Math.exp(-dt / tau));
    if (S.danceLevel < 0.01) S.danceLevel = target === 0 ? 0 : S.danceLevel;

    // Beat spring: impulse on each beat, damped oscillation back to rest.
    const stiffness = 150;
    const damping = 9.5;
    S.bounceVel += (-stiffness * S.bounce - damping * S.bounceVel) * dt;
    S.bounce += S.bounceVel * dt;
    S.tilt *= Math.exp(-dt / 0.22);
    S.glow *= Math.exp(-dt / 0.3);

    const bpm = effectiveBpm() || 120;
    S.swayPhase += dt * (bpm / 60) * Math.PI; // sway flips side each beat

    // BPM tier selection with dwell: candidate must hold 2.5s to switch.
    if (S.clipDancing) {
      const want = tierForBpm(bpm, S.danceTier);
      if (want !== S.danceTier) {
        if (S.tierCandidate !== want) { S.tierCandidate = want; S.tierCandidateSince = t; }
        else if (t - S.tierCandidateSince >= 2500) {
          S.danceTier = want; S.tierCandidate = null;
          if (host) {
            host.classList.remove('dance-tier-slow', 'dance-tier-mid', 'dance-tier-fast');
            host.classList.add('dance-tier-' + want);
          }
          if (typeof S.opts.onDanceTier === 'function') {
            try { S.opts.onDanceTier(want, bpm); } catch (err) { console.error('[music]', err); }
          }
          emitState();
        }
      } else S.tierCandidate = null;
    }
    // Tempo sync within tier (tier native BPM = clip native speed).
    const nativeBpm = TIER_NATIVE_BPM[S.danceTier] || 110;
    if (S.clipDancing && (t - S.lastRateAt > 500 || Math.abs(bpm / nativeBpm - S.lastRate) > 0.02)) {
      const rate = clamp(bpm / nativeBpm, 0.7, 1.35);
      videoEls().forEach((v) => { try { v.playbackRate = rate; } catch (_) {} });
      S.lastRate = rate;
      S.lastRateAt = t;
    }

    if (!host) return;
    if (S.danceLevel <= 0.001 && !S.dancing) {
      if (S.transformDirty) {
        host.classList.remove('mocha-dancing');
        host.style.transform = '';
        host.style.setProperty('--dance-amp', '0px');
        host.style.setProperty('--dance-glow', '0');
        S.transformDirty = false;
      }
      return;
    }
    const sensAmp = 0.55 + S.sensitivity * 0.95;       // 0.55 .. 1.50
    const motionScale = reducedMotion() ? 0.35 : 1;
    const tierMotion = TIER_MOTION[S.danceTier] || TIER_MOTION.mid;
    const amp = (5 + 15 * clamp(S.energy, 0, 1)) * sensAmp * motionScale * tierMotion.amp;
    const level = S.danceLevel;
    const bouncePx = clamp(S.bounce, -0.6, 1.6) * amp * level;
    const swayX = Math.sin(S.swayPhase) * amp * 0.38 * level * tierMotion.sway;
    const rotate = (Math.sin(S.swayPhase) * 2.1 * tierMotion.rotate + S.tilt) * level * motionScale;
    const squashY = 1 - clamp(S.bounce, 0, 1.4) * 0.045 * level * motionScale * tierMotion.squash;
    const squashX = 1 + clamp(S.bounce, 0, 1.4) * 0.03 * level * motionScale;
    host.classList.add('mocha-dancing');
    // v6.1.8 — no .mocha-halo toggle anymore: the ::after glow disc it
    // gated was removed from music.css entirely (Coffee: "kill the
    // glow for good"). Nothing lights up behind her in any state.
    host.style.transform =
      'translate3d(' + swayX.toFixed(2) + 'px,' + (-bouncePx).toFixed(2) + 'px,0)'
      + ' rotate(' + rotate.toFixed(2) + 'deg)'
      + ' scale(' + squashX.toFixed(3) + ',' + squashY.toFixed(3) + ')';
    host.style.setProperty('--dance-amp', (amp * level).toFixed(1) + 'px');
    host.style.setProperty('--dance-glow', (S.glow * level).toFixed(3));
    S.transformDirty = true;
  }

  /* ---------------- confetti + quips ---------------- */

  const CONFETTI_COLORS = ['#f9a8d4', '#c4b5fd', '#93c5fd', '#e5e7eb', '#d9a05b', '#f472b6'];

  function confetti(detail) {
    if (typeof S.opts.onConfetti === 'function') {
      try { S.opts.onConfetti(detail); } catch (err) { console.error('[music]', err); }
      if (S.opts.builtinConfetti !== true) return;
    }
    if (S.opts.builtinConfetti === false) return;
    const host = S.opts.container;
    if (!host || reducedMotion()) return;
    const count = 38;
    for (let i = 0; i < count; i += 1) {
      const piece = document.createElement('span');
      piece.className = 'mocha-confetti-piece';
      const angle = Math.random() * Math.PI * 2;
      const dist = 60 + Math.random() * 150;
      piece.style.setProperty('--cx', (Math.cos(angle) * dist).toFixed(0) + 'px');
      piece.style.setProperty('--cy', (Math.sin(angle) * dist - 90).toFixed(0) + 'px');
      piece.style.setProperty('--cr', (Math.random() * 720 - 360).toFixed(0) + 'deg');
      piece.style.setProperty('--cd', (950 + Math.random() * 750).toFixed(0) + 'ms');
      piece.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length];
      if (i % 3 === 0) piece.classList.add('round');
      host.appendChild(piece);
      setTimeout(() => piece.remove(), 1800);
    }
  }

  function quipCategory() {
    const bpm = effectiveBpm() || 0;
    if (S.bass > 0.6 && S.energy > 0.3) return 'heavyBass';
    if (bpm >= 132) return 'fast';
    if (bpm && bpm <= 88) return 'slow';
    return 'groove';
  }

  function maybeQuip(t, forcedCategory) {
    if (!S.dancing || isBusy()) return;
    if (t - S.lastQuipAt < QUIP_MIN_GAP_MS) return;
    if (!forcedCategory) {
      if (t < S.nextQuipCheckAt) return;
      // Occasional, not a metronome of jokes: coin flip, else check later.
      if (Math.random() > 0.55) { S.nextQuipCheckAt = t + 45000; return; }
    }
    const category = forcedCategory || quipCategory();
    const lines = QUIPS[category] || QUIPS.groove;
    S.quipIndex[category] = ((S.quipIndex[category] || 0) + 1) % lines.length;
    const text = lines[S.quipIndex[category]];
    S.lastQuipAt = t;
    S.nextQuipCheckAt = t + QUIP_MIN_GAP_MS;
    if (typeof S.opts.say === 'function') {
      try { S.opts.say(text); } catch (err) { console.error('[music]', err); }
    }
    emit('music-quip', { text, category, bpm: effectiveBpm() });
  }

  /* ---------------- public setters ---------------- */

  // v6.2.1: flip the full-dance gate without touching capture. Turning
  // dance off mid-dance winds the clip down through updateDanceState's
  // normal path (dance state clears, clip returns to rest on the usual
  // ~2.5 s rule); the bounce is driven by beat detection and never stops.
  function setDanceEnabled(enabled, setOpts) {
    S.danceEnabled = !!enabled;
    if (!setOpts || setOpts.persist !== false) configChanged();
    emitState();
    return getState();
  }

  function setSensitivity(value) {
    S.sensitivity = clamp(Number(value) || 0, 0, 1);
    syncPanel();
    configChanged();
    return S.sensitivity;
  }

  function setManualBpm(bpm) {
    if (bpm === null || bpm === undefined) {
      S.manualBpm = null;
      if (S.mode === 'manual') stop();
      else { syncPanel(); configChanged(); }
      return getState();
    }
    S.manualBpm = clamp(Math.round(Number(bpm) || 120), BPM_MIN, BPM_MAX);
    if (S.mode === 'manual' && S.running) {
      retimeMetronome(S.manualBpm);
      syncPanel();
      configChanged();
      emitState();
      return getState();
    }
    // Setting a manual tempo is user intent: dance to it now. (Restoring a
    // saved tempo at boot goes through init({manualBpm}) instead.)
    return start('manual');
  }

  function tapTempo() {
    const t = now();
    S.taps = S.taps.filter((tap) => t - tap < 2500);
    S.taps.push(t);
    if (S.taps.length > 9) S.taps.shift();
    let bpm = null;
    if (S.taps.length >= 2) {
      const intervals = [];
      for (let i = 1; i < S.taps.length; i += 1) intervals.push(S.taps[i] - S.taps[i - 1]);
      intervals.sort((a, b) => a - b);
      const median = intervals[Math.floor(intervals.length / 2)];
      bpm = clamp(Math.round(60000 / median), BPM_MIN, BPM_MAX);
      S.manualBpm = bpm;
    }
    if (S.mode === 'manual' && S.running) {
      if (bpm) retimeMetronome(bpm);
      // Phase-lock to Coffee's taps: bounce now, next beat one interval out.
      handleBeat(t, 0.85, 'manual');
      if (bpm) alignMetronome(t + 60000 / bpm);
      syncPanel();
      configChanged();
    } else {
      if (!S.manualBpm) S.manualBpm = 120;
      start('manual', { firstBeatDelayMs: 0 });
      if (bpm) {
        alignMetronome(t + 60000 / bpm);
        handleBeat(t, 0.85, 'manual'); // bounce on the tap itself
      }
    }
    return bpm;
  }

  function alignMetronome(nextBeatAt) {
    if (!S.metronome.bpm) return;
    stopMetronome();
    S.metronome.nextAt = nextBeatAt;
    const tick = () => {
      if (!S.running || (S.mode !== 'manual' && S.mode !== 'external')) return;
      handleBeat(now(), 0.85, S.mode);
      S.metronome.nextAt += 60000 / S.metronome.bpm;
      S.metronome.timer = setTimeout(tick, Math.max(0, S.metronome.nextAt - now()));
    };
    S.metronome.timer = setTimeout(tick, Math.max(0, nextBeatAt - now()));
  }

  function setExternalBpm(bpm, meta) {
    if (bpm === null || bpm === undefined) {
      S.externalBpm = null;
      S.externalMeta = null;
      if (S.mode === 'external') stop({ persist: false });
      else emitState();
      return getState();
    }
    S.externalBpm = clamp(Math.round(Number(bpm) || 0), BPM_MIN, BPM_MAX);
    S.externalMeta = meta || null;
    if (S.mode === 'external' && S.running) {
      retimeMetronome(S.externalBpm);
      emitState();
      return getState();
    }
    // While capture runs this is only a prior for the displayed BPM; it
    // never hijacks a live system/mic session. When idle, dance to it.
    // External tempo must not flip the persisted "dance on boot" switch:
    // only Coffee toggling dance (or manual/tap) persists musicEnabled.
    if (!S.running) return start('external', { persist: false });
    emitState();
    return getState();
  }

  function getState() {
    return {
      running: S.running,
      mode: S.mode,
      source: S.source,
      dancing: S.dancing,
      danceEnabled: S.danceEnabled,
      bouncing: !!S.bounceOnly,
      danceTier: S.danceTier,
      clipDancing: S.clipDancing,
      classification: S.classification,
      musicScore: Math.round(S.musicScore * 100) / 100,
      tonal: Math.round(S.tonal * 100) / 100,
      bpm: effectiveBpm(),
      detectedBpm: S.detectedBpm,
      bpmConfidence: S.bpmConfidence,
      manualBpm: S.manualBpm,
      externalBpm: S.externalBpm,
      externalMeta: S.externalMeta,
      sensitivity: S.sensitivity,
      energy: S.energy,
      bass: S.bass,
      mid: S.mid,
      treble: S.treble,
      beatCount: S.beatCount,
      dropCount: S.dropCount,
      lastBeatAt: S.lastBeatAt,
      audioContextState: S.ctx ? S.ctx.state : null,
      lastTrigger: S.lastTrigger,
      error: S.error,
      startedAt: S.startedAt || null,
    };
  }

  function destroy() {
    stop({ persist: false });
    if (S.panel.el) S.panel.el.innerHTML = '';
    S.panel = { el: null, els: {} };
    S.listeners.beat.clear();
    S.listeners.drop.clear();
    S.listeners.energy.clear();
  }

  /* Window hidden (tray) pauses rAF; on return, stale history would fake a
   * drop/beat, so reset the adaptive baselines and forgive the silence. */
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    S.lastFrameAt = now();
    S.fluxHist = [];
    S.bassHist = [];
    S.beats = [];
    if (S.prevFreq) S.prevFreq.fill(0);
    if (S.dancing) S.lastLoudAt = now();
  });
  // Release capture on unload WITHOUT persisting "disabled" — quitting the
  // app must not forget that Coffee wants dancing on next launch.
  window.addEventListener('pagehide', () => stop({ persist: false }));

  const api = {
    version: '1.0.0',
    init,
    start,
    stop,
    setSource: (source) => start(source),
    setDanceEnabled,
    setSensitivity,
    setManualBpm,
    tapTempo,
    setExternalBpm,
    onBeat: subscribe('beat'),
    onDrop: subscribe('drop'),
    onEnergy: subscribe('energy'),
    showPanel,
    togglePanel: () => showPanel(!!(S.panel.el && !S.panel.el.hidden) ? false : true),
    getState,
    destroy,
  };
  window.MochaMusic = api;
  window.MochaDanceTier = { tierForBpm, TIER_NATIVE_BPM, TIER_MOTION };
})();
