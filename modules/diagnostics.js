'use strict';
/* v5.4 diagnostics: structured rotating logs in <userData>/logs,
 * crash-session marker, redacted diagnostic bundle Coffee can paste to
 * Mocha. Pure Node (no Electron) so it's headless-testable. */
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 1024 * 1024; // 1 MB per file
const KEEP_FILES = 5;

function redact(text) {
  return String(text == null ? '' : text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/([A-Za-z]:\\Users\\)[^\\/\s]+/gi, '$1<user>')
    .replace(/(\/home\/)[^/\s]+/g, '$1<user>')
    .replace(/(\/Users\/)[^/\s]+/g, '$1<user>')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g, '<secret>')
    .replace(/\b(token|api[_-]?key|password|secret|authorization)\b\s*[:=]\s*\S+/gi, '$1=<redacted>')
    .replace(/([?&](?:token|key|auth|session)=)[^&\s]+/gi, '$1<redacted>');
}

function createLogger({ dir, maxBytes = MAX_BYTES, keepFiles = KEEP_FILES } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'mocha.log');
  function rotateIfNeeded(nextBytes) {
    try {
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (size + nextBytes <= maxBytes) return;
      for (let i = keepFiles - 2; i >= 1; i--) {
        const from = path.join(dir, `mocha.${i}.log`);
        const to = path.join(dir, `mocha.${i + 1}.log`);
        if (i === keepFiles - 2) { try { fs.rmSync(to, { force: true }); } catch (_) {} }
        if (fs.existsSync(from)) fs.renameSync(from, to);
      }
      if (fs.existsSync(file)) fs.renameSync(file, path.join(dir, 'mocha.1.log'));
    } catch (_) { /* logging must never crash the pet */ }
  }
  function log(level, scope, message, extra) {
    try {
      const entry = {
        ts: new Date().toISOString(), level, scope,
        msg: redact(message),
        ...(extra ? { extra: JSON.parse(redact(JSON.stringify(extra))) } : {}),
      };
      const line = JSON.stringify(entry) + '\n';
      rotateIfNeeded(Buffer.byteLength(line));
      fs.appendFileSync(file, line);
    } catch (_) {}
  }
  return {
    dir, file,
    info: (scope, msg, extra) => log('info', scope, msg, extra),
    warn: (scope, msg, extra) => log('warn', scope, msg, extra),
    error: (scope, msg, extra) => log('error', scope, msg, extra),
    tail(lines = 120) {
      try {
        const all = fs.readFileSync(file, 'utf8').trim().split('\n');
        return all.slice(-lines).join('\n');
      } catch (_) { return '(no log yet)'; }
    },
  };
}

/* Crash-session marker: written at startup with cleanExit:false, flipped
 * true by teardown. Next launch sees false => last session crashed. */
function sessionMarker(dir) {
  const file = path.join(dir, 'session.json');
  return {
    file,
    begin(version) {
      let prev = null;
      try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
      const crashed = !!(prev && prev.cleanExit === false);
      const crashCount = crashed ? (prev.crashCount || 0) + 1 : 0;
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({
          startedAt: new Date().toISOString(), version,
          cleanExit: false, crashCount,
          lastCrashAt: crashed ? (prev.startedAt || null) : (prev && prev.lastCrashAt) || null,
        }, null, 2));
      } catch (_) {}
      return { crashed, crashCount };
    },
    markClean() {
      try {
        const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
        cur.cleanExit = true;
        cur.endedAt = new Date().toISOString();
        fs.writeFileSync(file, JSON.stringify(cur, null, 2));
      } catch (_) {}
    },
  };
}

/* Watchdog backoff: renderer/main restarts get slower, then stop —
 * a crash loop must never spin forever. */
function watchdogDelay(attempt) {
  if (attempt >= 4) return null; // give up, stay down, log it
  return [1000, 3000, 8000, 20000][attempt] || null;
}

function diagnosticBundle({ version, platform, arch, config, state, logger, extra }) {
  const safeConfig = { ...(config || {}) };
  delete safeConfig.spaceUrl; delete safeConfig.bridgeUrl;
  const lines = [
    'Mocha Desktop diagnostic bundle (redacted — safe to paste)',
    `version: ${version}  platform: ${platform}/${arch}  at: ${new Date().toISOString()}`,
    `config: ${redact(JSON.stringify(safeConfig))}`,
    `state: ${redact(JSON.stringify({
      size: state && state.size, bubbleVisible: state && state.bubbleVisible,
      unreadCount: state && state.unreadCount,
    }))}`,
    ...(extra ? [`extra: ${redact(JSON.stringify(extra))}`] : []),
    '--- last log lines ---',
    redact(logger ? logger.tail(120) : '(no logger)'),
  ];
  return lines.join('\n');
}

module.exports = { redact, createLogger, sessionMarker, watchdogDelay, diagnosticBundle };
