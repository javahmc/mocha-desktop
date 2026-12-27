'use strict';
/*
 * Mocha Voice Lab window (renderer).
 * Intake paths:
 *   Upload  wav/mp3/m4a -> decodeAudioData -> mono 22050Hz -> trim silence
 *   Record  script lines one at a time -> per-take level check + trim ->
 *           concatenate best takes (target 60-120s) with short pauses
 * Both produce one normalized reference WAV (base64) sent to main with an
 * explicit consent confirmation + note. Nothing is uploaded anywhere:
 * decode/trim/concat all happen in this window, files land in
 * %APPDATA%\MochaDesktop\voice-lab\ via the main process.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const TARGET_RATE = 22050; // XTTS speaker reference rate
  const MIN_SEC = 30;
  const MAX_SEC = 300;

  const SCRIPT_LINES = [
    "Morning, Coffee. I woke up cute, obviously. What are we building today?",
    "Okay, so boom. I was sitting on your taskbar minding my business, and the cats started a whole parade.",
    "You got this. One yes is all we need, and luck rewards the moving man.",
    "Wait, run that back. That drop ate and left no crumbs, I am so serious right now.",
    "Hydrate. Yes, you. I saw that. Drink some water before I start charging rent in compliments.",
    "Goodnight, handsome. I'll guard the desktop. You go dream about that offer letter.",
    "Rain's starting, so it's cozy hours. Blanket energy, but make it productive.",
    "Stop everything. A recruiter just slid in. We ball, baby, we ball!",
    "I'm not procrastinating, I'm supervising. There's a difference, and it's important.",
    "Golden hour glow hits different. Pause for two seconds and enjoy it with me.",
    "There he is. Missed you. I kept your desktop warm and only touched a little bit of everything.",
    "Alright, focus up. Bangs are bangin', standards are high, and somebody point me at the money.",
  ];

  const state = {
    mode: 'upload',            // upload | record
    reference: null,           // { samples:Float32Array, seconds, label }
    takes: [],                 // recorded takes { samples, seconds, peak, rms }
    lineIdx: 0,
    recording: null,           // { stream, recorder, chunks, ctx, analyser, raf }
    status: null,
  };

  /* ---------------- audio helpers ---------------- */

  function encodeWavPcm16(samples, sampleRate) {
    const n = samples.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const wstr = (off, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
    };
    wstr(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); wstr(8, 'WAVE');
    wstr(12, 'fmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    wstr(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Uint8Array(buf);
  }

  function bytesToBase64(bytes) {
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  function resample(samples, fromRate, toRate) {
    if (fromRate === toRate) return samples;
    const ratio = fromRate / toRate;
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

  // Trim leading/trailing silence (keep a 120ms pad so onsets survive).
  function trimSilence(samples, rate, threshold) {
    const th = threshold || 0.012;
    let start = 0;
    let end = samples.length;
    while (start < end && Math.abs(samples[start]) < th) start++;
    while (end > start && Math.abs(samples[end - 1]) < th) end--;
    const pad = Math.floor(rate * 0.12);
    start = Math.max(0, start - pad);
    end = Math.min(samples.length, end + pad);
    return samples.slice(start, end);
  }

  function levelStats(samples) {
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
      sum += samples[i] * samples[i];
    }
    return { peak, rms: Math.sqrt(sum / Math.max(1, samples.length)) };
  }

  // Gentle peak normalization so quiet recordings clone at sane volume.
  function normalize(samples, targetPeak) {
    const { peak } = levelStats(samples);
    if (!peak || peak >= (targetPeak || 0.89)) return samples;
    const gain = Math.min(4, (targetPeak || 0.89) / peak);
    const out = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) out[i] = samples[i] * gain;
    return out;
  }

  async function decodeToMono(arrayBuffer) {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    try {
      const audio = await ctx.decodeAudioData(arrayBuffer);
      const len = audio.length;
      const mono = new Float32Array(len);
      for (let ch = 0; ch < audio.numberOfChannels; ch++) {
        const data = audio.getChannelData(ch);
        for (let i = 0; i < len; i++) mono[i] += data[i] / audio.numberOfChannels;
      }
      return { samples: resample(mono, audio.sampleRate, TARGET_RATE),
        rate: TARGET_RATE };
    } finally {
      ctx.close().catch(() => {});
    }
  }

  function setReference(samples, label) {
    let clean = trimSilence(samples, TARGET_RATE);
    const maxSamples = MAX_SEC * TARGET_RATE;
    if (clean.length > maxSamples) clean = clean.slice(0, maxSamples);
    clean = normalize(clean);
    const seconds = clean.length / TARGET_RATE;
    state.reference = { samples: clean, seconds, label };
    const note = $('reference-note');
    if (seconds < MIN_SEC) {
      note.innerHTML = `<span class="err">Reference is ${seconds.toFixed(1)}s — need at least ${MIN_SEC}s of clean speech.</span> ${label || ''}`;
    } else {
      note.innerHTML = `<span class="ok">Reference ready: ${seconds.toFixed(1)}s</span> ${label || ''}`
        + (seconds < 60 ? ' (60–120s clones best — more clean speech helps)' : '');
    }
  }

  /* ---------------- upload intake ---------------- */

  async function handleFile(file) {
    if (!file) return;
    $('drop-name').textContent = file.name + ' — decoding…';
    try {
      const { samples } = await decodeToMono(await file.arrayBuffer());
      setReference(samples, '(' + file.name + ')');
      $('drop-name').textContent = file.name;
    } catch (err) {
      $('drop-name').innerHTML = '<span class="err">Could not decode that file — wav/mp3/m4a work best.</span>';
    }
  }

  const dropZone = $('drop-zone');
  dropZone.addEventListener('click', () => $('file-input').click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') $('file-input').click();
  });
  $('file-input').addEventListener('change', (e) => {
    handleFile(e.target.files && e.target.files[0]);
  });
  ['dragenter', 'dragover'].forEach((ev) => dropZone.addEventListener(ev, (e) => {
    e.preventDefault(); dropZone.classList.add('dragging');
  }));
  ['dragleave', 'drop'].forEach((ev) => dropZone.addEventListener(ev, (e) => {
    e.preventDefault(); dropZone.classList.remove('dragging');
  }));
  dropZone.addEventListener('drop', (e) => {
    const file = e.dataTransfer && e.dataTransfer.files
      && e.dataTransfer.files[0];
    handleFile(file);
  });

  /* ---------------- recording helper ---------------- */

  function renderScript() {
    const total = state.takes.reduce((a, t) => a + t.seconds, 0);
    $('script-line').textContent = state.lineIdx < SCRIPT_LINES.length
      ? '“' + SCRIPT_LINES[state.lineIdx] + '”'
      : 'All lines done — nice. You can redo any take or create the profile.';
    $('script-progress').textContent =
      `Line ${Math.min(state.lineIdx + 1, SCRIPT_LINES.length)} of ${SCRIPT_LINES.length}`;
    $('takes-note').textContent = state.takes.length
      ? `${state.takes.length} take(s), ${total.toFixed(1)}s of clean speech`
        + (total < 60 ? ' — keep going, 60–120s is the sweet spot.' : ' — that\'s plenty.')
      : 'No takes yet.';
    if (state.takes.length) rebuildRecordedReference();
  }

  function rebuildRecordedReference() {
    // Best takes first is over-engineering; script order keeps prosody
    // varied. 0.3s pauses between takes, cap at 120s.
    const pause = new Float32Array(Math.floor(TARGET_RATE * 0.3));
    const parts = [];
    let total = 0;
    for (const take of state.takes) {
      if (total > 120) break;
      parts.push(take.samples, pause);
      total += take.seconds + 0.3;
    }
    const len = parts.reduce((a, p) => a + p.length, 0);
    const joined = new Float32Array(len);
    let off = 0;
    for (const p of parts) { joined.set(p, off); off += p.length; }
    setReference(joined, '(recorded script lines)');
  }

  async function toggleRecord() {
    if (state.recording) { stopRecord(); return; }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true,
          autoGainControl: true },
      });
    } catch (_) {
      $('level-note').innerHTML =
        '<span class="err">Mic blocked — check Windows mic permission for Mocha.</span>';
      return;
    }
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    const recorder = new MediaRecorder(stream);
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const rec = { stream, recorder, chunks, ctx, analyser, raf: 0 };
    state.recording = rec;
    $('record-btn').textContent = '■ Stop';
    $('level-note').textContent = 'Recording — read the line like you mean it.';
    const buf = new Float32Array(analyser.fftSize);
    const meter = () => {
      if (state.recording !== rec) return;
      analyser.getFloatTimeDomainData(buf);
      const { peak, rms } = levelStats(buf);
      $('level-bar').style.width =
        Math.min(100, Math.round(peak * 110)) + '%';
      $('level-note').textContent = peak > 0.92
        ? 'Too hot — clipping. Back off the mic a little.'
        : rms < 0.01 ? 'Very quiet — get closer to the mic.'
        : 'Level looks good.';
      rec.raf = requestAnimationFrame(meter);
    };
    meter();
    recorder.onstop = async () => {
      cancelAnimationFrame(rec.raf);
      $('level-bar').style.width = '0%';
      stream.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});
      try {
        const blob = new Blob(chunks, { type: recorder.mimeType });
        const { samples } = await decodeToMono(await blob.arrayBuffer());
        const trimmed = trimSilence(samples, TARGET_RATE);
        const stats = levelStats(trimmed);
        const seconds = trimmed.length / TARGET_RATE;
        if (seconds < 1.5 || stats.rms < 0.008) {
          $('level-note').innerHTML =
            '<span class="err">That take was too quiet/short — try the line again.</span>';
        } else {
          state.takes.push({ samples: normalize(trimmed), seconds,
            peak: stats.peak, rms: stats.rms });
          state.lineIdx = Math.min(state.lineIdx + 1, SCRIPT_LINES.length);
          $('level-note').innerHTML =
            `<span class="ok">Take saved (${seconds.toFixed(1)}s).</span>`;
        }
      } catch (_) {
        $('level-note').innerHTML =
          '<span class="err">Could not decode that take — try again.</span>';
      }
      renderScript();
    };
    recorder.start();
  }

  function stopRecord() {
    const rec = state.recording;
    if (!rec) return;
    state.recording = null;
    $('record-btn').textContent = '● Record line';
    try { rec.recorder.stop(); } catch (_) {}
  }

  $('record-btn').addEventListener('click', toggleRecord);
  $('skip-line').addEventListener('click', () => {
    state.lineIdx = Math.min(state.lineIdx + 1, SCRIPT_LINES.length);
    renderScript();
  });
  $('redo-line').addEventListener('click', () => {
    if (state.takes.length) {
      state.takes.pop();
      state.lineIdx = Math.max(0, state.lineIdx - 1);
      renderScript();
    }
  });

  /* ---------------- tabs ---------------- */

  function setMode(mode) {
    state.mode = mode;
    $('tab-upload').classList.toggle('active', mode === 'upload');
    $('tab-record').classList.toggle('active', mode === 'record');
    $('pane-upload').hidden = mode !== 'upload';
    $('pane-record').hidden = mode !== 'record';
    if (mode === 'record') renderScript();
  }
  $('tab-upload').addEventListener('click', () => setMode('upload'));
  $('tab-record').addEventListener('click', () => setMode('record'));

  /* ---------------- engine + profiles ---------------- */

  function renderStatus(st) {
    state.status = st;
    const engine = $('engine-status');
    if (!st) { engine.textContent = 'Status unavailable.'; return; }
    engine.innerHTML = st.xttsInstalled
      ? '<span class="ok">XTTS installed</span>'
        + (st.workerReady ? ` — worker ready (${(st.workerDevice || 'cpu').toUpperCase()})`
          : ' — worker loads on first use')
        + (st.activeProfileName
          ? `<br>Active voice: <strong>${escapeHtml(st.activeProfileName)}</strong>`
          : '<br>No active voice profile yet — Piper is covering.')
      : 'XTTS engine not ready. Piper/speechSynthesis is covering. '
        + 'The probe result below is the ground truth — no guessing.';
    renderProbe(st);
    // v5.5.22: keep the volume slider in sync with config (unless the
    // user is mid-drag on it right now).
    if (volSlider && typeof st.volume === 'number'
        && document.activeElement !== volSlider) {
      volSlider.value = String(Math.round(st.volume * 100));
      $('voice-volume-label').textContent = Math.round(st.volume * 100) + '%';
    }
    $('setup-xtts').disabled = !!st.setupRunning;
    $('setup-xtts').textContent = st.xttsInstalled
      ? 'Re-run XTTS setup' : 'Set up XTTS (~5GB once)';
    // v5.5.19: pre-cache button + progress (polled from status()).
    const preBtn = $('precache-lines');
    if (preBtn) {
      const pp = st.pregenerateProgress || {};
      preBtn.disabled = !st.ready || !!st.pregenerating;
      $('precache-progress').hidden = !st.pregenerating;
      if (st.pregenerating) {
        $('precache-bar').style.width = (pp.pct || 0) + '%';
        $('precache-status').textContent = pp.label || 'Pre-caching…';
        setTimeout(refresh, 1500); // poll faster while it runs
      } else if (pp.label) {
        $('precache-status').textContent = pp.label;
      } else {
        $('precache-status').textContent = st.ready
          ? '' : 'Needs XTTS ready + an active profile.';
      }
    }
    // v5.5.19: warm-up state, one quiet line under the engine status.
    const wu = st.warmUp;
    if (wu && wu.state && wu.state !== 'idle') {
      engine.innerHTML += '<br><span class="fine">Voice warm-up: '
        + escapeHtml(wu.state)
        + (wu.state === 'ready' && wu.readyAt && wu.startedAt
          ? ' (' + Math.round((wu.readyAt - wu.startedAt) / 100) / 10 + 's)'
          : '')
        + (wu.error ? ' — ' + escapeHtml(wu.error) : '')
        + '</span>';
    }

    const wrap = $('profiles');
    if (!st.profiles || !st.profiles.length) {
      wrap.textContent = 'No profiles yet — create one below.';
      return;
    }
    wrap.innerHTML = '';
    for (const p of st.profiles) {
      const row = document.createElement('div');
      row.className = 'profile';
      const active = p.id === st.activeProfileId;
      row.innerHTML = `<div class="meta">
          <span class="name">${escapeHtml(p.name)}</span>
          ${active ? '<span class="badge">ACTIVE</span>' : ''}
          <div class="fine">${escapeHtml(p.source)} · ${p.referenceSeconds || '?'}s reference · ${p.cachedLines} cached line(s)
          ${p.consentNote ? '<br>Consent: ' + escapeHtml(p.consentNote) : ''}</div>
        </div>`;
      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.textContent = active ? 'Deactivate' : 'Set active';
      useBtn.addEventListener('click', async () => {
        useBtn.disabled = true;
        const res = await window.mocha.voiceLabSetActive(
          { id: active ? '' : p.id });
        if (!res.ok) alert(res.error);
        refresh();
      });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        if (!confirm(`Delete "${p.name}"? Samples, reference, and cached lines are removed from this PC.`)) return;
        const res = await window.mocha.voiceLabDeleteProfile({ id: p.id });
        if (!res.ok) alert(res.error);
        refresh();
      });
      row.append(useBtn, delBtn);
      wrap.appendChild(row);
    }
  }

  /* v5.5.16: the Engine card shows the readiness probe's actual
   * stdout/stderr/result — never a blind "not set up yet" again. */
  function renderProbe(st) {
    const box = $('probe-box');
    if (!box) return;
    if (st.xttsInstalled) {
      box.hidden = false;
      $('probe-result').innerHTML = '<span class="ok">Engine probe: PASS</span>'
        + (st.xttsProbeAt
          ? ' <span class="fine">' + new Date(st.xttsProbeAt).toLocaleTimeString() + '</span>'
          : ' <span class="fine">(setup marker present)</span>');
      showPre('probe-out', st.xttsProbeStdout ? 'stdout: ' + st.xttsProbeStdout : '');
      showPre('probe-err', st.xttsProbeStderr ? 'stderr: ' + st.xttsProbeStderr : '');
      return;
    }
    box.hidden = false;
    if (st.xttsProbeRunning || st.xttsProbed === null || st.xttsProbed === undefined) {
      $('probe-result').textContent = 'Engine probe: running import test (import TTS, torch)…';
      showPre('probe-out', '');
      showPre('probe-err', '');
      return;
    }
    $('probe-result').innerHTML = '<span class="err">Engine probe: FAIL</span> — '
      + escapeHtml(st.xttsProbeError || 'import test failed');
    showPre('probe-out', st.xttsProbeStdout ? 'stdout: ' + st.xttsProbeStdout : '');
    showPre('probe-err', st.xttsProbeStderr ? 'stderr: ' + st.xttsProbeStderr : '');
  }
  function showPre(id, text) {
    const el = $(id);
    if (!el) return;
    el.hidden = !text;
    if (text) el.textContent = text;
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  async function refresh() {
    try { renderStatus(await window.mocha.voiceLabStatus()); }
    catch (_) { renderStatus(null); }
  }

  $('probe-xtts').addEventListener('click', async () => {
    $('probe-xtts').disabled = true;
    $('probe-result').textContent = 'Engine probe: running import test…';
    try { renderStatus(await window.mocha.voiceLabProbe()); }
    catch (_) { refresh(); }
    $('probe-xtts').disabled = false;
  });

  // v5.5.22: voice volume slider — one config (voiceVolume) drives
  // XTTS lines, Piper fallback and speechSynthesis alike.
  const volSlider = $('voice-volume');
  if (volSlider) {
    volSlider.addEventListener('input', async () => {
      $('voice-volume-label').textContent = volSlider.value + '%';
      try { await window.mocha.voiceLabSetVolume({ volume: Number(volSlider.value) / 100 }); }
      catch (_) {}
    });
  }

  $('precache-lines').addEventListener('click', async () => {
    const btn = $('precache-lines');
    btn.disabled = true;
    $('precache-status').textContent = 'Starting pre-cache…';
    try {
      const res = await window.mocha.voiceLabPregenerateAll();
      if (!res || !res.ok) {
        $('precache-status').textContent =
          (res && res.error) || 'Pre-cache could not start.';
        btn.disabled = false;
        return;
      }
      $('precache-status').textContent = res.alreadyRunning
        ? 'Pre-cache already running…' : 'Pre-caching voice lines…';
    } catch (_) {
      $('precache-status').textContent = 'Pre-cache could not start.';
      btn.disabled = false;
      return;
    }
    refresh();
  });

  $('setup-xtts').addEventListener('click', async () => {
    $('setup-xtts').disabled = true;
    $('setup-progress').hidden = false;
    $('engine-status').textContent =
      'Setting up XTTS — big download, progress below and in Mocha\'s bubble…';
    const res = await window.mocha.voiceLabSetup({});
    if (!res.ok) {
      $('engine-status').innerHTML =
        '<span class="err">Setup hiccup: ' + escapeHtml(res.error || 'see README')
        + '</span> helpers\\setup-xtts.ps1 does the same by hand.';
    }
    refresh();
  });

  /* ---------------- create + test ---------------- */

  $('create-profile').addEventListener('click', async () => {
    const statusEl = $('create-status');
    const name = $('profile-name').value.trim();
    if (!name) { statusEl.innerHTML = '<span class="err">Name the profile first.</span>'; return; }
    if (!state.reference || state.reference.seconds < MIN_SEC) {
      statusEl.innerHTML = `<span class="err">Need at least ${MIN_SEC}s of clean reference audio first.</span>`;
      return;
    }
    if (!$('consent-check').checked) {
      statusEl.innerHTML = '<span class="err">Consent confirmation is required — no checkbox, no clone.</span>';
      return;
    }
    $('create-profile').disabled = true;
    statusEl.textContent = 'Creating profile…';
    try {
      const wav = encodeWavPcm16(state.reference.samples, TARGET_RATE);
      const takes = state.mode === 'record'
        ? state.takes.map((t) => ({
            wavBase64: bytesToBase64(encodeWavPcm16(t.samples, TARGET_RATE)),
          }))
        : [];
      const res = await window.mocha.voiceLabCreateProfile({
        name,
        source: state.mode === 'record' ? 'recorded' : $('source-kind').value,
        referenceSeconds: state.reference.seconds,
        wavBase64: bytesToBase64(wav),
        takes,
        consentConfirmed: true,
        consentNote: $('consent-note').value.trim(),
      });
      if (!res.ok) {
        statusEl.innerHTML = '<span class="err">' + escapeHtml(res.error) + '</span>';
        return;
      }
      statusEl.innerHTML = '<span class="ok">Profile created.</span> Setting it active…';
      const act = await window.mocha.voiceLabSetActive({ id: res.profile.id });
      statusEl.innerHTML = act.ok
        ? '<span class="ok">Profile created and active.</span> Core voice lines are pre-generating in the background — try the test line.'
        : '<span class="err">' + escapeHtml(act.error) + '</span>';
      refresh();
    } finally {
      $('create-profile').disabled = false;
    }
  });

  $('test-play').addEventListener('click', async () => {
    const statusEl = $('test-status');
    const text = $('test-line').value.trim();
    if (!text) return;
    $('test-play').disabled = true;
    statusEl.textContent = 'Generating in the cloned voice (first run loads the model)…';
    try {
      const res = await window.mocha.voiceLabSpeak(
        { text, waitMs: 10 * 60 * 1000 });
      if (!res.ok) {
        statusEl.innerHTML = '<span class="err">' + escapeHtml(res.error || 'Generation failed') + '</span>';
        return;
      }
      statusEl.innerHTML = '<span class="ok">Playing'
        + (res.cached ? ' (cached — instant)' : '') + '…</span>';
      const audio = new Audio(res.fileUrl);
      audio.onended = () => { statusEl.textContent = 'Done. That\'s her voice now.'; };
      await audio.play();
    } catch (err) {
      statusEl.innerHTML = '<span class="err">' + escapeHtml(String(err && err.message || err)) + '</span>';
    } finally {
      $('test-play').disabled = false;
      refresh();
    }
  });

  /* ---------------- progress + boot ---------------- */

  if (window.mocha && window.mocha.on) {
    window.mocha.on('mocha:voice-lab-progress', (p) => {
      if (!p) return;
      // v5.5.11: 'idle' = no setup running (sent on startup) — hide any
      // stale progress bar left over from a previous launch.
      if (p.phase === 'idle') { $('setup-progress').hidden = true; return; }
      $('setup-progress').hidden = false;
      if (typeof p.pct === 'number') $('setup-bar').style.width = p.pct + '%';
      if (p.label) $('engine-status').textContent = p.label;
      if (p.phase === 'done' || p.phase === 'error') refresh();
    });
  }

  renderScript();
  refresh();
  setInterval(refresh, 8000);
})();
