'use strict';
/* v6.1.0 regression: fullscreen ambient scenes rendered as frozen
 * stills because the GPU wallpaper layer (healthy) covered the stage
 * with the scene's poster texture while boot paused every scene
 * video. The coordinator rule under test: a video-backed scene owns
 * the stage (its <video> plays, GL uncovered); GL only covers
 * still-backed scenes (named mp4 missing -> video element errors).
 * Loads renderer/ambient.js in a vm with a stub DOM + stub
 * MochaWallpaperGL and drives boot + scene switches + the video
 * elements' canplay/error events. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function ok(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}

/* ---------------- stub DOM ---------------- */
function makeEl(tag) {
  const el = {
    tagName: (tag || 'div').toUpperCase(),
    children: [], parent: null,
    style: {}, dataset: {}, className: '',
    textContent: '', hidden: false, width: 300, height: 150,
    offsetWidth: 100, paused: true, currentTime: 0, _listeners: {},
  };
  const classes = new Set();
  el.classList = {
    add: (...cs) => cs.forEach((c) => classes.add(c)),
    remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    toggle: (c, force) => {
      const on = force === undefined ? !classes.has(c) : !!force;
      if (on) classes.add(c); else classes.delete(c);
      return on;
    },
    contains: (c) => classes.has(c),
  };
  el.appendChild = (c) => { c.parent = el; el.children.push(c); return c; };
  el.remove = () => {
    if (el.parent) {
      const i = el.parent.children.indexOf(el);
      if (i >= 0) el.parent.children.splice(i, 1);
      el.parent = null;
    }
  };
  el.addEventListener = (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); };
  el.removeEventListener = () => {};
  el.dispatch = (t) => { (el._listeners[t] || []).slice().forEach((fn) => fn({})); };
  el.setAttribute = () => {};
  el.getAttribute = () => null;
  el.contains = (other) => {
    let n = other;
    while (n) { if (n === el) return true; n = n.parent; }
    return false;
  };
  el.closest = (sel) => {
    let n = el;
    while (n) {
      if (sel === '.layer' && n.classList && n.classList.contains('layer')) return n;
      n = n.parent;
    }
    return null;
  };
  el.getContext = () => new Proxy({}, { get: (t, k) => (k === 'canvas' ? el : () => {}) });
  el.play = () => { el.paused = false; return Promise.resolve(); };
  el.pause = () => { el.paused = true; };
  el.load = () => {};
  return el;
}

function walk(root, out) {
  out.push(root);
  (root.children || []).forEach((c) => walk(c, out));
  return out;
}
function matches(el, sel) {
  if (sel === '.layer video') return el.tagName === 'VIDEO' && !!el.closest('.layer');
  if (sel === '.layer.visible video') {
    const l = el.closest('.layer');
    return el.tagName === 'VIDEO' && !!l && l.classList.contains('visible');
  }
  if (sel === '.layer') return el.classList && el.classList.contains('layer');
  return false;
}

function buildWorld(glInitResult) {
  const byId = {};
  const root = makeEl('body');
  const document = {
    body: root,
    getElementById: (id) => {
      if (!byId[id]) { byId[id] = makeEl(id === 'particles' ? 'canvas' : 'div'); byId[id].id = id; root.appendChild(byId[id]); }
      return byId[id];
    },
    createElement: (tag) => makeEl(tag),
    querySelectorAll: (sel) => walk(root, []).filter((el) => matches(el, sel)),
    querySelector: (sel) => {
      if (sel === '#stage.mwgl-active') {
        const st = byId.stage;
        return st && st.classList.contains('mwgl-active') ? st : null;
      }
      return null;
    },
    addEventListener: () => {},
    hidden: false,
  };
  // stage + layers exist in ambient.html from the start
  const stage = document.getElementById('stage');
  const layerA = document.getElementById('layerA');
  const layerB = document.getElementById('layerB');
  layerA.classList.add('layer'); layerB.classList.add('layer');
  layerA.classList.add('visible');
  stage.appendChild(layerA); stage.appendChild(layerB);

  const glCalls = { setEnabled: [], setScene: [] };
  const glState = { inited: true, failed: false, running: true, fps: 60 };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Error,
    document,
    location: { pathname: '/renderer/ambient.html' },
    localStorage: {
      _m: {},
      getItem(k) { return this._m[k] || null; },
      setItem(k, v) { this._m[k] = String(v); },
      removeItem(k) { delete this._m[k]; },
    },
    fetch: () => Promise.reject(new Error('offline in test')),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    Image: class { constructor() { this._l = {}; } addEventListener() {} set src(v) { this._src = v; } get src() { return this._src; } },
    MochaWallpaperGL: {
      init: () => glInitResult,
      getState: () => ({ ...glState, failed: glInitResult.failed === true }),
      setEnabled: (on) => { glCalls.setEnabled.push(on); glState.running = !!on; },
      setScene: (id) => { glCalls.setScene.push(id); },
      setParticles: () => {}, setMusic: () => {}, setCursor: () => {}, setFace: () => {},
      destroy: () => { glState.inited = false; },
    },
    innerWidth: 1920, innerHeight: 1080,
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  return { sandbox, document, stage, glCalls, glState };
}

async function run() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'ambient.js'), 'utf8');

  /* --- world 1: GL healthy --- */
  const w = buildWorld({ failed: false });
  vm.createContext(w.sandbox);
  vm.runInContext(src, w.sandbox, { filename: 'ambient.js' });
  await new Promise((r) => setTimeout(r, 30)); // let async boot settle

  const videos = () => w.document.querySelectorAll('.layer video');
  // Boot scene = cheeks (video-backed). GL must NOT cover it and the
  // scene video must be playing.
  ok('boot: cheeks video present', videos().length >= 1);
  ok('boot: stage NOT GL-covered for video-backed cheeks', !w.stage.classList.contains('mwgl-active'));
  ok('boot: stage marked gl-dom', w.stage.classList.contains('gl-dom'));
  ok('boot: GL render loop stopped for video scene', w.glCalls.setEnabled[w.glCalls.setEnabled.length - 1] === false);
  const cheeksVid = videos().find((v) => (v.src || '').includes('ambient-cheeks'));
  ok('boot: cheeks video playing', !!cheeksVid && cheeksVid.paused === false);

  // canplay settles it as video-backed: still uncovered, still playing.
  cheeksVid.dispatch('canplay');
  ok('canplay: still uncovered', !w.stage.classList.contains('mwgl-active'));
  ok('canplay: cheeks video still playing', cheeksVid.paused === false);

  // Switch to rain (named mp4 does not ship -> video errors ->
  // still-backed -> GL covers).
  w.sandbox.__noop = 0; // (context sanity)
  vm.runInContext('showScene(SCENES.findIndex((s) => s.id === "rain"))', w.sandbox);
  const rainVid = videos().find((v) => (v.src || '').includes('ambient-rain'));
  ok('rain: video element created (pending)', !!rainVid);
  rainVid.dispatch('error');
  ok('rain error: video removed', !videos().some((v) => (v.src || '').includes('ambient-rain')));
  ok('rain error: GL covers the still-backed scene', w.stage.classList.contains('mwgl-active'));
  ok('rain error: GL render loop running', w.glCalls.setEnabled[w.glCalls.setEnabled.length - 1] === true);
  ok('rain error: GL scene set to rain', w.glCalls.setScene[w.glCalls.setScene.length - 1] === 'rain');

  // Switch to bedroom (Coffee's reported scene): video must play.
  vm.runInContext('showScene(SCENES.findIndex((s) => s.id === "bedroom"))', w.sandbox);
  const bedVid = videos().find((v) => (v.src || '').includes('ambient-bedroom'));
  ok('bedroom: video element created', !!bedVid);
  ok('bedroom: stage uncovered', !w.stage.classList.contains('mwgl-active'));
  ok('bedroom: video playing (not paused by GL)', !!bedVid && bedVid.paused === false);
  bedVid.dispatch('canplay');
  ok('bedroom canplay: video fades in over the still', bedVid.style.opacity === '1');
  ok('bedroom canplay: still uncovered + playing', !w.stage.classList.contains('mwgl-active') && bedVid.paused === false);

  /* --- world 2: GL failed at init --- */
  const w2 = buildWorld({ failed: true });
  // failed GL reports failed via getState in the coordinator
  w2.glState.failed = true;
  vm.createContext(w2.sandbox);
  vm.runInContext(src, w2.sandbox, { filename: 'ambient.js' });
  await new Promise((r) => setTimeout(r, 30));
  const v2 = w2.document.querySelectorAll('.layer video');
  ok('GL failed: no cover', !w2.stage.classList.contains('mwgl-active'));
  ok('GL failed: scene video playing', v2.length >= 1 && v2[0].paused === false);

  if (failures) { console.error(failures + ' failures'); process.exit(1); }
  console.log('ambient-gl-cover: all pass');
  process.exit(0);
}

run().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
