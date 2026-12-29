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

// ---- v6.3.1: the boot-classifier hazard that froze v6.3.0's break ----
// test-recovery.js as shipped for v6.3.0 was static-only: it asserted
// the FRAMING_DEFAULTS strings and never executed the classifier, so
// it could not see the live failure — at boot the renderer queues
// EVERY CLIPS file for classifier "verification", and the silhouette
// heuristic reads seated figures as waist-up. Measured off the
// shipped bytes 2026-12-29 (classifier's own math, frames at
// 25/50/75%): water full/full/full -> 'full' (played); sit
// full/waist/waist -> 'waist'; breath/calm/drink/blink waist x3 ->
// 'waist'; getup waist/full/full -> 'full'. playState's framing gate
// then sent sit + the whole seated rest to the still. The two checks
// below execute the real functions so this class cannot regress
// silently again.
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) return null;
  let depth = 0;
  let i = src.indexOf('{', start);
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  return null;
}
const metricsSrc = extractFn(renderer, 'framingMetrics');
const verdictSrc = extractFn(renderer, 'framingVerdict');
ok('classifier functions extractable for behavioral checks', !!(metricsSrc && verdictSrc));
if (metricsSrc && verdictSrc) {
  const { framingMetrics, framingVerdict } = new Function(
    metricsSrc + '\n' + verdictSrc
    + '\nreturn { framingMetrics, framingVerdict };')();
  // Synthetic silhouettes (360x640, the classifier's canvas scale).
  const silhouette = (spans) => {
    const w = 360, h = 640;
    const data = new Uint8ClampedArray(w * h * 4);
    for (const [y0, y1, wp] of spans) {
      const x0 = Math.floor((w - wp) / 2);
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x < x0 + wp; x++) data[(y * w + x) * 4 + 3] = 255;
      }
    }
    return { data, w, h };
  };
  // Standing figure (water's shape): spans the frame, feet at floor.
  const standing = silhouette([[32, 200, 90], [201, 400, 110], [401, 627, 70]]);
  const sm = framingMetrics(standing.data, standing.w, standing.h);
  ok('classifier reads a standing figure as full-body',
    framingVerdict(sm) === 'full');
  // Seated side-sit (the recovery family's shape, per the measured
  // frames): span 0.889 of frame, ground line ~10% above the bottom,
  // legs swept wide in the 60-82% band, narrow torso band.
  const seated = silhouette([[6, 130, 80], [131, 245, 31], [246, 346, 120],
    [347, 472, 340], [473, 551, 120], [552, 574, 54]]);
  const tm = framingMetrics(seated.data, seated.w, seated.h);
  ok('seated figure fails the gate on bottomGap alone (the v6.3.0 mechanism)',
    !!tm && tm.bottomGap > 0.08 && framingVerdict(tm) === 'waist');
}
// The fix: a shipped FRAMING_DEFAULTS entry is authoritative — the
// classifier may not override it, but still owns unclassified files.
const defaultsMatch = renderer.match(/const FRAMING_DEFAULTS = \{[\s\S]*?\n\};/);
ok('FRAMING_DEFAULTS extractable for the guard check', !!defaultsMatch);
if (defaultsMatch) {
  const defaults = new Function('return ' + defaultsMatch[0].replace(/^const FRAMING_DEFAULTS = /, '').replace(/;$/, ''))();
  const parts = ['framingKey', 'framingOf', 'presentationFraming', 'framingMismatch', 'setFraming']
    .map((n) => extractFn(renderer, n));
  ok('framing gate functions extractable for the guard check', parts.every(Boolean));
  if (parts.every(Boolean)) {
    const gate = new Function('FRAMING_DEFAULTS', `
      let assetFraming = { ...FRAMING_DEFAULTS };
      let framingReportTimer = null;
      let currentState = 'idle';
      let fullBodyOn = true;
      const CLIPS = { 'recovery-sit': 'recovery-sit.webm' };
      function reportFraming() {}
      function playState() {}
      ${parts.join('\n')}
      return { setFraming, framingOf, framingMismatch };`)(defaults);
    for (const f of FILES) {
      gate.setFraming(f + '.webm', 'waist'); // the boot classifier's bad landing
      ok(`classifier cannot re-tag ${f} away from its shipped 'full' default`,
        gate.framingOf(f + '.webm') === 'full' && gate.framingMismatch(f + '.webm') === false);
    }
    gate.setFraming('some-studio-render.webm', 'waist');
    ok('classifier still owns files with no shipped default',
      gate.framingOf('some-studio-render.webm') === 'waist');
  }
}

if (failures) { console.error(failures + ' failures'); process.exit(1); }
console.log('recovery regression: all pass');
