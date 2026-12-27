'use strict';
/*
 * Mocha Desktop v5 — renderer/voice-local.js
 * ---------------------------------------------------------------------------
 * window.mochaVoiceLocal (alias window.MochaVoiceLocal): the renderer half
 * of local voice. Main process (modules/voice-local.js) owns Piper +
 * whisper.cpp; this file owns the mic, playback, and manners.
 *
 *   speakLine(event, text?)  Piper wav playback, speechSynthesis fallback.
 *                            Reuses MochaVoice.lines banks + priority ladder
 *                            idea from renderer/voice.js (which stays the
 *                            fallback engine and line-bank owner).
 *   toggleDictation()        Mic -> 16kHz WAV -> whisper (main) -> text
 *                            INSERTED into the prompt box for review.
 *                            Never auto-sends. Ever.
 *   setWakeEnabled(true)     "Hey Mocha" listening. DEFAULT OFF, explicit
 *                            toggle only, visible indicator while on,
 *                            VAD-gated 2.8s chunks -> whisper-tiny (main).
 *                            Audio is processed locally, chunk WAVs are
 *                            deleted by main after transcription, nothing
 *                            is stored or transmitted.
 *
 * Bridge: window.mocha.voiceLocal* (preload additions in
 * INTEGRATION-v5-voice-brain.md). If the bridge is absent (pre-integration
 * build), speakLine still works via speechSynthesis and dictation falls
 * back to webkitSpeechRecognition when available — honest degradation.
 */
(function () {
  const PRIORITY = {
    idle: 10, rain: 30, goldenHour: 30, goodnight: 40,
    welcomeBack: 50, wake: 50, musicDrop: 60, catParade: 60,
    reply: 70, recruiter: 100,
  };
  const WAKE_RE = /\b(?:hey|hi|okay|ok|yo)[\s,!.]+(?:mocha|moka|mokka|mochaa+|moecha|macha|motcha)\b[\s,!.]*/i;

  const state = {
    inited: false,
    bridge: null,          // window.mocha (with voiceLocal* methods)
    promptEl: null,
    micBtn: null,
    setStatus: null,
    onWake: null,          // ({command, transcript}) => void
    onState: null,         // (stateSnapshot) => void
    enabled: true,         // voice lines on/off (mirrors config.voiceEnabled)
    volume: 0.5,           // v5.5.22: matches the new config default (init overrides)
    quietHours: true,
    lastInteractionAt: 0,
    piperReady: false,
    voiceLabReady: false,  // v5.1 XTTS cloned voice (preferred when ready)
    xttsWarmWait: true,    // v5.5.19: first line of the session gives the
                           // launch warm-up a few seconds before Piper covers
    sttReady: false,
    wakeReady: false,
    engine: 'speechSynthesis-fallback',
    speaking: null,        // {event, priority, audio|null}
    queue: [],
    lastSpokeAt: {},
    dictating: false,
    wakeEnabled: false,    // DEFAULT OFF — only setWakeEnabled(true) flips it
    wakeListening: false,  // mic actually open right now
    wakeCooldownUntil: 0,
  };

  /* ---------------- pure helpers (also exposed for tests) ---------------- */

  function speakable(text) {
    return String(text || '')
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2726}\u{2728}]/gu, '')
      .replace(/\s+/g, ' ').trim();
  }

  function matchWakePhrase(transcript) {
    const m = WAKE_RE.exec(String(transcript || ''));
    if (!m) return null;
    return String(transcript).slice(m.index + m[0].length).trim();
  }

  // Float32 mono samples -> 16-bit PCM WAV bytes (what whisper.cpp eats).
  function encodeWavPcm16(samples, sampleRate) {
    const n = samples.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const wstr = (off, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
    };
    wstr(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); wstr(8, 'WAVE');
    wstr(12, 'fmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);               // PCM
    v.setUint16(22, 1, true);               // mono
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true);  // byte rate
    v.setUint16(32, 2, true);               // block align
    v.setUint16(34, 16, true);              // bits
    wstr(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Uint8Array(buf);
  }

  // Linear-interpolation resample to 16kHz (plenty for speech-to-text;
  // avoids OfflineAudioContext quirks in the wake path).
  function resampleTo16k(samples, fromRate) {
    if (fromRate === 16000) return samples;
    const ratio = fromRate / 16000;
    const outLen = Math.floor(samples.length / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const lo = Math.floor(pos);
      const hi = Math.min(lo + 1, samples.length - 1);
      out[i] = samples[lo] + (samples[hi] - samples[lo]) * (pos - lo);
    }
    return out;
  }

  function rms(samples) {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    return Math.sqrt(sum / Math.max(1, samples.length));
  }

  function bytesToBase64(bytes) {
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  function isQuietNow(d) {
    if (!state.quietHours) return false;
    const h = (d || new Date()).getHours();
    return h >= 23 || h < 7;
  }

  function snapshot() {
    return {
      engine: state.engine,
      piperReady: state.piperReady,
      voiceLabReady: state.voiceLabReady,
      sttReady: state.sttReady,
      wakeReady: state.wakeReady,
      wakeEnabled: state.wakeEnabled,
      wakeListening: state.wakeListening,
      dictating: state.dictating,
      speaking: state.speaking ? state.speaking.event : null,
    };
  }
  function emitState() {
    if (state.onState) { try { state.onState(snapshot()); } catch (_) {} }
    if (state.bridge && state.bridge.voiceLocalState) {
      try { state.bridge.voiceLocalState(snapshot()); } catch (_) {}
    }
    renderWakeIndicator();
  }

  /* ---------------- wake indicator (visible whenever mic is open) ------- */
  let indicatorEl = null;
  function renderWakeIndicator() {
    if (typeof document === 'undefined') return;
    if (!state.wakeListening) {
      if (indicatorEl) indicatorEl.hidden = true;
      return;
    }
    if (!indicatorEl) {
      const style = document.createElement('style');
      style.textContent = [
        '#mocha-wake-indicator{position:fixed;left:50%;bottom:6px;',
        'transform:translateX(-50%);z-index:9999;display:flex;gap:6px;',
        'align-items:center;padding:3px 10px;border-radius:999px;',
        'background:rgba(30,18,28,.82);color:#ffd7ea;',
        'font:11px/1.4 system-ui,sans-serif;pointer-events:none;',
        'border:1px solid rgba(255,160,205,.45)}',
        '#mocha-wake-indicator .dot{width:8px;height:8px;border-radius:50%;',
        'background:#ff5fa2;box-shadow:0 0 8px #ff5fa2;',
        'animation:mocha-wake-pulse 1.6s ease-in-out infinite}',
        '@keyframes mocha-wake-pulse{50%{opacity:.35}}',
      ].join('');
      document.head.appendChild(style);
      indicatorEl = document.createElement('div');
      indicatorEl.id = 'mocha-wake-indicator';
      indicatorEl.setAttribute('aria-live', 'polite');
      indicatorEl.innerHTML = '<span class="dot"></span>'
        + '<span>Listening for “Hey Mocha” — local only</span>';
      document.body.appendChild(indicatorEl);
    }
    indicatorEl.hidden = false;
  }

  /* ---------------- TTS: Piper first, speechSynthesis fallback ---------- */

  function pickLine(event) {
    const bank = window.MochaVoice && window.MochaVoice.lines
      && window.MochaVoice.lines[event];
    if (!bank || !bank.length) return null;
    return bank[Math.floor(Math.random() * bank.length)];
  }

  function fallbackSpeak(text, done) {
    // Prefer the existing MochaVoice engine for a custom line only when it
    // will actually speak it (its idle rate-limit would eat most lines),
    // so speak directly with a feminine voice pick instead.
    const synth = window.speechSynthesis;
    if (!synth) { done(); return; }
    const u = new SpeechSynthesisUtterance(text);
    const voices = synth.getVoices() || [];
    const fem = voices.find((v) => /aria|jenny|ana|zira|samantha/i.test(v.name)
      && /^en/i.test(v.lang)) || voices.find((v) => /^en[-_]US/i.test(v.lang));
    if (fem) u.voice = fem;
    u.pitch = 1.15; u.rate = 1.02;
    u.volume = Math.min(1, Math.max(0, state.volume));
    u.onend = done; u.onerror = done;
    try { synth.speak(u); } catch (_) { done(); }
  }

  async function playItem(item) {
    state.speaking = item;
    state.lastSpokeAt[item.event] = Date.now();
    emitState();
    const finish = () => {
      if (state.speaking !== item) return;
      state.speaking = null;
      emitState();
      pump();
    };
    item.finish = finish;
    // v5.1: cloned voice first. Cache hits are instant; a miss only waits
    // ~1.5s before Piper covers this line while XTTS caches it for next time.
    if (state.bridge && state.bridge.voiceLabSpeak && state.voiceLabReady) {
      try {
        // v5.5.19: the first line after launch waits up to ~6s — the
        // background warm-up is usually mid-load, and the greeting in
        // her real voice is worth a few seconds. Later lines keep the
        // snappy 1.5s grace; Piper still covers anything slower.
        const waitMs = state.xttsWarmWait ? 6000 : 1500;
        state.xttsWarmWait = false;
        const res = await state.bridge.voiceLabSpeak(
          { text: item.text, waitMs });
        if (state.speaking !== item) return; // interrupted while generating
        if (res && res.ok && res.fileUrl) {
          const audio = new Audio(res.fileUrl);
          audio.volume = Math.min(1, Math.max(0, state.volume));
          item.audio = audio;
          audio.onended = finish;
          audio.onerror = () => fallbackSpeak(item.text, finish);
          await audio.play().catch(() => fallbackSpeak(item.text, finish));
          return;
        }
      } catch (_) { /* fall through to Piper */ }
    }
    if (state.bridge && state.bridge.voiceLocalSpeak && state.piperReady) {
      try {
        const res = await state.bridge.voiceLocalSpeak({ text: item.text });
        if (state.speaking !== item) return; // interrupted while synthesizing
        if (res && res.ok && res.fileUrl) {
          const audio = new Audio(res.fileUrl); // CSP media-src allows file:
          audio.volume = Math.min(1, Math.max(0, state.volume));
          item.audio = audio;
          audio.onended = finish;
          audio.onerror = () => fallbackSpeak(item.text, finish);
          await audio.play().catch(() => fallbackSpeak(item.text, finish));
          return;
        }
      } catch (_) { /* fall through to fallback */ }
    }
    if (state.speaking === item) fallbackSpeak(item.text, finish);
  }

  function pump() {
    if (state.speaking || !state.queue.length || !state.enabled) return;
    state.queue.sort((a, b) => b.priority - a.priority
      || a.queuedAt - b.queuedAt);
    playItem(state.queue.shift());
  }

  function stopSpeaking() {
    state.queue = [];
    if (state.speaking) {
      const item = state.speaking;
      state.speaking = null;
      if (item.audio) { try { item.audio.pause(); } catch (_) {} }
      if (window.speechSynthesis) {
        try { window.speechSynthesis.cancel(); } catch (_) {}
      }
    }
    emitState();
  }

  /**
   * speakLine(event, customText?, opts?) — same call shape as
   * MochaVoice.speak so the coordinator can route events here when Piper
   * is ready and leave voice.js as the no-setup fallback.
   */
  function speakLine(event, customText, opts) {
    const userInitiated = !!(opts && opts.userInitiated);
    if (!state.enabled) return false;
    const text = speakable(customText || pickLine(event) || '');
    if (!text) return false;
    const recentlyInteracted = Date.now() - state.lastInteractionAt < 120000;
    if (isQuietNow() && event !== 'wake' && !userInitiated
        && !recentlyInteracted) return false;
    const now = Date.now();
    const last = state.lastSpokeAt[event] || 0;
    if (!(opts && opts.force) && event === 'idle' && now - last < 8 * 60 * 1000) return false;
    if (event !== 'recruiter' && event !== 'reply' && event !== 'idle'
        && now - last < 20000) return false;
    const item = { event, text,
      priority: PRIORITY[event] != null ? PRIORITY[event] : 45,
      queuedAt: now, audio: null };
    if (state.speaking) {
      if (item.priority > state.speaking.priority) {
        stopSpeaking();
        playItem(item);
        return true;
      }
      if (event === 'idle') return false;
      state.queue.push(item);
      return true;
    }
    playItem(item);
    return true;
  }

  /* ---------------- mic capture shared bits ------------------------------ */

  async function getMicStream() {
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true,
        autoGainControl: true },
    });
  }

  function insertIntoPrompt(text) {
    const clean = String(text || '').trim();
    if (!clean || !state.promptEl) return false;
    const base = state.promptEl.value.trim();
    state.promptEl.value = (base ? base + ' ' : '') + clean;
    state.promptEl.dispatchEvent(new Event('input', { bubbles: true }));
    state.promptEl.focus();
    return true; // review-then-send: deliberately NO send call here
  }

  /* ---------------- dictation (push-to-talk, review before send) --------- */
  let dictation = null; // {stream, recorder, chunks}

  async function startDictation() {
    if (state.dictating) return false;
    if (!state.bridge || !state.bridge.voiceLocalTranscribe || !state.sttReady) {
      return startDictationFallback();
    }
    let stream;
    try {
      stream = await getMicStream();
    } catch (_) {
      if (state.setStatus) {
        state.setStatus('Mic blocked — check Windows mic permission for Mocha.');
      }
      return false;
    }
    pauseWakeForDictation();
    const recorder = new MediaRecorder(stream);
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      state.dictating = false;
      if (state.micBtn) state.micBtn.classList.remove('listening');
      emitState();
      resumeWakeAfterDictation();
      try {
        if (state.setStatus) state.setStatus('Transcribing locally…');
        const blob = new Blob(chunks, { type: recorder.mimeType });
        const wavBase64 = await blobToWav16kBase64(blob);
        const res = await state.bridge.voiceLocalTranscribe(
          { wavBase64, purpose: 'dictation' });
        if (res && res.ok && res.text) {
          insertIntoPrompt(res.text);
          if (state.setStatus) {
            state.setStatus('Voice draft ready — review it, then send. '
              + '(transcribed on this PC)');
          }
        } else if (state.setStatus) {
          state.setStatus('Didn\'t catch that'
            + (res && res.error ? ' (' + res.error + ')' : '')
            + ' — try again closer to the mic.');
        }
      } catch (err) {
        if (state.setStatus) {
          state.setStatus('Voice draft hiccup: '
            + String(err && err.message || err));
        }
      }
    };
    dictation = { stream, recorder };
    state.dictating = true;
    if (state.micBtn) state.micBtn.classList.add('listening');
    if (state.setStatus) {
      state.setStatus('Listening… click the mic again to stop, '
        + 'then review the draft before sending.');
    }
    emitState();
    recorder.start();
    return true;
  }

  function stopDictation() {
    if (dictation && dictation.recorder.state !== 'inactive') {
      dictation.recorder.stop();
      dictation = null;
      return true;
    }
    if (fallbackRecognition) {
      try { fallbackRecognition.stop(); } catch (_) {}
      return true;
    }
    return false;
  }

  function toggleDictation() {
    return state.dictating ? (stopDictation(), true) : startDictation();
  }

  async function blobToWav16kBase64(blob) {
    const arrayBuf = await blob.arrayBuffer();
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    try {
      const decoded = await ctx.decodeAudioData(arrayBuf);
      const mono = decoded.getChannelData(0);
      const samples16k = resampleTo16k(mono, decoded.sampleRate);
      return bytesToBase64(encodeWavPcm16(samples16k, 16000));
    } finally {
      ctx.close().catch(() => {});
    }
  }

  // Pre-setup fallback: Chromium speech recognition (may need network —
  // the status line says so; local whisper is the real path).
  let fallbackRecognition = null;
  function startDictationFallback() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      if (state.setStatus) {
        state.setStatus('Local voice not set up yet — tray menu → '
          + '“Set up local voice” once, then the mic works offline.');
      }
      return false;
    }
    const rec = new SR();
    rec.lang = 'en-US';
    rec.interimResults = false;
    rec.onstart = () => {
      state.dictating = true;
      if (state.micBtn) state.micBtn.classList.add('listening');
      if (state.setStatus) {
        state.setStatus('Listening (browser speech — set up local voice '
          + 'for offline whisper)… review before sending.');
      }
      emitState();
    };
    rec.onresult = (event) => {
      let transcript = '';
      for (const r of event.results) transcript += r[0].transcript;
      insertIntoPrompt(transcript);
    };
    rec.onerror = (event) => {
      if (state.setStatus) {
        state.setStatus('Voice draft hiccup (' + (event.error || 'unknown')
          + '). Typing still works.');
      }
    };
    rec.onend = () => {
      state.dictating = false;
      fallbackRecognition = null;
      if (state.micBtn) state.micBtn.classList.remove('listening');
      emitState();
    };
    fallbackRecognition = rec;
    try { rec.start(); return true; } catch (_) { return false; }
  }

  /* ---------------- wake word: VAD-gated whisper-tiny chunks ------------- */
  let wake = null; // {stream, ctx, processor, buffer:[], peakRms, timer, busy}
  let wakePausedForDictation = false;

  async function startWake() {
    if (wake || state.dictating) return;
    if (!state.bridge || !state.bridge.voiceLocalTranscribe || !state.wakeReady) {
      if (state.setStatus) {
        state.setStatus('Wake word needs local voice setup first '
          + '(tray → “Set up local voice”).');
      }
      state.wakeEnabled = false;
      emitState();
      return;
    }
    let stream;
    try {
      stream = await getMicStream();
    } catch (_) {
      if (state.setStatus) {
        state.setStatus('Mic blocked — wake word off. Check Windows '
          + 'mic permission for Mocha.');
      }
      state.wakeEnabled = false;
      emitState();
      return;
    }
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const source = ctx.createMediaStreamSource(stream);
    // ScriptProcessor is deprecated but universally available in Electron
    // and this is a tiny always-on tap; AudioWorklet needs a separate
    // module file + CSP worker-src, noted as a v5.1 upgrade in the doc.
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    wake = { stream, ctx, processor, chunks: [], peakRms: 0, busy: false,
      overlap: null };
    processor.onaudioprocess = (e) => {
      if (!wake) return;
      const data = e.inputBuffer.getChannelData(0);
      wake.chunks.push(new Float32Array(data));
      const level = rms(data);
      if (level > wake.peakRms) wake.peakRms = level;
    };
    source.connect(processor);
    processor.connect(ctx.destination); // required for processing to run
    state.wakeListening = true;
    emitState();
    wake.timer = setInterval(flushWakeChunk, 2800);
  }

  async function flushWakeChunk() {
    if (!wake || wake.busy) return;
    const chunks = wake.chunks;
    const peak = wake.peakRms;
    const overlap = wake.overlap;
    wake.chunks = [];
    wake.peakRms = 0;
    // Keep the last ~0.8s as overlap so "hey | mocha" split across chunk
    // boundaries still matches in the next window.
    const totalLen = chunks.reduce((a, c) => a + c.length, 0);
    const keep = Math.floor(wake.ctx.sampleRate * 0.8);
    if (totalLen > keep) {
      const tail = new Float32Array(keep);
      let written = 0;
      for (let i = chunks.length - 1; i >= 0 && written < keep; i--) {
        const take = Math.min(chunks[i].length, keep - written);
        tail.set(chunks[i].subarray(chunks[i].length - take), keep - written - take);
        written += take;
      }
      wake.overlap = tail;
    }
    // VAD gate: silence (or Mocha herself talking) never reaches whisper.
    if (peak < 0.012 || state.speaking || state.dictating
        || Date.now() < state.wakeCooldownUntil) return;
    let samples = new Float32Array((overlap ? overlap.length : 0) + totalLen);
    let off = 0;
    if (overlap) { samples.set(overlap, 0); off = overlap.length; }
    for (const c of chunks) { samples.set(c, off); off += c.length; }
    wake.busy = true;
    try {
      const wav = encodeWavPcm16(resampleTo16k(samples, wake.ctx.sampleRate), 16000);
      const res = await state.bridge.voiceLocalTranscribe(
        { wavBase64: bytesToBase64(wav), purpose: 'wake' });
      if (res && res.ok && res.wake) {
        state.wakeCooldownUntil = Date.now() + 5000;
        const payload = { command: res.command || '', transcript: res.text };
        if (state.bridge.voiceLocalWake) {
          try { state.bridge.voiceLocalWake(payload); } catch (_) {}
        }
        if (state.onWake) { try { state.onWake(payload); } catch (_) {} }
        // If he said a command after the phrase, draft it for review —
        // still never auto-send.
        if (payload.command) insertIntoPrompt(payload.command);
      }
    } catch (_) { /* a missed chunk is just a missed chunk */ }
    finally { if (wake) wake.busy = false; }
  }

  function stopWake() {
    if (wake) {
      clearInterval(wake.timer);
      try { wake.processor.disconnect(); } catch (_) {}
      wake.stream.getTracks().forEach((t) => t.stop());
      wake.ctx.close().catch(() => {});
      wake = null;
    }
    state.wakeListening = false;
    emitState();
  }

  function pauseWakeForDictation() {
    if (wake) { wakePausedForDictation = true; stopWake(); }
  }
  function resumeWakeAfterDictation() {
    if (wakePausedForDictation && state.wakeEnabled) {
      wakePausedForDictation = false;
      startWake();
    }
  }

  // THE toggle. Default OFF; only an explicit true opens the mic.
  function setWakeEnabled(on) {
    state.wakeEnabled = on === true;
    if (state.wakeEnabled) startWake();
    else stopWake();
    emitState();
    return state.wakeEnabled;
  }

  /* ---------------- init / status ---------------------------------------- */

  async function refreshStatus() {
    if (state.bridge && state.bridge.voiceLocalStatus) {
      try {
        const st = await state.bridge.voiceLocalStatus();
        if (st) {
          state.piperReady = !!st.piperReady;
          state.sttReady = !!st.sttReady;
          state.wakeReady = !!st.wakeReady;
          state.engine = st.engine || state.engine;
        }
      } catch (_) {}
    }
    if (state.bridge && state.bridge.voiceLabStatus) {
      try {
        const st = await state.bridge.voiceLabStatus();
        if (st) state.voiceLabReady = !!st.ready;
      } catch (_) {}
    }
    emitState();
    return snapshot();
  }

  function init(opts) {
    const o = opts || {};
    state.bridge = o.bridge || window.mocha || null;
    state.promptEl = o.promptEl || document.getElementById('prompt');
    state.micBtn = o.micBtn || document.getElementById('mic');
    state.setStatus = o.setStatus || null;
    state.onWake = o.onWake || null;
    state.onState = o.onState || null;
    if (typeof o.enabled === 'boolean') state.enabled = o.enabled;
    if (typeof o.volume === 'number') state.volume = o.volume;
    if (o.quietHours !== undefined) state.quietHours = o.quietHours;
    state.inited = true;
    if (state.bridge && state.bridge.on && !state._listening) {
      state._listening = true;
      // Tray toggles arrive here (coordinator adds these channels).
      state.bridge.on('mocha:voice-local-config', (cfg) => {
        if (!cfg) return;
        if (typeof cfg.enabled === 'boolean') state.enabled = cfg.enabled;
        if (typeof cfg.volume === 'number') state.volume = cfg.volume;
        if (typeof cfg.quietHours === 'boolean') {
          state.quietHours = cfg.quietHours;
        }
        if (typeof cfg.wakeEnabled === 'boolean') {
          setWakeEnabled(cfg.wakeEnabled);
        }
        if (cfg.refreshStatus) refreshStatus();
      });
      state.bridge.on('mocha:voice-lab-config', (cfg) => {
        if (cfg && cfg.refreshStatus) refreshStatus();
      });
      state.bridge.on('mocha:voice-lab-progress', (p) => {
        if (state.setStatus && p && p.label
            && (p.phase === 'setup' || p.phase === 'pregenerate')) {
          state.setStatus(p.label
            + (typeof p.pct === 'number' && p.pct > 0 && p.pct < 100
              ? ' ' + p.pct + '%' : ''));
        }
        // v5.5.11: main sends phase 'idle' on startup when NO setup is
        // running — clear the status line so a previous launch's dead
        // progress ("Bootstrapping pip… 8%") never ghosts the bubble.
        if (state.setStatus && p && p.phase === 'idle') state.setStatus('');
        if (p && (p.phase === 'done' || p.phase === 'error')) refreshStatus();
      });
      // Profile just activated: pre-generate the core quip bank so
      // everyday lines are instant cache hits in her real voice.
      state.bridge.on('mocha:voice-lab-pregenerate', () => {
        const banks = window.MochaVoice && window.MochaVoice.lines;
        if (!banks || !state.bridge.voiceLabPregenerate) return;
        // v5.5.19: ALL standard lines — every MochaVoice bank plus the
        // startup greetings (renderer.js exposes them on window), so a
        // full pre-cache retires Piper for everyday lines.
        const lines = Object.values(banks).flat()
          .concat(Array.isArray(window.MOCHA_EXTRA_VOICE_LINES)
            ? window.MOCHA_EXTRA_VOICE_LINES : []);
        state.bridge.voiceLabPregenerate({ lines })
          .then(() => refreshStatus()).catch(() => {});
      });
      state.bridge.on('mocha:voice-local-progress', (p) => {
        if (state.setStatus && p && p.label) {
          state.setStatus(p.label
            + (typeof p.pct === 'number' && p.pct > 0 && p.pct < 100
              ? ' ' + p.pct + '%' : ''));
        }
        if (p && p.phase === 'done') refreshStatus();
      });
    }
    refreshStatus().then(() => {
      // Wake word starts ONLY if config explicitly had it on (Coffee
      // flipped the tray toggle in a previous session).
      if (o.wakeEnabled === true) setWakeEnabled(true);
    });
    return api;
  }

  const api = {
    init,
    speakLine,
    speakText: (text, opts) => speakLine('idle', text,
      { userInitiated: true, force: true, ...(opts || {}) }),
    stopSpeaking,
    toggleDictation,
    startDictation,
    stopDictation,
    setWakeEnabled,
    refreshStatus,
    noteInteraction: () => { state.lastInteractionAt = Date.now(); },
    setEnabled: (on) => { state.enabled = !!on; if (!on) stopSpeaking(); },
    setVolume: (v) => {
      const n = Number(v);
      if (Number.isFinite(n)) state.volume = Math.min(1, Math.max(0, n));
    },
    getState: snapshot,
    _test: { speakable, matchWakePhrase, encodeWavPcm16, resampleTo16k, rms },
  };

  window.mochaVoiceLocal = api;
  window.MochaVoiceLocal = api;
})();
