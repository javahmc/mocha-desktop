'use strict';
/*
 * Fullscreen experience exclusivity — pure decision logic for the
 * two fullscreen surfaces (Ambient scenes / Aquarium), extracted
 * from main.js so helpers/test-experience-exclusivity.js executes
 * the exact decisions the window code acts on.
 *
 * Rules:
 *  - Exactly one experience is open at a time. An explicit opener
 *    (tray, Ctrl+Shift+A) REPLACES the other: planOpen() names the
 *    one to close.
 *  - AUTOMATED openers (AFK super-idle, music super-idle) must
 *    stand down when EITHER experience is already open:
 *    autoOpenBlocked(). The Aquarium IS an AFK surface — a user
 *    watching it is already at the AFK destination, so an idle
 *    trigger must never replace it with the sleep scenes (6.4.1
 *    Defect 5: the AFK module asked "is ambient open?", main
 *    answered for the ambient window only, and the sleep scenes
 *    took over the aquarium).
 *
 * `open` is a plain snapshot: { ambient: bool, aquarium: bool }.
 */
const EXPERIENCES = ['ambient', 'aquarium'];

function otherExperience(kind) {
  return kind === 'ambient' ? 'aquarium' : 'ambient';
}

/* Plan an explicit open: which experience to close first (the
 * other one, if open) and whether the requested one is already up. */
function planOpen(requested, open) {
  const other = otherExperience(requested);
  return {
    open: requested,
    close: open && open[other] ? other : null,
    alreadyOpen: !!(open && open[requested]),
  };
}

/* Automated openers (super-idle of either flavour) are blocked
 * when any fullscreen experience is already open. */
function autoOpenBlocked(open) {
  return !!(open && (open.ambient || open.aquarium));
}

module.exports = { EXPERIENCES, otherExperience, planOpen, autoOpenBlocked };
