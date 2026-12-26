'use strict';
/*
 * Mocha Desktop v4 — DESKTOP GREMLIN behaviors (renderer side).
 *
 * Vanilla JS, no dependencies. Exposes window.MochaGremlin.
 *
 * Behaviors:
 *   1. Window-edge sitting — perches on the foreground app's title-bar top
 *      edge (left-of-center, never over min/max/close), sways, hops down
 *      when the window moves/minimizes/closes or foreground changes.
 *      Foreground rects arrive via opts.onForegroundWindow(cb) or the
 *      window event 'mocha:foreground-window' (detail = rect object from
 *      helpers/foreground-window.ps1, converted to DIP by main).
 *   2. Icon mischief — fake Y2K folder/file/photo props inside the pet
 *      window only (real desktop icons are never touched). She tiptoes
 *      over, tips one, then hides behind a big folder and peeks when the
 *      cursor comes near.
 *   3. Cursor toy — a star trails the cursor; Mocha chases it across the
 *      desktop (window moves via opts.moveWindowTo). Catch = confetti.
 *      Esc cancels (pet window must be focused), 20s timeout gives up.
 *   4. CAT PARADE — 8–14 cute canvas cats (Y2K palette + one goth purple
 *      Lex cat with a black bow) march across the bottom of the pet
 *      window with confetti. Trigger: catParade(reason) or the window
 *      event 'mocha:celebrate' (detail {reason, banner, force}).
 *
 * Everything pauses while opts.isBusy() is true (typing / prompt pending),
 * is rate-limited by mischief level (calm | normal | feral), and cleans
 * up its timers/listeners/DOM on stop().
 *
 * Integration contract: see INTEGRATION-gremlin.md.
 */
(function (global) {
  /* ---------------- small utils ---------------- */
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const rand = (lo, hi) => lo + Math.random() * (hi - lo);
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

  const MISCHIEF = {
    // perchChance: roll once per stable foreground window.
    // perchCooldownMs / iconCooldownMs: minimum gap between auto triggers.
    calm:   { perchChance: 0.22, perchCooldownMs: 12 * 60000, iconCooldownMs: 15 * 60000, iconChance: 0.10 },
    normal: { perchChance: 0.45, perchCooldownMs: 6 * 60000,  iconCooldownMs: 8 * 60000,  iconChance: 0.18 },
    feral:  { perchChance: 0.72, perchCooldownMs: 150000,     iconCooldownMs: 4 * 60000,  iconChance: 0.32 },
  };

  const QUIPS = {
    perch: [
      'New perch unlocked. This title bar? Mine now. ✦',
      'Sitting on your app like I pay rent here.',
      'Window-edge seating. Best view on the desktop.',
      'Don\'t mind me, just supervising from up here.',
    ],
    hopDown: [
      'Whoa— okay, hopping down!',
      'Perch revoked. Returning to the taskbar like a lady.',
      'Fine, fine. Taskbar it is.',
    ],
    iconTip: [
      'Oops. That folder was asking for it.',
      'Gravity did it. I was merely nearby. Cutely.',
      'One folder down. The desktop trembles.',
    ],
    hide: [
      'You can\'t see me. I\'m one with the folder.',
      'Stealth mode: activated. Bangs: still visible.',
    ],
    peek: [
      '…hi. 👀',
      'Peek. You found me, Coffee.',
    ],
    chaseStart: [
      'STAR. MINE. Come here!',
      'Throw it again. I dare you. Actually I\'m already running.',
    ],
    catch: [
      'GOT IT! Star secured. Confetti tax paid. ✦',
      'Caught! Tell the cursor I said better luck next time.',
    ],
    chaseGiveUp: [
      'Okay the star wins this round. I\'m too cute to be fast.',
      'Giving up gracefully. The star fears me anyway.',
    ],
    chaseCancel: ['Fine, fine. Star time over.'],
    parade: [
      'CAT ARMY, DEPLOY! 🐾 The purple one is Lex-coded.',
      'Parade time. No, I will not explain the cats.',
      'Release the cats! (The goth one answers to no one.)',
    ],
  };

  /* Shell / system surfaces that are never a perch target. */
  const SHELL_CLASSES = new Set([
    'Progman', 'WorkerW', '#32769', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd',
    'MultitaskingViewFrame', 'XamlExplorerHostIslandWindow',
    'ShellExperienceHost', 'Windows.UI.Core.CoreWindow', 'ForegroundStaging',
    'ApplicationFrameWindow', // UWP host frame; real UWP content is a child
  ]);

  /*
   * Is this foreground rect a normal app window she may sit on?
   * Pure function (also exported for tests). rect is in DIP coordinates
   * (main converts from physical pixels — see integration doc).
   */
  function isNormalAppWindow(rect) {
    if (!rect || typeof rect !== 'object') return false;
    if (rect.minimized || rect.isDesktop) return false;
    if (!isNum(rect.x) || !isNum(rect.y) || !isNum(rect.width) || !isNum(rect.height)) return false;
    if (rect.width < 480 || rect.height < 300) return false; // dialogs/popups: no
    const cls = String(rect.className || '');
    if (SHELL_CLASSES.has(cls)) return false;
    const title = String(rect.title || '').trim();
    if (!title) return false;                       // untitled = shell/tool window
    if (title === 'Mocha') return false;            // never perch on herself
    if (/^(Start|Search|Task View|Program Manager)$/i.test(title)) return false;
    // Title bar must have room above it for the pet window (bubble + body).
    // Maximized windows (y ≈ 0) are skipped rather than clipping her offscreen.
    if (rect.y < 150) return false;
    return true;
  }

  /*
   * Where the pet *window* goes so she sits on the title-bar top edge,
   * left-of-center. fraction = where her window's left edge lands as a
   * fraction of the app window width; clamped so her right edge never
   * passes 60% of the app width (min/max/close live at the far right).
   * Returns null when the app window is too narrow to perch safely.
   */
  function perchTarget(rect, petWidth, petHeight, overlap, fraction) {
    if (!rect || !isNum(petWidth) || !isNum(petHeight)) return null;
    const maxX = rect.x + rect.width * 0.6 - petWidth;
    const minX = rect.x + 8;
    if (maxX < minX) return null;
    const wantX = rect.x + rect.width * clamp(isNum(fraction) ? fraction : 0.22, 0.05, 0.6);
    return {
      x: Math.round(clamp(wantX, minX, maxX)),
      y: Math.round(rect.y - petHeight + (isNum(overlap) ? overlap : 20)),
    };
  }

  function sameWindow(a, b) {
    return !!a && !!b
      && String(a.title || '') === String(b.title || '')
      && String(a.className || '') === String(b.className || '');
  }

  const CONFETTI_COLORS = ['#f472b6', '#ec4899', '#c4b5fd', '#a78bfa', '#93c5fd',
    '#fde68a', '#fff7ed', '#d6c7b2', '#c0c0c8'];

  class MochaGremlin {
    constructor() {
      this.opts = {};
      this.running = false;
      this.root = null;              // overlay root (pointer-events: none)
      this.timers = new Set();
      this.intervals = new Set();
      this.rafs = new Set();
      this.listeners = [];           // [target, type, fn, opts]
      this.unsubscribers = [];

      this.windowPerchEnabled = true;
      this.perched = null;           // {rect, title, className, fraction, since}
      this.perchCooldownUntil = 0;
      this.stable = null;            // {key, count, rect, rolledFor}
      this.lastForeground = null;

      this.iconActive = false;
      this.iconToken = 0;
      this.iconCooldownUntil = 0;
      this.iconCleanup = null;

      this.chase = null;             // cursor-toy state
      this.parade = null;            // cat-parade state
      this.lastAutoParadeAt = 0;

      this.confettiCanvas = null;
      this.confettiParticles = [];
      this.confettiRaf = null;

      this.lastMouse = null;         // {clientX, clientY, screenX, screenY}
      this.reducedMotion = false;
    }

    /* ---------------- lifecycle ---------------- */
    init(opts) {
      if (this.running) this.stop();
      this.opts = Object.assign({
        petEl: null,               // #stage element (classes/transforms land here)
        root: null,                // overlay mount (default document.body)
        say: null,                 // (text) => void, bubble quip
        confetti: null,            // () => void, optional extra celebration hook
        moveWindowTo: null,        // (x, y, {durationMs, reason}) => void|Promise
        returnHome: null,          // () => void, taskbar perch
        getPetBounds: null,        // () => {x,y,width,height}|Promise<...>
        getCursor: null,           // () => {x,y} screen DIP | Promise<...>
        isBusy: null,              // () => boolean (typing / prompt pending)
        onForegroundWindow: null,  // (cb) => unsubscribe? ; cb(rect)
        onCelebrate: null,         // (cb) => unsubscribe? ; cb({reason,banner,force})
        onPerchChange: null,       // (perched, title) => void; hide bubble while perched
        mischief: 'normal',        // calm | normal | feral
        windowPerchEnabled: true,
        autoIconMischief: true,
        perchOverlap: 20,          // px her feet sink below the title-bar top edge
        bannerText: '',            // default cat-parade banner ('' = none)
        autoParadeMinGapMs: 3 * 60000, // 'mocha:celebrate' rate limit
        autoStart: true,
      }, opts || {});
      this.windowPerchEnabled = this.opts.windowPerchEnabled !== false;
      if (!MISCHIEF[this.opts.mischief]) this.opts.mischief = 'normal';
      try {
        this.reducedMotion = !!(global.matchMedia
          && global.matchMedia('(prefers-reduced-motion: reduce)').matches);
      } catch (_) { this.reducedMotion = false; }
      if (this.opts.autoStart !== false) this.start();
      return this;
    }

    start() {
      if (this.running || typeof document === 'undefined') return this;
      this.running = true;

      this.root = document.createElement('div');
      this.root.className = 'gremlin-root';
      this.root.setAttribute('aria-hidden', 'true');
      (this.opts.root || document.body).appendChild(this.root);

      // Foreground window feed: opts subscription and/or DOM event.
      if (typeof this.opts.onForegroundWindow === 'function') {
        const off = this.opts.onForegroundWindow((rect) => this.handleForegroundWindow(rect));
        if (typeof off === 'function') this.unsubscribers.push(off);
      }
      this._listen(global, 'mocha:foreground-window', (e) => {
        this.handleForegroundWindow(e && e.detail);
      });
      if (typeof this.opts.onCelebrate === 'function') {
        const off = this.opts.onCelebrate((d) => this._onCelebrate(d));
        if (typeof off === 'function') this.unsubscribers.push(off);
      }
      this._listen(global, 'mocha:celebrate', (e) => this._onCelebrate(e && e.detail));
      this._listen(document, 'mousemove', (e) => {
        this.lastMouse = {
          clientX: e.clientX, clientY: e.clientY,
          screenX: e.screenX, screenY: e.screenY,
        };
      }, { passive: true });
      this._listen(document, 'keydown', (e) => {
        if (e.key === 'Escape' && this.chase) {
          e.preventDefault();
          this._endChase('cancel');
        }
      });

      // Slow scheduler for auto icon mischief (perch is event-driven).
      if (this.opts.autoIconMischief !== false && !this.reducedMotion) {
        const tick = () => {
          if (!this.running) return;
          this._maybeAutoIconMischief();
          this._later(tick, rand(35000, 65000));
        };
        this._later(tick, rand(45000, 90000)); // never right at launch
      }
      return this;
    }

    stop() {
      if (!this.running && !this.root) return this;
      const wasPerched = !!this.perched;
      this.running = false;
      this.iconToken += 1;
      if (this.iconCleanup) { try { this.iconCleanup(); } catch (_) {} this.iconCleanup = null; }
      this.iconActive = false;
      if (this.chase) this._teardownChase();
      if (this.parade) this._teardownParade();
      this._clearPerchClasses();
      this.perched = null;
      for (const id of this.timers) clearTimeout(id);
      for (const id of this.intervals) clearInterval(id);
      for (const id of this.rafs) cancelAnimationFrame(id);
      this.timers.clear(); this.intervals.clear(); this.rafs.clear();
      if (this.confettiRaf) cancelAnimationFrame(this.confettiRaf);
      this.confettiRaf = null; this.confettiParticles = [];
      for (const [t, type, fn, o] of this.listeners) {
        try { t.removeEventListener(type, fn, o); } catch (_) {}
      }
      this.listeners = [];
      for (const off of this.unsubscribers) { try { off(); } catch (_) {} }
      this.unsubscribers = [];
      if (this.root && this.root.parentNode) this.root.parentNode.removeChild(this.root);
      this.root = null;
      this.confettiCanvas = null;
      if (wasPerched) {
        try { if (this.opts.onPerchChange) this.opts.onPerchChange(false, null); } catch (_) {}
        this._returnHome();
      }
      return this;
    }

    /* ---------------- public toggles / state ---------------- */
    setWindowPerchEnabled(enabled) {
      this.windowPerchEnabled = !!enabled;
      if (!this.windowPerchEnabled && this.perched) this._hopDown('disabled');
      return this.windowPerchEnabled;
    }

    setMischief(level) {
      if (MISCHIEF[level]) this.opts.mischief = level;
      return this.opts.mischief;
    }

    getState() {
      return {
        running: this.running,
        windowPerchEnabled: this.windowPerchEnabled,
        mischief: this.opts.mischief,
        perched: !!this.perched,
        perchedOn: this.perched ? this.perched.title : null,
        iconMischief: this.iconActive,
        chasingCursor: !!this.chase,
        catParade: !!this.parade,
        busy: this._busy(),
      };
    }

    /* User grabbed her: cancel perch/chase without fighting the drag. */
    notifyUserDrag() {
      if (this.perched) {
        this._clearPerchClasses();
        this.perched = null;
        this.perchCooldownUntil = Date.now() + this._mischief().perchCooldownMs;
        try { if (this.opts.onPerchChange) this.opts.onPerchChange(false, null); } catch (_) {}
      }
      if (this.chase) this._teardownChase();
      if (this.iconActive) { this.iconToken += 1; }
    }

    cancelAll() {
      if (this.chase) this._endChase('cancel');
      if (this.perched) this._hopDown('cancel');
      if (this.iconActive) this.iconToken += 1;
    }

    /* ---------------- helpers ---------------- */
    _mischief() { return MISCHIEF[this.opts.mischief] || MISCHIEF.normal; }

    _busy() {
      try { return !!(this.opts.isBusy && this.opts.isBusy()); }
      catch (_) { return false; }
    }

    _say(text) {
      if (!text || this._busy()) return;
      try { if (this.opts.say) this.opts.say(text); } catch (_) {}
    }

    _later(fn, ms) {
      const id = setTimeout(() => { this.timers.delete(id); fn(); }, ms);
      this.timers.add(id);
      return id;
    }

    _every(fn, ms) {
      const id = setInterval(fn, ms);
      this.intervals.add(id);
      return id;
    }

    _raf(fn) {
      const id = requestAnimationFrame((t) => { this.rafs.delete(id); fn(t); });
      this.rafs.add(id);
      return id;
    }

    _listen(target, type, fn, opts) {
      target.addEventListener(type, fn, opts);
      this.listeners.push([target, type, fn, opts]);
    }

    _petEl() { return this.opts.petEl || null; }

    async _petBounds() {
      let b = null;
      try {
        if (this.opts.getPetBounds) b = await this.opts.getPetBounds();
      } catch (_) { b = null; }
      if (b && isNum(b.x) && isNum(b.y) && isNum(b.width) && isNum(b.height)) return b;
      // Fallback: window size only; position unknown (0,0).
      return {
        x: 0, y: 0,
        width: (global.innerWidth || 340),
        height: (global.innerHeight || 544),
        positionUnknown: true,
      };
    }

    _moveTo(x, y, durationMs, reason) {
      try {
        if (this.opts.moveWindowTo) {
          const r = this.opts.moveWindowTo(Math.round(x), Math.round(y),
            { durationMs: durationMs || 900, reason: reason || 'gremlin' });
          if (r && typeof r.catch === 'function') r.catch(() => {});
        }
      } catch (_) {}
    }

    _returnHome() {
      try { if (this.opts.returnHome) this.opts.returnHome(); } catch (_) {}
    }

    _anyActive() {
      return !!(this.perched || this.chase || this.iconActive || this.parade);
    }

    /* ================================================================
     * 1. WINDOW-EDGE SITTING
     * ================================================================ */
    handleForegroundWindow(rect) {
      if (!this.running) return;
      const fg = (rect && typeof rect === 'object') ? rect : null;
      this.lastForeground = fg;

      if (this.perched) {
        const anchor = this.perched.rect;
        const hop = !fg || fg.minimized || fg.isDesktop
          || !sameWindow(fg, this.perched)
          || !isNum(fg.x) || !isNum(fg.y)
          || Math.abs(fg.x - anchor.x) > 40
          || Math.abs(fg.y - anchor.y) > 40
          || Math.abs((fg.width || 0) - anchor.width) > 120
          || this._busy();
        if (hop) { this._hopDown('window-changed'); return; }
        // Small nudge (<=40px): ride along, throttled by the poll cadence.
        if (Math.abs(fg.x - anchor.x) > 3 || Math.abs(fg.y - anchor.y) > 3) {
          this.perched.rect = { ...fg };
          this._petBounds().then((b) => {
            if (!this.perched || !this.running) return;
            const t = perchTarget(fg, b.width, b.height,
              this.opts.perchOverlap, this.perched.fraction);
            if (t) this._moveTo(t.x, t.y, 450, 'window-perch-follow');
          });
        }
        return;
      }

      // Not perched: require the same window, roughly still, for two
      // consecutive polls (~4s at the documented 2s cadence) so she never
      // jumps mid alt-tab or while a window is being dragged around.
      if (!isNormalAppWindow(fg)) { this.stable = null; return; }
      const key = String(fg.title) + '|' + String(fg.className || '');
      const prev = this.stable;
      const still = prev && prev.key === key
        && Math.abs(fg.x - prev.rect.x) <= 8 && Math.abs(fg.y - prev.rect.y) <= 8
        && Math.abs(fg.width - prev.rect.width) <= 8;
      this.stable = {
        key,
        count: still ? prev.count + 1 : 1,
        rect: { ...fg },
        rolledFor: still ? prev.rolledFor : null,
      };
      if (this.stable.count < 2) return;
      if (!this.windowPerchEnabled || this.reducedMotion) return;
      if (this._busy() || this._anyActive()) return;
      if (Date.now() < this.perchCooldownUntil) return;
      const rollKey = key + '@' + fg.x + ',' + fg.y + ',' + fg.width;
      if (this.stable.rolledFor === rollKey) return; // one roll per window/place
      this.stable.rolledFor = rollKey;
      if (Math.random() > this._mischief().perchChance) return;
      this._doPerch(fg);
    }

    async _doPerch(fg) {
      const bounds = await this._petBounds();
      if (!this.running || this.perched || this._busy()) return;
      if (!sameWindow(this.lastForeground, fg)) return; // focus moved on
      // Her body is roughly the bottom ~55% of the pet window (bubble on
      // top, hidden while perched). Skip if her head would clip offscreen.
      if (fg.y + this.opts.perchOverlap < bounds.height * 0.42) return;
      const fraction = rand(0.14, 0.34); // left-of-center, varies a little
      const target = perchTarget(fg, bounds.width, bounds.height,
        this.opts.perchOverlap, fraction);
      if (!target) return;
      this.perched = {
        rect: { ...fg }, title: fg.title, className: fg.className,
        fraction, since: Date.now(),
      };
      this._moveTo(target.x, target.y, 1150, 'window-perch');
      try { if (this.opts.onPerchChange) this.opts.onPerchChange(true, fg.title); } catch (_) {}
      const pet = this._petEl();
      this._later(() => {
        if (this.perched && pet) pet.classList.add('gremlin-sway');
      }, 1150);
      if (Math.random() < 0.65) this._say(pick(QUIPS.perch));
      // Even a great perch ends: hop down on her own after a while.
      const maxStay = rand(45000, 90000);
      this._later(() => {
        if (this.perched && Date.now() - this.perched.since >= maxStay - 500) {
          this._hopDown('timeout');
        }
      }, maxStay);
    }

    _hopDown(reason) {
      if (!this.perched) return;
      this.perched = null;
      this._clearPerchClasses();
      try { if (this.opts.onPerchChange) this.opts.onPerchChange(false, null); } catch (_) {}
      this.perchCooldownUntil = Date.now() + this._mischief().perchCooldownMs;
      this._returnHome();
      if (reason !== 'disabled' && Math.random() < 0.5) this._say(pick(QUIPS.hopDown));
    }

    _clearPerchClasses() {
      const pet = this._petEl();
      if (pet) pet.classList.remove('gremlin-sway');
    }

    /* ================================================================
     * 2. ICON MISCHIEF (props only — real desktop icons untouched)
     * ================================================================ */
    _maybeAutoIconMischief() {
      if (!this.running || this._busy() || this._anyActive()) return;
      if (Date.now() < this.iconCooldownUntil) return;
      if (Math.random() > this._mischief().iconChance) return;
      this.iconMischief();
    }

    _propSvg(kind) {
      if (kind === 'folder') {
        const gid = 'gf' + Math.random().toString(36).slice(2, 8);
        return '<svg viewBox="0 0 96 80" aria-hidden="true">'
          + '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">'
          + '<stop offset="0" stop-color="#fbcfe8"/><stop offset="1" stop-color="#f472b6"/>'
          + '</linearGradient></defs>'
          + '<path d="M6 22 a6 6 0 0 1 6-6 h22 l8 10 h42 a6 6 0 0 1 6 6 v6 H6 z" fill="#f9a8d4" stroke="#db2777" stroke-width="2.5"/>'
          + '<path d="M6 34 h84 l-6 36 a6 6 0 0 1-6 5 H16 a6 6 0 0 1-6-5 z" fill="url(#' + gid + ')" stroke="#db2777" stroke-width="2.5" stroke-linejoin="round"/>'
          + '<path d="M48 44 l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6-4.5-4.2 6.1-.7z" fill="#fff7ed" stroke="#f59e0b" stroke-width="1.6" stroke-linejoin="round"/>'
          + '</svg>';
      }
      if (kind === 'photo') {
        return '<svg viewBox="0 0 80 80" aria-hidden="true">'
          + '<rect x="6" y="10" width="68" height="56" rx="7" fill="#eff6ff" stroke="#93c5fd" stroke-width="3"/>'
          + '<circle cx="26" cy="28" r="7" fill="#fde68a" stroke="#f59e0b" stroke-width="2"/>'
          + '<path d="M10 62 L32 40 L46 54 L56 44 L70 62 Z" fill="#c4b5fd" stroke="#8b5cf6" stroke-width="2" stroke-linejoin="round"/>'
          + '<path d="M58 18 c2-3 8-3 8 1 c0 3-4 5-8 8 c-4-3-8-5-8-8 c0-4 6-4 8-1z" fill="#f472b6"/>'
          + '</svg>';
      }
      // file / document
      return '<svg viewBox="0 0 80 88" aria-hidden="true">'
        + '<path d="M16 6 h34 l16 16 v58 a6 6 0 0 1-6 6 H16 a6 6 0 0 1-6-6 V12 a6 6 0 0 1 6-6z" fill="#f5f3ff" stroke="#a78bfa" stroke-width="3" stroke-linejoin="round"/>'
        + '<path d="M50 6 v16 h16" fill="#ddd6fe" stroke="#a78bfa" stroke-width="3" stroke-linejoin="round"/>'
        + '<path d="M38 34 c3-4 11-4 11 2 c0 4-6 7-11 11 c-5-4-11-7-11-11 c0-6 8-6 11-2z" fill="#ec4899"/>'
        + '<path d="M22 62 h32 M22 70 h24" stroke="#c4b5fd" stroke-width="4" stroke-linecap="round"/>'
        + '</svg>';
    }

    _makeProp(kind, label, className) {
      const el = document.createElement('div');
      el.className = 'gremlin-prop ' + (className || '');
      el.innerHTML = this._propSvg(kind)
        + (label ? '<span class="gremlin-prop-label"></span>' : '');
      if (label) el.querySelector('.gremlin-prop-label').textContent = label;
      this.root.appendChild(el);
      return el;
    }

    _dustPuff(x, y, count) {
      if (!this.root) return;
      for (let i = 0; i < (count || 7); i += 1) {
        const d = document.createElement('span');
        d.className = 'gremlin-dust';
        const ang = rand(0, Math.PI * 2);
        const dist = rand(14, 46);
        d.style.left = x + 'px';
        d.style.top = y + 'px';
        d.style.setProperty('--dx', Math.cos(ang) * dist + 'px');
        d.style.setProperty('--dy', (Math.sin(ang) * dist * 0.5 - 12) + 'px');
        d.style.width = d.style.height = rand(6, 13) + 'px';
        this.root.appendChild(d);
        this._later(() => { if (d.parentNode) d.parentNode.removeChild(d); }, 950);
      }
    }

    _sleep(ms, token) {
      return new Promise((resolve) => {
        this._later(() => resolve(this.running && token === this.iconToken), ms);
      });
    }

    /*
     * Manual + auto entry point. Returns true if the bit started.
     * Sequence: props pop in → tiptoe → wobble → tip + dust → hide behind
     * the big folder → peek when the cursor nears → pop out, clean up.
     */
    iconMischief() {
      if (!this.running || !this.root || this._busy() || this._anyActive()) return false;
      this.iconActive = true;
      const token = ++this.iconToken;
      const pet = this._petEl();
      const props = [];
      let peekHandler = null;
      let peeked = false;

      const cleanup = () => {
        for (const p of props) if (p.parentNode) p.parentNode.removeChild(p);
        if (pet) pet.classList.remove('gremlin-tiptoe', 'gremlin-hiding', 'gremlin-peeking');
        if (peekHandler) document.removeEventListener('mousemove', peekHandler);
        if (this.iconCleanup === cleanup) this.iconCleanup = null;
        this.iconActive = false;
        this.iconCooldownUntil = Date.now() + this._mischief().iconCooldownMs;
      };
      this.iconCleanup = cleanup;

      (async () => {
        const folder = this._makeProp('folder', 'secrets ✦', 'gremlin-prop-left');
        const file = this._makeProp('file', 'coffee.png', 'gremlin-prop-right');
        const photo = this._makeProp('photo', 'do_not_open', 'gremlin-prop-right-2');
        props.push(folder, file, photo);
        if (!await this._sleep(650, token)) return cleanup();
        if (this._busy()) return cleanup();

        // Tiptoe toward the folder (stage translates + bobs).
        if (pet) {
          pet.style.setProperty('--gremlin-tiptoe-x', '-34px');
          pet.classList.add('gremlin-tiptoe');
        }
        if (!await this._sleep(1500, token)) return cleanup();

        folder.classList.add('gremlin-wobble');
        if (!await this._sleep(750, token)) return cleanup();

        folder.classList.remove('gremlin-wobble');
        folder.classList.add('gremlin-tipped');
        const fr = folder.getBoundingClientRect();
        this._dustPuff(fr.left + fr.width / 2, fr.bottom - 8, 8);
        this.burstConfetti(fr.left + fr.width / 2, fr.top + 10, 14);
        this._say(pick(QUIPS.iconTip));
        if (!await this._sleep(1100, token)) return cleanup();
        if (pet) pet.classList.remove('gremlin-tiptoe');
        if (this._busy()) return cleanup();

        // Hide behind the big folder; peek when the cursor comes close.
        const big = this._makeProp('folder', '', 'gremlin-prop-big');
        props.push(big);
        if (!await this._sleep(420, token)) return cleanup();
        if (pet) pet.classList.add('gremlin-hiding');
        this._say(pick(QUIPS.hide));
        peekHandler = (e) => {
          if (!big.parentNode || !pet) return;
          const r = big.getBoundingClientRect();
          const dist = Math.hypot(e.clientX - (r.left + r.width / 2),
            e.clientY - (r.top + r.height / 2));
          const near = dist < 150;
          pet.classList.toggle('gremlin-peeking', near);
          pet.classList.toggle('gremlin-hiding', !near);
          if (near && !peeked) { peeked = true; this._say(pick(QUIPS.peek)); }
        };
        document.addEventListener('mousemove', peekHandler, { passive: true });
        if (!await this._sleep(6500, token)) return cleanup();

        // Pop out with a little flourish.
        if (pet) pet.classList.remove('gremlin-hiding', 'gremlin-peeking');
        big.classList.add('gremlin-wobble');
        const br = big.getBoundingClientRect();
        this.burstConfetti(br.left + br.width / 2, br.top + 16, 18);
        for (const p of props) p.classList.add('gremlin-prop-out');
        if (!await this._sleep(650, token)) return cleanup();
        cleanup();
      })().catch(() => cleanup());
      return true;
    }

    /* ================================================================
     * 3. CURSOR TOY
     * ================================================================ */
    throwCursorToy() {
      if (!this.running || !this.root || this._busy() || this.chase) return false;
      if (this.perched) this._hopDown('cursor-toy');
      const star = document.createElement('div');
      star.className = 'gremlin-star';
      star.innerHTML = '<svg viewBox="0 0 48 48" aria-hidden="true">'
        + '<path d="M24 3 l6.2 13.4 14.6 1.7-10.8 10 2.9 14.4L24 35.4l-12.9 7.1L14 28.1 3.2 18.1l14.6-1.7z" '
        + 'fill="#fde68a" stroke="#f59e0b" stroke-width="2.4" stroke-linejoin="round"/>'
        + '<circle cx="19" cy="22" r="2" fill="#92400e"/><circle cx="29" cy="22" r="2" fill="#92400e"/>'
        + '<path d="M20 28 q4 3.4 8 0" fill="none" stroke="#92400e" stroke-width="2.2" stroke-linecap="round"/>'
        + '<ellipse cx="15" cy="26.5" rx="3" ry="1.8" fill="#f9a8d4" opacity=".8"/>'
        + '<ellipse cx="33" cy="26.5" rx="3" ry="1.8" fill="#f9a8d4" opacity=".8"/></svg>';
      this.root.appendChild(star);
      const pet = this._petEl();
      if (pet) pet.classList.add('gremlin-chasing');
      this.chase = {
        star,
        startedAt: Date.now(),
        minChaseMs: 2600,
        timeoutMs: 20000,
        petPos: null,        // {x,y,width,height} last known window bounds
        cursor: null,        // {x,y} screen DIP
        ticking: false,
        lastTickAt: Date.now(),
        lastTrailAt: 0,
        intervalId: null,
      };
      this._say(pick(QUIPS.chaseStart));
      const tick = () => { this._chaseTick().catch(() => {}); };
      this.chase.intervalId = this._every(tick, 90);
      tick();
      return true;
    }

    async _cursorPoint() {
      try {
        if (this.opts.getCursor) {
          const c = await this.opts.getCursor();
          if (c && isNum(c.x) && isNum(c.y)) return { x: c.x, y: c.y };
        }
      } catch (_) {}
      // Fallback: last mousemove over the pet window (screen coords).
      if (this.lastMouse) return { x: this.lastMouse.screenX, y: this.lastMouse.screenY };
      return null;
    }

    async _chaseTick() {
      const chase = this.chase;
      if (!chase || chase.ticking || !this.running) return;
      chase.ticking = true;
      try {
        const now = Date.now();
        const elapsed = now - chase.startedAt;
        if (elapsed > chase.timeoutMs) { this._endChase('timeout'); return; }
        if (this._busy()) { this._endChase('cancel', { quiet: true }); return; }

        const [bounds, cursor] = await Promise.all([this._petBounds(), this._cursorPoint()]);
        if (!this.chase || this.chase !== chase) return; // ended mid-await
        if (!cursor) return; // no cursor source yet; keep waiting for timeout
        chase.cursor = cursor;
        if (!bounds.positionUnknown) chase.petPos = bounds;
        const pos = chase.petPos || bounds;

        // Pet "center" = middle of her body, not the bubble.
        const cx = pos.x + pos.width / 2;
        const cy = pos.y + pos.height * 0.72;
        const dx = cursor.x - cx;
        const dy = cursor.y - cy;
        const dist = Math.hypot(dx, dy);

        // Star trails the cursor; clamped to the pet window's edge (with a
        // pulse) while the cursor is still outside her window.
        const localX = clamp(cursor.x - pos.x, 22, pos.width - 22);
        const localY = clamp(cursor.y - pos.y, 22, pos.height - 22);
        const offscreen = Math.abs(cursor.x - pos.x - localX) > 2
          || Math.abs(cursor.y - pos.y - localY) > 2;
        chase.star.style.transform =
          'translate(' + (localX - 24) + 'px,' + (localY - 24) + 'px)';
        chase.star.classList.toggle('gremlin-star-far', offscreen);
        if (now - chase.lastTrailAt > 150 && !offscreen) {
          chase.lastTrailAt = now;
          this._starTrail(localX, localY);
        }

        if (dist < 60 && elapsed >= chase.minChaseMs) {
          this._endChase('catch', { at: { x: localX, y: localY } });
          return;
        }

        // Move toward the cursor; orbit playfully if she arrives before
        // the minimum chase time so the catch never feels instant.
        const dt = clamp((now - chase.lastTickAt) / 1000, 0.03, 0.25);
        chase.lastTickAt = now;
        let vx = dx / (dist || 1);
        let vy = dy / (dist || 1);
        if (elapsed < chase.minChaseMs && dist < 120) {
          const px = -vy; const py = vx; // perpendicular: circle the star
          vx = vx * 0.25 + px * 0.95;
          vy = vy * 0.25 + py * 0.95;
          const m = Math.hypot(vx, vy) || 1; vx /= m; vy /= m;
        }
        const speed = clamp(dist * 1.6, 110, 470); // px/s, eases in close
        const step = Math.min(dist, speed * dt);
        const nextX = pos.x + vx * step;
        const nextY = pos.y + vy * step;
        if (chase.petPos) { chase.petPos = { ...pos, x: nextX, y: nextY }; }
        const pet = this._petEl();
        if (pet && Math.abs(dx) > 24) pet.classList.toggle('flipped', dx < 0);
        this._moveTo(nextX, nextY, 110, 'cursor-toy');
      } finally {
        chase.ticking = false;
      }
    }

    _starTrail(x, y) {
      if (!this.root) return;
      const s = document.createElement('span');
      s.className = 'gremlin-trail-star';
      s.textContent = '✦';
      s.style.left = (x + rand(-9, 9)) + 'px';
      s.style.top = (y + rand(-9, 9)) + 'px';
      s.style.color = pick(CONFETTI_COLORS);
      this.root.appendChild(s);
      this._later(() => { if (s.parentNode) s.parentNode.removeChild(s); }, 750);
    }

    _teardownChase() {
      const chase = this.chase;
      this.chase = null;
      if (!chase) return;
      if (chase.intervalId) {
        clearInterval(chase.intervalId);
        this.intervals.delete(chase.intervalId);
      }
      if (chase.star && chase.star.parentNode) chase.star.parentNode.removeChild(chase.star);
      const pet = this._petEl();
      if (pet) pet.classList.remove('gremlin-chasing', 'flipped');
    }

    _endChase(outcome, extra) {
      if (!this.chase) return;
      const at = extra && extra.at;
      this._teardownChase();
      if (outcome === 'catch') {
        const w = global.innerWidth || 340;
        const h = global.innerHeight || 544;
        this.burstConfetti(at ? at.x : w / 2, at ? at.y : h * 0.7, 46);
        try { if (this.opts.confetti) this.opts.confetti(); } catch (_) {}
        this._say(pick(QUIPS.catch));
        this._later(() => { if (this.running && !this._anyActive()) this._returnHome(); }, 1600);
      } else if (outcome === 'timeout') {
        this._say(pick(QUIPS.chaseGiveUp));
        this._returnHome();
      } else if (!(extra && extra.quiet)) {
        this._say(pick(QUIPS.chaseCancel));
        this._returnHome();
      } else {
        this._returnHome();
      }
    }

    /* ================================================================
     * 4. CAT PARADE 🐾 (no mini-Mocha army — Coffee asked for cats,
     *    plus one goth purple Lex cat with a black bow)
     * ================================================================ */
    _onCelebrate(detail) {
      const d = (detail && typeof detail === 'object') ? detail : {};
      const now = Date.now();
      if (!d.force && now - this.lastAutoParadeAt < (this.opts.autoParadeMinGapMs || 0)) return;
      // Celebrations wait for a quiet moment instead of stealing the bubble.
      if (this._busy() && !d.force) {
        let waited = 0;
        const retry = () => {
          if (!this.running) return;
          waited += 2000;
          if (!this._busy()) {
            this.lastAutoParadeAt = Date.now();
            this.catParade(d.reason, { ...d, quiet: d.quiet || d.reason === 'reply' });
          }
          else if (waited < 30000) this._later(retry, 2000);
        };
        this._later(retry, 2000);
        return;
      }
      this.lastAutoParadeAt = now;
      // Quiet for reply parades: never overwrite the reply in the bubble.
      this.catParade(d.reason, { ...d, quiet: d.quiet || d.reason === 'reply' });
    }

    /*
     * catParade(reason, {banner, force, catCount, direction})
     * Full-width canvas across the bottom of the pet window; cats march
     * in one side and out the other. Returns true if it started.
     */
    catParade(reason, options) {
      const o = (options && typeof options === 'object') ? options : {};
      if (!this.running || !this.root || this.parade) return false;
      if (this._busy() && !o.force) return false;

      const w = global.innerWidth || 340;
      const h = global.innerHeight || 544;
      const dpr = clamp(global.devicePixelRatio || 1, 1, 2);
      const canvas = document.createElement('canvas');
      canvas.className = 'gremlin-parade-canvas';
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      this.root.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      if (!ctx) { canvas.remove(); return false; }
      ctx.scale(dpr, dpr);

      const direction = o.direction === -1 ? -1 : (o.direction === 1 ? 1 : (Math.random() < 0.22 ? -1 : 1));
      const count = clamp(Math.round(o.catCount || rand(9, 13.99)), 8, 14);
      const gothIndex = Math.floor(count / 2); // Lex cat marches mid-parade
      const palettes = [
        { body: '#fbcfe8', belly: '#fff7ed', accent: '#ec4899', pattern: 'spots', accessory: 'bow' },
        { body: '#ddd6fe', belly: '#f5f3ff', accent: '#8b5cf6', pattern: 'stripes', accessory: 'star' },
        { body: '#bfdbfe', belly: '#eff6ff', accent: '#3b82f6', pattern: 'solid', accessory: 'bell' },
        { body: '#fff7ed', belly: '#ffffff', accent: '#f59e0b', pattern: 'stripes', accessory: 'bow' },
        { body: '#6b4632', belly: '#d6c7b2', accent: '#f472b6', pattern: 'solid', accessory: 'star' }, // espresso
        { body: '#fde68a', belly: '#fffbeb', accent: '#db2777', pattern: 'spots', accessory: 'bell' },
        { body: '#e7e5e4', belly: '#ffffff', accent: '#a78bfa', pattern: 'tuxedo', accessory: 'bow' },
        { body: '#f9a8d4', belly: '#fdf2f8', accent: '#9333ea', pattern: 'stripes', accessory: 'star' },
      ];
      const goth = {
        body: '#4c1d95', belly: '#6d28d9', accent: '#111827',
        pattern: 'solid', accessory: 'goth-bow', goth: true,
      };

      const speed = rand(58, 82); // px/s, shared so the line stays a parade
      const cats = [];
      let cursor = 0;
      for (let i = 0; i < count; i += 1) {
        const isGoth = i === gothIndex;
        const size = clamp(rand(38, 54) * (w < 320 ? 0.82 : 1) * (isGoth ? 1.12 : 1), 30, 62);
        cursor += size * rand(1.25, 1.55);
        cats.push({
          palette: isGoth ? goth : palettes[i % palettes.length],
          size,
          offset: cursor,               // distance behind the parade leader
          phase: rand(0, Math.PI * 2),  // leg cycle
          bobPhase: rand(0, Math.PI * 2),
          blinkAt: rand(800, 4200),
          hop: Math.random() < 0.3,     // some cats bounce extra
          flag: i === 0,                // leader carries the flag
          seed: Math.random() * 1000,
        });
      }
      const paradeLength = cursor + 80;

      this.parade = {
        canvas, ctx, w, h, cats, direction, speed, paradeLength,
        startedAt: performance.now(),
        lastFrameAt: performance.now(),
        progress: 0,                    // px the leader has travelled
        confetti: [],
        banner: String(o.banner || this.opts.bannerText || ''),
        reason: reason || 'manual',
        rafId: null,
      };
      if (!o.quiet) this._say(pick(QUIPS.parade));
      const frame = (t) => this._paradeFrame(t);
      this.parade.rafId = this._raf(frame);
      return true;
    }

    _teardownParade() {
      const p = this.parade;
      this.parade = null;
      if (p && p.canvas && p.canvas.parentNode) p.canvas.parentNode.removeChild(p.canvas);
    }

    _paradeFrame(now) {
      const p = this.parade;
      if (!p || !this.running) return;
      const dt = clamp((now - p.lastFrameAt) / 1000, 0.001, 0.05);
      p.lastFrameAt = now;
      p.progress += p.speed * dt;
      const elapsed = now - p.startedAt;

      // Confetti rain while the parade is on screen.
      if (p.confetti.length < 130 && Math.random() < 0.75) {
        p.confetti.push(this._confettiParticle(p.w, -12, true));
      }
      const ctx = p.ctx;
      ctx.clearRect(0, 0, p.w, p.h);
      this._stepConfetti(ctx, p.confetti, dt, p.h);

      const groundY = p.h - 6;
      // Leader enters from the marching side; cats trail behind by offset.
      const leaderX = p.direction === 1 ? -70 + p.progress : p.w + 70 - p.progress;
      let visible = 0;
      let centroidX = 0;
      for (const cat of p.cats) {
        const x = leaderX - p.direction * cat.offset;
        if (x < -90 || x > p.w + 90) continue;
        visible += 1;
        centroidX += x;
        cat.phase += dt * (p.speed / Math.max(18, cat.size * 0.62)) * Math.PI;
        const blink = (elapsed + cat.seed) % cat.blinkAt < 130;
        this._drawCat(ctx, x, groundY, cat, p.direction, elapsed, blink);
      }

      if (p.banner && visible > 0) {
        this._drawBanner(ctx, clamp(centroidX / visible, 90, p.w - 90),
          groundY - 118, p.banner, elapsed);
      }

      const done = p.progress > p.paradeLength + p.w + 160 || elapsed > 30000;
      if (done) { this._teardownParade(); return; }
      p.rafId = this._raf((t) => this._paradeFrame(t));
    }

    _drawBanner(ctx, cx, cy, text, elapsed) {
      const bob = Math.sin(elapsed / 420) * 3;
      ctx.save();
      ctx.font = '800 15px "Segoe UI", system-ui, sans-serif';
      const tw = Math.min(ctx.measureText(text).width + 34, 320);
      const x = cx - tw / 2;
      const y = cy + bob;
      // Ribbons
      ctx.fillStyle = '#db2777';
      for (const s of [-1, 1]) {
        ctx.beginPath();
        const rx = s < 0 ? x - 12 : x + tw;
        ctx.moveTo(rx, y + 5);
        ctx.lineTo(rx + s * 16, y + 1);
        ctx.lineTo(rx + s * 11, y + 14);
        ctx.lineTo(rx + s * 16, y + 27);
        ctx.lineTo(rx, y + 23);
        ctx.closePath();
        ctx.fill();
      }
      const grad = ctx.createLinearGradient(x, y, x + tw, y);
      grad.addColorStop(0, '#f472b6');
      grad.addColorStop(0.55, '#ec4899');
      grad.addColorStop(1, '#9333ea');
      ctx.fillStyle = grad;
      ctx.strokeStyle = 'rgba(255,255,255,.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, tw, 28, 14);
      else ctx.rect(x, y, tw, 28);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, cx, y + 15, tw - 16);
      ctx.restore();
    }

    /*
     * One cute marching cat. Local space: origin at ground center,
     * facing +x, s = body scale. Round body, big head, triangle ears
     * with pink inners, wagging tail, swinging legs with paws, blush,
     * whiskers, ω mouth, collar + accessory. Goth variant: deep purple,
     * black bow, silver moon charm, eyeliner flicks.
     */
    _drawCat(ctx, x, groundY, cat, direction, elapsed, blink) {
      const s = cat.size;
      const pal = cat.palette;
      const bobAmp = cat.hop ? 0.075 : 0.04;
      const bob = Math.abs(Math.sin(cat.phase)) * s * bobAmp;
      ctx.save();
      ctx.translate(x, groundY);
      // Soft ground shadow (unflipped, un-bobbed).
      ctx.fillStyle = 'rgba(61,36,54,.18)';
      ctx.beginPath();
      ctx.ellipse(0, -2, s * 0.52, s * 0.10, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.scale(direction, 1);
      ctx.translate(0, -bob);

      const outline = pal.goth ? '#2e1065' : 'rgba(61,36,54,.35)';
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      // Tail — thick wagging curve behind the body.
      const wag = Math.sin(elapsed / 240 + cat.seed) * s * 0.10;
      ctx.strokeStyle = pal.body;
      ctx.lineWidth = s * 0.17;
      ctx.beginPath();
      ctx.moveTo(-s * 0.36, -s * 0.44);
      ctx.quadraticCurveTo(-s * 0.66, -s * 0.62, -s * 0.60 + wag, -s * 1.02);
      ctx.stroke();
      ctx.fillStyle = pal.accent;
      ctx.beginPath();
      ctx.arc(-s * 0.60 + wag, -s * 1.02, s * 0.085, 0, Math.PI * 2);
      ctx.fill();

      // Legs — diagonal pairs swing together.
      const hips = [
        { x: -0.30, ph: 0 }, { x: -0.15, ph: Math.PI },
        { x: 0.17, ph: Math.PI }, { x: 0.31, ph: 0 },
      ];
      for (const leg of hips) {
        const swing = Math.sin(cat.phase + leg.ph);
        const lift = Math.max(0, Math.cos(cat.phase + leg.ph)) * s * 0.07;
        const hipX = leg.x * s;
        const hipY = -s * 0.34;
        const footX = hipX + swing * s * 0.15;
        const footY = -lift;
        ctx.strokeStyle = pal.body;
        ctx.lineWidth = s * 0.15;
        ctx.beginPath();
        ctx.moveTo(hipX, hipY);
        ctx.lineTo(footX, footY - s * 0.05);
        ctx.stroke();
        ctx.fillStyle = pal.belly;
        ctx.beginPath();
        ctx.ellipse(footX + s * 0.03, footY - s * 0.035, s * 0.085, s * 0.05, 0, 0, Math.PI * 2);
        ctx.fill();
      }

      // Body.
      ctx.fillStyle = pal.body;
      ctx.strokeStyle = outline;
      ctx.lineWidth = Math.max(1.4, s * 0.035);
      ctx.beginPath();
      ctx.ellipse(0, -s * 0.50, s * 0.44, s * 0.31, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // Belly / tuxedo patch.
      ctx.fillStyle = pal.belly;
      ctx.beginPath();
      ctx.ellipse(s * 0.06, -s * 0.40, s * (pal.pattern === 'tuxedo' ? 0.30 : 0.26),
        s * 0.19, 0, 0, Math.PI * 2);
      ctx.fill();
      // Pattern.
      if (pal.pattern === 'stripes') {
        ctx.strokeStyle = pal.accent;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = s * 0.055;
        for (const sx of [-0.26, -0.10, 0.06]) {
          ctx.beginPath();
          ctx.moveTo(sx * s, -s * 0.78);
          ctx.quadraticCurveTo((sx + 0.03) * s, -s * 0.64, sx * s, -s * 0.52);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      } else if (pal.pattern === 'spots') {
        ctx.fillStyle = pal.accent;
        ctx.globalAlpha = 0.5;
        for (const [sx, sy, r] of [[-0.24, -0.62, 0.09], [-0.02, -0.72, 0.07], [0.16, -0.58, 0.06]]) {
          ctx.beginPath();
          ctx.arc(sx * s, sy * s, r * s, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      }

      // Flag for the parade leader.
      if (cat.flag) {
        const wave = Math.sin(elapsed / 180) * s * 0.05;
        ctx.strokeStyle = '#c0c0c8';
        ctx.lineWidth = s * 0.045;
        ctx.beginPath();
        ctx.moveTo(s * 0.30, -s * 0.30);
        ctx.lineTo(s * 0.36, -s * 1.42);
        ctx.stroke();
        ctx.fillStyle = '#ec4899';
        ctx.beginPath();
        ctx.moveTo(s * 0.36, -s * 1.42);
        ctx.quadraticCurveTo(s * 0.62, -s * 1.36 + wave, s * 0.78, -s * 1.28 + wave);
        ctx.quadraticCurveTo(s * 0.60, -s * 1.18 + wave, s * 0.36, -s * 1.14);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 ' + Math.round(s * 0.22) + 'px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('✦', s * 0.52, -s * 1.27 + wave * 0.6);
      }

      // Head.
      const hx = s * 0.38;
      const hy = -s * 0.76;
      const hr = s * 0.31;
      // Ears (behind head) with pink inners.
      for (const side of [-1, 1]) {
        const ex = hx + side * hr * 0.62;
        const ey = hy - hr * 0.72;
        const twitch = (elapsed + cat.seed * 7) % 5200 < 160 && side === 1 ? 0.06 : 0;
        ctx.fillStyle = pal.body;
        ctx.strokeStyle = outline;
        ctx.lineWidth = Math.max(1.4, s * 0.035);
        ctx.beginPath();
        ctx.moveTo(ex - hr * 0.34, ey + hr * 0.30);
        ctx.lineTo(ex + side * hr * (0.10 + twitch), ey - hr * 0.52);
        ctx.lineTo(ex + hr * 0.42, ey + hr * 0.26);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = pal.goth ? '#7e22ce' : '#f9a8d4';
        ctx.beginPath();
        ctx.moveTo(ex - hr * 0.16, ey + hr * 0.20);
        ctx.lineTo(ex + side * hr * 0.08, ey - hr * 0.28);
        ctx.lineTo(ex + hr * 0.24, ey + hr * 0.16);
        ctx.closePath();
        ctx.fill();
      }
      ctx.fillStyle = pal.body;
      ctx.strokeStyle = outline;
      ctx.beginPath();
      ctx.arc(hx, hy, hr, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // Muzzle patch.
      ctx.fillStyle = pal.belly;
      ctx.beginPath();
      ctx.ellipse(hx + hr * 0.12, hy + hr * 0.38, hr * 0.52, hr * 0.36, 0, 0, Math.PI * 2);
      ctx.fill();
      // Forehead stripes for tabbies.
      if (pal.pattern === 'stripes') {
        ctx.strokeStyle = pal.accent;
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = s * 0.04;
        for (const fx of [-0.14, 0, 0.14]) {
          ctx.beginPath();
          ctx.moveTo(hx + fx * s, hy - hr * 0.92);
          ctx.lineTo(hx + fx * s, hy - hr * 0.62);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }

      // Face.
      const eyeY = hy - hr * 0.08;
      for (const side of [-1, 1]) {
        const ex = hx + side * hr * 0.38;
        if (blink) {
          ctx.strokeStyle = '#3d2436';
          ctx.lineWidth = Math.max(1.6, s * 0.045);
          ctx.beginPath();
          ctx.arc(ex, eyeY - hr * 0.06, hr * 0.16, Math.PI * 0.15, Math.PI * 0.85);
          ctx.stroke();
        } else {
          ctx.fillStyle = '#2b1830';
          ctx.beginPath();
          ctx.ellipse(ex, eyeY, hr * 0.11, hr * 0.15, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(ex - hr * 0.035, eyeY - hr * 0.055, hr * 0.045, 0, Math.PI * 2);
          ctx.fill();
          if (pal.goth) { // eyeliner flicks, obviously
            ctx.strokeStyle = '#111827';
            ctx.lineWidth = Math.max(1.8, s * 0.05);
            ctx.beginPath();
            ctx.moveTo(ex + side * hr * 0.10, eyeY - hr * 0.10);
            ctx.lineTo(ex + side * hr * 0.30, eyeY - hr * 0.24);
            ctx.stroke();
          }
        }
        // Blush.
        ctx.fillStyle = pal.goth ? 'rgba(168,85,247,.55)' : 'rgba(244,114,182,.55)';
        ctx.beginPath();
        ctx.ellipse(hx + side * hr * 0.66, hy + hr * 0.34, hr * 0.20, hr * 0.11, 0, 0, Math.PI * 2);
        ctx.fill();
        // Whiskers.
        ctx.strokeStyle = pal.goth ? 'rgba(221,214,254,.85)' : 'rgba(61,36,54,.45)';
        ctx.lineWidth = Math.max(1, s * 0.022);
        for (const wy of [0.26, 0.40]) {
          ctx.beginPath();
          ctx.moveTo(hx + side * hr * 0.42, hy + hr * wy);
          ctx.lineTo(hx + side * hr * 1.02, hy + hr * (wy - 0.06));
          ctx.stroke();
        }
      }
      // Nose + ω mouth.
      ctx.fillStyle = pal.goth ? '#111827' : '#ec4899';
      ctx.beginPath();
      ctx.moveTo(hx - hr * 0.09, hy + hr * 0.24);
      ctx.lineTo(hx + hr * 0.09, hy + hr * 0.24);
      ctx.lineTo(hx, hy + hr * 0.38);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = '#3d2436';
      ctx.lineWidth = Math.max(1.4, s * 0.038);
      for (const side of [-1, 1]) {
        ctx.beginPath();
        ctx.arc(hx + side * hr * 0.13, hy + hr * 0.40, hr * 0.13,
          Math.PI * 0.1, Math.PI * 0.95);
        ctx.stroke();
      }

      // Collar + charm / bow.
      ctx.strokeStyle = pal.goth ? '#111827' : pal.accent;
      ctx.lineWidth = s * 0.07;
      ctx.beginPath();
      ctx.arc(hx - hr * 0.10, hy + hr * 0.62, hr * 0.72, Math.PI * 0.25, Math.PI * 0.85);
      ctx.stroke();
      const charmX = hx + hr * 0.28;
      const charmY = hy + hr * 1.22;
      if (pal.goth) {
        // Silver crescent moon for Lex's cat.
        ctx.fillStyle = '#e5e7eb';
        ctx.beginPath();
        ctx.arc(charmX, charmY, s * 0.085, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = pal.belly;
        ctx.beginPath();
        ctx.arc(charmX + s * 0.045, charmY - s * 0.03, s * 0.07, 0, Math.PI * 2);
        ctx.fill();
      } else if (pal.accessory === 'bell') {
        ctx.fillStyle = '#fbbf24';
        ctx.strokeStyle = '#d97706';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(charmX, charmY, s * 0.075, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else if (pal.accessory === 'star') {
        ctx.fillStyle = '#fde68a';
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        for (let i = 0; i < 10; i += 1) {
          const r = i % 2 === 0 ? s * 0.10 : s * 0.045;
          const a = -Math.PI / 2 + i * Math.PI / 5;
          const px = charmX + Math.cos(a) * r;
          const py = charmY + Math.sin(a) * r;
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
      if (pal.accessory === 'bow' || pal.accessory === 'goth-bow') {
        const bx = hx + hr * 0.62;
        const by = hy - hr * 0.88;
        const bw = s * (pal.goth ? 0.20 : 0.16);
        ctx.fillStyle = pal.goth ? '#111827' : pal.accent;
        ctx.strokeStyle = pal.goth ? '#6d28d9' : 'rgba(61,36,54,.35)';
        ctx.lineWidth = 1.4;
        for (const side of [-1, 1]) {
          ctx.beginPath();
          ctx.moveTo(bx, by);
          ctx.quadraticCurveTo(bx + side * bw, by - bw * 0.75, bx + side * bw * 1.05, by);
          ctx.quadraticCurveTo(bx + side * bw, by + bw * 0.75, bx, by);
          ctx.fill();
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(bx, by, bw * 0.34, 0, Math.PI * 2);
        ctx.fillStyle = pal.goth ? '#374151' : '#ffffff';
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    /* ---------------- shared confetti ---------------- */
    _confettiParticle(w, y, rain) {
      return {
        x: rand(0, w),
        y: isNum(y) ? y : rand(-30, -8),
        vx: rain ? rand(-14, 14) : rand(-130, 130),
        vy: rain ? rand(46, 110) : rand(-190, -60),
        size: rand(4, 8),
        color: pick(CONFETTI_COLORS),
        rot: rand(0, Math.PI * 2),
        vr: rand(-6, 6),
        shape: Math.random() < 0.3 ? 'circle' : 'rect',
        life: 0,
        maxLife: rain ? rand(2.4, 4) : rand(1.1, 1.9),
      };
    }

    _stepConfetti(ctx, particles, dt, floorY) {
      for (let i = particles.length - 1; i >= 0; i -= 1) {
        const p = particles[i];
        p.life += dt;
        p.vy += 240 * dt;              // gravity
        p.vx *= (1 - 0.9 * dt);        // drag
        p.x += p.vx * dt + Math.sin((p.life + p.rot) * 6) * 22 * dt;
        p.y += p.vy * dt;
        p.rot += p.vr * dt;
        if (p.life > p.maxLife || p.y > floorY + 16) {
          particles.splice(i, 1);
          continue;
        }
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.globalAlpha = clamp(1 - p.life / p.maxLife, 0, 1);
        ctx.fillStyle = p.color;
        if (p.shape === 'circle') {
          ctx.beginPath();
          ctx.arc(0, 0, p.size / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
        }
        ctx.restore();
      }
    }

    /* Small in-window confetti burst at viewport coords (x, y). */
    burstConfetti(x, y, count) {
      if (!this.running || !this.root || this.reducedMotion) return;
      if (!this.confettiCanvas) {
        const w = global.innerWidth || 340;
        const h = global.innerHeight || 544;
        const dpr = clamp(global.devicePixelRatio || 1, 1, 2);
        const canvas = document.createElement('canvas');
        canvas.className = 'gremlin-confetti-canvas';
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.dataset.dpr = String(dpr);
        this.root.appendChild(canvas);
        this.confettiCanvas = canvas;
      }
      const n = clamp(Math.round(count || 28), 4, 90);
      for (let i = 0; i < n; i += 1) {
        const p = this._confettiParticle(0, y, false);
        p.x = x + rand(-8, 8);
        p.y = y + rand(-6, 6);
        this.confettiParticles.push(p);
      }
      if (this.confettiRaf) return;
      let last = performance.now();
      const frame = (now) => {
        if (!this.running || !this.confettiCanvas) { this.confettiRaf = null; return; }
        const dt = clamp((now - last) / 1000, 0.001, 0.05);
        last = now;
        const canvas = this.confettiCanvas;
        const ctx = canvas.getContext('2d');
        const dpr = Number(canvas.dataset.dpr || 1);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
        this._stepConfetti(ctx, this.confettiParticles, dt, canvas.height / dpr);
        if (this.confettiParticles.length > 0) {
          this.confettiRaf = requestAnimationFrame(frame);
        } else {
          this.confettiRaf = null;
          if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
          this.confettiCanvas = null;
        }
      };
      this.confettiRaf = requestAnimationFrame(frame);
    }
  }

  const gremlin = new MochaGremlin();
  // Static helpers (pure; handy for the coordinator + tests).
  gremlin.isNormalAppWindow = isNormalAppWindow;
  gremlin.perchTarget = perchTarget;

  global.MochaGremlin = gremlin;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { MochaGremlin, gremlin, isNormalAppWindow, perchTarget };
  }
})(typeof window !== 'undefined' ? window : globalThis);
