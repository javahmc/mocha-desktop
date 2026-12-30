'use strict';
/*
 * Aquarium follow camera — pure state machine + framing math
 * (Alive update, Phase 2 of the 6.4.x batch).
 *
 * Coffee's ask: "I want the camera to kind of zoom in on her
 * sometimes… I want to be able to see her." Built to ChatGPT's
 * camera rules (design §4/§7): anchors + dead zones, subtle, the
 * room and Mocha transform as ONE locked unit so compositing,
 * perspective and hotspot math stay exactly consistent.
 *
 * Behavior contract:
 *  - The machine only ever outputs a TARGET framing (wide or one
 *    zone's close framing). The stage eases the applied transform
 *    toward the target — the machine itself never moves anything,
 *    so a snap is impossible from this side.
 *  - Rhythm: wide dwell (30–70s) -> close dwell on her zone
 *    (45–90s) -> wide -> … Boot starts wide (20–35s) so the room
 *    establishes before the first zoom.
 *  - Dead zone: the machine hears ZONE IDS only. Idle changes,
 *    clip changes, anything inside a zone never reaches it, so
 *    small in-zone movement can never move the camera.
 *  - Walks are never tracked: if she sets off while the camera is
 *    close, the target pulls back wide for the transit and holds a
 *    beat after arrival; the next close-up (on the normal rhythm)
 *    frames the NEW zone. If the wide dwell expires mid-walk, the
 *    close-up defers until she has arrived.
 *  - requestWide() (the '0' key / Full room button) goes wide now
 *    and holds for 120s before the rhythm resumes.
 *  - Disabled (config aquariumCamera / in-stage toggle): target is
 *    permanently the wide framing — byte-for-byte the pre-camera
 *    stage behavior once the ease settles.
 *
 * No DOM/Electron dependencies — the clock is injected through
 * tick(nowMs), so helpers/test-aquarium-alive.js executes this
 * exact module headlessly with a deterministic RNG.
 */
(function (global) {
  const WIDE_FRAMING = { scale: 1, focusX: 1280, focusY: 720, zoneId: null };
  /* Close scales chosen so she reads ~56% of screen height at
   * either anchor: bed height 538/1440 = 37.3% -> x1.50 = 56.0%;
   * kitchenette 485/1440 = 33.7% -> x1.65 = 55.6%. Inside the
   * design's 1/2–2/3 band at both anchors. */
  const CLOSE_SCALE = { bed: 1.50, kitchenette: 1.65 };
  const DWELL = {
    initialWide: [20000, 35000],
    wide: [30000, 70000],
    close: [45000, 90000],
    transitWide: [14000, 22000],
    userWideMs: 120000,
  };

  function framingForZone(model, zoneId) {
    const z = model && model.ZONES && model.ZONES[zoneId];
    if (!z) return null;
    const h = model.heightAt(z.feetY);
    return {
      scale: CLOSE_SCALE[zoneId] || 1.5,
      focusX: z.cx,
      // Frame her center of mass, a touch high so the floor line
      // and her feet stay in frame with headroom above.
      focusY: z.feetY - h * 0.54,
      zoneId,
    };
  }

  function charHeightFraction(model, zoneId, scale) {
    const z = model && model.ZONES && model.ZONES[zoneId];
    if (!z) return null;
    return (model.heightAt(z.feetY) * (scale || 1)) / model.ROOM_H;
  }

  /* Framing -> CSS transform for a stage of stageW x stageH px.
   * transform-origin is 0 0 and the world box is exactly the stage
   * box, so a room point p lands at scale * (p * stage/room) + t.
   * The translation is clamped so the scaled world always COVERS
   * the stage — a close view can decenter her toward an edge zone,
   * never show black bars. */
  function framingToTransform(model, framing, stageW, stageH) {
    const s = framing.scale;
    const kx = stageW / model.ROOM_W;
    const ky = stageH / model.ROOM_H;
    const clampT = (v, stage) => Math.max(stage * (1 - s), Math.min(0, v));
    return {
      scale: s,
      tx: clampT(stageW / 2 - s * kx * framing.focusX, stageW),
      ty: clampT(stageH / 2 - s * ky * framing.focusY, stageH),
    };
  }

  /* Where a room-space point lands on screen under a transform —
   * the same math the browser's hit-testing performs, exposed so
   * tests can prove hotspot mapping without a browser. */
  function screenPoint(model, transform, stageW, stageH, roomX, roomY) {
    return {
      x: transform.scale * (roomX / model.ROOM_W) * stageW + transform.tx,
      y: transform.scale * (roomY / model.ROOM_H) * stageH + transform.ty,
    };
  }

  function createCamera(opts) {
    const model = opts && opts.model;
    const rng = (opts && typeof opts.rng === 'function') ? opts.rng : Math.random;
    let enabled = !opts || opts.enabled !== false;
    let state = 'wide'; // 'wide' | 'close' (target intent; 'off' reported while disabled)
    let zoneId = (opts && opts.zoneId) || 'bed';
    let walking = false;
    let started = false;
    let stateUntil = 0;
    let lastNow = 0;
    let cachedKey = null;
    let cachedFraming = WIDE_FRAMING;
    const pick = (range) => range[0] + rng() * (range[1] - range[0]);

    function enter(next, now, dwellMs) { state = next; stateUntil = now + dwellMs; }
    /* The framing for the current (state, zone) — computed once
     * per change and returned as the SAME object while it holds,
     * so a pinned close view is bit-stable (the dead-zone rule is
     * about values never drifting, and identity proves it). */
    function currentFraming() {
      const key = state + ':' + zoneId;
      if (key !== cachedKey) {
        cachedKey = key;
        cachedFraming = state === 'close'
          ? (framingForZone(model, zoneId) || WIDE_FRAMING) : WIDE_FRAMING;
      }
      return cachedFraming;
    }

    function tick(now, input) {
      lastNow = now;
      if (input && input.zoneId && model.ZONES[input.zoneId]) zoneId = input.zoneId;
      const isWalking = !!(input && input.walking);
      if (!started) { started = true; enter('wide', now, pick(DWELL.initialWide)); }
      // Walk rising edge while close: pull wide for the transit.
      if (isWalking && !walking && state === 'close') enter('wide', now, pick(DWELL.transitWide));
      walking = isWalking;
      if (!enabled) return { state: 'off', framing: WIDE_FRAMING };
      if (now >= stateUntil) {
        if (state === 'wide') {
          // Never zoom in on a moving target: defer until arrival.
          if (isWalking) stateUntil = now + 3000;
          else enter('close', now, pick(DWELL.close));
        } else {
          enter('wide', now, pick(DWELL.wide));
        }
      }
      return { state, framing: currentFraming() };
    }

    return {
      tick,
      /* User asked for the full room NOW: wide, held 120s. */
      requestWide() { if (enabled) enter('wide', lastNow, DWELL.userWideMs); },
      setEnabled(on) {
        enabled = !!on;
        if (enabled) enter('wide', lastNow, 12000); // gentle re-entry
      },
      isEnabled: () => enabled,
      getState: () => (enabled ? state : 'off'),
      getZone: () => zoneId,
      /* Test/harness hook: expire the current dwell on next tick. */
      forceTransition() { stateUntil = lastNow; },
      DWELL,
    };
  }

  const api = {
    WIDE_FRAMING, CLOSE_SCALE, DWELL,
    framingForZone, charHeightFraction, framingToTransform, screenPoint,
    createCamera,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.AquariumCamera = api;
})(typeof window !== 'undefined' ? window : globalThis);
