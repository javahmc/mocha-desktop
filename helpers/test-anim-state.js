'use strict';
/* Regression checks for the single-layer animation state machine +
 * interaction resume. Static assertions over renderer.js (the renderer
 * needs Electron/DOM, so these pin the invariants that caused the
 * stacked-Mocha bug). Run: node helpers/test-anim-state.js */
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
let failures = 0;
function ok(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}
ok('generation token guards stale canplay', /const gen = \+\+animGen/.test(src) && /if \(gen !== animGen\) return/.test(src));
ok('exactly one active clip enforced', /videos\.forEach\(\(v\) => \{ if \(v !== next\) v\.classList\.remove\('active'\)/.test(src));
ok('still hides when clip active (no double Mocha)', /stillEl\.style\.opacity = '0'/.test(src));
ok('still returns only on clip error', /next\.onerror[\s\S]{0,200}stillEl\.style\.opacity = '1'/.test(src));
ok('inactive clip paused and cleared', /prev\.pause\(\)/.test(src) && /prev\.removeAttribute\('src'\)/.test(src));
ok('underlying state prefers working when pending', /if \(pendingCount > 0\) return 'working'/.test(src));
ok('resume scheduled after burst', /function burst[\s\S]{0,300}scheduleResume/.test(src));
ok('resume scheduled after drag', /scheduleResume\(RESUME_DELAY_MS\); \/\/ back to working/.test(src));
ok('activity poll respects override/dance/drag', /Date\.now\(\) > overrideUntil && !musicDancing && !dragPhys\.active/.test(src));
ok('dance stop arms graceful exit (v6.1.0)', /onDanceStop: \(\) => \{ musicDancing = false; beginGracefulDanceExit\(\); \}/.test(src));
ok('graceful exit finishes into underlying state', /function finishGracefulDanceExit\(\)[\s\S]{0,500}playState\(underlyingState\(\)\)/.test(src));
ok('graceful exit hard cap present (v6.1.0)', /DANCE_EXIT_CAP_MS = 15000/.test(src));
if (failures) { console.error(failures + ' failures'); process.exit(1); }
console.log('anim-state regression: all pass');
