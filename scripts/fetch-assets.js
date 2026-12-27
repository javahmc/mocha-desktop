'use strict';
/* Assets (video/art) are binary and ship in the repo as a base64 pack
 * under assets-pack/ so the source snapshot stays text-only. This script
 * decodes + unzips them into assets/ before packaging. Idempotent.
 *
 * Extraction is pure Node (zlib) — no PowerShell Expand-Archive (broke on
 * the Windows CI runner: ExtractToDirectory overload error), no unzip
 * binary, no dependencies. */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const root = path.join(__dirname, '..');
const packDir = path.join(root, 'assets-pack');
const assetsDir = path.join(root, 'assets');
const required = ['tray.png', 'mocha-still.webp', 'legs.webp', 'idle.webm',
  'waking.webm', 'working.webm', 'making.webm', 'milestone.webm', 'dance.webm',
  'dance-fluid.webm'];

if (required.every((x) => fs.existsSync(path.join(assetsDir, x)) &&
    fs.statSync(path.join(assetsDir, x)).size > 0)) {
  console.log('[fetch-assets] assets/ already present, skipping');
  process.exit(0);
}

const parts = fs.readdirSync(packDir).filter((f) => f.includes('.b64')).sort();
if (!parts.length) { console.error('[fetch-assets] no assets-pack/*.b64 found'); process.exit(1); }
// Strip '#' marker lines (e.g. "#split" in a re-split part) before decoding.
const b64 = parts.map((f) => fs.readFileSync(path.join(packDir, f), 'utf8'))
  .join('\n').split('\n').filter((l) => !l.startsWith('#')).join('')
  .replace(/\s+/g, '');
const zip = Buffer.from(b64, 'base64');
console.log('[fetch-assets] decoded', parts.length, 'parts ->', zip.length, 'bytes');

/* ---- minimal ZIP reader: central directory + store/deflate ---- */
const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ crcTable[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

function extractZip(buf, destRoot, opts = {}) {
  const skipped = [];
  const overwritten = [];
  // Locate End Of Central Directory record (scan back over max comment).
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file (no end-of-central-directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  let extracted = 0;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('bad central directory at ' + off);
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('bad local header for ' + name);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);

    const dest = path.resolve(destRoot, name);
    if (!dest.startsWith(path.resolve(destRoot) + path.sep)) {
      throw new Error('zip entry escapes destination: ' + name);
    }
    if (name.endsWith('/')) { fs.mkdirSync(dest, { recursive: true }); continue; }
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) data = zlib.inflateRawSync(comp);
    else throw new Error('unsupported zip method ' + method + ' for ' + name);
    if (crc32(data) !== crc) throw new Error('CRC mismatch for ' + name);
    // v6.0.2 overwrite guard: an overlay must never SILENTLY replace a
    // file an earlier pack already extracted — the v6.0.0 extras
    // overlay overwrote 36 healthy clips-pack WebMs with encodes whose
    // alpha plane was 100% opaque (the black-box bug), and nothing
    // logged a word. Overlays that pass { noOverwrite: true } skip
    // existing files entirely; every overwrite/skip is reported.
    const exists = fs.existsSync(dest) && fs.statSync(dest).size > 0;
    if (exists && opts.noOverwrite) { skipped.push(name); continue; }
    if (exists) overwritten.push(name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    extracted++;
  }
  return { extracted, skipped, overwritten };
}

const baseRes = extractZip(zip, root);
console.log('[fetch-assets] extracted', baseRes.extracted, 'files');

// Optional overlay pack (clips-pack/): smaller, frequently-updated clips
// (the re-matted WebMs) layered over the main pack so a clip refresh does
// not require re-pushing the full ~110MB asset pack.
const clipsDir = path.join(root, 'clips-pack');
if (fs.existsSync(clipsDir)) {
  const cparts = fs.readdirSync(clipsDir).filter((f) => f.includes('.b64')).sort();
  if (cparts.length) {
    const cb64 = cparts.map((f) => fs.readFileSync(path.join(clipsDir, f), 'utf8'))
      .join('\n').split('\n').filter((l) => !l.startsWith('#')).join('')
      .replace(/\s+/g, '');
    const czip = Buffer.from(cb64, 'base64');
    const cn = extractZip(czip, root);
    console.log('[fetch-assets] clips-pack overlay extracted', cn.extracted, 'files');
    if (cn.overwritten.length) {
      console.log('[fetch-assets] clips-pack overlay replaced earlier-pack files:',
        cn.overwritten.join(', '));
    }
  }
}

// v6.0.0 extras overlay (extras-pack/): Release B animation clips
// (outfit dances/idles + boomerangs, signature idle pool, phone segments,
// fourth-wall set, app-peek, slow + turnaround tiers), layered after the
// clips overlay so the frequently-updated base pack stays untouched.
const extrasDir = path.join(root, 'extras-pack');
if (fs.existsSync(extrasDir)) {
  const eparts = fs.readdirSync(extrasDir).filter((f) => f.includes('.b64')).sort();
  if (eparts.length) {
    const eb64 = eparts.map((f) => fs.readFileSync(path.join(extrasDir, f), 'utf8'))
      .join('\n').split('\n').filter((l) => !l.startsWith('#')).join('')
      .replace(/\s+/g, '');
    const ezip = Buffer.from(eb64, 'base64');
    // v6.0.2: extras is the last, most-volatile overlay — it may ADD
    // files but never replace one an earlier pack shipped (see the
    // overwrite guard above). The pack is also built duplicate-free
    // against the earlier packs; any collision is a build error and
    // is logged loudly here, never silently applied.
    const en = extractZip(ezip, root, { noOverwrite: true });
    console.log('[fetch-assets] extras-pack overlay extracted', en.extracted, 'files');
    if (en.skipped.length) {
      console.error('[fetch-assets] WARNING: extras-pack entries SKIPPED because an earlier pack already ships them:',
        en.skipped.join(', '));
    }
  }
}

// v6.1.0 patch overlay (patch-pack/): the newest asset wave (the
// Grok dance/idle batch), layered LAST. Unlike extras it MAY replace
// an earlier pack's file — that is its purpose (shipping a corrected
// encode without rebuilding a 200+ part pack) — and every replacement
// is logged by extractZip's overwritten list below. Built
// duplicate-aware: it only carries files that are new or deliberate
// replacements.
const patchDir = path.join(root, 'patch-pack');
if (fs.existsSync(patchDir)) {
  const pparts = fs.readdirSync(patchDir).filter((f) => f.includes('.b64')).sort();
  if (pparts.length) {
    const pb64 = pparts.map((f) => fs.readFileSync(path.join(patchDir, f), 'utf8'))
      .join('\n').split('\n').filter((l) => !l.startsWith('#')).join('')
      .replace(/\s+/g, '');
    const pzip = Buffer.from(pb64, 'base64');
    const pn = extractZip(pzip, root);
    console.log('[fetch-assets] patch-pack overlay extracted', pn.extracted, 'files');
    if (pn.overwritten.length) {
      console.log('[fetch-assets] patch-pack overlay replaced earlier-pack files:',
        pn.overwritten.join(', '));
    }
  }
}

const missing = required.filter((x) => !fs.existsSync(path.join(assetsDir, x)) ||
  fs.statSync(path.join(assetsDir, x)).size === 0);
if (missing.length) {
  console.error('[fetch-assets] MISSING after decode:', missing.join(', '));
  process.exit(1);
}
console.log('[fetch-assets] assets/ ready, required files verified');
