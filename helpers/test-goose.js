'use strict';
/* Headless tests: node helpers/test-goose.js
 * GOOSE MODE (idea 3): opt-in only, OFF by default, visual-only safety. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const G = require('../renderer/goose.js');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

// Defaults: cadence is the spec'd 3–7 minutes, never faster.
ok(G.DEFAULT_MIN_MS === 3 * 60000 && G.DEFAULT_MAX_MS === 7 * 60000, 'default cadence 3-7 min');
for (let i = 0; i < 200; i += 1) {
  const d = G.nextDelayMs(G.DEFAULT_MIN_MS, G.DEFAULT_MAX_MS);
  ok(d >= G.DEFAULT_MIN_MS && d <= G.DEFAULT_MAX_MS, 'delay in range');
}
ok(G.nextDelayMs(0, 0) >= 30000, 'delay floor clamps sane');

// Beats are exactly the five spec'd kinds.
ok(JSON.stringify(G.BEAT_KINDS) === JSON.stringify(
  ['chase', 'dragProp', 'paws', 'steal', 'honk']), 'beat kinds');

// Gating: disabled gates everything; any single gate blocks a beat.
ok(G.isGooseGated({ enabled: false }) === true, 'off by default gates all');
ok(G.isGooseGated({}) === true, 'missing enabled gates all');
ok(G.isGooseGated({ enabled: true }) === false, 'enabled + clear gates fires');
for (const k of ['dnd', 'perf', 'gaming', 'typing', 'busy', 'bossHidden', 'hidden', 'beatActive']) {
  ok(G.isGooseGated({ enabled: true, [k]: true }) === true, 'gate blocks: ' + k);
}

// A fresh instance is disabled and stays disabled without explicit opt-in.
const g = new G.MochaGoose();
ok(g.enabled === false && g.getState().enabled === false, 'instance defaults OFF');
ok(g.setEnabled(true) === true && g.setEnabled(false) === false, 'explicit toggle works');
ok(g.setEnabled(1) === false && g.setEnabled('true') === false, 'only literal true opts in');

// Static safety invariants over the sources.
const gooseSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'goose.js'), 'utf8');
ok(!/getCursorScreenPoint|robotjs|nut\.js|SendInput|powershell/i.test(gooseSrc),
  'goose.js holds no real-cursor / native-input API');
ok(!/cursor\s*:\s*none/.test(gooseSrc)
  && !/cursor\s*:\s*none/.test(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'goose.css'), 'utf8')),
  'real cursor is never hidden');
ok(!/moveWindowTo|gremlinMoveTo/.test(gooseSrc), 'goose never moves any window');
ok(/pointer-events: none/.test(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'goose.css'), 'utf8')),
  'overlay never intercepts input');

const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
ok(/gooseModeEnabled: false/.test(mainSrc), 'main DEFAULT_CONFIG goose OFF');
ok(/Goose mode \(chaos\)/.test(mainSrc) && /⚠️/.test(mainSrc), 'tray toggle carries warning label');
ok(/'gooseModeEnabled'\]/.test(mainSrc) && /mocha:goose-config/.test(mainSrc),
  'setPrivacyToggle persists + pushes goose config');
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
ok(cfg.gooseModeEnabled === false, 'shipped config.json goose OFF');

const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
ok(/initGooseModule\(init\.goose/.test(rendererSrc)
  && /enabled: goose\.enabled === true/.test(rendererSrc), 'renderer strict opt-in wiring');
const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
ok(/goose\.css/.test(indexSrc) && /goose\.js/.test(indexSrc), 'index.html loads goose assets');

console.log(`goose-mode: ${n}/${n} pass`);
