'use strict';
/* v5.5 pet window geometry — pure, unit-tested.
 * Root cause of "legs cut off": window height was FIXED per size while the
 * speech bubble (variable height) shared the same column, so the character
 * stage got whatever was left and her lower body fell out of the window.
 * Full-body toggle only changed perch offset, never window height.
 * Fix: height = padding + measured bubble + aspect-locked stage. */
const SIZES = {
  S: { width: 280, stageFull: 392, stagePerch: 260, scale: 0.82 },
  M: { width: 340, stageFull: 476, stagePerch: 320, scale: 1 },
  L: { width: 420, stageFull: 588, stagePerch: 400, scale: 1.24 },
  XL: { width: 510, stageFull: 714, stagePerch: 480, scale: 1.5 },
  // v6.1.0: Coffee wants her able to go BIGGER — two presets above
  // the old XL ceiling, and MAX_SCALE raised to match the top one.
  // On short displays the window can exceed the work-area height;
  // main's resize path clamps the window (and the stage height it
  // reports) to the work area so her feet stay on screen.
  XXL: { width: 620, stageFull: 868, stagePerch: 583, scale: 1.82 },
  XXXL: { width: 714, stageFull: 1000, stagePerch: 671, scale: 2.1 },
};
const MIN_SCALE = 0.7;
const MAX_SCALE = 2.1;
function clampScale(v) {
  const n = Number(v);
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number.isFinite(n) ? n : 1));
}
function scaledSize(scale) {
  const sc = clampScale(scale);
  const width = Math.round(340 * sc);
  return { width, stageFull: Math.round(width * 1.4),
    stagePerch: Math.round(width * 0.94), scale: sc };
}
const PAD_Y = 14;        // #app top 8 + bottom 6
const BUBBLE_GAP = 8;
const DEFAULT_BUBBLE_H = 232;
const MAX_BUBBLE_H = 360;
function stageHeight(sizeKey, fullBody, scale) {
  const s = scale != null ? scaledSize(scale) : (SIZES[sizeKey] || SIZES.M);
  return fullBody === false ? s.stagePerch : s.stageFull;
}
function windowSize(sizeKey, opts) {
  const o = opts || {};
  const s = o.scale != null ? scaledSize(o.scale) : (SIZES[sizeKey] || SIZES.M);
  const bubbleH = o.bubbleVisible === false ? 0
    : Math.min(MAX_BUBBLE_H, Math.max(0, Math.round(o.bubbleHeight || DEFAULT_BUBBLE_H)));
  const stage = o.scale != null ? (o.fullBody === false ? s.stagePerch : s.stageFull) : stageHeight(sizeKey, o.fullBody);
  return { width: s.width, height: PAD_Y + (bubbleH ? bubbleH + BUBBLE_GAP : 0) + stage,
    stageHeight: stage, bubbleHeight: bubbleH };
}
/* Anchor bottom-right (her feet stay planted) and clamp inside work area.
 * Hidden taskbar: workArea == display bounds, floor is screen bottom. */
function anchoredBounds(current, size, area, fullBody) {
  const right = current.x + current.width;
  const bottom = current.y + current.height;
  let x = right - size.width;
  let y = bottom - size.height;
  const maxY = fullBody === false
    ? area.y + area.height - 80
    : area.y + area.height - size.height;
  x = Math.min(Math.max(x, area.x - size.width + 80), area.x + area.width - 80);
  y = Math.min(Math.max(y, area.y), Math.max(area.y, maxY));
  return { x: Math.round(x), y: Math.round(y), width: size.width, height: size.height };
}
module.exports = { SIZES, MIN_SCALE, MAX_SCALE, clampScale, scaledSize, PAD_Y, BUBBLE_GAP, DEFAULT_BUBBLE_H, MAX_BUBBLE_H,
  stageHeight, windowSize, anchoredBounds };
