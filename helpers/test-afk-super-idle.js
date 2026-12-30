'use strict';
/* Headless tests for modules/afk-super-idle.js: fake powerMonitor, fake
 * clock, fake interval/timeout timers. No Electron needed.
 * Run: node helpers/test-afk-super-idle.js  (exit non-zero on failure) */
const assert = require('assert');
const path = require('path');
const {
  createAfkSuperIdle, AFK_CHOICES, SLEEPY_QUIPS, WELCOME_QUIPS,
} = require(path.join(__dirname, '..', 'modules', 'afk-super-idle.js'));

let failures = 0;
let checks = 0;
function ok(name, cond) {
  checks += 1;
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}
function eq(name, actual, expected) {
  let pass = true;
  try { assert.deepStrictEqual(actual, expected); } catch (_) { pass = false; }
  if (!pass) console.log('  expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  ok(name, pass);
}

// --- fake timer/clock harness ---------------------------------------------
function makeTimers() {
  let now = 1000000;
  let nextId = 1;
  const timers = new Map(); // id -> { cb, due, intervalMs|null }
  function schedule(cb, ms, intervalMs) {
    const id = nextId++;
    timers.set(id, { cb, due: now + ms, intervalMs });
    return id;
  }
  return {
    nowFn: () => now,
    setIntervalFn: (cb, ms) => schedule(cb, ms, ms),
    clearIntervalFn: (id) => timers.delete(id),
    setTimeoutFn: (cb, ms) => schedule(cb, ms, null),
    clearTimeoutFn: (id) => timers.delete(id),
    pending: () => timers.size,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let bestId = null;
        let best = null;
        for (const [id, t] of timers) {
          if (t.due <= target && (best === null || t.due < best.due)) { bestId = id; best = t; }
        }
        if (best === null) break;
        now = best.due;
        if (best.intervalMs === null) timers.delete(bestId);
        else best.due = now + best.intervalMs;
        best.cb();
      }
      now = target;
    },
  };
}

// --- scenario factory -------------------------------------------------------
function makeScenario(overrides) {
  const o = overrides || {};
  const timers = makeTimers();
  const env = {
    idleSec: o.idleSec !== undefined ? o.idleSec : 0,
    busy: o.busy !== undefined ? o.busy : false,
    ambientOpen: !!o.ambientOpen,
    config: Object.assign({}, o.config),
    calls: { enter: [], exit: [], send: [], say: [], setConfig: [] },
  };
  const deps = {
    getConfig: () => Object.assign({}, env.config),
    setConfig: o.setConfig || ((partial) => {
      env.calls.setConfig.push(partial);
      Object.assign(env.config, partial);
    }),
    powerMonitor: o.powerMonitor !== undefined
      ? o.powerMonitor
      : { getSystemIdleTime: () => env.idleSec },
    enterAmbient: o.enterAmbient || ((reason) => {
      env.calls.enter.push(reason);
      env.ambientOpen = true;
    }),
    exitAmbient: o.exitAmbient || ((reason) => {
      env.calls.exit.push(reason);
      env.ambientOpen = false;
    }),
    isAmbientOpen: o.isAmbientOpen || (() => env.ambientOpen),
    isBusy: () => env.busy,
    send: (channel, payload) => env.calls.send.push([channel, payload]),
    say: (text) => env.calls.say.push(text),
    nowFn: timers.nowFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    pollMs: o.pollMs !== undefined ? o.pollMs : 1000,
  };
  if (o.transitionDelayMs !== undefined) deps.transitionDelayMs = o.transitionDelayMs;
  if (o.cooldownMs !== undefined) deps.cooldownMs = o.cooldownMs;
  if (o.wakeThresholdSec !== undefined) deps.wakeThresholdSec = o.wakeThresholdSec;
  env.timers = timers;
  env.mod = createAfkSuperIdle(deps);
  return env;
}

// Drive a scenario into ambient-afk at the default 90-minute threshold.
function driveToAmbient(env) {
  env.idleSec = 90 * 60;
  env.timers.advance(1000); // poll -> transitioning
  env.timers.advance(2500); // transition delay -> enterAmbient
}

// --- exports / defaults -----------------------------------------------------
eq('AFK_CHOICES is [30,60,90,120,0]', AFK_CHOICES, [30, 60, 90, 120, 0]);
{
  const env = makeScenario({ idleSec: 600 });
  const s = env.mod.status();
  ok('default ON', s.enabled === true);
  eq('default 90 minutes', s.minutes, 90);
  eq('starts armed', s.state, 'armed');
  ok('available with powerMonitor', s.unavailable === false && s.available === true);
  eq('idleSec reported', s.idleSec, 600);
  eq('nextTriggerInSec = threshold - idle', s.nextTriggerInSec, 90 * 60 - 600);
  env.mod.stop();
}

// --- triggers at threshold, after stretch + delay ---------------------------
{
  const env = makeScenario();
  env.idleSec = 90 * 60 - 1;
  env.timers.advance(1000);
  eq('no trigger 1s below threshold', env.calls.enter, []);
  eq('no quip below threshold', env.calls.say, []);

  env.idleSec = 90 * 60;
  env.timers.advance(1000); // poll hits threshold
  eq('transitioning at threshold', env.mod.status().state, 'transitioning');
  eq('stretch animate sent', env.calls.send,
    [['mocha:animate', { state: 'waking', manual: true }]]);
  eq('sleepy quip said', env.calls.say, [SLEEPY_QUIPS[0]]);
  eq('ambient not entered before delay', env.calls.enter, []);

  env.timers.advance(2499);
  eq('ambient not entered at 2499ms', env.calls.enter, []);
  env.timers.advance(1);
  eq('entered ambient after 2500ms', env.calls.enter, ['afk-super-idle']);
  eq('state ambient-afk', env.mod.status().state, 'ambient-afk');
  eq('no next trigger while ambient', env.mod.status().nextTriggerInSec, null);
  env.mod.stop();
}

// --- blocked: busy (object + bool), ambient open, disabled, off -------------
{
  const env = makeScenario({ busy: { busy: true, reason: 'typing' } });
  env.idleSec = 99999;
  env.timers.advance(5000);
  eq('blocked while busy (object form)', env.calls.enter, []);
  eq('no sleepy quip while busy', env.calls.say, []);
  eq('busy reason surfaced', env.mod.status().blockedReason, 'typing');
  env.busy = { busy: false, reason: null };
  env.timers.advance(1000 + 2500);
  eq('triggers once busy clears and idle still high', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}
for (const reason of ['prompt-pending', 'music-dancing', 'game-session', 'fullscreen-app']) {
  const env = makeScenario({ busy: { busy: true, reason } });
  env.idleSec = 99999;
  env.timers.advance(3000);
  eq('blocked while busy: ' + reason, env.calls.enter, []);
  env.mod.stop();
}
{
  const env = makeScenario({ busy: true }); // bool form
  env.idleSec = 99999;
  env.timers.advance(3000);
  eq('blocked while busy (bool form)', env.calls.enter, []);
  env.mod.stop();
}
{
  const env = makeScenario({ ambientOpen: true }); // manually opened ambient
  env.idleSec = 99999;
  env.timers.advance(5000);
  eq('does nothing while ambient already open', env.calls.enter, []);
  eq('no quip while ambient open', env.calls.say, []);
  eq('blockedReason ambient-open', env.mod.status().blockedReason, 'ambient-open');
  env.mod.stop();
}
{
  const env = makeScenario({ config: { afkSuperIdleEnabled: false } });
  env.idleSec = 99999;
  env.timers.advance(5000);
  eq('blocked when disabled in config', env.calls.enter, []);
  eq('nextTrigger null when disabled', env.mod.status().nextTriggerInSec, null);
  env.mod.stop();
}
{
  const env = makeScenario({ config: { afkSuperIdleMinutes: 0 } });
  env.idleSec = 99999;
  env.timers.advance(5000);
  eq('blocked when minutes=0 (off)', env.calls.enter, []);
  env.mod.stop();
}
{
  const env = makeScenario({ config: { afkSuperIdleMinutes: 30 } });
  env.idleSec = 30 * 60 - 1;
  env.timers.advance(1000);
  eq('30-min choice: no trigger below', env.calls.enter, []);
  env.idleSec = 30 * 60;
  env.timers.advance(1000 + 2500);
  eq('30-min choice: triggers at 30 min', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}

// --- wake on idle drop + cooldown + re-arm ----------------------------------
{
  const env = makeScenario();
  driveToAmbient(env);
  eq('in ambient before wake test', env.calls.enter, ['afk-super-idle']);

  env.idleSec = 5; // boundary: not below wakeThresholdSec
  env.timers.advance(1000);
  eq('idle == wakeThreshold does not wake', env.calls.exit, []);
  eq('still ambient-afk at boundary', env.mod.status().state, 'ambient-afk');

  env.idleSec = 4; // input happened
  env.timers.advance(1000);
  eq('wakes when idle drops below threshold', env.calls.exit, ['afk-wake']);
  eq('welcome-back quip', env.calls.say[env.calls.say.length - 1], WELCOME_QUIPS[0]);
  eq('waking stretch on wake', env.calls.send[env.calls.send.length - 1],
    ['mocha:animate', { state: 'waking', manual: true }]);
  eq('cooldown after wake', env.mod.status().state, 'cooldown');
  ok('nextTrigger covers cooldown', env.mod.status().nextTriggerInSec > 0);

  // Idle somehow huge again during cooldown: must not flap back in.
  env.idleSec = 99999;
  env.timers.advance(9 * 60 * 1000);
  eq('no re-trigger during 10-min cooldown', env.calls.enter.length, 1);
  eq('still cooldown at 9 min', env.mod.status().state, 'cooldown');

  env.timers.advance(60 * 1000); // cooldown expires, poll re-arms + triggers
  eq('transitioning again after cooldown', env.mod.status().state, 'transitioning');
  env.timers.advance(2500);
  eq('re-enters ambient after cooldown', env.calls.enter.length, 2);
  ok('sleepy quips rotate', env.calls.say[0] !== env.calls.say[env.calls.say.length - 1]
    && SLEEPY_QUIPS.includes(env.calls.say[env.calls.say.length - 1]));
  env.mod.stop();
}

// --- wake via notifyInput; manual ambient untouched -------------------------
{
  const env = makeScenario();
  driveToAmbient(env);
  eq('notifyInput wakes AFK ambient', env.mod.notifyInput(), true);
  eq('exit reason afk-wake', env.calls.exit, ['afk-wake']);
  eq('cooldown after notifyInput wake', env.mod.status().state, 'cooldown');
  eq('second notifyInput is a no-op', env.mod.notifyInput(), false);
  eq('no double exit', env.calls.exit.length, 1);
  env.mod.stop();
}
{
  const env = makeScenario({ ambientOpen: true }); // user opened it themselves
  env.idleSec = 0;
  eq('notifyInput leaves manual ambient alone', env.mod.notifyInput(), false);
  env.timers.advance(5000); // idle-drop polling must not wake it either
  eq('manual ambient never exited by module', env.calls.exit, []);
  eq('manual ambient: still armed', env.mod.status().state, 'armed');
  env.mod.stop();
}

// --- abort transition ---------------------------------------------------------
{
  const env = makeScenario();
  env.idleSec = 99999;
  env.timers.advance(1000);
  eq('transitioning before busy abort', env.mod.status().state, 'transitioning');
  env.busy = { busy: true, reason: 'music-dancing' };
  env.timers.advance(2500);
  eq('busy during transition aborts enter', env.calls.enter, []);
  eq('back to armed after abort', env.mod.status().state, 'armed');
  env.busy = false;
  env.timers.advance(1000 + 2500);
  eq('triggers again after abort + busy clears', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}
{
  const env = makeScenario();
  env.idleSec = 99999;
  env.timers.advance(1000);
  eq('notifyInput aborts transition', env.mod.notifyInput(), true);
  env.timers.advance(10000);
  // idleSec is still huge in the fake, so a later poll re-triggers and
  // enters — that is correct; the aborted transition itself never entered
  // at its original deadline. Pin state behaviour with idle reset instead:
  env.mod.stop();
  const env2 = makeScenario();
  env2.idleSec = 99999;
  env2.timers.advance(1000);
  env2.mod.notifyInput();
  env2.idleSec = 0; // user is back
  env2.timers.advance(10000);
  eq('aborted transition never enters', env2.calls.enter, []);
  eq('armed after input abort', env2.mod.status().state, 'armed');
  env2.mod.stop();
}
{
  const env = makeScenario();
  env.idleSec = 99999;
  env.timers.advance(1000);
  env.ambientOpen = true; // user opened ambient manually mid-stretch
  env.timers.advance(2500);
  eq('manual ambient during transition aborts', env.calls.enter, []);
  env.mod.stop();
}

// --- unavailable powerMonitor -------------------------------------------------
{
  const env = makeScenario({ powerMonitor: null });
  const s = env.mod.status();
  ok('missing powerMonitor -> unavailable', s.unavailable === true && s.available === false);
  eq('missing powerMonitor -> state unavailable', s.state, 'unavailable');
  eq('missing powerMonitor -> idleSec null', s.idleSec, null);
  eq('missing powerMonitor -> nextTrigger null', s.nextTriggerInSec, null);
  env.timers.advance(10000); // must not crash or trigger
  eq('missing powerMonitor -> inert', env.calls.enter, []);
  eq('notifyInput safe while unavailable', env.mod.notifyInput(), false);
  env.mod.stop();
}
{
  const env = makeScenario({
    powerMonitor: { getSystemIdleTime: () => { throw new Error('boom'); } },
  });
  ok('throwing getSystemIdleTime -> unavailable', env.mod.status().unavailable === true);
  env.timers.advance(10000);
  eq('throwing getSystemIdleTime -> inert, no crash', env.calls.enter, []);
  env.mod.stop();
}
{
  // powerMonitor recovers: module picks it back up on the next poll.
  let broken = true;
  const env = makeScenario({
    powerMonitor: { getSystemIdleTime: () => { if (broken) throw new Error('x'); return 99999; } },
  });
  env.timers.advance(2000);
  eq('inert while broken', env.calls.enter, []);
  broken = false;
  env.timers.advance(1000 + 2500);
  eq('recovers when powerMonitor works again', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}

// --- setMinutes / setEnabled persistence + resets -----------------------------
{
  const env = makeScenario();
  eq('setMinutes returns status', env.mod.setMinutes(60).minutes, 60);
  eq('setMinutes persists via setConfig', env.calls.setConfig, [{ afkSuperIdleMinutes: 60 }]);
  eq('config updated', env.config.afkSuperIdleMinutes, 60);
  env.idleSec = 60 * 60;
  env.timers.advance(1000 + 2500);
  eq('new minutes take effect', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}
{
  const env = makeScenario();
  env.mod.setMinutes('nonsense');
  eq('invalid setMinutes ignored', env.mod.status().minutes, 90);
  env.mod.setMinutes(-5);
  eq('negative setMinutes ignored', env.mod.status().minutes, 90);
  env.mod.setEnabled(false);
  eq('setEnabled persists via setConfig', env.calls.setConfig,
    [{ afkSuperIdleEnabled: false }]);
  env.idleSec = 99999;
  env.timers.advance(5000);
  eq('disabled via setEnabled blocks trigger', env.calls.enter, []);
  env.mod.setEnabled(true);
  env.timers.advance(1000 + 2500);
  eq('re-enabled triggers again', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}
{
  // setConfig that does not round-trip: local value still applies.
  const env = makeScenario({ setConfig: () => {} });
  env.mod.setMinutes(30);
  env.timers.advance(1000);
  eq('non-persisting setConfig: minutes still apply', env.mod.status().minutes, 30);
  env.idleSec = 30 * 60;
  env.timers.advance(1000 + 2500);
  eq('non-persisting setConfig: trigger uses local minutes', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}
{
  // Parent mutates config directly (existing tray pattern): adopted.
  const env = makeScenario();
  env.config.afkSuperIdleMinutes = 30;
  eq('external config change adopted', env.mod.status().minutes, 30);
  env.idleSec = 30 * 60;
  env.timers.advance(1000 + 2500);
  eq('external minutes trigger', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}
{
  // Disabling mid-transition cancels; disabling in AFK ambient exits quietly.
  const env = makeScenario();
  env.idleSec = 99999;
  env.timers.advance(1000);
  eq('transitioning before disable', env.mod.status().state, 'transitioning');
  env.mod.setEnabled(false);
  env.timers.advance(10000);
  eq('disable during transition cancels enter', env.calls.enter, []);
  env.mod.stop();

  const env2 = makeScenario();
  driveToAmbient(env2);
  const sayBefore = env2.calls.say.length;
  env2.mod.setMinutes(0);
  eq('minutes=0 in AFK ambient exits it', env2.calls.exit, ['afk-disabled']);
  eq('no welcome quip for settings change', env2.calls.say.length, sayBefore);
  eq('cooldown after disable-exit', env2.mod.status().state, 'cooldown');
  env2.mod.setMinutes(90); // explicit user change resets cooldown
  eq('setMinutes resets cooldown to armed', env2.mod.status().state, 'armed');
  env2.mod.stop();
}
{
  // Wake, then explicit setEnabled(true) clears cooldown (user action).
  const env = makeScenario();
  driveToAmbient(env);
  env.mod.notifyInput();
  eq('cooldown before reset', env.mod.status().state, 'cooldown');
  env.mod.setEnabled(true);
  eq('setEnabled(true) resets cooldown', env.mod.status().state, 'armed');
  env.mod.stop();
}

// --- parent callback failures never crash / spam ------------------------------
{
  let enterAttempts = 0;
  const env = makeScenario({
    enterAmbient: () => { enterAttempts += 1; throw new Error('window gone'); },
  });
  env.idleSec = 99999;
  env.timers.advance(1000 + 2500);
  eq('enterAmbient throw: attempted once', enterAttempts, 1);
  eq('enterAmbient throw: cooldown, no spam', env.mod.status().state, 'cooldown');
  env.timers.advance(5000);
  eq('enterAmbient throw: no retry during cooldown', enterAttempts, 1);
  env.mod.stop();
}
{
  const env = makeScenario({
    isBusy: undefined, // factory default replaced below via busy value
    busy: undefined,
  });
  env.busy = undefined;
  env.idleSec = 99999;
  env.timers.advance(1000 + 2500);
  eq('isBusy returning undefined treated as not busy', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}

// --- stop / start ---------------------------------------------------------------
{
  const env = makeScenario();
  env.idleSec = 99999;
  env.timers.advance(1000);
  eq('transitioning before stop', env.mod.status().state, 'transitioning');
  env.mod.stop();
  env.timers.advance(60000);
  eq('stop cancels pending transition + polling', env.calls.enter, []);
  eq('no timers left after stop', env.timers.pending(), 0);
  env.mod.start();
  env.mod.start(); // idempotent: still one poll timer
  eq('start is idempotent', env.timers.pending(), 1);
  env.timers.advance(1000 + 2500);
  eq('start resumes triggering', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}

// --- pollNow ----------------------------------------------------------------------
{
  const env = makeScenario({ pollMs: 60000 });
  env.idleSec = 99999;
  env.mod.pollNow();
  eq('pollNow evaluates immediately', env.mod.status().state, 'transitioning');
  env.timers.advance(2500);
  eq('pollNow path enters ambient', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}

// --- 6.4.1 Defect 5: the Aquarium counts as the AFK destination ----
// main.js (6.4.1) wires isAmbientOpen as "ANY fullscreen experience
// is open" (modules/fullscreen-experiences autoOpenBlocked over
// {ambient, aquarium}). These scenarios replicate that exact wiring:
// ambient window closed, AQUARIUM open. In v6.4.0 the wiring was
// ambient-only, the module saw "not open", and the sleep scenes
// took over the aquarium after the idle threshold.
{
  const env = makeScenario({
    aquariumOpen: true,
    isAmbientOpen: () => env.ambientOpen || env.aquariumOpen,
  });
  env.aquariumOpen = true;
  env.idleSec = 99999; // far past the 90-min threshold
  env.timers.advance(30000);
  eq('D5: super-idle never fires while the aquarium is open', env.calls.enter, []);
  eq('D5: no sleepy quip over the aquarium', env.calls.say, []);
  eq('D5: still armed (not holding anything)', env.mod.status().state, 'armed');
  eq('D5: blockedReason is ambient-open', env.mod.status().blockedReason, 'ambient-open');
  // The user closes the aquarium and walks away: AFK may fire again.
  env.aquariumOpen = false;
  env.timers.advance(1000 + 2500);
  eq('D5: fires normally once the aquarium is closed', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}
{
  // The aquarium opens DURING the stretch transition: the takeover
  // must abort, not land on top of it.
  const env = makeScenario({
    isAmbientOpen: () => env.ambientOpen || env.aquariumOpen,
  });
  env.aquariumOpen = false;
  env.idleSec = 99999;
  env.timers.advance(1000); // poll -> transitioning (stretch + quip)
  eq('D5: transition begins with nothing open', env.mod.status().state, 'transitioning');
  env.aquariumOpen = true; // user opens the aquarium mid-stretch
  env.timers.advance(2500 + 5000);
  eq('D5: mid-transition aquarium opening aborts the takeover', env.calls.enter, []);
  eq('D5: back to armed after abort', env.mod.status().state, 'armed');
  env.mod.stop();
}
{
  // The module opened the sleep scenes; the user swaps to the
  // aquarium by hand (ambient closed manually, aquarium opened).
  // The module must never re-take the screen afterwards.
  const env = makeScenario({
    isAmbientOpen: () => env.ambientOpen || env.aquariumOpen,
  });
  env.aquariumOpen = false;
  driveToAmbient(env);
  eq('D5: module opened ambient first (precondition)', env.calls.enter, ['afk-super-idle']);
  env.ambientOpen = false;  // user closed the sleep scenes manually
  env.aquariumOpen = true;  // ...and opened the aquarium instead
  env.idleSec = 1;          // input: the module wakes what IT opened
  env.timers.advance(1000);
  env.idleSec = 99999;      // user goes quiet again, watching the fish
  env.timers.advance(60000);
  eq('D5: never re-takes the screen from the aquarium', env.calls.enter, ['afk-super-idle']);
  env.mod.stop();
}

console.log('afk-super-idle: ' + (checks - failures) + '/' + checks + ' checks passed');
if (failures) { console.error(failures + ' failures'); process.exit(1); }
console.log('afk-super-idle regression: all pass');
