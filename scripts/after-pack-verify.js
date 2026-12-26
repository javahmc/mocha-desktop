'use strict';
/* CI guard (v5.5.1): fail the build if packaged output is missing assets.
 * Runs via electron-builder afterPack on every platform/target, so a
 * broken installer can never publish silently again. */
const fs = require('fs');
const path = require('path');

const REQUIRED_UNPACKED = ['idle.webm', 'waking.webm', 'working.webm',
  'making.webm', 'milestone.webm', 'dance.webm'];
const REQUIRED_ANYWHERE = ['tray.png', 'mocha-still.webp', 'legs.webp'];

exports.default = async function afterPack(context) {
  const out = context.appOutDir;
  const resources = fs.existsSync(path.join(out, 'resources'))
    ? path.join(out, 'resources')
    : path.join(out, 'Contents', 'Resources');
  const unpackedAssets = path.join(resources, 'app.asar.unpacked', 'assets');
  const missing = [];
  for (const f of REQUIRED_UNPACKED) {
    const p = path.join(unpackedAssets, f);
    if (!fs.existsSync(p) || fs.statSync(p).size === 0) missing.push('unpacked:' + f);
  }
  // Stills live inside app.asar; verify via asar listing if available.
  let asarList = '';
  try {
    const asar = require('@electron/asar');
    asarList = asar.listPackage(path.join(resources, 'app.asar')).join('\n');
  } catch (_) { /* fall back to unpacked check below */ }
  for (const f of REQUIRED_ANYWHERE) {
    const inUnpacked = fs.existsSync(path.join(unpackedAssets, f));
    const inAsar = asarList.includes('assets/' + f) || asarList.includes('assets\\' + f);
    if (!inUnpacked && !inAsar) missing.push('anywhere:' + f);
  }
  if (missing.length) {
    throw new Error('[after-pack-verify] packaged output missing assets: ' +
      missing.join(', ') + ' (looked in ' + unpackedAssets + ')');
  }
  console.log('[after-pack-verify] assets OK in', unpackedAssets);
};
