'use strict';
/*
 * Mocha Desktop v5 — Module 6: PLAYFUL GAME COMMENTARY (main process).
 * ---------------------------------------------------------------------------
 * Coffee plays Roblox / friendslop, maybe GTA 6. Mocha watches (only when
 * he turns this ON — default OFF) and drops short hype/roast quips in the
 * bubble every 20–60s. This is a homegirl on the couch, NOT a coach:
 * no aim tips, no strategy, no "you should have…". GTA 6 is spoiler-free,
 * always: react to what's visible, never story/plot/mission knowledge.
 *
 * Routes for a comment, in order (config.gameCommentaryBackend):
 *   1. Ollama vision on localhost:11434 (fully local — screenshot never
 *      leaves the PC). Auto-picks a vision model from /api/tags.
 *   2. The existing screen-aware bridge route (screenshot pasted into the
 *      Mocha space) — ONLY under the existing screenAware consent toggle.
 *      The reply lands in the bubble like any reply; coordinator feeds the
 *      reply text back via notifyReplyText() so wins can trigger cats.
 *   3. Local quip bank (no screenshot at all) so the bit still works with
 *      zero backends.
 *
 * Manners / privacy (local-first):
 *   - Default OFF. Turning it on is the consent; tray toggle kills it.
 *   - Captures only while a game is foreground (title heuristics over the
 *     existing helpers/foreground-window.ps1 samples) or a manual session
 *     Coffee started. Pauses while typing in the bubble and while a focus/
 *     work app is foreground. Visible capture cue before every shot.
 *   - Screenshots are downscaled, held in memory only, never written to
 *     disk, never logged. Foreground titles stay on this PC.
 *   - Rate limited: min gap between quips, hourly cap, no repeat lines,
 *     cat parade on win detection (itself rate-limited by gremlin + here).
 *
 * Coordinator wiring: see INTEGRATION-v5-image-game.md. In short:
 *   const { createGameCommentary, registerGameCommentaryIpc,
 *           makeDesktopCapturerCapture } = require('./modules/game-commentary');
 *   const gameCommentary = createGameCommentary({ getConfig: () => config,
 *     send, say: (t) => send('mocha:quip', t),
 *     catParade: (r) => gremlinCommand('cat-parade', { reason: r }),
 *     captureScreenshot: makeDesktopCapturerCapture(desktopCapturer, screen),
 *     submitBridgePrompt: (prompt, dataUrl) => handlePrompt(prompt, {name:'game.png', dataUrl}),
 *     isTyping: () => behavior.typing, isBridgeReady: () => bridgeReady });
 *   // in pollForegroundWindow(), after computing raw: gameCommentary.notifyForegroundWindow(raw);
 */

const { spawn } = require('child_process');
const path = require('path');

/* ------------------------------ config ------------------------------ */
const DEFAULTS = {
  gameCommentaryEnabled: false,       // default OFF — Coffee opts in
  gameCommentaryIntervalSec: 35,      // clamped 20..60
  gameCommentaryBackend: 'auto',      // auto | ollama | bridge | local
  gameCommentaryOllamaUrl: 'http://127.0.0.1:11434',
  gameCommentaryOllamaModel: '',      // '' = auto-pick a vision model
  gameCommentaryCatParadeOnWin: true,
  gameCommentaryMaxPerHour: 40,
};

/* --------------------------- pure helpers --------------------------- */
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const cleanText = (v, max = 300) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

function normalizeConfig(config) {
  const c = { ...DEFAULTS, ...(config || {}) };
  c.gameCommentaryEnabled = !!c.gameCommentaryEnabled;
  c.gameCommentaryIntervalSec = Math.round(clamp(
    isNum(c.gameCommentaryIntervalSec) ? c.gameCommentaryIntervalSec : 35, 20, 60));
  if (!['auto', 'ollama', 'bridge', 'local'].includes(c.gameCommentaryBackend)) {
    c.gameCommentaryBackend = 'auto';
  }
  const url = cleanText(c.gameCommentaryOllamaUrl, 200).replace(/\/+$/, '');
  c.gameCommentaryOllamaUrl = /^https?:\/\/[^\s/]+(:\d+)?$/.test(url) ? url : DEFAULTS.gameCommentaryOllamaUrl;
  c.gameCommentaryOllamaModel = cleanText(c.gameCommentaryOllamaModel, 120);
  c.gameCommentaryCatParadeOnWin = c.gameCommentaryCatParadeOnWin !== false;
  c.gameCommentaryMaxPerHour = Math.round(clamp(
    isNum(c.gameCommentaryMaxPerHour) ? c.gameCommentaryMaxPerHour : 40, 4, 120));
  // Existing screen-aware consent lives in the shared config.
  c.screenAware = !config || config.screenAware !== false;
  return c;
}

/* Game title heuristics. Order matters: specific before generic.
 * `spoilerFree` games get the hard no-spoilers clause (GTA above all). */
const GAME_PATTERNS = [
  { game: 'GTA', spoilerFree: true, re: /\b(grand theft auto|gta\s*(v|vi|5|6|online)?|fivem|redm)\b/i },
  { game: 'Roblox', re: /\broblox\b/i },
  { game: 'Minecraft', re: /\bminecraft\b/i },
  { game: 'Fortnite', re: /\bfortnite\b/i },
  { game: 'Overwatch', re: /\boverwatch\b/i },
  { game: 'Apex Legends', re: /\bapex legends\b/i },
  { game: 'Valorant', re: /\bvalorant\b/i },
  { game: 'Rocket League', re: /\brocket league\b/i },
  { game: 'Fall Guys', re: /\bfall guys\b/i },
  { game: 'Among Us', re: /\bamong us\b/i },
  { game: 'Lethal Company', re: /\blethal company\b/i },
  { game: 'Content Warning', re: /\bcontent warning\b/i },
  { game: 'R.E.P.O.', re: /\br\.?e\.?p\.?o\.?\b/i },
  { game: 'Phasmophobia', re: /\bphasmophobia\b/i },
  { game: 'Helldivers', re: /\bhelldivers\b/i },
  { game: 'Marvel Rivals', re: /\bmarvel rivals\b/i },
  { game: 'Deadlock', re: /\bdeadlock\b/i },
  { game: 'Call of Duty', re: /\b(call of duty|warzone|modern warfare|black ops)\b/i },
  { game: 'League of Legends', re: /\b(league of legends|league client)\b/i },
  { game: 'Counter-Strike', re: /\bcounter-?strike\b/i },
  { game: 'Elden Ring', spoilerFree: true, re: /\belden ring\b/i },
  { game: 'Baldur\'s Gate', spoilerFree: true, re: /\bbaldur'?s gate\b/i },
  { game: 'The Sims', re: /\bthe sims\b/i },
  { game: 'Stardew Valley', re: /\bstardew\b/i },
  { game: 'Terraria', re: /\bterraria\b/i },
  { game: 'Genshin Impact', re: /\bgenshin\b/i },
  { game: 'Honkai', re: /\bhonkai\b/i },
  { game: 'VRChat', re: /\bvrchat\b/i },
  { game: 'Steam game', re: /\bsteam\b.*\b(playing|in-game)\b/i },
];

/* Foreground apps that mean "he's working" — commentary pauses. Browsers
 * only count when the title smells like work, not a wiki/video. */
const FOCUS_PATTERNS = [
  /\bvisual studio code\b/i, /\bvs ?code\b/i, /\bintellij\b/i, /\bwebstorm\b/i,
  /\bmicrosoft word\b/i, /\bmicrosoft excel\b/i, /\bmicrosoft powerpoint\b/i,
  /\boutlook\b/i, /\bmicrosoft teams\b/i, /\bslack\b/i, /\bnotion\b/i,
  /\bwindows powershell\b/i, /\bcommand prompt\b/i, /\bwindows terminal\b/i,
  /\btask manager\b/i, /\bregedit\b/i, /\bgroup policy\b/i, /\bactive directory\b/i,
  /\bgoogle docs\b/i, /\bgoogle sheets\b/i, /\bgmail\b/i, /\bservice ?now\b/i,
  /\bmocha\b/i, // her own bubble/setup windows
];
const SHELL_CLASSES = ['Progman', 'WorkerW', '#32769', 'Shell_TrayWnd'];

/*
 * classifyForegroundWindow(fg, display) — fg is one foreground-window.ps1
 * sample {title, className, x, y, width, height, minimized, isDesktop};
 * display (optional) is {width, height} of the primary display in the same
 * units, used only for the fullscreen guess.
 */
function classifyForegroundWindow(fg, display) {
  const title = cleanText(fg && fg.title, 200);
  const className = cleanText(fg && fg.className, 80);
  const base = {
    isGame: false, game: null, spoilerFree: false, fullscreenLikely: false,
    isFocusWork: false, title, reason: 'unknown',
  };
  if (!fg || fg.isDesktop || SHELL_CLASSES.includes(className) || !title) {
    return { ...base, reason: 'desktop-or-shell' };
  }
  if (fg.minimized) return { ...base, reason: 'minimized' };

  const width = isNum(fg.width) ? fg.width : 0;
  const height = isNum(fg.height) ? fg.height : 0;
  let fullscreenLikely = false;
  if (display && isNum(display.width) && isNum(display.height) && display.width > 0) {
    fullscreenLikely = width >= display.width * 0.95 && height >= display.height * 0.95;
  } else if (width >= 1600 && height >= 900) {
    // No display size known: a huge borderless window is probably a game,
    // but only treat it as fullscreen, not as a game by itself.
    fullscreenLikely = width / Math.max(1, height) > 1.5;
  }

  for (const pattern of GAME_PATTERNS) {
    if (pattern.re.test(title) || pattern.re.test(className)) {
      return {
        ...base, isGame: true, game: pattern.game,
        spoilerFree: !!pattern.spoilerFree, fullscreenLikely,
        reason: 'title-match',
      };
    }
  }
  if (FOCUS_PATTERNS.some((re) => re.test(title))) {
    return { ...base, isFocusWork: true, fullscreenLikely, reason: 'focus-work' };
  }
  // Unknown fullscreen app: could be a game we don't know. Only claim it
  // when it's truly fullscreen AND not a known work app — Coffee can also
  // just hit manual start. Confidence is marked so the loop can require
  // two consecutive samples before capturing.
  if (fullscreenLikely) {
    return { ...base, isGame: true, game: 'a game', fullscreenLikely, reason: 'fullscreen-unknown' };
  }
  return { ...base, fullscreenLikely, reason: 'not-a-game' };
}

/* Win/loss keywords for cat-parade triggers. Checked against the comment
 * text (Ollama/bridge) — deliberately conservative phrases, not bare "win"
 * inside other words. "Wasted" (GTA) is a loss: roast, no parade. */
const WIN_PATTERNS = [
  /\bvictory\b/i, /\byou win\b/i, /\bwinner\b/i, /\bchampion\b/i,
  /\b#\s?1\b/, /\bfirst place\b/i, /\b1st place\b/i,
  /\bmission passed\b/i, /\blevel complete\b/i, /\bstage clear\b/i,
  /\bcongratulations\b/i, /\bflawless\b/i, /\bclutch(?:ed)?\b/i,
  /\bwon the (game|match|round)\b/i, /\btook the (win|dub)\b/i, /\bdub\b/i,
];
const LOSS_PATTERNS = [
  /\bwasted\b/i, /\bgame over\b/i, /\bdefeat\b/i, /\byou died\b/i,
  /\beliminated\b/i, /\bmission failed\b/i,
];

function detectOutcome(text) {
  const t = cleanText(text, 500);
  if (!t) return { win: false, loss: false, keyword: null };
  for (const re of WIN_PATTERNS) {
    const m = t.match(re);
    if (m) return { win: true, loss: false, keyword: m[0] };
  }
  for (const re of LOSS_PATTERNS) {
    const m = t.match(re);
    if (m) return { win: false, loss: true, keyword: m[0] };
  }
  return { win: false, loss: false, keyword: null };
}

/* Rate limiter: min gap + hourly cap + dedupe + parade cooldown.
 * Clock injectable for tests. */
class RateLimiter {
  constructor({ minGapMs = 20000, maxPerHour = 40, paradeGapMs = 3 * 60000, now = () => Date.now() } = {}) {
    this.minGapMs = minGapMs;
    this.maxPerHour = maxPerHour;
    this.paradeGapMs = paradeGapMs;
    this.now = now;
    this.stamps = [];
    this.lastText = '';
    this.lastParadeAt = 0;
  }

  canComment(text) {
    const t = this.now();
    this.stamps = this.stamps.filter((s) => t - s < 3600000);
    if (this.stamps.length >= this.maxPerHour) return { ok: false, reason: 'hourly-cap' };
    const last = this.stamps[this.stamps.length - 1];
    if (last && t - last < this.minGapMs) return { ok: false, reason: 'min-gap' };
    if (text && cleanText(text, 200).toLowerCase() === this.lastText) {
      return { ok: false, reason: 'duplicate' };
    }
    return { ok: true };
  }

  record(text) {
    this.stamps.push(this.now());
    if (text) this.lastText = cleanText(text, 200).toLowerCase();
  }

  canParade() {
    return this.now() - this.lastParadeAt >= this.paradeGapMs;
  }

  recordParade() {
    this.lastParadeAt = this.now();
  }
}

/* The commentary brain prompt. Playful hype/roast, zero coaching,
 * spoiler-free, privacy-aware (don't repeat other players' names/chat). */
function buildCommentaryPrompt({ game = 'a game', spoilerFree = false } = {}) {
  const system = [
    'You are Mocha, Coffee\'s desktop companion: warm, cheeky, slightly mischievous, homegirl energy, a little Gen Z.',
    'Coffee is playing ' + game + ' and you are watching over his shoulder like a friend on the couch.',
    'Reply with ONE short bubble quip, under 180 characters: playful hype when he is doing well, a gentle roast when it is going sideways.',
    'You are NOT a coach. Never give gameplay advice, aim tips, strategy, builds, or "you should have" lines.',
    'Only react to what is visible in the screenshot. Do not repeat other players\' usernames or chat messages.',
    'If the screen clearly shows a win/victory/first place, say so plainly in the quip (the word "victory" or "you win" helps trigger the cat parade). If it clearly shows a loss/death, roast gently.',
    spoilerFree
      ? 'SPOILER-FREE, HARD RULE: this is ' + game + '. Never mention story, plot, characters, missions, endings, or anything not literally visible on screen. No lore, no hints, no "wait until…".'
      : 'No spoilers: never mention story or anything not literally visible on screen.',
    'No hashtags, no quotation marks around the whole line, no explaining the joke.',
  ].join(' ');
  const user = 'Here is Coffee\'s screen right now in ' + game + '. One quip, Mocha-style.';
  return { system, user };
}

const LOCAL_QUIPS = {
  hype: [
    'Okayyy I see you, Coffee. Main character behavior. ✦',
    'That\'s my player right there. The lobby is scared.',
    'Locked in?? Bangs could never. Keep going.',
    'We ball. WE BALL. ☕️',
    'The confidence. The posture. Unbothered king.',
  ],
  roast: [
    'Coffee… what was that. Be so for real right now.',
    'I\'m not coaching, I\'m just… witnessing. Wow.',
    'The cats saw that too. They\'re pretending they didn\'t.',
    'Bold strategy. Terrible, but bold. I respect it.',
    'That play had Y2K energy: chaotic and a little unhinged.',
  ],
  win: [
    'VICTORY. You win, Coffee!! Release the cats! 🐾',
    'First place energy!! I knew it. Cat parade time!',
  ],
  loss: [
    'Ouch. Wasted. Shake it off, we run it back.',
    'Game over screen is just a loading screen for the comeback.',
  ],
};

const VISION_MODEL_HINTS = [
  'llava', 'llama3.2-vision', 'moondream', 'minicpm-v', 'qwen2-vl',
  'qwen2.5vl', 'bakllava', 'vision', 'gemma3',
];

function pickVisionModel(tagsJson, configured) {
  const models = tagsJson && Array.isArray(tagsJson.models)
    ? tagsJson.models.map((m) => m && m.name).filter(Boolean)
    : [];
  if (configured) {
    const exact = models.find((m) => m === configured || m.startsWith(configured + ':'));
    return exact || configured; // trust Coffee's pick even if tags lag
  }
  for (const hint of VISION_MODEL_HINTS) {
    const hit = models.find((m) => m.toLowerCase().includes(hint));
    if (hit) return hit;
  }
  return null;
}

function parseOllamaReply(json) {
  const text = json && json.message && typeof json.message.content === 'string'
    ? json.message.content
    : (json && typeof json.response === 'string' ? json.response : '');
  return cleanText(text.replace(/^["“]|["”]$/g, ''), 240);
}

/*
 * Default capture using the existing desktopCapturer route (same as
 * screenAwareComment in main.js): primary screen, downscaled thumbnail,
 * data URL in memory only. Coordinator injects Electron's modules.
 */
function makeDesktopCapturerCapture(desktopCapturer, screen, size = { width: 960, height: 540 }) {
  return async function captureScreenshot() {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
    if (!sources.length) return null;
    let source = sources[0];
    try {
      const primaryId = String(screen.getPrimaryDisplay().id);
      source = sources.find((s) => String(s.display_id) === primaryId) || sources[0];
    } catch (_) { /* first source is fine */ }
    return source.thumbnail.toDataURL();
  };
}

/* ------------------------------ factory ------------------------------ */
function createGameCommentary(deps = {}) {
  const getConfig = deps.getConfig || (() => ({}));
  const send = deps.send || (() => {});
  const say = deps.say || ((text) => send('mocha:quip', text));
  const catParade = deps.catParade || ((reason) => send('mocha:gremlin', { command: 'cat-parade', reason }));
  const captureScreenshot = deps.captureScreenshot || null;
  const submitBridgePrompt = deps.submitBridgePrompt || null;
  const isTyping = deps.isTyping || (() => false);
  const isBridgeReady = deps.isBridgeReady || (() => false);
  const isAmbientOpen = deps.isAmbientOpen || (() => false);
  const fetchImpl = deps.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  const now = deps.now || (() => Date.now());
  const random = deps.random || Math.random;
  const log = deps.log || ((...a) => console.log('[mocha:game]', ...a));
  // Optional own foreground poller (same helper pattern as gremlin). The
  // coordinator normally feeds notifyForegroundWindow() from the existing
  // poll; enable deps.ownForegroundPoll only if that wiring is absent.
  const helperPath = deps.foregroundHelperPath
    || path.join(__dirname, '..', 'helpers', 'foreground-window.ps1')
      .replace('app.asar', 'app.asar.unpacked');
  const displaySize = deps.displaySize || null; // () => ({width,height}) | null

  let timer = null;
  let fgTimer = null;
  let fgProc = null;
  let inFlight = false;
  let stopped = false;
  let manualSession = null;      // {game, startedAt, spoilerFree}
  let lastForeground = null;     // classified sample
  let unknownFullscreenStreak = 0;
  let typingOverride = false;
  let ollamaCache = { at: 0, ok: false, model: null };
  let quipIndex = Math.floor(random() * 5);
  const limiter = new RateLimiter({ now });

  const cfg = () => normalizeConfig(getConfig());

  function emit(type, extra = {}) {
    try { send('mocha:game-commentary', { type, ...getState(), ...extra }); } catch (_) {}
  }

  function getState() {
    const c = cfg();
    return {
      enabled: c.gameCommentaryEnabled,
      intervalSec: c.gameCommentaryIntervalSec,
      backendPref: c.gameCommentaryBackend,
      manual: !!manualSession,
      manualGame: manualSession ? manualSession.game : null,
      detectedGame: lastForeground && lastForeground.isGame ? lastForeground.game : null,
      focusWork: !!(lastForeground && lastForeground.isFocusWork),
      ollama: { ok: ollamaCache.ok, model: ollamaCache.model },
      screenAware: c.screenAware,
    };
  }

  /* Foreground samples arrive from the coordinator's existing poll
   * (helpers/foreground-window.ps1). Titles never leave this process. */
  function notifyForegroundWindow(fg) {
    let display = null;
    try { display = typeof displaySize === 'function' ? displaySize() : displaySize; } catch (_) {}
    const classified = classifyForegroundWindow(fg, display);
    if (classified.reason === 'fullscreen-unknown') unknownFullscreenStreak += 1;
    else unknownFullscreenStreak = 0;
    lastForeground = classified;
    return classified;
  }

  function notifyTyping(typing) {
    typingOverride = !!typing;
  }

  function activeGame() {
    if (manualSession) {
      if (now() - manualSession.startedAt > 2 * 3600000) {
        manualSession = null; // 2h cap; Coffee can re-arm
        emit('manual-expired');
      } else {
        return { game: manualSession.game, spoilerFree: manualSession.spoilerFree, manual: true };
      }
    }
    if (lastForeground && lastForeground.isGame) {
      // Unknown fullscreen apps need two consecutive samples (~4s of poll)
      // before we believe it's a game and capture anything.
      if (lastForeground.reason === 'fullscreen-unknown' && unknownFullscreenStreak < 2) return null;
      return { game: lastForeground.game, spoilerFree: lastForeground.spoilerFree, manual: false };
    }
    return null;
  }

  async function fetchJson(url, opts = {}, timeoutMs = 4000) {
    if (!fetchImpl) throw new Error('no fetch available');
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timerId = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, { ...opts, signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  }

  async function probeOllama({ force = false } = {}) {
    const c = cfg();
    if (!force && now() - ollamaCache.at < 60000) return ollamaCache;
    try {
      const tags = await fetchJson(c.gameCommentaryOllamaUrl + '/api/tags', {}, 2000);
      const model = pickVisionModel(tags, c.gameCommentaryOllamaModel);
      ollamaCache = { at: now(), ok: !!model, model, reachable: true };
    } catch (_) {
      ollamaCache = { at: now(), ok: false, model: null, reachable: false };
    }
    return ollamaCache;
  }

  async function commentViaOllama(game, dataUrl) {
    const c = cfg();
    const probe = await probeOllama();
    if (!probe.ok || !probe.model) return null;
    const { system, user } = buildCommentaryPrompt(game);
    const base64 = String(dataUrl).replace(/^data:image\/\w+;base64,/, '');
    const json = await fetchJson(c.gameCommentaryOllamaUrl + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: probe.model,
        stream: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user, images: [base64] },
        ],
        options: { temperature: 0.9, num_predict: 90 },
      }),
    }, 60000);
    return parseOllamaReply(json) || null;
  }

  async function commentViaBridge(game, dataUrl) {
    const c = cfg();
    // Hard consent gate: the bridge route sends the screenshot to the Mocha
    // space, so it rides the EXISTING screen-aware toggle. Off = no capture
    // leaves the PC, period.
    if (!c.screenAware) return null;
    if (!submitBridgePrompt || !isBridgeReady()) return null;
    const { system } = buildCommentaryPrompt(game);
    const prompt = '[Desktop Mocha game commentary] ' + system
      + ' Look at the attached screenshot of Coffee\'s game and reply with the one quip only.';
    await submitBridgePrompt(prompt, dataUrl);
    return '__bridge_pending__'; // reply lands via the normal bubble path
  }

  function localQuip(kind) {
    const list = LOCAL_QUIPS[kind] || LOCAL_QUIPS.hype;
    quipIndex = (quipIndex + 1) % list.length;
    return list[quipIndex];
  }

  function deliverQuip(text, game) {
    const gate = limiter.canComment(text);
    if (!gate.ok) return { delivered: false, reason: gate.reason };
    limiter.record(text);
    // Quip text travels ONLY in the event: renderer/game-commentary.js
    // applies the typing/busy manners before showing it in the bubble.
    // (deps.say is for announcements like manual start, via mocha:quip.)
    const outcome = detectOutcome(text);
    let parade = false;
    if (outcome.win && cfg().gameCommentaryCatParadeOnWin && limiter.canParade()) {
      limiter.recordParade();
      parade = true;
      try { catParade('game-win'); } catch (_) {}
    }
    emit('quip', { text, game: game ? game.game : null, win: outcome.win, loss: outcome.loss, parade });
    return { delivered: true, win: outcome.win, loss: outcome.loss, parade };
  }

  /* Bridge replies come back through the normal reply path; coordinator
   * feeds the text here so a win still triggers the cats. */
  function notifyReplyText(text) {
    if (!cfg().gameCommentaryEnabled) return { win: false };
    const outcome = detectOutcome(text);
    if (outcome.win && cfg().gameCommentaryCatParadeOnWin && limiter.canParade()) {
      limiter.recordParade();
      try { catParade('game-win'); } catch (_) {}
      emit('win', { keyword: outcome.keyword, via: 'bridge' });
      return { win: true, parade: true };
    }
    return { win: outcome.win, parade: false };
  }

  async function tick() {
    if (stopped || inFlight) return { skipped: 'busy' };
    const c = cfg();
    if (!c.gameCommentaryEnabled) return { skipped: 'disabled' };
    if (isAmbientOpen()) return { skipped: 'ambient' };
    if (typingOverride || isTyping()) return { skipped: 'typing' };
    if (lastForeground && lastForeground.isFocusWork && !manualSession) {
      return { skipped: 'focus-work' };
    }
    const game = activeGame();
    if (!game) return { skipped: 'no-game' };
    const gate = limiter.canComment();
    if (!gate.ok) return { skipped: gate.reason };

    inFlight = true;
    try {
      const backendPref = c.gameCommentaryBackend;
      const wantVision = backendPref !== 'local' && !!captureScreenshot;
      let text = null;
      let route = 'local';

      if (wantVision) {
        // Decide the route BEFORE capturing: never take a screenshot we
        // have nowhere consented to send it.
        let routeReady = null;
        if (backendPref === 'ollama' || backendPref === 'auto') {
          const probe = await probeOllama();
          if (probe.ok) routeReady = 'ollama';
        }
        if (!routeReady && (backendPref === 'bridge' || backendPref === 'auto')) {
          if (c.screenAware && submitBridgePrompt && isBridgeReady()) routeReady = 'bridge';
        }
        if (routeReady) {
          send('mocha:capture-cue', {}); // visible cue: never secret
          const dataUrl = await captureScreenshot();
          if (dataUrl) {
            route = routeReady;
            text = routeReady === 'ollama'
              ? await commentViaOllama(game, dataUrl)
              : await commentViaBridge(game, dataUrl);
          }
        }
      }

      if (text === '__bridge_pending__') {
        limiter.record('[bridge game commentary]');
        emit('bridge-sent', { game: game.game });
        return { delivered: true, route: 'bridge' };
      }
      if (!text) {
        route = 'local';
        text = localQuip(random() < 0.55 ? 'hype' : 'roast');
      }
      const result = deliverQuip(text, game);
      return { ...result, route, text };
    } catch (err) {
      log('tick failed:', err.message);
      return { skipped: 'error', error: err.message };
    } finally {
      inFlight = false;
    }
  }

  function schedule() {
    stopTimer();
    if (stopped || !cfg().gameCommentaryEnabled) return;
    const baseMs = cfg().gameCommentaryIntervalSec * 1000;
    limiter.minGapMs = Math.max(15000, baseMs - 5000);
    limiter.maxPerHour = cfg().gameCommentaryMaxPerHour;
    const jitter = baseMs * (0.85 + random() * 0.3); // ±15% so she feels alive
    timer = setTimeout(async () => {
      await tick().catch(() => {});
      schedule();
    }, jitter);
    if (timer.unref) timer.unref();
  }

  function stopTimer() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  /* Optional own foreground poll (same one-shot PowerShell pattern as the
   * gremlin perch). Prefer coordinator-fed samples; this exists so the
   * module still works if perch polling is off. */
  function pollForegroundOnce() {
    if (stopped || process.platform !== 'win32' || fgProc) return;
    let out = '';
    const proc = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', helperPath,
    ], { windowsHide: true });
    fgProc = proc;
    const killTimer = setTimeout(() => { try { proc.kill(); } catch (_) {} }, 1800);
    proc.stdout.on('data', (d) => { out += d; });
    proc.on('error', () => { clearTimeout(killTimer); fgProc = null; });
    proc.on('close', () => {
      clearTimeout(killTimer);
      fgProc = null;
      try {
        const line = out.trim().split(/\r?\n/).filter(Boolean).pop();
        if (line) notifyForegroundWindow(JSON.parse(line));
      } catch (_) { /* one bad sample is fine */ }
    });
  }

  function start() {
    stopped = false;
    schedule();
    if (deps.ownForegroundPoll && cfg().gameCommentaryEnabled) {
      if (fgTimer) clearInterval(fgTimer);
      fgTimer = setInterval(pollForegroundOnce, 3000);
      if (fgTimer.unref) fgTimer.unref();
      pollForegroundOnce();
    }
    emit('started');
  }

  function stop() {
    stopped = true;
    stopTimer();
    if (fgTimer) { clearInterval(fgTimer); fgTimer = null; }
    if (fgProc) { try { fgProc.kill(); } catch (_) {} fgProc = null; }
    manualSession = null;
  }

  /* Config changed in tray: re-arm timers with new interval/enabled. */
  function refresh() {
    if (stopped) stopped = false;
    schedule();
    if (deps.ownForegroundPoll) {
      if (cfg().gameCommentaryEnabled && !fgTimer) start();
      if (!cfg().gameCommentaryEnabled && fgTimer) {
        clearInterval(fgTimer); fgTimer = null;
      }
    }
    emit('config');
  }

  function startManual(gameName) {
    const name = cleanText(gameName, 60) || (lastForeground && lastForeground.game) || 'a game';
    const spoilerFree = GAME_PATTERNS.some((p) => p.spoilerFree && p.re.test(name));
    manualSession = { game: name, spoilerFree, startedAt: now() };
    emit('manual-started');
    say('Game commentary ON for ' + name + '. I\'m on the couch, Coffee — hype and roasts only, no coaching. 🎮');
    schedule();
    return getState();
  }

  function stopManual() {
    manualSession = null;
    emit('manual-stopped');
    return getState();
  }

  return {
    start, stop, refresh, tick,
    startManual, stopManual,
    notifyForegroundWindow, notifyTyping, notifyReplyText,
    probeOllama, getState,
    // exposed for coordinator/tests
    _limiter: limiter,
    _activeGame: activeGame,
  };
}

/* IPC: mocha:game-commentary-state (invoke), mocha:game-commentary-manual
 * (send {action:'start'|'stop', game}), mocha:game-commentary-now (invoke,
 * force one tick — tray "comment now"). Events out: mocha:game-commentary. */
function registerGameCommentaryIpc(ipcMain, gameCommentary) {
  ipcMain.handle('mocha:game-commentary-state', () => gameCommentary.getState());
  ipcMain.handle('mocha:game-commentary-now', () => gameCommentary.tick());
  ipcMain.on('mocha:game-commentary-manual', (_e, payload) => {
    if (payload && payload.action === 'start') gameCommentary.startManual(payload.game);
    else gameCommentary.stopManual();
  });
}

module.exports = {
  createGameCommentary,
  registerGameCommentaryIpc,
  makeDesktopCapturerCapture,
  DEFAULTS,
  GAME_PATTERNS,
  LOCAL_QUIPS,
  normalizeConfig,
  classifyForegroundWindow,
  detectOutcome,
  buildCommentaryPrompt,
  pickVisionModel,
  parseOllamaReply,
  RateLimiter,
};
