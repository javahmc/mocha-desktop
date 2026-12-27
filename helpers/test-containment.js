'use strict';
/* v6.1.3 containment regression suite.
 * Coffee's live bug: in the SIGNATURE fit her head was cropped at
 * every size. Root cause: the worn still's ASSET_SCALE lookup was
 * keyed by outfit id ('signature.webp' -> 1.4440, a factor measured
 * from the SQUARE outfits/signature.webp), but main serves the tall
 * 814x1553 mocha-still.webp for the default outfit — so the tall
 * still, whose body already fills the stage height, was scaled to
 * ~1.43x stage height (head -168..-306px across S..XL).
 * This suite pins: (1) no 'signature.webp' factor can exist,
 * (2) stillScaleKey names the file actually served, (3) presented
 * bounds — computed with the app's exact layout math (element =
 * stage box, object-fit contain, object-position bottom center,
 * transform scale(f) about (50%,100%)) over silhouette bboxes
 * measured on the shipped bytes (alpha>96, row/col density >=0.5%,
 * same method as the offline audit; videos use their worst frame) —
 * keep her full body inside the stage at S/M/L/XL. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const geometry = require('../modules/geometry');

const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

// --- extract ASSET_SCALE + stillScaleKey from the shipped source ---
const scaleBody = src.match(/const ASSET_SCALE = \{([\s\S]*?)\n\};/);
assert.ok(scaleBody, 'ASSET_SCALE block found');
const ASSET_SCALE = new Function('return {' + scaleBody[1] + '};')();
const keyFn = src.match(/function stillScaleKey\(id\) \{[\s\S]*?\n\}/);
assert.ok(keyFn, 'stillScaleKey found');
const stillScaleKey = new Function(keyFn[0] + '; return stillScaleKey;')();

assert.ok(!('signature.webp' in ASSET_SCALE),
  "ASSET_SCALE must not carry a 'signature.webp' factor (v6.1.3)");
assert.strictEqual(stillScaleKey('signature'), 'mocha-still.webp');
assert.strictEqual(stillScaleKey(undefined), 'mocha-still.webp');
assert.strictEqual(stillScaleKey('pink-satin'), 'pink-satin.webp');
assert.strictEqual(stillScaleKey('cozy-morning'), 'cozy-morning.webp');
const factorFor = (file) => ASSET_SCALE[file] || 1;
assert.strictEqual(factorFor(stillScaleKey('signature')), 1,
  'signature still presents at factor 1 (it IS the reference)');

// --- presented-bounds math (mirrors renderer/CSS exactly) ---
function presented(bb, f, W, H) {
  const s = Math.min(W / bb.cw, H / bb.ch);
  const contW = bb.cw * s, contH = bb.ch * s;
  const x0 = (W - contW) / 2, yEdge = H - contH;
  const tx = (x) => W / 2 + (x - W / 2) * f;
  const ty = (y) => H + (y - H) * f;
  return {
    headClear: ty(yEdge + bb.top * contH),
    feetGap: H - ty(yEdge + bb.bottom * contH),
    left: tx(x0 + bb.left * contW),
    right: W - tx(x0 + bb.right * contW),
  };
}

/* Silhouette bboxes measured on the shipped assets (offline audit,
 * ~/workspace/.v613-work/audit2.py). Videos: worst (highest-reaching)
 * sampled frame. */
const CHECKS = [
  { name: 'signature still', file: stillScaleKey('signature'),
    bb: { cw: 814, ch: 1553, top: 0.0109, bottom: 0.9968, left: 0.0221, right: 0.9803 } },
  { name: 'cozy-morning still (outfit)', file: stillScaleKey('cozy-morning'),
    bb: { cw: 1100, ch: 1100, top: 0.0136, bottom: 0.9882, left: 0.3000, right: 0.6964 } },
  { name: 'signature idle (idle-fluid worst frame)', file: 'idle-fluid.webm',
    bb: { cw: 720, ch: 1280, top: 0.0094, bottom: 0.9969, left: 0.0528, right: 0.9361 } },
  { name: 'signature dance (dance-groove worst frame)', file: 'dance-groove.webm',
    bb: { cw: 720, ch: 1280, top: 0.0000, bottom: 0.9766, left: 0.2125, right: 0.9542 } },
];

for (const key of ['S', 'M', 'L', 'XL']) {
  const { width, stageFull } = geometry.SIZES[key];
  for (const c of CHECKS) {
    const f = factorFor(c.file);
    const p = presented(c.bb, f, width, stageFull);
    assert.ok(p.headClear >= 0, `${key} ${c.name}: head clearance ${p.headClear.toFixed(1)}px < 0 (cropped)`);
    assert.ok(p.left >= 0 && p.right >= 0, `${key} ${c.name}: side overflow L ${p.left.toFixed(1)} R ${p.right.toFixed(1)}`);
    assert.ok(p.feetGap >= -0.5 && p.feetGap <= stageFull * 0.05,
      `${key} ${c.name}: feet gap ${p.feetGap.toFixed(1)}px off the ground line`);
    console.log(`${key} ${c.name}: head +${p.headClear.toFixed(1)}px, feet gap ${p.feetGap.toFixed(1)}px, sides L ${p.left.toFixed(1)} / R ${p.right.toFixed(1)}`);
  }
}

/* Head-pat zones (renderer/ideas-r.css: #pat-head top 1%, height
 * 27% of stage) are authored for the contained geometry: the fixed
 * signature still's presented head top must land inside that span
 * at every size (pre-fix it sat at -43% of stage height). */
for (const key of ['S', 'M', 'L', 'XL']) {
  const { width, stageFull } = geometry.SIZES[key];
  const c = CHECKS[0];
  const p = presented(c.bb, factorFor(c.file), width, stageFull);
  const frac = p.headClear / stageFull;
  assert.ok(frac >= 0 && frac <= 0.28, `${key}: presented head top ${(frac * 100).toFixed(1)}% outside pat-head zone span`);
}
console.log('containment: OK — full body inside the stage at S/M/L/XL, pat zone aligned');
