'use strict';
/* Coffee preference: fewer fits, fully fleshed-out animations.
 * Keep this lineup tight; complete animation sets per look beat new outfits.
 
 * Mocha Desktop — WARDROBE (idea batch W, item 7). MAIN-side data + IPC.
 * ---------------------------------------------------------------------------
 * Every outfit is UNLOCKED from the start — no drops, no unlock grind,
 * no FOMO mechanics. Coffee picks one, it persists as config.desktopOutfit,
 * and Mocha drops a quip.
 *
 * v5.5.10 behavior (Coffee's rules):
 *  - Wear This DOES something: main swaps the pet's still (and her idle
 *    presentation, which is the still in full-body mode) to the outfit's
 *    art immediately via the onWear hook. Animated state clips stay
 *    Signature until a matching Studio render is assigned.
 *  - An outfit only counts as wearable with a DANCE clip attached —
 *    dance is the core feature; a fit without a dance is incomplete.
 *    Outfits without one are marked needsDance ("Needs dance render")
 *    and Wear This refuses them until a dance exists (built-in for
 *    Signature; an outfit dance render or Studio assignment dance@<id>
 *    for the rest). Main injects the hasDance check.
 *
 * No electron require — ipcMain/getConfig/setConfig/send injected, so the
 * catalog + wear logic are unit-testable headlessly.
 */

/* Catalog order is the display order. `swatches` are CSS colors for the
 * wardrobe window chips (renderer never loads remote art for outfits).
 * `quip` is what she says when Coffee puts it on. */
const OUTFITS = [
  { id: 'signature', name: 'Signature', isNew: false,
    desc: 'The established Mocha: pink Y2K, silver hoops + layered jewelry, long locs, platforms.',
    palette: 'pink · lavender · silver/chrome · warm brown',
    swatches: ['#ff8fc7', '#c9b8ff', '#c0c0c8', '#8a5a3b'],
    tags: ['default', 'everyday'],
    quip: 'Signature Mocha. The original, the blueprint, the moment ☕️' },
  { id: 'pink-satin', name: 'Pink Satin', isNew: false,
    desc: 'Glossy pink satin slip energy, soft glam, glossy lips, delicate silver.',
    palette: 'pink satin · cream · silver',
    swatches: ['#ffb9d9', '#fff1e6', '#c0c0c8'],
    tags: ['glam', 'evening'],
    quip: 'Pink satin?? Okayyy, expensive taste. I look like dessert and I know it.' },
  { id: 'y2k-baddie', name: 'Y2K Baddie', isNew: false,
    desc: 'High-waisted straps over flared pants, crop top, star/headphone accents, belly chain.',
    palette: 'pink · black · silver/chrome · baby blue',
    swatches: ['#ff5fa2', '#1c1c22', '#c0c0c8', '#a8d8ff'],
    tags: ['y2k', 'going-out'],
    quip: 'Y2K baddie ACTIVATED. The pants are baggy, the aura is baggier.' },
  { id: 'lavender-mini', name: 'Lavender Mini', isNew: false,
    desc: 'Lavender mini + baby tee, butterfly accents, silver layered jewelry.',
    palette: 'lavender · white · silver',
    swatches: ['#c9b8ff', '#ffffff', '#c0c0c8'],
    tags: ['cute', 'daytime'],
    quip: 'Lavender mini era. Soft launch of a problem you cannot solve.' },
  { id: 'baby-blue-chrome', name: 'Baby Blue Chrome', isNew: false,
    desc: 'Baby blue fit with chrome/silver hardware, futuristic Y2K shine.',
    palette: 'baby blue · chrome · white',
    swatches: ['#a8d8ff', '#d7dde8', '#ffffff'],
    tags: ['y2k', 'chrome'],
    quip: 'Baby blue chrome — I look like a limited edition. Because I am.' },
  { id: 'espresso', name: 'Espresso', isNew: false,
    desc: 'Rich espresso/caramel/latte tones — the coffee palette, worn.',
    palette: 'espresso · caramel · latte cream',
    swatches: ['#3b2417', '#b07a45', '#efe0cd'],
    tags: ['warm', 'evening'],
    quip: 'Espresso fit. Warm, rich, a little bitter — just like the brand.' },
  { id: 'cozy-morning', name: 'Cozy Morning', isNew: false,
    desc: 'Oversized cozy layers, latte cream tones, no effort and all intention.',
    palette: 'latte cream · caramel · soft pink',
    swatches: ['#efe0cd', '#b07a45', '#ffd7ea'],
    tags: ['cozy', 'morning', 'home'],
    quip: 'Cozy morning mode. Cute but make it a blanket fort with lip gloss.' },
  { id: 'rainy-day', name: 'Rainy Day', isNew: false,
    desc: 'Layers for grey skies: hood up, boots on, heart drawn in the fog.',
    palette: 'slate · lavender · silver',
    swatches: ['#7d8aa0', '#c9b8ff', '#c0c0c8'],
    tags: ['weather', 'rain'],
    quip: 'Rainy day fit. If it pours, I am drawing a heart on your window, obviously.' },
  { id: 'cold-day', name: 'Cold Day', isNew: false,
    desc: 'Bundled properly: chunky layers, warm browns, platforms retired for boots.',
    palette: 'warm brown · cream · black',
    swatches: ['#8a5a3b', '#fff1e6', '#1c1c22'],
    tags: ['weather', 'cold', 'layers'],
    quip: 'Cold day armor on. Florida could never, but I am prepared anyway.' },
  { id: 'hot-day', name: 'Hot Day', isNew: false,
    desc: 'Minimal layers, bright Y2K, made for Orlando heat.',
    palette: 'white · pink · baby blue',
    swatches: ['#ffffff', '#ff8fc7', '#a8d8ff'],
    tags: ['weather', 'hot', 'summer'],
    quip: 'Hot day fit — Orlando approved. The sun works for ME now.' },
  { id: 'sleep-set', name: 'Sleep Set', isNew: false,
    desc: 'Matching sleep set, bonnet-adjacent energy, ambient-mode ready.',
    palette: 'soft pink · cream · lavender',
    swatches: ['#ffd7ea', '#fff1e6', '#c9b8ff'],
    tags: ['sleep', 'night', 'cozy'],
    quip: 'Sleep set on. Ambient mode me is about to be UNBEARABLY cute.' },
  { id: 'pool-swim', name: 'Pool Swim', isNew: false,
    desc: 'Y2K swim: high-waisted straps, star accents, poolside platforms energy.',
    palette: 'pink · baby blue · white',
    swatches: ['#ff8fc7', '#a8d8ff', '#ffffff'],
    tags: ['summer', 'pool'],
    quip: 'Pool swim fit?? Cannonball era. The locs are staying dry though, be serious.' },
  { id: 'goth-y2k', name: 'Goth/Y2K', isNew: true,
    desc: 'FIRST new outfit — Lex-inspired: black + silver chrome, purple accents, '
      + 'chrome heart details, heavy lashes, goth-duck approved.',
    palette: 'black · silver chrome · purple',
    swatches: ['#14141c', '#c0c0c8', '#8b5cf6'],
    tags: ['new', 'goth', 'y2k', 'lex-inspired'],
    quip: 'Goth/Y2K?? Lex is about to lose her mind. Black, chrome, purple — less is more but make it lethal.' },
];

const OUTFIT_BY_ID = new Map(OUTFITS.map((o) => [o.id, o]));
const DEFAULT_OUTFIT_ID = 'signature';

function getOutfit(id) {
  return OUTFIT_BY_ID.get(String(id || '')) || null;
}
function normalizeOutfitId(id) {
  return getOutfit(id) ? String(id) : DEFAULT_OUTFIT_ID;
}

/* Wear an outfit: validates, persists via injected setConfig
 * (config.desktopOutfit), returns { ok, outfit, quip }. The quip is sent
 * by the caller/main so DND gating in main's send() still applies. */
function outfitNeedsDance(outfit, hasDance) {
  if (typeof hasDance !== 'function') return false; // no checker injected: don't gate
  try { return !hasDance(outfit.id); } catch (_) { return false; }
}

function wearOutfit(id, deps) {
  const d = deps || {};
  const outfit = getOutfit(id);
  if (!outfit) return { ok: false, error: 'Unknown outfit: ' + String(id || '') };
  if (outfitNeedsDance(outfit, d.hasDance)) {
    return { ok: false, needsDance: true,
      error: outfit.name + ' needs a dance render first — a fit without a dance is incomplete. '
        + 'Queue one in the Animation Studio, then wear it.' };
  }
  if (typeof d.setConfig === 'function') d.setConfig({ desktopOutfit: outfit.id });
  return { ok: true, outfit, quip: outfit.quip };
}

function wardrobeState(getConfig, assignments, hasDance) {
  const cfg = (typeof getConfig === 'function' ? getConfig() : {}) || {};
  return {
    current: normalizeOutfitId(cfg.desktopOutfit),
    outfits: OUTFITS.map((o) => ({ ...o, needsDance: outfitNeedsDance(o, hasDance) })),
    allUnlocked: true,
    // Honest behavior note, rendered verbatim-ish in the UI.
    artNote: 'Wear This swaps her still + idle look to the outfit right away. '
      + 'A fit only counts with a dance clip attached — outfits marked '
      + 'NEEDS DANCE are waiting on a dance render (Animation Studio) and '
      + 'can\'t be worn yet. Animated state clips stay Signature until a '
      + 'matching Studio render is assigned.',
    studioAssignments: assignments || {},
  };
}

/* IPC:
 *   invoke 'mocha:wardrobe-state'  -> wardrobeState(...)
 *   invoke 'mocha:wardrobe-wear'   { id } -> { ok, outfit, quip } (+ quip
 *          emitted to the pet via hooks.say, which is main's gated send)
 *   invoke 'mocha:wardrobe-open'   -> opens the wardrobe window (hook) */
function registerWardrobeIpc(ipcMain, deps) {
  const d = deps || {};
  ipcMain.handle('mocha:wardrobe-state', () =>
    wardrobeState(d.getConfig, typeof d.getAssignments === 'function'
      ? d.getAssignments() : {}, d.hasDance));
  ipcMain.handle('mocha:wardrobe-wear', (_e, payload) => {
    const res = wearOutfit(payload && payload.id,
      { setConfig: d.setConfig, hasDance: d.hasDance });
    // v6.0.2: a refusal must be UNMISSABLE — the wardrobe window's
    // status line is easy to overlook, so the pet announces it in her
    // bubble too. (Success already announces via the outfit quip.)
    if (!res.ok && typeof d.say === 'function') {
      try { d.say('🚫 ' + res.error); } catch (_) {}
    }
    if (res.ok && typeof d.say === 'function') d.say(res.quip);
    if (res.ok && typeof d.onWear === 'function') d.onWear(res.outfit);
    return res.ok
      ? { ok: true, outfit: res.outfit, quip: res.quip,
          current: res.outfit.id }
      : { ok: false, error: res.error, needsDance: !!res.needsDance };
  });
  ipcMain.handle('mocha:wardrobe-open', () => {
    if (typeof d.openWindow === 'function') d.openWindow();
    return { ok: true };
  });
}

module.exports = {
  OUTFITS, DEFAULT_OUTFIT_ID,
  getOutfit, normalizeOutfitId, wearOutfit, wardrobeState, outfitNeedsDance,
  registerWardrobeIpc,
};
