'use strict';
/*
 * Mocha Desktop — idea batch R (renderer-only).
 * ---------------------------------------------------------------------------
 * 1.  Typing Bongo Mocha — keystrokes in #prompt alternate left/right paw
 *     taps on a little bongo on stage, rate-limited to one tap / 75ms.
 * 2.  Head-pat zones — invisible click (not drag) zones over head/cheek.
 *     A pat bursts hearts, squishes the clip, flusters the filter and
 *     speaks a quip through the renderer's existing showSpeech (exposed
 *     as window.MochaIdeasBridge by renderer.js). The pat click is
 *     consumed so the stage's generic click-quip does not double-fire.
 * 8b. Top bar fade — pure CSS (ideas-r.css): bubble header text sits at
 *     low opacity until the bubble is hovered / focus-within.
 * 10. Emotion expressions — keyword sentiment classifier over every text
 *     that reaches setMessage/showSpeech (renderer.js forwards both to
 *     onText). Applies emo-{hype,love,annoyed,sad,proud} to #stage for
 *     ~3.5s: overlay glyph + filter/animation variant per emotion.
 * 11. Lip-sync — REMOVED in v5.5.11 (mouth overlay verdict; see the
 *     section note below). No toggle remains.
 * 4a'. Random eating — renderer interval loop (no main behavior-timer
 *     hook reaches the renderer for this): every 20s it rolls, with a
 *     >=3min cooldown and a random 90–210s target gap, gated on document
 *     visibility, perf-mode/DND (bridge), not busy/typing/dragging, not
 *     speaking and not music-dancing. Shows a ramen/burger prop with a
 *     chew animation + nom quips via showSpeech for ~4.2s.
 *
 * Everything degrades silently if the bridge or voice engines are absent.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const bridge = () => window.MochaIdeasBridge || null;
  function say(text) {
    const b = bridge();
    if (b && typeof b.showSpeech === 'function') b.showSpeech(text);
  }
  function isDnd() { const b = bridge(); return !!(b && b.isDnd && b.isDnd()); }
  function isBusy() {
    const b = bridge();
    if (b && b.isBusy) return !!b.isBusy();
    const p = $('prompt');
    return !!(p && (document.activeElement === p || p.value.trim()));
  }

  /* ================= 10. Emotion expressions ================= */
  // Order matters: first matching bank wins, so the more specific /
  // higher-signal emotions are checked before generic hype words.
  const EMOTIONS = [
    ['annoyed', ['put me down', 'disrespect', 'not luggage', "i'm dizzy",
      'dizzy.', 'ugh', 'annoyed', 'excuse me??', 'rude', 'stop dragging']],
    ['sad', ['goodnight', 'sleepy', 'sorry', 'missed you', 'lonely',
      "i'm tired", 'so tired', 'cry', 'sad', 'rest up', 'go lay down']],
    ['love', ['love you', '♡', '❤', 'heart', 'adore', 'cute', 'adorable',
      'handsome', 'compliments', 'missed you']],
    ['proud', ['handled', 'nailed', 'proud', 'made it look easy',
      "that's handled", 'all set', 'done and done', 'your girl']],
    ['hype', ['recruiter', 'we ball', 'confetti', 'dance', 'boom',
      "let's go", 'lets go', 'turn it up', 'the drop', 'parade',
      'incoming', 'not a drill', '!!']],
  ];
  const EMO_GLYPHS = {
    hype: '✦ ✧ ✦', love: '♡ ♡ ♡', annoyed: '💢',
    sad: '💧', proud: '👑 ✦',
  };
  let emoTimer = null;
  let lastEmoText = '';
  let lastEmoAt = 0;
  function classifyEmotion(text) {
    const t = ' ' + String(text || '').toLowerCase() + ' ';
    // ALL-CAPS shouting of 4+ letters reads as hype when nothing else hit.
    for (const [name, keys] of EMOTIONS) {
      if (keys.some((k) => t.includes(k))) return name;
    }
    if (/\b[A-Z]{4,}\b/.test(String(text || '')) || /!{2,}/.test(String(text || ''))) {
      return 'hype';
    }
    return null;
  }
  function onText(text) {
    const now = Date.now();
    const clean = String(text || '').trim();
    // setMessage + showSpeech both fire for one reply: dedupe repeats.
    if (!clean || (clean === lastEmoText && now - lastEmoAt < 2500)) return;
    lastEmoText = clean; lastEmoAt = now;
    const emo = classifyEmotion(clean);
    const stage = $('stage'); if (!stage || !emo) return;
    const overlay = $('emo-overlay');
    stage.classList.remove('emo-hype', 'emo-love', 'emo-annoyed', 'emo-sad', 'emo-proud');
    void stage.offsetWidth;
    stage.classList.add('emo-' + emo);
    if (overlay) overlay.textContent = EMO_GLYPHS[emo] || '✦';
    clearTimeout(emoTimer);
    emoTimer = setTimeout(() => stage.classList.remove('emo-' + emo), 3500);
  }

  /* ================= 1. Typing bongo ================= */
  const BONGO_MIN_MS = 75;
  let bongoSide = 0; // 0 = left, 1 = right
  let bongoLast = 0;
  let bongoHideTimer = null;
  function bongoTap() {
    const now = Date.now();
    if (now - bongoLast < BONGO_MIN_MS) return; // rate limit
    bongoLast = now;
    const stage = $('stage'); if (!stage) return;
    bongoSide = 1 - bongoSide;
    stage.classList.add('bongo-on');
    stage.classList.remove('bongo-l', 'bongo-r');
    void stage.offsetWidth; // restart the bob animation each tap
    stage.classList.add(bongoSide ? 'bongo-r' : 'bongo-l');
    clearTimeout(bongoHideTimer);
    bongoHideTimer = setTimeout(() => {
      stage.classList.remove('bongo-on', 'bongo-l', 'bongo-r');
    }, 650);
  }
  function initBongo() {
    const prompt = $('prompt'); if (!prompt) return;
    // 'input' fires for typed chars, paste and dictation inserts alike;
    // keydown additionally catches Backspace/Delete holds.
    prompt.addEventListener('input', bongoTap);
    prompt.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' || e.key === 'Delete') bongoTap();
    });
  }

  /* ================= 2. Head-pat zones ================= */
  const PAT_QUIPS = [
    '…okay that was kinda nice. Do it again. ♡',
    'Pat received. Rent in compliments: PAID. ♡',
    'Hey— hands— okay fine, I like it. ♡',
    'I am being so brave about the head pats right now.',
    'Cheek pat?? COFFEE. …continue. ♡',
    'Pats logged. Morale +10. Bangs: unbothered.',
  ];
  let patIdx = Math.floor(Math.random() * PAT_QUIPS.length);
  let patAt = 0; // last pat timestamp; renderer stage-click consults it
  let patZoneDown = null; // {x, y, t} while a press starts inside a zone
  function doPat(zoneEl) {
    const stage = $('stage'); if (!stage) return;
    patAt = Date.now();
    stage.classList.remove('patted', 'flustered');
    void stage.offsetWidth;
    stage.classList.add('patted', 'flustered');
    setTimeout(() => stage.classList.remove('patted'), 580);
    setTimeout(() => stage.classList.remove('flustered'), 2200);
    // Hearts burst from the zone's centre.
    const hearts = $('pat-hearts');
    if (hearts && zoneEl) {
      const sr = stage.getBoundingClientRect();
      const zr = zoneEl.getBoundingClientRect();
      const cx = ((zr.left + zr.width / 2 - sr.left) / sr.width) * 100;
      const cy = ((zr.top + zr.height / 2 - sr.top) / sr.height) * 100;
      for (let i = 0; i < 7; i += 1) {
        const h = document.createElement('span');
        h.className = 'pat-heart';
        h.textContent = i % 3 === 2 ? '✦' : '♡';
        h.style.left = (cx + (Math.random() * 14 - 7)) + '%';
        h.style.top = (cy + (Math.random() * 8 - 4)) + '%';
        h.style.fontSize = (13 + Math.random() * 12) + 'px';
        h.style.animationDelay = (i * 55) + 'ms';
        hearts.appendChild(h);
        setTimeout(() => h.remove(), 1600);
      }
    }
    if (!isDnd()) {
      say(PAT_QUIPS[patIdx % PAT_QUIPS.length]);
      patIdx += 1;
    }
  }
  function initPats() {
    for (const id of ['pat-head', 'pat-cheek']) {
      const zone = $(id); if (!zone) continue;
      // Record the press; the pat fires on mouseup only if the pointer
      // stayed within 6px and 500ms (a click, not a drag — drags keep
      // flowing to the stage's own drag physics untouched).
      zone.addEventListener('mousedown', (e) => {
        patZoneDown = { x: e.screenX, y: e.screenY, t: Date.now(), zone };
      });
      zone.addEventListener('mouseup', (e) => {
        if (!patZoneDown || patZoneDown.zone !== zone) return;
        const moved = Math.abs(e.screenX - patZoneDown.x)
          + Math.abs(e.screenY - patZoneDown.y);
        const dt = Date.now() - patZoneDown.t;
        patZoneDown = null;
        if (moved < 6 && dt < 500) doPat(zone);
      });
    }
    // Bubble phase (window is last): the zone's own mouseup handler reads
    // patZoneDown first, then this clears any press released off-zone.
    window.addEventListener('mouseup', () => { patZoneDown = null; });
  }
  // renderer.js stage onClick calls this first: a pat that just fired
  // (same mouseup, <=800ms ago) replaces the generic click quip/burst.
  function consumePat() {
    if (Date.now() - patAt < 800) { patAt = 0; return true; }
    return false;
  }

  /* ================= 11. Lip-sync: REMOVED in v5.5.11 =================
   * Coffee's verdict: the mouth overlay was "just a random circle that
   * moves" — it never tracked her real mouth. Real lip movement needs
   * rigged/layered art, not overlays. Do not re-attempt with shapes.
   * voiceSpeaking() below survives: the eating gate uses it. */

  function voiceSpeaking() {
    try {
      if (window.mochaVoiceLocal
          && window.mochaVoiceLocal.getState().speaking) return true;
    } catch (_) {}
    try {
      if (window.MochaVoice && window.MochaVoice.getState().speaking) return true;
    } catch (_) {}
    try {
      if (window.speechSynthesis && window.speechSynthesis.speaking) return true;
    } catch (_) {}
    return false;
  }
  /* ================= 4a'. Random eating ================= */
  const EATS = [
    { prop: '🍜', name: 'ramen', quips: [
      'Ramen break. Slurping is a skill, watch and learn.',
      'This ramen? Elite. The broth understands me.'] },
    { prop: '🍔', name: 'burger', quips: [
      'Burger acquired. Do not perceive my burger technique.',
      'One burger, zero regrets. Chef Mocha did that.'] },
  ];
  let eatIdx = Math.floor(Math.random() * EATS.length);
  let lastEatAt = 0;
  let nextEatAt = Date.now() + 60000 + Math.random() * 90000; // 1–2.5 min in
  let eatTimer = null;
  function eatingAllowed() {
    if (document.hidden) return false;
    if (document.body.classList.contains('perf-mode')) return false;
    if (isDnd() || isBusy()) return false;
    if (voiceSpeaking()) return false;
    const stage = $('stage');
    if (stage && stage.classList.contains('mocha-dancing')) return false;
    if (stage && stage.classList.contains('eating')) return false;
    return true;
  }
  function doEat() {
    const stage = $('stage'); if (!stage) return;
    const eat = EATS[eatIdx % EATS.length]; eatIdx += 1;
    const prop = $('eat-prop'); if (prop) prop.textContent = eat.prop;
    stage.classList.add('eating');
    lastEatAt = Date.now();
    say(eat.quips[Math.floor(Math.random() * eat.quips.length)]);
    setTimeout(() => { if (stage.classList.contains('eating')) say('nom nom nom ♡'); }, 2100);
    clearTimeout(eatTimer);
    eatTimer = setTimeout(() => {
      stage.classList.remove('eating');
      nextEatAt = Date.now() + 90000 + Math.random() * 120000; // 1.5–3.5 min
    }, 4200);
  }
  setInterval(() => {
    if (Date.now() < nextEatAt) return;
    if (Date.now() - lastEatAt < 180000) return; // >=3 min cooldown
    if (!eatingAllowed()) { nextEatAt = Date.now() + 20000; return; }
    doEat();
  }, 5000);

  /* ================= boot ================= */
  function initMainEvents() {
    if (!window.mocha || !window.mocha.on) return;
    // Inner thoughts (8a): faint thought bubble, auto-fades.
    window.mocha.on('mocha:thought', (p) => {
      const stage = $('stage'); if (!stage || !p || !p.text) return;
      let el = $('thought-bubble');
      if (!el) {
        el = document.createElement('div');
        el.id = 'thought-bubble';
        stage.appendChild(el);
      }
      el.textContent = '💭 ' + p.text;
      el.classList.add('show');
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove('show'), 6000);
    });
    // We got mail (modified-5): envelope burst.
    window.mocha.on('mocha:mail', (p) => {
      const stage = $('stage'); if (!stage) return;
      let el = $('mail-burst');
      if (!el) {
        el = document.createElement('div');
        el.id = 'mail-burst';
        stage.appendChild(el);
      }
      el.textContent = '💌 we got mail!';
      el.classList.add('show');
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove('show'), 3500);
      say('We got mail 💌 ' + ((p && p.label) || ''));
    });
    // Voice interruption (12): stop renderer TTS immediately.
    window.mocha.on('mocha:voice-interrupt', () => {
      try { if (window.MochaVoice && MochaVoice.stop) MochaVoice.stop(); } catch (_) {}
      try { if (window.mochaVoiceLocal && mochaVoiceLocal.stopSpeaking) mochaVoiceLocal.stopSpeaking(); } catch (_) {}
      try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch (_) {}
    });
  }
  function init() { initBongo(); initPats(); initMainEvents(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else { init(); }

  window.MochaIdeasR = {
    onText, classifyEmotion, consumePat, bongoTap, doPat, doEat,
    _test: { classifyEmotion, eatingAllowed, voiceSpeaking },
  };
})();
