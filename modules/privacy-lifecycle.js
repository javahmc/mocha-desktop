'use strict';
/* v5.4 privacy + lifecycle core: pure/testable logic for the Privacy
 * Dashboard, gaming performance mode, Do Not Disturb, and clean
 * close/open process-tree teardown. No Electron imports here. */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/* ---------- Do Not Disturb schedule ---------- */
function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const h = Number(m[1]); const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}
function scheduleActive(cfg, date) {
  if (!cfg || !cfg.dndScheduleEnabled) return false;
  const start = parseHHMM(cfg.dndStart); const end = parseHHMM(cfg.dndEnd);
  if (start == null || end == null || start === end) return false;
  const now = date.getHours() * 60 + date.getMinutes();
  return start < end ? (now >= start && now < end) : (now >= start || now < end);
}
const DEFAULT_DND_KEYWORDS = ['interview', 'zoom meeting', 'google meet',
  'microsoft teams meeting', 'recruiter call', 'phone screen'];
function titleMatchesDnd(title, cfg) {
  if (!cfg || cfg.dndAutoInterview === false) return false;
  const words = Array.isArray(cfg.dndKeywords) && cfg.dndKeywords.length
    ? cfg.dndKeywords : DEFAULT_DND_KEYWORDS;
  const t = String(title || '').toLowerCase();
  return words.some((w) => w && t.includes(String(w).toLowerCase()));
}

/* Held-while-DND tracker: counts what she suppressed, for exit summary. */
function createHeldTracker() {
  let held = { quips: 0, voice: 0, celebrations: 0, notifications: 0, peeks: 0 };
  return {
    hold(kind) { if (kind in held) held[kind]++; },
    snapshot() { return { ...held }; },
    total() { return Object.values(held).reduce((a, b) => a + b, 0); },
    reset() { held = { quips: 0, voice: 0, celebrations: 0, notifications: 0, peeks: 0 }; },
    summary() {
      const parts = [];
      if (held.quips) parts.push(`${held.quips} quip${held.quips > 1 ? 's' : ''}`);
      if (held.voice) parts.push(`${held.voice} voice line${held.voice > 1 ? 's' : ''}`);
      if (held.celebrations) parts.push(`${held.celebrations} celebration${held.celebrations > 1 ? 's' : ''}`);
      if (held.notifications) parts.push(`${held.notifications} notification${held.notifications > 1 ? 's' : ''}`);
      if (held.peeks) parts.push(`${held.peeks} screen peek${held.peeks > 1 ? 's' : ''}`);
      return parts.length
        ? `While you were busy I held back ${parts.join(', ')}. All caught up ☕️`
        : null;
    },
  };
}

/* ---------- fullscreen hysteresis (gaming perf mode) ----------
 * Enter after N consecutive fullscreen samples, exit after M clear ones,
 * so alt-tab flicker doesn't thrash her on/off. */
function createFullscreenTracker({ enterSamples = 2, exitSamples = 3 } = {}) {
  let active = false; let fsCount = 0; let clearCount = 0;
  return {
    sample(isFullscreen) {
      if (isFullscreen) { fsCount++; clearCount = 0; } else { clearCount++; fsCount = 0; }
      if (!active && fsCount >= enterSamples) { active = true; return 'entered'; }
      if (active && clearCount >= exitSamples) { active = false; return 'exited'; }
      return null;
    },
    isActive() { return active; },
    reset() { active = false; fsCount = 0; clearCount = 0; },
  };
}

/* ---------- storage sizes ---------- */
function dirSizeSync(target) {
  let total = 0;
  try {
    const st = fs.statSync(target);
    if (st.isFile()) return st.size;
    for (const name of fs.readdirSync(target)) {
      total += dirSizeSync(path.join(target, name));
    }
  } catch (_) { /* missing/unreadable counts as 0 */ }
  return total;
}
function formatBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/* ---------- process registry + tree teardown ----------
 * Every child she spawns can register here. killAllSync terminates each
 * registered tree (taskkill /T /F on Windows) and then sweeps any
 * remaining descendants of this process, so Quit leaves no zombies —
 * XTTS python, Piper, whisper, PowerShell probes included. External
 * services she did NOT launch (Ollama tray, user's ComfyUI) are never
 * touched: they aren't her children. */
function createProcessRegistry({ platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  const procs = new Map(); // pid -> {proc,label}
  function register(proc, label) {
    if (!proc || !proc.pid) return proc;
    procs.set(proc.pid, { proc, label: label || 'child' });
    proc.once('close', () => procs.delete(proc.pid));
    return proc;
  }
  function list() {
    return [...procs.entries()].map(([pid, v]) => ({ pid, label: v.label }));
  }
  function killTreeSync(pid) {
    if (!pid || pid === process.pid) return false;
    try {
      if (platform === 'win32') {
        spawnSyncImpl('taskkill', ['/PID', String(pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 });
      } else {
        try { process.kill(-pid, 'SIGTERM'); } catch (_) { process.kill(pid, 'SIGTERM'); }
      }
      return true;
    } catch (_) { return false; }
  }
  function descendantPidsSync(rootPid) {
    if (platform !== 'win32') return [];
    try {
      const ps = `$all=Get-CimInstance Win32_Process; $kids=@{}; ` +
        `foreach($p in $all){ if(-not $kids.ContainsKey([int]$p.ParentProcessId)){$kids[[int]$p.ParentProcessId]=@()}; $kids[[int]$p.ParentProcessId]+=[int]$p.ProcessId }; ` +
        `$out=@(); $stack=@(${rootPid}); while($stack.Count){ $cur=$stack[-1]; $stack=$stack[0..($stack.Count-2)]; ` +
        `if($kids.ContainsKey($cur)){ foreach($c in $kids[$cur]){ $out+=$c; $stack+=$c } } }; $out -join ','`;
      const res = spawnSyncImpl('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', ps],
        { windowsHide: true, timeout: 8000, encoding: 'utf8' });
      return String(res.stdout || '').split(',').map((s) => Number(s.trim()))
        .filter((n) => n > 0 && n !== rootPid);
    } catch (_) { return []; }
  }
  function killAllSync() {
    const killed = [];
    for (const pid of [...procs.keys()]) {
      if (killTreeSync(pid)) killed.push(pid);
      procs.delete(pid);
    }
    // Sweep: anything still parented to us that modules spawned without
    // registering (python workers, helpers). Deepest first not required:
    // taskkill /T takes each subtree.
    for (const pid of descendantPidsSync(process.pid)) {
      if (killTreeSync(pid)) killed.push(pid);
    }
    return { killed, remaining: list() };
  }
  return { register, list, killTreeSync, descendantPidsSync, killAllSync };
}

module.exports = {
  parseHHMM, scheduleActive, titleMatchesDnd, DEFAULT_DND_KEYWORDS,
  createHeldTracker, createFullscreenTracker,
  dirSizeSync, formatBytes, createProcessRegistry,
};
