'use strict';
/* Auto-update via electron-updater + GitHub Releases (javahmc/mocha-desktop).
 * Checks on launch, every 6 h, and from the tray. Downloads in the
 * background, announces in the speech bubble, installs on quit by default
 * (tray toggle) or immediately via "Restart to update". Installs are
 * SILENT end-to-end (v5.5.21): the NSIS target is a oneClick installer
 * and quitAndInstall runs with isSilent=true, so an update applies with
 * no wizard, no prompts — Coffee can be away from the PC. The idle/DND/
 * gaming guards in main.js still decide WHEN a restart happens; silent
 * only removes the installer UI. Offline, no releases yet, dev/portable
 * builds: all fail quietly, never block launch. */
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch (_) { /* not installed (dev) */ }

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const state = { status: 'idle', version: null, error: null, lastCheckAt: null };
let opts = {};
let timer = null;

function setStatus(status, extra) {
  Object.assign(state, { status }, extra || {});
  if (opts.onState) { try { opts.onState(getState()); } catch (_) {} }
}
function getState() { return { ...state, supported: !!autoUpdater && !!(opts.app && opts.app.isPackaged) }; }
function say(text) { if (opts.say) { try { opts.say(text); } catch (_) {} } }

function init(options) {
  opts = options || {};
  if (!autoUpdater || !opts.app || !opts.app.isPackaged) {
    setStatus('unsupported'); // dev run or portable bootstrap: no self-update
    return getState();
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = !opts.getConfig || opts.getConfig().autoInstallOnQuit !== false;
  autoUpdater.on('checking-for-update', () => setStatus('checking', { lastCheckAt: Date.now() }));
  autoUpdater.on('update-available', (info) => {
    setStatus('downloading', { version: info && info.version });
    say('New Mocha update v' + (info && info.version) + ' downloading in the background ✦');
  });
  autoUpdater.on('update-not-available', () => setStatus('up-to-date', { error: null }));
  autoUpdater.on('download-progress', (p) => setStatus('downloading', { percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => {
    setStatus('ready', { version: info && info.version });
    say('Update v' + (info && info.version) + ' ready — restart me from the tray, or I\'ll install it when you quit ☕️');
  });
  autoUpdater.on('error', (err) => {
    // Offline / no release published yet / rate limit: quiet, retry next cycle.
    setStatus('error', { error: String(err && err.message || err).slice(0, 200) });
  });
  setTimeout(() => check(false), 8000); // after launch settles
  timer = setInterval(() => check(false), CHECK_EVERY_MS);
  if (timer.unref) timer.unref();
  return getState();
}

async function check(manual) {
  if (!autoUpdater || !opts.app || !opts.app.isPackaged) {
    if (manual) say('Auto-update kicks in on the installed build — this copy can\'t self-update yet.');
    return getState();
  }
  try {
    if (opts.getConfig) autoUpdater.autoInstallOnAppQuit = opts.getConfig().autoInstallOnQuit !== false;
    await autoUpdater.checkForUpdates();
  } catch (err) {
    setStatus('error', { error: String(err && err.message || err).slice(0, 200) });
    if (manual) say('Couldn\'t check for updates right now — probably offline. I\'ll retry later.');
  }
  return getState();
}

function restartToUpdate() {
  if (autoUpdater && state.status === 'ready') {
    // Kill the old instance completely (child tree, capture, tray, lock
    // markers) BEFORE the installer relaunches her — v5.5.4 left the old
    // process alive beside the new one.
    if (opts.onBeforeInstall) { try { opts.onBeforeInstall(); } catch (_) {} }
    // isSilent=true (v5.5.21): the oneClick NSIS installer runs with /S —
    // no wizard pages, no clicks needed. isForceRunAfter=true relaunches
    // her when the install finishes. (The install-on-quit path is silent
    // inside electron-updater already.)
    autoUpdater.quitAndInstall(true, true);
    return true;
  }
  return false;
}
function dispose() { if (timer) clearInterval(timer); timer = null; }

module.exports = { init, check, restartToUpdate, getState, dispose };
