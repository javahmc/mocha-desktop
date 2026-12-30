'use strict';
/*
 * Aquarium perspective model + zone geometry — M1 (T4/T7).
 *
 * Re-derived for the FINAL painting (assets/aquarium/room-main.webp,
 * 2560x1440) with the same ground-plane method as the take-2 proof
 * (~/workspace/aquarium/proofs/composite.py), and cross-checked
 * against furniture painted INTO this room:
 *
 *   model: horizon y = 548, camera eye 165cm, Mocha 175cm
 *   heightPx(feetY) = (feetY - 548) * 175/165
 *
 *   furniture cross-check (measured on the final painting):
 *     gaming chair  feetY 890, 130cm -> predicted 270px, painted ~270px (resid ~0)
 *     kitchen counter feetY 855, 90cm -> predicted top y 688, painted ~688 (resid ~0)
 *     fridge (tall) feetY 870, 190cm -> predicted 371px, painted ~380px (resid +9, 2.4%)
 *   Same horizon as the take-2 proof (548 vs 550) — the final
 *   painting kept the composition, so the model carried over and
 *   re-verified rather than being re-invented.
 *
 * Pure functions only — helpers/test-aquarium-walk.js executes this
 * exact module headlessly.
 */
(function (global) {
  const ROOM_W = 2560;
  const ROOM_H = 1440;
  const HORIZON = 548;
  const EYE_CM = 165;
  const CHAR_CM = 175;

  function heightAt(feetY) {
    return (feetY - HORIZON) * (CHAR_CM / EYE_CM);
  }
  // Pixel height of any real-world height at a floor position.
  function objectHeightAt(feetY, cm) {
    return (feetY - HORIZON) * (cm / EYE_CM);
  }

  const CROSS_CHECK = [
    { name: 'gaming chair', feetY: 890, cm: 130, paintedPx: 270 },
    { name: 'kitchen counter', feetY: 855, cm: 90, paintedPx: 167 },
    { name: 'fridge (tall)', feetY: 870, cm: 190, paintedPx: 380 },
  ];
  function crossCheck() {
    return CROSS_CHECK.map((c) => ({
      ...c,
      predictedPx: Math.round(objectHeightAt(c.feetY, c.cm)),
      residualPx: Math.round(objectHeightAt(c.feetY, c.cm)) - c.paintedPx,
    }));
  }

  /* Zones (stand points in room pixels). The walk line runs in
   * FRONT of the couch (couch front-bottom edge ~y1030) and the bed
   * foot (~y1070) — see the polyline below.
   *
   * `treatment` = the per-zone light-wrap parameters of the proven
   * integration stack (proofs/treatment.py kitchenette,
   * proofs/treatment_bed.py bed; approved by Coffee at both
   * anchors). ONLY the wrap direction/aim differs per zone; the
   * stack structure + shared constants (TREATMENT below) are
   * identical. Warm weight = clamp(warmBase - (nx*warmX + ny*warmY))
   * over sprite-normalized coords (nx right, ny DOWN from top).
   * Cool-dim weight = clamp(coolA*nx + coolB): kitchenette dims her
   * window side (left, weight falls with nx), bed dims her interior
   * side (right, weight rises with nx). rimSide +1 = cool rim on the
   * left silhouette (alpha rising left->right) in both zones. */
  const ZONES = {
    bed:         { id: 'bed',         cx: 400,  feetY: 1055,
                   treatment: { warmBase: 1.10, warmX: 0.90, warmY: 0.35,
                                coolA: 1 / 0.55, coolB: -0.45 / 0.55, rimSide: 1 } },
    kitchenette: { id: 'kitchenette', cx: 2400, feetY: 1005,
                   treatment: { warmBase: 1.15, warmX: 0.75, warmY: 0.65,
                                coolA: -1 / 0.55, coolB: 1.0, rimSide: 1 } },
  };

  /* The integration treatment stack — shared constants, transcribed
   * 1:1 from the approved offline reference (treatment.py /
   * treatment_bed.py). Luminance values are normalized 0..1
   * (offline 150/255 shoulder, 110/255 tint fade). warmLumMax is the
   * measured post-step-1 luminance max of the reference sprite
   * (idle-breathing f40, measured post-resize — the value the
   * offline wrap actually divided by at both zone scales): the
   * offline wrap normalizes by the sprite
   * max, which a per-pixel shader cannot know, so the measured
   * constant stands in for it. proof* = the composite.py proof grade
   * that precedes the treatment in both reference scripts. */
  const TREATMENT = {
    // proof grade (composite.py)
    proofGains: [1.03, 0.96, 1.07],
    proofWash: [210 / 255, 130 / 255, 200 / 255], proofWashAmt: 0.06,
    proofSat: 1.02, matteT: 0.25,
    // step 1: value integration
    lumGain: 0.80, hiRoll: 150 / 255, shoulder: 0.55, satFactor: 0.88,
    shadowTint: [52 / 255, 34 / 255, 50 / 255], shadowTintAmt: 0.38,
    shadowTintFade: 110 / 255,
    // step 1b: interior alpha floor (6.4.1 Defect 4 — weak interior
    // keying lets the room show through her body on some clips).
    // (i) dilateStrength: blend toward the radius-2 (5x5) max of
    // the tightened alpha — the measured weakness lives in thin
    // structures (loc strands etc.), and this thickens them.
    // Offline on idle-breathing frame 72, measured AFTER the
    // finish pass (feather + band fade, as displayed): interior
    // pixels below alpha 200 fell 20.2% -> 5.7% and below 128
    // fell 13.5% -> 2.9%, while enclosed-gap cores stayed at ~0
    // and clean silhouette edge spans stayed 1-2px.
    // (ii) floor*: pixels whose SURROUNDINGS (ring samples of the
    // tightened alpha, radii in source texels, weighted
    // 0.5/0.3/0.2) are near-opaque are deep interior, and their
    // alpha is raised toward the neighborhood value. Near an edge
    // the neighborhood is mixed, the smoothstep stays at 0, and
    // the edge melt downstream is untouched.
    dilateStrength: 0.85,
    floorStrength: 0.9, floorLo: 0.70, floorHi: 0.92,
    floorRadii: [3, 8, 16],
    // step 2: light wrap
    warmColor: [1.0, 186 / 255, 120 / 255], warmMax: 0.17, warmLumMax: 0.740,
    coolDim: [0.93, 0.985, 1.09], coolDimAmt: 0.55,
    rimColor: [168 / 255, 200 / 255, 240 / 255], rimAmt: 0.38,
    // step 3: edge melt (feather + band blend toward background)
    featherPx: 0.8, edgeBlend: 0.55, edgeBandLo: 0.02, edgeBandHi: 0.92,
    // step 5a: surface softening (blur mix; radius via shader kernel)
    softenMix: 0.55,
  };
  // Bed -> mid-room -> kitchenette. y stays >= 1005 so she never
  // crosses behind the couch or the bed foot.
  const WALK_PATH = [
    { x: ZONES.bed.cx, y: ZONES.bed.feetY },
    { x: 1500, y: 1065 },
    { x: ZONES.kitchenette.cx, y: ZONES.kitchenette.feetY },
  ];

  function segments(path) {
    const segs = [];
    let total = 0;
    for (let i = 0; i < path.length - 1; i++) {
      const dx = path[i + 1].x - path[i].x;
      const dy = path[i + 1].y - path[i].y;
      const len = Math.hypot(dx, dy);
      segs.push({ from: path[i], to: path[i + 1], len, start: total });
      total += len;
    }
    return { segs, total };
  }
  const PATH = segments(WALK_PATH);

  function pointAt(distance) {
    const d = Math.max(0, Math.min(PATH.total, distance));
    for (const s of PATH.segs) {
      if (d <= s.start + s.len || s === PATH.segs[PATH.segs.length - 1]) {
        const t = s.len === 0 ? 0 : (d - s.start) / s.len;
        return {
          x: s.from.x + (s.to.x - s.from.x) * t,
          y: s.from.y + (s.to.y - s.from.y) * t,
          dirX: Math.sign(s.to.x - s.from.x) || 1,
        };
      }
    }
    const last = WALK_PATH[WALK_PATH.length - 1];
    return { x: last.x, y: last.y, dirX: 1 };
  }

  // Distance along the path of a zone's stand point.
  function zoneDistance(zoneId) {
    const z = ZONES[zoneId];
    if (!z) return null;
    let best = 0; let bestErr = Infinity;
    for (let d = 0; d <= PATH.total; d += 2) {
      const p = pointAt(d);
      const err = Math.hypot(p.x - z.cx, p.y - z.feetY);
      if (err < bestErr) { bestErr = err; best = d; }
    }
    return { distance: best, errorPx: bestErr };
  }

  const WALK_SPEED_PX_S = 110; // matches the pet wander's unhurried pace
  function walkDurationMs(fromZone, toZone) {
    const a = zoneDistance(fromZone); const b = zoneDistance(toZone);
    if (!a || !b) return null;
    return Math.abs(b.distance - a.distance) / WALK_SPEED_PX_S * 1000;
  }

  /* The shipped walk clip (assets/walk-video.webm) natively faces
   * RIGHT (frame-verified). Eastbound = native; westbound = flip. */
  const WALK_NATIVE_FACING = 'right';
  function flipFor(dirX) {
    return WALK_NATIVE_FACING === 'right' ? dirX < 0 : dirX > 0;
  }

  /* Facing for a traversal IN PROGRESS (6.4.1 Defect 2 — the
   * moonwalk). pointAt().dirX is the path segment's INTRINSIC
   * direction (always bed->kitchenette, +1 on both shipped legs);
   * it says nothing about which way she is actually travelling.
   * Her world x-direction is the segment direction composed with
   * the direction of travel along the path: walking the path
   * backwards (kitchenette->bed) reverses it. The stage's step()
   * must face her by THIS, never by the raw segment direction —
   * v6.4.0 used the raw dirX, so every westbound leg moonwalked. */
  function facingAt(distance, travelDir) {
    const p = pointAt(distance);
    const dirX = (travelDir < 0 ? -1 : 1) * p.dirX;
    return { dirX, flip: flipFor(dirX) };
  }

  /* Presence idle picker with no-immediate-repeat memory (6.4.1
   * Defect 3), mirroring the pet engine's dance-draw rule: the
   * last `memory` picks are excluded from the next draw (memory
   * capped at pool-1 so the draw can never deadlock). note()
   * records clips started OUTSIDE the picker (walk arrivals land
   * on the base clip) so they join the exclusion window too —
   * v6.4.0 excluded only the single current clip, so the base
   * clip (also the arrival clip) resurfaced every other pick. */
  function createIdlePicker(pool, memorySize, rng) {
    const rand = typeof rng === 'function' ? rng : Math.random;
    const mem = Math.max(0, Math.min(
      memorySize == null ? 2 : memorySize, Math.max(0, pool.length - 1)));
    const hist = [];
    function note(clipId) {
      if (!pool.includes(clipId)) return;
      if (hist[hist.length - 1] === clipId) return;
      hist.push(clipId);
      while (hist.length > mem) hist.shift();
    }
    function next() {
      const excluded = new Set(hist.slice(-mem));
      let candidates = pool.filter((c) => !excluded.has(c));
      if (!candidates.length) candidates = pool.slice();
      const pick = candidates[Math.floor(rand() * candidates.length) % candidates.length];
      note(pick);
      return pick;
    }
    return { next, note, memory: mem, history: () => hist.slice() };
  }

  /* Contact shadow (proof recipe): soft ellipse ~62% of character
   * width; opacity eases slightly with distance from the viewer. */
  function shadowSpec(feetY, charWidthPx) {
    const h = heightAt(feetY);
    return {
      widthPx: charWidthPx * 0.62,
      heightPx: charWidthPx * 0.62 * 0.16,
      opacity: Math.max(0.30, Math.min(0.48, 0.30 + (h / CHAR_CM) * 0.055)),
    };
  }

  /* Grounding shadow set of the approved treatment (step 4 of
   * treatment.py / treatment_bed.py — identical in both): three
   * stacked ellipses in room pixels. centerOffsetYPx is the ellipse
   * centre relative to feetY (the offline ellipses are drawn
   * straddling the ground line: cast spans feetY-0.30h+7 ..
   * feetY+0.70h+7, AO -0.35h..+0.65h, contact -0.40h..+0.60h).
   * blurPx is at room scale (2560 wide); the stage scales it by
   * stageWidth/ROOM_W when rendering. Alpha is 0..1 (offline /255). */
  function treatmentShadowSpec(feetY, charWidthPx) {
    const castW = charWidthPx * 0.78; const castH = castW * 0.15;
    const aoW = charWidthPx * 0.52; const aoH = aoW * 0.17;
    const ctW = charWidthPx * 0.34; const ctH = ctW * 0.10;
    return {
      cast:    { widthPx: castW, heightPx: castH, color: [22, 11, 17], alpha: 105 / 255,
                 blurPx: 15, offsetXPx: charWidthPx * 0.16, centerOffsetYPx: castH * 0.20 + 7 },
      ao:      { widthPx: aoW, heightPx: aoH, color: [14, 6, 12], alpha: 150 / 255,
                 blurPx: 5, offsetXPx: 0, centerOffsetYPx: aoH * 0.15 },
      contact: { widthPx: ctW, heightPx: ctH, color: [8, 3, 8], alpha: 120 / 255,
                 blurPx: 2.5, offsetXPx: 0, centerOffsetYPx: ctH * 0.10 },
    };
  }

  /* Fridge geometry on the painting (measured, see T0 notes):
   * bbox x 2364..2559, y 381..~880. The variant REGION authored in
   * T6 was x 2300..2560, y 340..910 (natural seams: cabinet edge,
   * wall panel, floor line). The shipped M1 variant is FULL-FRAME
   * (§6D) because the open door swings outside the fridge footprint
   * and the generated edit needed registration — see build notes. */
  const FRIDGE = {
    bbox: { x: 2364, y: 381, w: 196, h: 500 },
    region: { x: 2300, y: 340, w: 260, h: 570 },
    regionNorm: { x: 2300 / ROOM_W, y: 340 / ROOM_H, w: 260 / ROOM_W, h: 570 / ROOM_H },
  };

  /* Character frame geometry (720x1280 clips). Solid-bbox measured
   * on extracted frames (alpha > 128): the stage scales the frame
   * so the SOLID height equals heightAt(feetY) and lands the solid
   * bottom exactly on feetY. */
  const FRAMES = {
    'idle-breathing': { w: 720, h: 1280, solidTop: 41, solidBottom: 1254 },
    'walk-video':     { w: 720, h: 1280, solidTop: 100, solidBottom: 1199 },
    generic:          { w: 720, h: 1280, solidTop: 41, solidBottom: 1254 },
  };
  function frameFor(clipId) { return FRAMES[clipId] || FRAMES.generic; }
  function charDisplay(feetY, clipId) {
    const f = frameFor(clipId);
    const solidH = f.solidBottom - f.solidTop;
    const displayH = heightAt(feetY) * (f.h / solidH);
    return {
      heightPx: displayH,
      widthPx: displayH * (f.w / f.h),
      // distance from the element's top edge to the ground line
      groundOffsetPx: displayH * (f.solidBottom / f.h),
    };
  }

  const api = {
    ROOM_W, ROOM_H, HORIZON, EYE_CM, CHAR_CM,
    heightAt, objectHeightAt, CROSS_CHECK, crossCheck,
    ZONES, WALK_PATH, PATH, pointAt, zoneDistance,
    WALK_SPEED_PX_S, walkDurationMs,
    WALK_NATIVE_FACING, flipFor, facingAt, createIdlePicker,
    shadowSpec, treatmentShadowSpec,
    TREATMENT,
    FRIDGE, FRAMES, frameFor, charDisplay,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.AquariumModel = api;
})(typeof window !== 'undefined' ? window : globalThis);
