'use strict';
/* Aquarium IPC round-trip — BEHAVIORAL checks (M1 T8 + C1/C2).
 * - Loads the REAL aquarium-preload.js with a stubbed 'electron'
 *   module and verifies the exposed bridge maps to exactly the
 *   three aquarium channels (nothing else leaks).
 * - Registers the REAL main-side handlers (modules/aquarium-state-io)
 *   on a fake ipcMain and round-trips state through them.
 * - Verifies EXIT still works when the state file is corrupt
 *   (exit-on-render/load-failure, T8 addition).
 * Run: node helpers/test-aquarium-ipc.js */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const root = path.join(__dirname, '..');

let failures = 0;
function ok(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}

(async () => {
  /* ---------- preload surface (stubbed electron) ---------- */
  const invoked = []; const sent = [];
  let exposed = null;
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed = { name, api }; } },
    ipcRenderer: {
      invoke: (ch, payload) => { invoked.push([ch, payload]); return Promise.resolve({ ok: true }); },
      send: (ch, payload) => { sent.push([ch, payload]); },
      on: () => {},
    },
  };
  const origLoad = Module._load;
  Module._load = function (req, ...rest) {
    if (req === 'electron') return fakeElectron;
    return origLoad.call(this, req, ...rest);
  };
  delete require.cache[path.join(root, 'aquarium-preload.js')];
  require(path.join(root, 'aquarium-preload.js'));
  Module._load = origLoad;

  ok('preload exposes exactly one bridge named "aquarium"', exposed && exposed.name === 'aquarium');
  ok('bridge surface is exactly loadState/saveState/exit',
    exposed && JSON.stringify(Object.keys(exposed.api).sort()) === '["exit","loadState","saveState"]');
  await exposed.api.loadState();
  await exposed.api.saveState({ seq: 1, state: { version: 1, objects: { fridge: 'open' } } });
  exposed.api.exit();
  ok('loadState invokes aquarium:state-load', invoked.some(([c]) => c === 'aquarium:state-load'));
  ok('saveState invokes aquarium:state-save with payload',
    invoked.some(([c, p]) => c === 'aquarium:state-save' && p && p.seq === 1));
  ok('exit sends aquarium:exit', sent.some(([c]) => c === 'aquarium:exit'));
  ok('no unrelated channels touched',
    invoked.every(([c]) => c.startsWith('aquarium:')) && sent.every(([c]) => c.startsWith('aquarium:')));

  /* ---------- main handlers round-trip (real io module) ---------- */
  const Io = require(path.join(root, 'modules', 'aquarium-state-io.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-ipc-'));
  const handlers = {}; const listeners = {};
  const fakeIpcMain = {
    handle: (ch, fn) => { handlers[ch] = fn; },
    on: (ch, fn) => { listeners[ch] = fn; },
  };
  let exitCalls = 0;
  Io.registerHandlers(fakeIpcMain, { dir, log: () => {}, onExit: () => { exitCalls += 1; } });
  ok('exactly 3 channels registered',
    Object.keys(handlers).length === 2 && Object.keys(listeners).length === 1
    && !!handlers['aquarium:state-load'] && !!handlers['aquarium:state-save'] && !!listeners['aquarium:exit']);

  const loaded0 = await handlers['aquarium:state-load']();
  ok('load on fresh dir returns defaults', loaded0.objects.fridge === 'closed');
  const saved = await handlers['aquarium:state-save'](null,
    { seq: 1, state: { version: 1, objects: { fridge: 'open' } } });
  ok('save seq=1 accepted', saved.ok === true);
  const staleRes = await handlers['aquarium:state-save'](null,
    { seq: 1, state: { version: 1, objects: { fridge: 'closed' } } });
  ok('stale seq rejected (serialized saves, C2b)', staleRes.ok === false && staleRes.reason === 'stale-seq');
  const badRes = await handlers['aquarium:state-save'](null,
    { seq: 2, state: { version: 1, objects: { fridge: 'ajar' } } });
  ok('invalid state value rejected + logged path', badRes.ok === false);
  const loaded1 = await handlers['aquarium:state-load']();
  ok('round-trip: saved state loads back', loaded1.objects.fridge === 'open');

  /* ---------- exit survives a corrupt state file ---------- */
  fs.writeFileSync(Io.stateFilePath(dir), '###corrupt###');
  const loadedBad = await handlers['aquarium:state-load']();
  ok('corrupt file loads as defaults (no throw)', loadedBad.objects.fridge === 'closed');
  listeners['aquarium:exit']();
  ok('exit handler still fires after load failure', exitCalls === 1);

  console.log(failures === 0 ? 'aquarium-ipc: all pass' : `aquarium-ipc: ${failures} FAILURES`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
