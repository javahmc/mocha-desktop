'use strict';
/*
 * Headless unit tests for v5 local voice + brain modules.
 * Run: node helpers/test-voice-brain.js   (no Electron, no network,
 * no real Piper/whisper/Ollama — spawn + fetch are mocked, files live
 * in a temp dir). Exit code 0 = all pass.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');

const root = path.join(__dirname, '..');
const voice = require(path.join(root, 'modules', 'voice-local.js'));
const brain = require(path.join(root, 'modules', 'brain-local.js'));

let passed = 0;
function ok(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed += 1;
    console.log('  ok - ' + name);
  });
}

/* ---------- mock child process ---------- */
function mockProc(onSpawn) {
  return (exe, args, opts) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = { write() {}, end() {}, on() {} };
    proc.kill = () => {};
    setImmediate(() => onSpawn(exe, args, proc));
    return proc;
  };
}

async function main() {
  console.log('voice-local pure logic');
  const vt = voice._test;
  await ok('speakable strips emoji/sparkles', () => {
    assert.strictEqual(vt.speakable('Hey ✦ Coffee ☕️!'), 'Hey Coffee !');
  });
  await ok('wake matcher hits + returns command tail', () => {
    assert.strictEqual(vt.matchWakePhrase('Hey Mocha, open my tasks'),
      'open my tasks');
    assert.strictEqual(vt.matchWakePhrase('hey moka'), '');
    assert.strictEqual(vt.matchWakePhrase('okay mocha what time is it'),
      'what time is it');
  });
  await ok('wake matcher ignores plain mentions', () => {
    assert.strictEqual(vt.matchWakePhrase('I was talking to Mocha earlier'), null);
    assert.strictEqual(vt.matchWakePhrase('hey there, nice mocha latte'), null);
    assert.strictEqual(vt.matchWakePhrase(''), null);
  });
  await ok('cleanTranscript strips timestamps/blanks/noise', () => {
    assert.strictEqual(
      vt.cleanTranscript('[00:00:00.000 --> 00:00:02.000] hello coffee\n[BLANK_AUDIO]'),
      'hello coffee');
  });
  await ok('arg builders', () => {
    assert.deepStrictEqual(
      vt.buildPiperArgs({ modelPath: 'v.onnx', outPath: 'o.wav', lengthScale: 0.95 }),
      ['--model', 'v.onnx', '--output_file', 'o.wav',
        '--sentence_silence', '0.25', '--length_scale', '0.95']);
    const wakeArgs = vt.buildWhisperArgs(
      { modelPath: 'm.bin', wavPath: 'a.wav', threads: 6, purpose: 'wake' });
    assert.ok(wakeArgs.includes('-nf') && wakeArgs.includes('-nt'));
    const dictArgs = vt.buildWhisperArgs(
      { modelPath: 'm.bin', wavPath: 'a.wav', threads: 6, purpose: 'dictation' });
    assert.ok(!dictArgs.includes('-nf'));
  });
  await ok('download URLs are the verified pinned ones', () => {
    assert.ok(voice.DOWNLOADS.piperZip.url.includes('rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip'));
    assert.ok(voice.DOWNLOADS.piperVoice.onnx.includes('huggingface.co/rhasspy/piper-voices'));
    assert.ok(voice.DOWNLOADS.piperVoice.onnx.includes('en_US-amy-medium.onnx'));
    assert.ok(voice.DOWNLOADS.whisperModels['base.en'].url.includes('ggerganov/whisper.cpp'));
    assert.ok(voice.DOWNLOADS.whisperZip.fallbackUrl.includes('whisper-bin-x64.zip'));
  });
  await ok('whisper zip URL resolves via GitHub API, falls back pinned', async () => {
    const good = async () => ({ ok: true, json: async () => ({
      assets: [{ name: 'whisper-bin-x64.zip',
        browser_download_url: 'https://example.test/w.zip' },
        { name: 'whisper-cublas-12.4.0-bin-x64.zip',
          browser_download_url: 'https://example.test/cuda.zip' }] }) });
    assert.strictEqual(await vt.resolveWhisperZipUrl(good),
      'https://example.test/w.zip');
    const bad = async () => { throw new Error('offline'); };
    assert.strictEqual(await vt.resolveWhisperZipUrl(bad),
      voice.DOWNLOADS.whisperZip.fallbackUrl);
  });

  console.log('voice-local with fake install + mock spawn');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-v5-'));
  const piperDir = path.join(tmp, 'models', 'piper');
  const whisperDir = path.join(tmp, 'models', 'whisper');
  fs.mkdirSync(path.join(piperDir, 'piper'), { recursive: true });
  fs.mkdirSync(path.join(piperDir, 'voices'), { recursive: true });
  fs.mkdirSync(path.join(whisperDir, 'Release'), { recursive: true });
  // v5.5: size-validated detection — fixtures must be plausibly complete
  const fakeSized = (p, mb) => { fs.writeFileSync(p, 'fake'); fs.truncateSync(p, mb * 1024 * 1024); };
  fakeSized(path.join(piperDir, 'piper', 'piper.exe'), 1);
  fakeSized(path.join(piperDir, 'voices', 'en_US-amy-medium.onnx'), 2);
  fs.writeFileSync(path.join(piperDir, 'voices', 'en_US-amy-medium.onnx.json'),
    JSON.stringify({ fake: 'x'.repeat(200) }));
  fakeSized(path.join(whisperDir, 'Release', 'whisper-cli.exe'), 1);
  fakeSized(path.join(whisperDir, 'ggml-base.en.bin'), 11);
  fakeSized(path.join(whisperDir, 'ggml-tiny.en.bin'), 6);

  const spawnImpl = mockProc((exe, args, proc) => {
    if (exe.endsWith('piper.exe')) {
      const out = args[args.indexOf('--output_file') + 1];
      fs.writeFileSync(out, Buffer.alloc(2048, 1)); // fake wav
      proc.emit('close', 0);
    } else if (exe.endsWith('whisper-cli.exe')) {
      const model = args[args.indexOf('-m') + 1];
      proc.stdout.emit('data', model.includes('tiny')
        ? ' Hey Mocha, check my email\n' : ' draft this for me\n');
      proc.emit('close', 0);
    } else {
      proc.emit('close', 1);
    }
  });
  const vl = voice.createVoiceLocal({
    userDataDir: tmp, platform: 'win32', spawnImpl,
    getConfig: () => ({}), // wake toggle absent => must default OFF
  });
  await ok('status detects nested zip layouts, wake defaults OFF', () => {
    const st = vl.status();
    assert.strictEqual(st.piperReady, true);
    assert.strictEqual(st.piperVoice, 'en_US-amy-medium');
    assert.strictEqual(st.sttReady, true);
    assert.strictEqual(st.wakeReady, true);
    assert.strictEqual(st.wakeEnabled, false);
    assert.deepStrictEqual(st.missing, []);
  });
  await ok('synthesize returns fileUrl and caches', async () => {
    const a = await vl.synthesize('Morning, Coffee ✦');
    assert.strictEqual(a.ok, true);
    assert.strictEqual(a.engine, 'piper');
    assert.ok(a.fileUrl.startsWith('file:'));
    const b = await vl.synthesize('Morning, Coffee ✦');
    assert.strictEqual(b.cached, true);
    assert.strictEqual(a.path, b.path);
  });
  const wav = Buffer.alloc(44 + 3200);
  wav.write('RIFF', 0); wav.write('WAVE', 8);
  await ok('transcribe dictation + wake, temp wav deleted', async () => {
    const d = await vl.transcribe(wav, 'dictation');
    assert.deepStrictEqual([d.ok, d.text], [true, 'draft this for me']);
    const w = await vl.transcribe(wav, 'wake');
    assert.strictEqual(w.wake, true);
    assert.strictEqual(w.command, 'check my email');
    const leftovers = fs.existsSync(path.join(tmp, 'tmp'))
      ? fs.readdirSync(path.join(tmp, 'tmp')) : [];
    assert.deepStrictEqual(leftovers, [], 'mic wav must not be retained');
  });
  await ok('transcribe rejects non-WAV', async () => {
    const r = await vl.transcribe(Buffer.from('nope'), 'dictation');
    assert.strictEqual(r.ok, false);
  });
  await ok('setup is idempotent when already installed', async () => {
    const r = await vl.setup({});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.alreadyReady, true);
  });
  await ok('missing install => fallback engine, honest missing list', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-v5-empty-'));
    const vl2 = voice.createVoiceLocal({ userDataDir: empty, platform: 'win32' });
    const st = vl2.status();
    assert.strictEqual(st.engine, 'speechSynthesis-fallback');
    assert.ok(st.missing.length >= 4);
  });

  console.log('brain-local pure logic');
  const bt = brain._test;
  await ok('classify + pick models', () => {
    assert.strictEqual(bt.classifyModel('qwen2.5vl:7b'), 'vision');
    assert.strictEqual(bt.classifyModel('llava:latest'), 'vision');
    assert.strictEqual(bt.classifyModel('qwen2.5:7b'), 'chat');
    const models = [{ name: 'llama3.1:8b' }, { name: 'qwen2.5:7b' },
      { name: 'llava:7b' }];
    assert.strictEqual(bt.pickModel(models, '', 'chat'), 'qwen2.5:7b');
    assert.strictEqual(bt.pickModel(models, 'llama3.1:8b', 'chat'), 'llama3.1:8b');
    assert.strictEqual(bt.pickModel(models, '', 'vision'), 'llava:7b');
    assert.strictEqual(bt.pickModel([], '', 'chat'), null);
  });
  await ok('ndjson parser handles split chunks', () => {
    const seen = [];
    const p = bt.makeNdjsonParser((o) => seen.push(o.message.content));
    p.push('{"message":{"content":"Hel');
    p.push('lo"}}\n{"message":{"content":" Coffee"}}\n{"done":true}');
    p.flush();
    assert.deepStrictEqual(seen, ['Hello', ' Coffee']);
  });
  await ok('stripDataUrl + sanitizeModelName', () => {
    assert.strictEqual(bt.stripDataUrl('data:image/png;base64,QUJD'), 'QUJD');
    assert.strictEqual(bt.sanitizeModelName('qwen2.5:7b'), 'qwen2.5:7b');
    assert.strictEqual(bt.sanitizeModelName('x; rm -rf'), '');
  });

  await ok('hybrid routePrompt: quick local, tools cloud, prefix wins', () => {
    assert.strictEqual(bt.routePrompt('hey girl, hype me up', 'hybrid').route, 'local');
    assert.strictEqual(bt.routePrompt('check my email for recruiters', 'hybrid').route, 'cloud');
    assert.strictEqual(bt.routePrompt('what jobs came in?', 'hybrid').route, 'cloud');
    assert.strictEqual(bt.routePrompt('x'.repeat(300), 'hybrid').route, 'cloud');
    assert.deepStrictEqual(bt.routePrompt('local: check email', 'cloud'),
      { route: 'local', text: 'check email', reason: 'prefix override' });
    assert.strictEqual(bt.routePrompt('cloud: hi', 'local').route, 'cloud');
    assert.strictEqual(bt.routePrompt('hi', 'local').route, 'local');
    assert.strictEqual(bt.routePrompt('hi', 'cloud').route, 'cloud');
  });

  console.log('brain-local with mock Ollama fetch');
  const brainTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-v5-brain-'));
  const ndjson = [
    JSON.stringify({ message: { role: 'assistant', content: 'We ' } }),
    JSON.stringify({ message: { role: 'assistant', content: 'ball, Coffee.' } }),
    JSON.stringify({ done: true }),
  ].join('\n') + '\n';
  let lastChatBody = null;
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/api/tags')) {
      return { ok: true, json: async () => ({ models: [
        { name: 'qwen2.5:7b', size: 4.7e9 },
        { name: 'qwen2.5vl:7b', size: 6.0e9 }] }) };
    }
    if (url.endsWith('/api/chat')) {
      lastChatBody = JSON.parse(init.body);
      const enc = new TextEncoder();
      const chunks = [ndjson.slice(0, 20), ndjson.slice(20)];
      let i = 0;
      return { ok: true, body: { getReader: () => ({
        read: async () => (i < chunks.length
          ? { done: false, value: enc.encode(chunks[i++]) }
          : { done: true }),
      }) } };
    }
    throw new Error('unexpected url ' + url);
  };
  const bl = brain.createBrainLocal({
    userDataDir: brainTmp, fetchImpl, getConfig: () => ({}),
  });
  await ok('status: running, picks recommended chat+vision', async () => {
    const st = await bl.status();
    assert.strictEqual(st.running, true);
    assert.strictEqual(st.chatModel, 'qwen2.5:7b');
    assert.strictEqual(st.visionModel, 'qwen2.5vl:7b');
    assert.strictEqual(st.mode, 'cloud'); // local is opt-in
  });
  await ok('chat streams tokens, labels local, logs for bridge sync', async () => {
    const tokens = [];
    const r = await bl.chat('pep talk', {
      onToken: (delta, full) => tokens.push(full),
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.text, 'We ball, Coffee.');
    assert.strictEqual(r.label, 'local Mocha');
    assert.ok(tokens.length >= 2);
    assert.strictEqual(lastChatBody.model, 'qwen2.5:7b');
    assert.strictEqual(lastChatBody.messages[0].role, 'system');
    const log = bl.readLogTail(5);
    assert.strictEqual(log.length, 1);
    assert.strictEqual(log[0].source, 'local-mocha');
    assert.strictEqual(log[0].reply, 'We ball, Coffee.');
  });
  await ok('visionQuip sends image to vision model, fresh context', async () => {
    const r = await bl.visionQuip('data:image/png;base64,QUJD');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(lastChatBody.model, 'qwen2.5vl:7b');
    const userMsg = lastChatBody.messages[lastChatBody.messages.length - 1];
    assert.deepStrictEqual(userMsg.images, ['QUJD']);
    assert.strictEqual(lastChatBody.messages.length, 2); // system + user only
  });
  await ok('absent Ollama => setup guide, no fake reply', async () => {
    const bl2 = brain.createBrainLocal({
      userDataDir: brainTmp,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      getConfig: () => ({}),
    });
    const st = await bl2.status();
    assert.strictEqual(st.running, false);
    assert.ok(st.setupGuide.includes('ollama pull qwen2.5:7b'));
    const r = await bl2.chat('hello?');
    assert.strictEqual(r.ok, false);
    assert.ok(r.setupGuide.includes('never auto-install'));
  });

  console.log('renderer pure logic (vm sandbox)');
  for (const file of ['renderer/voice-local.js', 'renderer/brain-local.js']) {
    const code = fs.readFileSync(path.join(root, file), 'utf8');
    new vm.Script(code); // syntax check in context
  }
  await ok('renderer voice-local: wav encode + resample + wake match', () => {
    const sandbox = { window: {}, document: undefined, console,
      navigator: {}, btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      Event: class {}, Audio: class {}, MediaRecorder: class {},
      Blob: class {}, setInterval, clearInterval, setTimeout };
    sandbox.window = sandbox; // window === global, like a browser
    vm.createContext(sandbox);
    vm.runInContext(
      fs.readFileSync(path.join(root, 'renderer', 'voice-local.js'), 'utf8'),
      sandbox);
    const t = sandbox.window.mochaVoiceLocal._test;
    const wavBytes = t.encodeWavPcm16(new Float32Array([0, 0.5, -0.5, 1]), 16000);
    assert.strictEqual(String.fromCharCode(...wavBytes.subarray(0, 4)), 'RIFF');
    assert.strictEqual(wavBytes.length, 44 + 8);
    const down = t.resampleTo16k(new Float32Array(48000), 48000);
    assert.strictEqual(down.length, 16000);
    assert.strictEqual(t.matchWakePhrase('Hey Mocha!'), '');
    assert.strictEqual(t.matchWakePhrase('mocha is great'), null);
    // wake must be OFF before any explicit toggle
    assert.strictEqual(sandbox.window.mochaVoiceLocal.getState().wakeEnabled,
      false);
    assert.strictEqual(
      sandbox.window.mochaVoiceLocal.getState().wakeListening, false);
  });

  console.log('\n' + passed + ' tests passed');
}

main().catch((err) => {
  console.error('\nFAIL:', err && err.stack || err);
  process.exit(1);
});
