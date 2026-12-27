'use strict';
/* v6.1.5 signature breathing base — headless checks.
 * Coffee's semantics, pinned: the breathing loop replaces the static
 * still as the signature outfit's default/base layer (the resting
 * 'idle' presentation). It is NOT an idle-pool entry (no pool
 * membership, no rarity weight, no phone-sequence role); idle variety,
 * dances and one-shots layer over it and return to it exactly as they
 * returned to the still; the still stays the load-failure fallback
 * and keeps covering every other outfit/state.
 * Static assertions over renderer.js (house style — the renderer
 * needs Electron/DOM) + the shipped asset's presence.
 * Run: node helpers/test-rest-base.js */
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
let failures = 0;
function ok(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}

ok('rest base file constant',
  /const REST_BASE_FILE = 'idle-breathing\.webm';/.test(src));
ok('rest base is signature-only, unassigned, resting idle only',
  /const restBase = state === 'idle' && !assignedHere\s*&& \(!currentOutfit \|\| currentOutfit === 'signature'\);/.test(src));
ok('rest base stages the breathing file',
  /const clipFile = restBase \? REST_BASE_FILE : resolveClipFile\(state, assignedHere\);/.test(src));
ok('waist-up still gate yields to the rest base',
  /WAIST_UP_STATES\.includes\(state\) && !assignedHere && !restBase/.test(src));
ok('still remains the gate outcome (fallback intact)',
  /!restBase\)\) \{\s*showStillForState\(state\);/.test(src));
ok('breathing clip framing is full-body',
  /'idle-breathing\.webm': 'full'/.test(src));

// NOT an idle: the breathing file must appear nowhere near the idle
// variety pool builtins or the phone sequence states.
const poolBlock = (src.match(/const IDLE_POOL_BUILTINS = \{[\s\S]*?\n\};/) || [''])[0];
ok('breathing file not in the idle variety pool', poolBlock.length > 0 && !poolBlock.includes('idle-breathing'));
ok('breathing file not a phone-sequence state',
  !/'phone-(in|loop|out)': 'idle-breathing\.webm'/.test(src)
  && !/'welcome-back': 'idle-breathing\.webm'/.test(src));
ok('CLIPS.idle unchanged (calm idle keeps its pool/base roles)',
  /idle: 'idle-fluid\.webm',/.test(src));

// The shipped asset itself (patch-pack overlay extracts it here).
const asset = path.join(__dirname, '..', 'assets', 'idle-breathing.webm');
ok('assets/idle-breathing.webm shipped and non-empty',
  fs.existsSync(asset) && fs.statSync(asset).size > 0);

if (failures) { console.error(failures + ' failures'); process.exit(1); }
console.log('rest-base regression: all pass');
