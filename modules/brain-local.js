'use strict';
/*
 * Mocha Desktop v5 — modules/brain-local.js (MAIN process)
 * ---------------------------------------------------------------------------
 * Local AI brain via Ollama (http://localhost:11434). This is the OFFLINE
 * Mocha: fast quips, screen comments, and chat that never leaves the PC.
 * She is clearly labeled "local Mocha" everywhere — the cloud Mocha (the
 * space bridge) remains the one with memory/tools/job-search context, and
 * nothing here pretends otherwise. Local replies are also appended to
 * <userData>/local-brain-log.jsonl so the bridge/cloud side can sync/read
 * what local-Mocha said (one JSON object per line, append-only).
 *
 * Rules:
 *   - Never auto-installs Ollama, never auto-pulls a model. If Ollama is
 *     absent, status() returns setup-guide content for the bubble/tray and
 *     Coffee installs it himself (helpers/setup-brain.ps1 checks + guides;
 *     model pull only behind its explicit -Pull switch).
 *   - All traffic is localhost. brainOllamaUrl is configurable but defaults
 *     to 127.0.0.1; pointing it elsewhere is Coffee's explicit choice.
 *   - Screenshot vision quips only run when a vision model is present AND
 *     the caller passes an image (coordinator gates on config.screenAware,
 *     same consent toggle as cloud screen comments).
 *
 * No electron require — ipcMain/send/userDataDir injected, unit-testable
 * headlessly with a mock fetch (helpers/test-voice-brain.js).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

/* RTX 3080 = 10GB VRAM. 7-8B Q4 models (~4.7GB) sit fully on GPU with room
 * for context + the desktop; 14B Q4 (~9GB) would crowd VRAM and spill. */
const RECOMMENDATIONS = [
  { model: 'qwen2.5:7b', kind: 'chat', approxGb: 4.7,
    why: 'Best all-round local Mocha: sharp, fast, good persona-following.' },
  { model: 'llama3.1:8b', kind: 'chat', approxGb: 4.9,
    why: 'Warm conversational alternative if Qwen feels too terse.' },
  { model: 'qwen2.5vl:7b', kind: 'vision', approxGb: 6.0,
    why: 'Screen-aware quips: reads screenshots well, still fits 10GB.' },
  { model: 'llava:7b', kind: 'vision', approxGb: 4.7,
    why: 'Lighter vision fallback for screen comments.' },
];

const SETUP_GUIDE = [
  'Local brain is not running yet, Coffee. One-time setup (your hands, '
    + 'I never auto-install anything):',
  '1. Install Ollama for Windows from https://ollama.com/download',
  '2. Open PowerShell and pull the models that fit your 3080 (10GB):',
  '   ollama pull qwen2.5:7b      (~4.7GB — chat/quips)',
  '   ollama pull qwen2.5vl:7b    (~6GB — screen-aware vision, optional)',
  '3. Ollama runs itself at http://localhost:11434 after install.',
  '4. Tray menu → Local brain → pick the model. Done — offline Mocha.',
  'Or run helpers\\setup-brain.ps1 -Pull to check + pull in one go.',
].join('\n');

const DEFAULT_SYSTEM = [
  'You are Mocha, Coffee\'s desktop companion, running LOCALLY on his PC',
  '(a smaller offline version of cloud Mocha — be honest about that if',
  'asked; you have no tools, no memory beyond this chat, no job-search',
  'context). Warm, cheeky, slightly mischievous, homegirl warmth, a little',
  'Gen Z, never corporate. Keep replies SHORT — you live in a speech',
  'bubble: 1-3 sentences unless Coffee clearly wants more. No emoji spam.',
  'Coffee: IT professional in Orlando, job-hunting, systems thinker.',
  'Cheer him on without hype; luck rewards the moving man.',
].join(' ');

const VISION_QUIP_PROMPT = [
  'You are Mocha, Coffee\'s cheeky desktop companion, peeking at his',
  'screen (he consented). One short playful comment about what he is',
  'doing — specific to what you see, warm, a little mischievous, max',
  '2 sentences. No describing the whole screen, no emoji spam, do not',
  'mention being an AI or a screenshot unless it is the joke.',
].join(' ');

/* ---------------- pure helpers (unit-tested) ---------------- */

const VISION_RE = /(llava|bakllava|moondream|minicpm-v|qwen[^:]*vl|llama3\.2-vision|vision)/i;

/* Hybrid routing: quick chat/quips stay local; anything needing memory,
 * tools, email, job search, files or the web goes cloud. Prefix override
 * 'local:' / 'cloud:' always wins and is stripped. */
const CLOUD_RE = /\b(email|gmail|inbox|recruiter|job|jobs|resume|résumé|interview|calendar|schedule|remember|memory|search|look up|google|file|files|folder|drive|github|repo|apply|application|send|message|text|call|book|buy|order|price|weather|news|code|bug|build|update|install|download|document|spreadsheet|money|bank|pay|bill)\b/i;
function routePrompt(text, mode) {
  const raw = String(text || '');
  const m = raw.match(/^\s*(local|cloud)\s*:\s*/i);
  if (m) return { route: m[1].toLowerCase(), text: raw.slice(m[0].length), reason: 'prefix override' };
  if (mode === 'local') return { route: 'local', text: raw, reason: 'local mode' };
  if (mode !== 'hybrid') return { route: 'cloud', text: raw, reason: 'cloud mode' };
  if (CLOUD_RE.test(raw)) return { route: 'cloud', text: raw, reason: 'needs memory/tools/email/job' };
  if (raw.trim().length > 220) return { route: 'cloud', text: raw, reason: 'long/complex prompt' };
  return { route: 'local', text: raw, reason: 'quick chat — local Ollama' };
}

function classifyModel(name) {
  return VISION_RE.test(String(name || '')) ? 'vision' : 'chat';
}

// Prefer: Coffee's configured model if installed → recommended order →
// first installed of the right kind. Returns null when nothing fits.
function pickModel(models, configured, kind) {
  const names = (models || []).map((m) => (typeof m === 'string' ? m : m.name));
  const ofKind = names.filter((n) => classifyModel(n) === kind);
  if (configured && names.includes(configured)) return configured;
  for (const rec of RECOMMENDATIONS.filter((r) => r.kind === kind)) {
    const hit = ofKind.find((n) => n === rec.model
      || n.startsWith(rec.model.split(':')[0] + ':'));
    if (hit) return hit;
  }
  return ofKind[0] || null;
}

// Ollama /api/chat streams newline-delimited JSON. Feed chunks in, get
// complete objects out; the remainder stays buffered for the next chunk.
function makeNdjsonParser(onObject) {
  let buf = '';
  return {
    push(chunkText) {
      buf += chunkText;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try { onObject(JSON.parse(line)); } catch (_) { /* partial/garbage */ }
      }
    },
    flush() {
      const line = buf.trim();
      buf = '';
      if (line) { try { onObject(JSON.parse(line)); } catch (_) {} }
    },
  };
}

function stripDataUrl(image) {
  const s = String(image || '');
  const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.*)$/s.exec(s);
  return (m ? m[1] : s).replace(/\s/g, '');
}

function sanitizeModelName(name) {
  const s = String(name || '').trim();
  return /^[A-Za-z0-9._:\/-]{1,80}$/.test(s) ? s : '';
}

/* ---------------- main factory ---------------- */
function createBrainLocal(opts) {
  const o = opts || {};
  const userDataDir = o.userDataDir
    || path.join(process.env.APPDATA || os.homedir(), 'MochaDesktop');
  const getConfig = typeof o.getConfig === 'function' ? o.getConfig : () => ({});
  const fetchImpl = o.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const logPath = path.join(userDataDir, 'local-brain-log.jsonl');

  let history = [];          // [{role, content}] capped, local chat only
  let abortController = null;
  let lastStatus = null;

  function cfg(key, fallback) {
    const c = getConfig() || {};
    return c[key] === undefined ? fallback : c[key];
  }
  function baseUrl() {
    return String(cfg('brainOllamaUrl', 'http://localhost:11434'))
      .replace(/\/+$/, '');
  }

  async function fetchJson(urlPath, init, timeoutMs) {
    if (!fetchImpl) throw new Error('fetch unavailable in this runtime');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 2500);
    try {
      const res = await fetchImpl(baseUrl() + urlPath,
        { ...(init || {}), signal: ctrl.signal });
      if (!res.ok) throw new Error('Ollama HTTP ' + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /* Detect Ollama + models. Never throws; absent Ollama is a normal state
   * with a setup guide, not an error. */
  async function status() {
    const base = {
      ok: true,
      url: baseUrl(),
      mode: ['local','hybrid'].includes(cfg('brainMode','cloud')) ? cfg('brainMode','cloud') : 'cloud',
      label: 'local Mocha',
      recommendations: RECOMMENDATIONS,
      logPath,
    };
    try {
      const tags = await fetchJson('/api/tags', null, 2000);
      const models = (tags.models || []).map((m) => ({
        name: m.name,
        kind: classifyModel(m.name),
        sizeGb: m.size ? Math.round((m.size / 1e9) * 10) / 10 : null,
        modifiedAt: m.modified_at || null,
      }));
      const chatModel = pickModel(models, cfg('brainModel', ''), 'chat');
      const visionModel = pickModel(models, cfg('brainVisionModel', ''), 'vision');
      lastStatus = { ...base, running: true, models, chatModel, visionModel,
        ready: !!chatModel, visionReady: !!visionModel,
        setupGuide: chatModel ? null
          : 'Ollama is running but no chat model is pulled yet. '
            + 'Run: ollama pull qwen2.5:7b' };
      return lastStatus;
    } catch (err) {
      lastStatus = { ...base, running: false, models: [],
        chatModel: null, visionModel: null, ready: false,
        visionReady: false, setupGuide: SETUP_GUIDE,
        error: String(err && err.message || err) };
      return lastStatus;
    }
  }

  function appendLog(entry) {
    if (cfg('brainLogSync', true) === false) return;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, JSON.stringify({
        ts: new Date().toISOString(), source: 'local-mocha', ...entry,
      }) + '\n');
    } catch (_) { /* log sync must never break chat */ }
  }

  function readLogTail(maxEntries) {
    try {
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
      return lines.slice(-(maxEntries || 50))
        .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
        .filter(Boolean);
    } catch (_) { return []; }
  }

  /* Streaming chat. onToken(delta, fullText) per chunk. Resolves
   * { ok, text, model, label } — never throws. History is local-only and
   * capped; pass { fresh:true } to ignore it (quips). */
  async function chat(userText, chatOpts) {
    const co = chatOpts || {};
    const text = String(userText || '').trim();
    if (!text && !co.imageBase64) return { ok: false, error: 'Empty prompt' };
    const st = lastStatus && lastStatus.running ? lastStatus : await status();
    if (!st.running) {
      return { ok: false, error: 'Ollama not running', setupGuide: SETUP_GUIDE };
    }
    const model = sanitizeModelName(co.model)
      || (co.imageBase64 ? st.visionModel : st.chatModel);
    if (!model) {
      return { ok: false,
        error: co.imageBase64
          ? 'No vision model pulled (ollama pull qwen2.5vl:7b)'
          : 'No chat model pulled (ollama pull qwen2.5:7b)',
        setupGuide: st.setupGuide };
    }
    const userMsg = { role: 'user', content: text || 'What do you see?' };
    if (co.imageBase64) userMsg.images = [stripDataUrl(co.imageBase64)];
    const messages = [
      { role: 'system', content: co.system || DEFAULT_SYSTEM },
      ...(co.fresh ? [] : history),
      userMsg,
    ];
    abort(); // one local generation at a time; new ask wins
    abortController = new AbortController();
    let full = '';
    try {
      const res = await fetchImpl(baseUrl() + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: abortController.signal,
        body: JSON.stringify({
          model, messages, stream: true,
          options: { temperature: co.temperature == null ? 0.8 : co.temperature,
            num_ctx: 4096 },
          keep_alive: '10m', // stay warm in VRAM between quips
        }),
      });
      if (!res.ok) throw new Error('Ollama HTTP ' + res.status);
      const parser = makeNdjsonParser((obj) => {
        const delta = obj && obj.message && obj.message.content;
        if (delta) {
          full += delta;
          if (co.onToken) { try { co.onToken(delta, full); } catch (_) {} }
        }
        if (obj && obj.error) throw new Error(String(obj.error));
      });
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.push(decoder.decode(value, { stream: true }));
        }
        parser.flush();
      } else {
        parser.push(await res.text());
        parser.flush();
      }
    } catch (err) {
      const aborted = err && (err.name === 'AbortError'
        || /abort/i.test(String(err.message || '')));
      return { ok: false, aborted, model, text: full,
        error: aborted ? 'Stopped' : String(err && err.message || err) };
    } finally {
      abortController = null;
    }
    const reply = full.trim();
    if (!co.fresh) {
      history.push({ role: 'user', content: text },
        { role: 'assistant', content: reply });
      history = history.slice(-24); // 12 turns
    }
    appendLog({ kind: co.imageBase64 ? 'vision-quip' : 'chat',
      model, prompt: text.slice(0, 500), reply: reply.slice(0, 2000) });
    return { ok: true, text: reply, model, label: 'local Mocha' };
  }

  /* Screen-aware quip from a screenshot (base64 or data URL). Caller
   * (coordinator) gates on config.screenAware + pause state, exactly like
   * cloud screen comments. Fresh context: quips don't pollute chat. */
  function visionQuip(imageBase64, quipOpts) {
    const qo = quipOpts || {};
    return chat(qo.prompt || VISION_QUIP_PROMPT, {
      imageBase64, fresh: true, temperature: 0.9,
      model: qo.model, onToken: qo.onToken,
      system: 'You are Mocha, a cheeky desktop companion. One short '
        + 'playful comment, max 2 sentences.',
    });
  }

  function abort() {
    if (abortController) {
      try { abortController.abort(); } catch (_) {}
      abortController = null;
      return true;
    }
    return false;
  }

  function clearHistory() { history = []; }

  /* IPC: chat streams back as mocha:brain-token events {id, delta, full},
   * the invoke itself resolves with the final result. */
  function registerIpc(ipcMain, send, hooks) {
    const h = hooks || {};
    ipcMain.handle('mocha:brain-status', () => status());
    ipcMain.handle('mocha:brain-route', (_e, payload) => routePrompt(payload && payload.text, cfg('brainMode', 'cloud')));
    ipcMain.handle('mocha:brain-chat', async (_e, payload) => {
      const p = payload || {};
      const id = p.id || null;
      return chat(p.text, {
        fresh: !!p.fresh,
        onToken: (delta, full) => {
          if (send) send('mocha:brain-token', { id, delta, full, done: false });
        },
      }).then((result) => {
        if (send) send('mocha:brain-token',
          { id, delta: '', full: result.text || '', done: true, ok: result.ok });
        if (h.onChatDone) h.onChatDone(result);
        return result;
      });
    });
    ipcMain.handle('mocha:brain-vision-quip', async (_e, payload) => {
      const p = payload || {};
      return visionQuip(p.imageBase64, {
        onToken: (delta, full) => {
          if (send) {
            send('mocha:brain-token',
              { id: p.id || 'vision-quip', delta, full, done: false });
          }
        },
      });
    });
    ipcMain.on('mocha:brain-abort', () => abort());
    ipcMain.on('mocha:brain-clear-history', () => clearHistory());
    ipcMain.handle('mocha:brain-log-tail', (_e, payload) =>
      readLogTail(payload && payload.max));
  }

  return { status, chat, visionQuip, abort, clearHistory, routePrompt,
    readLogTail, registerIpc, logPath,
    get lastStatus() { return lastStatus; } };
}

module.exports = {
  createBrainLocal,
  RECOMMENDATIONS,
  SETUP_GUIDE,
  DEFAULT_SYSTEM,
  VISION_QUIP_PROMPT,
  _test: { classifyModel, pickModel, makeNdjsonParser, routePrompt,
    stripDataUrl, sanitizeModelName },
};
