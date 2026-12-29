'use strict';
/* Aquarium perspective model + walking — BEHAVIORAL checks (M1 T8).
 * Executes renderer/aquarium-model.js directly.
 * Run: node helpers/test-aquarium-walk.js */
const path = require('path');
const M = require(path.join(__dirname, '..', 'renderer', 'aquarium-model.js'));

let failures = 0;
function ok(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}

/* --- perspective model furniture cross-check (T4) --- */
for (const c of M.crossCheck()) {
  ok(`cross-check ${c.name}: predicted ${c.predictedPx}px vs painted ${c.paintedPx}px (resid ${c.residualPx})`,
    Math.abs(c.residualPx) <= Math.max(12, c.paintedPx * 0.05));
}
ok('horizon matches the verified proof model (548 vs 550)', Math.abs(M.HORIZON - 550) <= 4);
ok('character is taller deeper in the room (monotonic scale)',
  M.heightAt(1100) > M.heightAt(900) && M.heightAt(900) > M.heightAt(700));

/* --- zone anchors --- */
for (const z of Object.values(M.ZONES)) {
  const h = M.heightAt(z.feetY);
  ok(`zone ${z.id}: plausible on-stage height ${Math.round(h)}px`, h > 380 && h < 620);
  const zd = M.zoneDistance(z.id);
  ok(`zone ${z.id}: stand point lies on the walk path (err ${zd.errorPx.toFixed(1)}px)`, zd.errorPx <= 4);
}

/* --- traversal: bed -> kitchenette --- */
const a = M.zoneDistance('bed'); const b = M.zoneDistance('kitchenette');
ok('walk duration is sane (10–25s at wander pace)',
  M.walkDurationMs('bed', 'kitchenette') > 10000 && M.walkDurationMs('bed', 'kitchenette') < 25000);
let prevX = -Infinity; let groundOk = true; let maxStep = 0; let last = null;
const steps = 400;
for (let i = 0; i <= steps; i++) {
  const d = a.distance + (b.distance - a.distance) * (i / steps);
  const p = M.pointAt(d);
  if (p.x < prevX - 0.001) groundOk = false; // eastbound must be monotonic in x
  prevX = p.x;
  if (last) maxStep = Math.max(maxStep, Math.hypot(p.x - last.x, p.y - last.y));
  last = p;
  // ground line: feet stay in FRONT of the couch's front-bottom
  // edge, which itself slopes in perspective from ~1030px at its
  // left end (x~1600) up to ~990px at its right end (x~2160)
  const couchFrontY = (x) => 1030 - (x - 1600) * (40 / 560);
  if (p.x > 1600 && p.x < 2160 && p.y < couchFrontY(p.x)) groundOk = false;
}
ok('eastbound traversal monotonic, never behind the couch', groundOk);
const totalLen = Math.abs(b.distance - a.distance);
ok('per-frame ground movement has no pops (<=2px at 60fps sampling)',
  maxStep <= (totalLen / steps) * 1.05 + 0.01);
const end = M.pointAt(b.distance);
ok('arrival within radius of kitchenette anchor',
  Math.hypot(end.x - M.ZONES.kitchenette.cx, end.y - M.ZONES.kitchenette.feetY) <= 4);

/* --- facing / flip --- */
ok('walk clip native facing is right (frame-verified)', M.WALK_NATIVE_FACING === 'right');
ok('eastbound uses native facing (no flip)', M.flipFor(1) === false);
ok('westbound flips', M.flipFor(-1) === true);
const midAB = M.pointAt((a.distance + b.distance) / 2);
ok('mid-traversal direction is eastbound', midAB.dirX === 1 && M.flipFor(midAB.dirX) === false);

/* --- contact shadow --- */
for (const z of Object.values(M.ZONES)) {
  const disp = M.charDisplay(z.feetY, 'idle-breathing');
  const sh = M.shadowSpec(z.feetY, disp.widthPx);
  ok(`zone ${z.id}: shadow present, proportionate, sane opacity`,
    sh.widthPx > disp.widthPx * 0.5 && sh.widthPx < disp.widthPx * 0.75
    && sh.opacity >= 0.3 && sh.opacity <= 0.5);
}

/* --- character display geometry vs measured frames --- */
const disp = M.charDisplay(1055, 'idle-breathing');
ok('breathing display height matches model height for solid bbox',
  Math.abs(disp.heightPx * (1213 / 1280) - M.heightAt(1055)) < 1.5);
ok('ground offset lands solid bottom on feetY',
  Math.abs(disp.groundOffsetPx - disp.heightPx * (1254 / 1280)) < 0.01);

/* --- integration grade params (M1 close-out: the approved
 * treatment stack, proofs/treatment.py + treatment_bed.py) --- */
const Grade = require(path.join(__dirname, '..', 'renderer', 'aquarium-grade.js'));
const T = M.TREATMENT;
ok('treatment constants match the approved offline stack',
  T.lumGain === 0.80 && T.satFactor === 0.88 && T.hiRoll === 150 / 255
  && T.shadowTintAmt === 0.38 && T.shadowTint[0] === 52 / 255 && T.shadowTint[1] === 34 / 255
  && T.rimAmt === 0.38 && T.featherPx === 0.8 && T.edgeBlend === 0.55 && T.softenMix === 0.55);
const kitP = Grade.paramsForZone(M, 'kitchenette');
const bedP = Grade.paramsForZone(M, 'bed');
ok('kitchenette wrap aim matches treatment.py (warm upper-left)',
  kitP.warmBase === 1.15 && kitP.warmX === 0.75 && kitP.warmY === 0.65 && kitP.rimSide === 1);
ok('bed wrap aim matches treatment_bed.py (warm camera-left)',
  bedP.warmBase === 1.10 && bedP.warmX === 0.90 && bedP.warmY === 0.35 && bedP.rimSide === 1);
ok('cool dim sides are opposite per zone (kitchen window side, bed interior side)',
  kitP.coolA < 0 && bedP.coolA > 0
  && Math.abs(kitP.coolA - (-1 / 0.55)) < 1e-9 && Math.abs(bedP.coolB - (-0.45 / 0.55)) < 1e-9);
ok('zone params merge the shared stack (lumGain rides along)',
  kitP.lumGain === 0.80 && bedP.lumGain === 0.80 && kitP.warmLumMax === T.warmLumMax);
ok('unknown zone yields no params (caller must degrade, not guess)',
  Grade.paramsForZone(M, 'nowhere') === null);
const midP = Grade.lerpParams(bedP, kitP, 0.5);
ok('wrap lerp midpoint averages the aim, endpoints are exact',
  Math.abs(midP.warmX - (0.90 + 0.75) / 2) < 1e-9
  && Grade.lerpParams(bedP, kitP, 0).warmX === bedP.warmX
  && Grade.lerpParams(bedP, kitP, 1).warmX === kitP.warmX);
const dBed = M.zoneDistance('bed').distance;
const dKit = M.zoneDistance('kitchenette').distance;
ok('paramsAtDistance pins bed params at the bed anchor',
  Grade.paramsAtDistance(M, dBed).warmX === bedP.warmX);
ok('paramsAtDistance pins kitchenette params at the kitchenette anchor',
  Grade.paramsAtDistance(M, dKit).warmX === kitP.warmX);
ok('paramsAtDistance blends mid-walk (no aim pop at arrival)',
  Math.abs(Grade.paramsAtDistance(M, (dBed + dKit) / 2).warmX - midP.warmX) < 1e-9);
ok('grade plan: WebGL available -> webgl mode',
  Grade.planGrade(true).mode === 'webgl' && Grade.planGrade(true).reason === null);
ok('grade plan: WebGL unavailable -> css fallback with reason (F2 degradation)',
  Grade.planGrade(false).mode === 'css' && Grade.planGrade(false).reason === 'webgl-unavailable');

/* --- treatment grounding shadow set (step 4 of the stack) --- */
for (const z of Object.values(M.ZONES)) {
  const disp2 = M.charDisplay(z.feetY, 'idle-breathing');
  const ts = M.treatmentShadowSpec(z.feetY, disp2.widthPx);
  ok(`zone ${z.id}: treatment shadow set matches the approved spec`,
    Math.abs(ts.cast.widthPx - disp2.widthPx * 0.78) < 0.01
    && ts.cast.alpha === 105 / 255 && ts.ao.alpha === 150 / 255 && ts.contact.alpha === 120 / 255
    && ts.cast.offsetXPx > 0 && ts.cast.blurPx === 15 && ts.ao.blurPx === 5 && ts.contact.blurPx === 2.5);
}

console.log(failures === 0 ? 'aquarium-walk: all pass' : `aquarium-walk: ${failures} FAILURES`);
process.exit(failures ? 1 : 0);
