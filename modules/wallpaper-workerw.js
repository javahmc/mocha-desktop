'use strict';
/*
 * Mocha Desktop v5 — behind-icons live wallpaper (main process)
 * ==============================================================
 * modules/wallpaper-workerw.js + helpers/workerw.ps1
 *
 * Attaches the ambient BrowserWindow into the shell's WorkerW layer
 * so Mocha becomes the actual desktop wallpaper: behind the icons,
 * above the static wallpaper, click-through by construction (icons
 * and desktop receive the clicks, not us).
 *
 * Safety contract:
 *   - NEVER throws into main.js. Every failure returns
 *     { ok:false, reason, fallback:'fullscreen' } and the coordinator
 *     keeps the normal fullscreen ambient window.
 *   - NEVER kills/restarts explorer, never touches the icon view.
 *     The helper refuses shell windows and rects outside WorkerW.
 *   - detach() restores the exact window style saved at attach.
 *     detachSync() exists for before-quit, where async work may not
 *     finish; ensureDetachOnQuit(app) wires both quit paths.
 *   - If the ambient window is closed while attached, Windows simply
 *     destroys the child window — explorer is unaffected. State is
 *     cleared via the window 'closed' listener.
 *   - Non-Windows: immediate fallback result, no spawn.
 *
 * Usage (coordinator wiring: INTEGRATION-v5-wallpaper-face.md):
 *   const workerw = require('./modules/wallpaper-workerw');
 *   const res = await workerw.attach(ambientWin, display.bounds);
 *   if (!res.ok) { // keep fullscreen ambient; log res.reason once
 *   }
 *   await workerw.detach(ambientWin, display.bounds);
 *
 * Bounds note: Electron display.bounds are DIP; WorkerW rects are
 * physical pixels. On Coffee's 1080p at 100% scaling they coincide.
 * For scaled displays pass physical bounds (screen.dipToScreenRect)
 * — attach() accepts opts.physicalBounds and prefers it. The
 * integration doc shows the conversion.
 */

const { execFile, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const HELPER_TIMEOUT_MS = 6000;
const DETACH_SYNC_TIMEOUT_MS = 3000;

const state = {
  attached: false,
  hwnd: null,          // decimal string
  workerHwnd: null,
  prevStyle: '0',
  prevExStyle: '0',
  bounds: null,
  lastError: null,
  winRef: null,
};

/* ---------------- pure helpers (headless-testable) ---------------- */

// Electron getNativeWindowHandle() returns a Buffer holding the HWND
// (4 bytes on 32-bit, 8 on 64-bit, little-endian). Return a decimal
// string: HWNDs fit in a double, but string avoids any precision
// question when round-tripping through PowerShell.
function hwndFromBuffer(buf) {
  if (!buf || !buf.length) return null;
  try {
    if (buf.length >= 8) {
      const v = buf.readBigUInt64LE(0);
      return v === 0n ? null : v.toString(10);
    }
    const v = buf.readUInt32LE(0);
    return v === 0 ? null : String(v);
  } catch (_) {
    return null;
  }
}

function isValidHwndString(s) {
  return typeof s === 'string' && /^[1-9][0-9]{0,19}$/.test(s);
}

function isValidBounds(b) {
  return !!b
    && Number.isFinite(b.x) && Number.isFinite(b.y)
    && Number.isFinite(b.width) && Number.isFinite(b.height)
    && b.width > 0 && b.height > 0
    && b.width <= 32768 && b.height <= 32768;
}

// Parse the helper's one-JSON-line contract. Tolerates stray lines
// (PowerShell profile noise) by taking the last JSON-looking line.
function parseHelperOutput(stdout) {
  if (!stdout) return null;
  const lines = String(stdout).split(/\r?\n/).filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj.ok === 'boolean') return obj;
    } catch (_) { /* keep looking */ }
  }
  return null;
}

function helperPath() {
  // Dev: <app>/helpers/workerw.ps1. Packaged: helpers/ is in
  // asar.unpackDir (package.json), so the real file lives under
  // app.asar.unpacked — PowerShell cannot read inside an asar.
  let p = path.join(__dirname, '..', 'helpers', 'workerw.ps1');
  if (p.includes('app.asar' + path.sep)) {
    p = p.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
  }
  return p;
}

function buildArgs(action, params) {
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', helperPath(),
    '-Action', action,
  ];
  const p = params || {};
  if (p.hwnd != null) args.push('-Hwnd', String(p.hwnd));
  if (p.bounds) {
    args.push('-X', String(Math.round(p.bounds.x)),
      '-Y', String(Math.round(p.bounds.y)),
      '-Width', String(Math.round(p.bounds.width)),
      '-Height', String(Math.round(p.bounds.height)));
  }
  if (p.prevStyle != null && String(p.prevStyle) !== '0') {
    args.push('-PrevStyle', String(p.prevStyle));
  }
  if (p.prevExStyle != null && String(p.prevExStyle) !== '0') {
    args.push('-PrevExStyle', String(p.prevExStyle));
  }
  return args;
}

/* ---------------- helper invocation ---------------- */

function runHelper(action, params) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, reason: 'not windows', fallback: 'fullscreen' });
      return;
    }
    if (!fs.existsSync(helperPath())) {
      resolve({ ok: false, reason: 'helper missing: ' + helperPath(),
        fallback: 'fullscreen' });
      return;
    }
    execFile('powershell.exe', buildArgs(action, params), {
      windowsHide: true,
      timeout: HELPER_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    }, (err, stdout) => {
      const parsed = parseHelperOutput(stdout);
      if (parsed) { resolve(parsed); return; }
      resolve({
        ok: false,
        reason: 'helper failed: ' + (err ? err.message : 'no output'),
        fallback: 'fullscreen',
      });
    });
  });
}

function runHelperSync(action, params) {
  if (process.platform !== 'win32') {
    return { ok: false, reason: 'not windows', fallback: 'fullscreen' };
  }
  try {
    const res = spawnSync('powershell.exe', buildArgs(action, params), {
      windowsHide: true,
      timeout: DETACH_SYNC_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
    });
    return parseHelperOutput(res.stdout)
      || { ok: false, reason: 'helper failed (sync)', fallback: 'fullscreen' };
  } catch (err) {
    return { ok: false, reason: 'helper failed (sync): ' + err.message,
      fallback: 'fullscreen' };
  }
}

/* ---------------- public API ---------------- */

async function probe() {
  const res = await runHelper('Probe', {});
  return { ...res, fallback: res.ok ? null : 'fullscreen' };
}

function hwndOf(win) {
  try {
    if (!win || win.isDestroyed()) return null;
    return hwndFromBuffer(win.getNativeWindowHandle());
  } catch (_) {
    return null;
  }
}

/*
 * Attach win behind the icons at bounds (screen coords). The window
 * should already exist, be frameless, and ideally not be fullscreen
 * (a fullscreen window reparented into WorkerW can fight the shell;
 * the coordinator creates it at display bounds with fullscreen:false
 * for behind-icons mode — see integration doc).
 */
async function attach(win, bounds, opts) {
  const o = opts || {};
  const useBounds = o.physicalBounds || bounds;
  if (state.attached) {
    return { ok: true, alreadyAttached: true, workerHwnd: state.workerHwnd };
  }
  if (!isValidBounds(useBounds)) {
    return { ok: false, reason: 'invalid bounds', fallback: 'fullscreen' };
  }
  const hwnd = hwndOf(win);
  if (!isValidHwndString(hwnd || '')) {
    return { ok: false, reason: 'no native window handle', fallback: 'fullscreen' };
  }
  const res = await runHelper('Attach', { hwnd, bounds: useBounds });
  if (!res.ok) {
    state.lastError = res.reason || 'attach failed';
    return { ...res, fallback: 'fullscreen' };
  }
  state.attached = true;
  state.hwnd = hwnd;
  state.workerHwnd = res.workerHwnd || null;
  state.prevStyle = res.prevStyle || '0';
  state.prevExStyle = res.prevExStyle || '0';
  state.bounds = { ...useBounds };
  state.lastError = null;
  state.winRef = win;
  if (win && typeof win.once === 'function') {
    win.once('closed', () => {
      // Window destroyed while attached: child window dies with it,
      // explorer untouched. Just forget our state.
      if (state.hwnd === hwnd) clearState();
    });
  }
  return { ok: true, workerHwnd: state.workerHwnd, bounds: state.bounds };
}

function clearState() {
  state.attached = false;
  state.hwnd = null;
  state.workerHwnd = null;
  state.prevStyle = '0';
  state.prevExStyle = '0';
  state.bounds = null;
  state.winRef = null;
}

/*
 * Detach and restore. bounds (optional) is where the window should
 * land as a normal top-level window again; the coordinator usually
 * then calls win.setBounds()/win.setFullScreen(true) itself.
 */
async function detach(win, bounds) {
  if (!state.attached) return { ok: true, alreadyDetached: true };
  const hwnd = state.hwnd;
  const res = await runHelper('Detach', {
    hwnd,
    bounds: isValidBounds(bounds) ? bounds : state.bounds,
    prevStyle: state.prevStyle,
    prevExStyle: state.prevExStyle,
  });
  // Clear state even on reported failure: a stuck "attached" flag
  // would block every future attach, and the helper's failure modes
  // here are "window already gone" class, not "still parented".
  // The coordinator re-creates the ambient window on toggle anyway.
  clearState();
  if (!res.ok) state.lastError = res.reason || 'detach failed';
  return { ...res, fallback: res.ok ? null : 'fullscreen' };
}

// Synchronous detach for quit paths. Bounded at 3s; PowerShell cold
// start is ~100-300ms, so this is comfortable, and a timeout leaves
// at worst a child window that dies when the process exits.
function detachSync() {
  if (!state.attached) return { ok: true, alreadyDetached: true };
  const res = runHelperSync('Detach', {
    hwnd: state.hwnd,
    bounds: state.bounds,
    prevStyle: state.prevStyle,
    prevExStyle: state.prevExStyle,
  });
  clearState();
  return res;
}

/*
 * Wire quit safety: detach before the app tears windows down.
 * Call once from main after app ready. Idempotent.
 */
let quitWired = false;
function ensureDetachOnQuit(app) {
  if (quitWired || !app || typeof app.on !== 'function') return;
  quitWired = true;
  app.on('before-quit', () => { detachSync(); });
  app.on('will-quit', () => { detachSync(); });
}

function getState() {
  return {
    attached: state.attached,
    workerHwnd: state.workerHwnd,
    bounds: state.bounds ? { ...state.bounds } : null,
    lastError: state.lastError,
    platform: process.platform,
  };
}

module.exports = {
  probe, attach, detach, detachSync, ensureDetachOnQuit, getState,
  isAttached: () => state.attached,
  _pure: {
    hwndFromBuffer, isValidHwndString, isValidBounds,
    parseHelperOutput, buildArgs, helperPath,
  },
};
