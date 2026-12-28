'use strict';
/* v6.2.1 bounce/dance decoupling — headless tests.
 * Loads the REAL renderer/music.js in a vm with stubbed window/document,
 * a fake clock driving performance.now + setTimeout + rAF, and a stub
 * stage element that records the dance transform + --dance-amp writes.
 * Manual-BPM mode bypasses the classifier (musicConfirmed = running), so
 * a metronome beat exercises the exact gate under test:
 *   dance OFF -> bounce active (transform + amp), dancing NEVER engages,
 *                onDanceStart never fires, and the persisted config patch
 *                keeps musicEnabled=false even while she is listening.
 *   dance ON  -> bounce -> dance escalation exactly as before.
 *   toggle mid-session -> clip winds down, the bounce survives.
 * Plus static wiring checks on renderer.js / main.js.
 * Run: node helpers/test-music-bounce.js */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

let n = 0;
const ok = (c, msg) => { assert(c, msg); n++; console.log('  ok -', msg); };
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

function makeWorld() {
  let T = 0;
  let timerId = 0;
  const timers = new Map(); // id -> { at, fn }
  let rafQ = [];
  const sandbox = {
    console,
    performance: { now: () => T },
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { at: T + Math.max(0, ms || 0), fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    cancelAnimationFrame: () => {},
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; } },
    document: {
      hidden: false,
      activeElement: null,
      addEventListener: () => {},
      createElement: () => ({ style: { setProperty: () => {} }, classList: { add: () => {} } }),
    },
    navigator: {},
    addEventListener: () => {},
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false }),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('renderer/music.js'), sandbox, { filename: 'music.js' });

  function step(ms) {
    const end = T + ms;
    while (T < end) {
      T = Math.min(T + 16, end);
      // fire due timers (metronome ticks schedule their own successors)
      for (;;) {
        let dueId = null; let dueAt = Infinity;
        for (const [id, tm] of timers) if (tm.at <= T && tm.at < dueAt) { dueAt = tm.at; dueId = id; }
        if (dueId === null) break;
        const tm = timers.get(dueId); timers.delete(dueId); tm.fn();
      }
      const q = rafQ; rafQ = [];
      q.forEach((fn) => fn(T));
    }
  }
  return { api: sandbox.window.MochaMusic, step };
}

function makeHost() {
  const classes = new Set();
  const host = {
    maxAmp: 0,
    classList: {
      add: (c) => classes.add(c),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: () => {},
      contains: (c) => classes.has(c),
    },
    style: {
      transform: '',
      props: {},
      setProperty(k, v) {
        this.props[k] = v;
        if (k === '--dance-amp') { const a = parseFloat(v); if (a > host.maxAmp) host.maxAmp = a; }
      },
    },
  };
  return host;
}

async function main() {
  console.log('music bounce/dance decoupling (real music.js, manual BPM)');

  /* ---- Phase A: dance OFF from boot — bounce yes, dance never ---- */
  {
    const { api, step } = makeWorld();
    const host = makeHost();
    let starts = 0; let stops = 0; const patches = [];
    api.init({
      container: host, isBusy: () => false, say: () => {},
      onDanceStart: () => { starts++; }, onDanceStop: () => { stops++; },
      onConfigChange: (p) => patches.push(p),
      sensitivity: 0.6, manualBpm: 120, source: 'manual',
      danceEnabled: false, autoStart: false,
    });
    await api.start('manual');
    step(3000);
    const st = api.getState();
    ok(st.running === true, 'A: module is listening (running) with dance off');
    ok(st.danceEnabled === false, 'A: danceEnabled reports false');
    ok(st.dancing === false && st.clipDancing === false, 'A: dance state NEVER engages with dance off');
    ok(starts === 0, 'A: onDanceStart never fired');
    ok(st.bouncing === true, 'A: state reports bouncing');
    ok(host.maxAmp > 5, 'A: bounce amplitude reached dance-level range (max --dance-amp ' + host.maxAmp.toFixed(1) + 'px)');
    ok(typeof host.style.transform === 'string' && host.style.transform.includes('translate3d'),
      'A: host transform is bouncing to the beat');
    ok(patches.length > 0 && patches[patches.length - 1].musicEnabled === false,
      'A: persisted patch keeps musicEnabled=false (dance gate) while running');

    /* ---- Phase B: flip dance ON — escalation exactly as before ---- */
    api.setDanceEnabled(true);
    step(1500);
    const stB = api.getState();
    ok(stB.dancing === true && stB.clipDancing === true, 'B: dance engages once the toggle flips on');
    ok(starts === 1, 'B: onDanceStart fired exactly once');
    ok(patches[patches.length - 1].musicEnabled === true, 'B: persisted patch flips musicEnabled=true');

    /* ---- Phase C: flip OFF mid-session — clip rests, bounce survives ---- */
    api.setDanceEnabled(false);
    step(4000);
    const stC = api.getState();
    ok(stC.dancing === false && stC.clipDancing === false, 'C: dance state + clip fully wound down');
    ok(stops >= 1, 'C: onDanceStop fired for the wind-down');
    host.maxAmp = 0;
    step(1200);
    ok(api.getState().dancing === false && starts === 1, 'C: still no dance after toggle off');
    ok(host.maxAmp > 5 && host.style.transform.includes('translate3d'),
      'C: bounce is STILL active after dance was turned off (max amp ' + host.maxAmp.toFixed(1) + 'px)');
    api.destroy();
  }

  /* ---- Phase D: no danceEnabled opt — default is dance ON, as today ---- */
  {
    const { api, step } = makeWorld();
    const host = makeHost();
    let starts = 0;
    api.init({
      container: host, isBusy: () => false, say: () => {},
      onDanceStart: () => { starts++; }, onDanceStop: () => {},
      sensitivity: 0.6, manualBpm: 120, source: 'manual', autoStart: false,
    });
    await api.start('manual');
    step(2000);
    const st = api.getState();
    ok(st.danceEnabled === true, 'D: danceEnabled defaults to true');
    ok(st.dancing === true && starts === 1, 'D: default path still escalates bounce -> dance');
    api.destroy();
  }

  /* ---- Static wiring ---- */
  console.log('wiring (static)');
  const msrc = read('renderer/music.js');
  ok(/function setDanceEnabled\(/.test(msrc) && /setDanceEnabled,/.test(msrc),
    'music.js exposes setDanceEnabled on the public API');
  ok(/musicEnabled: S\.danceEnabled/.test(msrc),
    'music.js persists musicEnabled as the DANCE gate, not running state');
  const rsrc = read('renderer/renderer.js');
  ok(rsrc.includes('danceEnabled: music.enabled !== false'),
    'renderer passes the persisted toggle into music init as danceEnabled');
  ok(rsrc.includes("action === 'dance'") && rsrc.includes('MochaMusic.setDanceEnabled'),
    "renderer routes the 'dance' IPC action to setDanceEnabled");
  const main = read('main.js');
  const tStart = main.indexOf('function toggleMusicDance()');
  const tEnd = main.indexOf('/* ----------', tStart);
  const tBody = main.slice(tStart, tEnd > tStart ? tEnd : tStart + 1200);
  ok(tBody.includes("action: 'dance'") && !tBody.includes("action: 'stop'"),
    'tray toggle flips the dance gate; it no longer stops capture');
  const pIdx = main.indexOf("if (key === 'musicEnabled') {");
  ok(pIdx > 0 && main.slice(pIdx, pIdx + 700).includes("action: 'dance'"),
    'privacy toggle drives the dance gate too (master pause stays the hard stop)');

  console.log(`music-bounce: ${n}/${n} pass`);
}

main().catch((err) => { console.error(err); process.exit(1); });
