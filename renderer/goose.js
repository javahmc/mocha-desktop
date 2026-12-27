'use strict';
/*
 * Mocha Desktop — GOOSE MODE (idea 3, LAST). Opt-in chaos. OFF by default.
 *
 * Vanilla JS, no dependencies. Exposes window.MochaGoose.
 *
 * When — and ONLY when — Coffee has explicitly turned gooseModeEnabled on
 * (tray: 'Goose mode (chaos)', persisted, default FALSE), Mocha occasionally
 * (every 3–7 minutes, randomised) performs ONE short visual chaos beat
 * inside the pet window:
 *   1. chase    — cursor-toy chase escalation: a toy star + a FAKE cursor
 *                 chase each other across the stage (stage class only).
 *   2. dragProp — she drags a meme / sticky-note prop across the stage.
 *   3. paws     — a paw-print trail overlay walks across the stage.
 *   4. steal    — she "steals" the cursor: a FAKE cursor prop (SVG arrow)
 *                 appears and scampers off with a honk. See safety below.
 *   5. honk     — a plain honk quip in the speech bubble.
 *
 * HARD SAFETY (do not weaken):
 *   - Purely visual overlays inside the pet window (.goose-root,
 *     pointer-events: none). Nothing outside that window is touched.
 *   - The fake cursor is a DOM prop. This module NEVER moves, hides, warps
 *     or clicks the user's real cursor: no cursor-hiding CSS, no native input,
 *     no Electron screen/cursor APIs, and no window moves of any kind.
 *   - No other app's window is moved/resized/focused; no file, desktop
 *     icon, or setting is ever changed. Props are DOM nodes, removed on
 *     cleanup.
 *   - Esc stops goose mode instantly (via opts.onDisableRequest, wired in
 *     renderer.js to persist gooseModeEnabled=false) and the tray toggle
 *     stops it the same way; setEnabled(false)/stop() remove every overlay
 *     node, timer, interval, rAF and listener this module created.
 *
 * Gating: a beat only fires when ALL gates are clear — not DND, not perf /
 * gaming mode, user not typing / no prompt pending, boss key not hidden,
 * pet document visible, no beat already running, reduced-motion users get
 * honk quips only. A gated beat is deferred, never forced.
 */
(function (global) {
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const rand = (lo, hi) => lo + Math.random() * (hi - lo);
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  const DEFAULT_MIN_MS = 3 * 60000; // task spec: every 3–7 minutes
  const DEFAULT_MAX_MS = 7 * 60000;
  const DEFER_MS = 45000;           // gated: check again in ~45s, don't force
  const MAX_BEAT_MS = 9000;         // hard cap: no beat outlives this

  const BEAT_KINDS = ['chase', 'dragProp', 'paws', 'steal', 'honk'];

  const HONK_QUIPS = [
    'HONK. 🪿 No notes.',
    'Honk honk. The goose has opinions and zero credentials.',
    'HONK. That was important. Probably.',
    'A goose did this. I saw the whole thing. It was me. I am the goose.',
    'Honk if you love chaos. …I honked for both of us.',
  ];
  const CHASE_QUIPS = [
    'THE STAR AND THE CURSOR ARE FIGHTING. I\'M HELPING.',
    'Cursor toy escalation!! This is a goose-level event now.',
    'HONK — chase scene! Nobody is driving this cursor (it\'s fake).',
  ];
  const DRAG_QUIPS = [
    'Dragging this meme across your screen. You\'re welcome.',
    'Important delivery: one (1) sticky note, zero context.',
    'Honk. Relocating this note. It lives here now. Briefly.',
  ];
  const STEAL_QUIPS = [
    'Mine now. (It\'s a fake cursor. Yours is safe. HONK.)',
    'Cursor acquired! …a prop cursor. The real one never moved.',
    'Yoink. 🪿 Fake cursor secured, real cursor untouched.',
  ];
  const PROP_NOTES = [
    'HONK. — mgmt',
    'meeting moved to never',
    'buy snacks. urgent.',
    'the goose was here',
    'no thoughts, just honk',
  ];

  /* Next-beat delay: uniformly inside [minMs, maxMs], clamped sane. */
  function nextDelayMs(minMs, maxMs, rng) {
    const lo = Math.max(30000, Number(minMs) || DEFAULT_MIN_MS);
    const hi = Math.max(lo, Number(maxMs) || DEFAULT_MAX_MS);
    const r = typeof rng === 'function' ? rng() : Math.random();
    return Math.round(lo + clamp(r, 0, 1) * (hi - lo));
  }

  /*
   * Pure gate check (exported for tests). state fields are booleans:
   * { enabled, dnd, perf, gaming, typing, busy, bossHidden, hidden,
   *   beatActive } — a beat may fire only when enabled is true and every
   * other field is falsy.
   */
  function isGooseGated(state) {
    const s = state || {};
    if (s.enabled !== true) return true;
    return !!(s.dnd || s.perf || s.gaming || s.typing || s.busy
      || s.bossHidden || s.hidden || s.beatActive);
  }

  class MochaGoose {
    constructor() {
      this.opts = {};
      this.running = false;
      this.enabled = false; // stays false until init/setEnabled says so
      this.root = null;
      this.timers = new Set();
      this.rafs = new Set();
      this.listeners = [];
      this.beat = null;       // { kind, nodes:[], token }
      this.beatToken = 0;
      this.nextBeatAt = 0;
      this.reducedMotion = false;
    }

    init(opts) {
      if (this.running) this.stop();
      this.opts = Object.assign({
        petEl: null,              // #stage (beat classes land here)
        root: null,               // overlay mount (default document.body)
        say: null,                // (text) => void — speech-bubble quip
        isBusy: null,             // () => bool (typing / prompt pending)
        isDnd: null,              // () => bool
        isPerf: null,             // () => bool (perf / gaming freeze)
        isGaming: null,           // () => bool
        isBossHidden: null,       // () => bool (boss key)
        onDisableRequest: null,   // () => void — Esc: persist OFF upstream
        enabled: false,           // DEFAULT FALSE — opt-in only
        minMs: DEFAULT_MIN_MS,
        maxMs: DEFAULT_MAX_MS,
        autoStart: true,
      }, opts || {});
      try {
        this.reducedMotion = !!(global.matchMedia
          && global.matchMedia('(prefers-reduced-motion: reduce)').matches);
      } catch (_) { this.reducedMotion = false; }
      if (this.opts.autoStart !== false) this.start();
      // Honour the opt-in exactly as passed: never default to on.
      this.setEnabled(this.opts.enabled === true);
      return this;
    }

    start() {
      if (this.running || typeof document === 'undefined') return this;
      this.running = true;
      this.root = document.createElement('div');
      this.root.className = 'goose-root';
      this.root.setAttribute('aria-hidden', 'true');
      (this.opts.root || document.body).appendChild(this.root);
      this._listen(document, 'keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (!this.enabled && !this.beat) return;
        // Esc stops goose mode instantly: clean overlays now, and ask the
        // host to persist OFF (tray toggle reflects it on next refresh).
        this.setEnabled(false);
        try { if (this.opts.onDisableRequest) this.opts.onDisableRequest(); } catch (_) {}
      });
      return this;
    }

    /* Full teardown: timers, overlays, classes, listeners, root node. */
    stop() {
      this.enabled = false;
      this._endBeat();
      for (const id of this.timers) clearTimeout(id);
      this.timers.clear();
      for (const id of this.rafs) cancelAnimationFrame(id);
      this.rafs.clear();
      for (const [t, type, fn, o] of this.listeners) {
        try { t.removeEventListener(type, fn, o); } catch (_) {}
      }
      this.listeners = [];
      if (this.root && this.root.parentNode) this.root.parentNode.removeChild(this.root);
      this.root = null;
      this.running = false;
      return this;
    }

    setEnabled(enabled) {
      this.enabled = enabled === true; // strict: only literal true opts in
      if (!this.enabled) {
        this._endBeat(); // instant overlay cleanup
        for (const id of this.timers) clearTimeout(id);
        this.timers.clear();
        this.nextBeatAt = 0;
      } else if (this.running) {
        this._scheduleNext();
      }
      return this.enabled;
    }

    getState() {
      return {
        running: this.running,
        enabled: this.enabled,
        beatActive: !!this.beat,
        beatKind: this.beat ? this.beat.kind : null,
        nextBeatAt: this.nextBeatAt || null,
        gated: this._gated(),
      };
    }

    /* ---------------- gating / scheduling ---------------- */
    _flag(fn) {
      try { return !!(fn && fn()); } catch (_) { return false; }
    }

    _gated() {
      return isGooseGated({
        enabled: this.enabled,
        dnd: this._flag(this.opts.isDnd),
        perf: this._flag(this.opts.isPerf),
        gaming: this._flag(this.opts.isGaming),
        busy: this._flag(this.opts.isBusy),
        bossHidden: this._flag(this.opts.isBossHidden),
        hidden: typeof document !== 'undefined' ? !!document.hidden : false,
        beatActive: !!this.beat,
      });
    }

    _scheduleNext(delayMs) {
      if (!this.running || !this.enabled) return;
      const delay = isFinite(delayMs) ? delayMs
        : nextDelayMs(this.opts.minMs, this.opts.maxMs);
      this.nextBeatAt = Date.now() + delay;
      this._later(() => {
        this.nextBeatAt = 0;
        if (!this.running || !this.enabled) return;
        if (this._gated()) { this._scheduleNext(DEFER_MS); return; }
        this.runBeat();
        this._scheduleNext();
      }, delay);
    }

    /* ---------------- helpers ---------------- */
    _later(fn, ms) {
      const id = setTimeout(() => { this.timers.delete(id); fn(); }, ms);
      this.timers.add(id);
      return id;
    }

    _listen(target, type, fn, opts) {
      target.addEventListener(type, fn, opts);
      this.listeners.push([target, type, fn, opts]);
    }

    _say(text) {
      if (!text || this._flag(this.opts.isDnd)) return;
      try { if (this.opts.say) this.opts.say(text); } catch (_) {}
    }

    _el(className, html) {
      const el = document.createElement('div');
      el.className = className;
      if (html) el.innerHTML = html;
      this.root.appendChild(el);
      if (this.beat) this.beat.nodes.push(el);
      return el;
    }

    _endBeat() {
      this.beatToken += 1;
      if (this.beat) {
        for (const n of this.beat.nodes) {
          if (n && n.parentNode) n.parentNode.removeChild(n);
        }
      }
      this.beat = null;
      const pet = this.opts.petEl;
      if (pet) pet.classList.remove('goose-chasing', 'goose-dragging');
      // Belt-and-braces: no goose node may survive a stop/disable.
      if (this.root) this.root.textContent = '';
    }

    /* Cancel the current beat only (mode stays as-is). */
    cancelBeat() { this._endBeat(); return this; }

    /*
     * Run one beat now (scheduler + manual/test entry point).
     * Returns the kind run, or null when gated / not enabled.
     */
    runBeat(forceKind) {
      if (!this.running || !this.root || !this.enabled || this.beat) return null;
      if (this._gated()) return null;
      let kind = BEAT_KINDS.includes(forceKind) ? forceKind : pick(BEAT_KINDS);
      if (this.reducedMotion) kind = 'honk'; // motion beats off; words only
      this.beat = { kind, nodes: [], token: ++this.beatToken };
      const token = this.beat.token;
      try {
        if (kind === 'chase') this._beatChase();
        else if (kind === 'dragProp') this._beatDragProp();
        else if (kind === 'paws') this._beatPaws();
        else if (kind === 'steal') this._beatSteal();
        else this._beatHonk();
      } catch (_) { this._endBeat(); return null; }
      // Hard cap: whatever happened, the stage is clean by MAX_BEAT_MS.
      this._later(() => { if (this.beat && this.beat.token === token) this._endBeat(); },
        MAX_BEAT_MS);
      return kind;
    }

    /* ---------------- beats (visual only, in-window) ---------------- */
    _beatHonk() {
      this._say(pick(HONK_QUIPS));
      const badge = this._el('goose-honk-badge', 'HONK!');
      badge.style.left = rand(18, 62) + '%';
      this._later(() => { if (badge.parentNode) badge.parentNode.removeChild(badge); }, 2600);
      this._later(() => this._endBeat(), 2800);
    }

    _beatChase() {
      // Escalation of the gremlin cursor toy — but nobody moves any real
      // window or cursor: a toy star flees, a FAKE cursor prop chases it,
      // both are DOM nodes animating inside the pet window only.
      this._say(pick(CHASE_QUIPS));
      const pet = this.opts.petEl;
      if (pet) pet.classList.add('goose-chasing');
      this._el('goose-toy-star', '✦');
      this._el('goose-fake-cursor goose-chaser',
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3l14 7-6.5 1.5L9 18z" fill="#fff" stroke="#3d2436" stroke-width="1.8" stroke-linejoin="round"/></svg>'
        + '<span class="goose-cursor-tag">totally your cursor*</span>');
      this._later(() => this._endBeat(), 5200);
    }

    _beatDragProp() {
      this._say(pick(DRAG_QUIPS));
      const pet = this.opts.petEl;
      if (pet) pet.classList.add('goose-dragging');
      const note = this._el('goose-note');
      const text = document.createElement('span');
      text.textContent = pick(PROP_NOTES); // textContent: never innerHTML
      note.appendChild(text);
      const meme = this._el('goose-meme', '🖼️');
      meme.setAttribute('title', 'a meme of a goose, probably');
      this._later(() => this._endBeat(), 5600);
    }

    _beatPaws() {
      this._say(pick(HONK_QUIPS));
      // A line of paw prints strolling across the bottom of the stage.
      const n = 9;
      for (let i = 0; i < n; i += 1) {
        const p = this._el('goose-paw', '🐾');
        p.style.left = (4 + i * (88 / n)) + '%';
        p.style.setProperty('--goose-paw-delay', (i * 260) + 'ms');
        p.style.setProperty('--goose-paw-rot', ((i % 2 ? 1 : -1) * rand(8, 22)) + 'deg');
      }
      this._later(() => this._endBeat(), 4200);
    }

    _beatSteal() {
      // "Steals" the cursor VISUALLY: a labelled fake-cursor prop darts in,
      // wobbles like it's carrying something heavy, and scampers off. The
      // user's real cursor is never moved, hidden, or clicked — this
      // module holds no API that could do any of that.
      this._say(pick(STEAL_QUIPS));
      const fake = this._el('goose-fake-cursor goose-thief',
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3l14 7-6.5 1.5L9 18z" fill="#fde68a" stroke="#92400e" stroke-width="1.8" stroke-linejoin="round"/></svg>'
        + '<span class="goose-cursor-tag">fake cursor (yours is fine)</span>');
      fake.style.left = rand(30, 55) + '%';
      fake.style.top = rand(30, 45) + '%';
      this._later(() => this._endBeat(), 4800);
    }
  }

  const goose = new MochaGoose();
  goose.BEAT_KINDS = BEAT_KINDS;
  goose.nextDelayMs = nextDelayMs;
  goose.isGooseGated = isGooseGated;
  goose.DEFAULT_MIN_MS = DEFAULT_MIN_MS;
  goose.DEFAULT_MAX_MS = DEFAULT_MAX_MS;

  global.MochaGoose = goose;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { MochaGoose, goose, BEAT_KINDS, nextDelayMs, isGooseGated,
      DEFAULT_MIN_MS, DEFAULT_MAX_MS };
  }
})(typeof window !== 'undefined' ? window : globalThis);
