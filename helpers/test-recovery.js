'use strict';
/* v6.3.0 recovery break — headless checks.
 * Coffee's spec, pinned: after 1–5 min of CONTINUOUS full dancing
 * (music.js S.dancing semantics — bounce-only never counts) she
 * finishes her groove, plays water break → sit-down → a 60–180s
 * seated rest (breathing/calm main rotation, drink as an occasional
 * ~45–90s event, blink as brief palate cleansers) → get-up →
 * resume. Cooldown: 10 min of accumulated dancing before the next
 * break can arm. Signature outfit only; a non-signature outfit at
 * trigger time skips the break silently. One toggle
 * (config.recoveryEnabled, default ON) controls the whole behavior,
 * surfaced in the Studio's Recovery card with the seven-clip roster.
 * Static assertions over renderer/main/preload/studio sources (house
 * style — the renderer needs Electron/DOM) + shipped asset presence.
 * Run: node helpers/test-recovery.js */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const studio = fs.readFileSync(path.join(root, 'renderer', 'studio.js'), 'utf8');
const studioMain = fs.readFileSync(path.join(root, 'modules', 'animation-studio.js'), 'utf8');
let failures = 0;
function ok(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}

const FILES = ['recovery-water', 'recovery-sit', 'recovery-calm', 'recovery-drink',
  'recovery-blink', 'recovery-breath', 'recovery-getup'];
for (const f of FILES) {
  ok(`CLIPS registers ${f}`, renderer.includes(`'${f}': '${f}.webm'`));
  ok(`${f} framing is full-body`, renderer.includes(`'${f}.webm': 'full'`));
  const asset = path.join(root, 'assets', f + '.webm');
  ok(`assets/${f}.webm shipped and non-empty`,
    fs.existsSync(asset) && fs.statSync(asset).size > 0);
  ok(`studio states include ${f}`, studioMain.includes(`'${f}'`));
}

// Timer: accumulates ONLY in the full dance state, 1–5 min roll.
ok('accumulation gated on the full dance state',
  /if \(musicDancing \|\| forcedDance\) \{\s*recovery\.idleGapSec = 0;\s*recovery\.accumSec \+= 1;/.test(renderer));
ok('initial trigger roll is 1–5 minutes',
  /requiredSec: 60 \+ Math\.random\(\) \* 240/.test(renderer));
ok('continuity: >15s without dancing resets accumulation',
  /if \(recovery\.idleGapSec > 15\) recovery\.accumSec = 0;/.test(renderer));
ok('cooldown reroll adds 10 min of accumulated dancing',
  /recovery\.requiredSec = \(withCooldown \? 600 : 0\) \+ 60 \+ Math\.random\(\) \* 240;/.test(renderer));
ok('cooldown applied after a completed cycle',
  /recoveryReroll\(true\); \/\/ 10-min accumulated-dancing cooldown/.test(renderer));

// Sequence order: graceful groove finish → water → sit → rest → getup.
ok('trigger waits for the groove wrap with the 15s cap',
  /recovery\.phase = 'exit';/.test(renderer)
  && /Date\.now\(\) - startedAt >= DANCE_EXIT_CAP_MS/.test(renderer));
ok('music dying mid-exit aborts the break',
  /if \(!musicDancing && !forcedDance\) \{ \/\/ music died mid-exit/.test(renderer));
ok('sequence plays water then sit via one-shots',
  /playOneShot\('recovery-water', 12000/.test(renderer)
  && /playOneShot\('recovery-sit', 12000/.test(renderer));
ok('rest lasts a random 60–180s',
  /recovery\.restEndsAt = Date\.now\(\) \+ \(60 \+ Math\.random\(\) \* 120\) \* 1000;/.test(renderer));
ok('drink is an occasional ~45–90s one-shot event in rest',
  /recovery\.nextDrinkAt = Date\.now\(\) \+ \(45 \+ Math\.random\(\) \* 45\) \* 1000;/.test(renderer)
  && /playOneShot\('recovery-drink', 5000/.test(renderer));
ok('main rest rotation alternates breathing/calm, never repeats',
  /recovery\.lastMain === 'recovery-breath' \? 'recovery-calm' : 'recovery-breath'/.test(renderer));
ok('blink fills brief palate-cleanser stretches',
  /playState\('recovery-blink', \{ force: true \}\);/.test(renderer)
  && /4500 \+ Math\.random\(\) \* 1500/.test(renderer));
ok('exit plays the get-up then resumes underlying state',
  /playOneShot\('recovery-getup', 12000/.test(renderer)
  && /playState\(underlyingState\(\), \{ force: true \}\);/.test(renderer));

// Signature-only gate at trigger time.
ok('non-signature outfit at trigger skips the break (logged)',
  /break skipped — non-signature outfit worn/.test(renderer)
  && /recoveryReroll\(false\);\s*return;/.test(renderer));

// Interruption: click / prompt / burst cut to the get-up.
ok('click on the pet interrupts to the get-up',
  /appEl\.addEventListener\('pointerdown'/.test(renderer)
  && /if \(recoveryActive\(\)\) recoveryInterrupt\(\);/.test(renderer));
ok('a prompt during the sequence interrupts',
  /recoveryActive\(\)\) recoveryInterrupt\(\);/.test(renderer));

// Stage ownership while resting: music + idle/phone/peek gated.
ok('dance redraw gated while recovering',
  /Date\.now\(\) > overrideUntil && !recoveryActive\(\)\) \{\s*playState\(drawDanceState\(\)\);/.test(renderer));
ok('onDanceStart does not hijack a rest in progress',
  /if \(recoveryActive\(\)\) return;/.test(renderer));
ok('idle engine gated while recovering', /recoveryActive\(\)\) return false;/.test(renderer));

// Toggle plumbing: config default ON, init payload, push channel,
// preload allowlist + API, main IPC, Studio card.
ok('config default: recoveryEnabled true',
  /recoveryEnabled: true,/.test(main));
ok('init payload carries recoveryEnabled',
  /recoveryEnabled: config\.recoveryEnabled !== false/.test(main));
ok('main persists the toggle and pushes mocha:recovery-config',
  /ipcMain\.handle\('mocha:recovery-set-enabled'/.test(main)
  && /send\('mocha:recovery-config', \{ enabled: config\.recoveryEnabled \}\)/.test(main));
ok('renderer applies mocha:recovery-config',
  /window\.mocha\.on\('mocha:recovery-config', applyRecoveryConfig\)/.test(renderer));
ok('preload exposes recovery API + allowlists the push channel',
  /recoveryState: \(\) => ipcRenderer\.invoke\('mocha:recovery-state'\)/.test(preload)
  && /recoveryReport: \(active\) => ipcRenderer\.send\('mocha:recovery-active'/.test(preload)
  && /'mocha:recovery-config',/.test(preload));
ok('wander suppression: behaviorPaused honors the sequence flag',
  /if \(recoverySequenceActive\) return true;/.test(main)
  && /ipcMain\.on\('mocha:recovery-active'/.test(main));
ok('studio Recovery card renders toggle + roster previews',
  /function renderRecovery\(state\)/.test(studio)
  && /call\('recoverySetEnabled', box\.checked\)/.test(studio));

// The recovery clips must NOT leak into the dance lanes or idle pool.
const lanes = (renderer.match(/const DANCE_LANES = \{[\s\S]*?\};/) || [''])[0];
ok('recovery clips are not dance-lane entries', lanes.length > 0 && !lanes.includes('recovery-'));
const pool = (renderer.match(/const IDLE_POOL_BUILTINS = \{[\s\S]*?\n\};/) || [''])[0];
ok('recovery clips are not idle-pool entries', pool.length > 0 && !pool.includes('recovery-'));

if (failures) { console.error(failures + ' failures'); process.exit(1); }
console.log('recovery regression: all pass');
