'use strict';
/* Fullscreen experience exclusivity — BEHAVIORAL checks (6.4.1
 * Defect 5). Executes modules/fullscreen-experiences.js, the exact
 * decision module main.js consults for openAmbient / openAquarium /
 * enterSuperIdleAmbient and the AFK super-idle wiring.
 * Run: node helpers/test-experience-exclusivity.js */
const path = require('path');
const X = require(path.join(__dirname, '..', 'modules', 'fullscreen-experiences.js'));

let failures = 0;
function ok(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}
const NONE = { ambient: false, aquarium: false };
const AMB = { ambient: true, aquarium: false };
const AQ = { ambient: false, aquarium: true };

/* --- automated openers stand down (the Defect 5 rule) --- */
ok('auto-open allowed when nothing is open', X.autoOpenBlocked(NONE) === false);
ok('auto-open blocked when ambient is open', X.autoOpenBlocked(AMB) === true);
ok('auto-open blocked when the AQUARIUM is open (the 6.4.0 bug: it was not)',
  X.autoOpenBlocked(AQ) === true);
ok('auto-open blocked when both somehow open', X.autoOpenBlocked({ ambient: true, aquarium: true }) === true);
ok('auto-open tolerates a missing snapshot', X.autoOpenBlocked(null) === false
  && X.autoOpenBlocked(undefined) === false);

/* --- explicit opens replace, never stack --- */
{
  const p = X.planOpen('ambient', AQ);
  ok('opening ambient over the aquarium closes the aquarium', p.close === 'aquarium' && p.alreadyOpen === false);
}
{
  const p = X.planOpen('aquarium', AMB);
  ok('opening the aquarium over ambient closes ambient', p.close === 'ambient' && p.alreadyOpen === false);
}
{
  const p = X.planOpen('ambient', NONE);
  ok('opening ambient with nothing open closes nothing', p.close === null && p.alreadyOpen === false);
}
{
  const p = X.planOpen('aquarium', NONE);
  ok('opening the aquarium with nothing open closes nothing', p.close === null && p.alreadyOpen === false);
}
{
  const p = X.planOpen('ambient', AMB);
  ok('re-opening ambient reports alreadyOpen and closes nothing', p.alreadyOpen === true && p.close === null);
}
{
  const p = X.planOpen('aquarium', AQ);
  ok('re-opening the aquarium reports alreadyOpen and closes nothing', p.alreadyOpen === true && p.close === null);
}
ok('experiences are exactly ambient + aquarium',
  JSON.stringify(X.EXPERIENCES) === JSON.stringify(['ambient', 'aquarium']));
ok('otherExperience is symmetric',
  X.otherExperience('ambient') === 'aquarium' && X.otherExperience('aquarium') === 'ambient');

/* --- the reported incident, replayed as decisions ---
 * Coffee is in the Aquarium; the system goes idle; the AFK path
 * asks to open the sleep scenes. In 6.4.0 the answer was yes
 * (ambient-only check). Now the decision layer says no at every
 * step of the chain. */
{
  const open = { ambient: false, aquarium: true }; // Coffee is in the Aquarium
  ok('incident replay: AFK wiring reports an experience open', X.autoOpenBlocked(open) === true);
  ok('incident replay: super-idle funnel declines', X.autoOpenBlocked(open) === true);
  // ...and if Coffee himself hits Ctrl+Shift+A, the explicit path
  // still replaces the aquarium — the user outranks the automation.
  ok('incident replay: explicit user open still replaces', X.planOpen('ambient', open).close === 'aquarium');
}

console.log(failures === 0 ? 'experience-exclusivity: all pass' : `experience-exclusivity: ${failures} FAILURES`);
process.exit(failures ? 1 : 0);
