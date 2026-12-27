'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const W = require('../modules/wardrobe');
const D = require('../modules/dreams');
const T = require('../modules/watch-together');

// Wardrobe: 13 outfits, Goth/Y2K present + new, wear persists
assert.strictEqual(W.OUTFITS.length, 13);
const goth = W.getOutfit('goth-y2k');
assert(goth && goth.isNew && /Lex-inspired/.test(goth.desc) && /purple/.test(goth.palette));
let saved = null;
const res = W.wearOutfit('goth-y2k', { setConfig: (p) => { saved = p; } });
assert(res.ok && saved.desktopOutfit === 'goth-y2k' && res.quip.length > 10);
assert.strictEqual(W.wearOutfit('nope', { setConfig: () => {} }).ok, false);
assert.strictEqual(W.normalizeOutfitId('bogus'), 'signature');
const st = W.wardrobeState(() => ({ desktopOutfit: 'espresso' }), {});
assert.strictEqual(st.current, 'espresso');
// v5.5.10: Wear This swaps the still + idle look; dance gate applies.
assert(/swaps her still/.test(st.artNote));
assert(/NEEDS DANCE/.test(st.artNote));
// Dance gate: with a checker, non-dance outfits are marked + refused.
const stGate = W.wardrobeState(() => ({}), {}, (id) => id === 'signature');
assert.strictEqual(stGate.outfits.find((o) => o.id === 'signature').needsDance, false);
assert.strictEqual(stGate.outfits.find((o) => o.id === 'y2k-baddie').needsDance, true);
const refused = W.wearOutfit('y2k-baddie', { setConfig: () => {}, hasDance: () => false });
assert.strictEqual(refused.ok, false); assert.strictEqual(refused.needsDance, true);
const allowed = W.wearOutfit('y2k-baddie', { setConfig: (p) => { saved = p; }, hasDance: () => true });
assert(allowed.ok && saved.desktopOutfit === 'y2k-baddie');

// Dreams: date-seeded stability, due rules, one-per-date, quip once, cap
const a = D.templateDream('2026-12-27'), b = D.templateDream('2026-12-27');
assert.deepStrictEqual(a, b);
assert.notStrictEqual(D.templateDream('2026-12-28').text, a.text);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreams-'));
const store = D.createDreamStore({ userDataDir: dir });
assert.strictEqual(D.dreamDue(store.load(), new Date(2026, 11, 27, 2, 59)), false);
assert.strictEqual(D.dreamDue(store.load(), new Date(2026, 11, 27, 3, 0)), true);
assert.strictEqual(store.addEntry(a).added, true);
assert.strictEqual(store.addEntry(a).added, false);
assert.strictEqual(D.dreamDue(store.load(), new Date(2026, 11, 27, 9, 0)), false);
assert(store.claimMorningQuip('2026-12-27'));
assert.strictEqual(store.claimMorningQuip('2026-12-27'), null);
assert(fs.existsSync(path.join(dir, 'dreams.json')));

// Watch: title parsing
assert.strictEqual(T.parseYouTubeTitle('(3) lofi beats to relax to - YouTube'), 'lofi beats to relax to');
assert.strictEqual(T.parseYouTubeTitle('Some Video - YouTube - Google Chrome'), 'Some Video');
assert.strictEqual(T.parseYouTubeTitle('YouTube'), 'something on YouTube');
assert.strictEqual(T.parseYouTubeTitle('Notepad'), null);
// Watch: emits only on YouTube + enabled + not typing/dnd; fake timers
let emitted = []; let typing = false; let quiet = false;
let timers = [];
const wt = T.createWatchTogether({
  getConfig: () => ({ watchTogetherEnabled: true, watchTogetherMinSec: 45, watchTogetherMaxSec: 70 }),
  send: (ch, p) => emitted.push([ch, p]),
  isTyping: () => typing, isQuiet: () => quiet, isPaused: () => false,
  random: () => 0, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  clearTimer: () => {},
});
wt.notifyForegroundTitle('Excel - budget.xlsx'); assert.strictEqual(wt.tick().skipped, 'not-youtube');
wt.notifyForegroundTitle('cute cat compilation - YouTube');
typing = true; assert.strictEqual(wt.tick().skipped, 'typing');
typing = false; quiet = true; assert.strictEqual(wt.tick().skipped, 'dnd');
quiet = false;
const r = wt.tick(); assert(r.delivered && emitted.length === 1 && emitted[0][0] === 'mocha:watch');
assert(emitted[0][1].title === 'cute cat compilation' && emitted[0][1].text.length > 5);
assert(timers.length >= 1 && timers[timers.length - 1].ms === 45000); // rng=0 -> min cadence
console.log('ALL IDEAS-W TESTS PASS');
