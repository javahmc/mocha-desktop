'use strict';
/* v5.5.11 idle animation sets — headless tests.
 * - Functional: modules/animation-studio idle pool status (built-ins,
 *   honest empty tiers, Studio assignment joins a tier).
 * - Functional: the pet renderer's ACTUAL pickIdleEntry, extracted from
 *   renderer.js source and eval'd with a stub pool — weighted tiers,
 *   empty-tier exclusion, no immediate repeats, Studio weight 2:1.
 * - Static: engine gates, config/tray wiring, Dance Room trigger + art
 *   slot, pupil/lip overlay removals, XTTS bootstrap fixes.
 * Run: node helpers/test-idle-anim.js */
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

/* ---------------- module pool status ---------------- */
console.log('idle pool (animation-studio module)');
const studio = require('../modules/animation-studio');
ok(studio.STUDIO_STATES.includes('idle-common')
  && studio.STUDIO_STATES.includes('idle-uncommon')
  && studio.STUDIO_STATES.includes('idle-rare'), 'idle tiers are assignable Studio states');
ok(studio.IDLE_TIER_WEIGHTS.common === 70
  && studio.IDLE_TIER_WEIGHTS.uncommon === 22
  && studio.IDLE_TIER_WEIGHTS.rare === 8, 'tier weights 70/22/8');
const pool0 = studio.idlePoolStatus({});
const byTier = Object.fromEntries(pool0.map((t) => [t.tier, t]));
ok(byTier.common.entries.length === 2 && !byTier.common.empty,
  'common tier ships with calm + stretch+yawn video idles (v5.5.22)');
ok(byTier.uncommon.entries.length === 1 && byTier.uncommon.empty === false,
  'uncommon tier ships with the playful video idle (v5.5.22)');
ok(byTier.rare.entries.length === 4 && !byTier.rare.empty,
  'rare tier ships with coffee sip + fries video + dance burst + cat parade overlay (eating overlay retired)');
const pool1 = studio.idlePoolStatus({ 'idle-uncommon': { file: 'C:/clips/yawn.webm' } });
const unc1 = Object.fromEntries(pool1.map((t) => [t.tier, t])).uncommon;
ok(unc1.entries.length === 2 && unc1.empty === false
  && unc1.entries[1].kind === 'studio', 'Studio assignment joins the uncommon tier');

/* ---------------- renderer picker (extracted, eval'd) ---------------- */
console.log('renderer picker (extracted from renderer.js)');
const rsrc = read('renderer/renderer.js');
const segStart = rsrc.indexOf('const IDLE_TIER_WEIGHTS');
const segEnd = rsrc.indexOf('function idleAnimAllowed');
ok(segStart > 0 && segEnd > segStart, 'idle engine segment found in renderer.js');
const seg = rsrc.slice(segStart, segEnd);
// The segment references clipAssignments (rebuildIdlePool) — stub it, and
// stub the trailing rebuildIdlePool() call's needs only.
const factory = new Function('clipAssignments', `
  let idlePool = { common: [], uncommon: [], rare: [] };
  let idleAnim = { lastId: '' };
  ${seg.replace('let idlePool', 'idlePool').replace('const idleAnim', 'idleAnim')}
  return { pickIdleEntry, rebuildIdlePool, getPool: () => idlePool, idleAnim,
           setLast: (id) => { idleAnim.lastId = id; } };
`);
const eng = factory({});
eng.rebuildIdlePool();
const rp = eng.getPool();
ok(rp.common.length === 3 && rp.uncommon.length === 3 && rp.rare.length === 8,
  'renderer pool mirrors built-ins (common 3, uncommon 3 incl. bubblegum v5.5.24, rare 8 incl. fourth-wall kiss+knock + slow-dance idle v5.5.25 + grok sway/hip-sway/floor v6.1.0)');
// Deterministic RNG: cycle rolls through [0,1).
function cycler() { let x = 0; return () => { x = (x + 0.0137) % 1; return x; }; }
const rng = cycler();
const counts = { common: 0, uncommon: 0, rare: 0 };
const tierOf = {};
for (const t of ['common', 'uncommon', 'rare']) for (const e of rp[t]) tierOf[e.id] = t;
let lastId = '';
let repeatViolations = 0;
const N = 4000;
for (let i = 0; i < N; i++) {
  const e = eng.pickIdleEntry(rng);
  assert(e, 'pick never null while tiers non-empty');
  if (e.id === lastId) repeatViolations++;
  lastId = e.id; eng.setLast(e.id);
  counts[tierOf[e.id] || 'rare']++;
}
const rareShare = counts.rare / N;
ok(rareShare > 0.04 && rareShare < 0.14,
  'rare share ≈ 8% of tier weight (got ' + (rareShare * 100).toFixed(1) + '%)');
const uncommonShare = counts.uncommon / N;
ok(uncommonShare > 0.15 && uncommonShare < 0.30,
  'uncommon share ≈ 22% of tier weight (got ' + (uncommonShare * 100).toFixed(1) + '%)');
const commonShare = counts.common / N;
ok(commonShare > 0.60 && commonShare < 0.80,
  'common share ≈ 70% of tier weight (got ' + (commonShare * 100).toFixed(1) + '%)');
// Repeats are only possible when the repeated entry is the SOLE
// entry of its tier (uncommon = playful only since v5.5.22): the
// picker filters lastId within any tier that offers a choice, and
// deflecting single-entry tiers would skew Coffee's 70/22/8 weights.
const soleEntries = new Set(Object.values(rp).filter((arr) => arr.length === 1).map((arr) => arr[0].id));
let hardRepeats = 0;
{
  let prev = '';
  const rng3 = cycler();
  for (let i = 0; i < N; i++) {
    const e = eng.pickIdleEntry(rng3);
    eng.setLast(e.id);
    if (e.id === prev && !soleEntries.has(e.id)) hardRepeats++;
    prev = e.id;
  }
}
ok(hardRepeats === 0, 'no immediate repeats except sole-entry tiers over ' + N + ' picks');
// Studio entry favoured 2:1 inside its tier.
const eng2 = factory({ 'idle-common': { file: 'C:/clips/custom.webm' } });
eng2.rebuildIdlePool();
ok(eng2.getPool().common.length === 4, 'studio entry joins common pool');
// v6.1.0: real RNG here — the deterministic cycler aliases against
// the enlarged common pool (3 builtins + studio) and reports ~11%
// where a true random draw measures ~24%. The invariant under test
// is the 2:1 favouring, so sample it honestly.
const rng2 = Math.random;
let studioPicks = 0; const M = 20000;
for (let i = 0; i < M; i++) {
  const e = eng2.pickIdleEntry(rng2);
  eng2.setLast(e.id);
  if (e.id === 'studio-common') studioPicks++;
}
// Common tier is picked ~70% of the time (three live tiers since
// v5.5.22); within it the studio entry has weight 2 of 5 total
// (3 builtins since the v6.1.0 grok sway joined), minus no-repeat
// suppression → expect ~15-30% of all picks.
const studioShare = studioPicks / M;
ok(studioShare > 0.12 && studioShare < 0.35,
  'studio entry favoured inside tier (share ' + (studioShare * 100).toFixed(1) + '%)');

/* ---------------- engine gates + wiring (static) ---------------- */
console.log('engine gates + wiring (static)');
const allow = rsrc.slice(rsrc.indexOf('function idleAnimAllowed'), rsrc.indexOf('function scheduleIdleClip'));
for (const [label, re] of [
  ['gate: enabled flag', /idleAnim\.enabled/],
  ['gate: not already playing', /idleAnim\.playing/],
  ['gate: document visible', /document\.hidden/],
  ['gate: perf/gaming mode', /perf-mode/],
  ['gate: DND', /speechDnd/],
  ['gate: deep sleep flag + sleepy activity', /idleAnim\.deepSleep \|\| activityStatus === 'sleepy'/],
  ['gate: dragging', /dragPhys\.active/],
  ['gate: manual override window', /overrideUntil/],
  ['gate: typing in prompt', /document\.activeElement === promptEl/],
  ['gate: resting state must be idle (dance/prompt win)', /underlyingState\(\) === 'idle'/],
]) ok(re.test(allow), label);
ok(/'idle-clip': 'idle\.webm'/.test(rsrc), 'transient idle-clip state registered');
ok(/v\.loop = false/.test(rsrc), 'idle clips play one-shot (loop off)');
ok(/addEventListener\('ended'/.test(rsrc), 'clip end returns her to rest');
ok(/window\.mocha\.on\('mocha:idle-anim-config', applyIdleAnimConfig\)/.test(rsrc),
  'renderer applies live tray config');
ok(/MochaGremlin\.catParade/.test(rsrc) && !/builtin-eat/.test(rsrc),
  'rare overlay wired (cat parade peek; eating overlay retired v5.5.21)');

const main = read('main.js');
ok(/idleAnimEnabled: true/.test(main) && /idleAnimMinSec: 20/.test(main)
  && /idleAnimMaxSec: 60/.test(main), 'config defaults 20–60s, enabled');
ok(/label: 'Idle animations'/.test(main), 'tray toggle exists');
ok(/label: 'Idle animation interval'/.test(main) && /setIdleAnimInterval\(45, 90\)/.test(main),
  'tray interval presets exist');
ok(/idleAnim: \{\s*\n\s*enabled: config\.idleAnimEnabled/.test(main), 'init payload carries idle config');
ok(/send\('mocha:idle-anim-config'/.test(main), 'main pushes live idle config');
ok(/deepSleep: true/.test(main), 'deep sleep flag reaches the renderer');
ok(/'mocha:idle-anim-config'/.test(read('preload.js')), 'preload allows idle config channel');

/* ---------------- Dance Room (static) ---------------- */
console.log('dance room (static)');
const amb = read('renderer/ambient.js');
ok(/typeof e\.dancing === 'boolean'/.test(amb), 'ambient consumes explicit dancing flag');
ok(/filePref: 'ambient-danceroom\.webp'/.test(amb), 'dedicated background slot named');
ok(/function resolveDanceRoomArt/.test(amb), 'background probe/fallback wired');
ok(/ambientWin\.webContents\.send\('mocha:wallpaper-music', \{\s*\n\s*dancing: next\.dancing/.test(main),
  'main relays pet music state to ambient');
ok(/did-finish-load/.test(main) && /playing: !!musicState\.dancing/.test(main),
  'ambient gets current music state on load');

/* ---------------- overlay removals (static) ---------------- */
console.log('overlay removals (static)');
ok(!/id="eye-overlay"/.test(read('renderer/ambient.html')), 'pupil overlay element gone');
ok(!/#eye-overlay/.test(read('renderer/ambient.css')), 'pupil overlay CSS gone');
ok(!/PUPIL_ANCHORS/.test(amb) && !/eyeTarget/.test(amb), 'pupil tracking code gone');
ok(!/id="lip-mouth"/.test(read('renderer/index.html')), 'lip mouth element gone');
const ideasR = read('renderer/ideas-r.js');
ok(!/function lipStart/.test(ideasR) && !/lipLevel/.test(ideasR), 'lip-sync engine gone');
ok(!/#lip-mouth \{/.test(read('renderer/ideas-r.css')), 'lip mouth CSS gone');
ok(/function voiceSpeaking/.test(ideasR), 'voiceSpeaking kept for the eating gate');

/* ---------------- XTTS bootstrap (static) ---------------- */
console.log('xtts bootstrap (static)');
const ps1 = read('helpers/setup-xtts.ps1');
ok(/-m pip --version/.test(ps1), 'pip detected via python -m pip');
ok(/pip already installed/.test(ps1), 'existing pip skips bootstrap');
ok(/TimeoutSec 60/.test(ps1) && /TimeoutSec 120/.test(ps1), 'web requests have timeouts');
const vlab = read('modules/voice-lab.js');
ok(/setup-xtts\.log/.test(vlab), 'setup subprocess output is logged');
ok(/BOOTSTRAP_STALL_MS/.test(vlab) && /proc\.kill\(\)/.test(vlab), 'bootstrap watchdog kills stalls');
ok(/phase: 'idle'/.test(main), 'startup clears stale setup progress');
ok(/p\.phase === 'idle'/.test(read('renderer/voice-local.js')), 'pet clears ghost progress bar');

/* ---------------- confetti dots toned down (static) ---------------- */
console.log('confetti dots (static)');
const styles = read('renderer/styles.css');
ok(/confettiDots: false/.test(main), 'dots default OFF in config');
ok(/label: 'Confetti dots'/.test(main), 'tray toggle for dots exists');
ok(/send\('mocha:confetti-dots'/.test(main), 'main pushes dots toggle');
ok(/'mocha:confetti-dots'/.test(read('preload.js')), 'preload allows dots channel');
ok(/applyConfettiDots\(init\.confettiDots === true\)/.test(rsrc), 'renderer applies dots pref at init');
ok(/#stage\.dots-on #dance-confetti/.test(styles), 'dot pattern only under .dots-on');
const baseConfetti = styles.slice(styles.indexOf('#dance-confetti {'),
  styles.indexOf('#stage.dots-on #dance-confetti'));
ok(!/radial-gradient/.test(baseConfetti) && /background: none/.test(baseConfetti),
  'default backdrop is NONE (v6.1.7: the soft gradient wash painted a pink box over the stage)');

/* ---------------- walk cycle (static) ---------------- */
console.log('walk cycle (static)');
ok(/id="walk-cycle"/.test(read('renderer/index.html')), 'walk-cycle img in stage markup');
ok(/assetUrl\('walk-anim\.webp'\)/.test(rsrc), 'renderer loads walk-anim.webp');
ok(/cands\.find\(\(el\) => el && el\.dataset\.ok === '1'\)/.test(rsrc)
  && /assetUrl\('walk-video\.webp'\)|assetUrl\('walk-video\.webm'\)/.test(rsrc),
  'cycle shows only while walking and only if its art loaded (video walk primary v5.5.21+)');
ok(/#stage\.walking #still/.test(styles) && !/@keyframes walkbob/.test(styles),
  'walkbob CSS replaced by the real frames');
ok(/#stage\.flipped #walk-cycle, #stage\.flipped #skip-cycle, #stage\.flipped #walk-cycle-video \{ transform: scaleX\(-1\); \}/.test(styles),
  'walk cycle mirrors when walking left (img + video)');
ok(/no-walk-art/.test(rsrc) && /no-walk-art/.test(styles),
  'missing walk art falls back to the still (no invisible Mocha)');
ok(/id="skip-cycle"/.test(read('renderer/index.html')), 'skip-cycle img in stage markup');
ok(/assetUrl\('skip-anim\.webp'\)/.test(rsrc), 'renderer loads skip-anim.webp (v2)');
ok(/moveType === 'skip'\s*\? \[skipEl, walkVid, walkEl\] : \[walkVid, walkEl, skipEl\]/.test(rsrc),
  'renderer shows the cycle main picked, with cross-fallback (video walk first)');
ok(/moveType: moveType \|\| 'walk'/.test(main), 'main sends moveType with walking state');
ok(/skipChance = \{ calm: 0\.08, normal: 0\.22, feral: 0\.45 \}/.test(main),
  'skip pick weighted by mischief tier (rarer than walk)');
ok(/#stage\.flipped #skip-cycle/.test(styles), 'skip mirrors when walking left');

/* ---------------- userData scope pin + merge (static) ---------------- */
console.log('userData scope (static)');
ok(/app\.setPath\('userData', canonical\)/.test(main), 'userData pinned to canonical scope');
ok(/path\.join\(appDataBase, 'MochaDesktop'\)/.test(main), 'canonical scope is MochaDesktop');
ok(/userData pin mismatch/.test(main), 'pin readback is verified and logged');
ok(/function mergeScopeDir/.test(main) && /mergeScopeDir\(legacy, target\)/.test(main),
  'legacy scope merged into canonical');
ok(/else if \(e\.isFile\(\) && !fs\.existsSync\(to\)\)/.test(main),
  'merge is per-file gap-fill (never overwrites canonical)');
ok(!/'voice-profiles', 'animations'/.test(main), 'old per-folder item list gone');
ok(/'voiceLabActiveProfileId'/.test(main.slice(main.indexOf('function migrateLegacyUserData'))),
  'config merge adopts the active voice profile id');
ok(/SCOPE_MERGE_SKIP/.test(main), 'pure cache folders excluded from merge');

console.log('\nidle-anim: ' + passed + ' checks passed');
