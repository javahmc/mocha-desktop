'use strict';
/* v6.1.4 dance rotation toggles — headless tests.
 * - Functional: the pet renderer's ACTUAL draw code (DANCE_LANES through
 *   danceState, extracted from renderer.js and eval'd with stubs) —
 *   a disabled dance is never drawn, danceState() re-draws off a
 *   freshly disabled pick, and a lane with every dance disabled falls
 *   back to its full pool (she always dances).
 * - Static: config persistence + IPC + preload allowlist + Studio card
 *   wiring, and the main-side catalog matching the renderer's lanes.
 * Run: node helpers/test-dance-toggles.js */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0;
function ok(cond, label) {
  assert(cond, label);
  passed++;
  console.log('  ok -', label);
}
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

/* ---------------- renderer draw engine (extracted, eval'd) ---------------- */
console.log('renderer dance draw (extracted from renderer.js)');
const rsrc = read('renderer/renderer.js');
const segStart = rsrc.indexOf('const DANCE_LANES');
const segEnd = rsrc.indexOf('/* v6.0.1: re-draw timer');
ok(segStart > 0 && segEnd > segStart, 'dance engine segment found in renderer.js');
const seg = rsrc.slice(segStart, segEnd);
const factory = new Function('window', `
  let danceTier = 'mid';
  ${seg}
  return { drawDanceState, danceState, applyDanceConfig, enabledDancePool,
           lanes: DANCE_LANES,
           setTier: (t) => { danceTier = t; },
           resetPick: () => { lastDancePick = null; dancePick = 'dance-mid'; } };
`);
const eng = factory({}); // no window.mocha: the channel registration must skip
const MID = eng.lanes.mid.slice();
const ALL_OFF = { disabled: MID.slice() };

function drawN(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(eng.drawDanceState());
  return out;
}

// Baseline: nothing disabled — draws stay in-lane, never repeat back-to-back.
eng.resetPick();
let draws = drawN(3000);
ok(draws.every((s) => MID.includes(s)), 'baseline: all draws are mid-lane dances');
ok(draws.every((s, i) => i === 0 || s !== draws[i - 1]), 'baseline: no back-to-back repeats');

// Disable everything except dance-mid + dance-grok-2.
const keep = ['dance-mid', 'dance-grok-2'];
eng.applyDanceConfig({ disabled: MID.filter((s) => !keep.includes(s)) });
eng.resetPick();
draws = drawN(3000);
ok(draws.every((s) => keep.includes(s)), 'disabled dances are never drawn (3000 draws)');
ok(draws.includes('dance-mid') && draws.includes('dance-grok-2'),
  'both still-enabled dances do get drawn');

// danceState() must not sit on a freshly disabled pick.
const p = eng.drawDanceState();
eng.applyDanceConfig({ disabled: MID.filter((s) => s !== 'dance-turn') });
ok(eng.danceState() === 'dance-turn', 'danceState() re-draws onto the one enabled dance');

// Lane fallback: every mid dance disabled -> full pool, she still dances.
eng.applyDanceConfig(ALL_OFF);
eng.resetPick();
draws = drawN(500);
ok(draws.every((s) => MID.includes(s)), 'all-disabled lane falls back to its full pool');

// Slow lane fallback: its only dance disabled -> still returns it.
eng.setTier('slow');
eng.applyDanceConfig({ disabled: ['dance-slow'] });
ok(eng.drawDanceState() === 'dance-slow', 'slow lane falls back to its full pool');
eng.setTier('mid');

// Config robustness: junk is ignored, prior set survives a bad payload.
eng.applyDanceConfig({ disabled: ['dance-turn', 42, null] });
ok(!eng.enabledDancePool(MID).includes('dance-turn'), 'non-string keys are filtered out');
eng.applyDanceConfig({ nope: true });
ok(!eng.enabledDancePool(MID).includes('dance-turn'), 'malformed payload leaves the set untouched');
eng.applyDanceConfig({ disabled: [] });

/* ---------------- static wiring ---------------- */
console.log('wiring');
const main = read('main.js');
ok(/disabledDances: \[\],/.test(main), 'DEFAULT_CONFIG persists disabledDances');
ok(main.includes("ipcMain.handle('mocha:dance-toggles'"), 'main serves mocha:dance-toggles');
ok(main.includes("ipcMain.handle('mocha:dance-set-disabled'"), 'main serves mocha:dance-set-disabled');
ok(main.includes("send('mocha:dance-config'"), 'main pushes mocha:dance-config to the pet');
ok(/danceDisabled: Array\.isArray\(config\.disabledDances\)/.test(main),
  'mocha:init carries the disabled set');
const preload = read('preload.js');
ok(preload.includes("'mocha:dance-config',"), 'preload allowlist includes mocha:dance-config (the v6.0.2 lesson)');
ok(preload.includes('danceSetDisabled'), 'preload exposes danceSetDisabled');
ok(rsrc.includes("window.mocha.on('mocha:dance-config', applyDanceConfig)"),
  'renderer listens for mocha:dance-config');
ok(rsrc.includes("disabledDances.has('outfit:' + currentOutfit)"),
  'resolveClipFile honors a disabled outfit dance');
const studioHtml = read('renderer/studio.html');
ok(studioHtml.includes('id="dance-list"'), 'Studio has the Dance rotation card');
ok(studioHtml.includes('uses its full set anyway'), 'Studio card states the lane fallback in one line');
const studioJs = read('renderer/studio.js');
ok(studioJs.includes("call('danceSetDisabled'"), 'Studio toggles call danceSetDisabled');

/* Catalog <-> lanes: every signature key main lists is a real lane member. */
const laneMembers = new Set([...eng.lanes.slow, ...eng.lanes.mid, ...eng.lanes.fast]);
const catBlock = main.slice(main.indexOf('const SIGNATURE_DANCES'), main.indexOf('function danceToggleState'));
const catKeys = [...catBlock.matchAll(/key: '([^']+)'/g)].map((m) => m[1]);
ok(catKeys.length === 12, 'catalog lists 12 signature dances');
ok(catKeys.every((k) => laneMembers.has(k)), 'every catalog key is a dance-lane member');

console.log(`dance-toggles: ${passed} checks pass`);
