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
if (['tray.png','mocha-still.webp','legs.webp','idle.webm','waking.webm','working.webm','making.webm','milestone.webm','dance.webm'].every((x) => fs.existsSync(path.join(assetsDir, x)))) {
  console.log('[fetch-assets] assets/ already present, skipping');
  process.exit(0);
}
const parts = fs.readdirSync(packDir).filter((f) => f.includes('.b64')).sort();
if (!parts.length) { console.error('[fetch-assets] no assets-pack/*.b64 found'); process.exit(1); }
const b64 = parts.map((f) => fs.readFileSync(path.join(packDir, f), 'utf8')).join('').replace(/\s+/g, '');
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
const required = ['tray.png','mocha-still.webp','legs.webp','idle.webm','waking.webm','working.webm','making.webm','milestone.webm','dance.webm'];
const missing = required.filter((x) => !fs.existsSync(path.join(assetsDir, x)) || fs.statSync(path.join(assetsDir, x)).size === 0);
if (missing.length) { console.error('[fetch-assets] MISSING after decode:', missing.join(', ')); process.exit(1); }
console.log('[fetch-assets] assets/ ready, required files verified');
