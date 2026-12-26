'use strict';
/* v5.4 Privacy Dashboard renderer: live sensor status + immediate toggles. */
const $ = (id) => document.getElementById(id);
let snap = null;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function kv(parent, k, v) {
  const row = el('div', 'kv');
  row.append(el('span', null, k), el('span', 'v', v));
  parent.append(row);
}
async function setToggle(key, value) {
  snap = await window.mocha.privacySet(key, value);
  render();
}
function toggleBtn(on, key, labels) {
  const b = el('button', 'toggle' + (on ? ' on' : ''),
    on ? (labels && labels[0]) || 'ON — tap to stop' : (labels && labels[1]) || 'Off — tap to enable');
  b.type = 'button';
  b.addEventListener('click', () => setToggle(key, !on));
  return b;
}

function render() {
  if (!snap) return;
  const master = $('master-toggle');
  master.textContent = snap.masterPause ? '⏸ ALL SENSORS PAUSED — tap to resume' : 'Pause all sensors';
  master.classList.toggle('on', !!snap.masterPause);
  const dndPill = $('dnd-pill');
  dndPill.textContent = snap.dnd.active
    ? `🌙 Do Not Disturb ON (${snap.dnd.reason})` : 'Do Not Disturb: off';
  dndPill.classList.toggle('on', !!snap.dnd.active);
  const perfPill = $('perf-pill');
  perfPill.textContent = snap.perf.active
    ? '🎮 Gaming performance mode ON — near-zero footprint'
    : `Gaming performance mode: ${snap.perf.enabled ? 'armed' : 'off'}`;
  perfPill.classList.toggle('on', !!snap.perf.active);
  perfPill.title = 'Perf debug: ' + (snap.perf.reason || '—');
  if (snap.perf.reason) perfPill.textContent += ' · ' + snap.perf.reason;

  const wrap = $('sensors'); wrap.textContent = '';
  const card = el('section', 'card');
  card.append(el('h2', null, 'Sensors'));
  for (const s of snap.sensors) {
    const row = el('div', 'sensor');
    const left = el('div');
    const dot = el('span', 'dot ' + (s.live ? 'live' : s.enabled ? 'on' : 'off'));
    left.append(dot, el('h3', null, s.name));
    left.append(el('p', 'fine', s.detail));
    if (s.lastActivity) left.append(el('p', 'fine', 'Last activity: ' + s.lastActivity));
    row.append(left);
    if (s.toggleKey) row.append(toggleBtn(s.enabled, s.toggleKey));
    card.append(row);
  }
  wrap.append(card);

  const md = $('music-debug'); md.textContent = '';
  const m = snap.musicDebug || {};
  const pct = (v) => Math.round((Number(v) || 0) * 100) + '%';
  const meter = el('div', 'meter');
  const fill = el('div', 'meter-fill');
  fill.style.width = pct(m.energy); meter.append(fill); md.append(meter);
  kv(md, 'Capture', m.running ? `running (${m.mode || m.source})` : 'off');
  kv(md, 'Level / bass', pct(m.energy) + ' / ' + pct(m.bass));
  kv(md, 'BPM', m.bpm ? Math.round(m.bpm) + ' (' + (m.danceTier || 'mid') + ' tier)' : '—');
  kv(md, 'BPM confidence', pct(m.bpmConfidence));
  kv(md, 'Classifier', `${m.classification || '—'} · score ${pct(m.musicScore)} · tonal ${pct(m.tonal)}`);
  kv(md, 'Dancing', m.dancing ? 'YES ♪' : 'no' + (m.busy ? ' (busy gate)' : ''));
  kv(md, 'Sensitivity', String(m.sensitivity ?? '—'));
  kv(md, 'Audio context', m.audioContextState || '—');
  kv(md, 'Suppression', [m.perfActive && 'gaming perf', m.dndActive && 'DND'].filter(Boolean).join(', ') || 'none');
  kv(md, 'Last trigger reason', m.lastTrigger || '—');
  if (m.error) kv(md, 'Error', String(m.error.message || m.error));

  const routing = $('routing'); routing.textContent = '';
  for (const r of snap.routing) kv(routing, r.what, r.where);

  const procs = $('processes'); procs.textContent = '';
  for (const p of snap.processes) kv(procs, p.name, p.status);

  const storage = $('storage'); storage.textContent = '';
  for (const item of snap.storage) {
    const row = el('div', 'kv');
    row.append(el('span', null, `${item.name} — ${item.path}`),
      el('span', 'v', item.sizeLabel));
    if (item.deletable) {
      const b = el('button', 'danger', 'Delete');
      b.type = 'button';
      b.addEventListener('click', async () => {
        if (!confirm(`Delete ${item.name}? This cannot be undone.`)) return;
        snap = await window.mocha.privacyDelete(item.id);
        render();
      });
      row.append(b);
    }
    storage.append(row);
  }

  const dnd = $('dnd'); dnd.textContent = '';
  const d = snap.dnd;
  const manualRow = el('div', 'row');
  manualRow.append(el('span', null, 'Manual DND (Ctrl+Shift+Q):'),
    toggleBtn(d.manual, 'dndEnabled', ['ON — tap to end', 'Off — tap to start']));
  dnd.append(manualRow);
  const sched = el('label', 'check');
  const schedBox = document.createElement('input'); schedBox.type = 'checkbox';
  schedBox.checked = !!d.scheduleEnabled;
  schedBox.addEventListener('change', () => setToggle('dndScheduleEnabled', schedBox.checked));
  sched.append(schedBox, el('span', null, 'Scheduled quiet hours'));
  dnd.append(sched);
  const times = el('div', 'row');
  const start = document.createElement('input'); start.type = 'time'; start.value = d.start;
  const end = document.createElement('input'); end.type = 'time'; end.value = d.end;
  start.addEventListener('change', () => setToggle('dndStart', start.value));
  end.addEventListener('change', () => setToggle('dndEnd', end.value));
  times.append(el('span', null, 'From'), start, el('span', null, 'to'), end);
  dnd.append(times);
  for (const [key, label] of [
    ['dndAutoFullscreen', 'Auto-DND during fullscreen apps/games'],
    ['dndAutoInterview', 'Auto-DND when a window title looks like an interview/meeting (title checked locally, never stored or sent)'],
    ['perfModeEnabled', 'Gaming performance mode (fullscreen = near-zero CPU/GPU)'],
  ]) {
    const lab = el('label', 'check');
    const box = document.createElement('input'); box.type = 'checkbox';
    box.checked = key === 'perfModeEnabled' ? !!snap.perf.enabled : !!d[key];
    box.addEventListener('change', () => setToggle(key, box.checked));
    lab.append(box, el('span', null, label));
    dnd.append(lab);
  }
  dnd.append(el('p', 'fine',
    'DND = quiet and small: no voice, quips, confetti, cat parade, screen peeks, or notification sounds. ' +
    'Unread replies still badge silently, and she summarizes what she held when DND ends.'));
}

async function refresh() { snap = await window.mocha.privacyStatus(); render(); }
$('master-toggle').addEventListener('click', () => setToggle('privacyMasterPause', !(snap && snap.masterPause)));
$('refresh').addEventListener('click', refresh);
refresh();
setInterval(refresh, 1000);
