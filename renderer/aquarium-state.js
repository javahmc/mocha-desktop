'use strict';
/*
 * Aquarium RoomState store (renderer side) — M1.
 * Design: AQUARIUM-DESIGN.md §1 (single writer, stable states only,
 * F1 logical/animation separation) + §8 F2 (render-health registry).
 *
 * The store is the ONLY writer of room-object state. It commits a
 * dispatch immediately (logical state), persists through the bridge
 * with serialized, debounced saves (C2), and tracks per-object
 * render health separately — a failed variant NEVER changes the
 * logical state; it is recorded as degraded rendering (F2).
 *
 * No DOM/Electron dependencies: the bridge ({loadState, saveState})
 * and timers are injected, so helpers/test-aquarium-state.js executes
 * this exact module headlessly.
 */
(function (global) {
  const OBJECT_STATES = { fridge: ['closed', 'open'] };
  const SCHEMA_VERSION = 1;

  function defaultState() {
    const objects = {};
    for (const id of Object.keys(OBJECT_STATES)) objects[id] = OBJECT_STATES[id][0];
    return { version: SCHEMA_VERSION, objects };
  }

  function sanitizeLoaded(loaded) {
    if (!loaded || typeof loaded !== 'object') return defaultState();
    if (loaded.version !== SCHEMA_VERSION) return defaultState();
    if (!loaded.objects || typeof loaded.objects !== 'object') return defaultState();
    const out = defaultState();
    for (const [id, value] of Object.entries(loaded.objects)) {
      if (OBJECT_STATES[id] && OBJECT_STATES[id].includes(value)) out.objects[id] = value;
    }
    return out;
  }

  function createStore(opts) {
    const bridge = opts.bridge;
    const log = opts.log || (() => {});
    const debounceMs = opts.debounceMs == null ? 250 : opts.debounceMs;
    const setT = opts.setTimeout || setTimeout;
    const clearT = opts.clearTimeout || clearTimeout;

    let state = defaultState();
    let seq = 0;
    let saveTimer = null;
    let saveChain = Promise.resolve();
    let saveError = null;
    const listeners = new Set();
    const renderHealth = {}; // objectId -> { status:'ok'|'degraded', reason }
    for (const id of Object.keys(OBJECT_STATES)) renderHealth[id] = { status: 'ok', reason: null };

    function snapshot() {
      return JSON.parse(JSON.stringify(state));
    }

    function scheduleSave() {
      if (saveTimer !== null) clearT(saveTimer);
      saveTimer = setT(() => { saveTimer = null; saveNow(); }, debounceMs);
    }

    function saveNow() {
      const mySeq = ++seq;
      const snap = snapshot();
      saveChain = saveChain.then(async () => {
        try {
          const res = await bridge.saveState({ seq: mySeq, state: snap });
          if (res && res.ok === false && res.reason !== 'stale-seq') {
            saveError = res.reason || 'save-failed';
            log('[aquarium-store] save rejected: ' + saveError);
          }
        } catch (err) {
          saveError = String(err && err.message || err);
          log('[aquarium-store] save threw: ' + saveError);
        }
      });
      return saveChain;
    }

    return {
      /* Load persisted state. Callers must await this BEFORE the
       * first interactive frame (C2a). Falls back to defaults on any
       * bridge failure — a broken state file can never strand the
       * room, and exit stays available regardless. */
      async init() {
        try {
          const loaded = await bridge.loadState();
          state = sanitizeLoaded(loaded);
        } catch (err) {
          log('[aquarium-store] load failed, defaults used: ' + String(err && err.message || err));
          state = defaultState();
        }
        return snapshot();
      },
      get(objectId) { return state.objects[objectId]; },
      getState: snapshot,
      /* Single-writer commit. Returns true iff the dispatch was
       * valid; invalid dispatches are rejected + logged, never
       * silently coerced. */
      dispatch(intent) {
        if (!intent || typeof intent !== 'object') { log('[aquarium-store] bad intent'); return false; }
        const { object, set } = intent;
        if (!OBJECT_STATES[object]) { log('[aquarium-store] unknown object: ' + object); return false; }
        if (!OBJECT_STATES[object].includes(set)) {
          log('[aquarium-store] bad state for ' + object + ': ' + String(set));
          return false;
        }
        if (state.objects[object] === set) return true; // idempotent set
        state.objects[object] = set;
        for (const fn of listeners) { try { fn(object, set, snapshot()); } catch (_) {} }
        scheduleSave();
        return true;
      },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      /* C2c: flush pending saves; await before requesting exit. */
      async flush() {
        if (saveTimer !== null) { clearT(saveTimer); saveTimer = null; saveNow(); }
        await saveChain;
      },
      getSaveError() { return saveError; },
      /* F2 render health — rendering bookkeeping only; never feeds
       * back into logical state. Keys are room objects by default;
       * stage subsystems (e.g. 'stage-grade') may register their own
       * key on first use — health entries are never persisted and
       * never widen OBJECT_STATES. */
      setRenderHealth(objectId, okStatus, reason) {
        if (!renderHealth[objectId]) renderHealth[objectId] = { status: 'ok', reason: null };
        renderHealth[objectId] = okStatus
          ? { status: 'ok', reason: null }
          : { status: 'degraded', reason: reason || 'render-failed' };
      },
      getRenderHealth(objectId) {
        const h = renderHealth[objectId];
        return h ? { ...h } : { status: 'ok', reason: null };
      },
      getAllRenderHealth() { return JSON.parse(JSON.stringify(renderHealth)); },
    };
  }

  const api = { createStore, defaultState, sanitizeLoaded, OBJECT_STATES, SCHEMA_VERSION };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.AquariumState = api;
})(typeof window !== 'undefined' ? window : globalThis);
