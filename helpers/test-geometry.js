'use strict';
const assert = require('assert');
const g = require('../modules/geometry');
const area1080 = { x: 0, y: 0, width: 1920, height: 1080 }; // hidden taskbar
const areaTaskbar = { x: 0, y: 0, width: 1920, height: 1040 };
for (const key of ['S','M','L']) {
  for (const bubbleHeight of [160, 232, 330]) {
    const s = g.windowSize(key, { fullBody: true, bubbleVisible: true, bubbleHeight });
    assert.strictEqual(s.height, 14 + bubbleHeight + 8 + s.stageHeight, key+' height math');
    assert.ok(s.height <= 1080, key+' fits 1080p bubble '+bubbleHeight+' h='+s.height);
    const b = g.anchoredBounds({ x: 1500, y: 500, width: s.width, height: 544 }, s, area1080, true);
    assert.ok(b.y + b.height <= 1080, key+' bottom on screen');
    assert.ok(b.y >= 0, key+' top on screen');
    const b2 = g.anchoredBounds({ x: 1500, y: 500, width: s.width, height: 544 }, s, areaTaskbar, true);
    assert.ok(b2.y + b2.height <= 1040, key+' bottom above taskbar');
  }
  const hidden = g.windowSize(key, { fullBody: true, bubbleVisible: false });
  assert.strictEqual(hidden.height, 14 + hidden.stageHeight);
  const perch = g.windowSize(key, { fullBody: false, bubbleVisible: true, bubbleHeight: 232 });
  assert.ok(perch.stageHeight < g.stageHeight(key, true), key+' perch shorter');
  // stage aspect: full-body stage taller than wide (legs fit), ~1.4 ratio
  const ratio = g.stageHeight(key, true) / g.SIZES[key].width;
  assert.ok(ratio > 1.35 && ratio < 1.45, key+' stage ratio '+ratio);
}
for (const sc of [0.7, 0.82, 1, 1.24, 1.5, 1.6]) {
  const w = g.windowSize('M', { scale: sc, fullBody: true, bubbleHeight: 232 });
  assert.ok(Math.abs(w.stageHeight / w.width - 1.4) < 0.02, 'aspect locked ' + sc);
  assert.ok(w.height <= 1080, 'fits 1080 scale ' + sc);
}
assert.strictEqual(g.clampScale(9), 1.6);
assert.strictEqual(g.clampScale(0.1), 0.7);
console.log('geometry tests pass');
