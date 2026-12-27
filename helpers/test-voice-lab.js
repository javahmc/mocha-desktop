'use strict';
/* Headless tests for modules/voice-lab.js — no Electron, no GPU.
 * Run: node helpers/test-voice-lab.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createVoiceLab, _test } = require('../modules/voice-lab');

let passed = 0;
function ok(cond, label) {
  assert(cond, label);
  passed++;
  console.log('  ok -', label);
}

function fakeWav(seconds) {
  const rate = 22050;
  const n = Math.floor(rate * seconds);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34); buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  return buf;
}

async function main() {
  console.log('pure helpers');
  ok(_test.speakable('Heyyy ✨ Coffee!') === 'Heyyy Coffee!', 'speakable strips emoji');
  ok(_test.isSafeProfileId('mocha-abc123'), 'safe profile id');
  ok(!_test.isSafeProfileId('../etc'), 'path traversal id rejected');
  ok(!_test.isSafeProfileId(''), 'empty id rejected');
  ok(_test.slugifyProfileId('Mocha (Homegirl!)', 12345).startsWith('mocha-homegirl-'),
    'slugify name');
  ok(_test.cacheKeyFor('p1', 'h1', 'hello') === _test.cacheKeyFor('p1', 'h1', 'hello'),
    'cache key stable');
  ok(_test.cacheKeyFor('p1', 'h1', 'hello') !== _test.cacheKeyFor('p1', 'h2', 'hello'),
    'cache key changes with reference');
  const prog = _test.parseSetupLine('MOCHA_PROGRESS|42|Installing PyTorch…');
  ok(prog && prog.pct === 42 && /PyTorch/.test(prog.label), 'setup progress parse');
  ok(_test.parseSetupLine('random pip noise') === null, 'setup noise ignored');

  console.log('intake validation');
  const base = { name: 'Mocha', consentConfirmed: true,
    referenceSeconds: 90, wavBase64: 'AAAA' };
  ok(_test.validateProfileIntake(base).ok, 'valid intake passes');
  ok(!_test.validateProfileIntake({ ...base, consentConfirmed: false }).ok,
    'no consent = no profile');
  ok(!_test.validateProfileIntake({ ...base, referenceSeconds: 12 }).ok,
    'too-short reference rejected');
  ok(!_test.validateProfileIntake({ ...base, referenceSeconds: 900 }).ok,
    'too-long reference rejected');
  ok(!_test.validateProfileIntake({ ...base, name: '  ' }).ok,
    'nameless profile rejected');

  console.log('profiles + consent + delete (temp userData)');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-voicelab-'));
  let config = { voiceLabEnabled: true, voiceLabActiveProfileId: '' };
  const sent = [];
  const lab = createVoiceLab({
    userDataDir: tmp,
    getConfig: () => config,
    setConfig: (patch) => { config = { ...config, ...patch }; },
    send: (ch, p) => sent.push([ch, p]),
    platform: 'win32',
    helpersDir: path.join(__dirname),
  });

  const wav90 = fakeWav(90).toString('base64');
  let res = lab.createProfile({ name: 'No Consent', consentConfirmed: false,
    referenceSeconds: 90, wavBase64: wav90 });
  ok(!res.ok && /[Cc]onsent/.test(res.error), 'create without consent refused');

  res = lab.createProfile({ name: 'Homegirl Mocha', consentConfirmed: true,
    consentNote: 'Friend said yes 2026-12-26, personal use',
    source: 'recorded', referenceSeconds: 90, wavBase64: wav90,
    takes: [{ wavBase64: fakeWav(5).toString('base64') }] });
  ok(res.ok && res.profile.id, 'profile created');
  const id = res.profile.id;
  const profJson = JSON.parse(fs.readFileSync(
    path.join(tmp, 'voice-lab', 'profiles', id, 'profile.json'), 'utf8'));
  ok(profJson.consent.confirmed === true
    && /Friend said yes/.test(profJson.consent.note),
    'consent + note stored with profile');
  ok(fs.existsSync(path.join(tmp, 'voice-lab', 'profiles', id, 'samples', 'take-01.wav')),
    'original take kept with profile');

  res = lab.setActiveProfile(id);
  ok(res.ok && config.voiceLabActiveProfileId === id, 'profile activated');
  ok(lab.status().activeProfileName === 'Homegirl Mocha', 'status shows active voice');
  ok(lab.status().ready === false, 'not ready until XTTS installed (honest)');

  // Tampered profile without consent can never activate or speak.
  const tamperDir = path.join(tmp, 'voice-lab', 'profiles', 'tampered-1');
  fs.mkdirSync(tamperDir, { recursive: true });
  fs.writeFileSync(path.join(tamperDir, 'reference.wav'), fakeWav(60));
  fs.writeFileSync(path.join(tamperDir, 'profile.json'), JSON.stringify({
    id: 'tampered-1', name: 'Tampered', referenceSeconds: 60,
    referenceHash: 'x', createdAt: Date.now(),
  }));
  ok(!lab.setActiveProfile('tampered-1').ok, 'no-consent profile cannot activate');
  config.voiceLabActiveProfileId = 'tampered-1';
  ok(lab.activeProfile() === null, 'hand-edited config cannot force no-consent voice');
  config.voiceLabActiveProfileId = id;

  console.log('synthesize fallbacks');
  res = await lab.synthesize('Morning, Coffee!', { waitMs: 10 });
  ok(!res.ok && res.engine === 'xtts-not-setup',
    'no XTTS yet -> honest not-setup (Piper covers)');

  console.log('worker protocol + cache (fake python)');
  // Fake an installed XTTS env + a fake worker process speaking JSON-lines.
  const xttsDir = path.join(tmp, 'models', 'xtts');
  fs.mkdirSync(path.join(xttsDir, 'python'), { recursive: true });
  fs.writeFileSync(path.join(xttsDir, 'python', 'python.exe'), 'x'.repeat(20000));
  fs.writeFileSync(path.join(xttsDir, 'installed.json'), JSON.stringify({fake:'x'.repeat(50)}));
  let workerCalls = 0;
  const fakeSpawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = {
      write(line) {
        const req = JSON.parse(line);
        workerCalls++;
        fs.writeFileSync(req.outPath, fakeWav(2));
        setImmediate(() => proc.stdout.emit('data',
          Buffer.from(JSON.stringify(
            { type: 'result', id: req.id, ok: true }) + '\n')));
      },
      end() {},
    };
    proc.kill = () => {};
    setImmediate(() => proc.stdout.emit('data', Buffer.from(
      JSON.stringify({ type: 'ready', device: 'cuda' }) + '\n')));
    return proc;
  };
  const lab2 = createVoiceLab({
    userDataDir: tmp,
    getConfig: () => config,
    setConfig: (patch) => { config = { ...config, ...patch }; },
    send: () => {},
    platform: 'win32',
    helpersDir: path.join(__dirname),
    spawnImpl: fakeSpawn,
  });
  ok(lab2.status().ready === true, 'ready with XTTS + consented active profile');
  res = await lab2.synthesize('Morning, Coffee!', { waitMs: 5000 });
  ok(res.ok && res.engine === 'xtts' && !res.cached && workerCalls === 1,
    'first line generated via worker');
  res = await lab2.synthesize('Morning, Coffee!', { waitMs: 5000 });
  ok(res.ok && res.cached && workerCalls === 1,
    'repeat line is instant cache hit');
  res = await lab2.synthesize('A brand new line nobody cached.', { waitMs: 0 });
  ok(!res.ok && res.pending, 'waitMs=0 returns pending (Piper covers now)');
  await new Promise((r) => setTimeout(r, 50));
  res = await lab2.synthesize('A brand new line nobody cached.', { waitMs: 5000 });
  ok(res.ok && res.cached, 'background generation cached the line');

  const pre = await lab2.pregenerate(
    ['Line one.', 'Line two.', 'Line one.'], id);
  ok(pre.ok && pre.done === 2 && pre.total === 2,
    'pregenerate dedupes and caches the bank');

  console.log('setup bootstrap watchdog (v5.5.11)');
  ok(_test.BOOTSTRAP_MAX_PCT === 8 && _test.BOOTSTRAP_STALL_MS === 120000,
    'watchdog constants: bootstrap pct <= 8, 120s stall');
  {
    // A setup process that reports 8% then goes silent forever (the live
    // bug: pip already installed, UI parked at "Bootstrapping pip… 8%").
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-voicelab-stall-'));
    let killed = false;
    const stallSpawn = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => { killed = true; };
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from(
          'MOCHA_PROGRESS|8|Bootstrapping pip…\r\nsome pip noise line\r\n'));
      });
      return proc; // never emits 'close'
    };
    const lab3 = createVoiceLab({
      userDataDir: tmp2,
      getConfig: () => ({}),
      setConfig: () => {},
      send: () => {},
      spawnImpl: stallSpawn,
      platform: 'win32',
      helpersDir: path.join(__dirname),
    });
    const keepAlive = setInterval(() => {}, 100); // watchdog is unref'd
    const sres = await lab3.setup({ stallMs: 250 });
    clearInterval(keepAlive);
    ok(sres.ok === false && sres.stalled === true,
      'silent bootstrap is killed and reported as stalled');
    ok(killed, 'watchdog killed the hung setup process');
    const logTxt = fs.readFileSync(
      path.join(tmp2, 'voice-lab', 'setup-xtts.log'), 'utf8');
    ok(/Bootstrapping pip/.test(logTxt) && /some pip noise line/.test(logTxt),
      'ALL setup subprocess output landed in setup-xtts.log');
    lab3.dispose();
    fs.rmSync(tmp2, { recursive: true, force: true });
  }

  console.log('delete removes everything');
  res = lab2.deleteProfile(id);
  ok(res.ok && !fs.existsSync(path.join(tmp, 'voice-lab', 'profiles', id)),
    'profile folder (samples + cache) deleted');
  ok(config.voiceLabActiveProfileId === '', 'active profile cleared on delete');
  ok(!lab2.deleteProfile('../outside').ok, 'delete traversal refused');

  lab.dispose(); lab2.dispose();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nAll ${passed} voice-lab tests passed.`);
}

main().catch((err) => { console.error(err); process.exit(1); });
