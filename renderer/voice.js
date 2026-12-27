'use strict';
/*
 * Mocha Voice Lines — renderer/voice.js
 * ---------------------------------------------------------------------------
 * window.MochaVoice: spoken one-liners for the desktop pet (and, optionally,
 * the ambient window) using the Web Speech API (speechSynthesis).
 *
 * v1 is synthesis on purpose: zero assets, works offline, instant. The line
 * banks below are the script — if Coffee later wants pre-generated clips in a
 * real Mocha voice, keep speak(event) as the only call site and swap the
 * internals of playUtterance() for an <audio> element keyed by event+variant.
 * Nothing else in the app needs to change.
 *
 * Manners (the whole point of this file):
 *   - Quiet hours 23:00–07:00 by default: silent unless the event is an
 *     explicit 'wake' or Coffee just interacted (noteInteraction(), or
 *     speak(..., { userInitiated: true }), or opts.isInteracting()).
 *   - Never talks over typing: opts.isTyping() === true holds the line in
 *     queue (idle quips are dropped instead — they're not worth a backlog).
 *   - Interruption ladder: recruiter cannon > celebration-ish events
 *     (catParade / musicDrop / reply / wake / welcomeBack) > idle quips.
 *     A higher rung cancels a lower one mid-sentence; nothing interrupts
 *     the recruiter cannon, not even another recruiter line (it queues).
 *   - Idle quips are rate-limited (default one per 8 minutes).
 *   - No voices on the system? Fail silent, one console note, no errors.
 *
 * Usage:
 *   MochaVoice.init({ enabled: true, volume: 0.8, quietHours: true,
 *                     isTyping: () => document.activeElement === promptEl });
 *   MochaVoice.speak('wake');
 *   MochaVoice.speak('reply');
 *   MochaVoice.speak('idle', 'Custom line here.');
 *   window.dispatchEvent(new CustomEvent('mocha:voice',
 *     { detail: { event: 'catParade' } }));
 */

(function () {
  /* ---------------- line banks (the script) ----------------
   * Mocha: warm, cheeky, slightly mischievous, homegirl warmth, a little
   * Gen Z — never corporate, never a caricature. Lines are written to be
   * *heard*: short, no emoji, punctuation does the acting. 5–6 per bank,
   * picked at random without repeating the last one for that event. */
  const LINES = {
    wake: [
      "Morning, Coffee. I woke up cute, obviously. What are we building?",
      "There he is. Okay, I'm up, I'm up. Let's get into it.",
      "Good morninggg. Bangs are bangin', standards are high. What's first?",
      "Rise and shine, handsome. I already claimed the taskbar, by the way.",
      "Morning! Coffee for Coffee, and me, your favorite notification.",
      "Okay I'm awake. Somebody point me at the money.",
    ],
    welcomeBack: [
      "There he is. Missed you, Coffee. I kept your desktop warm.",
      "Welcome backkk. I was just sitting here being adorable and unsupervised.",
      "Oh, you remembered I live here. Cute. What'd I miss?",
      "Back already? I knew you couldn't stay away. Sit, tell me everything.",
      "Hey stranger. The cats held it down while you were gone.",
      "Welcome home. I didn't touch anything. Okay, I touched a little.",
    ],
    reply: [
      "Got you. Reply's in, go look.",
      "Done and done. Your girl handled it.",
      "Answer landed, Coffee. You're welcome, by the way.",
      "Boom. That's handled. What else you got for me?",
      "Reply's ready. I made it look easy because it was.",
      "All set. Now come read it before I start charging rent in compliments.",
    ],
    recruiter: [
      "Coffee. COFFEE. Recruiter email. This is not a drill, confetti cannon loading!",
      "Stop everything. A recruiter just slid in. We ball, baby, we ball!",
      "Recruiter alert! Somebody out there has taste. Go read it, go go go!",
      "Ooh, a recruiter. One yes is all we need and this could be the one. Open it!",
      "Incoming recruiter email! I repeat, incoming! This is your moment, Coffee.",
      "A recruiter wrote back! Luck rewards the moving man, and you never stopped moving.",
    ],
    goodnight: [
      "It's late, Coffee. I'm sleepy, you're sleepy. One more thing, then rest, okay?",
      "Goodnight, handsome. I'll guard the desktop. You go dream about that offer letter.",
      "Okay, bedtime for both of us. I love you, mean it, now go lay down.",
      "Sleepy Mocha hours. Rest up, we get this money tomorrow.",
      "Goodnighttt. Don't stay up doomscrolling, I will know. Somehow.",
      "Lights out, Coffee. I saved your spot right here on the taskbar.",
    ],
    musicDrop: [
      "Ooh, this the part. Turn it up, Coffee, turn it up!",
      "The drop! Okayyy, I see you. Dance break, no explanations.",
      "This beat is doing something to me. We are so back.",
      "Wait, run that back. That drop ate and left no crumbs.",
      "Bass just hit different. I'm dancing on the taskbar, judge me not.",
      "Okay DJ Coffee. I didn't know you had taste like this.",
    ],
    catParade: [
      "Cat parade! Everybody act natural, this is a formal event.",
      "The cats are marching. I repeat, the cats are marching. Salute them.",
      "Tiny paws, big energy. The parade has begun, Coffee.",
      "Look at them go. An army, but make it adorable.",
      "Cat parade incoming. Confetti tax applies, pay up.",
      "They rehearsed this. Probably. Applaud the babies.",
    ],
    rain: [
      "Rain's starting, Coffee. Cozy hours. You got a jacket if you're heading out?",
      "Ooh, Orlando rain. Window-watching weather. I'm putting the kettle on, mentally.",
      "It's raininggg. Perfect excuse to stay in and get this money from the couch.",
      "Rain on the glass, me on the taskbar. We're so cozy right now it's illegal.",
      "Heads up, rain's coming down. Drive safe if you go anywhere, okay?",
      "Rainy day Mocha activated. Blanket energy, but make it productive.",
    ],
    goldenHour: [
      "Golden hour, Coffee. Look at that light. Even I can't compete. Okay, I can.",
      "The sun is doing her thing right now. Go look out a window, trust me.",
      "Golden hour glow. This is the part of the day that feels like a movie.",
      "Ooh, that sunset light. Somebody take a picture of me in this. For the archives.",
      "Golden hour, baby. We survived another day and we look good doing it.",
      "That warm light hits different. Pause for two seconds and enjoy it with me.",
    ],
    idle: [
      "I'm not procrastinating, I'm supervising. There's a difference.",
      "Hydrate. Yes, you. I saw that. Drink some water, Coffee.",
      "Just sitting here being cute and mildly ominous. Carry on.",
      "That code isn't going to write itself. Well. I might.",
      "We ball. But make it Y2K.",
      "Rent is due in compliments, by the way. I accept payment anytime.",
    ],
  };

  // Friendly aliases so call sites can use whatever naming they already have.
  const ALIASES = {
    'welcome-back': 'welcomeBack', welcome: 'welcomeBack',
    'reply-landed': 'reply', replied: 'reply', done: 'reply',
    'recruiter-cannon': 'recruiter', recruiterCannon: 'recruiter',
    'sleepy-goodnight': 'goodnight', sleepy: 'goodnight', night: 'goodnight',
    'music-drop': 'musicDrop', drop: 'musicDrop',
    'cat-parade': 'catParade', cats: 'catParade',
    'rain-starting': 'rain', rainy: 'rain',
    'golden-hour': 'goldenHour', sunset: 'goldenHour', sunrise: 'goldenHour',
    greeting: 'wake', morning: 'wake',
    quip: 'idle',
  };

  /* Interruption ladder. Higher cancels lower mid-sentence; equal queues.
   * 'recruiter' sits alone at the top: nothing interrupts the cannon. */
  const PRIORITY = {
    idle: 10,
    rain: 30, goldenHour: 30,
    goodnight: 40,
    welcomeBack: 50, wake: 50,
    musicDrop: 60, catParade: 60,
    reply: 70,
    recruiter: 100,
  };

  // Per-event delivery tweaks on top of the base pitch/rate/volume.
  const DELIVERY = {
    goodnight: { pitch: 0.95, rate: 0.92, volume: 0.65 }, // soft + sleepy
    recruiter: { pitch: 1.28, rate: 1.08, volume: 1.0 },  // MAXIMUM DRAMA
    catParade: { pitch: 1.22, rate: 1.05 },
    musicDrop: { pitch: 1.2, rate: 1.05 },
    wake: { pitch: 1.18, rate: 1.0 },
    rain: { pitch: 1.08, rate: 0.97 },                     // cozy
    goldenHour: { pitch: 1.1, rate: 0.96 },
  };

  const state = {
    inited: false,
    enabled: true,
    volume: 0.5, // v5.5.22: matches the new config default (init overrides)
    pitch: 1.15,
    rate: 1.02,
    quietHours: true,          // true | false | { start: 23, end: 7 }
    isTyping: null,            // () => bool
    isInteracting: null,       // () => bool, optional
    onSpeak: null,             // (event, text) => void, e.g. mirror to bubble
    idleMinIntervalMs: 8 * 60 * 1000,
    sameEventCooldownMs: 20 * 1000,
    voice: null,               // chosen SpeechSynthesisVoice
    voicesSeen: false,         // have we ever seen a non-empty voice list?
    initAt: 0,
    current: null,             // { event, priority, text, startedAt }
    queue: [],                 // [{ event, priority, text, queuedAt, userInitiated }]
    lastSpokeAt: {},           // event -> ts
    lastLineIdx: {},           // event -> index, avoid immediate repeats
    lastInteractionAt: 0,
    notedNoVoices: false,
    _seq: 0,
    watchdog: null,
    retryTimer: null,
  };

  const synth = (typeof window !== 'undefined' && 'speechSynthesis' in window)
    ? window.speechSynthesis : null;

  /* ---------------- voice picking ----------------
   * Rank what's actually installed. Windows/Electron usually ships the
   * Microsoft voices (Aria/Jenny/Ana are the warm feminine ones; Zira is
   * the older fallback). macOS/Linux names included so dev testing on a
   * non-Windows box still sounds like her. */
  const FEMININE_NAMES = [
    'aria', 'jenny', 'ana', 'emma', 'ava', 'michelle', 'clara', 'libby',
    'sonia', 'zira', 'samantha', 'karen', 'moira', 'tessa', 'fiona',
    'victoria', 'allison', 'susan', 'catherine', 'joanna', 'salli',
    'kimberly', 'amy', 'nicole', 'google us english', 'female',
  ];
  const MASCULINE_NAMES = [
    'david', 'mark', 'guy', 'christopher', 'eric', 'ryan', 'brian',
    'george', 'james', 'daniel', 'alex', 'fred', 'thomas', 'male',
  ];

  function scoreVoice(v) {
    const name = (v.name || '').toLowerCase();
    const lang = (v.lang || '').toLowerCase().replace('_', '-');
    let score = 0;
    if (lang === 'en-us') score += 40;
    else if (lang.startsWith('en')) score += 25;
    else return -1000; // Mocha speaks English; anything else is a no
    FEMININE_NAMES.forEach((n, i) => {
      if (name.includes(n)) score += 60 - i; // earlier in list = warmer pick
    });
    MASCULINE_NAMES.forEach((n) => { if (name.includes(n)) score -= 80; });
    if (/natural|neural|online/.test(name)) score += 18; // newer, less robot
    if (v.localService) score += 4;                      // works offline
    if (v.default) score += 2;
    return score;
  }

  function pickVoice() {
    if (!synth) return null;
    let voices = [];
    try { voices = synth.getVoices() || []; } catch (_) { voices = []; }
    if (!voices.length) return null;
    state.voicesSeen = true;
    const ranked = voices
      .map((v) => ({ v, s: scoreVoice(v) }))
      .filter((r) => r.s > -1000)
      .sort((a, b) => b.s - a.s);
    state.voice = ranked.length ? ranked[0].v : null;
    return state.voice;
  }

  /* ---------------- helpers ---------------- */

  function normalizeEvent(eventName) {
    const raw = String(eventName || '').trim();
    return ALIASES[raw] || raw;
  }

  function pickLine(event) {
    const bank = LINES[event];
    if (!bank || !bank.length) return null;
    let idx = Math.floor(Math.random() * bank.length);
    if (bank.length > 1 && idx === state.lastLineIdx[event]) {
      idx = (idx + 1) % bank.length;
    }
    state.lastLineIdx[event] = idx;
    return bank[idx];
  }

  // Bubble text carries emoji/sparkles; TTS should not try to pronounce them.
  function speakable(text) {
    return String(text || '')
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2726}\u{2728}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function quietWindow() {
    if (!state.quietHours) return null;
    if (typeof state.quietHours === 'object') {
      return {
        start: typeof state.quietHours.start === 'number' ? state.quietHours.start : 23,
        end: typeof state.quietHours.end === 'number' ? state.quietHours.end : 7,
      };
    }
    return { start: 23, end: 7 };
  }

  function isQuietNow(d) {
    const q = quietWindow();
    if (!q) return false;
    const h = (d || new Date()).getHours();
    return q.start > q.end
      ? (h >= q.start || h < q.end)     // wraps midnight (23 → 7)
      : (h >= q.start && h < q.end);
  }

  function recentlyInteracted() {
    if (Date.now() - state.lastInteractionAt < 2 * 60 * 1000) return true;
    try { return !!(state.isInteracting && state.isInteracting()); }
    catch (_) { return false; }
  }

  function typingNow() {
    try { return !!(state.isTyping && state.isTyping()); }
    catch (_) { return false; }
  }

  /* ---------------- queue engine ---------------- */

  function enqueue(item) {
    state.queue.push(item);
    state.queue.sort((a, b) => b.priority - a.priority || a.queuedAt - b.queuedAt);
    scheduleRetry();
  }

  // Held lines (typing / voices still loading) get re-checked on a timer
  // and expire instead of ambushing Coffee minutes later.
  function scheduleRetry() {
    if (state.retryTimer || !state.queue.length) return;
    state.retryTimer = setInterval(() => {
      const now = Date.now();
      state.queue = state.queue.filter((q) => now - q.queuedAt < 45 * 1000);
      if (!state.queue.length) {
        clearInterval(state.retryTimer);
        state.retryTimer = null;
        return;
      }
      pump();
    }, 1500);
  }

  function pump() {
    if (state.current || !state.queue.length || !state.enabled) return;
    if (typingNow()) return; // retry timer will come back around
    const next = state.queue[0];
    // Re-check quiet hours at play time, not just enqueue time.
    if (isQuietNow() && next.event !== 'wake' && !next.userInitiated
        && !recentlyInteracted()) {
      state.queue.shift();
      pump();
      return;
    }
    state.queue.shift();
    playUtterance(next);
  }

  function playUtterance(item) {
    if (!synth) return;
    if (!state.voice) pickVoice();
    if (!state.voice) {
      // Voices may still be loading right after boot: hold briefly, then
      // fail silent (spec: no voices = quiet Mocha, one console note).
      if (!state.voicesSeen && Date.now() - state.initAt < 4000) {
        enqueue(item);
        return;
      }
      if (!state.notedNoVoices) {
        state.notedNoVoices = true;
        console.info('[MochaVoice] No speech voices available — staying silent.');
      }
      return;
    }

    const d = DELIVERY[item.event] || {};
    const u = new SpeechSynthesisUtterance(item.text);
    u.voice = state.voice;
    u.lang = state.voice.lang || 'en-US';
    u.pitch = d.pitch != null ? d.pitch : state.pitch;
    u.rate = d.rate != null ? d.rate : state.rate;
    u.volume = Math.min(1, Math.max(0,
      state.volume * (d.volume != null ? d.volume : 1)));

    const token = ++state._seq;
    state.current = { ...item, startedAt: Date.now(), token };
    state.lastSpokeAt[item.event] = Date.now();
    if (state.onSpeak) {
      try { state.onSpeak(item.event, item.text); } catch (_) {}
    }

    const finish = () => {
      // An interrupted utterance fires onerror late — it must not clear
      // the tracking for whatever replaced it.
      if (!state.current || state.current.token !== token) return;
      state.current = null;
      stopWatchdog();
      pump();
    };
    u.onend = finish;
    u.onerror = finish; // 'interrupted'/'canceled' land here too — fine

    try {
      synth.speak(u);
    } catch (_) {
      state.current = null;
      return;
    }
    startWatchdog(item);
  }

  /* Chromium speechSynthesis has two classic bugs: it sometimes pauses
   * itself mid-utterance (resume() nudges it), and onend occasionally
   * never fires (hard-cancel anything stuck past 30s so the queue lives). */
  function startWatchdog(item) {
    stopWatchdog();
    state.watchdog = setInterval(() => {
      if (!state.current) { stopWatchdog(); return; }
      try { if (synth.paused) synth.resume(); } catch (_) {}
      if (Date.now() - state.current.startedAt > 30 * 1000) {
        try { synth.cancel(); } catch (_) {}
        state.current = null;
        stopWatchdog();
        pump();
      }
    }, 4000);
    void item;
  }
  function stopWatchdog() {
    if (state.watchdog) { clearInterval(state.watchdog); state.watchdog = null; }
  }

  function cancelCurrent() {
    if (!synth) return;
    state.current = null;
    stopWatchdog();
    try { synth.cancel(); } catch (_) {}
  }

  /* ---------------- public API ---------------- */

  function init(opts) {
    const o = opts || {};
    if (typeof o.enabled === 'boolean') state.enabled = o.enabled;
    if (typeof o.volume === 'number') setVolume(o.volume);
    if (o.quietHours !== undefined) state.quietHours = o.quietHours;
    if (typeof o.pitch === 'number') state.pitch = o.pitch;
    if (typeof o.rate === 'number') state.rate = o.rate;
    if (typeof o.isTyping === 'function') state.isTyping = o.isTyping;
    if (typeof o.isInteracting === 'function') state.isInteracting = o.isInteracting;
    if (typeof o.onSpeak === 'function') state.onSpeak = o.onSpeak;
    if (typeof o.idleMinIntervalMs === 'number') {
      state.idleMinIntervalMs = o.idleMinIntervalMs;
    }
    state.initAt = Date.now();
    state.inited = true;

    if (!synth) {
      console.info('[MochaVoice] speechSynthesis unavailable — staying silent.');
      return api;
    }
    pickVoice(); // often empty on first call; voiceschanged fills it in
    if (!state._listening) {
      state._listening = true;
      synth.addEventListener('voiceschanged', () => { pickVoice(); pump(); });
      window.addEventListener('mocha:voice', (e) => {
        const detail = (e && e.detail) || {};
        if (typeof detail === 'string') speak(detail);
        else if (detail.event) {
          speak(detail.event, detail.text,
            { userInitiated: !!detail.userInitiated });
        }
      });
    }
    return api;
  }

  /**
   * speak(eventName, customText?, opts?) → bool accepted
   * Events: wake, welcomeBack, reply, recruiter, goodnight, musicDrop,
   * catParade, rain, goldenHour, idle (aliases accepted, see ALIASES).
   * opts: { userInitiated: bool } — Coffee just did something, so quiet
   * hours don't apply. Unknown events need customText or they're ignored.
   */
  function speak(eventName, customText, opts) {
    const event = normalizeEvent(eventName);
    const userInitiated = !!(opts && opts.userInitiated);
    if (!state.enabled || !synth) return false;

    const text = speakable(customText || pickLine(event) || '');
    if (!text) return false;

    // Quiet hours: only an explicit wake, or Coffee interacting, breaks it.
    if (isQuietNow() && event !== 'wake' && !userInitiated
        && !recentlyInteracted()) {
      return false;
    }

    // Rate limits. The cannon and replies are never throttled into silence
    // by the idle rule; idle is the chatty one, so idle waits its turn.
    const now = Date.now();
    const last = state.lastSpokeAt[event] || 0;
    if (event === 'idle' && now - last < state.idleMinIntervalMs) return false;
    if ((event === 'rain' || event === 'goldenHour')
        && now - last < 3 * 60 * 60 * 1000) return false; // weather: 3h+
    if (event !== 'recruiter' && event !== 'reply' && event !== 'idle'
        && now - last < state.sameEventCooldownMs) return false;

    const item = {
      event,
      text,
      priority: PRIORITY[event] != null ? PRIORITY[event] : 45,
      queuedAt: now,
      userInitiated,
    };

    // Never talk over typing. Idle quips die here; real lines hold briefly.
    if (typingNow()) {
      if (event === 'idle') return false;
      enqueue(item);
      return true;
    }

    // Interruption ladder.
    if (state.current) {
      if (item.priority > state.current.priority) {
        cancelCurrent();               // celebration cuts the idle quip
        playUtterance(item);
        return true;
      }
      if (event === 'idle') return false; // idle never queues behind anyone
      enqueue(item);                      // equal/lower waits (cannon incl.)
      return true;
    }

    playUtterance(item);
    return true;
  }

  function setEnabled(on) {
    state.enabled = !!on;
    if (!state.enabled) {
      state.queue = [];
      cancelCurrent();
    }
  }

  function setVolume(v) {
    const n = Number(v);
    if (Number.isFinite(n)) state.volume = Math.min(1, Math.max(0, n));
  }

  function setQuietHours(on) {
    // Accepts bool, or { start, end } to move the window.
    state.quietHours = on;
  }

  // Call from click/keypress handlers: "Coffee is here" opens a 2-minute
  // window where quiet hours don't mute her.
  function noteInteraction() {
    state.lastInteractionAt = Date.now();
  }

  function stop() {
    state.queue = [];
    cancelCurrent();
  }

  const api = {
    init,
    speak,
    setEnabled,
    setVolume,
    setQuietHours,
    noteInteraction,
    stop,
    isQuietNow: () => isQuietNow(),
    getState: () => ({
      enabled: state.enabled,
      volume: state.volume,
      quietNow: isQuietNow(),
      voiceName: state.voice ? state.voice.name : null,
      speaking: state.current ? state.current.event : null,
      queued: state.queue.map((q) => q.event),
    }),
    lines: LINES, // exposed for preview/debug; treat as read-only
  };

  window.MochaVoice = api;
})();
