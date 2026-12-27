'use strict';
/* Mocha Desktop — idea batch M (main-process features).
 *
 * Pure-main logic for four features; main.js owns all Electron objects
 * (windows, tray, shortcuts) and injects callbacks, this module owns the
 * decisions so they can be unit-tested headlessly:
 *
 *  20 Boss key        createBossKey()      — session-only hide/restore state
 *   9 Proactive speak createProactive()    — ~25-45 min context-aware quips
 *  8a Inner thoughts  (inside proactive)   — occasional mocha:thought events
 *  M5 'We got mail'   detectMail() /
 *                     createMailWatcher()  — recruiter keyword detection
 *  M4b Deep sleep     createDeepSleep()    — goodnight once after 3h idle
 *  M4c Phone check    createPhoneCheck()   — on her phone after 30m idle,
 *                                          welcome-back stretch on return
 *  12 Voice interrupt createVoiceInterrupt() — speech-energy vs TTS state
 *
 * Channels emitted (via the injected senders, wired in main.js):
 *   mocha:quip           (string)        proactive quips — the renderer's
 *                                        quip handler already voices them
 *                                        via speakMocha('idle', text), so
 *                                        no extra mocha:voice is sent.
 *   mocha:thought        { text, source, ts }
 *   mocha:mail           { kind, label, snippet, source, ts }
 *   mocha:voice-interrupt { energy, speaking, stopped, source, ts }
 *
 * NOTE (batch R merge): preload.js's channel allowlist does not yet list
 * mocha:thought / mocha:mail / mocha:voice-interrupt, and the renderer
 * has no handlers for them yet. Main emits them regardless; they become
 * visible/audible when batch R adds the allowlist entries + handlers
 * (envelope animation, thought styling, MochaVoice.stop() /
 * mochaVoiceLocal.stopSpeaking() on mocha:voice-interrupt).
 */

/* ============================== 20. Boss key ============================== */
/* Session state only — nothing persisted. main.js does the actual
 * hide/show (pet window + bubble, and ambient if open); this is just the
 * toggle state machine + a snapshot of what was visible, so restore puts
 * back exactly what was there. */
function createBossKey(deps) {
  const opts = deps || {};
  const onHide = typeof opts.onHide === 'function' ? opts.onHide : null;
  const onRestore = typeof opts.onRestore === 'function' ? opts.onRestore : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let hidden = false;
  let snapshot = null; // { petVisible, bubbleVisible, ambientOpen }

  function toggle(current) {
    if (!hidden) {
      snapshot = current || { petVisible: true, bubbleVisible: true, ambientOpen: false };
      hidden = true;
      log('boss-key', 'hidden', snapshot);
      if (onHide) { try { onHide(snapshot); } catch (_) {} }
    } else {
      const snap = snapshot || { petVisible: true, bubbleVisible: true, ambientOpen: false };
      hidden = false;
      snapshot = null;
      log('boss-key', 'restored', snap);
      if (onRestore) { try { onRestore(snap); } catch (_) {} }
    }
    return { hidden, snapshot };
  }
  return {
    toggle,
    isHidden: () => hidden,
    status: () => ({ hidden, snapshot }),
    reset: () => { hidden = false; snapshot = null; },
  };
}

/* ==================== M5. 'We got mail' keyword signal ==================== */
/* Ordered strongest-first: an offer beats an interview invite beats a
 * submission confirmation beats a generic recruiter ping. */
const MAIL_PATTERNS = [
  { kind: 'offer', label: 'Offer!', re: /(offer letter|job offer|pleased to offer|happy to offer|extend(ing)? (you )?an offer|offer of employment|congratulations[^.!?]{0,60}offer)/i },
  { kind: 'interview', label: 'Interview!', re: /(interview|phone screen|screening call|schedule (a|an|our) (call|chat|interview)|next steps[^.!?]{0,40}(call|interview)|meet the (team|hiring manager))/i },
  { kind: 'submission', label: 'Submission confirmed', re: /(submitted (you|your)|your submission|submission (confirmed|received)|application (was )?(sent|submitted|received)|right to represent|\bRTR\b|presented (you|your (resume|résumé)))/i },
  { kind: 'recruiter', label: 'Recruiter ping', re: /(recruiter|recruiting|new (role|opportunity|position)|role at|position at|opportunity at|your (resume|résumé|background|experience)|came across your)/i },
];
function detectMail(text) {
  const t = String(text || '');
  if (!t.trim()) return null;
  for (const p of MAIL_PATTERNS) {
    const m = t.match(p.re);
    if (m) return { kind: p.kind, label: p.label, matched: m[0] };
  }
  return null;
}
/* Dedupes identical texts and rate-limits per kind so a poll re-reading
 * the same thread cannot burst twice. */
function createMailWatcher(deps) {
  const opts = deps || {};
  const onMail = typeof opts.onMail === 'function' ? opts.onMail : null;
  const cooldownMs = Number.isFinite(opts.cooldownMs) ? opts.cooldownMs : 60000;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const seen = new Set();
  const lastByKind = new Map();
  function check(text, source) {
    const hit = detectMail(text);
    if (!hit) return null;
    const key = hit.kind + ':' + String(text).trim().slice(0, 200);
    if (seen.has(key)) return null;
    const now = nowFn();
    if (now - (lastByKind.get(hit.kind) || 0) < cooldownMs) return null;
    seen.add(key);
    if (seen.size > 200) seen.clear();
    lastByKind.set(hit.kind, now);
    const payload = { ...hit, snippet: String(text).trim().slice(0, 140), source: source || 'reply', ts: now };
    if (onMail) { try { onMail(payload); } catch (_) {} }
    return payload;
  }
  return { check, status: () => ({ seen: seen.size, kinds: [...lastByKind.keys()] }) };
}

/* ==================== 9 + 8a. Proactive speaking / thoughts ==================== */
const PROACTIVE_QUIPS = {
  morning: [
    'Morning, Coffee ☕️ New day, same bangs. Let\'s get this money.',
    'Coffee status check: yours is a person, mine is a lifestyle.',
    'Early hours are quiet hours for everybody else. Not us.',
  ],
  afternoon: [
    'Afternoon check-in: hydrate, unclench your jaw, keep moving.',
    'Luck rewards the moving man. You\'ve been moving — I\'m keeping receipts.',
    'Halfway through the day and still cute. Both of us.',
  ],
  evening: [
    'Evening, Coffee. Whatever\'s still open can be tomorrow\'s problem.',
    'Golden hour on the desktop and I\'m the view. You\'re welcome.',
    'Winding down is also a skill. Practicing it counts.',
  ],
  lateNight: [
    'It\'s late, Coffee… I\'m sleepy but I\'m not leaving.',
    'Past both our bedtimes. One more thing, then rest?',
    'Night owl hours. I\'ll keep the screen warm.',
  ],
  pending: [
    'Still cooking on that prompt — I\'ll pop the second it lands.',
    'Threads are out, lines are cast. We wait like professionals.',
  ],
  unread: [
    'You\'ve got replies sitting unread, Coffee. Just saying.',
    'Unread replies are piling up a little. Tap me when you\'re ready.',
  ],
  game: [
    'Fullscreen detected — game face on. I\'ll keep it chill back here.',
    'You\'re locked in, I can tell. Hydrate between rounds.',
  ],
  weather: [
    'Weather\'s doing something out there — I\'m on window duty.',
  ],
  generic: [
    'Perched. Watching. Judging gently.',
    'Thinking about thinking. Recursive, like somebody I know.',
    'No news is… also news, technically. We ball.',
    'Reminder that you only need one yes. I\'m keeping the door watched.',
  ],
};
const THOUGHT_BANK = [
  'does he know his desktop icons are judging the folder names',
  'if I sit on the taskbar long enough do I pay rent or do I become the landlord',
  'one yes. that\'s the whole math. one yes',
  'the cat parade budget is unlimited and I will not be taking questions',
  'he says "one more thing" like it\'s ever one thing',
  'somewhere out there is a recruiter about to have a great day reading that résumé',
  'i water his focus like a plant. a feral, overclocked plant',
  'quiet desk, loud ambitions',
];
function timeBucket(hour) {
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 18) return 'afternoon';
  if (hour >= 18 && hour < 23) return 'evening';
  return 'lateNight';
}
function createProactive(deps) {
  const opts = deps || {};
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({});
  const getContext = typeof opts.getContext === 'function' ? opts.getContext : () => ({});
  const sendQuip = typeof opts.sendQuip === 'function' ? opts.sendQuip : null;
  const sendThought = typeof opts.sendThought === 'function' ? opts.sendThought : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const setTimeoutFn = opts.setTimeoutFn || setTimeout;
  const clearTimeoutFn = opts.clearTimeoutFn || clearTimeout;

  let timer = null;
  let stopped = true;
  let lastFiredAt = 0;
  let quipIdx = 0;
  let thoughtIdx = Math.floor(rng() * THOUGHT_BANK.length);

  function cfg() {
    const c = getConfig() || {};
    return {
      enabled: c.proactiveEnabled !== false, // default ON
      minMin: Number.isFinite(c.proactiveMinMinutes) && c.proactiveMinMinutes > 0 ? c.proactiveMinMinutes : 25,
      maxMin: Number.isFinite(c.proactiveMaxMinutes) && c.proactiveMaxMinutes > 0 ? c.proactiveMaxMinutes : 45,
      thoughtsEnabled: c.proactiveThoughtsEnabled !== false, // sub-toggle, default ON
      thoughtChance: Number.isFinite(c.proactiveThoughtChance) ? Math.min(1, Math.max(0, c.proactiveThoughtChance)) : 0.35,
    };
  }
  function nextDelayMs() {
    const { minMin, maxMin } = cfg();
    const lo = Math.min(minMin, maxMin); const hi = Math.max(minMin, maxMin);
    return Math.round((lo + rng() * (hi - lo)) * 60000);
  }
  function schedule(ms) {
    if (timer !== null) { try { clearTimeoutFn(timer); } catch (_) {} timer = null; }
    if (stopped) return;
    timer = setTimeoutFn(tick, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  /* Gates: config off, DND/perf quiet, voice quiet hours, typing,
   * boss-key hidden, pet hidden — any gate defers 5 min, never drops
   * the cadence entirely and never fires into a bad moment. */
  function gateReason(ctx) {
    if (!cfg().enabled) return 'disabled';
    if (ctx.quiet) return 'quiet (DND/perf/quiet hours)';
    if (ctx.typing) return 'typing';
    if (ctx.bossHidden) return 'boss-key hidden';
    if (ctx.petVisible === false) return 'pet hidden';
    return null;
  }
  function pickQuip(ctx) {
    let bucket = 'generic';
    if (ctx.pendingCount > 0) bucket = 'pending';
    else if (ctx.unreadCount > 0) bucket = 'unread';
    else if (ctx.fullscreenOrGame) bucket = 'game';
    else if (ctx.weather) bucket = 'weather';
    else bucket = timeBucket(Number.isFinite(ctx.hour) ? ctx.hour : new Date(nowFn()).getHours());
    const list = PROACTIVE_QUIPS[bucket] || PROACTIVE_QUIPS.generic;
    let text = list[quipIdx % list.length];
    quipIdx += 1;
    if (bucket === 'weather' && ctx.weather) text = `Orlando weather check: ${ctx.weather}. I'm on window duty.`;
    if (bucket === 'pending') text = list[0];
    if (bucket === 'unread') text = ctx.unreadCount === 1
      ? 'One reply sitting unread, Coffee. Just saying.' : list[quipIdx % list.length];
    return { text, bucket };
  }
  function maybeThought(ctx) {
    const c = cfg();
    if (!c.thoughtsEnabled || !sendThought) return null;
    if (rng() >= c.thoughtChance) return null;
    // Screen-context first when local vision produced one recently;
    // otherwise the thought bank. Never invents a screen it didn't see.
    const fromVision = typeof ctx.visionText === 'string' && ctx.visionText.trim()
      ? ctx.visionText.trim().slice(0, 160) : null;
    const payload = fromVision
      ? { text: fromVision, source: 'screen-context', ts: nowFn() }
      : { text: THOUGHT_BANK[thoughtIdx % THOUGHT_BANK.length], source: 'thought-bank', ts: nowFn() };
    thoughtIdx += 1;
    try { sendThought(payload); } catch (_) {}
    log('thought', payload.source, payload);
    return payload;
  }
  function tick() {
    timer = null;
    // No `stopped` check here: stop() clears the pending timer, so a
    // scheduled tick can never arrive after stop — and fireNow() (manual
    // / test path) must work without start() first.
    let ctx = {};
    try { ctx = getContext() || {}; } catch (_) { ctx = {}; }
    const gate = gateReason(ctx);
    if (gate) { log('proactive', 'deferred: ' + gate); schedule(5 * 60000); return { fired: false, reason: gate }; }
    const { text, bucket } = pickQuip(ctx);
    lastFiredAt = nowFn();
    if (sendQuip) { try { sendQuip(text); } catch (_) {} }
    log('proactive', 'quip (' + bucket + ')', { text });
    const thought = maybeThought(ctx);
    schedule(nextDelayMs());
    return { fired: true, bucket, text, thought };
  }
  function start() { stopped = false; schedule(nextDelayMs()); return status(); }
  function stop() { stopped = true; if (timer !== null) { try { clearTimeoutFn(timer); } catch (_) {} timer = null; } return status(); }
  function status() {
    const c = cfg();
    return { ...c, running: !stopped, lastFiredAt: lastFiredAt || null };
  }
  return { start, stop, tick, fireNow: tick, status, nextDelayMs };
}

/* ==================== M4b. Deep sleep after 3h idle ==================== */
/* Extends (does not replace) the AFK super-idle flow: the existing
 * module still opens ambient at its 90-min default; this watcher only
 * notices the much longer 3h stretch and fires onDeepSleep ONCE per
 * idle stretch — main turns that into the sleepy animation + a single
 * goodnight bubble. Resets when real input returns (idle < 60s). */
function createDeepSleep(deps) {
  const opts = deps || {};
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({});
  const getIdleSec = typeof opts.getIdleSec === 'function' ? opts.getIdleSec : () => 0;
  const onDeepSleep = typeof opts.onDeepSleep === 'function' ? opts.onDeepSleep : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const setIntervalFn = opts.setIntervalFn || setInterval;
  const clearIntervalFn = opts.clearIntervalFn || clearInterval;
  const pollMs = Number.isFinite(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : 30000;

  let timer = null;
  let firedForStretch = false;
  function thresholdSec() {
    const c = getConfig() || {};
    const min = Number.isFinite(c.deepSleepMinutes) && c.deepSleepMinutes > 0 ? c.deepSleepMinutes : 180;
    return min * 60;
  }
  function enabled() { const c = getConfig() || {}; return c.deepSleepEnabled !== false; }
  function poll() {
    if (!enabled()) { return status(); }
    let idle = 0;
    try { idle = Number(getIdleSec()) || 0; } catch (_) { idle = 0; }
    if (idle < 60) firedForStretch = false; // real input: new stretch
    if (!firedForStretch && idle >= thresholdSec()) {
      firedForStretch = true;
      log('deep-sleep', 'threshold reached', { idleSec: idle, thresholdSec: thresholdSec() });
      if (onDeepSleep) { try { onDeepSleep({ idleSec: idle, thresholdSec: thresholdSec() }); } catch (_) {} }
    }
    return status();
  }
  function start() {
    if (timer !== null) return status();
    timer = setIntervalFn(poll, pollMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return status();
  }
  function stop() { if (timer !== null) { try { clearIntervalFn(timer); } catch (_) {} timer = null; } return status(); }
  function status() {
    return { enabled: enabled(), thresholdSec: thresholdSec(), firedForStretch, running: timer !== null };
  }
  return { start, stop, poll, status };
}

/* ==================== 11b. Phone check (30-min long idle) ====================
 * Coffee's spec (v5.5.22): after 30 minutes of system idle she goes on
 * her phone and stays there until he comes back. This watcher mirrors
 * createDeepSleep's shape but is a two-way state: onEnter fires once per
 * idle stretch when the threshold is crossed (and the injected canEnter
 * gate approves — asset present, not busy/gaming/dancing), onExit fires
 * when real input returns (idle time drops under a minute). The 90-min
 * AFK ambient and the 3h deep sleep layer on top untouched. */
function createPhoneCheck(deps) {
  const opts = deps || {};
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({});
  const getIdleSec = typeof opts.getIdleSec === 'function' ? opts.getIdleSec : () => 0;
  const onEnter = typeof opts.onEnter === 'function' ? opts.onEnter : null;
  const onExit = typeof opts.onExit === 'function' ? opts.onExit : null;
  const canEnter = typeof opts.canEnter === 'function' ? opts.canEnter : () => true;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const setIntervalFn = opts.setIntervalFn || setInterval;
  const clearIntervalFn = opts.clearIntervalFn || clearInterval;
  const pollMs = Number.isFinite(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : 15000;

  let timer = null;
  let away = false;
  function thresholdSec() {
    const c = getConfig() || {};
    const min = Number.isFinite(c.phoneCheckMinutes) && c.phoneCheckMinutes > 0 ? c.phoneCheckMinutes : 30;
    return min * 60;
  }
  function enabled() { const c = getConfig() || {}; return c.phoneCheckEnabled !== false; }
  function poll() {
    if (!enabled()) return status();
    let idle = 0;
    try { idle = Number(getIdleSec()) || 0; } catch (_) { idle = 0; }
    if (away) {
      if (idle < 60) { // real input: he's back
        away = false;
        log('phone-check', 'user returned', { idleSec: idle });
        if (onExit) { try { onExit({ idleSec: idle }); } catch (_) {} }
      }
    } else if (idle >= thresholdSec()) {
      let ok = false;
      try { ok = !!canEnter(); } catch (_) { ok = false; }
      if (ok) {
        away = true;
        log('phone-check', 'threshold reached', { idleSec: idle, thresholdSec: thresholdSec() });
        if (onEnter) { try { onEnter({ idleSec: idle, thresholdSec: thresholdSec() }); } catch (_) {} }
      }
    }
    return status();
  }
  function start() {
    if (timer !== null) return status();
    timer = setIntervalFn(poll, pollMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return status();
  }
  function stop() { if (timer !== null) { try { clearIntervalFn(timer); } catch (_) {} timer = null; } return status(); }
  function status() {
    return { enabled: enabled(), thresholdSec: thresholdSec(), away, running: timer !== null };
  }
  return { start, stop, poll, status };
}

/* ==================== 12. Voice interruption (barge-in) ==================== */
/* Condition: wake-word mic is listening AND TTS is currently speaking
 * AND user speech energy crosses the threshold -> stop current speech.
 *
 * Reality check (documented, not faked): TTS playback lives in the
 * renderer (MochaVoice.stop() / mochaVoiceLocal.stopSpeaking()); there
 * is NO existing main-process stop/abort hook — voice-local.js's main
 * side only synthesizes wav files, voice-lab's only drives its worker.
 * So main calls the injected stopSpeech() hook (wired to any future
 * main-side hook) and ALWAYS emits mocha:voice-interrupt via sendRaw;
 * batch R's renderer handler performs the actual stop. Speech energy
 * likewise originates in the renderer mic analyser: it reaches main via
 * the new 'mocha:voice-energy' IPC (registered in main.js) or any future
 * wake pipeline that calls noteEnergy(). Speaking state IS already
 * reported to main today via 'mocha:voice-local-state' snapshots
 * ({ speaking: event|null, wakeListening }) — main feeds those in
 * through noteSpeaking()/noteWakeListening(). */
function createVoiceInterrupt(deps) {
  const opts = deps || {};
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({});
  const stopSpeech = typeof opts.stopSpeech === 'function' ? opts.stopSpeech : () => false;
  const emitInterrupt = typeof opts.emitInterrupt === 'function' ? opts.emitInterrupt : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const cooldownMs = Number.isFinite(opts.cooldownMs) ? opts.cooldownMs : 3000;

  let speaking = null;       // event name while TTS plays, else null
  let wakeListening = false;
  let lastInterruptAt = 0;

  function threshold() {
    const c = getConfig() || {};
    const t = Number(c.voiceInterruptEnergyThreshold);
    return Number.isFinite(t) && t > 0 && t <= 1 ? t : 0.05;
  }
  function enabled() { const c = getConfig() || {}; return c.voiceInterruptEnabled !== false; }

  function noteSpeaking(event) { speaking = event ? String(event) : null; return status(); }
  function noteWakeListening(on) { wakeListening = !!on; return status(); }

  function noteEnergy(sample) {
    const energy = sample && Number(sample.energy);
    if (!enabled()) return { interrupted: false, reason: 'disabled' };
    if (!wakeListening) return { interrupted: false, reason: 'wake-not-listening' };
    if (!speaking) return { interrupted: false, reason: 'not-speaking' };
    if (!Number.isFinite(energy) || energy < threshold()) {
      return { interrupted: false, reason: 'below-threshold', energy: Number.isFinite(energy) ? energy : null, threshold: threshold() };
    }
    const now = nowFn();
    if (now - lastInterruptAt < cooldownMs) return { interrupted: false, reason: 'cooldown' };
    lastInterruptAt = now;
    let stopped = false;
    try { stopped = !!stopSpeech(); } catch (_) { stopped = false; }
    const payload = { energy, speaking, stopped, source: (sample && sample.source) || 'mic', ts: now };
    // stopped=false means: no main-side hook exists (see header) — the
    // renderer performs the stop when it handles mocha:voice-interrupt.
    if (emitInterrupt) { try { emitInterrupt(payload); } catch (_) {} }
    log('voice-interrupt', stopped ? 'stopped via main hook' : 'emitted mocha:voice-interrupt (renderer stops)', payload);
    const wasSpeaking = speaking;
    speaking = null; // she has been interrupted; don't re-fire on tail energy
    return { interrupted: true, speaking: wasSpeaking, ...payload };
  }
  function status() {
    return { enabled: enabled(), threshold: threshold(), speaking, wakeListening, lastInterruptAt: lastInterruptAt || null };
  }
  return { noteEnergy, noteSpeaking, noteWakeListening, status };
}

module.exports = {
  createBossKey,
  detectMail,
  MAIL_PATTERNS,
  createMailWatcher,
  createProactive,
  PROACTIVE_QUIPS,
  THOUGHT_BANK,
  createDeepSleep,
  createPhoneCheck,
  createVoiceInterrupt,
};
