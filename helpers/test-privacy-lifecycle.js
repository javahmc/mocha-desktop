'use strict';
/* Headless tests: node helpers/test-privacy-lifecycle.js */
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn } = require('child_process');
const L = require('../modules/privacy-lifecycle');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

// DND schedule incl. overnight wrap
const cfg = { dndScheduleEnabled: true, dndStart: '22:00', dndEnd: '07:00' };
ok(L.scheduleActive(cfg, new Date(2026, 0, 1, 23, 0)), 'late night in schedule');
ok(L.scheduleActive(cfg, new Date(2026, 0, 1, 6, 59)), 'early morning in schedule');
ok(!L.scheduleActive(cfg, new Date(2026, 0, 1, 12, 0)), 'noon out');
ok(!L.scheduleActive({ ...cfg, dndScheduleEnabled: false }, new Date(2026, 0, 1, 23, 0)), 'disabled');
ok(L.scheduleActive({ dndScheduleEnabled: true, dndStart: '09:00', dndEnd: '17:00' },
  new Date(2026, 0, 1, 10, 0)), 'daytime window');
ok(L.parseHHMM('25:00') === null && L.parseHHMM('9:30') === 570, 'parse');

// Interview keyword titles (local only)
ok(L.titleMatchesDnd('Zoom Meeting - Interview with Acme', {}), 'interview title');
ok(!L.titleMatchesDnd('Roblox', {}), 'game title no DND');
ok(!L.titleMatchesDnd('Interview', { dndAutoInterview: false }), 'auto off');

// Held tracker summary
const held = L.createHeldTracker();
held.hold('quips'); held.hold('quips'); held.hold('celebrations');
ok(held.total() === 3, 'held total');
ok(/2 quips, 1 celebration/.test(held.summary()), 'held summary');
held.reset(); ok(held.summary() === null, 'empty summary null');

// Fullscreen hysteresis
const fsT = L.createFullscreenTracker({ enterSamples: 2, exitSamples: 3 });
ok(fsT.sample(true) === null, 'one sample no enter');
ok(fsT.sample(true) === 'entered', 'two samples enter');
ok(fsT.sample(false) === null && fsT.isActive(), 'flicker stays');
fsT.sample(false); ok(fsT.sample(false) === 'exited', 'three clear exit');

// Storage sizes
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-priv-'));
fs.writeFileSync(path.join(tmp, 'a.bin'), Buffer.alloc(2048));
fs.mkdirSync(path.join(tmp, 'sub'));
fs.writeFileSync(path.join(tmp, 'sub', 'b.bin'), Buffer.alloc(1024));
ok(L.dirSizeSync(tmp) === 3072, 'dir size');
ok(L.dirSizeSync(path.join(tmp, 'nope')) === 0, 'missing dir 0');
ok(L.formatBytes(1536) === '1.5 KB' && L.formatBytes(0) === '0 B', 'format');

// Process registry: register a real child, killAll leaves none
(async () => {
  const reg = L.createProcessRegistry();
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'],
    { detached: process.platform !== 'win32', stdio: 'ignore' });
  reg.register(child, 'test-child');
  ok(reg.list().length === 1 && reg.list()[0].label === 'test-child', 'registered');
  const res = reg.killAllSync();
  ok(res.killed.includes(child.pid), 'child killed');
  ok(res.remaining.length === 0, 'registry empty after killAll');
  await new Promise((r) => child.once('close', r));
  ok(child.exitCode !== null || child.signalCode, 'child actually exited');
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`privacy-lifecycle: ${n}/${n} pass`);
})().catch((e) => { console.error(e); process.exit(1); });
