'use strict';
/*
 * Mocha Desktop v5 — Module 6 renderer side: PLAYFUL GAME COMMENTARY UI.
 * ---------------------------------------------------------------------------
 * window.MochaGameCommentary. The brain lives in modules/game-commentary.js
 * (main); this file is manners + presentation in the pet window:
 *   - Shows quips in the bubble, but NEVER while Coffee is typing or a
 *     reply is pending (same rule as mocha:quip) — dropped, not queued,
 *     because a stale roast 3 minutes later is just confusing.
 *   - Win events fire the cat parade (gremlin) + voice line hook.
 *   - A tiny "🎮 commentary on" chip so the state is always visible;
 *     click it to stop a manual session / toggle off (via opts callbacks).
 *   - Manual start/stop helpers for tray/renderer wiring.
 *
 * init(opts): { say(text), isBusy(), onEvent(cb), catParade(reason),
 *   voice(event), setEnabled(bool), manual(action, game), getState() }
 * Events also arrive as window CustomEvent 'mocha:game-commentary'.
 * Integration: INTEGRATION-v5-image-game.md.
 */
(function (global) {
  const clean = (v, max = 240) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

  /* Pure: should this quip be shown right now? */
  function shouldShowQuip({ isBusy = false, text = '' } = {}) {
    if (!clean(text)) return { show: false, reason: 'empty' };
    if (isBusy) return { show: false, reason: 'busy' };
    return { show: true };
  }

  function formatState(state) {
    if (!state || !state.enabled) return 'Game commentary off';
    const game = state.manualGame || state.detectedGame;
    if (state.focusWork && !state.manual) return 'Game commentary paused (focus work)';
    return '🎮 commentary on' + (game ? ' · ' + clean(game, 40) : '')
      + ' · every ~' + (state.intervalSec || 35) + 's';
  }

  const state = {
    opts: null,
    chip: null,
    lastState: null,
    started: false,
    shown: 0,
    dropped: 0,
  };

  function ensureStyles() {
    if (typeof document === 'undefined' || document.getElementById('mocha-game-styles')) return;
    const style = document.createElement('style');
    style.id = 'mocha-game-styles';
    style.textContent = [
      '.mocha-game-chip{position:absolute;left:50%;transform:translateX(-50%);',
      'bottom:6px;z-index:30;border:1px solid rgba(183,156,255,.65);',
      'background:rgba(38,24,54,.82);color:#f3eaff;border-radius:999px;',
      'padding:3px 10px;font-size:11px;cursor:pointer;white-space:nowrap;',
      'backdrop-filter:blur(4px)}',
      '.mocha-game-chip:hover{background:rgba(58,36,82,.9)}',
    ].join('');
    document.head.appendChild(style);
  }

  function renderChip() {
    if (typeof document === 'undefined') return;
    ensureStyles();
    const s = state.lastState;
    if (!s || !s.enabled) {
      if (state.chip) state.chip.hidden = true;
      return;
    }
    if (!state.chip || !document.body.contains(state.chip)) {
      const host = document.getElementById('stage') || document.body;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'mocha-game-chip';
      chip.title = 'Game commentary is on — click to turn it off';
      chip.addEventListener('click', () => {
        if (state.opts && state.opts.manual) state.opts.manual('stop');
        if (state.opts && state.opts.setEnabled) state.opts.setEnabled(false);
        if (state.opts && state.opts.say) {
          state.opts.say('Game commentary off. I\'ll just watch quietly like a normal desktop gremlin.');
        }
        state.lastState = { ...state.lastState, enabled: false, manual: false, manualGame: null };
        renderChip();
      });
      host.appendChild(chip);
      state.chip = chip;
    }
    state.chip.textContent = formatState(s);
    state.chip.hidden = false;
  }

  function handleEvent(payload) {
    if (!payload || !payload.type) return;
    // Main sends a state snapshot with every event.
    if (typeof payload.enabled === 'boolean') {
      state.lastState = {
        enabled: payload.enabled,
        intervalSec: payload.intervalSec,
        manual: payload.manual,
        manualGame: payload.manualGame,
        detectedGame: payload.detectedGame,
        focusWork: payload.focusWork,
      };
      renderChip();
    }

    if (payload.type === 'quip' && payload.text) {
      const busy = state.opts && state.opts.isBusy ? !!state.opts.isBusy() : false;
      const verdict = shouldShowQuip({ isBusy: busy, text: payload.text });
      if (!verdict.show) {
        state.dropped += 1;
        return;
      }
      state.shown += 1;
      if (state.opts && state.opts.say) state.opts.say(clean(payload.text));
      if (payload.win) celebrate('game-win');
      else if (state.opts && state.opts.voice) state.opts.voice('idle', clean(payload.text));
    } else if (payload.type === 'win') {
      // Bridge-route win: reply text is already in the bubble; just cats.
      celebrate('game-win');
    } else if (payload.type === 'manual-expired') {
      if (state.opts && state.opts.say) {
        state.opts.say('Two hours of commentary, Coffee. Couch shift over — re-arm me from the tray if we\'re still gaming.');
      }
    }
  }

  function celebrate(reason) {
    // Gremlin cat parade (rate-limited there too) + voice hook.
    if (state.opts && state.opts.catParade) {
      state.opts.catParade(reason);
    } else if (typeof global.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
      global.dispatchEvent(new CustomEvent('mocha:celebrate', { detail: { reason } }));
    }
    if (state.opts && state.opts.voice) state.opts.voice('catParade');
  }

  async function refreshState() {
    if (state.opts && state.opts.getState) {
      try {
        state.lastState = await state.opts.getState();
        renderChip();
      } catch (_) { /* chip is best-effort */ }
    }
    return state.lastState;
  }

  function startManual(game) {
    if (state.opts && state.opts.manual) state.opts.manual('start', game);
  }

  function stopManual() {
    if (state.opts && state.opts.manual) state.opts.manual('stop');
  }

  function init(opts = {}) {
    state.opts = opts;
    if (state.started) return api;
    state.started = true;
    if (typeof opts.onEvent === 'function') opts.onEvent(handleEvent);
    if (typeof global.addEventListener === 'function') {
      global.addEventListener('mocha:game-commentary', (e) => handleEvent(e.detail));
    }
    refreshState();
    return api;
  }

  const api = {
    init,
    handleEvent,
    startManual,
    stopManual,
    refreshState,
    shouldShowQuip,
    formatState,
    getStats: () => ({ shown: state.shown, dropped: state.dropped, lastState: state.lastState }),
  };

  global.MochaGameCommentary = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { MochaGameCommentary: api, shouldShowQuip, formatState };
  }
})(typeof window !== 'undefined' ? window : globalThis);
