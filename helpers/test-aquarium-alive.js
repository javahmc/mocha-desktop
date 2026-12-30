'use strict';
/* Aquarium Alive update — BEHAVIORAL checks (Phase 2).
 * Executes renderer/aquarium-camera.js (follow-camera state
 * machine + framing math) and the pure parts of
 * renderer/aquarium-life.js (regions, plane schedule, weather
 * mapping) against the real aquarium-model.js.
 * Run: node helpers/test-aquarium-alive.js */
const path = require('path');
const M = require(path.join(__dirname, '..', 'renderer', 'aquarium-model.js'));
const Cam = require(path.join(__dirname, '..', 'renderer', 'aquarium-camera.js'));
const Life = require(path.join(__dirname, '..', 'renderer', 'aquarium-life.js'));

let failures = 0;
function ok(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}
/* Deterministic RNG (LCG) so dwell draws are reproducible. */
function lcg(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x80000000; };
}

/* ============ Part A: framing math ============ */
for (const zoneId of ['bed', 'kitchenette']) {
  const f = Cam.framingForZone(M, zoneId);
  const frac = Cam.charHeightFraction(M, zoneId, f.scale);
  ok(`A ${zoneId}: close framing exists (scale ${f.scale})`, !!f && f.scale > 1.3 && f.scale < 1.8);
  ok(`A ${zoneId}: she reads 1/2–2/3 of screen height close-up (${(frac * 100).toFixed(1)}%)`,
    frac >= 0.50 && frac <= 0.67);
  ok(`A ${zoneId}: focus is her center (between feet and head)`,
    f.focusY < M.ZONES[zoneId].feetY && f.focusY > M.ZONES[zoneId].feetY - M.heightAt(M.ZONES[zoneId].feetY));
}
ok('A unknown zone framing is null (caller degrades to wide)', Cam.framingForZone(M, 'nowhere') === null);
ok('A wide framing is identity scale', Cam.WIDE_FRAMING.scale === 1);

/* Coverage: at BOTH zone framings and wide, on three stage sizes,
 * the transformed world rect must cover the whole stage (no black
 * bars), and her FULL BODY must land on screen. Her center is
 * asserted loosely on x for edge zones: with full coverage an
 * anchor at 94% of the room width can never screen-center (the
 * world's right edge pins to the screen's) — zooming still pulls
 * her from 93.8% to ~89.7% — but vertically the focus centers
 * her exactly, so y keeps the strict central-70% bound. */
for (const [w, h] of [[1920, 1080], [2560, 1440], [1366, 768]]) {
  for (const zoneId of ['bed', 'kitchenette', null]) {
    const f = zoneId ? Cam.framingForZone(M, zoneId) : Cam.WIDE_FRAMING;
    const t = Cam.framingToTransform(M, f, w, h);
    const covers = t.tx <= 0.01 && t.ty <= 0.01
      && t.tx + t.scale * w >= w - 0.01 && t.ty + t.scale * h >= h - 0.01;
    ok(`A ${w}x${h} ${zoneId || 'wide'}: world covers the stage`, covers);
    if (zoneId) {
      const z = M.ZONES[zoneId];
      const disp = M.charDisplay(z.feetY, 'idle-breathing');
      const c = Cam.screenPoint(M, t, w, h, z.cx, z.feetY - M.heightAt(z.feetY) / 2);
      const halfW = (disp.widthPx / M.ROOM_W) * w * t.scale / 2;
      const halfH = (disp.heightPx / M.ROOM_H) * h * t.scale / 2;
      ok(`A ${w}x${h} ${zoneId}: full body on screen in close view`,
        c.x - halfW >= -0.5 && c.x + halfW <= w + 0.5
        && c.y - halfH >= -0.5 && c.y + halfH <= h + 0.5);
      ok(`A ${w}x${h} ${zoneId}: center pulled toward middle (x 10–95%), vertically centered (15–85%)`,
        c.x > w * 0.10 && c.x < w * 0.95 && c.y > h * 0.15 && c.y < h * 0.85);
    }
  }
}
/* Hotspot mapping through the transform: the fridge center's
 * screen position under the kitchenette close transform must be
 * inside the stage and inside the fridge hotspot's OWN transformed
 * rect (the same math the browser's hit-testing performs). */
{
  const t = Cam.framingToTransform(M, Cam.framingForZone(M, 'kitchenette'), 1920, 1080);
  const b = M.FRIDGE.bbox;
  const c = Cam.screenPoint(M, t, 1920, 1080, b.x + b.w / 2, b.y + b.h / 2);
  const tl = Cam.screenPoint(M, t, 1920, 1080, b.x, b.y);
  const br = Cam.screenPoint(M, t, 1920, 1080, b.x + b.w, b.y + b.h);
  ok('A fridge center maps on-screen at kitchenette close zoom',
    c.x >= 0 && c.x <= 1920 && c.y >= 0 && c.y <= 1080);
  ok('A fridge center maps inside the transformed hotspot rect',
    c.x >= tl.x && c.x <= br.x && c.y >= tl.y && c.y <= br.y && br.x - tl.x > 100);
}

/* ============ Part A: state machine ============ */
{
  const cam = Cam.createCamera({ model: M, rng: lcg(7), zoneId: 'bed' });
  let now = 0; const step = (sec, input) => {
    let out = null;
    const end = now + sec * 1000;
    while (now <= end) { out = cam.tick(now, input); now += 100; }
    return out;
  };
  let out = step(1, { zoneId: 'bed', walking: false });
  ok('A boot: wide', out.state === 'wide' && out.framing.scale === 1);
  out = step(40, { zoneId: 'bed', walking: false });
  ok('A after initial wide dwell: close on bed', out.state === 'close' && out.framing.zoneId === 'bed');
  // Dead zone: nothing inside the zone may move the camera — feed
  // minutes of identical zone input; framing target stays pinned.
  const pinned = out.framing;
  out = step(30, { zoneId: 'bed', walking: false });
  ok('A dead zone: in-zone time never reframes', out.framing === pinned || out.state === 'wide');
  // (the === check covers dwell expiry mid-window: if it flipped
  // wide, the rhythm — not in-zone motion — did it; assert instead
  // that while CLOSE the framing object never changes:)
  const cam2 = Cam.createCamera({ model: M, rng: lcg(99), zoneId: 'bed' });
  let n2 = 0; let o2 = null;
  const step2 = (sec, input) => { const end = n2 + sec * 1000; while (n2 <= end) { o2 = cam2.tick(n2, input); n2 += 100; } return o2; };
  step2(1, { zoneId: 'bed', walking: false });
  cam2.forceTransition();
  o2 = step2(0.2, { zoneId: 'bed', walking: false });
  ok('A forced transition enters close', o2.state === 'close');
  const f1 = o2.framing;
  let stable = true;
  for (let i = 0; i < 200; i++) { // 20s of in-zone presence
    o2 = cam2.tick(n2 += 100, { zoneId: 'bed', walking: false });
    if (o2.state === 'close' && o2.framing !== f1) stable = false;
  }
  ok('A dead zone: close framing is one pinned object across 20s of presence', stable);

  // No tracking mid-walk: she sets off while close -> target wide
  // for the whole transit; zone input changing mid-walk (arrival
  // updates it) never produces a close target while walking.
  o2 = cam2.tick(n2 += 100, { zoneId: 'bed', walking: true });
  ok('A walk start while close: target pulls wide immediately', o2.state === 'wide' && o2.framing.scale === 1);
  let neverClose = true;
  for (let i = 0; i < 200; i++) { // 20s transit
    const inp = { zoneId: i < 190 ? 'bed' : 'kitchenette', walking: true };
    o2 = cam2.tick(n2 += 100, inp);
    if (o2.state === 'close') neverClose = false;
  }
  ok('A transit: camera never closes while she walks (no tracking)', neverClose);
  // After arrival, the rhythm eventually closes on the NEW zone.
  let closedOnNew = false;
  for (let i = 0; i < 1200 && !closedOnNew; i++) {
    o2 = cam2.tick(n2 += 100, { zoneId: 'kitchenette', walking: false });
    if (o2.state === 'close' && o2.framing.zoneId === 'kitchenette') closedOnNew = true;
  }
  ok('A after arrival the rhythm closes on the new zone', closedOnNew);
  // Close dwell expiry returns to wide (the rhythm breathes).
  cam2.forceTransition();
  o2 = cam2.tick(n2 += 200, { zoneId: 'kitchenette', walking: false });
  ok('A close dwell expiry returns wide', o2.state === 'wide');
}
{
  // requestWide: immediate wide target + a long hold that outlasts
  // a normal wide dwell, then the rhythm resumes.
  const cam = Cam.createCamera({ model: M, rng: lcg(3), zoneId: 'bed' });
  let now = 0; const step = (sec, input) => {
    let out = null; const end = now + sec * 1000;
    while (now <= end) { out = cam.tick(now, input); now += 100; }
    return out;
  };
  step(1, { zoneId: 'bed', walking: false });
  cam.forceTransition();
  let out = step(0.2, { zoneId: 'bed', walking: false });
  ok('A setup: close before requestWide', out.state === 'close');
  cam.requestWide();
  out = step(0.2, { zoneId: 'bed', walking: false });
  ok('A requestWide: wide on the next tick', out.state === 'wide' && out.framing.scale === 1);
  out = step(100, { zoneId: 'bed', walking: false });
  ok('A requestWide hold: still wide at +100s (beyond any normal dwell)', out.state === 'wide');
  out = step(60, { zoneId: 'bed', walking: false });
  ok('A requestWide hold expires: rhythm resumes (close)', out.state === 'close');
}
{
  // Disabled = today's exact behavior: wide target forever,
  // whatever the input; re-enable resumes the rhythm from wide.
  const cam = Cam.createCamera({ model: M, rng: lcg(5), enabled: false, zoneId: 'bed' });
  let now = 0; let allWide = true; let out = null;
  for (let i = 0; i < 3600; i++) { // 6 minutes of mixed input
    out = cam.tick(now += 100, { zoneId: i % 2 ? 'kitchenette' : 'bed', walking: i % 500 < 180 });
    if (out.state !== 'off' || out.framing.scale !== 1) allWide = false;
  }
  ok('A disabled: 6 min of mixed input never leaves wide (state off)', allWide);
  cam.setEnabled(true);
  let resumed = false;
  for (let i = 0; i < 900 && !resumed; i++) {
    out = cam.tick(now += 100, { zoneId: 'bed', walking: false });
    if (out.state === 'close') resumed = true;
  }
  ok('A re-enable resumes the rhythm (closes within 90s)', resumed);
  cam.setEnabled(false);
  out = cam.tick(now += 100, { zoneId: 'bed', walking: false });
  ok('A disable mid-close: target wide immediately', out.state === 'off' && out.framing.scale === 1);
}

/* ============ Part B: room-life pure logic ============ */
const R = Life.REGIONS;
ok('B TV screen rect is inside the room and matches the measured panel',
  R.TV_SCREEN.x >= 1500 && R.TV_SCREEN.x + R.TV_SCREEN.w <= 1850
  && R.TV_SCREEN.y >= 550 && R.TV_SCREEN.y + R.TV_SCREEN.h <= 780);
ok('B TV glow covers the TV and spills onto the couch zone',
  R.TV_GLOW.x < R.TV_SCREEN.x && R.TV_GLOW.x + R.TV_GLOW.w > R.TV_SCREEN.x + R.TV_SCREEN.w
  && R.TV_GLOW.y + R.TV_GLOW.h > 1000);
ok('B glass band sits on the painted glass (below the LED arc, above the floor line)',
  R.GLASS.y >= 200 && R.GLASS.y + R.GLASS.h <= 800 && R.GLASS.x + R.GLASS.w <= 2150);
ok('B ceiling band is the top of the room', R.CEILING.y === 0 && R.CEILING.h <= 300);
ok('B LED arc spans the room along the window tops (y 200–300)',
  R.LED_ARC[0][0] === 0 && R.LED_ARC[R.LED_ARC.length - 1][0] === 2560
  && R.LED_ARC.every((p) => p[1] >= 200 && p[1] <= 300));
ok('B sky band is inside the glass band (planes stay outside the glass)',
  R.SKY.x >= R.GLASS.x && R.SKY.x + R.SKY.w <= R.GLASS.x + R.GLASS.w + 100
  && R.SKY.y >= R.GLASS.y && R.SKY.y + R.SKY.h <= R.GLASS.y + R.GLASS.h);
ok('B tower beacons sit on the skyline (inside the glass, y 300–520)',
  R.TOWERS.every((t) => t.x > R.GLASS.x && t.x < R.GLASS.x + R.GLASS.w && t.y >= 300 && t.y <= 520));
{
  // Plane schedule over a simulated day: rare but present.
  const rng = lcg(42);
  let crossings = 0; let total = 0;
  while (total < 24 * 3600 * 1000) { total += Life.nextPlaneGapMs(rng); crossings += 1; }
  ok(`B plane schedule: ~2/hour over a simulated day (${crossings} crossings/24h)`,
    crossings >= 24 && crossings <= 72);
  const dur = Life.planeCrossingMs();
  ok(`B plane crossing duration is stately (${(dur / 1000).toFixed(0)}s)`, dur >= 30000 && dur <= 90000);
  ok('B plane path spans the sky and stays in the band',
    Life.planeXAt(0, 1) < R.SKY.x + 10 && Life.planeXAt(1, 1) > R.SKY.x + R.SKY.w - 10
    && Life.planeXAt(0, -1) > Life.planeXAt(1, -1));
}
{
  // Weather mapping mirrors weather-window.js semantics.
  const rain = Life.conditionForCode(63); const storm = Life.conditionForCode(95);
  const clear = Life.conditionForCode(0); const fog = Life.conditionForCode(45);
  ok('B WMO 63 -> rain, 95 -> storm, 0 -> clear, 45 -> fog',
    rain.condition === 'rain' && storm.condition === 'storm'
    && clear.condition === 'clear' && fog.condition === 'fog');
  ok('B fx: rain codes streak the glass',
    Life.fxForContext({ condition: 'rain', isDay: false, goldenHour: false }).rain === true
    && Life.fxForContext({ condition: 'drizzle', isDay: true, goldenHour: false }).rain === true
    && Life.fxForContext({ condition: 'clear', isDay: true, goldenHour: false }).rain === false);
  ok('B fx: stars only on clear/partly nights',
    Life.fxForContext({ condition: 'clear', isDay: false, goldenHour: false }).stars === true
    && Life.fxForContext({ condition: 'clear', isDay: true, goldenHour: false }).stars === false
    && Life.fxForContext({ condition: 'cloudy', isDay: false, goldenHour: false }).stars === false);
  ok('B fx: golden wash follows the golden-hour flag',
    Life.fxForContext({ condition: 'clear', isDay: true, goldenHour: true }).golden === 1
    && Life.fxForContext({ condition: 'clear', isDay: true, goldenHour: false }).golden === 0);
  ok('B fx: null context is a safe no-effects',
    JSON.stringify(Life.fxForContext(null)) === '{"rain":false,"stars":false,"golden":0}');
}

console.log(failures === 0 ? 'aquarium-alive: all pass' : `aquarium-alive: ${failures} FAILURES`);
process.exit(failures ? 1 : 0);
