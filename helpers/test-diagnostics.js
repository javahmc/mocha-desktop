'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const D = require('../modules/diagnostics');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

// Redaction
ok(!D.redact('mail me at coffee@example.com').includes('coffee@example.com'), 'email redacted');
ok(D.redact('C:\\Users\\javah\\AppData\\x').includes('<user>'), 'windows user path');
ok(D.redact('/home/javah/workspace').includes('<user>'), 'posix home');
ok(!D.redact('token=abc123secret').includes('abc123secret'), 'token kv');
ok(!D.redact('ghp_1234567890abcdef').includes('ghp_1234'), 'github token');

// Rotating logger
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mocha-diag-'));
const logger = D.createLogger({ dir: tmp, maxBytes: 600, keepFiles: 3 });
for (let i = 0; i < 40; i++) logger.info('test', 'line ' + i + ' ' + 'x'.repeat(40));
ok(fs.existsSync(path.join(tmp, 'mocha.log')), 'log exists');
ok(fs.existsSync(path.join(tmp, 'mocha.1.log')), 'rotated');
ok(fs.readdirSync(tmp).filter((f) => f.endsWith('.log')).length <= 3, 'keep limit');
const entry = JSON.parse(logger.tail(1));
ok(entry.level === 'info' && entry.scope === 'test' && entry.ts, 'structured entry');

// Crash marker
const marker = D.sessionMarker(tmp);
ok(marker.begin('5.4.0').crashed === false, 'first run no crash');
ok(marker.begin('5.4.0').crashed === true, 'unclean previous = crashed');
marker.markClean();
ok(marker.begin('5.4.0').crashed === false, 'clean exit no crash flag');

// Watchdog backoff gives up
ok(D.watchdogDelay(0) === 1000 && D.watchdogDelay(3) === 20000, 'backoff grows');
ok(D.watchdogDelay(4) === null, 'watchdog gives up at 4');

// Bundle redacted, no spaceUrl
const bundle = D.diagnosticBundle({
  version: '5.4.0', platform: 'win32', arch: 'x64',
  config: { spaceUrl: 'https://secret.example/x', brainMode: 'local' },
  state: { size: 'M' }, logger,
});
ok(!bundle.includes('secret.example'), 'bundle strips spaceUrl');
ok(bundle.includes('diagnostic bundle') && bundle.includes('5.4.0'), 'bundle shape');
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`diagnostics: ${n}/${n} pass`);
