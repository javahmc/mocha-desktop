'use strict';
/*
 * Mocha startup hero overlay (renderer).
 * Main loads hero.html, then sends 'mocha:hero' with:
 *   { clipUrl, placeholder, placeholderUrl, greeting?, title? }
 * clipUrl is a file:// URL to the assigned startup-hero render, or null —
 * then placeholderUrl (the built-in waking clip) plays instead.
 * Plays ONCE (never loops), fades in over steam/sparkle particles, and
 * ends on video end, click, or Esc -> window.mocha.heroDone().
 * Hard safety: a 12s timer from page load ends it no matter what —
 * this overlay can never trap Coffee.
 */
(function () {
  var SAFETY_MS = 12000;
  var stage = document.getElementById('stage');
  var video = document.getElementById('hero-video');
  var greetingEl = document.getElementById('greeting');
  var titleEl = document.getElementById('title');
  var canvas = document.getElementById('particles');
  var ctx = canvas.getContext('2d');

  var done = false;
  var started = false;
  var rafId = null;
  var safetyTimer = null;
  var fallbackUrl = null; // placeholderUrl, if the hero clip fails to load

  function defaultGreeting() {
    var h = new Date().getHours();
    if (h < 5) return 'Still up? I kept the desktop warm for you.';
    if (h < 12) return 'Morning, Coffee. I woke up cute, obviously.';
    if (h < 18) return 'There he is. Missed you.';
    return 'Evening, Coffee. Cozy hours?';
  }

  /* ---------------- particles: rising steam + twinkling sparkles -------- */
  var steam = [];
  var sparkles = [];
  var W = 0;
  var H = 0;

  function resize() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function spawnSteam() {
    return {
      x: W / 2 + (Math.random() - 0.5) * W * 0.22,
      y: H * (0.78 + Math.random() * 0.15),
      r: 26 + Math.random() * 54,
      vy: 0.35 + Math.random() * 0.65,
      sway: Math.random() * Math.PI * 2,
      swaySpeed: 0.008 + Math.random() * 0.014,
      life: 0,
      maxLife: 260 + Math.random() * 220,
    };
  }
  function spawnSparkle() {
    return {
      x: Math.random() * W,
      y: Math.random() * H * 0.92,
      r: 3 + Math.random() * 7,
      phase: Math.random() * Math.PI * 2,
      speed: 0.03 + Math.random() * 0.05,
      hue: Math.random() < 0.55 ? '255,143,199' : (Math.random() < 0.5 ? '201,184,255' : '168,216,255'),
      drift: (Math.random() - 0.5) * 0.25,
    };
  }
  function drawSparkle(s, alpha) {
    ctx.save();
    ctx.translate(s.x, s.y);
    ctx.fillStyle = 'rgba(' + s.hue + ',' + alpha.toFixed(3) + ')';
    ctx.beginPath();
    // Four-point Y2K star.
    ctx.moveTo(0, -s.r);
    ctx.quadraticCurveTo(0, 0, s.r, 0);
    ctx.quadraticCurveTo(0, 0, 0, s.r);
    ctx.quadraticCurveTo(0, 0, -s.r, 0);
    ctx.quadraticCurveTo(0, 0, 0, -s.r);
    ctx.fill();
    ctx.restore();
  }
  function tick() {
    if (done) return;
    ctx.clearRect(0, 0, W, H);

    for (var i = 0; i < steam.length; i++) {
      var p = steam[i];
      p.life++;
      p.y -= p.vy;
      p.sway += p.swaySpeed;
      p.x += Math.sin(p.sway) * 0.6;
      p.r += 0.12;
      var t = p.life / p.maxLife;
      var alpha = Math.sin(Math.min(t, 1) * Math.PI) * 0.10;
      if (alpha > 0.003) {
        var grad = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r);
        grad.addColorStop(0, 'rgba(255,240,248,' + alpha.toFixed(3) + ')');
        grad.addColorStop(1, 'rgba(255,240,248,0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
      if (p.life >= p.maxLife || p.y < -p.r) steam[i] = spawnSteam();
    }

    for (var j = 0; j < sparkles.length; j++) {
      var s = sparkles[j];
      s.phase += s.speed;
      s.x += s.drift;
      s.y -= 0.12;
      if (s.y < -12 || s.x < -12 || s.x > W + 12) { sparkles[j] = spawnSparkle(); continue; }
      var twinkle = (Math.sin(s.phase) + 1) / 2;
      drawSparkle(s, 0.12 + twinkle * 0.75);
    }

    rafId = requestAnimationFrame(tick);
  }
  function startParticles() {
    resize();
    steam = [];
    sparkles = [];
    for (var i = 0; i < 26; i++) {
      var p = spawnSteam();
      p.life = Math.random() * p.maxLife; // pre-warm so steam is already curling
      p.y -= p.life * p.vy * 0.7;
      steam.push(p);
    }
    for (var j = 0; j < 42; j++) sparkles.push(spawnSparkle());
    if (!rafId) rafId = requestAnimationFrame(tick);
  }

  /* ---------------- ending: always reachable, never traps --------------- */
  function finish() {
    if (done) return;
    done = true;
    clearTimeout(safetyTimer);
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
    try { video.pause(); } catch (e) { /* already gone */ }
    stage.classList.remove('visible');
    stage.classList.add('leaving');
    // Let the fade actually play, then tell main to close the window.
    setTimeout(function () {
      try {
        if (window.mocha && typeof window.mocha.heroDone === 'function') {
          window.mocha.heroDone();
        }
      } catch (e) { /* main will close us on its own timeout */ }
    }, 340);
  }

  stage.addEventListener('click', finish);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' || e.key === 'Esc' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      finish();
    }
  });
  window.addEventListener('resize', resize);
  video.addEventListener('ended', finish);
  video.addEventListener('error', function () {
    if (done) return;
    // Hero clip broken/missing -> try the placeholder once, else bow out.
    if (fallbackUrl && video.src !== fallbackUrl) {
      var url = fallbackUrl;
      fallbackUrl = null;
      playClip(url);
    } else if (started) {
      finish();
    }
  });

  /* ---------------- playback --------------------------------------------- */
  function playClip(url) {
    video.loop = false;
    video.src = url;
    var attempt = function () {
      var p = video.play();
      if (p && p.catch) {
        p.catch(function () {
          // Autoplay-with-sound refused: mute and retry so she still plays.
          video.muted = true;
          var retry = video.play();
          if (retry && retry.catch) retry.catch(function () { finish(); });
        });
      }
    };
    video.addEventListener('playing', function onPlaying() {
      video.removeEventListener('playing', onPlaying);
      video.classList.add('playing');
    });
    attempt();
  }

  function start(payload) {
    if (started || done) return;
    started = true;
    payload = payload || {};
    if (payload.title) titleEl.textContent = payload.title;
    greetingEl.textContent = payload.greeting || defaultGreeting();
    fallbackUrl = payload.placeholderUrl || null;

    stage.classList.add('visible');
    startParticles();
    try { stage.focus(); } catch (e) { /* click/Esc still work document-wide */ }

    var url = payload.clipUrl || payload.placeholderUrl || null;
    if (url) {
      if (payload.clipUrl && payload.placeholderUrl) fallbackUrl = payload.placeholderUrl;
      else fallbackUrl = null;
      playClip(url);
    } else {
      // No clip at all: brief title-card moment, then out of the way.
      setTimeout(finish, 2600);
    }
  }

  // Safety net starts at load, before any payload — 12s and we're gone.
  safetyTimer = setTimeout(finish, SAFETY_MS);

  if (window.mocha && typeof window.mocha.on === 'function') {
    try {
      window.mocha.on('mocha:hero', start);
    } catch (e) { /* fall through to the no-payload title card */ }
  }
  // If main never sends a payload, still greet briefly instead of
  // sitting on a blank overlay until the safety timer.
  setTimeout(function () { if (!started) start({ placeholder: true }); }, 900);
})();
