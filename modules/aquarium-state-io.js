'use strict';
/*
 * Aquarium room-state persistence (main process side) — M1.
 * Design: AQUARIUM-DESIGN.md §1/§6C + ChatGPT corrections C2.
 * - The state file holds STABLE logical states only (F1).
 * - Writes are atomic (temp file + rename): an interruption can never
 *   leave partial JSON behind.
 * - Saves are serialized by a monotonic sequence number: an older
 *   write can never overwrite a newer state.
 * - The LOADED file is validated with the same rules as a save:
 *   corrupt / outdated / invalid -> safe defaults + logged recovery.
 * Pure Node (fs/path only) so helpers/test-aquarium-*.js can execute
 * the real code headlessly.
 */
const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 1;
const STATE_FILE = 'aquarium-state.json';
// M1: fridge is the only room object. Stable states only (F1).
const KNOWN_OBJECTS = { fridge: ['closed', 'open'] };

function defaults() {
  const objects = {};
  for (const id of Object.keys(KNOWN_OBJECTS)) objects[id] = KNOWN_OBJECTS[id][0];
  return { version: SCHEMA_VERSION, objects };
}

function validateState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { ok: false, reason: 'state-not-object' };
  }
  if (state.version !== SCHEMA_VERSION) {
    return { ok: false, reason: 'bad-version' };
  }
  if (!state.objects || typeof state.objects !== 'object' || Array.isArray(state.objects)) {
    return { ok: false, reason: 'objects-not-object' };
  }
  for (const [id, value] of Object.entries(state.objects)) {
    if (!Object.prototype.hasOwnProperty.call(KNOWN_OBJECTS, id)) {
      return { ok: false, reason: 'unknown-object:' + id };
    }
    if (!KNOWN_OBJECTS[id].includes(value)) {
      return { ok: false, reason: 'bad-state:' + id + '=' + String(value) };
    }
  }
  // Fill any missing known objects with their resting state.
  const filled = defaults();
  Object.assign(filled.objects, state.objects);
  return { ok: true, state: filled };
}

function validateSavePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: 'payload-not-object' };
  }
  if (!Number.isInteger(payload.seq) || payload.seq < 0) {
    return { ok: false, reason: 'bad-seq' };
  }
  const v = validateState(payload.state);
  if (!v.ok) return v;
  return { ok: true, seq: payload.seq, state: v.state };
}

function stateFilePath(dir) { return path.join(dir, STATE_FILE); }

function loadState(dir, log) {
  const file = stateFilePath(dir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return { state: defaults(), recovered: false, existed: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (log) log('[aquarium] state file corrupt (' + err.message + ') — defaults restored');
    return { state: defaults(), recovered: true, existed: true };
  }
  const v = validateState(parsed);
  if (!v.ok) {
    if (log) log('[aquarium] state file invalid (' + v.reason + ') — defaults restored');
    return { state: defaults(), recovered: true, existed: true };
  }
  return { state: v.state, recovered: false, existed: true };
}

function saveState(dir, state) {
  const v = validateState(state);
  if (!v.ok) return v;
  fs.mkdirSync(dir, { recursive: true });
  const file = stateFilePath(dir);
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(v.state, null, 2));
  fs.renameSync(tmp, file); // atomic on the same filesystem
  return { ok: true };
}

/*
 * Registers the ENTIRE Aquarium IPC surface (3 channels, C1) on the
 * given ipcMain. `onExit` is called for 'aquarium:exit'.
 */
function registerHandlers(ipcMain, { dir, log, onExit }) {
  let lastSeq = -1;
  ipcMain.handle('aquarium:state-load', () => {
    const r = loadState(dir, log);
    return r.state;
  });
  ipcMain.handle('aquarium:state-save', (_e, payload) => {
    const v = validateSavePayload(payload);
    if (!v.ok) {
      if (log) log('[aquarium] state-save rejected: ' + v.reason);
      return { ok: false, reason: v.reason };
    }
    if (v.seq <= lastSeq) {
      // Serialized saves (C2b): a stale writer can never win.
      return { ok: false, reason: 'stale-seq', seq: v.seq, lastSeq };
    }
    const s = saveState(dir, v.state);
    if (!s.ok) {
      if (log) log('[aquarium] state-save failed validation: ' + s.reason);
      return { ok: false, reason: s.reason };
    }
    lastSeq = v.seq;
    return { ok: true, seq: v.seq };
  });
  ipcMain.on('aquarium:exit', () => { if (onExit) onExit(); });
  return {
    getLastSeq: () => lastSeq,
  };
}

module.exports = {
  SCHEMA_VERSION, STATE_FILE, KNOWN_OBJECTS,
  defaults, validateState, validateSavePayload,
  loadState, saveState, registerHandlers, stateFilePath,
};
