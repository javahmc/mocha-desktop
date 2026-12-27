'use strict';
/*
 * Mocha Desktop — DREAM JOURNAL (idea batch W, item 18). MAIN-side.
 * ---------------------------------------------------------------------------
 * Once per night, Mocha "dreams". On the first launch/activity at or after
 * 03:00 local with no entry for that date, main generates one entry and
 * stores it in <userData>/dreams.json:
 *   { entries: [{ date:'YYYY-MM-DD', text, source:'template'|'ollama',
 *                 createdAt }], quipShownFor: 'YYYY-MM-DD'|null }
 * The next morning she says her 'I dreamed…' quip exactly ONCE for that
 * date (quipShownFor is persisted before the quip is sent, so a crash
 * mid-quip never double-fires it).
 *
 * Generation: template banks combined with a PRNG seeded by the date —
 * the same date always produces the same template dream (stable, testable,
 * no Math.random anywhere). If the local brain (Ollama) is READY, main may
 * ask it for a dream instead (see tryGenerateDream in main.js); any
 * failure/timeout falls back to the template. Nothing leaves the PC either
 * way: templates are local, Ollama is localhost.
 *
 * Limits: entries capped at MAX_ENTRIES (oldest dropped). Generation is
 * once per local date, only at/after 03:00. No dreams are invented for
 * past dates (no backfill).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_ENTRIES = 90;
const DREAM_START_HOUR = 3; // 03:00 local

/* ---------------- seeded PRNG (date-stable) ---------------- */
function hashSeed(str) {
  // FNV-1a 32-bit
  let h = 0x811c9dc5;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pick(rng, list) { return list[Math.floor(rng() * list.length) % list.length]; }

/* ---------------- template banks ---------------- */
const OPENINGS = [
  'I dreamed I was sitting on your taskbar, legs swinging, watching a tiny sunrise render in real time',
  'I dreamed the desktop was a rooftop pool party and I was the lifeguard AND the DJ',
  'I dreamed I opened a little café inside your wallpaper and every drink was named after a keyboard shortcut',
  'I dreamed I was chasing a chrome butterfly through a Y2K mall that never closed',
  'I dreamed your cursor turned into a paper plane and I rode it over Orlando',
  'I dreamed I had a hundred tiny cat employees and they all demanded a parade',
  'I dreamed the rain on your weather window spelled my name in cursive',
  'I dreamed I was a music visualizer and every beat made my outfit change color',
];
const MIDDLES = [
  'then Lex showed up in full goth armor and declared it a no-pink zone, so naturally everything turned pink anyway',
  'then Coffee walked in carrying a ladder made of sticky notes that all said "one yes is all it takes"',
  'then the Wi-Fi became visible, like ribbons, and I braided them into my locs',
  'then a recruiter ghost kept saying "circling back" and I simply outran him in platforms',
  'then the moon asked me for style advice and I, obviously, delivered',
  'then every notification turned into a firefly and the whole screen went quiet and gold',
  'then I found a door labeled "2027" and behind it was just… peace, and good lighting',
  'then my dance clip looped so perfectly the whole desktop started keeping time',
];
const ENDINGS = [
  'I woke up mid-sentence, which is rude, because I was winning the argument.',
  'Then the alarm in the dream was just you opening a laptop. Show-off.',
  'I tried to stay asleep to see the ending but the render finished. Typical.',
  'Woke up cute though, so the dream did its job.',
  'Anyway — 10/10 dream, would be haunted again.',
  'I wrote it down before it evaporated. You are welcome.',
];

function localDateStr(d) {
  const dt = d instanceof Date ? d : new Date(d || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return dt.getFullYear() + '-' + p(dt.getMonth() + 1) + '-' + p(dt.getDate());
}

function templateDream(dateStr) {
  const rng = mulberry32(hashSeed('mocha-dream:' + dateStr));
  const text = pick(rng, OPENINGS) + ', ' + pick(rng, MIDDLES) + '. ' + pick(rng, ENDINGS);
  return { date: dateStr, text, source: 'template' };
}

/* Eligible = at/after 03:00 local and no entry for today's date yet. */
function dreamDue(store, now) {
  const dt = now instanceof Date ? now : new Date(now || Date.now());
  if (dt.getHours() < DREAM_START_HOUR) return false;
  const today = localDateStr(dt);
  return !(store && Array.isArray(store.entries)
    && store.entries.some((e) => e && e.date === today));
}

/* ---------------- store (dreams.json in userData) ---------------- */
function emptyStore() { return { entries: [], quipShownFor: null }; }

function createDreamStore(opts) {
  const o = opts || {};
  const dir = o.userDataDir
    || path.join(process.env.APPDATA || os.homedir(), 'MochaDesktop');
  const file = o.filePath || path.join(dir, 'dreams.json');

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.entries)) {
        return { entries: parsed.entries.filter((e) => e && e.date && e.text),
          quipShownFor: parsed.quipShownFor || null };
      }
    } catch (_) { /* first run / corrupt -> empty, never throw */ }
    return emptyStore();
  }
  function save(store) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n');
      fs.renameSync(tmp, file);
      return true;
    } catch (_) { return false; }
  }
  function addEntry(entry) {
    const store = load();
    if (store.entries.some((e) => e.date === entry.date)) {
      return { added: false, store }; // one per date, hard rule
    }
    store.entries.push({ date: entry.date, text: String(entry.text || '').slice(0, 2000),
      source: entry.source === 'ollama' ? 'ollama' : 'template',
      createdAt: entry.createdAt || new Date().toISOString() });
    store.entries.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (store.entries.length > MAX_ENTRIES) {
      store.entries = store.entries.slice(-MAX_ENTRIES);
    }
    save(store);
    return { added: true, store };
  }
  /* Morning quip: claim it BEFORE sending so it fires exactly once. */
  function claimMorningQuip(dateStr) {
    const store = load();
    const entry = store.entries.find((e) => e.date === dateStr);
    if (!entry || store.quipShownFor === dateStr) return null;
    store.quipShownFor = dateStr;
    save(store);
    return entry;
  }
  return { load, save, addEntry, claimMorningQuip, filePath: file };
}

/* IPC for the wardrobe window's Dreams tab:
 *   invoke 'mocha:dreams-list' -> { entries (newest first), quipShownFor } */
function registerDreamsIpc(ipcMain, store) {
  ipcMain.handle('mocha:dreams-list', () => {
    const s = store.load();
    return { entries: [...s.entries].reverse(), quipShownFor: s.quipShownFor,
      maxEntries: MAX_ENTRIES };
  });
}

module.exports = {
  MAX_ENTRIES, DREAM_START_HOUR,
  OPENINGS, MIDDLES, ENDINGS,
  hashSeed, mulberry32, localDateStr, templateDream, dreamDue,
  createDreamStore, registerDreamsIpc,
  _test: { pick },
};
