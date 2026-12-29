'use strict';
/*
 * Aquarium preload — DEDICATED and minimal (ChatGPT correction C1).
 * Exposes ONLY the three Aquarium channels. The Aquarium window
 * deliberately does NOT use the shared preload.js: a shared preload
 * would hand this fullscreen surface the pet's entire IPC surface.
 *
 * Sandbox compatibility (verified at M1 T0 on the shipped Electron
 * 33): this file requires only 'electron' (contextBridge +
 * ipcRenderer), which is the subset a sandboxed preload may use.
 * Smoke-tested under webPreferences.sandbox:true — bridge exposed,
 * both invoke channels round-tripped, window.require and
 * window.process were undefined in the page.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aquarium', {
  loadState: () => ipcRenderer.invoke('aquarium:state-load'),
  saveState: (payload) => ipcRenderer.invoke('aquarium:state-save', payload),
  exit: () => ipcRenderer.send('aquarium:exit'),
});
