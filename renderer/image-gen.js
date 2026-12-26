'use strict';
/*
 * Mocha Desktop v5 — Module 5 renderer side: LOCAL IMAGE GENERATION UI.
 * ---------------------------------------------------------------------------
 * window.MochaImageGen. Thin, honest UI over modules/image-gen.js (main):
 *   - parseCommand(text): bubble phrases like "new outfit: pink cargo fit",
 *     "paint yourself at the beach", "new scene" -> generation request, or
 *     null (normal prompt). Coordinator checks this before the bridge.
 *   - Progress + result preview card injected into the bubble (scoped
 *     styles, no CSS file needed): thumbnail, "Another one" reroll,
 *     "Open folder". Image is a local file:// path (CSP already allows
 *     img-src file:).
 *   - No backend -> fallback bubble text from main + setup steps in the
 *     card. Nothing here fetches the network; main talks to localhost.
 *
 * init(opts): { say(text), setStatus(text), isBusy(), request(req)->Promise,
 *   detect()->Promise, openFolder(), onEvent(cb) }
 * Events also arrive as window CustomEvent 'mocha:image-gen' (detail = the
 * main-process payload) if onEvent wiring is skipped.
 * Integration: INTEGRATION-v5-image-game.md.
 */
(function (global) {
  const clean = (v, max = 300) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

  /*
   * Bubble command grammar. Deliberately narrow so normal conversation
   * ("what outfit should I wear?") never triggers a GPU job:
   *   new outfit[:|,] <desc>      outfit / fit / look
   *   new scene[:|,] <desc>       scene / wallpaper / ambient
   *   paint/draw yourself <desc>   -> scene if it sounds like a place,
   *                                   outfit if it sounds like clothes
   *   surprise me with a new outfit/scene
   */
  const PLACE_HINTS = /\b(beach|bedroom|rooftop|coffee shop|cafe|pool|rain|window|gaming|desk|drive|car|city|night|sunset|park|kitchen|studio|arcade|library)\b/i;
  const CLOTHES_HINTS = /\b(wearing|outfit|fit|dress|skirt|pants|top|hoodie|sweater|jacket|tracksuit|crop|jeans|shoes|boots)\b/i;

  function parseCommand(rawText) {
    const text = clean(rawText, 400);
    if (!text) return null;
    const lower = text.toLowerCase();

    let m = lower.match(/^(?:mocha[,!]?\s*)?(?:new|another|fresh)\s+(outfit|fit|look)\b\s*[:,-]?\s*(.*)$/);
    if (m) return { kind: 'outfit', outfit: clean(m[2]) || undefined };
    m = lower.match(/^(?:mocha[,!]?\s*)?(?:new|another|fresh)\s+(scene|wallpaper|ambient(?:\s+scene)?)\b\s*[:,-]?\s*(.*)$/);
    if (m) return { kind: 'scene', scene: clean(m[2]) || undefined };
    m = lower.match(/^(?:mocha[,!]?\s*)?surprise me with (?:a\s+)?(?:new\s+)?(outfit|fit|scene|wallpaper)\b/);
    if (m) return { kind: /scene|wallpaper/.test(m[1]) ? 'scene' : 'outfit' };
    m = lower.match(/^(?:mocha[,!]?\s*)?(?:paint|draw|generate|render)\s+(?:yourself|you|mocha)\b\s*(?:in|at|wearing|with)?\s*[:,-]?\s*(.*)$/);
    if (m) {
      const desc = clean(m[1]);
      if (!desc) return { kind: 'outfit' };
      if (CLOTHES_HINTS.test(desc) && !PLACE_HINTS.test(desc)) return { kind: 'outfit', outfit: desc };
      if (PLACE_HINTS.test(desc)) return { kind: 'scene', scene: desc };
      return { kind: 'custom', extra: desc };
    }
    return null;
  }

  function formatJobStatus(job) {
    if (!job) return '';
    switch (job.status) {
      case 'queued': return 'In the paint queue… one at a time on the GPU.';
      case 'starting': return 'Warming up the local image brain…';
      case 'running':
        return typeof job.progress === 'number'
          ? 'Painting… ' + Math.round(job.progress * 100) + '%'
          : 'Painting on your GPU…';
      case 'done': return job.ambientFile
        ? 'Saved + added to ambient rotation ✦'
        : 'Saved to generated folder ✦';
      case 'unavailable': return 'No local image backend running.';
      case 'cancelled': return 'Paint job cancelled.';
      case 'error': return 'Paint job hit a snag: ' + clean(job.error, 140);
      default: return '';
    }
  }

  function fileUrl(filePath) {
    if (!filePath) return '';
    const p = String(filePath).replace(/\\/g, '/');
    const encoded = p.split('/').map((seg, i) =>
      // Keep the Windows drive colon readable: file:///C:/Users/…
      i === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)).join('/');
    return 'file://' + (p.startsWith('/') ? '' : '/') + encoded;
  }

  /* ------------------------------ UI ------------------------------ */
  const state = {
    opts: null,
    card: null,
    lastRequest: null,
    currentJobId: null,
    started: false,
  };

  function ensureStyles() {
    if (typeof document === 'undefined' || document.getElementById('mocha-image-gen-styles')) return;
    const style = document.createElement('style');
    style.id = 'mocha-image-gen-styles';
    style.textContent = [
      '.mocha-imggen-card{margin-top:8px;border:1px solid rgba(255,182,213,.55);',
      'border-radius:14px;padding:8px;background:rgba(255,240,248,.72);',
      'font-size:12px;line-height:1.35;color:#4a2438}',
      '.mocha-imggen-card img{width:100%;max-height:300px;object-fit:cover;',
      'border-radius:10px;display:block}',
      '.mocha-imggen-bar{height:6px;border-radius:3px;overflow:hidden;',
      'background:rgba(255,182,213,.35);margin:6px 0}',
      '.mocha-imggen-fill{height:100%;width:35%;border-radius:3px;',
      'background:linear-gradient(90deg,#ff8fc7,#b79cff,#8fd8ff);',
      'transition:width .4s ease}',
      '.mocha-imggen-fill.indeterminate{animation:mocha-imggen-slide 1.2s ease-in-out infinite alternate}',
      '@keyframes mocha-imggen-slide{from{margin-left:0}to{margin-left:65%}}',
      '.mocha-imggen-row{display:flex;gap:6px;margin-top:6px;flex-wrap:wrap}',
      '.mocha-imggen-row button{border:1px solid rgba(214,120,170,.6);',
      'background:#fff;border-radius:999px;padding:3px 10px;font-size:12px;',
      'cursor:pointer;color:#7a2c52}',
      '.mocha-imggen-row button:hover{background:#ffe4f1}',
      '.mocha-imggen-guide{white-space:pre-wrap;max-height:180px;overflow:auto;',
      'font-size:11px;background:rgba(255,255,255,.65);border-radius:8px;padding:6px}',
    ].join('');
    document.head.appendChild(style);
  }

  function ensureCard() {
    if (typeof document === 'undefined') return null;
    ensureStyles();
    if (state.card && document.body.contains(state.card)) return state.card;
    const host = document.getElementById('message');
    if (!host || !host.parentNode) return null;
    const card = document.createElement('div');
    card.className = 'mocha-imggen-card';
    card.hidden = true;
    host.parentNode.insertBefore(card, host.nextSibling);
    state.card = card;
    return card;
  }

  function renderCard(html) {
    const card = ensureCard();
    if (!card) return;
    card.innerHTML = html;
    card.hidden = false;
    // Wire buttons without inline handlers (CSP script-src 'self').
    card.querySelectorAll('[data-imggen-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.getAttribute('data-imggen-action');
        if (action === 'reroll' && state.lastRequest) request(state.lastRequest);
        if (action === 'folder' && state.opts && state.opts.openFolder) state.opts.openFolder();
        if (action === 'dismiss') card.hidden = true;
        if (action === 'setup') showSetup();
      });
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function showSetup() {
    if (!state.opts || !state.opts.detect) return;
    renderCard('<div>Checking for a local image brain…</div>');
    try {
      const det = await state.opts.detect();
      if (det && det.preferred) {
        const models = det.preferred === 'comfyui'
          ? (det.comfyui.checkpoints || []) : (det.a1111.checkpoints || []);
        renderCard(
          '<div><strong>' + escapeHtml(det.preferred === 'comfyui' ? 'ComfyUI' : 'A1111')
          + ' is awake</strong> ✦ ' + models.length + ' checkpoint(s) found'
          + (models[0] ? ': ' + escapeHtml(models[0]) : '') + '.</div>'
          + '<div class="mocha-imggen-row">'
          + '<button data-imggen-action="reroll">Paint it</button>'
          + '<button data-imggen-action="dismiss">Close</button></div>');
      } else if (det && det.setupGuide) {
        renderCard(
          '<div><strong>No local image backend yet.</strong> Setup (Mocha never auto-installs):</div>'
          + '<div class="mocha-imggen-guide">' + escapeHtml(det.setupGuide) + '</div>'
          + '<div class="mocha-imggen-row"><button data-imggen-action="dismiss">Close</button></div>');
      }
    } catch (err) {
      renderCard('<div>Could not check backends: ' + escapeHtml(err.message) + '</div>');
    }
  }

  function handleEvent(payload) {
    if (!payload || !payload.type) return;
    const job = payload.job;
    if (job) state.currentJobId = job.id;
    const say = state.opts && state.opts.say;
    const setStatus = state.opts && state.opts.setStatus;

    if (payload.type === 'queued' || payload.type === 'progress') {
      const pct = job && typeof job.progress === 'number'
        ? Math.round(job.progress * 100) : null;
      renderCard(
        '<div>' + escapeHtml(formatJobStatus(job)) + '</div>'
        + '<div class="mocha-imggen-bar"><div class="mocha-imggen-fill'
        + (pct == null ? ' indeterminate' : '')
        + '" style="width:' + (pct == null ? 35 : Math.max(4, pct)) + '%"></div></div>');
      if (setStatus) setStatus(formatJobStatus(job));
    } else if (payload.type === 'done' && job) {
      renderCard(
        (job.file ? '<img alt="Generated Mocha" src="' + escapeHtml(fileUrl(job.file)) + '" />' : '')
        + '<div>' + escapeHtml(formatJobStatus(job)) + '</div>'
        + '<div class="mocha-imggen-row">'
        + '<button data-imggen-action="reroll">Another one ✦</button>'
        + '<button data-imggen-action="folder">Open folder</button>'
        + '<button data-imggen-action="dismiss">Close</button></div>');
      if (setStatus) setStatus('');
    } else if (payload.type === 'status') {
      renderCard(
        '<div>' + escapeHtml(payload.bubble || 'Backend status checked.') + '</div>'
        + '<div class="mocha-imggen-row">'
        + '<button data-imggen-action="dismiss">Close</button></div>');
    } else if (payload.type === 'unavailable') {
      renderCard(
        '<div>' + escapeHtml(payload.bubble || 'No local image backend running.') + '</div>'
        + '<div class="mocha-imggen-row">'
        + '<button data-imggen-action="setup">Setup steps</button>'
        + '<button data-imggen-action="dismiss">Close</button></div>');
      // Main already said the fallback bubble; don't double-say.
    } else if (payload.type === 'error') {
      renderCard(
        '<div>' + escapeHtml(formatJobStatus(job)) + '</div>'
        + '<div class="mocha-imggen-row">'
        + '<button data-imggen-action="reroll">Try again</button>'
        + '<button data-imggen-action="dismiss">Close</button></div>');
      if (say && job && job.status === 'error') { /* main already bubbled it */ }
    }
  }

  async function request(req) {
    if (!req) return null;
    state.lastRequest = { ...req };
    delete state.lastRequest.seed; // reroll = new seed every time
    if (!state.opts || !state.opts.request) {
      if (state.opts && state.opts.say) {
        state.opts.say('Image gen is not wired up yet, Coffee — coordinator has the integration doc.');
      }
      return null;
    }
    renderCard('<div>Asking the GPU nicely…</div>');
    try {
      return await state.opts.request({ ...state.lastRequest });
    } catch (err) {
      renderCard('<div>Could not start generation: ' + escapeHtml(err.message) + '</div>');
      return null;
    }
  }

  /* Returns true when the bubble text was an image command (coordinator
   * should NOT forward it to the bridge). */
  function tryHandleBubbleText(text) {
    const req = parseCommand(text);
    if (!req) return false;
    request(req);
    return true;
  }

  function init(opts = {}) {
    state.opts = opts;
    if (state.started) return api;
    state.started = true;
    if (typeof opts.onEvent === 'function') opts.onEvent(handleEvent);
    if (typeof global.addEventListener === 'function') {
      global.addEventListener('mocha:image-gen', (e) => handleEvent(e.detail));
    }
    return api;
  }

  const api = {
    init,
    request,
    tryHandleBubbleText,
    parseCommand,
    formatJobStatus,
    fileUrl,
    showSetup,
    handleEvent,
    getState: () => ({ currentJobId: state.currentJobId, lastRequest: state.lastRequest }),
  };

  global.MochaImageGen = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { MochaImageGen: api, parseCommand, formatJobStatus, fileUrl };
  }
})(typeof window !== 'undefined' ? window : globalThis);
