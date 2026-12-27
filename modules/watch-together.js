'use strict';
/*
 * Mocha Desktop — WATCH-TOGETHER, YouTube only (idea batch W, item 15).
 * ---------------------------------------------------------------------------
 * Tray toggle 'Watch together (YouTube)' (config.watchTogetherEnabled,
 * default OFF). While ON, main's existing foreground-window poll feeds the
 * foreground TITLE here (title text only, local only — never logged, never
 * stored, never sent anywhere off this PC; NO screenshots are taken for
 * this feature, ever). When the title contains 'YouTube', every ~45–70s
 * (randomized) she emits send('mocha:watch', { text, title, ts }) and the
 * pet renderer shows it as a speech quip in TikTok-comment style: Gen Z,
 * short, funny, like a comment-section bestie on the couch.
 *
 * Manners: pauses while Coffee is typing in the bubble (isTyping), while
 * DND/perf quiet mode is active (isQuiet), and while sensors are
 * master-paused (isPaused). Commentary reacts to keywords in the video
 * title when it can (music, gaming, coding, news, sports…), generic couch
 * comments otherwise. No repeat of the same line twice in a row; hourly
 * cap as a backstop.
 *
 * No electron require — deps injected, timer + clock injectable for tests.
 */
const DEFAULTS = {
  watchTogetherEnabled: false,   // default OFF — Coffee opts in from the tray
  watchTogetherMinSec: 45,       // commentary cadence floor
  watchTogetherMaxSec: 70,       // commentary cadence ceiling
  watchTogetherMaxPerHour: 60,   // backstop (~1/min max anyway)
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const cleanText = (v, max = 300) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

function normalizeConfig(config) {
  const c = { ...DEFAULTS, ...(config || {}) };
  c.watchTogetherEnabled = !!c.watchTogetherEnabled;
  c.watchTogetherMinSec = clamp(Number(c.watchTogetherMinSec) || 45, 20, 300);
  c.watchTogetherMaxSec = clamp(Number(c.watchTogetherMaxSec)
    || 70, c.watchTogetherMinSec, 600);
  c.watchTogetherMaxPerHour = clamp(Number(c.watchTogetherMaxPerHour) || 60, 4, 120);
  return c;
}

/* 'YouTube' must appear in the title; returns the cleaned video title or
 * null. Strips the ' - YouTube' suffix and the '(12) ' notification-count
 * prefix browsers add. Pure string work — the title never leaves main. */
function parseYouTubeTitle(rawTitle) {
  const title = cleanText(rawTitle, 300);
  if (!/youtube/i.test(title)) return null;
  let video = title
    .replace(/\s*[-–—|]\s*YouTube.*$/i, '')
    .replace(/^\(\d+\)\s*/, '')
    .trim();
  if (!video || /^youtube$/i.test(video)) video = 'something on YouTube';
  return video;
}

/* Keyword banks: first matching topic wins. Lines are TikTok-comment
 * style — short, lowercase-leaning, funny, zero advice/coaching. `{v}`
 * is replaced with a short slice of the video title when the line has it. */
const TOPIC_BANKS = [
  { re: /\b(music video|official video|official audio|lyrics|album|remix|live performance|concert)\b/i,
    lines: ['this in the background while i exist?? elite combo no lie',
      'the algorithm said "for you specifically" and it was right 😭',
      'adding this to the getting-ready playlist in my head rn',
      'wait the beat drop just fixed my whole posture'] },
  { re: /\b(gameplay|gaming|let'?s play|walkthrough|speedrun|roblox|gta|minecraft|fortnite|stream highlights|twitch)\b/i,
    lines: ['bro is NOT locked in rn and i can prove it',
      'the gameplay is gameplaying but the decisions?? questionable bestie',
      'clip it. no context. just clip it 😭',
      'this is exactly how i play and i will not be taking questions'] },
  { re: /\b(code|coding|programming|javascript|python|tutorial|how to|guide|explained|course)\b/i,
    lines: ['watching a tutorial at 1x speed is a personality trait and it is ours',
      'he is gonna pause this 40 times and we support it',
      'the "just simply" in these videos does so much heavy lifting',
      'taking notes mentally. the notes are vibes only'] },
  { re: /\b(news|breaking|election|politics|economy|market|stocks)\b/i,
    lines: ['the comments on this one are gonna be a warzone, i can feel it',
      'watching the news like it is a reality show was not on my bingo card',
      'okay but the thumbnail did 90% of the work here',
      'informed era?? we love to see it'] },
  { re: /\b(nba|nfl|football|basketball|soccer|highlights|vs\.?|match|fight|ufc|boxing)\b/i,
    lines: ['the replay button is getting ABUSED today',
      'nahhh that play was actually disrespectful 😭',
      'commentators be fighting for their lives describing this',
      'instant classic or biggest flop, no in between'] },
  { re: /\b(recipe|cooking|food|mukbang|restaurant|eating)\b/i,
    lines: ['watching food videos while hungry is self-sabotage and yet',
      'the cheese pull just altered my brain chemistry',
      'we are NOT ordering anything. we are watching respectfully',
      'recipe saved to the folder of recipes never made'] },
  { re: /\b(vlog|day in my life|grwm|haul|routine|travel)\b/i,
    lines: ['their life is a movie and i am just in the comments with popcorn',
      'grwm videos are just therapy with better lighting',
      'the editing on this is doing cardio at this point',
      'main character syndrome: contagious, apparently'] },
  { re: /\b(review|unboxing|tech|iphone|gpu|pc build|setup)\b/i,
    lines: ['he is "just looking" — famous last words before a purchase',
      'the unboxing ASMR just paid rent in my brain',
      'specs specs specs… and i understood every third word, slay',
      'reviewers will really say "mid" about a spaceship'] },
];
const GENERIC_BANK = [
  'the algorithm knows us better than we know ourselves atp',
  'this was NOT in my recommendations, i manifested it',
  'watching this like it is my job. it is not my job. i am invested anyway',
  'the watch time on this is about to be embarrassing for both of us',
  'no because why did it actually get good at the worst part to pause',
  'comments section is a whole second video, i checked',
  'this is our show now. we live here',
  'rewind that?? no just me?? okay',
];

function pickComment(videoTitle, rng, lastText) {
  const title = String(videoTitle || '');
  let bank = GENERIC_BANK;
  for (const topic of TOPIC_BANKS) {
    if (topic.re.test(title)) { bank = topic.lines; break; }
  }
  let text = bank[Math.floor(rng() * bank.length) % bank.length];
  if (text === lastText && bank.length > 1) {
    text = bank[(bank.indexOf(text) + 1) % bank.length];
  }
  return text;
}

function createWatchTogether(deps) {
  const d = deps || {};
  const getConfig = d.getConfig || (() => ({}));
  const send = d.send || (() => {});
  const isTyping = d.isTyping || (() => false);
  const isQuiet = d.isQuiet || (() => false);   // DND / perf mode
  const isPaused = d.isPaused || (() => false); // privacy master pause
  const now = d.now || (() => Date.now());
  const random = d.random || Math.random;
  const setTimer = d.setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; });
  const clearTimer = d.clearTimer || ((t) => clearTimeout(t));

  let timer = null;
  let stopped = false;
  let currentVideo = null;   // cleaned title of the YouTube video up front
  let lastText = '';
  let lastEmitAt = 0;
  let stamps = [];

  const cfg = () => normalizeConfig(getConfig());
  function enabled() { return cfg().watchTogetherEnabled; }

  function nextDelayMs() {
    const c = cfg();
    return Math.round((c.watchTogetherMinSec
      + random() * (c.watchTogetherMaxSec - c.watchTogetherMinSec)) * 1000);
  }
  function schedule() {
    if (timer) { clearTimer(timer); timer = null; }
    if (stopped || !enabled()) return;
    timer = setTimer(tick, nextDelayMs());
  }
  function canEmit() {
    if (!enabled()) return { ok: false, reason: 'disabled' };
    if (!currentVideo) return { ok: false, reason: 'not-youtube' };
    if (isTyping()) return { ok: false, reason: 'typing' };
    if (isQuiet()) return { ok: false, reason: 'dnd' };
    if (isPaused()) return { ok: false, reason: 'paused' };
    const t = now();
    stamps = stamps.filter((s) => t - s < 3600000);
    if (stamps.length >= cfg().watchTogetherMaxPerHour) {
      return { ok: false, reason: 'hourly-cap' };
    }
    return { ok: true };
  }
  function tick() {
    timer = null;
    if (stopped) return { skipped: 'stopped' };
    const gate = canEmit();
    if (gate.ok) {
      const text = pickComment(currentVideo, random, lastText);
      lastText = text;
      lastEmitAt = now();
      stamps.push(lastEmitAt);
      // The one and only output: a local IPC event to the pet renderer.
      send('mocha:watch', { text, title: currentVideo, ts: lastEmitAt });
      schedule();
      return { delivered: true, text };
    }
    // Paused/typing/not-YouTube: check back soon instead of burning the
    // full cadence, so commentary resumes promptly when conditions clear.
    if (enabled() && gate.reason !== 'disabled') {
      timer = setTimer(tick, 5000);
    }
    return { skipped: gate.reason };
  }
  /* Fed by main's foreground poll (helpers/foreground-window.ps1 samples).
   * Title text stays in this process; only the cleaned video title is
   * kept, in memory, while it is foreground. */
  function notifyForegroundTitle(rawTitle) {
    const video = parseYouTubeTitle(rawTitle);
    const changed = video !== currentVideo;
    currentVideo = video;
    if (video && changed && enabled() && !timer && !stopped) schedule();
    if (!video && timer) { /* keep timer; tick() will skip + re-check */ }
    return { isYouTube: !!video, video };
  }
  function start() { stopped = false; schedule(); }
  function stop() {
    stopped = true;
    if (timer) { clearTimer(timer); timer = null; }
    currentVideo = null;
  }
  function refresh() { // tray toggle flipped
    if (!enabled()) {
      if (timer) { clearTimer(timer); timer = null; }
      return;
    }
    stopped = false;
    if (!timer) schedule();
  }
  function getState() {
    return { enabled: enabled(), watching: !!currentVideo,
      video: currentVideo, lastText, lastEmitAt,
      emittedLastHour: stamps.filter((s) => now() - s < 3600000).length };
  }
  return { start, stop, refresh, tick, notifyForegroundTitle, getState,
    _canEmit: canEmit };
}

module.exports = {
  createWatchTogether, DEFAULTS, normalizeConfig,
  parseYouTubeTitle, pickComment, TOPIC_BANKS, GENERIC_BANK,
};
