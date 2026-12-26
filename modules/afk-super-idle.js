'use strict';
/* AFK super-idle for Mocha Desktop v5.3 (Electron main process, Windows).
 *
 * Default ON. When the user has had no keyboard/mouse input for a
 * configurable stretch (Electron powerMonitor.getSystemIdleTime(), default
 * 90 min; tray choices 30/60/90/120/off), Mocha does a sleepy stretch,
 * says a sleepy line, then hands off to the parent's fullscreen ambient
 * mode (existing scenes / random / day-night all stay the parent's job).
 * Any input while she is in that AFK ambient wakes her: ambient exits,
 * waking stretch + welcome-back line, then a cooldown so she cannot flap
 * straight back in.
 *
 * She never triggers while the parent reports busy (typing, prompt
 * pending, music dancing, game commentary session, fullscreen app/game —
 * the parent computes that in isBusy()), and never fights ambient that is
 * already open: if ambient is open she does nothing, and she only ever
 * wakes ambient she opened herself. Ambient's own sleep timer/dim is
 * untouched — this module only decides enter/exit.
 *
 * Parent integration:
 *   const { createAfkSuperIdle, AFK_CHOICES } = require('./modules/afk-super-idle');
 *   const afk = createAfkSuperIdle({
 *     getConfig,          // () => config; keys afkSuperIdleEnabled (default
 *                         // true), afkSuperIdleMinutes (default 90)
 *     setConfig,          // (partial) => persist, e.g. Object.assign+save
 *     powerMonitor,       // Electron powerMonitor
 *     enterAmbient,       // (reason) => open fullscreen ambient
 *     exitAmbient,        // (reason) => close it (idempotent)
 *     isAmbientOpen,      // () => bool
 *     isBusy,             // () => bool | { busy, reason }
 *     send,               // (channel, payload) to the pet renderer
 *     say,                // (text) speech-bubble quip
 *   });
 *   // Tray: AFK_CHOICES for the minutes submenu (0 = off),
 *   // afk.setMinutes(m) / afk.setEnabled(bool) / afk.status().
 *   // Ambient window mouse/key handlers: afk.notifyInput().
 *   // App quit: afk.stop().
 *
 * Creation starts polling (start() is idempotent if the parent calls it
 * too). Polling is every 15 s; the first check happens after one poll
 * interval, or immediately via pollNow(). Note the wake path: idle-time
 * polling alone can miss a brief input between polls (idle resets, then
 * climbs past wakeThresholdSec before the next poll), so notifyInput()
 * from the ambient window is the primary, instant wake — wire it up.
 *
 * Everything is defensive: missing/throwing powerMonitor makes the module
 * inert (status().unavailable === true) and no parent callback throwing
 * can crash the main process.
 */

const AFK_CHOICES = [30, 60, 90, 120, 0]; // minutes; 0 = off

const AFK_DEFAULTS = {
  enabled: true,
  minutes: 90,
  pollMs: 15000,
  transitionDelayMs: 2500,
  wakeThresholdSec: 5,
  cooldownMs: 10 * 60 * 1000,
};

const SLEEPY_QUIPS = [
  'You went quiet… ambient mode, I’ll keep the screen pretty 🌙',
  'No clicks, no keys… stretch, then I’m taking over the screen 🌙',
  'You’ve been gone a while. Ambient Mocha era begins ✨',
  'Quiet desk, sleepy Mocha. Fullscreen pretty mode, go 🌙',
  'AFK detected. I’ll keep the vibes warm till you’re back ☕️',
];

const WELCOME_QUIPS = [
  'Welcome back ☕️ stretch with me',
  'Oh, you’re back! Big stretch, then we ball ☕️',
  'There you are. Ambient nap over, floating Mocha returns ✨',
  'Welcome back — missed you a normal amount. Stretch first ☕️',
  'Input detected, gremlin restored. Hi ☕️',
];

function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }

function normalizeEnabled(cfg) {
  if (!cfg || cfg.afkSuperIdleEnabled === undefined || cfg.afkSuperIdleEnabled === null) {
    return AFK_DEFAULTS.enabled;
  }
  return !!cfg.afkSuperIdleEnabled;
}

function normalizeMinutes(cfg) {
  const raw = cfg ? cfg.afkSuperIdleMinutes : undefined;
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (!isFiniteNumber(n) || n < 0) return AFK_DEFAULTS.minutes;
  return n;
}

function createAfkSuperIdle(deps) {
  const opts = deps || {};
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({});
  const setConfig = typeof opts.setConfig === 'function' ? opts.setConfig : null;
  const powerMonitor = opts.powerMonitor || null;
  const enterAmbient = typeof opts.enterAmbient === 'function' ? opts.enterAmbient : null;
  const exitAmbient = typeof opts.exitAmbient === 'function' ? opts.exitAmbient : null;
  const isAmbientOpenFn = typeof opts.isAmbientOpen === 'function' ? opts.isAmbientOpen : () => false;
  const isBusyFn = typeof opts.isBusy === 'function' ? opts.isBusy : () => false;
  const send = typeof opts.send === 'function' ? opts.send : null;
  const say = typeof opts.say === 'function' ? opts.say : null;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const setIntervalFn = typeof opts.setIntervalFn === 'function' ? opts.setIntervalFn : setInterval;
  const clearIntervalFn = typeof opts.clearIntervalFn === 'function' ? opts.clearIntervalFn : clearInterval;
  const setTimeoutFn = typeof opts.setTimeoutFn === 'function' ? opts.setTimeoutFn : setTimeout;
  const clearTimeoutFn = typeof opts.clearTimeoutFn === 'function' ? opts.clearTimeoutFn : clearTimeout;

  const pollMs = isFiniteNumber(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : AFK_DEFAULTS.pollMs;
  const transitionDelayMs = isFiniteNumber(opts.transitionDelayMs) && opts.transitionDelayMs >= 0
    ? opts.transitionDelayMs : AFK_DEFAULTS.transitionDelayMs;
  const wakeThresholdSec = isFiniteNumber(opts.wakeThresholdSec) && opts.wakeThresholdSec >= 0
    ? opts.wakeThresholdSec : AFK_DEFAULTS.wakeThresholdSec;
  const cooldownMs = isFiniteNumber(opts.cooldownMs) && opts.cooldownMs >= 0
    ? opts.cooldownMs
    : (isFiniteNumber(opts.cooldownSec) && opts.cooldownSec >= 0
      ? opts.cooldownSec * 1000 : AFK_DEFAULTS.cooldownMs);

  // --- state -------------------------------------------------------------
  // armed | transitioning | ambient-afk | cooldown
  // ('unavailable' is reported via status when idle time cannot be read;
  // the underlying state machine simply never leaves armed/cooldown then.)
  let state = 'armed';
  let stopped = false;
  let pollTimer = null;
  let transitionTimer = null;
  let transitionEndsAt = null;
  let cooldownUntil = null;
  let openedAmbientAt = null;
  let lastIdleSec = null;
  let unavailable = false;
  let unavailableReason = null;
  let lastBusy = false;
  let lastBusyReason = null;
  let blockedReason = null;
  let sleepyIdx = 0;
  let welcomeIdx = 0;

  // --- config (local copy + pending-persist tracking) --------------------
  // The parent may persist via setConfig(partial), mutate config directly
  // (tray pattern elsewhere in main.js), or — worst case — setConfig may
  // not round-trip through getConfig at all. Local values win for a
  // setMinutes/setEnabled call until getConfig reflects them; a *different*
  // value appearing in getConfig is an external change and is adopted.
  let localEnabled = AFK_DEFAULTS.enabled;
  let localMinutes = AFK_DEFAULTS.minutes;
  let pendingEnabled = null; // { from, to }
  let pendingMinutes = null; // { from, to }

  function readRawConfig() {
    try {
      const cfg = getConfig();
      return { enabled: normalizeEnabled(cfg), minutes: normalizeMinutes(cfg) };
    } catch (_) {
      return null; // keep local values; never crash on config
    }
  }

  function resolvePending(pending, raw, local) {
    if (!pending) return { local: raw, pending: null };
    if (raw === pending.to) return { local: raw, pending: null }; // persisted
    if (raw === pending.from) return { local, pending }; // not (yet) persisted
    return { local: raw, pending: null }; // external change wins
  }

  function syncConfig() {
    const raw = readRawConfig();
    if (!raw) return;
    const e = resolvePending(pendingEnabled, raw.enabled, localEnabled);
    localEnabled = e.local; pendingEnabled = e.pending;
    const m = resolvePending(pendingMinutes, raw.minutes, localMinutes);
    localMinutes = m.local; pendingMinutes = m.pending;
  }

  function persist(partial) {
    if (!setConfig) return;
    try { setConfig(partial); } catch (_) { /* local value still applies */ }
  }

  // --- parent callback guards --------------------------------------------
  function safeSend(channel, payload) {
    if (!send) return;
    try { send(channel, payload); } catch (_) { /* renderer gone: fine */ }
  }
  function safeSay(text) {
    if (!say) return;
    try { say(text); } catch (_) { /* bubble gone: fine */ }
  }
  function busyNow() {
    try {
      const r = isBusyFn();
      if (r && typeof r === 'object') {
        return { busy: !!r.busy, reason: r.busy ? (r.reason || 'busy') : null };
      }
      return { busy: !!r, reason: r ? 'busy' : null };
    } catch (_) {
      // Unknown busy state: assume busy rather than hijack the screen
      // over a prompt/dance/game we failed to see.
      return { busy: true, reason: 'isBusy-error' };
    }
  }
  function ambientOpenNow() {
    try { return !!isAmbientOpenFn(); } catch (_) { return true; } // don't fight it
  }
  function readIdleSec() {
    if (!powerMonitor || typeof powerMonitor.getSystemIdleTime !== 'function') {
      unavailable = true;
      unavailableReason = 'powerMonitor-unavailable';
      lastIdleSec = null;
      return null;
    }
    try {
      const v = Number(powerMonitor.getSystemIdleTime());
      if (!Number.isFinite(v) || v < 0) throw new Error('bad idle time');
      unavailable = false;
      unavailableReason = null;
      lastIdleSec = v;
      return v;
    } catch (_) {
      unavailable = true;
      unavailableReason = 'getSystemIdleTime-error';
      lastIdleSec = null;
      return null;
    }
  }

  function nextSleepyQuip() {
    const q = SLEEPY_QUIPS[sleepyIdx % SLEEPY_QUIPS.length];
    sleepyIdx += 1;
    return q;
  }
  function nextWelcomeQuip() {
    const q = WELCOME_QUIPS[welcomeIdx % WELCOME_QUIPS.length];
    welcomeIdx += 1;
    return q;
  }
  function stretch() {
    safeSend('mocha:animate', { state: 'waking', manual: true });
  }
  function thresholdSec() { return localMinutes * 60; }
  function featureOff() { return !localEnabled || localMinutes <= 0; }

  // --- transitions ---------------------------------------------------------
  function clearTransitionTimer() {
    if (transitionTimer !== null) {
      try { clearTimeoutFn(transitionTimer); } catch (_) { /* noop */ }
      transitionTimer = null;
    }
    transitionEndsAt = null;
  }

  function abortTransition(reason) {
    clearTransitionTimer();
    if (state === 'transitioning') state = 'armed';
    blockedReason = reason || null;
  }

  function enterCooldown() {
    state = 'cooldown';
    cooldownUntil = nowFn() + cooldownMs;
    openedAmbientAt = null;
  }

  function beginTransition() {
    state = 'transitioning';
    blockedReason = null;
    stretch();
    safeSay(nextSleepyQuip());
    transitionEndsAt = nowFn() + transitionDelayMs;
    transitionTimer = setTimeoutFn(finishTransition, transitionDelayMs);
    if (transitionTimer && typeof transitionTimer.unref === 'function') transitionTimer.unref();
  }

  function finishTransition() {
    transitionTimer = null;
    transitionEndsAt = null;
    if (state !== 'transitioning') return;
    if (stopped) { state = 'armed'; return; }
    syncConfig();
    const idleSec = readIdleSec();
    // Re-check everything: the stretch bought the user a chance to come
    // back, and busy/ambient/manual changes during it abort the takeover.
    if (featureOff()) return abortTransition('disabled');
    if (idleSec === null) return abortTransition(unavailableReason || 'unavailable');
    if (idleSec < thresholdSec()) return abortTransition('input');
    const busy = busyNow();
    lastBusy = busy.busy; lastBusyReason = busy.reason;
    if (busy.busy) return abortTransition(busy.reason);
    if (ambientOpenNow()) return abortTransition('ambient-open');
    if (!enterAmbient) return abortTransition('enterAmbient-unavailable');

    state = 'ambient-afk';
    openedAmbientAt = nowFn();
    blockedReason = null;
    let result;
    try {
      result = enterAmbient('afk-super-idle');
    } catch (_) {
      enterCooldown(); // don't retry-spam the stretch every poll
      blockedReason = 'enterAmbient-error';
      return;
    }
    if (result === false) {
      enterCooldown();
      blockedReason = 'enterAmbient-declined';
      return;
    }
    if (result && typeof result.then === 'function') {
      const openedAt = openedAmbientAt;
      result.then((v) => {
        if (v === false && state === 'ambient-afk' && openedAmbientAt === openedAt) {
          enterCooldown();
          blockedReason = 'enterAmbient-declined';
        }
      }, () => {
        if (state === 'ambient-afk' && openedAmbientAt === openedAt) {
          enterCooldown();
          blockedReason = 'enterAmbient-error';
        }
      });
    }
  }

  function wake(reason) {
    if (state !== 'ambient-afk') return false;
    // Cooldown first so a re-entrant notifyInput from the exit path
    // cannot double-wake.
    enterCooldown();
    blockedReason = null;
    if (exitAmbient) {
      try { exitAmbient(reason || 'afk-wake'); } catch (_) { /* parent exit is idempotent */ }
    }
    stretch();
    safeSay(nextWelcomeQuip());
    return true;
  }

  // Feature turned off (tray toggle, minutes=0, or direct config edit)
  // while we hold ambient open or are mid-stretch: hand the screen back
  // quietly (no welcome-back performance for a settings change), then
  // cooldown so re-enabling cannot instantly re-trigger on stale idle.
  function applyDisabled() {
    if (state === 'transitioning') {
      abortTransition('disabled');
    } else if (state === 'ambient-afk') {
      enterCooldown();
      blockedReason = 'disabled';
      if (exitAmbient) {
        try { exitAmbient('afk-disabled'); } catch (_) { /* noop */ }
      }
    }
  }

  // --- polling -------------------------------------------------------------
  function poll() {
    if (stopped) return status();
    syncConfig();
    const idleSec = readIdleSec();

    if (featureOff()) {
      applyDisabled();
      return status();
    }
    if (state === 'cooldown') {
      if (cooldownUntil !== null && nowFn() < cooldownUntil) return status();
      state = 'armed';
      cooldownUntil = null;
      // fall through: idle may legitimately still be past threshold
    }
    if (state === 'transitioning') {
      // Abort early instead of waiting out the stretch.
      if (idleSec !== null && idleSec < thresholdSec()) abortTransition('input');
      else {
        const busy = busyNow();
        lastBusy = busy.busy; lastBusyReason = busy.reason;
        if (busy.busy) abortTransition(busy.reason);
        else if (ambientOpenNow()) abortTransition('ambient-open');
      }
      return status();
    }
    if (state === 'ambient-afk') {
      // Only wake ambient we opened, and only on input. Busy/ambient
      // state here is the parent's business (sleep timer/dim included).
      if (idleSec !== null && idleSec < wakeThresholdSec) wake('afk-wake');
      return status();
    }
    // armed
    if (idleSec === null) { blockedReason = unavailableReason; return status(); }
    if (idleSec < thresholdSec()) { blockedReason = null; return status(); }
    const busy = busyNow();
    lastBusy = busy.busy; lastBusyReason = busy.reason;
    if (busy.busy) { blockedReason = busy.reason; return status(); }
    if (ambientOpenNow()) { blockedReason = 'ambient-open'; return status(); }
    beginTransition();
    return status();
  }

  // --- public API ------------------------------------------------------------
  function status() {
    syncConfig();
    const idleSec = readIdleSec();
    let nextTriggerInSec = null;
    if (!featureOff() && !unavailable && idleSec !== null) {
      if (state === 'transitioning') {
        nextTriggerInSec = transitionEndsAt === null
          ? 0 : Math.max(0, Math.ceil((transitionEndsAt - nowFn()) / 1000));
      } else if (state === 'cooldown') {
        const cooldownLeft = cooldownUntil === null
          ? 0 : Math.max(0, Math.ceil((cooldownUntil - nowFn()) / 1000));
        nextTriggerInSec = Math.max(cooldownLeft, Math.max(0, thresholdSec() - idleSec));
      } else if (state === 'armed') {
        nextTriggerInSec = Math.max(0, thresholdSec() - idleSec);
      }
      // ambient-afk: already there, no next trigger
    }
    return {
      enabled: localEnabled,
      minutes: localMinutes,
      state: unavailable && state === 'armed' ? 'unavailable' : state,
      idleSec,
      nextTriggerInSec,
      unavailable,
      available: !unavailable,
      unavailableReason,
      busy: lastBusy,
      busyReason: lastBusyReason,
      blockedReason,
      cooldownUntil: state === 'cooldown' ? cooldownUntil : null,
      openedAmbientAt: state === 'ambient-afk' ? openedAmbientAt : null,
      pollMs,
      wakeThresholdSec,
    };
  }

  function setMinutes(m) {
    const n = typeof m === 'string' && m.trim() !== '' ? Number(m) : m;
    if (!isFiniteNumber(n) || n < 0) return status(); // ignore garbage, keep current
    syncConfig();
    const raw = readRawConfig();
    pendingMinutes = raw && raw.minutes !== n ? { from: raw.minutes, to: n } : null;
    localMinutes = n;
    persist({ afkSuperIdleMinutes: n });
    syncConfig();
    if (featureOff()) applyDisabled();
    else if (state === 'cooldown') { state = 'armed'; cooldownUntil = null; }
    return status();
  }

  function setEnabled(b) {
    const enabled = !!b;
    syncConfig();
    const raw = readRawConfig();
    pendingEnabled = raw && raw.enabled !== enabled ? { from: raw.enabled, to: enabled } : null;
    localEnabled = enabled;
    persist({ afkSuperIdleEnabled: enabled });
    syncConfig();
    if (featureOff()) applyDisabled();
    else if (state === 'cooldown') { state = 'armed'; cooldownUntil = null; }
    return status();
  }

  // Input seen by the parent (ambient-window mouse/key, pet interaction).
  // Wakes AFK ambient instantly; aborts a mid-stretch transition; does
  // nothing to manually-opened ambient or while armed/cooldown.
  function notifyInput() {
    if (state === 'ambient-afk') return wake('afk-wake');
    if (state === 'transitioning') { abortTransition('input'); return true; }
    return false;
  }

  function start() {
    if (pollTimer !== null) { stopped = false; return status(); }
    stopped = false;
    pollTimer = setIntervalFn(poll, pollMs);
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref();
    return status();
  }

  function stop() {
    stopped = true;
    if (pollTimer !== null) {
      try { clearIntervalFn(pollTimer); } catch (_) { /* noop */ }
      pollTimer = null;
    }
    // A pending stretch must not fire after stop. Ambient we opened is
    // left to the parent (app quit closes windows anyway); state is kept
    // so a later start() resumes wake detection.
    if (state === 'transitioning') abortTransition('stopped');
    else clearTransitionTimer();
    return status();
  }

  // Initial config + availability probe (read-only; no trigger evaluation
  // until the first poll, so launch never instantly hijacks the screen).
  syncConfig();
  readIdleSec();
  start();

  return {
    start,
    stop,
    dispose: stop,
    status,
    getStatus: status,
    setMinutes,
    setEnabled,
    toggleEnabled: () => setEnabled(!localEnabled),
    notifyInput,
    pollNow: poll,
    checkNow: poll,
    tick: poll,
  };
}

module.exports = {
  createAfkSuperIdle,
  AFK_CHOICES,
  AFK_DEFAULTS,
  SLEEPY_QUIPS,
  WELCOME_QUIPS,
};
