'use strict';
/* Assets (video/art) are binary and ship in the repo as a base64 pack
 * under assets-pack/ so the source snapshot stays text-only. This script
 * decodes + unzips them into assets/ before packaging. Idempotent. */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const packDir = path.join(root, 'assets-pack');
const assetsDir = path.join(root, 'assets');
if (fs.existsSync(path.join(assetsDir, 'idle.webm')) && fs.existsSync(path.join(assetsDir, 'dance.webm'))) {
  console.log('[fetch-assets] assets/ already present, skipping');
  process.exit(0);
}
const parts = fs.readdirSync(packDir).filter((f) => f.includes('.b64')).sort();
if (!parts.length) { console.error('[fetch-assets] no assets-pack/*.b64 found'); process.exit(1); }
const b64 = parts.map((f) => fs.readFileSync(path.join(packDir, f), 'utf8')).join('\n').split('\n').filter((l)=>!l.startsWith('#')).join('').replace(/\s+/g, '');
const zipPath = path.join(root, 'assets-pack.zip');
fs.writeFileSync(zipPath, Buffer.from(b64, 'base64'));
console.log('[fetch-assets] decoded', parts.length, 'parts ->', zipPath);
if (process.platform === 'win32') {
  execFileSync('powershell', ['-NoProfile', '-Command',
    `Expand-Archive -Force -Path '${zipPath}' -DestinationPath '${root}'`], { stdio: 'inherit' });
} else {
  execFileSync('unzip', ['-o', '-q', zipPath, '-d', root], { stdio: 'inherit' });
}
fs.unlinkSync(zipPath);
console.log('[fetch-assets] assets/ ready');
