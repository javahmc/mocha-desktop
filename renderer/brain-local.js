'use strict';
/*
 * Mocha Desktop v5 — renderer/brain-local.js
 * ---------------------------------------------------------------------------
 * window.mochaBrainLocal (alias window.MochaBrainLocal): renderer half of
 * the local Ollama brain. Main (modules/brain-local.js) owns the HTTP;
 * this file owns bubble streaming, the "local Mocha" label, and the model
 * picker panel.
 *
 * Honesty rules baked in:
 *   - Every local reply is labeled "local Mocha · <model>" so Coffee never
 *     mistakes the offline brain for cloud Mocha (memory/tools/jobs).
 *   - If Ollama is absent, ask() shows the setup guide in the bubble
 *     instead of failing silently or faking a reply.
 *   - Mode is explicit: 'cloud' (default, existing bridge) vs 'local'.
 *     The coordinator decides routing; this module just exposes state.
 *
 * Bridge: window.mocha.brain* (preload additions in
 * INTEGRATION-v5-voice-brain.md). Without the bridge, status reports
 * unavailable and ask() explains — no fake replies, ever.
 */
(function () {
  const state = {
    inited: false,
    bridge: null,
    setMessage: null,     // (text, thinking?) => void, renderer.js helper
    setStatus: null,
    onModeChange: null,   // ('cloud'|'local') => void
    onState: null,
    mode: 'cloud',        // default: cloud Mocha, local is opt-in
    running: false,
    ready: false,
    visionReady: false,
    models: [],
    chatModel: null,
    visionModel: null,
    setupGuide: null,
    asking: false,
    _seq: 0,
    _pending: new Map(),  // id -> {resolve, full}
  };

  function label() {
    return 'local Mocha' + (state.chatModel ? ' · ' + state.chatModel : '');
  }

  function snapshot() {
    return {
      mode: state.mode,
      running: state.running,
      ready: state.ready,
      visionReady: state.visionReady,
      models: state.models,
      chatModel: state.chatModel,
      visionModel: state.visionModel,
      label: label(),
      asking: state.asking,
    };
  }
  function emitState() {
    if (state.onState) { try { state.onState(snapshot()); } catch (_) {} }
    renderPanel();
  }

  async function refreshStatus() {
    if (state.bridge && state.bridge.brainStatus) {
      try {
        const st = await state.bridge.brainStatus();
        if (st) {
          state.running = !!st.running;
          state.ready = !!st.ready;
          state.visionReady = !!st.visionReady;
          state.models = st.models || [];
          state.chatModel = st.chatModel || null;
          state.visionModel = st.visionModel || null;
          state.setupGuide = st.setupGuide || null;
          if (st.mode) state.mode = ['local','hybrid'].includes(st.mode) ? st.mode : 'cloud';
        }
      } catch (_) {}
    }
    emitState();
    return snapshot();
  }

  function showInBubble(text, thinking) {
    if (state.setMessage) state.setMessage(text, { thinking: !!thinking });
  }

  /**
   * ask(text) — stream a local reply into the bubble, labeled.
   * Resolves { ok, text, model } / { ok:false, error, setupGuide }.
   */
  async function ask(text) {
    const clean = String(text || '').trim();
    if (!clean) return { ok: false, error: 'Empty prompt' };
    if (!state.bridge || !state.bridge.brainChat) {
      showInBubble('Local brain is not wired up in this build yet, Coffee.');
      return { ok: false, error: 'brain bridge unavailable' };
    }
    await refreshStatus();
    if (!state.running || !state.ready) {
      showInBubble(state.setupGuide
        || 'Local brain is not running yet, Coffee.');
      if (state.setStatus) {
        state.setStatus('Local Mocha offline — cloud Mocha still has you.');
      }
      return { ok: false, error: 'Ollama not ready',
        setupGuide: state.setupGuide };
    }
    const id = 'brain-' + (++state._seq);
    state.asking = true;
    emitState();
    showInBubble('✦ ' + label() + ' is thinking…', true);
    try {
      const result = await state.bridge.brainChat({ id, text: clean });
      if (result && result.ok) {
        showInBubble('✦ ' + label() + ': ' + result.text);
      } else if (result && result.setupGuide) {
        showInBubble(result.setupGuide);
      } else {
        showInBubble('Local Mocha hiccup: '
          + ((result && result.error) || 'unknown')
          + '. Cloud Mocha still has you, Coffee.');
      }
      return result || { ok: false, error: 'no result' };
    } finally {
      state.asking = false;
      emitState();
    }
  }

  /**
   * visionQuip(imageBase64) — screen-aware comment from the local vision
   * model. Coordinator gates on config.screenAware (same consent toggle).
   * Returns { ok, text } and shows the labeled quip in the bubble.
   */
  async function visionQuip(imageBase64) {
    if (!state.bridge || !state.bridge.brainVisionQuip) {
      return { ok: false, error: 'brain bridge unavailable' };
    }
    await refreshStatus();
    if (!state.visionReady) {
      return { ok: false, error: 'No local vision model pulled '
        + '(ollama pull qwen2.5vl:7b)' };
    }
    const id = 'vision-' + (++state._seq);
    const result = await state.bridge.brainVisionQuip({ id, imageBase64 });
    if (result && result.ok && result.text) {
      showInBubble('✦ local Mocha · ' + (state.visionModel || 'vision')
        + ': ' + result.text);
    }
    return result || { ok: false, error: 'no result' };
  }

  function abort() {
    if (state.bridge && state.bridge.brainAbort) {
      try { state.bridge.brainAbort(); } catch (_) {}
    }
  }

  function setMode(mode) {
    const next = ['local','hybrid'].includes(mode) ? mode : 'cloud';
    if (next === state.mode) return state.mode;
    state.mode = next;
    if (state.bridge && state.bridge.brainSave) {
      try { state.bridge.brainSave({ brainMode: next }); } catch (_) {}
    }
    if (state.setStatus) {
      state.setStatus(next === 'local'
        ? 'Local Mocha mode — offline brain, labeled in the bubble.'
        : next === 'hybrid'
          ? 'Hybrid mode — quick chat local, memory/tools/email/job cloud. Prefix local: or cloud: to override.'
          : 'Cloud Mocha mode — full memory + tools via the bridge.');
    }
    if (state.onModeChange) {
      try { state.onModeChange(next); } catch (_) {}
    }
    emitState();
    return state.mode;
  }

  function setModel(name, kind) {
    const clean = String(name || '').trim();
    if (!clean) return;
    if (kind === 'vision') state.visionModel = clean;
    else state.chatModel = clean;
    if (state.bridge && state.bridge.brainSave) {
      try {
        state.bridge.brainSave(kind === 'vision'
          ? { brainVisionModel: clean } : { brainModel: clean });
      } catch (_) {}
    }
    emitState();
  }

  /* ---------------- model picker panel (injected DOM, own styles) ------- */
  let panelEl = null;
  let panelOpen = false;

  function ensurePanel() {
    if (panelEl || typeof document === 'undefined') return panelEl;
    const style = document.createElement('style');
    style.textContent = [
      '#mocha-brain-panel{margin:6px 0;padding:8px 10px;border-radius:10px;',
      'background:rgba(30,18,28,.55);border:1px solid rgba(255,160,205,.35);',
      'color:#ffe9f4;font:12px/1.5 system-ui,sans-serif}',
      '#mocha-brain-panel select{max-width:100%;margin:2px 0 6px;',
      'background:#2a1a26;color:#ffe9f4;border:1px solid rgba(255,160,205,.4);',
      'border-radius:6px;padding:2px 4px}',
      '#mocha-brain-panel button{background:rgba(255,95,162,.25);',
      'color:#ffe9f4;border:1px solid rgba(255,160,205,.5);border-radius:999px;',
      'padding:2px 10px;margin-right:6px;cursor:pointer}',
      '#mocha-brain-panel .hint{opacity:.75;font-size:11px}',
    ].join('');
    document.head.appendChild(style);
    panelEl = document.createElement('div');
    panelEl.id = 'mocha-brain-panel';
    panelEl.hidden = true;
    const composer = document.getElementById('composer');
    if (composer && composer.parentNode) {
      composer.parentNode.insertBefore(panelEl, composer.nextSibling);
    } else {
      document.body.appendChild(panelEl);
    }
    return panelEl;
  }

  function modelOptions(kind, selected) {
    const list = state.models.filter((m) => m.kind === kind);
    if (!list.length) {
      return '<option value="">(none pulled)</option>';
    }
    return list.map((m) => '<option value="' + m.name + '"'
      + (m.name === selected ? ' selected' : '') + '>'
      + m.name + (m.sizeGb ? ' · ' + m.sizeGb + 'GB' : '') + '</option>')
      .join('');
  }

  function renderPanel() {
    if (!panelOpen) return;
    const el = ensurePanel();
    if (!el) return;
    el.hidden = false;
    if (!state.running) {
      el.innerHTML = '<strong>Local Mocha</strong> — Ollama not running.'
        + '<div class="hint">Install from ollama.com/download, then '
        + '<code>ollama pull qwen2.5:7b</code>. I never auto-install.</div>'
        + '<button type="button" data-act="refresh">Re-check</button>'
        + '<button type="button" data-act="close">Close</button>';
    } else {
      el.innerHTML = '<strong>Local Mocha</strong> (offline, on this PC)'
        + '<div>Chat model<br><select data-kind="chat">'
        + modelOptions('chat', state.chatModel) + '</select></div>'
        + '<div>Vision model (screen quips)<br><select data-kind="vision">'
        + modelOptions('vision', state.visionModel) + '</select></div>'
        + '<div class="hint">Recommended for your 3080 (10GB): '
        + 'qwen2.5:7b chat · qwen2.5vl:7b vision.</div>'
        + '<button type="button" data-act="mode">'
        + (state.mode === 'hybrid' ? 'Mode: Hybrid (recommended) → local'
          : state.mode === 'local' ? 'Mode: Local → cloud'
          : 'Mode: Cloud → hybrid') + '</button>'
        + '<button type="button" data-act="refresh">Re-check</button>'
        + '<button type="button" data-act="close">Close</button>';
    }
    el.querySelectorAll('select').forEach((sel) => {
      sel.addEventListener('change', () => setModel(sel.value, sel.dataset.kind));
    });
    el.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.act === 'close') togglePanel(false);
        else if (btn.dataset.act === 'refresh') refreshStatus();
        else if (btn.dataset.act === 'mode') {
          setMode(state.mode === 'cloud' ? 'hybrid' : state.mode === 'hybrid' ? 'local' : 'cloud');
        }
      });
    });
  }

  function togglePanel(force) {
    panelOpen = typeof force === 'boolean' ? force : !panelOpen;
    if (panelOpen) {
      ensurePanel();
      refreshStatus();
    } else if (panelEl) {
      panelEl.hidden = true;
    }
    return panelOpen;
  }

  /* ---------------- init -------------------------------------------------- */

  function init(opts) {
    const o = opts || {};
    state.bridge = o.bridge || window.mocha || null;
    state.setMessage = o.setMessage || null;
    state.setStatus = o.setStatus || null;
    state.onModeChange = o.onModeChange || null;
    state.onState = o.onState || null;
    if (o.mode) state.mode = ['local','hybrid'].includes(o.mode) ? o.mode : 'cloud';
    state.inited = true;
    if (state.bridge && state.bridge.on && !state._listening) {
      state._listening = true;
      // Streaming tokens from main: paint the bubble as she types.
      state.bridge.on('mocha:brain-token', (p) => {
        if (!p || p.done || !p.full) return;
        const isVision = String(p.id || '').startsWith('vision');
        showInBubble('✦ local Mocha · '
          + (isVision ? (state.visionModel || 'vision')
            : (state.chatModel || 'local'))
          + ': ' + p.full, true);
      });
      state.bridge.on('mocha:brain-config', (cfg) => {
        if (!cfg) return;
        if (cfg.mode) state.mode = ['local','hybrid'].includes(cfg.mode) ? cfg.mode : 'cloud';
        if (cfg.togglePanel) togglePanel();
        if (cfg.refreshStatus) refreshStatus();
        emitState();
      });
    }
    refreshStatus();
    return api;
  }

  const api = {
    init,
    ask,
    visionQuip,
    abort,
    setMode,
    setModel,
    togglePanel,
    refreshStatus,
    getState: snapshot,
    label,
  };

  window.mochaBrainLocal = api;
  window.MochaBrainLocal = api;
})();
