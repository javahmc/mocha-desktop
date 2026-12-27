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

  console.log('readiness probe + legacy adoption (v5.5.11)');
  {
    // Coffee's live case: TTS + torch installed BY HAND, no installed.json
    // marker. The import probe must detect readiness, heal the marker,
    // and setup() must short-circuit without running the installer.
    const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-voicelab-probe-'));
    const xtts3 = path.join(tmp3, 'models', 'xtts');
    fs.mkdirSync(path.join(xtts3, 'python'), { recursive: true });
    fs.writeFileSync(path.join(xtts3, 'python', 'python.exe'), 'x'.repeat(20000));
    const spawnCalls = [];
    const probeSpawn = (cmd, args) => {
      spawnCalls.push([cmd, args]);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = { write() {} };
      proc.kill = () => {};
      setImmediate(() => {
        if (String(args && args[0]) === '-c') {
          proc.stdout.emit('data', Buffer.from('mocha-xtts-ok\r\n'));
          proc.emit('close', 0);
        } else { proc.emit('close', 0); }
      });
      return proc;
    };
    const lab4 = createVoiceLab({
      userDataDir: tmp3, getConfig: () => ({}), setConfig: () => {},
      send: () => {}, spawnImpl: probeSpawn, platform: 'win32',
      helpersDir: path.join(__dirname),
    });
    ok(lab4.status().xttsInstalled === false, 'no marker -> not installed yet');
    const probed = await lab4.probeXtts();
    ok(probed === true && lab4.effectiveInstalled() === true,
      'import probe detects the manual install');
    const st4 = lab4.status();
    ok(/mocha-xtts-ok/.test(st4.xttsProbeStdout || ''),
      'probe stdout is exposed in status (Engine card shows it)');
    ok(st4.xttsProbeAt > 0 && st4.xttsProbeError === undefined,
      'probe timestamp recorded, no error on pass');
    ok(/probe: OK/.test(lab4.setupLogTail(40)),
      'probe result written to setup-xtts.log');
    ok(fs.existsSync(path.join(xtts3, 'installed.json')),
      'probe self-heals the installed.json marker');
    ok(lab4.status().xttsInstalled === true, 'status reports installed after probe');
    fs.unlinkSync(path.join(xtts3, 'installed.json')); // force the probe branch
    const sres2 = await lab4.setup({});
    ok(sres2.ok && sres2.alreadyReady && sres2.detected === true,
      'setup short-circuits via probe when imports already work');
    ok(!spawnCalls.some(([c]) => String(c).includes('powershell')),
      'installer script never ran');
    lab4.dispose();
    fs.rmSync(tmp3, { recursive: true, force: true });
  }
  {
    // Probe negative: imports fail -> setup falls through to the script.
    const tmp4 = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-voicelab-probe-neg-'));
    const xtts4 = path.join(tmp4, 'models', 'xtts');
    fs.mkdirSync(path.join(xtts4, 'python'), { recursive: true });
    fs.writeFileSync(path.join(xtts4, 'python', 'python.exe'), 'x'.repeat(20000));
    const calls4 = [];
    const negSpawn = (cmd, args) => {
      calls4.push(cmd);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = { write() {} };
      proc.kill = () => {};
      setImmediate(() => {
        if (String(args && args[0]) === '-c') proc.emit('close', 1);
        else proc.emit('close', 0);
      });
      return proc;
    };
    const lab5 = createVoiceLab({
      userDataDir: tmp4, getConfig: () => ({}), setConfig: () => {},
      send: () => {}, spawnImpl: negSpawn, platform: 'win32',
      helpersDir: path.join(__dirname),
    });
    const sres3 = await lab5.setup({});
    ok(calls4.some((c) => String(c).includes('powershell')),
      'failed probe -> installer script runs');
    ok(sres3.ok === false, 'script "success" without imports still not ready');
    const st5 = lab5.status();
    ok(/exit 1/.test(st5.xttsProbeError || ''),
      'probe failure reason exposed in status (UI shows the real error)');
    ok(/probe: FAILED/.test(lab5.setupLogTail(40)),
      'probe failure written to setup-xtts.log');
    lab5.dispose();
    fs.rmSync(tmp4, { recursive: true, force: true });
  }
  {
    // Legacy userData adoption: profile created under mocha-desktop must
    // appear (copied) when the app runs as MochaDesktop, and the config's
    // active id must resolve to it.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-voicelab-adopt-'));
    const primary = path.join(base, 'MochaDesktop');
    const legacy = path.join(base, 'mocha-desktop');
    const pid = 'mocha-homegirl-test1';
    const lpDir = path.join(legacy, 'voice-lab', 'profiles', pid);
    fs.mkdirSync(lpDir, { recursive: true });
    fs.writeFileSync(path.join(lpDir, 'reference.wav'), fakeWav(60));
    fs.writeFileSync(path.join(lpDir, 'profile.json'), JSON.stringify({
      id: pid, name: 'Homegirl (legacy)', source: 'upload',
      referenceSeconds: 60, referenceHash: 'abc123', createdAt: 123,
      consent: { confirmed: true, note: 'friend said yes', at: 123 },
    }));
    let cfg6 = { voiceLabEnabled: true, voiceLabActiveProfileId: pid };
    const lab6 = createVoiceLab({
      userDataDir: primary,
      getConfig: () => cfg6,
      setConfig: (patch) => { cfg6 = { ...cfg6, ...patch }; },
      send: () => {}, platform: 'win32',
      helpersDir: path.join(__dirname),
    });
    const st6 = lab6.status();
    ok(st6.profiles.length === 1 && st6.profiles[0].id === pid,
      'legacy profile listed under the other userData root');
    ok(fs.existsSync(path.join(primary, 'voice-lab', 'profiles', pid, 'profile.json')),
      'legacy profile copied into the primary root');
    ok(st6.activeProfileName === 'Homegirl (legacy)',
      'config active id resolves to the adopted profile');
    lab6.dispose();
    fs.rmSync(base, { recursive: true, force: true });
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
