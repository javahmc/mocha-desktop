'use strict';
/* Aquarium RoomState store + main-side IO — BEHAVIORAL checks (M1 T8).
 * Executes the real modules (renderer/aquarium-state.js and
 * modules/aquarium-state-io.js); no source-regex behavior claims.
 * Run: node helpers/test-aquarium-state.js */
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = path.join(__dirname, '..');
const Store = require(path.join(root, 'renderer', 'aquarium-state.js'));
const Io = require(path.join(root, 'modules', 'aquarium-state-io.js'));

let failures = 0;
function ok(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}
function fakeTimers() {
  const pending = new Map(); let id = 0;
  return {
    setTimeout: (fn) => { const i = ++id; pending.set(i, fn); return i; },
    clearTimeout: (i) => pending.delete(i),
    runAll: () => { const fns = [...pending.values()]; pending.clear(); fns.forEach((f) => f()); },
    pendingCount: () => pending.size,
  };
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-state-'));
  const logs = [];
  const log = (...a) => logs.push(a.join(' '));

  /* --- store wired to the REAL io module through a fake bridge --- */
  let lastSeqSeen = -1;
  const bridge = {
    loadState: async () => Io.loadState(dir, log).state,
    saveState: async (payload) => {
      const v = Io.validateSavePayload(payload);
      if (!v.ok) return { ok: false, reason: v.reason };
      if (v.seq <= lastSeqSeen) return { ok: false, reason: 'stale-seq' };
      const s = Io.saveState(dir, v.state);
      if (s.ok) lastSeqSeen = v.seq;
      return s.ok ? { ok: true, seq: v.seq } : { ok: false, reason: s.reason };
    },
  };
  const timers = fakeTimers();
  const store = Store.createStore({ bridge, log, debounceMs: 100,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout });

  const initial = await store.init();
  ok('init on empty dir yields defaults (fridge closed)',
    initial.objects.fridge === 'closed' && initial.version === 1);
  ok('dispatch valid set commits immediately', store.dispatch({ object: 'fridge', set: 'open' }) === true
    && store.get('fridge') === 'open');
  ok('dispatch is idempotent', store.dispatch({ object: 'fridge', set: 'open' }) === true
    && store.get('fridge') === 'open');
  ok('dispatch rejects unknown object', store.dispatch({ object: 'oven', set: 'open' }) === false);
  ok('dispatch rejects non-stable/invalid state', store.dispatch({ object: 'fridge', set: 'opening' }) === false
    && store.get('fridge') === 'open');
  ok('dispatch rejects garbage intent', store.dispatch(null) === false && store.dispatch({}) === false);

  // Debounced save has not fired yet; flush must persist (C2c).
  await store.flush();
  const onDisk = JSON.parse(fs.readFileSync(Io.stateFilePath(dir), 'utf8'));
  ok('flush persists committed state to disk', onDisk.objects.fridge === 'open');
  ok('no temp file left behind (atomic write)', !fs.readdirSync(dir).some((f) => f.includes('.tmp-')));

  // Round-trip: a fresh store over the same dir sees the state.
  const store2 = Store.createStore({ bridge, log, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout });
  const restored = await store2.init();
  ok('persistence round-trip across store instances', restored.objects.fridge === 'open');

  // Serialized saves (C2b): stale seq rejected by the io rules.
  const stale = Io.validateSavePayload({ seq: 0, state: restored });
  ok('validateSavePayload accepts well-formed payload', stale.ok === true);
  const badPayloads = [
    null, 42, {}, { seq: -1, state: restored }, { seq: 1.5, state: restored },
    { seq: 9, state: { version: 99, objects: {} } },
    { seq: 9, state: { version: 1, objects: { oven: 'open' } } },
    { seq: 9, state: { version: 1, objects: { fridge: 'opening' } } },
  ];
  ok('validateSavePayload rejects garbage', badPayloads.every((p) => !Io.validateSavePayload(p).ok));

  /* --- corrupt / outdated file recovery (C2e) --- */
  fs.writeFileSync(Io.stateFilePath(dir), '{not json');
  const rec1 = Io.loadState(dir, log);
  ok('corrupt file -> defaults + recovered flag', rec1.recovered === true && rec1.state.objects.fridge === 'closed');
  fs.writeFileSync(Io.stateFilePath(dir), JSON.stringify({ version: 99, objects: { fridge: 'open' } }));
  const rec2 = Io.loadState(dir, log);
  ok('outdated version -> defaults + recovered flag', rec2.recovered === true && rec2.state.objects.fridge === 'closed');
  ok('recovery was logged', logs.some((l) => l.includes('[aquarium]')));

  /* --- F2 render health: degraded art never touches logical state --- */
  store2.setRenderHealth('fridge', false, 'variant-load-failed');
  ok('render health records degraded', store2.getRenderHealth('fridge').status === 'degraded'
    && store2.getRenderHealth('fridge').reason === 'variant-load-failed');
  ok('logical state preserved while degraded', store2.get('fridge') === 'open');
  store2.setRenderHealth('fridge', true);
  ok('render health recovers on successful load', store2.getRenderHealth('fridge').status === 'ok');

  /* --- debounce coalescing: rapid dispatches -> one save chain --- */
  const timers2 = fakeTimers();
  let saveCalls = 0;
  const countingBridge = {
    loadState: async () => Store.defaultState(),
    saveState: async () => { saveCalls += 1; return { ok: true }; },
  };
  const store3 = Store.createStore({ bridge: countingBridge, log, debounceMs: 50,
    setTimeout: timers2.setTimeout, clearTimeout: timers2.clearTimeout });
  await store3.init();
  store3.dispatch({ object: 'fridge', set: 'open' });
  store3.dispatch({ object: 'fridge', set: 'closed' });
  store3.dispatch({ object: 'fridge', set: 'open' });
  ok('rapid dispatches debounce to a single pending save', timers2.pendingCount() === 1 && saveCalls === 0);
  timers2.runAll();
  await store3.flush();
  ok('debounced save fired exactly once after flush', saveCalls === 1);
  ok('final committed state wins', store3.get('fridge') === 'open');

  console.log(failures === 0 ? 'aquarium-state: all pass' : `aquarium-state: ${failures} FAILURES`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
