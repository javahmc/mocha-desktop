'use strict';
/* Mocha Desktop renderer — animation states, bubble, quips, drag. */

const CLIPS = {
  // v5.5.23: base idle is the video-generated calm living idle
  // (idle-fluid.webm, alpha-keyed). The legacy idle.webm remains the
  // sleepy default below.
  idle: 'idle-fluid.webm',
  working: 'working.webm',
  making: 'making.webm',
  milestone: 'milestone.webm',
  // v5.5.22: the dance is the Coffee-approved fluid VIDEO (real motion,
  // keyed alpha WebM, ends on its start pose so the native loop is
  // seamless through the dual-video machinery). The v5.5.19 sprite
  // dance (dance-anim.webp) is retired — Coffee: "not it".
  dancing: 'dance-fluid.webm', // mid-tier (90-125 BPM) dedicated dance
  // v5.5.25: dedicated SLOW tier clip (Coffee-approved) — slow
  // body rolls/sways with a boomerang groove (GROOVE_LOOPS).
  // Studio assignments still override. (A fast-tier hip-shake
  // clip was rejected by Coffee — too much knee-bending — so the
  // fast tier keeps the fluid dance until a replacement lands.)
  'dance-slow': 'dance-slow.webm', // <90 sway/groove
  'dance-mid': 'dance-fluid.webm',  // 90-125 bounce: fluid video dance
  // v5.5.25: turn-around variant (mid lane pool — see
  // DANCE_LANES / drawDanceState). FINAL loop spec (Coffee-locked): the
  // boomerang groove is source frames 46–65 (1.92s–2.71s)
  // of the turnaround clip — from his hand-picked pose at
  // frame 46 to the hip-pop landing at frame 65.
  'dance-turn': 'dance-turn.webm',
  // v6.1.0: Grok batch slotting — Coffee's own Grok Imagine dances,
  // keyed to alpha WebM with the v6.0.2 pipeline (libvpx decode
  // discipline + decode-verified alpha on every file). All are
  // boomerang-groove dances (GROOVE_LOOPS) in the mid lane;
  // dance-grok-floor (his hand-directed micro floor loop) is the
  // rare pick (weighted draw) and doubles as a very-rare idle.
  // Loop-11 was rejected by Coffee and is NOT shipped. Loop-6 was
  // superseded by Coffee's own directed cuts of the same source.
  'dance-grok-2': 'grok-dance-2.webm',
  'dance-grok-3': 'grok-dance-3.webm',
  'dance-grok-4': 'grok-dance-4.webm',
  'dance-grok-5': 'grok-dance-5.webm',
  'dance-grok-8': 'grok-dance-8.webm',
  'dance-grok-9': 'grok-dance-9.webm',
  'dance-grok-10': 'grok-dance-10.webm',
  'dance-grok-coffee': 'grok-dance-coffee.webm',
  'dance-grok-floor': 'grok-dance-floor.webm',
  'dance-fast': 'dance-fluid.webm', // >125 hype/jump: CSS variant until Studio render assigned
  // v5.5.22 phone check (30-min long idle): intro (pocket → phone up),
  // seamless reading loop, put-away outro, then the welcome-back
  // stretch. Driven by the phone sequence machine below.
  'phone-in': 'idle-phone-in.webm',
  'phone-loop': 'idle-phone-loop.webm',
  'phone-out': 'idle-phone-out.webm',
  'welcome-back': 'idle-stretch.webm',
  // v5.5.24 app peek: main spots a foreground-app change to a regular
  // (non-gaming) app and she turns around to look at it, then resumes.
  // One-shot interrupt — see the app-peek section below.
  'app-peek': 'app-peek.webm',
  // v6.3.0: the tired/recovery set (Coffee-approved 2026-12-28) —
  // water break + sit-down one-shots, the seated rest loops, and the
  // get-up. Driven by the recovery engine below, NOT by the idle
  // pool or the dance lanes; signature outfit only.
  'recovery-water': 'recovery-water.webm',
  'recovery-sit': 'recovery-sit.webm',
  'recovery-calm': 'recovery-calm.webm',
  'recovery-drink': 'recovery-drink.webm',
  'recovery-blink': 'recovery-blink.webm',
  'recovery-breath': 'recovery-breath.webm',
  'recovery-getup': 'recovery-getup.webm',
  waking: 'waking.webm',
  // v5.3 Animation Studio assignable states (defaults until a render is assigned)
  sleepy: 'idle.webm',
  drag: 'waking.webm',
  startup: 'waking.webm',
  // v5.5.11: transient state the idle animation engine points at the
  // picked pool clip; never a resting state.
  'idle-clip': 'idle.webm',
};
/* v6.1.5: signature's BASE layer. The breathing loop (Coffee-approved
 * in chat) replaces the static still as what the resting 'idle' state
 * shows for the signature outfit — the layer that sits on stage when
 * nothing else is playing. It is NOT an idle-pool entry: no pool
 * membership, no rarity weight, no phone-sequence role. Idle variety
 * clips, dances and one-shots layer over it and return to it exactly
 * as they used to return to the still. The still remains the
 * load-failure fallback (playState's clip error path) and keeps
 * covering every non-signature outfit and every gated state. */
const REST_BASE_FILE = 'idle-breathing.webm';
// v5.3: Animation Studio assignments override built-in clips per state.
// Values are absolute paths under %APPDATA%\MochaDesktop\animations\.
let clipAssignments = {};
function applyClipAssignments(assignments) {
  if (!assignments || typeof assignments !== 'object') return;
  clipAssignments = assignments;
  for (const [state, entry] of Object.entries(assignments)) {
    const file = typeof entry === 'string' ? entry : entry && (entry.file || entry.path);
    if (file && state in CLIPS) CLIPS[state] = file;
  }
  // v5.5.11: idle-tier assignments join the idle pool (see idle engine).
  if (typeof rebuildIdlePool === 'function') rebuildIdlePool();
  // v5.5.22: classify the framing of every assigned file (async) — an
  // unclassified assignment is gated to the still until its tag lands.
  for (const entry of Object.values(assignments)) {
    const file = typeof entry === 'string' ? entry : entry && (entry.file || entry.path);
    if (file) queueFramingClassification(file);
  }
  // If the visible state just got a new clip, swap to it live.
  if (assignments[currentState]) playState(currentState, { force: true });
}

/* ================= v5.5.22 asset framing (full-body vs waist-up) =====
 * Coffee's live complaint: in full-body mode some states cut to waist-up
 * clips — jarring framing jumps. Every animation asset now carries a
 * framing tag: 'full' (legs/feet visible, figure spans the frame) or
 * 'waist' (figure cut at the bottom edge). Playback is gated: a clip
 * only plays when its framing matches the presentation mode
 * (fullBodyOn ? 'full' : 'waist'); a state with no matching asset
 * falls back to the still instead of a mismatched clip.
 *
 * Tags ship as verified defaults for built-ins; a canvas classifier
 * (same math as the offline audit) verifies built-ins at runtime and
 * classifies Studio-assigned files, whose tags persist via main
 * (state.assetFraming → diagnostic bundle). */
const FRAMING_DEFAULTS = {
  'idle.webm': 'waist', 'working.webm': 'waist', 'making.webm': 'waist',
  'milestone.webm': 'waist', 'waking.webm': 'waist',
  'dance.webm': 'full', 'dance-anim.webp': 'full',
  'dance-fluid.webm': 'full', 'idle-fluid.webm': 'full',
  'idle-breathing.webm': 'full',
  'idle-stretch.webm': 'full', 'idle-playful.webm': 'full',
  'idle-coffee.webm': 'full', 'idle-snack.webm': 'full',
  'idle-phone-in.webm': 'full', 'idle-phone-loop.webm': 'full',
  'idle-phone-out.webm': 'full', 'walk-anim.webp': 'full',
  'walk-video.webm': 'full', 'skip-anim.webp': 'full',
  'mocha-still.webp': 'full',
  // v5.5.24 new clips (all full-body video-generated).
  'idle-bubblegum.webm': 'full', 'fourth-wall-knock.webm': 'full',
  'fourth-wall-kiss.webm': 'full', 'app-peek.webm': 'full',
  'dance-intro.webm': 'full', 'dance-groove.webm': 'full',
  'dance-slow.webm': 'full',
  'dance-slow-intro.webm': 'full', 'dance-slow-groove.webm': 'full',
  'dance-turn.webm': 'full',
  'dance-turn-intro.webm': 'full', 'dance-turn-groove.webm': 'full',
  // v5.5.23 outfit clips (all full-body video-generated): keyed by
  // basename — framingOf() falls back to the basename automatically.
  'pink-satin-dance.webm': 'full', 'pink-satin-idle.webm': 'full',
  'y2k-baddie-dance.webm': 'full', 'y2k-baddie-idle.webm': 'full',
  'lavender-mini-dance.webm': 'full', 'lavender-mini-idle.webm': 'full',
  'baby-blue-chrome-dance.webm': 'full', 'baby-blue-chrome-idle.webm': 'full',
  'goth-y2k-dance.webm': 'full', 'goth-y2k-idle.webm': 'full',
  // v5.5.25 outfit boomerang intro/groove files (all full-body).
  'pink-satin-dance-intro.webm': 'full', 'pink-satin-dance-groove.webm': 'full',
  'y2k-baddie-dance-intro.webm': 'full', 'y2k-baddie-dance-groove.webm': 'full',
  'lavender-mini-dance-intro.webm': 'full', 'lavender-mini-dance-groove.webm': 'full',
  'baby-blue-chrome-dance-intro.webm': 'full', 'baby-blue-chrome-dance-groove.webm': 'full',
  'goth-y2k-dance-intro.webm': 'full', 'goth-y2k-dance-groove.webm': 'full',
  // v6.0.2 outfit catch-up sets (all full-body, keyed + decode-verified).
  'cozy-morning-dance.webm': 'full', 'cozy-morning-idle.webm': 'full',
  'espresso-dance.webm': 'full', 'espresso-idle.webm': 'full',
  'cold-day-dance.webm': 'full', 'cold-day-idle.webm': 'full',
  'cozy-morning-dance-intro.webm': 'full', 'cozy-morning-dance-groove.webm': 'full',
  'espresso-dance-intro.webm': 'full', 'espresso-dance-groove.webm': 'full',
  'cold-day-dance-intro.webm': 'full', 'cold-day-dance-groove.webm': 'full',
  // v6.1.0 Grok batch (all full-body, keyed + decode-verified alpha).
  'grok-dance-2.webm': 'full', 'grok-dance-2-intro.webm': 'full', 'grok-dance-2-groove.webm': 'full',
  'grok-dance-3.webm': 'full', 'grok-dance-3-intro.webm': 'full', 'grok-dance-3-groove.webm': 'full',
  'grok-dance-4.webm': 'full', 'grok-dance-4-intro.webm': 'full', 'grok-dance-4-groove.webm': 'full',
  'grok-dance-5.webm': 'full', 'grok-dance-5-intro.webm': 'full', 'grok-dance-5-groove.webm': 'full',
  'grok-dance-8.webm': 'full', 'grok-dance-8-intro.webm': 'full', 'grok-dance-8-groove.webm': 'full',
  'grok-dance-9.webm': 'full', 'grok-dance-9-intro.webm': 'full', 'grok-dance-9-groove.webm': 'full',
  'grok-dance-10.webm': 'full', 'grok-dance-10-intro.webm': 'full', 'grok-dance-10-groove.webm': 'full',
  'grok-dance-coffee.webm': 'full', 'grok-dance-coffee-intro.webm': 'full', 'grok-dance-coffee-groove.webm': 'full',
  'grok-dance-floor.webm': 'full', 'grok-dance-floor-intro.webm': 'full', 'grok-dance-floor-groove.webm': 'full',
  'grok-idle-1.webm': 'full', 'grok-idle-7.webm': 'full',
  // v6.3.0 recovery set (all full-body, keyed + decode-verified alpha).
  'recovery-water.webm': 'full', 'recovery-sit.webm': 'full',
  'recovery-calm.webm': 'full', 'recovery-drink.webm': 'full',
  'recovery-blink.webm': 'full', 'recovery-breath.webm': 'full',
  'recovery-getup.webm': 'full',
};

/* ================= v5.5.23 loop regions (Coffee's rule) =====
 * EVERY looping clip gets loop-point treatment — no visible
 * reset/settle beat at any seam, ever.
 * - Dances: the source clips settle back to the hands-on-hips pose at
 *   the end, so a full-file loop reads as dance → statue → dance.
 *   Instead: intro (pose → groove) plays ONCE, then only the groove
 *   region loops, crossfading (0.35s) between two phase-matched
 *   mid-motion points measured off the source renders. If the twin
 *   element can't be readied in time, the fallback is a hard seek
 *   (boomerang-style cut at the matched point).
 * - Walk cycle: region-only (the phase-matched stride cycle).
 * - Every other looping clip: full-file loop with a seam crossfade —
 *   the last SEAM_XFADE_SEC crossfades into the first frames on the
 *   twin element, so any residual reset beat is dissolved.
 * Loop points below are seconds into the KEYED WebM (identical timing
 * to the source MP4s; measured 2026-12-27, motion/phase analysis in
 * the v5.5.23 build notes). */
const LOOP_REGIONS = {
  // Tightened per Coffee's demo calibration (2026-12-27): ONE clear
  // repeating move — the fist-at-waist bounce → arm-up groove →
  // sweep back down to the same bounce (poses at 1.83s and 3.17s
  // verified near-identical on a frame strip).
  'dance-fluid.webm': { start: 1.83, end: 3.17 },
  'pink-satin-dance.webm': { start: 0.83, end: 3.33 },
  'y2k-baddie-dance.webm': { start: 0.67, end: 4.50 },
  'lavender-mini-dance.webm': { start: 1.54, end: 4.62 },
  'baby-blue-chrome-dance.webm': { start: 1.71, end: 4.58 },
  'goth-y2k-dance.webm': { start: 1.17, end: 4.25 },
  // v6.0.2 catch-up sets (windows measured off the keyed frames,
  // motion/phase analysis like the sets above).
  'cozy-morning-dance.webm': { start: 0.67, end: 4.17 },
  'espresso-dance.webm': { start: 2.21, end: 4.46 },
  'cold-day-dance.webm': { start: 0.50, end: 3.96 },
};
const LOOP_XFADE_SEC = 0.35;
const SEAM_XFADE_SEC = 0.35;

/* ================= v5.5.24 boomerang groove (signature dance) =====
 * Diagnosis (Coffee's live v5.5.23 report): the fluid dance played
 * but the [1.83, 3.17] groove loop NEVER engaged on a real install.
 * The region engine depended on three timing mechanisms, any of
 * which silently disables it: (1) a 50ms setInterval watcher —
 * throttle-prone in the pet window, which is essentially never the
 * focused window while music plays in another app; (2) a
 * twin-element seek crossfade that needs the twin loaded + seeked
 * within 650ms; (3) a generation guard — any intervening playState
 * that exits via the still/WebP path never calls loopBegin, leaving
 * loopCtx.gen stale so the watcher's region branch returns forever
 * while the clip plays through. The VM has no GUI, so none of this
 * was exercisable before shipping.
 * The fix removes every timing dependency for the signature dance:
 *   intro  — dance-intro.webm (0s → the groove-exit pose) plays ONCE;
 *   groove — dance-groove.webm is a PRE-RENDERED boomerang of the
 *            groove region (frames 44–76 forward, then 75–45
 *            reversed), so a plain native `loop` is seamless by
 *            construction: no cut, no seek, no twin, no watcher.
 * The handoff intro → groove rides the 'ended' EVENT (plus a
 * backstop timer), not the interval watcher. Keyed by the source
 * clip's basename; built-in dance states only — Studio assignments
 * and outfit dances keep the region/seam engine for now. */
const GROOVE_LOOPS = {
  'dance-fluid.webm': { intro: 'dance-intro.webm', groove: 'dance-groove.webm' },
  // v5.5.25: signature slow-tier dance (body rolls/sways).
  'dance-slow.webm': { intro: 'dance-slow-intro.webm', groove: 'dance-slow-groove.webm' },
  // v5.5.25: turn-around variant — groove = boomerang of
  // source frames 46–65 (Coffee's locked final window).
  'dance-turn.webm': { intro: 'dance-turn-intro.webm', groove: 'dance-turn-groove.webm' },
  // v5.5.25: outfit dances get the same boomerang treatment where
  // the motion suits it (groove/bounce motion — all five shipped
  // fits qualify; goth's region is the frame-verified, Coffee-
  // approved [2.167s, 3.833s] drop → crouch-twist → rise).
  'pink-satin-dance.webm': { intro: 'outfits/pink-satin-dance-intro.webm', groove: 'outfits/pink-satin-dance-groove.webm' },
  'y2k-baddie-dance.webm': { intro: 'outfits/y2k-baddie-dance-intro.webm', groove: 'outfits/y2k-baddie-dance-groove.webm' },
  'lavender-mini-dance.webm': { intro: 'outfits/lavender-mini-dance-intro.webm', groove: 'outfits/lavender-mini-dance-groove.webm' },
  'baby-blue-chrome-dance.webm': { intro: 'outfits/baby-blue-chrome-dance-intro.webm', groove: 'outfits/baby-blue-chrome-dance-groove.webm' },
  'goth-y2k-dance.webm': { intro: 'outfits/goth-y2k-dance-intro.webm', groove: 'outfits/goth-y2k-dance-groove.webm' },
  // v6.0.2 catch-up sets get the same boomerang treatment.
  'cozy-morning-dance.webm': { intro: 'outfits/cozy-morning-dance-intro.webm', groove: 'outfits/cozy-morning-dance-groove.webm' },
  'espresso-dance.webm': { intro: 'outfits/espresso-dance-intro.webm', groove: 'outfits/espresso-dance-groove.webm' },
  'cold-day-dance.webm': { intro: 'outfits/cold-day-dance-intro.webm', groove: 'outfits/cold-day-dance-groove.webm' },
  // v6.1.0 Grok batch: the source loops were already built as
  // lead-in + boomeranged groove, so the split is mechanical —
  // intro = the lead-in frames, groove = one boomerang cycle.
  'grok-dance-2.webm': { intro: 'grok-dance-2-intro.webm', groove: 'grok-dance-2-groove.webm' },
  'grok-dance-3.webm': { intro: 'grok-dance-3-intro.webm', groove: 'grok-dance-3-groove.webm' },
  'grok-dance-4.webm': { intro: 'grok-dance-4-intro.webm', groove: 'grok-dance-4-groove.webm' },
  'grok-dance-5.webm': { intro: 'grok-dance-5-intro.webm', groove: 'grok-dance-5-groove.webm' },
  'grok-dance-8.webm': { intro: 'grok-dance-8-intro.webm', groove: 'grok-dance-8-groove.webm' },
  'grok-dance-9.webm': { intro: 'grok-dance-9-intro.webm', groove: 'grok-dance-9-groove.webm' },
  'grok-dance-10.webm': { intro: 'grok-dance-10-intro.webm', groove: 'grok-dance-10-groove.webm' },
  'grok-dance-coffee.webm': { intro: 'grok-dance-coffee-intro.webm', groove: 'grok-dance-coffee-groove.webm' },
  'grok-dance-floor.webm': { intro: 'grok-dance-floor-intro.webm', groove: 'grok-dance-floor-groove.webm' },
};
const GROOVE_MANAGED = new Set([
  'dance-intro.webm', 'dance-groove.webm',
  'dance-slow-intro.webm', 'dance-slow-groove.webm',
  'dance-turn-intro.webm', 'dance-turn-groove.webm',
  'pink-satin-dance-intro.webm', 'pink-satin-dance-groove.webm',
  'y2k-baddie-dance-intro.webm', 'y2k-baddie-dance-groove.webm',
  'lavender-mini-dance-intro.webm', 'lavender-mini-dance-groove.webm',
  'baby-blue-chrome-dance-intro.webm', 'baby-blue-chrome-dance-groove.webm',
  'goth-y2k-dance-intro.webm', 'goth-y2k-dance-groove.webm',
  'cozy-morning-dance-intro.webm', 'cozy-morning-dance-groove.webm',
  'espresso-dance-intro.webm', 'espresso-dance-groove.webm',
  'cold-day-dance-intro.webm', 'cold-day-dance-groove.webm',
  'grok-dance-2-intro.webm', 'grok-dance-2-groove.webm',
  'grok-dance-3-intro.webm', 'grok-dance-3-groove.webm',
  'grok-dance-4-intro.webm', 'grok-dance-4-groove.webm',
  'grok-dance-5-intro.webm', 'grok-dance-5-groove.webm',
  'grok-dance-8-intro.webm', 'grok-dance-8-groove.webm',
  'grok-dance-9-intro.webm', 'grok-dance-9-groove.webm',
  'grok-dance-10-intro.webm', 'grok-dance-10-groove.webm',
  'grok-dance-coffee-intro.webm', 'grok-dance-coffee-groove.webm',
  'grok-dance-floor-intro.webm', 'grok-dance-floor-groove.webm',
]);
/* The walk video lives on its own element (not the dual-video stage),
 * so its region is applied there: REGION_ONLY walks loop [start, end]
 * from the first play — no intro. */
const WALK_REGION = { start: 1.17, end: 3.17 };
let assetFraming = { ...FRAMING_DEFAULTS };
let framingReportTimer = null;
function framingKey(file) { return String(file || '').split(/[\\/]/).pop(); }
/* v6.1.0 ASSET SCALE NORMALIZATION (Coffee's per-asset table).
 * Measured on the shipped bytes (alpha bbox, libvpx decode): the
 * outfit assets did NOT share the signature fit's scale — square
 * stills presented her ~0.68 of stage height vs the signature
 * still's 0.9865, and e.g. Baby Blue Chrome's idle (0.8961) loomed
 * over its own still (0.6883) — the size pop he screenshotted.
 * Every factor below = signature target / measured on-screen body
 * height for that asset type (still 0.9865, idle 0.9883, dance
 * 0.9602 of stage height; dance families share the full file's
 * factor so intro/groove seams never pop). Applied as a CSS
 * transform scale around the bottom-center anchor (her ground
 * line) wherever an element takes a new source: playState swaps,
 * the groove handoff, loop crossfades, and the still on wear/boot.
 * Signature's own assets are the reference and carry no factor.
 * goth-y2k.webp is absent on purpose: that still is fully opaque
 * (no alpha to measure) — pre-existing defect, flagged separately.
 * v6.1.3: 'signature.webp' must NEVER carry a factor here. The file
 * actually served for the default outfit is mocha-still.webp — the
 * tall 814x1553 reference still (main's outfitStillDataUrl
 * special-cases the default outfit) — NOT the square
 * outfits/signature.webp this table's still factors were measured
 * from. v6.1.0 keyed the still lookup by outfit id, so the square
 * factor 1.4440 was applied to the tall still, whose body already
 * fills the stage height: she presented at ~1.43x stage height,
 * head cropped by 168-306px at every size, and the head-pat zones
 * (authored for the contained geometry) landed on her belly. The
 * other fits serve the exact square file their factor was measured
 * from, which is why only signature diverged. stillScaleKey()
 * below keeps the lookup keyed to the file actually served. */
const ASSET_SCALE = {
  // outfit stills (square canvas, width-limited: hFrac/1.4 on screen)
  'pink-satin.webp': 1.4427,
  'y2k-baddie.webp': 1.4333, 'lavender-mini.webp': 1.4373,
  'baby-blue-chrome.webp': 1.4333, 'cozy-morning.webp': 1.4173,
  'espresso.webp': 1.4387, 'cold-day.webp': 1.4305,
  'hot-day.webp': 1.4373, 'rainy-day.webp': 1.4001,
  // outfit idles (target: idle-fluid maxH 0.9883)
  // v6.1.5: the signature breathing base is the one signature asset
  // WITH a factor — its generated framing sits at 0.9633, so it is
  // matched to the idle reference like every other idle.
  'idle-breathing.webm': 1.0260,
  'baby-blue-chrome-idle.webm': 1.1029, 'cold-day-idle.webm': 1.0480,
  'cozy-morning-idle.webm': 1.0473, 'espresso-idle.webm': 1.0560,
  'goth-y2k-idle.webm': 0.9945, 'lavender-mini-idle.webm': 1.0260,
  'pink-satin-idle.webm': 1.4171, 'y2k-baddie-idle.webm': 1.0649,
  // outfit dance families (target: dance-fluid maxH 0.9602)
  'cold-day-dance.webm': 1.0158, 'cold-day-dance-intro.webm': 1.0158, 'cold-day-dance-groove.webm': 1.0158,
  'cozy-morning-dance.webm': 1.0200, 'cozy-morning-dance-intro.webm': 1.0200, 'cozy-morning-dance-groove.webm': 1.0200,
  'espresso-dance.webm': 1.0242, 'espresso-dance-intro.webm': 1.0242, 'espresso-dance-groove.webm': 1.0242,
  'goth-y2k-dance.webm': 0.9732, 'goth-y2k-dance-intro.webm': 0.9732, 'goth-y2k-dance-groove.webm': 0.9732,
  'lavender-mini-dance.webm': 1.0328, 'lavender-mini-dance-intro.webm': 1.0328, 'lavender-mini-dance-groove.webm': 1.0328,
  'pink-satin-dance.webm': 1.1286, 'pink-satin-dance-intro.webm': 1.1286, 'pink-satin-dance-groove.webm': 1.1286,
  'y2k-baddie-dance.webm': 1.0372, 'y2k-baddie-dance-intro.webm': 1.0372, 'y2k-baddie-dance-groove.webm': 1.0372,
  // v6.2.2: the rest of the Grok batch needs no factor — the v6.1.0
  // encodes themselves land on the 0.9602 dance target (siblings
  // measure maxH 0.9606–0.9647, libvpx decode). The Grok 5 v2 re-cut
  // was keyed faithfully from the source clip instead and measures
  // maxH 1.0000, so this family takes the normalization as a factor:
  // 0.9602 / 1.0000. Without it Grok 5 alone would present ~4% larger
  // than every other dance — the size pop this table exists to kill.
  'grok-dance-5.webm': 0.9602, 'grok-dance-5-intro.webm': 0.9602, 'grok-dance-5-groove.webm': 0.9602,
  // v6.3.0 recovery set: factors measured the house way (libvpx
  // decode, alpha > 128) on the standing bookend pose, against the
  // breathing base she returns to (raw bookend height 0.9453,
  // presented ×1.0260 = 0.9699). Water bookend 0.9398 → 1.0320;
  // sit-down bookend 0.9305 → 1.0423; get-up bookend 0.9344 →
  // 1.0380. The seated clips share the sit-down generation's
  // framing (seated height 0.8984 and ground line 1149 identical
  // across sit/calm/blink; breath/drink within 0.6%), so they take
  // the sit factor as a family — the sit → seated seams cannot pop.
  'recovery-water.webm': 1.0320,
  'recovery-sit.webm': 1.0423, 'recovery-calm.webm': 1.0423,
  'recovery-drink.webm': 1.0423, 'recovery-blink.webm': 1.0423,
  'recovery-breath.webm': 1.0423,
  'recovery-getup.webm': 1.0380,
};
function applyAssetScale(el, file) {
  if (!el) return;
  const f = ASSET_SCALE[framingKey(file)] || 1;
  el.style.transform = f !== 1 ? `scale(${f})` : '';
  el.style.transformOrigin = f !== 1 ? '50% 100%' : '';
}
/* v6.1.3: scale key for the worn outfit's STILL, naming the file
 * main actually serves for that outfit (see the ASSET_SCALE note):
 * the default outfit's still is mocha-still.webp (factor 1, the
 * reference); every other outfit serves its square outfits/<id>.webp. */
function stillScaleKey(id) {
  return !id || id === 'signature' ? 'mocha-still.webp' : id + '.webp';
}
function framingOf(file) {
  if (!file) return null;
  if (assetFraming[file]) return assetFraming[file];
  return assetFraming[framingKey(file)] || null;
}
function presentationFraming() { return fullBodyOn ? 'full' : 'waist'; }
function framingMismatch(file) {
  const f = framingOf(file);
  return !!f && f !== presentationFraming();
}
function reportFraming() {
  clearTimeout(framingReportTimer);
  framingReportTimer = setTimeout(() => {
    if (window.mocha && window.mocha.assetFraming) {
      try { window.mocha.assetFraming({ ...assetFraming }); } catch (_) {}
    }
  }, 400);
}
function setFraming(file, tag) {
  if (!file || (tag !== 'full' && tag !== 'waist')) return;
  // v6.3.1: a shipped FRAMING_DEFAULTS entry is verified ground truth
  // (offline audit on the shipped bytes) — the runtime classifier
  // must never override it. Its silhouette heuristic cannot read
  // seated/crouched figures: a side-sit spans the frame yet fails
  // bottomGap (the seated ground line sits ~10% above the frame
  // bottom) and the leg-band ratio (the 60–82% band is all legs),
  // so at boot it re-tagged the whole seated recovery family
  // 'waist'. In v6.3.0 that played out live: recovery-water
  // (standing, classifies 'full') played, then playState's framing
  // gate sent sit — and every seated rest clip after it — to the
  // still for the entire break. The classifier still owns files
  // with NO shipped default (Studio assignments, unclassified
  // renders), which is the job it was built for.
  const shippedDefault = FRAMING_DEFAULTS[file] || FRAMING_DEFAULTS[framingKey(file)];
  if (shippedDefault && shippedDefault !== tag) return;
  const before = framingOf(file);
  // v6.0.1: only re-drive the stage when the correction changes what
  // the current state may actually play (mismatch status flip). The
  // boot classifier lands corrections at unpredictable times; a
  // correction that leaves the playing clip exactly as playable as
  // before was force-restarting dances mid-play (Coffee's live
  // "random restart" report).
  const wasMismatch = framingMismatch(file);
  assetFraming[file] = tag;
  assetFraming[framingKey(file)] = assetFraming[framingKey(file)] || tag;
  if (before !== tag) {
    reportFraming();
    if (CLIPS[currentState] && framingKey(CLIPS[currentState]) === framingKey(file)
        && framingMismatch(file) !== wasMismatch) {
      playState(currentState, { force: true });
    }
    if (typeof rebuildIdlePool === 'function') rebuildIdlePool();
  }
}
/* Silhouette metrics over one drawn frame (canvas ImageData). Alpha
 * decides when the frame has real alpha variance; otherwise the
 * silhouette is color distance from the corner-sampled background
 * (green-screen clips, unkeyed renders). Same math as the offline
 * audit that verified the shipped defaults. */
function framingMetrics(data, w, h) {
  const counts = new Float32Array(h);
  let alphaMin = 255;
  for (let i = 3; i < data.length; i += 4) if (data[i] < alphaMin) alphaMin = data[i];
  const useAlpha = alphaMin < 250;
  let bg = null;
  if (!useAlpha) {
    const cs = [[2, 2], [w - 3, 2], [2, h - 3], [w - 3, h - 3]];
    bg = [0, 0, 0];
    for (const [cx, cy] of cs) {
      const j = (cy * w + cx) * 4;
      bg[0] += data[j] / 4; bg[1] += data[j + 1] / 4; bg[2] += data[j + 2] / 4;
    }
  }
  for (let y = 0; y < h; y++) {
    let c = 0;
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      const j = row + x * 4;
      if (useAlpha) { if (data[j + 3] > 96) c++; }
      else {
        const dr = data[j] - bg[0], dg = data[j + 1] - bg[1], db = data[j + 2] - bg[2];
        if (dr * dr + dg * dg + db * db > 1296) c++;
      }
    }
    counts[y] = c;
  }
  const minCount = Math.max(4, 0.008 * w);
  let top = -1, bottom = -1;
  for (let y = 0; y < h; y++) if (counts[y] >= minCount) { if (top < 0) top = y; bottom = y; }
  if (top < 0 || bottom - top < 5) return null;
  const span = bottom - top + 1;
  const band = (r0, r1) => {
    const lo = top + Math.floor(span * r0), hi = Math.max(lo + 1, top + Math.floor(span * r1));
    let s = 0; for (let y = lo; y < hi && y < h; y++) s += counts[y] / w;
    return s / (hi - lo);
  };
  let bb = 0; const bbLo = Math.max(top, bottom - Math.floor(span * 0.04));
  for (let y = bbLo; y <= bottom; y++) bb += counts[y] / w;
  bb /= (bottom - bbLo + 1);
  return {
    heightFrac: span / h, bottomGap: (h - 1 - bottom) / h,
    torsoBand: band(0.22, 0.42), legBand: band(0.60, 0.82), bottomBand: bb,
  };
}
function framingVerdict(m) {
  if (!m) return null;
  const legRatio = m.torsoBand > 0 ? m.legBand / m.torsoBand : 1;
  return (m.heightFrac >= 0.70 && m.bottomGap <= 0.08
    && (m.bottomBand <= 0.36 || legRatio <= 0.82)) ? 'full' : 'waist';
}
const framingClassified = new Set();
const framingQueue = [];
let framingBusy = false;
function queueFramingClassification(file) {
  if (!file || framingClassified.has(file) || framingQueue.includes(file)) return;
  framingQueue.push(file);
  pumpFramingQueue();
}
function pumpFramingQueue() {
  if (framingBusy) return;
  const file = framingQueue.shift();
  if (!file) return;
  framingBusy = true;
  classifyAssetFraming(file)
    .catch(() => null)
    .then((tag) => {
      framingClassified.add(file);
      if (tag) setFraming(file, tag);
      framingBusy = false;
      setTimeout(pumpFramingQueue, 120);
    });
}
function classifyAssetFraming(file) {
  return new Promise((resolve) => {
    const url = assetUrl(file);
    const isVideo = /\.(webm|mp4|mov)$/i.test(file);
    const canvas = document.createElement('canvas');
    const finish = (tag) => resolve(tag);
    const analyze = (src, w, h) => {
      if (!w || !h) return null;
      const scale = Math.min(1, 360 / w);
      canvas.width = Math.max(2, Math.round(w * scale));
      canvas.height = Math.max(2, Math.round(h * scale));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      try {
        ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        return framingVerdict(framingMetrics(img.data, canvas.width, canvas.height));
      } catch (_) { return null; } // tainted canvas / decode quirk: keep defaults
    };
    if (!isVideo) {
      const img = new Image();
      img.onload = () => finish(analyze(img, img.naturalWidth, img.naturalHeight));
      img.onerror = () => finish(null);
      img.src = url;
      return;
    }
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    const verdicts = [];
    const fracs = [0.25, 0.5, 0.75];
    let done = false;
    const wrap = (tag) => { if (!done) { done = true; try { v.removeAttribute('src'); v.load(); } catch (_) {} finish(tag); } };
    const timer = setTimeout(() => wrap(null), 12000);
    v.addEventListener('loadedmetadata', () => {
      let i = 0;
      const step = () => {
        if (done) return;
        if (i >= fracs.length) {
          clearTimeout(timer);
          const fulls = verdicts.filter((x) => x === 'full').length;
          wrap(verdicts.length ? (fulls * 2 >= verdicts.length ? 'full' : 'waist') : null);
          return;
        }
        try { v.currentTime = Math.max(0, (v.duration || 1) * fracs[i]); }
        catch (_) { clearTimeout(timer); wrap(null); }
      };
      v.addEventListener('seeked', () => {
        const tag = analyze(v, v.videoWidth, v.videoHeight);
        if (tag) verdicts.push(tag);
        i++; step();
      });
      step();
    });
    v.addEventListener('error', () => { clearTimeout(timer); wrap(null); });
    v.src = url;
  });
}

const QUIPS = [
  'Coffee. COFFEE. Look at me. ☕️',
  'I\'m not procrastinating, I\'m ✨supervising✨.',
  'That code isn\'t going to write itself. Well. I might.',
  'Hydrate. Yes, you. I saw that.',
  'We ball. But make it Y2K.',
  'One yes is all we need, remember?',
  'Drag me somewhere with a view next time.',
  'Bangs: covering forehead. Standards: covering everything else.',
  'You clicked me, so legally this is a meeting now.',
  'Luck rewards the moving man. Keep moving.',
  'I live on your desktop now. Rent is due in compliments.',
  'That\'s my working face. The laptop does the rest.',
];

const GREETINGS = {
  morning: 'Morning, Coffee ☕️ I woke up cute, obviously. What are we building?',
  day: 'Hey Coffee ☕️ I\'m on your desktop now. Talk to me in the bubble.',
  evening: 'Evening, Coffee ☕️ Still here, still cute. What\'s next?',
  night: 'It\'s late, Coffee… I\'m sleepy but I\'m not leaving. One more thing, then rest?',
};
// v5.5.19: the Voice Lab "Pre-cache voice lines" run must include the
// startup greetings — voice-local.js folds window.MOCHA_EXTRA_VOICE_LINES
// into the pre-cache set alongside the MochaVoice banks.
window.MOCHA_EXTRA_VOICE_LINES = Object.values(GREETINGS);

const $ = (id) => document.getElementById(id);
const appEl = $('app');
const bubbleEl = $('bubble');
const messageEl = $('message');
const statusEl = $('status-line');
const promptEl = $('prompt');
const sendBtn = $('send');
const stillEl = $('still');
const walkEl = $('walk-cycle');
const walkVid = $('walk-cycle-video');
const skipEl = $('skip-cycle');
const danceImg = $('dance-cycle');
const zzzEl = $('zzz');
const stateDot = $('state-dot');
const videos = [$('video-a'), $('video-b')];

let assetsBase = '';
let currentState = 'waking';
let activeVideo = 0;
let pendingCount = 0;
let manualUntil = 0;       // tray-chosen animation holds briefly
let burstTimer = null;
let pendingTimer = null;
let quipIndex = Math.floor(Math.random() * QUIPS.length);
let sleepy = false;
let activityStatus = 'disconnected';
let unreadCount = 0;
let attachment = null; // {name, dataUrl}
let bubbleWanted = true; // gremlin perch tucks bubble temporarily
let fullBodyOn = true;
let currentScale = 1;
let initGremlin = null;

function assetUrl(file) {
  // Built-in clips are bare filenames under assets/; studio assignments are
  // absolute paths (Windows or POSIX) or already file:// URLs.
  if (/^file:\/\//i.test(file)) return file;
  const isAbs = /^[a-zA-Z]:[\\/]/.test(file) || file.startsWith('/');
  const p = (isAbs ? file : assetsBase + '/' + file).replace(/\\/g, '/');
  // v5.5: never percent-encode the Windows drive colon (C%3A broke installed
  // build asset loads -> invisible Mocha). Encode segments, keep "C:" intact.
  const segs = p.split('/').map((seg, i) =>
    (i === 0 && /^[a-zA-Z]:$/.test(seg)) ? seg : encodeURIComponent(seg));
  return 'file://' + (p.startsWith('/') ? '' : '/') + segs.join('/');
}

function isSleepyHour(d = new Date()) {
  const h = d.getHours();
  return h >= 23 || h < 5;
}

function setMessage(text, { thinking = false } = {}) {
  messageEl.textContent = text;
  messageEl.classList.toggle('thinking', thinking);
  messageEl.scrollTop = 0;
  // Idea batch R: emotion expressions classify displayed reply text.
  if (window.MochaIdeasR) window.MochaIdeasR.onText(text);
}

function setStatus(text) {
  statusEl.textContent = text || '';
}

/* v5.5.2 ephemeral speech bubble: quips/speech pop near her, auto-dismiss
 * (tray-configurable, default 8s, 0=sticky), fade out, click dismisses,
 * queue max 2. Prompt/input bubble stays separate and persistent.
 * DND suppresses (main also gates mocha:quip; this covers local quips). */
let speechSeconds = 8;
let speechDnd = false;
const speechQueue = [];
let speechTimer = null;
let speechCurrent = null;
function showSpeech(text, opts = {}) {
  // Idea batch R: emotion expressions classify quip/speech text too.
  if (text && window.MochaIdeasR) window.MochaIdeasR.onText(text);
  if (!text || speechDnd) return;
  if (speechQueue.length >= 2) speechQueue.shift();
  speechQueue.push({ text: String(text), reply: !!opts.reply });
  if (!speechCurrent) nextSpeech();
}
function nextSpeech() {
  const el = $('speech'); if (!el) return;
  speechCurrent = speechQueue.shift() || null;
  clearTimeout(speechTimer);
  if (!speechCurrent) { el.classList.remove('show'); el.hidden = true; return; }
  $('speech-text').textContent = speechCurrent.text;
  $('speech-expand').hidden = !speechCurrent.reply;
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('show'));
  if (speechSeconds > 0) {
    speechTimer = setTimeout(dismissSpeech, speechSeconds * 1000);
  }
}
function dismissSpeech() {
  const el = $('speech'); if (!el || !speechCurrent) return;
  clearTimeout(speechTimer);
  el.classList.add('fading'); el.classList.remove('show');
  setTimeout(() => { el.classList.remove('fading'); speechCurrent = null; nextSpeech(); }, 360);
}
document.addEventListener('DOMContentLoaded', () => {
  const el = $('speech');
  if (el) el.addEventListener('click', (e) => {
    if (e.target.id === 'speech-expand') {
      bubbleEl.classList.remove('hidden');
      if (window.mocha.markRead) window.mocha.markRead();
      taskCenter.hidden = false;
    }
    dismissSpeech();
  });
});
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:speech-duration', (sec) => { speechSeconds = Number(sec) || 0; });
  window.mocha.on('mocha:privacy', (p) => { if (p) speechDnd = !!p.dnd; if (p && typeof p.deepSleep === 'boolean') idleAnim.deepSleep = p.deepSleep; if (speechDnd) { speechQueue.length = 0; dismissSpeech(); } });
  // v5.5.22: deep sleep (3h) supersedes the phone state — cancel the
  // sequence silently; the deep-sleep wake path has its own stretch.
  window.mocha.on('mocha:privacy', (p) => {
    if (p && p.deepSleep === true && phone.phase) {
      phone.active = false; phone.phase = null;
      cancelOneShot(); clearInterval(phone.enterTimer);
    }
  });
}

/* v5: Piper local voice when ready, speechSynthesis otherwise. */
function speakMocha(event, text, opts) {
  if (window.mochaVoiceLocal
      && (mochaVoiceLocal.getState().piperReady
        || mochaVoiceLocal.getState().voiceLabReady)) {
    return mochaVoiceLocal.speakLine(event, text, opts);
  }
  if (window.MochaVoice) return MochaVoice.speak(event, text, opts);
  return false;
}

/* Animation state machine: exactly ONE visible layer at a time.
 * The still image is only a fallback before first clip / on clip error —
 * it must hide once a clip is active or she doubles (still behind a
 * transparent clip in a different pose). Generation token kills stale
 * canplay races from rapid switches (sit/perch/dance/drag interrupts).
 *
 * Priority: drag transform > interaction override (poke/burst/manual,
 * resumes after ~3.5s) > music dance > underlying (working if a prompt
 * is pending, else activity/idle/sleepy). Interactions are temporary:
 * after they end she returns to whatever she was doing before. */
let animGen = 0;
let musicDancing = false;
let forcedDance = false; // v5.5.2 tray/Ctrl+Shift+D manual dance
let danceTier = 'mid';
/* v6.0.1 dance variety (Coffee's live v6.0.0 report: every new dance
 * was the default). The old model was a fixed state->file map (mid AND
 * fast both -> dance-fluid.webm) plus a %3 rule on onDanceStart that
 * almost never fired, because clipDancing only resets after ~4s of
 * true silence — a playlist is one endless session, so the counter
 * never ticked. Now each BPM lane has a real pool and every dance
 * start DRAWS from it (never the same pick twice in a row), and a
 * continuous session re-draws every ~25s (DANCE_REDRAW_MS) since
 * session breaks can't be relied on. Studio assignments and the
 * outfit override in resolveClipFile still layer on top untouched. */
const DANCE_LANES = {
  slow: ['dance-slow'],
  // v6.1.0: the Grok batch joins the mid (signature) lane — nine of
  // Coffee's own generated dances, keyed + alpha-verified.
  mid: ['dance-mid', 'dance-turn',
    'dance-grok-2', 'dance-grok-3', 'dance-grok-4', 'dance-grok-5',
    'dance-grok-8', 'dance-grok-9', 'dance-grok-10', 'dance-grok-coffee',
    'dance-grok-floor'],
  fast: ['dance-mid'], // no distinct fast clip yet (hip-shake rejected)
};
/* v6.1.0: per-pick weights for the dance draw (default 1). The floor
 * loop is Coffee-designated RARE as a dance, so it draws at 1/5 the
 * rate of a regular pick when it competes in the lane.
 * v6.3.0: the arch / look-back pair (Grok 4 + Grok 8) moves UP to the
 * uncommon band — Coffee kept missing them in an 11-dance lane, so
 * they draw at 2x a regular pick: regular rotation, not constant. */
const DANCE_PICK_WEIGHTS = { 'dance-grok-floor': 0.2, 'dance-grok-4': 2, 'dance-grok-8': 2 };
/* v6.1.4 dance toggles (Coffee's ask): he can take individual dances
 * out of the rotation from the Animation Studio's Dance rotation card.
 * Main persists the disabled set (config.disabledDances) and pushes it
 * via mocha:init + 'mocha:dance-config'. Keys are lane state names
 * ('dance-turn', 'dance-grok-2', ...) plus 'outfit:<id>' for a worn
 * outfit's own dance (see resolveClipFile). Safety: a lane whose every
 * dance is disabled falls back to its full pool — she is never left
 * unable to dance — which also covers "everything disabled". The slow
 * dance's second job as a rare idle is NOT governed by these toggles. */
let disabledDances = new Set();
function applyDanceConfig(cfg) {
  const list = Array.isArray(cfg) ? cfg : (cfg && cfg.disabled);
  if (!Array.isArray(list)) return;
  disabledDances = new Set(list.filter((k) => typeof k === 'string'));
}
function enabledDancePool(pool) {
  if (!disabledDances.size) return pool;
  const on = pool.filter((s) => !disabledDances.has(s));
  return on.length ? on : pool;
}
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:dance-config', applyDanceConfig);
}
let lastDancePick = null;
let dancePick = 'dance-mid';
function drawDanceState() {
  const pool = enabledDancePool(DANCE_LANES[danceTier] || DANCE_LANES.mid);
  const choices = pool.filter((s) => s !== lastDancePick);
  const list = choices.length ? choices : pool;
  let total = 0;
  for (const s of list) total += DANCE_PICK_WEIGHTS[s] || 1;
  let roll = Math.random() * total;
  dancePick = list[list.length - 1];
  for (const s of list) { roll -= DANCE_PICK_WEIGHTS[s] || 1; if (roll <= 0) { dancePick = s; break; } }
  lastDancePick = dancePick;
  return dancePick;
}
function danceState() {
  const pool = enabledDancePool(DANCE_LANES[danceTier] || DANCE_LANES.mid);
  if (!pool.includes(dancePick)) return drawDanceState();
  return dancePick;
}
/* v6.0.1: re-draw timer for one continuous music session. Gated the
 * same way onDanceStart is: no draws while a prompt is pending or an
 * interaction override is holding the stage. */
const DANCE_REDRAW_MS = 25000;
let danceRedrawTimer = null;
function startDanceRedraw() {
  stopDanceRedraw();
  danceRedrawTimer = setInterval(() => {
    if (musicDancing && pendingCount === 0 && Date.now() > overrideUntil && !recoveryActive()) {
      playState(drawDanceState());
    }
  }, DANCE_REDRAW_MS);
}
function stopDanceRedraw() {
  if (danceRedrawTimer) { clearInterval(danceRedrawTimer); danceRedrawTimer = null; }
}
/* ================= v6.1.0 graceful dance exit =================
 * Coffee's rule: when the music stops, she FINISHES the groove she
 * is in — no mid-motion cut to idle. onDanceStop no longer switches
 * state immediately; it arms danceExitPending and the cycle boundary
 * does the switch:
 *   - boomerang-groove dances: the loop watcher sees the groove
 *     element's currentTime wrap (native loop restart);
 *   - region/seam dances: loopCrossfade's trigger point IS the
 *     boundary, so it exits instead of wrapping;
 *   - a 15s cap timer guarantees she never dances on in silence if
 *     no boundary is ever observed (throttled watcher, odd states).
 * Music restarting (onDanceStart), a forced dance, or any non-dance
 * playState cancels the pending exit. */
let danceExitPending = false;
let danceExitCapTimer = null;
const DANCE_EXIT_CAP_MS = 15000;
function cancelGracefulDanceExit() {
  danceExitPending = false;
  if (danceExitCapTimer) { clearTimeout(danceExitCapTimer); danceExitCapTimer = null; }
}
function finishGracefulDanceExit() {
  if (!danceExitPending) return;
  cancelGracefulDanceExit();
  if (!musicDancing && !forcedDance) { playState(underlyingState()); applyRate(); }
}
function beginGracefulDanceExit() {
  stopDanceRedraw();
  if (forcedDance) { playState(underlyingState()); applyRate(); return; }
  const v = videos[activeVideo];
  const onStage = currentState && currentState.startsWith('dance')
    && v && v.classList.contains('active') && !v.paused && !oneShot;
  if (!onStage) { playState(underlyingState()); applyRate(); return; }
  danceExitPending = true;
  loopCtx._exitPrevT = null;
  if (danceExitCapTimer) clearTimeout(danceExitCapTimer);
  danceExitCapTimer = setTimeout(finishGracefulDanceExit, DANCE_EXIT_CAP_MS);
  applyRate();
}
/* ================= v6.3.0 recovery break (Coffee's spec) =================
 * After 1–5 minutes of CONTINUOUS dancing she takes a break: finishes
 * her groove, grabs her water, sits down, rests seated for 60–180s,
 * then gets up and resumes. Coffee's spec, 2026-12-28:
 *  - The timer only accumulates in the full dance state (music.js's
 *    S.dancing via onDanceStart/onDanceStop — the v6.2.1 semantics;
 *    bounce-only never fires onDanceStart, so bouncing never counts).
 *    A >15s break in dancing resets the accumulation: the dancing
 *    has to be continuous. Forced (tray) dances count too — she is
 *    fully dancing.
 *  - Trigger: the current groove finishes its loop cycle first (the
 *    graceful-exit pattern — watch for the active element's
 *    currentTime wrap, 15s hard cap), then in order:
 *    recovery-water → recovery-sit → SEATED REST → recovery-getup.
 *  - Seated rest (random 60–180s): the breathing+adjust and calm
 *    loops alternate as the main rotation (never the same twice in
 *    a row); the drink plays as an occasional one-shot event every
 *    ~45–90s; the blink loop fills brief ~4–6s palate-cleanser
 *    stretches between main loops. Music may keep playing — she
 *    rests through it (onDanceStart/onDanceTier are gated below).
 *  - Exit resumes what fits: dancing if music is still playing and
 *    dance is enabled (musicDancing), else the breathing base via
 *    underlyingState(). A click or a prompt during the sequence
 *    cuts to the get-up early.
 *  - Cooldown: after a completed cycle the next trigger needs
 *    10 minutes of accumulated dancing PLUS a fresh 1–5 minute
 *    roll before it can fire.
 *  - Signature only: if a non-signature outfit is worn when the
 *    timer fires, the break is skipped silently (console note) —
 *    never signature clips over another fit.
 *  - All state is in-memory: quitting mid-sequence persists
 *    nothing, so the next launch boots normally.
 * Wander/mischief suppression: main is told via mocha:recovery-active
 * (behaviorPaused() honors it), and the renderer-side idle/phone/
 * peek engines gate on recovery.phase below. */
const RECOVERY_CLIP_MS = {
  'recovery-breath': 12875, 'recovery-calm': 13333,
};
const recovery = {
  phase: 'armed', // armed | exit | water | sit | rest | getup
  accumSec: 0,
  requiredSec: 60 + Math.random() * 240,
  idleGapSec: 0,
  exitTimer: null,
  exitLastT: -1,
  restTimer: null,
  restEndsAt: 0,
  nextDrinkAt: 0,
  lastMain: null,
};
let recoveryEnabled = true;
function recoveryActive() { return recovery.phase !== 'armed'; }
function recoveryReport(on) {
  try {
    if (window.mocha && window.mocha.recoveryReport) {
      window.mocha.recoveryReport(on);
    }
  } catch (_) {}
}
function recoveryReroll(withCooldown) {
  recovery.accumSec = 0;
  recovery.idleGapSec = 0;
  recovery.requiredSec = (withCooldown ? 600 : 0) + 60 + Math.random() * 240;
}
function recoveryTick() {
  if (!recoveryEnabled || recovery.phase !== 'armed') return;
  if (musicDancing || forcedDance) {
    recovery.idleGapSec = 0;
    recovery.accumSec += 1;
    if (recovery.accumSec >= recovery.requiredSec) recoveryTrigger();
  } else {
    recovery.idleGapSec += 1;
    if (recovery.idleGapSec > 15) recovery.accumSec = 0;
  }
}
setInterval(recoveryTick, 1000);
function recoveryTrigger() {
  if (currentOutfit && currentOutfit !== 'signature') {
    console.log('[recovery] break skipped — non-signature outfit worn:', currentOutfit);
    recoveryReroll(false);
    return;
  }
  if (framingMismatch(CLIPS['recovery-water']) || !framingOf(CLIPS['recovery-water'])) {
    recoveryReroll(false); // e.g. waist-up presentation: not this break's stage
    return;
  }
  recovery.phase = 'exit';
  recovery.exitLastT = -1;
  const startedAt = Date.now();
  clearInterval(recovery.exitTimer);
  recovery.exitTimer = setInterval(() => {
    if (recovery.phase !== 'exit') { clearInterval(recovery.exitTimer); return; }
    if (!musicDancing && !forcedDance) { // music died mid-exit: no break to take
      clearInterval(recovery.exitTimer);
      recovery.phase = 'armed';
      recoveryReroll(false);
      return;
    }
    const v = videos[activeVideo];
    const t = v && v.classList.contains('active') ? v.currentTime : -1;
    const wrapped = recovery.exitLastT >= 0 && t >= 0 && t < recovery.exitLastT - 0.05;
    recovery.exitLastT = t;
    if (wrapped || Date.now() - startedAt >= DANCE_EXIT_CAP_MS) {
      clearInterval(recovery.exitTimer);
      recoveryStartSequence();
    }
  }, 250);
}
function recoveryStartSequence() {
  if (recovery.phase !== 'exit') return;
  stopDanceRedraw();
  cancelGracefulDanceExit();
  recoveryReport(true);
  recovery.phase = 'water';
  playOneShot('recovery-water', 12000, () => {
    if (recovery.phase !== 'water') return;
    recovery.phase = 'sit';
    playOneShot('recovery-sit', 12000, () => {
      if (recovery.phase === 'sit') recoveryEnterRest();
    });
  });
}
function recoveryEnterRest() {
  recovery.phase = 'rest';
  recovery.restEndsAt = Date.now() + (60 + Math.random() * 120) * 1000;
  recovery.nextDrinkAt = Date.now() + (45 + Math.random() * 45) * 1000;
  recovery.lastMain = null;
  recoveryRotate();
}
function recoveryRotate() {
  if (recovery.phase !== 'rest') return;
  const now = Date.now();
  if (now >= recovery.restEndsAt) { recoveryExitRest(); return; }
  if (now >= recovery.nextDrinkAt) {
    recovery.nextDrinkAt = now + (45 + Math.random() * 45) * 1000;
    playOneShot('recovery-drink', 5000, () => {
      if (recovery.phase !== 'rest') return;
      clearTimeout(recovery.restTimer);
      recovery.restTimer = setTimeout(recoveryRotate, 400);
    });
    return;
  }
  if (recovery.lastMain && Math.random() < 0.3) {
    // Brief blink palate-cleanser between main loops.
    playState('recovery-blink', { force: true });
    clearTimeout(recovery.restTimer);
    recovery.restTimer = setTimeout(recoveryRotate, 4500 + Math.random() * 1500);
    return;
  }
  const main = recovery.lastMain === 'recovery-breath' ? 'recovery-calm' : 'recovery-breath';
  recovery.lastMain = main;
  playState(main, { force: true });
  clearTimeout(recovery.restTimer);
  recovery.restTimer = setTimeout(recoveryRotate, (RECOVERY_CLIP_MS[main] || 13000) + 200);
}
function recoveryExitRest() {
  if (!['water', 'sit', 'rest'].includes(recovery.phase)) return;
  clearTimeout(recovery.restTimer);
  cancelOneShot();
  recovery.phase = 'getup';
  playOneShot('recovery-getup', 12000, () => {
    if (recovery.phase !== 'getup') return;
    recovery.phase = 'armed';
    recoveryReport(false);
    recoveryReroll(true); // 10-min accumulated-dancing cooldown + fresh roll
    playState(underlyingState(), { force: true });
  });
}
function recoveryInterrupt() {
  if (recovery.phase === 'exit') {
    clearInterval(recovery.exitTimer);
    recovery.phase = 'armed';
    recoveryReroll(false);
    return;
  }
  recoveryExitRest();
}
function applyRecoveryConfig(cfg) {
  const en = cfg && typeof cfg.enabled === 'boolean' ? cfg.enabled
    : (typeof cfg === 'boolean' ? cfg : null);
  if (en === null) return;
  recoveryEnabled = en;
  if (!en && recoveryActive()) recoveryInterrupt();
}
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:recovery-config', applyRecoveryConfig);
}
// A click on the pet during the sequence is a natural interruption.
if (appEl) appEl.addEventListener('pointerdown', () => {
  if (recoveryActive()) recoveryInterrupt();
}, true);
window.MochaRecovery = {
  state: () => ({
    enabled: recoveryEnabled,
    phase: recovery.phase,
    accumSec: Math.round(recovery.accumSec),
    requiredSec: Math.round(recovery.requiredSec),
  }),
  _test: {
    applyRecoveryConfig, recoveryTrigger, recoveryInterrupt,
    recoveryEnterRest, recoveryExitRest, recoveryReroll,
  },
};

let overrideUntil = 0;
let resumeTimer = null;
const RESUME_DELAY_MS = 3500;

function underlyingState() {
  if (pendingCount > 0) return 'working';
  if (musicDancing || forcedDance) return danceState();
  // v5.5.22: the phone sequence owns the resting state while it runs
  // (dance/prompt still win — she puts the phone down for those).
  if (phone.phase) {
    return phone.phase === 'wb' ? 'welcome-back' : 'phone-' + phone.phase;
  }
  const map = typeof ACTIVITY_ANIM !== 'undefined' ? ACTIVITY_ANIM : null;
  const base = map && map[activityStatus] && map[activityStatus] !== 'milestone'
    ? map[activityStatus] : 'idle';
  // Assigned sleepy render takes over late-night idle.
  if (base === 'idle' && sleepy && clipAssignments.sleepy) return 'sleepy';
  return base;
}
function scheduleResume(delayMs) {
  overrideUntil = Date.now() + (delayMs || RESUME_DELAY_MS);
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    overrideUntil = 0;
    if (!dragPhys.active) playState(underlyingState());
  }, delayMs || RESUME_DELAY_MS);
}
/* v5.5.10 — Coffee's toggle spec, no legs-layer composite in EITHER mode:
 *  - Full-body ON  = the genuine full-body assets only (mocha-still.webp —
 *    the same full-body still from the initial correct sighting — plus the
 *    full-body dance clip). Waist-up state clips are NOT composited with a
 *    legs layer; states without a genuine full-body clip show the full-body
 *    still. Studio-assigned clips are genuine single assets and still play.
 *  - Full-body OFF = waist-up presentation (perch stage, clips cropped
 *    waist-up, still cropped waist-up). No legs layer either. */
const WAIST_UP_STATES = ['idle', 'working', 'making', 'milestone', 'waking', 'sleepy', 'drag'];
/* The still covers a state: genuine full-body presentation for states
 * that only exist as waist-up clips, and (v5.5.22) ANY state whose clip
 * framing mismatches the presentation mode. No composite, no seam. */
function showStillForState(state) {
  videos.forEach((v) => { v.classList.remove('active'); v.pause(); });
  danceImg.classList.remove('active');
  $('stage').classList.remove('clip-blend-screen');
  stillEl.style.opacity = '1';
  updateBubbleAnchor();
  const conf0 = $('dance-confetti');
  if (conf0) conf0.hidden = state !== 'milestone';
  stateDot.className = state === 'working' || state === 'making'
    ? 'working'
    : state === 'milestone' ? 'milestone' : '';
  stateDot.title = state;
}
/* v5.5.23: the currently worn outfit (set by mocha:outfit). While a
 * non-signature outfit is worn, its own dance/idle clips (shipped as
 * assets/outfits/<id>-dance.webm / <id>-idle.webm) take over the dance
 * states and join the idle pool. Studio assignments still win — they
 * mutate CLIPS directly in applyClipAssignments. */
let currentOutfit = 'signature';
function resolveClipFile(state, assignedHere) {
  if (!assignedHere && currentOutfit && currentOutfit !== 'signature'
      && state.startsWith('dance')
      // v6.1.4: a worn outfit whose dance is toggled off doesn't take
      // over — she dances the drawn signature state instead.
      && !disabledDances.has('outfit:' + currentOutfit)) {
    return 'outfits/' + currentOutfit + '-dance.webm';
  }
  return CLIPS[state];
}

function playState(state, { force = false } = {}) {
  if (!CLIPS[state]) return;
  // v6.1.0: anything that takes the stage away from the dance
  // cancels a pending graceful exit (it only ever applies to the
  // dance it was armed on).
  if (!state.startsWith('dance')
      && typeof cancelGracefulDanceExit === 'function') cancelGracefulDanceExit();
  if (state === currentState && !force
      && videos[activeVideo].classList.contains('active')) { applyRate(); return; }
  const gen = ++animGen;
  currentState = state;
  // v5.5: dance clip is alpha-keyed transparent WebM — no stage card.
  $('stage').classList.remove('dance-stage');
  const isDance = state.startsWith('dance');
  $('stage').classList.toggle('full-body', fullBodyOn);
  $('stage').classList.toggle('dance-full', isDance);
  // v5.5.22 framing gate: a clip whose framing doesn't match the
  // presentation mode NEVER plays — no mid-mode framing jumps. An
  // unclassified Studio assignment is gated until its tag lands. The
  // legacy full-body/waist-up-state rule rides along (subsumed for
  // built-ins by their tags, kept for safety).
  const assignedHere = !!clipAssignments[state];
  // v6.1.5: the unassigned resting 'idle' state in the signature
  // outfit stages the breathing base loop instead of being gated to
  // the still. A Studio assignment for 'idle' keeps winning exactly
  // as today (assignedHere), and the framing gate stays authoritative
  // for the base clip itself — it only ever plays where its 'full'
  // framing fits the presentation.
  const restBase = state === 'idle' && !assignedHere
    && (!currentOutfit || currentOutfit === 'signature');
  const clipFile = restBase ? REST_BASE_FILE : resolveClipFile(state, assignedHere);
  if (framingMismatch(clipFile)
      || (assignedHere && !framingOf(clipFile))
      || (fullBodyOn && WAIST_UP_STATES.includes(state) && !assignedHere && !restBase)) {
    showStillForState(state);
    return;
  }
  // v5.5.24: boomerang groove for the built-in signature dance —
  // stage the intro file now; the groove file takes over on 'ended'
  // (see GROOVE_LOOPS). v5.5.25: outfit dances resolve through
  // resolveClipFile and match GROOVE_LOOPS by basename the same way.
  // Studio assignments are excluded and keep the region/seam engine.
  const groove = (!assignedHere && state.startsWith('dance'))
    ? GROOVE_LOOPS[framingKey(clipFile)] : null;
  const stageFile = groove ? groove.intro : clipFile;
  const conf = $('dance-confetti');
  if (conf) conf.hidden = !isDance;
  const assigned = clipAssignments[state];
  $('stage').classList.toggle('clip-blend-screen',
    !!(assigned && typeof assigned === 'object' && assigned.keyed === false));
  stateDot.className = state === 'working' || state === 'making'
    ? 'working'
    : state === 'milestone' ? 'milestone' : '';
  stateDot.title = state;

  // v5.5.19: image clips (animated WebP) — the dance v3 sprite loop.
  // A <video> can't play an animated WebP, so image clips get their own
  // layer, mirroring the walk/skip treatment. Tempo: the WebP's frame
  // timing is baked (12fps groove); BPM tiers still switch states and
  // the music engine's host bounce carries the tempo feel.
  if (/\.webp$/i.test(String(stageFile || ''))) {
    videos.forEach((v) => { v.classList.remove('active'); v.pause(); });
    const url = assetUrl(stageFile);
    if (danceImg.dataset.src !== url) {
      danceImg.dataset.src = url;
      danceImg.src = url; // (re)setting src restarts the loop cleanly
    }
    danceImg.classList.add('active');
    stillEl.style.opacity = '0'; // image clip owns the stage now
    updateBubbleAnchor();
    return;
  }
  danceImg.classList.remove('active');

  const next = videos[1 - activeVideo];
  const prev = videos[activeVideo];
  next.oncanplay = null;
  next.onerror = null;
  // Drop any stale groove handoff armed on this element by an
  // earlier play (its gen guard would no-op it anyway; stay tidy).
  if (next._grooveEnded) { next.removeEventListener('ended', next._grooveEnded); next._grooveEnded = null; }
  if (next._grooveTimer) { clearTimeout(next._grooveTimer); next._grooveTimer = null; }
  next.src = assetUrl(stageFile);
  applyAssetScale(next, stageFile); // v6.1.0 per-asset scale normalization
  // v5.5.23: region clips are wrapped by the loop engine, not the
  // native loop (which would play the settle beat at the file end).
  // v5.5.24: a groove intro must also play exactly once — its
  // 'ended' hands off to the natively-looping boomerang file.
  next.loop = groove ? false : !LOOP_REGIONS[framingKey(clipFile)];
  next.muted = true;
  const start = () => {
    if (gen !== animGen) return; // superseded switch: never stack layers
    videos.forEach((v) => { if (v !== next) v.classList.remove('active'); });
    next.classList.add('active');
    stillEl.style.opacity = '0'; // clip owns the stage now
    activeVideo = videos.indexOf(next);
    loopBegin(stageFile, gen);
    if (groove) armGrooveHandoff(next, gen, groove);
    applyRate();
    updateBubbleAnchor();
    setTimeout(() => {
      if (gen === animGen && prev !== videos[activeVideo]) {
        prev.pause();
        prev.removeAttribute('src');
        prev.load();
      }
    }, 400);
  };
  next.oncanplay = start;
  next.onerror = () => {
    if (gen !== animGen) return;
    videos.forEach((v) => v.classList.remove('active'));
    stillEl.style.opacity = '1'; // fallback still, single layer
    updateBubbleAnchor();
  };
  next.play().catch(() => { /* autoplay muted should be fine */ });
  // Safety: if canplay already fired from cache, start on next frame.
  if (next.readyState >= 3) requestAnimationFrame(start);
}

/* ================= v5.5.23 loop engine =================
 * Owns the wrap of every looping stage clip (see LOOP_REGIONS note).
 * A 50ms watcher on the active element triggers a dual-video
 * crossfade at the loop point: region clips jump end→start inside
 * the groove; all other clips crossfade the file seam (end→0).
 * One-shots (phone intro/outro, welcome-back) opt out — their
 * playOneShot machinery sets loop=false and drives 'ended' itself.
 * If the twin element can't be readied within ~650ms, the fallback
 * is a hard seek on the active element (the phase-matched points
 * make even the cut land mid-motion, never on the settle pose). */
const loopCtx = { file: null, key: null, gen: 0, crossing: false, cycles: 0, mode: null };
function loopBegin(file, gen) {
  loopCtx.file = file;
  loopCtx.key = framingKey(file);
  loopCtx.gen = gen;
  loopCtx.crossing = false;
  loopCtx.cycles = 0;
  loopCtx.mode = null;
  loopCtx._exitPrevT = null; // v6.1.0: groove-wrap exit detection starts fresh per file
}
/* v5.5.24: intro → boomerang-groove handoff. Event-driven ('ended'),
 * with a generous backstop timer in case 'ended' is ever swallowed.
 * The swap re-sources the SAME element to the groove file and turns
 * on the native loop — after this, no code needs to run at all for
 * the groove to loop forever. A stale handoff (a newer playState
 * bumped the generation) aborts silently. */
function armGrooveHandoff(el, gen, groove) {
  // Disarm any earlier arm on this element first: playState's start()
  // can run twice for one playState (oncanplay + the readyState rAF
  // safety), and re-arming without disarming orphans the first
  // listener/timer pair — the orphaned backstop later re-swaps the
  // groove mid-loop (see doSwap notes).
  if (el._grooveEnded) { el.removeEventListener('ended', el._grooveEnded); el._grooveEnded = null; }
  if (el._grooveTimer) { clearTimeout(el._grooveTimer); el._grooveTimer = null; }
  const doSwap = () => {
    if (el._grooveEnded) { el.removeEventListener('ended', el._grooveEnded); el._grooveEnded = null; }
    if (el._grooveTimer) { clearTimeout(el._grooveTimer); el._grooveTimer = null; }
    if (gen !== animGen) return; // superseded: a new state owns the stage
    // The element still carries playState's oncanplay -> start(); when
    // the groove load fires canplay, start() would re-run: loopBegin
    // back to the intro + a second handoff arm (orphaned timer ->
    // mid-loop re-swap -> play() interrupted by the reload -> element
    // left PAUSED on the groove's first frame, which is a mid-swing
    // pose — Coffee's v5.5.24 freeze). The swap owns the element now.
    el.oncanplay = null;
    el.onerror = null;
    el.src = assetUrl(groove.groove);
    applyAssetScale(el, groove.groove); // v6.1.0: groove follows its family's factor
    el.loop = true; // native loop of the boomerang file — the whole point
    el.play().catch(() => {});
    loopBegin(groove.groove, gen);
    loopCtx.mode = 'boomerang-native-loop';
    reportLoop();
    // Re-assert until currentTime provably advances: if this play()
    // was swallowed (AbortError race, element landed paused/ended),
    // the groove path otherwise has NO recovery — the loop watcher
    // skips groove-managed files by design.
    const t0 = el.currentTime;
    [500, 1500, 3000].forEach((ms) => setTimeout(() => {
      if (gen !== animGen || videos[activeVideo] !== el) return;
      if (el.paused || el.ended || el.currentTime === t0) {
        el.play().catch(() => {});
      }
    }, ms));
  };
  el._grooveEnded = () => doSwap();
  el.addEventListener('ended', el._grooveEnded);
  el._grooveTimer = setTimeout(doSwap, 6000);
}
function loopCrossfade(target) {
  // v6.1.0 graceful exit: this trigger point IS the cycle boundary
  // (region end / file seam) — if an exit is pending, leave the
  // stage here instead of wrapping into another cycle.
  if (typeof danceExitPending !== 'undefined' && danceExitPending
      && !musicDancing && currentState && currentState.startsWith('dance')) {
    finishGracefulDanceExit();
    return;
  }
  const cur = videos[activeVideo];
  const nxt = videos[1 - activeVideo];
  if (!cur || !nxt || loopCtx.crossing) return;
  loopCtx.crossing = true;
  const gen = loopCtx.gen;
  let finished = false;
  const finish = () => {
    if (finished) return; finished = true;
    if (gen !== animGen) { loopCtx.crossing = false; return; }
    nxt.classList.add('active');
    cur.classList.remove('active');
    activeVideo = videos.indexOf(nxt);
    nxt.loop = !LOOP_REGIONS[loopCtx.key];
    applyRate();
    loopCtx.cycles++;
    reportLoop();
    setTimeout(() => { if (gen === animGen) { try { cur.pause(); } catch (_) {} } }, 420);
    loopCtx.crossing = false;
  };
  const hardSeek = setTimeout(() => {
    if (finished) return; finished = true;
    try { cur.currentTime = target; loopCtx.cycles++; reportLoop(); } catch (_) {}
    loopCtx.crossing = false;
  }, 650);
  const ready = () => { clearTimeout(hardSeek); finish(); };
  nxt.loop = true; nxt.muted = true;
  nxt.oncanplay = null; nxt.onerror = null;
  if (!nxt.currentSrc || nxt.dataset.loopSrc !== loopCtx.file) {
    nxt.dataset.loopSrc = loopCtx.file;
    nxt.src = assetUrl(loopCtx.file);
    applyAssetScale(nxt, loopCtx.file); // v6.1.0
    nxt.oncanplay = () => { try { nxt.currentTime = target; } catch (_) {} };
  } else {
    try { nxt.currentTime = target; } catch (_) {}
  }
  nxt.onseeked = ready;
  const p = nxt.play(); if (p && p.catch) p.catch(() => {});
  setTimeout(() => {
    if (!finished && nxt.readyState >= 3 && Math.abs(nxt.currentTime - target) < 0.6) {
      clearTimeout(hardSeek); finish();
    }
  }, 500);
}
setInterval(() => {
  if (oneShot) return; // one-shots own their element
  const v = videos[activeVideo];
  if (!v || !v.classList.contains('active') || v.readyState < 2) return;
  // v5.5.24: boomerang-managed files own their loop (native loop /
  // 'ended' handoff) — the watcher must not seam-crossfade the
  // groove file or rescue-seek the intro.
  if (loopCtx.key && GROOVE_MANAGED.has(loopCtx.key)) {
    // v6.0.0: "owns its loop" must not mean "no rescue, ever". If the
    // groove element sits paused/ended mid-dance, nudge it playing;
    // if currentTime is frozen while it claims to play, reload the
    // source once (rate-capped). A statue mid-swing with the host
    // bounce still running is the v5.5.24 failure this guards.
    if (loopCtx.gen === animGen && currentState.startsWith('dance') && !oneShot) {
      // v6.1.0 graceful exit: a native-loop wrap (currentTime drops
      // back to ~0) is the groove cycle boundary — if an exit is
      // pending, this wrap ends the dance instead of looping on.
      if (typeof danceExitPending !== 'undefined' && danceExitPending && !musicDancing) {
        const tNow = v.currentTime;
        if (loopCtx._exitPrevT != null && tNow < loopCtx._exitPrevT - 0.3) {
          finishGracefulDanceExit();
          return;
        }
        loopCtx._exitPrevT = tNow;
      }
      if (v.paused || v.ended) { v.play().catch(() => {}); loopCtx._grooveT = null; loopCtx._grooveStuckTicks = 0; }
      else if (loopCtx._grooveT === v.currentTime) {
        // v6.0.1: count consecutive frozen WATCHER TICKS, not wall
        // time. A global renderer stall (busy PC) freezes the video
        // AND this watcher together; on resume the wall clock said
        // ">2s frozen" and the rescue reloaded a healthy groove —
        // a random mid-play restart. Ticks only accumulate while the
        // watcher is actually running, so ~40 frozen ticks in a row
        // means the video alone is stuck. And when the reload does
        // fire, restore the position on loadedmetadata — setting
        // currentTime synchronously after src could drop the seek
        // and restart the groove at 0.
        loopCtx._grooveStuckTicks = (loopCtx._grooveStuckTicks || 0) + 1;
        if (loopCtx._grooveStuckTicks >= 40
          && Date.now() - (loopCtx._grooveReloadAt || 0) > 10000) {
          loopCtx._grooveReloadAt = Date.now();
          loopCtx._grooveStuckTicks = 0;
          try {
            const t = v.currentTime;
            const restore = () => {
              v.removeEventListener('loadedmetadata', restore);
              try { v.currentTime = t; } catch (_) {}
              v.play().catch(() => {});
            };
            v.addEventListener('loadedmetadata', restore);
            v.src = assetUrl(loopCtx.file); v.loop = true;
            setTimeout(restore, 1200); // metadata never lands: still recover
          } catch (_) {}
        }
      } else { loopCtx._grooveT = v.currentTime; loopCtx._grooveStuckTicks = 0; }
    }
    return;
  }
  // An ended region clip (watcher starved by a throttled timer) must
  // never sit frozen on the settle frame: restart it in the groove.
  if (v.ended && loopCtx.file && LOOP_REGIONS[loopCtx.key]) {
    try { v.currentTime = LOOP_REGIONS[loopCtx.key].start; v.play().catch(() => {}); } catch (_) {}
    return;
  }
  if (v.paused) return;
  if (!loopCtx.file || loopCtx.gen !== animGen || loopCtx.crossing) return;
  const region = LOOP_REGIONS[loopCtx.key];
  const t = v.currentTime;
  if (region) {
    if (Number.isFinite(v.duration) && t >= region.end - LOOP_XFADE_SEC) {
      loopCrossfade(region.start);
    }
  } else if (Number.isFinite(v.duration) && v.duration > 1.2
      && t >= v.duration - SEAM_XFADE_SEC) {
    loopCrossfade(0.02);
  }
}, 50);
/* Loop report → main → diagnostic bundle: which treatment each
 * shipped clip carries + live cycle counts for the playing clip. */
let loopReportTimer = null;
function reportLoop() {
  clearTimeout(loopReportTimer);
  loopReportTimer = setTimeout(() => {
    if (window.mocha && window.mocha.loopReport) {
      try {
        window.mocha.loopReport({
          regions: LOOP_REGIONS,
          grooveLoops: GROOVE_LOOPS,
          walkRegion: WALK_REGION,
          seamXfadeSec: SEAM_XFADE_SEC,
          current: loopCtx.file
            ? { file: loopCtx.key, cycles: loopCtx.cycles, mode: loopCtx.mode } : null,
        });
      } catch (_) {}
    }
  }, 300);
}

function applyRate() {
  const v = videos[activeVideo];
  v.playbackRate = sleepy && currentState === 'idle' ? 0.55 : 1;
}

/* v5.5.18 — bubble anchor (Coffee: "the bubbles are a little high up").
 * In full-body mode the stage is 5:7 but the built-in assets are square
 * (clips 480×480 / 720×720, the old still 1600×1600): contain-fit anchors
 * them to the stage bottom, leaving an empty band above her head — and
 * the prompt bubble, pinned to the window top, floated far above her.
 * Now the bubble shifts down by the band height (via --bubble-shift,
 * which the ephemeral speech bubble and the Zzz also offset by) so it
 * hugs her head. Tall art (the new still, walk/skip cycles) fills the
 * stage, so the shift computes to 0 and nothing moves. Waist-up mode
 * is unchanged. */
function presentationAspect() {
  const stage = $('stage');
  if (stage.classList.contains('walking')) {
    if (walkVid && !walkVid.hidden && walkVid.videoWidth > 0) {
      return walkVid.videoWidth / walkVid.videoHeight;
    }
    const img = !skipEl.hidden ? skipEl : walkEl;
    if (img && img.naturalWidth > 0) return img.naturalWidth / img.naturalHeight;
  }
  if (danceImg && danceImg.classList.contains('active')
      && danceImg.naturalWidth > 0) {
    return danceImg.naturalWidth / danceImg.naturalHeight;
  }
  const v = videos[activeVideo];
  if (v && v.classList.contains('active') && v.videoWidth > 0) {
    return v.videoWidth / v.videoHeight;
  }
  if (stillEl && stillEl.naturalWidth > 0) return stillEl.naturalWidth / stillEl.naturalHeight;
  return null;
}
function updateBubbleAnchor() {
  let shift = 0;
  if (fullBodyOn) {
    const stage = $('stage');
    const aspect = presentationAspect();
    const sw = stage.clientWidth, sh = stage.clientHeight;
    if (aspect && sw > 0 && sh > 0) {
      const dispH = Math.min(sh, sw / aspect);
      shift = Math.max(0, Math.round(sh - dispH - 12)); // 12px: tail + breathing room
    }
  }
  document.documentElement.style.setProperty('--bubble-shift', shift + 'px');
}

function restingState() {
  return underlyingState();
}

function burst(state, ms, then) {
  if (recoveryActive()) { recoveryInterrupt(); return; } // v6.3.0: burst = interruption
  clearTimeout(burstTimer);
  playState(state, { force: true });
  burstTimer = setTimeout(() => {
    playState(then || underlyingState());
    scheduleResume(RESUME_DELAY_MS);
  }, ms);
  overrideUntil = Date.now() + ms + RESUME_DELAY_MS;
}

/* ================= v5.5.22 phone check (30-min long idle) =================
 * Main's watcher (ideas-m createPhoneCheck) sends mocha:phone-check
 * {active} at 30 min of system idle / on return. Sequence:
 *   enter → phone-in (pocket → phone up, once) → phone-loop (reading /
 *   scroll / smirk, loops seamlessly for as long as he's away)
 *   exit  → phone-out (put away, once) → welcome-back (stretch + yawn,
 *   once) → normal idle rotation.
 * Only the loop body loops; intro/outro/welcome-back are one-shots.
 * The whole state is full-body: in waist-up presentation the framing
 * gate keeps her on the still and the sequence never engages. */
const phone = { active: false, phase: null, enterTimer: null };
let oneShot = null; // { state, next, iv, timer }
function cancelOneShot() {
  if (!oneShot) return;
  clearInterval(oneShot.iv); clearTimeout(oneShot.timer); oneShot = null;
}
function playOneShot(state, maxMs, next) {
  cancelOneShot();
  oneShot = { state, next, iv: null, timer: null };
  playState(state, { force: true });
  const iv = setInterval(() => {
    if (!oneShot || oneShot.state !== state || currentState !== state) {
      clearInterval(iv); return;
    }
    const v = videos[activeVideo];
    if (v && v.classList.contains('active') && v.readyState >= 2) {
      v.loop = false; // one-shot: 'ended' (or the backstop) advances
      clearInterval(iv);
    }
  }, 150);
  oneShot.iv = iv;
  oneShot.timer = setTimeout(() => {
    if (oneShot && oneShot.state === state) {
      const n = oneShot.next; cancelOneShot(); if (n) n();
    }
  }, maxMs);
}
function oneShotEnded() {
  if (oneShot && currentState === oneShot.state) {
    const n = oneShot.next; cancelOneShot(); if (n) n();
  }
}
function enterPhone() {
  if (phone.phase || !phone.active) return;
  if (typeof recoveryActive === 'function' && recoveryActive()) return; // v6.3.0
  if (framingMismatch(CLIPS['phone-loop']) || !framingOf(CLIPS['phone-loop'])) return;
  if (underlyingState() !== 'idle' && currentState !== 'idle') return; // engage only from rest
  phone.phase = 'in';
  playOneShot('phone-in', 4500, () => {
    if (phone.phase !== 'in') return;
    phone.phase = 'loop';
    playState('phone-loop', { force: true });
  });
}
function exitPhone() {
  if (!phone.phase || phone.phase === 'out' || phone.phase === 'wb') return;
  phone.phase = 'out';
  playOneShot('phone-out', 4500, () => {
    if (phone.phase !== 'out') return;
    phone.phase = 'wb';
    playOneShot('welcome-back', 8000, () => {
      phone.phase = null;
      playState(underlyingState(), { force: true });
    });
  });
}
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:phone-check', (p) => {
    if (!p) return;
    if (p.active) {
      phone.active = true;
      enterPhone();
      // If she wasn't resting when the signal landed, keep trying
      // while the away stretch lasts.
      clearInterval(phone.enterTimer);
      phone.enterTimer = setInterval(() => {
        if (!phone.active || phone.phase) { clearInterval(phone.enterTimer); return; }
        enterPhone();
      }, 5000);
    } else {
      phone.active = false;
      clearInterval(phone.enterTimer);
      exitPhone();
    }
  });
}

/* ================= v5.5.11 rarity-weighted idle animations =================
 * In full-body mode the resting presentation is the still — she stands but
 * doesn't move. This engine fixes that: every random 20–60s (configurable)
 * she plays ONE clip from a rarity-weighted pool, then settles back to the
 * still/breathing. Tiers: common 70% · uncommon 22% · rare 8%. No
 * immediate repeats. Studio renders assigned to idle-common /
 * idle-uncommon / idle-rare join that tier's pool (and are favoured 2:1
 * inside it — Coffee rendered them on purpose).
 *
 * Gates (all must pass): feature enabled · resting state is idle (no
 * prompt pending, no music dance — dancing always wins — no manual
 * override) · not typing in the prompt · not dragging · DND off · gaming
 * perf mode off · not deep-sleep (activity 'sleepy' / privacy flag) ·
 * document visible. */
const IDLE_TIER_WEIGHTS = { common: 70, uncommon: 22, rare: 8 };
const IDLE_POOL_BUILTINS = {
  // v5.5.23: the video-generated living idles land (alpha-keyed,
  // Coffee-approved 2026-12-27). Rarity mapping is Coffee's: calm is
  // the base idle (CLIPS.idle), stretch+yawn common, playful
  // uncommon, coffee sip rare. The old eating OVERLAY stays
  // retired — the fries VIDEO replaces it (v6.3.0: Coffee bumped the
  // fries idle from rare up to uncommon so he actually sees it).
  common: [
    { id: 'builtin-calm', label: 'Calm idle', kind: 'clip', file: 'idle-fluid.webm', maxMs: 9000 },
    { id: 'builtin-stretch', label: 'Stretch + yawn', kind: 'clip', file: 'idle-stretch.webm', maxMs: 9000 },
    // v6.1.0: Grok loop-7 — standing micro-sway, a true living idle.
    { id: 'builtin-grok-sway', label: 'Grok sway idle', kind: 'clip', file: 'grok-idle-7.webm', maxMs: 11500 },
  ],
  uncommon: [
    { id: 'builtin-playful', label: 'Playful (locs flip + nail check)', kind: 'clip', file: 'idle-playful.webm', maxMs: 9000 },
    // v5.5.24: bubblegum idle — a true loop (starts/ends on the same
    // pose), so it takes the standard seam-crossfade treatment.
    { id: 'builtin-bubblegum', label: 'Bubblegum', kind: 'clip', file: 'idle-bubblegum.webm', maxMs: 7000 },
    // v6.1.0: Grok loop-1 — pre-zoom hip-sway salvage, short beat.
    { id: 'builtin-grok-hipsway', label: 'Grok hip-sway idle', kind: 'clip', file: 'grok-idle-1.webm', maxMs: 4500 },
    // v6.3.0: fries idle bumped rare -> uncommon (Coffee's ask).
    { id: 'builtin-snack', label: 'Snack (fries)', kind: 'clip', file: 'idle-snack.webm', maxMs: 9000 },
  ],
  rare: [
    { id: 'builtin-coffee', label: 'Coffee sip', kind: 'clip', file: 'idle-coffee.webm', maxMs: 9000 },
    // v6.1.0: Coffee's hand-directed Grok floor loop as a VERY RARE
    // idle (weight 0.25 inside the rare tier) — plays the full file
    // once through like the slow-dance entry below.
    { id: 'builtin-grok-floor', label: 'Grok floor (very rare)', kind: 'clip', file: 'grok-dance-floor.webm', maxMs: 9000, weight: 0.25 },
    // v5.5.24 fourth-wall set: full sequences (walk up → glass beat →
    // walk back), NOT grooves — they play once through via the
    // one-shot machinery and are exempt from loop regions.
    { id: 'builtin-fw-kiss', label: 'Fourth-wall kiss', kind: 'clip', file: 'fourth-wall-kiss.webm', maxMs: 11000, oneShot: true },
    { id: 'builtin-fw-knock', label: 'Fourth-wall knock', kind: 'clip', file: 'fourth-wall-knock.webm', maxMs: 11000, oneShot: true },
    // v5.5.25: the slow-tier dance doubles as a rare idle treat
    // (Coffee: "can put as a random idle animation whenever") —
    // plays the full sway clip once through via the pool's
    // unloop machinery, separate from its dance-tier slot.
    { id: 'builtin-slow-dance', label: 'Slow dance (body rolls)', kind: 'clip', file: 'dance-slow.webm', maxMs: 7000 },
    { id: 'builtin-dance-burst', label: 'Mini dance burst', kind: 'clip', file: 'dance-fluid.webm', maxMs: 5000 },
    { id: 'builtin-parade', label: 'Cat parade peek', kind: 'overlay', overlay: 'parade', maxMs: 6000 },
  ],
};
let idlePool = { common: [], uncommon: [], rare: [] };
function rebuildIdlePool() {
  idlePool = { common: [], uncommon: [], rare: [] };
  for (const tier of Object.keys(IDLE_POOL_BUILTINS)) {
    // v6.1.0: a builtin entry may carry its own weight (the very-rare
    // Grok floor idle); default stays 1.
    for (const e of IDLE_POOL_BUILTINS[tier]) idlePool[tier].push({ ...e, weight: e.weight || 1 });
    const asg = clipAssignments['idle-' + tier];
    const file = typeof asg === 'string' ? asg : asg && (asg.file || asg.path);
    if (file) {
      idlePool[tier].push({
        id: 'studio-' + tier, label: 'Studio render', kind: 'clip',
        file, maxMs: 12000, weight: 2,
      });
    }
  }
  // v5.5.23: the worn outfit's own idle joins the common pool at
  // double weight — wearing a fit should FEEL like her living in it.
  // (typeof guard: headless pool tests eval this segment standalone.)
  if (typeof currentOutfit !== 'undefined' && currentOutfit && currentOutfit !== 'signature') {
    idlePool.common.push({
      id: 'outfit-idle', label: 'Outfit idle', kind: 'clip',
      file: 'outfits/' + currentOutfit + '-idle.webm', maxMs: 9000, weight: 2,
    });
  }
}
rebuildIdlePool();

const idleAnim = {
  enabled: true, minSec: 20, maxSec: 60,
  timer: null, playing: false, lastId: '', finishTimer: null, deepSleep: false,
};
/* v5.5.22: a pool clip only plays in the presentation mode its
 * framing matches; overlays (drawn over the still) always allowed;
 * unclassified Studio clips wait for their tag. */
function poolEntryAllowed(e) {
  if (!e || e.kind !== 'clip') return true;
  // typeof guards: headless picker tests eval this segment standalone.
  if (typeof framingOf !== 'function' || typeof presentationFraming !== 'function') return true;
  const f = framingOf(e.file);
  if (!f) return false;
  return f === presentationFraming();
}
function pickIdleEntry(rng) {
  const rand = typeof rng === 'function' ? rng : Math.random;
  // v5.5.22: framing-filtered tiers (typeof guard: the headless picker
  // tests eval this segment without the framing section loaded).
  const allow = typeof poolEntryAllowed === 'function' ? poolEntryAllowed : () => true;
  // Weighted tier pick among NON-EMPTY tiers only.
  const tiers = Object.keys(IDLE_TIER_WEIGHTS)
    .filter((t) => idlePool[t] && idlePool[t].some(allow));
  if (!tiers.length) return null;
  let total = 0;
  for (const t of tiers) total += IDLE_TIER_WEIGHTS[t];
  let roll = rand() * total;
  let tier = tiers[tiers.length - 1];
  for (const t of tiers) { roll -= IDLE_TIER_WEIGHTS[t]; if (roll <= 0) { tier = t; break; } }
  let entries = idlePool[tier].filter(allow);
  // No immediate repeats when the tier offers a choice.
  if (entries.length > 1) {
    const fresh = entries.filter((e) => e.id !== idleAnim.lastId);
    if (fresh.length) entries = fresh;
  }
  let wTotal = 0;
  for (const e of entries) wTotal += e.weight || 1;
  let wRoll = rand() * wTotal;
  for (const e of entries) { wRoll -= (e.weight || 1); if (wRoll <= 0) return e; }
  return entries[entries.length - 1];
}
function idleAnimAllowed() {
  if (!idleAnim.enabled || idleAnim.playing) return false;
  // v6.3.0: the recovery sequence owns the stage while it runs.
  if (typeof recoveryActive === 'function' && recoveryActive()) return false;
  // v6.1.0: never hijack the stage during a graceful dance exit.
  if (typeof danceExitPending !== 'undefined' && danceExitPending) return false;
  if (document.hidden) return false;
  if (document.body.classList.contains('perf-mode')) return false; // gaming/DND freeze
  if (speechDnd) return false;                                     // DND
  if (idleAnim.deepSleep || activityStatus === 'sleepy') return false; // deep sleep
  if (dragPhys.active) return false;
  if (Date.now() < overrideUntil) return false;                     // burst/manual override
  if (document.activeElement === promptEl || !!promptEl.value.trim()) return false; // typing
  return underlyingState() === 'idle'; // covers pending prompts + music dance (dance wins)
}
function scheduleIdleClip() {
  clearTimeout(idleAnim.timer);
  if (!idleAnim.enabled) return;
  const lo = Math.max(5, idleAnim.minSec);
  const hi = Math.max(lo, idleAnim.maxSec);
  const delay = (lo + Math.random() * (hi - lo)) * 1000;
  idleAnim.timer = setTimeout(idleAnimTick, delay);
}
function idleAnimTick() {
  if (!idleAnim.enabled) return;
  if (!idleAnimAllowed()) { scheduleIdleClip(); return; }
  const entry = pickIdleEntry();
  if (!entry) { scheduleIdleClip(); return; }
  playIdleEntry(entry);
}
function playIdleEntry(entry) {
  idleAnim.playing = true;
  idleAnim.lastId = entry.id;
  clearTimeout(idleAnim.finishTimer);
  if (entry.kind === 'overlay') {
    let fired = false;
    try {
      // v5.5.22: the eating overlay is retired (fries video is a real
      // clip now) — parade is the only overlay entry left.
      if (entry.overlay === 'parade' && window.MochaGremlin
          && window.MochaGremlin.catParade) {
        fired = window.MochaGremlin.catParade('idle-peek') !== false;
      }
    } catch (_) { fired = false; }
    if (!fired) { idleAnim.playing = false; scheduleIdleClip(); return; }
    idleAnim.finishTimer = setTimeout(finishIdleClip, entry.maxMs || 5000);
    return;
  }
  CLIPS['idle-clip'] = entry.file;
  if (entry.oneShot) {
    // v5.5.24: sequence entries (fourth-wall set) play ONCE through —
    // playOneShot keeps the loop engine off the element and 'ended'
    // (or its backstop) returns her to the resting state. The extra
    // finish timer is a second backstop; finishIdleClip is idempotent.
    playOneShot('idle-clip', entry.maxMs || 8000, finishIdleClip);
    idleAnim.finishTimer = setTimeout(finishIdleClip, (entry.maxMs || 8000) + 1500);
    return;
  }
  playState('idle-clip', { force: true });
  // One-shot: un-loop the active clip once it is actually running; the
  // 'ended' listener (registered once below) finishes the cycle. The
  // maxMs timeout is the backstop for clips that loop anyway.
  const unloop = setInterval(() => {
    if (currentState !== 'idle-clip') { clearInterval(unloop); return; }
    const v = videos[activeVideo];
    if (v && v.classList.contains('active') && v.readyState >= 2) {
      v.loop = false;
      clearInterval(unloop);
    }
  }, 150);
  idleAnim.finishTimer = setTimeout(finishIdleClip, entry.maxMs || 8000);
}
function finishIdleClip() {
  clearTimeout(idleAnim.finishTimer);
  if (!idleAnim.playing) return;
  idleAnim.playing = false;
  // Only restore if the idle clip still owns the stage — a prompt, a
  // dance or a drag may have taken over meanwhile.
  if (currentState === 'idle-clip') playState(underlyingState(), { force: true });
  scheduleIdleClip();
}
videos.forEach((v) => v.addEventListener('ended', () => {
  if (idleAnim.playing && currentState === 'idle-clip') finishIdleClip();
  oneShotEnded(); // v5.5.22: phone sequence / welcome-back one-shots
}));
/* v5.5.18 bubble anchor: recompute once the presentation's intrinsic
 * size is known (still/outfit art load, clip metadata arrival). */
if (stillEl) stillEl.addEventListener('load', updateBubbleAnchor);
if (danceImg) danceImg.addEventListener('load', updateBubbleAnchor);
videos.forEach((v) => v.addEventListener('loadedmetadata', updateBubbleAnchor));
function applyIdleAnimConfig(cfg) {
  if (!cfg) return;
  if (typeof cfg.enabled === 'boolean') idleAnim.enabled = cfg.enabled;
  if (Number.isFinite(cfg.minSec)) idleAnim.minSec = Math.min(600, Math.max(5, cfg.minSec));
  if (Number.isFinite(cfg.maxSec)) idleAnim.maxSec = Math.min(900, Math.max(5, cfg.maxSec));
  if (idleAnim.maxSec < idleAnim.minSec) idleAnim.maxSec = idleAnim.minSec;
  if (!idleAnim.enabled) {
    clearTimeout(idleAnim.timer);
    if (idleAnim.playing && currentState === 'idle-clip') finishIdleClip();
  } else {
    scheduleIdleClip();
  }
}
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:idle-anim-config', applyIdleAnimConfig);
}
// v5.5.11: confetti-dot backdrop is opt-in (tray "Confetti dots",
// default OFF → soft gradient wash in styles.css).
function applyConfettiDots(on) {
  const st = $('stage');
  if (st) st.classList.toggle('dots-on', on === true);
}
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:confetti-dots', (p) => applyConfettiDots(p && p.on));
}
window.MochaIdleAnim = {
  pool: () => JSON.parse(JSON.stringify(idlePool)),
  _test: { pickIdleEntry, idleAnimAllowed, applyIdleAnimConfig, rebuildIdlePool },
};
window.MochaFraming = {
  map: () => ({ ...assetFraming }),
  of: (file) => framingOf(file),
  mismatch: (file) => framingMismatch(file),
  _test: { framingMetrics, framingVerdict, classifyAssetFraming, poolEntryAllowed },
};
window.MochaPhone = {
  state: () => ({ active: phone.active, phase: phone.phase }),
  _test: { enterPhone, exitPhone },
};

/* ================= v5.5.24 app peek =================
 * Main watches the foreground window at process level; when Coffee
 * switches to a regular, non-gaming app it sends mocha:app-peek and
 * she turns around to look at it, then goes back to what she was
 * doing. ALL the anti-spam/ignore rules live in main (~40s cooldown;
 * her own windows, shell/desktop, lock screen, fullscreen and games
 * never reach this handler). Here we only gate on her being free to
 * react: resting at idle, no phone sequence, no one-shot running,
 * no idle clip playing, not dragged, DND/perf off, window visible. */
const appPeek = { count: 0, lastAt: 0 };
function tryAppPeek() {
  if (oneShot || phone.phase || idleAnim.playing) return;
  if (typeof recoveryActive === 'function' && recoveryActive()) return; // v6.3.0
  if (document.hidden) return;
  if (document.body.classList.contains('perf-mode')) return; // gaming/DND freeze
  if (speechDnd || dragPhys.active) return;
  if (Date.now() < overrideUntil) return; // burst/manual override
  if (underlyingState() !== 'idle' || currentState !== 'idle') return;
  if (framingMismatch(CLIPS['app-peek']) || !framingOf(CLIPS['app-peek'])) return;
  appPeek.count++;
  appPeek.lastAt = Date.now();
  playOneShot('app-peek', 7000, () => playState(underlyingState(), { force: true }));
}
if (window.mocha && window.mocha.on) {
  window.mocha.on('mocha:app-peek', () => tryAppPeek());
}
window.MochaAppPeek = {
  state: () => ({ ...appPeek }),
  _test: { tryAppPeek },
};

function refreshSleepy() {
  sleepy = isSleepyHour();
  zzzEl.hidden = !sleepy;
  applyRate();
}

/* ---------- prompt flow ---------- */
async function sendPrompt() {
  const text = promptEl.value.trim();
  if (!text && !attachment) return;
  // v6.3.0: a prompt during a recovery sequence cuts to the get-up.
  if (typeof recoveryActive === 'function' && recoveryActive()) recoveryInterrupt();
  if (text && !attachment && window.MochaImageGen
      && window.MochaImageGen.tryHandleBubbleText(text)) {
    promptEl.value = '';
    return; // handled locally on the GPU; never sent to the bridge
  }
  if (text && !attachment && window.mochaBrainLocal) {
    // Hybrid routing + local:/cloud: prefix override (main classifies).
    let route = null;
    try { route = await window.mocha.brainRoute({ text }); } catch (_) {}
    if (route && route.route === 'local'
        && mochaBrainLocal.getState().mode === 'hybrid'
        && !mochaBrainLocal.getState().ready) {
      route = { route: 'cloud', text: route.text }; // hybrid fallback
    }
    if (route && route.route === 'local') {
      promptEl.value = '';
      playState('working');
      const res = await mochaBrainLocal.ask(route.text); // streams, labeled local
      playState(res && res.ok ? 'milestone' : 'idle');
      return;
    }
    if (route && (route.text !== text || mochaBrainLocal.getState().mode === 'hybrid')) {
      // cloud: prefix stripped before bridge
      promptEl.value = '';
      pendingCount += 1;
      playState('working');
      setMessage('On it', { thinking: true });
      await window.mocha.sendPrompt({ text: route.text, image: null });
      return;
    }
  }
  const image = attachment;
  promptEl.value = '';
  clearAttachment();
  pendingCount += 1;
  playState('working');
  setMessage('On it', { thinking: true });
  setStatus('');
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    if (pendingCount > 0) {
      setStatus('Still working on it in the background — I\'ll pop the reply here when it lands.');
    }
  }, 90000);
  await window.mocha.sendPrompt({ text, image });
}

sendBtn.addEventListener('click', sendPrompt);
promptEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendPrompt();
  }
});
$('open-muse').addEventListener('click', () => window.mocha.openMuse());

window.mocha.on('mocha:prompt-ack', ({ message, pendingCount: count }) => {
  pendingCount = count;
  setMessage(message);
  playState(restingState());
});

window.mocha.on('mocha:reply', ({ text, pendingCount: count, seenNow }) => {
  pendingCount = count;
  clearTimeout(pendingTimer);
  setStatus('');
  setMessage(text);
  showSpeech(text.length > 140 ? text.slice(0, 140) + '…' : text, { reply: true });
  if (seenNow !== false) bubbleEl.classList.remove('hidden');
  burst('milestone', 3200);
  if (window.MochaVoice) speakMocha('reply');
  if (!initGremlin || initGremlin.catParadeOnReply !== false) {
    window.dispatchEvent(new CustomEvent('mocha:celebrate', { detail: { reason: 'reply' } }));
  }
});

window.mocha.on('mocha:animate', ({ state, manual }) => {
  if (manual) manualUntil = Date.now() + 15000;
  if (state === 'dancing') { // tray Dance test: lane-pool draw + confetti
    playState(drawDanceState(), { force: true });
    scheduleResume(8000);
  } else if (state === 'milestone' || state === 'waking') burst(state, 3200);
  else {
    playState(state, { force: true });
    scheduleResume(RESUME_DELAY_MS); // sit/perch/wander interrupt, then resume
  }
});

window.mocha.on('mocha:force-dance', () => {
  forcedDance = !forcedDance;
  if (forcedDance) { playState(drawDanceState(), { force: true }); showSpeech('Dance break ♪'); }
  else playState(underlyingState(), { force: true });
});
setInterval(() => { // forced dance yields to typing/prompt
  if (forcedDance && (pendingCount > 0 || promptEl.value.trim())) {
    forcedDance = false; playState(underlyingState(), { force: true });
  }
}, 1000);
window.mocha.on('mocha:perf-mode', ({ active }) => {
  if (active) forcedDance = false;
  // v5.4 gaming/DND: freeze clips near-zero GPU; resume cleanly after.
  document.body.classList.toggle('perf-mode', !!active);
  videos.forEach((v) => { if (active) v.pause(); });
  if (!active) playState(restingState(), { force: true });
});

window.mocha.on('mocha:studio-assignments', (assignments) => {
  applyClipAssignments(assignments);
});

window.mocha.on('mocha:bubble', (visible) => {
  bubbleWanted = visible;
  bubbleEl.classList.toggle('hidden', !visible);
  renderBubbleEye(visible);
  if (visible) { promptEl.focus(); window.mocha.markRead(); }
});

/* Wardrobe Wear This: swap the still (and idle presentation, which is the
 * still in full-body mode) to the worn outfit's art immediately. Animated
 * state clips stay Signature until a Studio render is assigned. */
window.mocha.on('mocha:outfit', (payload) => {
  if (!payload || !payload.stillDataUrl) return;
  stillEl.dataset.fallback = '';
  stillEl.src = payload.stillDataUrl;
  applyAssetScale(stillEl, stillScaleKey(payload.id)); // v6.1.0, key fixed v6.1.3
  // v5.5.23: track the worn outfit so its dance/idle clips take over
  // (resolveClipFile / rebuildIdlePool) and refresh the live stage.
  const nextOutfit = payload.id || 'signature';
  if (nextOutfit !== currentOutfit) {
    currentOutfit = nextOutfit;
    rebuildIdlePool();
    // v6.3.0: the recovery set is signature-only — a mid-sequence
    // outfit change ends the break via the get-up rather than
    // playing signature clips over another fit.
    if (nextOutfit !== 'signature' && recoveryActive()) recoveryInterrupt();
    if (currentState) playState(currentState, { force: true });
  }
  // v6.0.2: a wear must be VISIBLE on the pet, not just persisted.
  // If a clip that doesn't belong to the new outfit is covering the
  // stage (the signature base-idle video, an idle-pool clip), hold
  // the new outfit's still up for a beat, then resume. Dance states
  // are exempt: the forced replay above already re-resolves to the
  // outfit's own dance — the loudest confirmation there is.
  if (currentState && !String(currentState).startsWith('dance')) {
    if (currentState === 'idle-clip'
        && typeof finishIdleClip === 'function') finishIdleClip();
    const gen0 = animGen;
    showStillForState(currentState);
    setTimeout(() => {
      if (gen0 === animGen) playState(underlyingState(), { force: true });
    }, 1600);
  }
});

window.mocha.on('mocha:size', (key) => {
  appEl.className = 'size-' + key;
});

window.mocha.on('mocha:status', (text) => {
  if (text) setStatus(text);
});

window.mocha.on('mocha:restored', ({ pendingCount: count }) => {
  pendingCount = count;
  playState('working');
  setStatus(count === 1
    ? 'Picking back up: 1 prompt from before is still queued — I\'m watching for the reply.'
    : `Picking back up: ${count} prompts from before are still queued — I'm watching for replies.`);
});

// Ctrl+Q while the bubble is focused = full clean exit (same as tray Quit).
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'q') {
    e.preventDefault();
    window.mocha.quit();
  }
});

/* ---------- drag + click quips ---------- */
/* v5.2 drag animation: she dangles from the cursor — pendulum swing driven
 * by drag velocity/acceleration, legs-kick wobble, stretch while held,
 * landing squash + annoyed-cute quip on drop. CSS transform physics on the
 * existing clip (no new asset needed); transform-origin at the grab point
 * near her head so the body swings below it like she's held by the scruff. */
const DRAG_QUIPS = [
  'put me DOWN 😭',
  'COFFEE. I am not luggage!!',
  'Okay okay I\'m awake, I\'m AWAKE 😭',
  'The disrespect?? In my own desktop??',
  'I have legs for a reason, sir.',
  'Dizzy. I\'m dizzy. Happy now?',
  'You drag me like a browser tab 😭',
  'Fine. FINE. New spot. I like it here actually.',
];
let dragQuipIndex = Math.floor(Math.random() * DRAG_QUIPS.length);
const dragPhys = { active: false, angle: 0, angVel: 0, velX: 0, velY: 0, raf: 0, lastT: 0, moved: 0 };
function dragPhysicsFrame(t) {
  const stage = $('stage');
  const dt = Math.min(0.05, (t - dragPhys.lastT) / 1000 || 0.016);
  dragPhys.lastT = t;
  // Pendulum: gravity pulls to vertical, drag velocity kicks it sideways.
  const gravity = -28 * Math.sin(dragPhys.angle);
  const damping = -3.2 * dragPhys.angVel;
  dragPhys.angVel += (gravity + damping) * dt;
  dragPhys.angle += dragPhys.angVel * dt;
  dragPhys.velX *= Math.exp(-dt / 0.12);
  dragPhys.velY *= Math.exp(-dt / 0.12);
  const kick = Math.sin(t / 90) * Math.min(1, Math.abs(dragPhys.velX) / 900 + 0.25); // legs kicking
  const stretch = 1 + Math.min(0.06, Math.abs(dragPhys.velY) / 9000);
  const squashX = 1 - (stretch - 1) * 0.6 + kick * 0.012;
  stage.style.transformOrigin = '50% 12%';
  stage.style.transform =
    'rotate(' + (dragPhys.angle * 57.3).toFixed(2) + 'deg)'
    + ' scale(' + squashX.toFixed(3) + ', ' + stretch.toFixed(3) + ')'
    + ' translateY(' + (kick * 3).toFixed(1) + 'px)';
  if (dragPhys.active || Math.abs(dragPhys.angle) > 0.004 || Math.abs(dragPhys.angVel) > 0.02) {
    dragPhys.raf = requestAnimationFrame(dragPhysicsFrame);
  } else {
    stage.style.transform = '';
    stage.style.transformOrigin = '';
    stage.classList.remove('dragging');
  }
}
function dragStart() {
  dragPhys.active = true;
  dragPhys.moved = 0;
  $('stage').classList.add('dragging');
  cancelAnimationFrame(dragPhys.raf);
  dragPhys.lastT = performance.now();
  dragPhys.raf = requestAnimationFrame(dragPhysicsFrame);
}
function dragMove(dx, dy, dtMs) {
  dragPhys.moved += Math.abs(dx) + Math.abs(dy);
  const dt = Math.max(dtMs, 1) / 1000;
  const vx = dx / dt; const vy = dy / dt;
  // Acceleration of the hand torques the pendulum (swing opposite travel).
  dragPhys.angVel += ((vx - dragPhys.velX) / 2600) * -1;
  dragPhys.angVel = Math.max(-6, Math.min(6, dragPhys.angVel));
  dragPhys.velX = vx; dragPhys.velY = vy;
}
function dragEnd() {
  dragPhys.active = false;
  const stage = $('stage');
  if (dragPhys.moved >= 40) {
    // Landing squash + quip (only for a real drag, not a click).
    stage.classList.remove('landing');
    void stage.offsetWidth;
    stage.classList.add('landing');
    setTimeout(() => stage.classList.remove('landing'), 550);
    if (pendingCount === 0 && document.activeElement !== promptEl) {
      showSpeech(DRAG_QUIPS[dragQuipIndex % DRAG_QUIPS.length]);
      dragQuipIndex += 1;
    }
    scheduleResume(RESUME_DELAY_MS); // back to working/idle/music after play
  }
}
function makeDraggable(el, { onClick } = {}) {
  let dragging = false;
  let moved = 0;
  let lastX = 0;
  let lastY = 0;
  let lastT = 0;
  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    moved = 0;
    if (window.MochaGremlin) window.MochaGremlin.notifyUserDrag();
    lastX = e.screenX;
    lastY = e.screenY;
    lastT = performance.now();
    dragStart();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.screenX - lastX;
    const dy = e.screenY - lastY;
    if (dx || dy) {
      moved += Math.abs(dx) + Math.abs(dy);
      lastX = e.screenX;
      lastY = e.screenY;
      const t = performance.now();
      dragMove(dx, dy, t - lastT);
      lastT = t;
      window.mocha.drag(dx, dy);
    }
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    window.mocha.dragEnd();
    dragEnd();
    if (moved < 6 && onClick) onClick();
  });
}

makeDraggable($('stage'), {
  onClick: () => {
    // Idea batch R: a head-pat click already fired its own quip/effects.
    if (window.MochaIdeasR && window.MochaIdeasR.consumePat()) return;
    showSpeech(QUIPS[quipIndex % QUIPS.length]);
    quipIndex += 1;
    if (pendingCount === 0 && Date.now() > manualUntil) burst('milestone', 2400);
  },
});
makeDraggable($('bubble-header'));

document.addEventListener('contextmenu', (e) => {
  if (e.target === promptEl) return; // keep text-field menu
  e.preventDefault();
  window.mocha.contextMenu();
});

/* ---------- boot ---------- */
(async () => {
  const init = await window.mocha.init();
  initGremlin = init.gremlin || null;
  assetsBase = init.assetsDir;
  // v5.5.23: adopt the persisted outfit at launch so its dance/idle
  // clips are live from the first frame (previously only Wear This
  // set this, and a relaunched app silently reverted to Signature
  // clips behind a non-Signature still).
  if (init.outfitId) {
    currentOutfit = init.outfitId;
    rebuildIdlePool();
  }
  if (window.MochaVoice) {
    MochaVoice.init({
      enabled: !init.voice || init.voice.enabled,
      volume: init.voice ? init.voice.volume : 0.8,
      quietHours: !init.voice || init.voice.quietHours,
      isTyping: () => document.activeElement === promptEl || !!promptEl.value.trim(),
    });
  }
  if (window.MochaWeather) {
    MochaWeather.init($('stage'), { enabled: init.weatherWindow !== false, showTemp: false });
  }
  initMusic(init.music || {});
  initGremlinModule(init.gremlin || {});
  initGooseModule(init.goose || {});
  if (window.mochaVoiceLocal) {
    mochaVoiceLocal.init({
      bridge: window.mocha,
      promptEl,
      micBtn: $('mic'),
      setStatus,
      enabled: !init.voice || init.voice.enabled,
      volume: init.voice ? init.voice.volume : 0.8,
      quietHours: !init.voice || init.voice.quietHours,
      wakeEnabled: !!(init.voiceLocal && init.voiceLocal.wakeEnabled),
      onWake: () => { playState('waking'); },
    });
  }
  if (window.mochaBrainLocal) {
    mochaBrainLocal.init({
      bridge: window.mocha,
      setMessage,
      setStatus,
      mode: init.brain && init.brain.mode,
    });
  }
  if (window.MochaImageGen) {
    window.MochaImageGen.init({
      say: (text) => showSpeech(text),
      setStatus,
      request: (req) => window.mocha.imageGenRequest(req),
      detect: () => window.mocha.imageGenDetect(),
      openFolder: () => window.mocha.imageGenOpenFolder(),
      onEvent: (cb) => window.mocha.on('mocha:image-gen', cb),
    });
  }
  if (window.MochaGameCommentary) {
    window.MochaGameCommentary.init({
      say: (text) => showSpeech(text),
      isBusy: () => document.activeElement === promptEl
        || !!promptEl.value.trim() || pendingCount > 0,
      onEvent: (cb) => window.mocha.on('mocha:game-commentary', cb),
      catParade: (reason) => {
        if (window.MochaGremlin) window.MochaGremlin.catParade(reason || 'game-win');
      },
      voice: (event, text) => speakMocha(event, text),
      manual: (action, game) => window.mocha.gameCommentaryManual(action, game),
      setEnabled: (enabled) => window.mocha.gameCommentarySetEnabled(enabled),
      getState: () => window.mocha.gameCommentaryState(),
    });
  }
  appEl.className = 'size-' + init.size;
  bubbleEl.classList.toggle('hidden', !init.bubbleVisible);
  if (init.studioAssignments) applyClipAssignments(init.studioAssignments);
  stillEl.onerror = () => {
    if (!stillEl.dataset.fallback) {
      stillEl.dataset.fallback = '1';
      stillEl.src = '../assets/mocha-still.webp'; // asar-relative fallback
      applyAssetScale(stillEl, 'mocha-still.webp'); // v6.1.0: reference still, factor 1
    } else { stillEl.style.visibility = 'hidden'; } // never broken-image icon
  };
  stillEl.src = init.stillDataUrl || assetUrl('mocha-still.webp');
  applyAssetScale(stillEl, stillScaleKey(init.outfitId)); // v6.1.0, key fixed v6.1.3
  if (walkEl) { // v5.5.11 walk cycle (ships in clips-pack overlay)
    walkEl.onload = () => { walkEl.dataset.ok = '1'; };
    walkEl.onerror = () => { walkEl.hidden = true; };
    walkEl.src = assetUrl('walk-anim.webp');
  }
  if (skipEl) { // v5.5.13 skip cycle v2 (clips-pack overlay)
    skipEl.onload = () => { skipEl.dataset.ok = '1'; };
    skipEl.onerror = () => { skipEl.hidden = true; };
    skipEl.src = assetUrl('skip-anim.webp');
  }
  if (walkVid) { // v5.5.22 video walk cycle (clips-pack overlay)
    walkVid.addEventListener('loadeddata', () => { walkVid.dataset.ok = '1'; });
    walkVid.addEventListener('error', () => { walkVid.hidden = true; });
    // v5.5.23: region-only looping — the phase-matched stride cycle
    // [WALK_REGION] loops; the file's head/tail (off-phase strides,
    // seam diff ~80) never shows. Hard seek is safe here: the two
    // boundary frames are near-identical (measured diff ~1.8).
    walkVid.loop = false;
    walkVid.addEventListener('timeupdate', () => {
      if (walkVid.currentTime >= WALK_REGION.end) {
        try { walkVid.currentTime = WALK_REGION.start; } catch (_) {}
      }
    });
    walkVid.addEventListener('ended', () => {
      try { walkVid.currentTime = WALK_REGION.start; walkVid.play().catch(() => {}); } catch (_) {}
    });
    walkVid.src = assetUrl('walk-video.webm');
  }
  // v5.5.22: report shipped framing tags to main (diagnostics), then
  // verify built-ins + cycles with the canvas classifier in the
  // background (assignments queue themselves in applyClipAssignments).
  reportFraming();
  reportLoop(); // v5.5.23: ship the loop table to diagnostics too
  for (const f of new Set([...Object.values(CLIPS),
      'walk-anim.webp', 'skip-anim.webp', 'walk-video.webm',
      'dance-intro.webm', 'dance-groove.webm'])) {
    queueFramingClassification(f);
  }
  if (init.layout) applyLayout(init.layout);
  if (window.ResizeObserver) {
    new ResizeObserver(() => {
      if (!bubbleEl.classList.contains('hidden')) {
        window.mocha.reportBubbleHeight(bubbleEl.offsetHeight);
      }
    }).observe(bubbleEl);
  }
  renderBubbleEye(init.bubbleVisible !== false);
  if (init.activity) renderActivity(init.activity);
  renderUnread(init.unreadCount || 0, false);
  if (typeof init.speechBubbleSeconds === 'number') speechSeconds = init.speechBubbleSeconds;
  if (init.privacy) speechDnd = !!init.privacy.dnd;
  // v5.5.11 idle animations: config from main (tray toggle + interval).
  if (init.idleAnim) applyIdleAnimConfig(init.idleAnim);
  // v6.1.4 dance toggles: the persisted disabled set from main.
  if (init.danceDisabled) applyDanceConfig({ disabled: init.danceDisabled });
  // v6.3.0 recovery break toggle (default ON).
  if (typeof init.recoveryEnabled === 'boolean') {
    applyRecoveryConfig({ enabled: init.recoveryEnabled });
  }
  applyConfettiDots(init.confettiDots === true);
  scheduleIdleClip();

  refreshSleepy();
  setInterval(refreshSleepy, 60000);

  const hour = new Date().getHours();
  const greeting = sleepy ? GREETINGS.night
    : hour < 12 ? GREETINGS.morning
    : hour < 18 ? GREETINGS.day
    : GREETINGS.evening;
  setMessage(greeting);
  if (window.MochaVoice) {
    const bootHour = new Date().getHours();
    if (bootHour >= 7 && bootHour < 23) speakMocha('wake');
    else if (sleepy) speakMocha('goodnight', null, { userInitiated: true });
  }
  if (!init.bridgeConfigured) {
    setStatus('Bridge not set up: tray menu → "Bridge setup / reconnect" once, then prompts run silently.');
  } else if (init.pendingCount > 0) {
    pendingCount = init.pendingCount;
  }

  playState('waking', { force: true });
  burstTimer = setTimeout(() => playState(restingState()), 3400);
  promptEl.focus();
})();

function applyLayout(layout) {
  if (!layout) return;
  const prevFullBody = fullBodyOn;
  fullBodyOn = layout.fullBody !== false;
  if (layout.scale) { currentScale = layout.scale;
    const sl = $('size-slider'); if (sl) sl.value = Math.round(currentScale * 100); }
  if (layout.stageHeight) {
    document.documentElement.style.setProperty('--stage-h', layout.stageHeight + 'px');
  }
  $('stage').classList.toggle('full-body', fullBodyOn);
  $('stage').classList.toggle('dance-full', currentState.startsWith('dance'));
  // A full-body toggle flip swaps the presentation (genuine full-body vs
  // waist-up): re-run the current state so it takes effect immediately.
  // Plain resizes must NOT restart clips, so only on an actual flip.
  if (currentState && prevFullBody !== fullBodyOn) playState(currentState, { force: true });
  updateBubbleAnchor();
}
window.mocha.on('mocha:layout', applyLayout);
/* v5.5 quick resize: corner drag, Ctrl+wheel, bubble slider.
 * Aspect locked by main geometry; full body preserved; scale persisted. */
(function initResize() {
  const clamp = (v) => Math.min(1.6, Math.max(0.7, v));
  let quipAt = 0;
  const preview = (scale, final) => {
    currentScale = clamp(scale);
    window.mocha.resize(currentScale, !!final);
    if (Date.now() - quipAt > 1200) {
      quipAt = Date.now();
      setStatus(currentScale >= 1.45 ? 'XL Mocha loading… 😭'
        : currentScale <= 0.8 ? 'tiny Mocha, still that girl'
        : 'sizing… ' + Math.round(currentScale * 100) + '%');
    }
  };
  const slider = $('size-slider');
  if (slider) {
    slider.addEventListener('input', () => preview(slider.value / 100, false));
    slider.addEventListener('change', () => preview(slider.value / 100, true));
  }
  const stage = $('stage');
  if (stage) stage.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    preview(currentScale + (e.deltaY < 0 ? 0.05 : -0.05), true);
  }, { passive: false });
  const handle = $('resize-handle');
  if (handle) handle.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX; const startY = e.clientY; const startScale = currentScale;
    const move = (ev) => preview(startScale + ((ev.clientX - startX) + (ev.clientY - startY)) / 420, false);
    const up = (ev) => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      preview(currentScale, true);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
})();
/* v5.5 mechanic update mode */
window.mocha.on('mocha:update-state', (u) => {
  const panel = $('update-panel'); const mech = $('mechanic');
  // Unmissable top progress bar: visible even with the bubble closed.
  const topBar = $('update-progress-top');
  if (topBar && u) {
    if (u.status === 'downloading') {
      const pct = Math.max(0, Math.min(100, Math.round(u.percent || 0)));
      topBar.hidden = false;
      $('update-progress-fill').style.width = pct + '%';
      $('update-progress-label').textContent = '🔧 updating to v' + (u.version || '') + '… ' + pct + '%';
    } else if (u.status === 'ready') {
      topBar.hidden = false;
      $('update-progress-fill').style.width = '100%';
      $('update-progress-label').textContent = '✅ update ready — restarting soon…';
      setTimeout(() => { topBar.hidden = true; }, 12000);
    } else if (u.status === 'up-to-date' || u.status === 'error' || u.status === 'idle') {
      topBar.hidden = true;
    }
  }
  if (!panel || !u) return;
  const typing = document.activeElement === promptEl && promptEl.value.trim();
  if (u.status === 'downloading') {
    mech.hidden = false; panel.hidden = false;
    $('update-actions').hidden = true;
    $('update-label').textContent = '🔧 upgrading myself… v' + (u.version || '');
    $('update-fill').style.width = (u.percent || 0) + '%';
    if (!typing && !u.busy) setState('working', { force: true });
  } else if (u.status === 'ready') {
    mech.hidden = false; panel.hidden = false;
    $('update-fill').style.width = '100%';
    $('update-label').textContent = 'Update v' + (u.version || '') + ' ready — restart me?';
    $('update-actions').hidden = !!(u.quiet || u.busy || typing);
    if (u.quiet) { const b = $('stage-badge'); if (b) { b.hidden = false; b.textContent = '↑'; } }
  } else if (u.status === 'up-to-date' || u.status === 'error') {
    mech.hidden = true; panel.hidden = true;
  }
});
const urBtn = $('update-restart'); const ulBtn = $('update-later');
if (urBtn) urBtn.addEventListener('click', async () => {
  const r = await window.mocha.updateRestart();
  if (!r || !r.ok) setStatus('Not restarting mid-task — finish up first, then hit Restart.');
});
if (ulBtn) ulBtn.addEventListener('click', () => {
  window.mocha.updateLater();
  $('update-panel').hidden = true; $('mechanic').hidden = true;
  setStatus('Okay, later. I install on quit, or tray → Restart to update.');
});
const dlCancelBtn = $('download-cancel');
if (dlCancelBtn) {
  dlCancelBtn.addEventListener('click', () => {
    window.mocha.cancelVoiceSetup();
    dlCancelBtn.hidden = true;
    setStatus('Download cancelled — partial file kept, setup resumes where it left off.');
  });
  window.mocha.on('mocha:voice-local-progress', (p) => {
    const active = p && p.phase !== 'done' && p.phase !== 'error';
    dlCancelBtn.hidden = !active;
  });
}
/* ---------- idea batch R bridge (renderer/ideas-r.js) ---------- */
/* Read-only access to the speech/busy state batch R needs; defined here
 * because showSpeech/speechDnd/pendingCount/dragPhys are renderer-local.
 * Closures run lazily at call time, after the whole script has loaded. */
window.MochaIdeasBridge = {
  showSpeech: (text) => showSpeech(text),
  isDnd: () => speechDnd,
  isBusy: () => pendingCount > 0 || dragPhys.active
    || document.activeElement === promptEl || !!promptEl.value.trim(),
};

/* ---------- behavior engine hooks ---------- */
const stageEl = $('stage');
window.mocha.on('mocha:quip', (text) => {
  // Ephemeral speech bubble: never steals the prompt bubble or typing.
  showSpeech(text);
  if (window.MochaVoice) speakMocha('idle', text);
});
/* v5.6 watch-together (YouTube): main sends {text, title, ts} — couch
 * commentary in the same ephemeral speech bubble, no voice line (she is
 * commenting, not announcing). */
window.mocha.on('mocha:watch', (payload) => {
  const text = payload && typeof payload.text === 'string' ? payload.text : '';
  if (text) showSpeech(text);
});
window.mocha.on('mocha:behavior', ({ flip, walking, moveType }) => {
  if (typeof flip === 'boolean') stageEl.classList.toggle('flipped', flip);
  if (typeof walking === 'boolean') {
    stageEl.classList.toggle('walking', walking);
    // v5.5.11/v5.5.13: real cycle frames while wandering (walk, or the
    // rarer skip when main's mischief-weighted pick calls for it). If the
    // wanted art is missing, fall back to the other cycle; if neither
    // loaded, keep the still visible (no-walk-art) — never invisible.
    let showEl = null;
    if (walking) {
      // v5.5.22: the video walk is the primary walk (sprite = fallback);
      // walk/skip art is full-body, so in waist-up presentation the
      // framing gate suppresses the cycles entirely (she glides on the
      // still — the no-walk-art fallback — instead of a framing jump).
      const cands = moveType === 'skip'
        ? [skipEl, walkVid, walkEl] : [walkVid, walkEl, skipEl];
      if (presentationFraming() === 'full') {
        showEl = cands.find((el) => el && el.dataset.ok === '1') || null;
      }
    }
    if (walkEl) walkEl.hidden = showEl !== walkEl;
    if (skipEl) skipEl.hidden = showEl !== skipEl;
    if (walkVid) {
      walkVid.hidden = showEl !== walkVid;
      if (showEl === walkVid) {
        if (walkVid.currentTime < WALK_REGION.start || walkVid.currentTime >= WALK_REGION.end) {
          try { walkVid.currentTime = WALK_REGION.start; } catch (_) {}
        }
        const pr = walkVid.play(); if (pr && pr.catch) pr.catch(() => {});
      }
      else walkVid.pause();
    }
    stageEl.classList.toggle('no-walk-art', walking && !showEl);
    updateBubbleAnchor();
  }
});
function reportTyping() {
  window.mocha.typing(document.activeElement === promptEl, !!promptEl.value.trim());
}
promptEl.addEventListener('focus', reportTyping);
promptEl.addEventListener('blur', reportTyping);
promptEl.addEventListener('input', reportTyping);
document.addEventListener('mousedown', () => {
  idleAnim.deepSleep = false; // real interaction ends any deep-sleep pause
  // v5.5.22: touching her ends the phone state locally too (main's
  // watcher also sees the input and confirms within a poll).
  if (phone.phase) { phone.active = false; clearInterval(phone.enterTimer); exitPhone(); }
  window.mocha.interacted();
  if (window.MochaVoice) MochaVoice.noteInteraction();
  if (window.mochaVoiceLocal) mochaVoiceLocal.noteInteraction();
});

/* ---------- eye toggle = prompt bubble show/hide (v5.5.10) ----------
 * Coffee's rebind: the eye icon toggles ONLY the big prompt/input bubble.
 * The small ephemeral speech quips are untouched and always on.
 * Screen-aware screenshots are controlled from the tray menu ONLY now.
 * Indicator: eye open + green dot = bubble shown; eye slashed + grey dot
 * (on the stage chip that appears while the bubble is hidden) = hidden. */
const eyeBtn = $('eye-toggle');
const eyeStageBtn = $('eye-toggle-stage');
const captureCue = $('capture-cue');
function renderBubbleEye(visible) {
  document.body.classList.toggle('bubble-hidden', !visible);
  eyeBtn.classList.toggle('off', !visible);
  eyeBtn.setAttribute('aria-pressed', String(!!visible));
  eyeBtn.title = visible
    ? 'Prompt bubble: SHOWN — click to hide it (her quips still pop up)'
    : 'Prompt bubble: HIDDEN — click to show it';
  if (eyeStageBtn) {
    eyeStageBtn.classList.toggle('off', !visible);
    eyeStageBtn.setAttribute('aria-pressed', String(!!visible));
    eyeStageBtn.title = 'Prompt bubble: HIDDEN — click to show it';
  }
}
[eyeBtn, eyeStageBtn].forEach((btn) => {
  if (!btn) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    window.mocha.toggleBubble();
  });
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
});
window.mocha.on('mocha:capture-cue', () => {
  captureCue.hidden = false;
  captureCue.style.animation = 'none';
  void captureCue.offsetWidth;
  captureCue.style.animation = '';
  setTimeout(() => { captureCue.hidden = true; }, 1450);
});


/* ---------- v2: activity status + unread + task center ---------- */
const activityLabel = $('activity-label');
const unreadBadge = $('unread-badge');
const stageBadge = $('stage-badge');
const taskCenter = $('task-center');
const taskListEl = $('task-list');
const taskEmpty = $('task-empty');
const tasksToggle = $('tasks-toggle');

const ACTIVITY_ANIM = {
  idle: 'idle', thinking: 'working', making: 'making',
  happy: 'milestone', sleepy: 'idle', syncing: 'idle', disconnected: 'idle',
};

function renderUnread(count, bounce) {
  unreadCount = count || 0;
  const label = unreadCount > 9 ? '9+' : String(unreadCount);
  unreadBadge.hidden = unreadCount === 0;
  stageBadge.hidden = unreadCount === 0;
  unreadBadge.textContent = label;
  stageBadge.textContent = label;
  if (bounce && unreadCount > 0) {
    stageEl.classList.remove('bounce');
    void stageEl.offsetWidth;
    stageEl.classList.add('bounce');
    setTimeout(() => stageEl.classList.remove('bounce'), 2300);
  }
}

function renderTasks(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  taskListEl.innerHTML = '';
  taskEmpty.style.display = list.length ? 'none' : '';
  for (const t of list) {
    const li = document.createElement('li');
    const chip = document.createElement('span');
    chip.className = 'task-chip ' + (t.status || 'queued');
    chip.textContent = t.status === 'on-it' ? 'on it' : (t.status || 'queued');
    li.appendChild(chip);
    const promptSpan = document.createElement('span');
    promptSpan.textContent = (t.prompt || '(screen-aware comment)').slice(0, 110);
    li.appendChild(promptSpan);
    if (t.reply) {
      const replyDiv = document.createElement('div');
      replyDiv.className = 'task-reply';
      replyDiv.textContent = '↳ ' + t.reply.slice(0, 160);
      li.appendChild(replyDiv);
    }
    taskListEl.appendChild(li);
  }
}

function renderActivity(a) {
  if (!a) return;
  activityStatus = a.status || 'idle';
  activityLabel.textContent = a.label || activityStatus;
  activityLabel.title = 'Mocha activity: ' + (a.label || activityStatus);
  stateDot.className = activityStatus;
  stateDot.title = activityStatus;
  if (typeof a.pendingCount === 'number') pendingCount = a.pendingCount;
  if (typeof a.unreadCount === 'number') renderUnread(a.unreadCount, false);
  renderTasks(a.tasks);
  // Character follows presence when not wandering/typing/manual.
  const typing = document.activeElement === promptEl || promptEl.value.trim();
  if (!typing && !stageEl.classList.contains('walking') && Date.now() > manualUntil
      && Date.now() > overrideUntil && !musicDancing && !dragPhys.active) {
    const anim = ACTIVITY_ANIM[activityStatus] || 'idle';
    if (anim === 'milestone') {
      if (currentState !== 'milestone') burst('milestone', 3200);
    } else if (currentState !== anim) {
      playState(anim);
    }
  }
}

window.mocha.on('mocha:activity', renderActivity);
window.mocha.on('mocha:unread', ({ count, bounce }) => renderUnread(count, bounce));

tasksToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  taskCenter.hidden = !taskCenter.hidden;
  tasksToggle.setAttribute('aria-expanded', String(!taskCenter.hidden));
});
tasksToggle.addEventListener('mousedown', (e) => e.stopPropagation());
window.addEventListener('focus', () => {
  if (!bubbleEl.classList.contains('hidden')) window.mocha.markRead();
});

/* ---------- v2: image drag-drop / paste ---------- */
const attachmentChip = $('attachment-chip');
const attachmentThumb = $('attachment-thumb');
const attachmentName = $('attachment-name');
const dropHint = $('drop-hint');

function setAttachment(file) {
  if (!file || !file.type || !file.type.startsWith('image/')) {
    setStatus('That was not an image — drop a screenshot or picture on me.');
    return;
  }
  if (file.size > 8 * 1024 * 1024) {
    setStatus('That image is over 8 MB — crop it smaller and drop it again.');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    attachment = { name: file.name || 'image.png', dataUrl: String(reader.result) };
    attachmentThumb.src = attachment.dataUrl;
    attachmentName.textContent = attachment.name;
    attachmentChip.hidden = false;
    setStatus('Image attached — add a note if you want, then Send.');
    promptEl.focus();
  };
  reader.readAsDataURL(file);
}

function clearAttachment() {
  attachment = null;
  attachmentChip.hidden = true;
  attachmentThumb.removeAttribute('src');
}
$('attachment-remove').addEventListener('click', clearAttachment);

let dragDepth = 0;
document.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth += 1;
  dropHint.hidden = false;
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropHint.hidden = true;
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropHint.hidden = true;
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) setAttachment(file);
});
promptEl.addEventListener('paste', (e) => {
  const items = (e.clipboardData && e.clipboardData.items) || [];
  for (const item of items) {
    if (item.type && item.type.startsWith('image/')) {
      e.preventDefault();
      setAttachment(item.getAsFile());
      return;
    }
  }
});

/* ---------- v5: local voice draft (whisper, review before send) ---------- */
const micBtn = $('mic');
micBtn.hidden = false;
micBtn.addEventListener('mousedown', (e) => e.stopPropagation());
micBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (window.mochaVoiceLocal) mochaVoiceLocal.toggleDictation();
});


/* ---------- v4 modules: music dancing, gremlin, voice, weather ---------- */
function musicBusy() {
  // v5.5.2: mere prompt focus is NOT busy (boot auto-focus blocked dance
  // forever). Only actual typed text / pending / drag / walking pauses her.
  return pendingCount > 0
    || dragPhys.active
    || !!promptEl.value.trim()
    || stageEl.classList.contains('walking')
    || Date.now() < manualUntil;
}

function initMusic(music) {
  if (!window.MochaMusic) return;
  window.MochaMusic.init({
    container: stageEl,
    videos,
    panelEl: $('music-panel'),
    isBusy: musicBusy,
    say: (text) => { if (!musicBusy()) showSpeech(text); },
    onDanceStart: () => {
      musicDancing = true;
      cancelGracefulDanceExit(); // music is back — no exit to finish
      // v6.3.0: a recovery sequence in progress owns the stage — she
      // rests through the music; dancing resumes via the get-up exit.
      if (recoveryActive()) return;
      // v6.0.1: draw from the current BPM lane's pool (never the same
      // pick twice running) and arm the ~25s session re-draw. Tier
      // changes mid-dance re-assert danceState() (the current pick,
      // re-drawn if the new lane doesn't contain it) via onDanceTier.
      startDanceRedraw();
      if (pendingCount === 0) playState(drawDanceState());
    },
    onDanceTier: (tier) => {
      danceTier = tier;
      // Smooth crossfade: playState dual-video swaps with fade (styles.css .clip).
      if (musicDancing && pendingCount === 0 && Date.now() > overrideUntil && !recoveryActive()) {
        playState(danceState());
      }
    },
    // v6.1.0: graceful exit — she finishes the current groove cycle
    // before resting (see beginGracefulDanceExit); the immediate
    // switch only happens when no dance is actually on stage.
    onDanceStop: () => { musicDancing = false; beginGracefulDanceExit(); },
    onError: (err) => {
      setStatus(err.message);
      window.MochaMusic.showPanel(true);
    },
    onStateChange: (st) => window.mocha.musicReport({
      running: st.running, mode: st.mode, dancing: st.dancing, bpm: st.bpm,
      debug: { energy: st.energy, bass: st.bass, classification: st.classification,
        danceEnabled: st.danceEnabled, bouncing: st.bouncing,
        musicScore: st.musicScore, tonal: st.tonal, bpmConfidence: st.bpmConfidence,
        danceTier: st.danceTier, clipDancing: st.clipDancing, sensitivity: st.sensitivity,
        audioContextState: st.audioContextState, error: st.error,
        lastTrigger: st.lastTrigger, busy: musicBusy() },
    }),
    onConfigChange: (patch) => window.mocha.musicSave(patch),
    sensitivity: music.sensitivity,
    manualBpm: music.manualBpm,
    source: music.source,
    // v6.2.1: her ears come up at boot regardless of the dance toggle —
    // the persisted switch (music.enabled) now gates DANCING only, and
    // the bounce must work even when dancing is off.
    danceEnabled: music.enabled !== false,
    autoStart: true,
  });
  window.addEventListener('mocha:drop', () => {
    speakMocha('musicDrop');
  });
  window.addEventListener('mocha:energy', (e) => {
    if (window.mocha && window.mocha.musicEnergy && e.detail) {
      window.mocha.musicEnergy({ bass: e.detail.bass, energy: e.detail.energy });
    }
  });
}

window.mocha.on('mocha:music', ({ action, value, persist }) => {
  if (!window.MochaMusic) return;
  if (action === 'start') window.MochaMusic.start(value, { persist: persist !== false });
  else if (action === 'stop') window.MochaMusic.stop({ persist: persist !== false });
  else if (action === 'dance') window.MochaMusic.setDanceEnabled(!!value, { persist: persist !== false });
  else if (action === 'sensitivity') window.MochaMusic.setSensitivity(value);
  else if (action === 'panel') window.MochaMusic.togglePanel();
});

function initGremlinModule(gremlin) {
  if (!window.MochaGremlin || gremlin.enabled === false) return;
  window.MochaGremlin.init({
    petEl: stageEl,
    say: (text) => showSpeech(text),
    confetti: () => burst('milestone', 2600),
    moveWindowTo: (x, y, o) => window.mocha.gremlinMoveTo(x, y, o && o.durationMs),
    returnHome: () => window.mocha.gremlinReturnHome(),
    getPetBounds: () => window.mocha.gremlinPetBounds(),
    getCursor: () => window.mocha.gremlinCursor(),
    isBusy: () => document.activeElement === promptEl
      || !!promptEl.value.trim() || pendingCount > 0,
    onForegroundWindow: (cb) => window.mocha.on('mocha:foreground-window', cb),
    onPerchChange: (perched) => {
      bubbleEl.classList.toggle('hidden', perched || !bubbleWanted);
      renderBubbleEye(!perched && bubbleWanted);
    },
    mischief: gremlin.mischief || 'normal',
    windowPerchEnabled: gremlin.windowPerch !== false,
    bannerText: '',
  });
  window.mocha.on('mocha:gremlin', ({ command, level, force }) => {
    if (!window.MochaGremlin) return;
    if (command === 'cat-parade') {
      window.MochaGremlin.catParade('tray', { force: !!force });
      if (window.MochaVoice) speakMocha('catParade');
    } else if (command === 'cursor-toy') window.MochaGremlin.throwCursorToy();
    else if (command === 'icon-mischief') window.MochaGremlin.iconMischief();
    else if (command === 'perch-off') window.MochaGremlin.setWindowPerchEnabled(false);
    else if (command === 'mischief') window.MochaGremlin.setMischief(level);
  });
  window.addEventListener('mocha:celebrate', () => {
    if (window.MochaVoice) speakMocha('catParade');
  });
}

/* ---------- GOOSE MODE (idea 3, LAST): opt-in chaos, OFF by default ----------
 * init.goose.enabled only arrives true when Coffee persisted the tray
 * opt-in. All beats are visual overlays inside this window (goose.js);
 * the fake cursor is a DOM prop — the real cursor is never touched.
 * Gates: DND (speechDnd), perf/gaming (main adds .perf-mode to <body>
 * for perf mode AND DND stillness, incl. fullscreen games), typing /
 * pending prompts, and boss-hidden (hidden window => document.hidden,
 * checked inside goose.js; isBossHidden mirrors it here). */
function initGooseModule(goose) {
  if (!window.MochaGoose) return;
  window.MochaGoose.init({
    petEl: stageEl,
    say: (text) => showSpeech(text),
    isBusy: () => document.activeElement === promptEl
      || !!promptEl.value.trim() || pendingCount > 0 || dragPhys.active,
    isDnd: () => speechDnd,
    isPerf: () => document.body.classList.contains('perf-mode'),
    isGaming: () => document.body.classList.contains('perf-mode'),
    isBossHidden: () => document.hidden,
    // Esc inside goose.js requests this: persist OFF through the same
    // privacy-set path the tray toggle uses, so both stay in sync.
    onDisableRequest: () => {
      if (window.mocha.privacySet) window.mocha.privacySet('gooseModeEnabled', false);
    },
    enabled: goose.enabled === true, // strict: default FALSE
    minMs: goose.minMs,
    maxMs: goose.maxMs,
  });
  window.mocha.on('mocha:goose-config', (cfg) => {
    if (window.MochaGoose && cfg) window.MochaGoose.setEnabled(cfg.enabled === true);
  });
}

window.mocha.on('mocha:voice', ({ event, text, userInitiated }) => {
  if (event && window.MochaVoice) speakMocha(event, text, { userInitiated: !!userInitiated });
});
window.mocha.on('mocha:voice-config', (cfg) => {
  if (typeof cfg.enabled === 'boolean' && window.MochaVoice) MochaVoice.setEnabled(cfg.enabled);
  if (typeof cfg.quietHours === 'boolean' && window.MochaVoice) MochaVoice.setQuietHours(cfg.quietHours);
  // v5.5.22: voice volume applies to EVERY output path — speechSynthesis
  // (MochaVoice) included, not just the local engines.
  if (typeof cfg.volume === 'number' && window.MochaVoice) MochaVoice.setVolume(cfg.volume);
  if (window.mochaVoiceLocal) {
    if (typeof cfg.enabled === 'boolean') mochaVoiceLocal.setEnabled(cfg.enabled);
    if (typeof cfg.volume === 'number') mochaVoiceLocal.setVolume(cfg.volume);
  }
  if (typeof cfg.weatherWindow === 'boolean' && window.MochaWeather) {
    MochaWeather.setEnabled(cfg.weatherWindow);
  }
});
window.addEventListener('mocha:weather', (e) => {
  if (!window.MochaVoice || !e.detail) return;
  const { condition, goldenHour, changed } = e.detail;
  if (changed && changed.includes('condition')
      && ['rain', 'drizzle', 'storm'].includes(condition)) speakMocha('rain');
  if (changed && changed.includes('goldenHour') && goldenHour) speakMocha('goldenHour');
});
