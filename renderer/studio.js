'use strict';
/*
 * Mocha Animation Studio window (renderer).
 * Talks to main only through window.mocha.studio* (preload). Every call is
 * guarded: if the API (or a single method) isn't there yet, the window
 * still renders, explains itself, and never throws.
 *
 * Contract (parent-owned main/preload):
 *   studioStatus()      -> { connected, comfyUrl, backend, missing:[],
 *                            guide, overnight:{enabled,startHour,idleMin,active},
 *                            presets:{...}, states:[...] }
 *   studioDetect()      -> re-probe ComfyUI (status-shaped or truthy)
 *   studioQueue()       -> [job]   studioHistory() -> [entry]
 *   studioEnqueue(job)  studioEnqueuePresets()  studioCancel(id)
 *   studioPause() studioResume() studioRunNow()
 *   studioApprove(id) studioReject(id) studioAssign(state, id)
 *   studioAssignments() -> { state: clipRef, ... } (or array)
 *   studioSaveConfig(patch)  studioPickReference()  studioOpenFolder()
 *   studioImport()      -> { ok, entry } | { ok:false, cancelled:true }
 *                          (v6.2.0: file picker lives in main; the picked
 *                          clip is copied/keyed/registered in main and
 *                          lands in history with source 'import')
 *   danceToggles()      -> { dances:[{key,name,group,enabled}] }
 *   danceSetDisabled(key, disabled) -> same shape, post-change
 *   events: 'mocha:studio-progress', 'mocha:studio-assignments'
 *   job: { id, prompt, state, backend, preset, status, progress, etaSec,
 *          outputFile, error, createdAt }
 *   history entry: job + { approved, assignedState }
 *   outputFile is an absolute path; previewed via an encoded file:// URL.
 */
(function () {
  var $ = function (id) { return document.getElementById(id); };

  var DEFAULT_STATES = [
    { id: 'startup', label: 'Startup hero' },
    { id: 'idle', label: 'Idle' },
    { id: 'working', label: 'Working' },
    { id: 'dance', label: 'Dance' },
    { id: 'drag', label: 'Drag' },
    { id: 'sleepy', label: 'Sleepy' },
    { id: 'milestone', label: 'Milestone' },
    { id: 'custom', label: 'Custom' },
    { id: 'idle-common', label: 'Idle — common tier' },
    { id: 'idle-uncommon', label: 'Idle — uncommon tier' },
    { id: 'idle-rare', label: 'Idle — rare tier' },
    { id: 'recovery-water', label: 'Recovery — water break' },
    { id: 'recovery-sit', label: 'Recovery — sit down' },
    { id: 'recovery-calm', label: 'Recovery — seated calm' },
    { id: 'recovery-drink', label: 'Recovery — seated drink' },
    { id: 'recovery-blink', label: 'Recovery — seated blink' },
    { id: 'recovery-breath', label: 'Recovery — seated breathing' },
    { id: 'recovery-getup', label: 'Recovery — get up' },
  ];
  // Fallbacks only — replaced by status.presets when main provides them.
  var DEFAULT_PRESETS = {
    draft:    { label: 'Draft',    width: 480,  height: 832,  fps: 16, frames: 49,  est: '~2–4 min' },
    standard: { label: 'Standard', width: 720,  height: 1280, fps: 24, frames: 81,  est: '~8–15 min' },
    hero:     { label: 'Hero',     width: 1080, height: 1920, fps: 24, frames: 121, est: '~25–45 min' },
  };
  var BACKEND_LABELS = { wan: 'Wan 2.2', ltx: 'LTX' };
  var ACTIVE_STATUSES = ['queued', 'pending', 'waiting', 'running', 'rendering', 'processing', 'paused'];
  var DONE_STATUSES = ['done', 'complete', 'completed', 'finished', 'success', 'succeeded'];

  var view = {
    status: null,
    states: DEFAULT_STATES.slice(),
    referencePath: null,
    overnightTouched: false,
    refreshTimer: null,
    toastTimer: null,
  };

  /* ---------------- small helpers ---------------- */

  function api(name) {
    var m = window.mocha;
    return (m && typeof m[name] === 'function') ? m[name].bind(m) : null;
  }
  // Call a studio method; resolves {ok, value} / {ok:false, error}. Never throws.
  function call(name) {
    var fn = api(name);
    var args = Array.prototype.slice.call(arguments, 1);
    if (!fn) {
      return Promise.resolve({ ok: false, missing: true, error: 'Studio API not available yet (' + name + ').' });
    }
    try {
      return Promise.resolve(fn.apply(null, args)).then(
        function (value) {
          if (value && typeof value === 'object' && value.ok === false) {
            return { ok: false, value: value, error: value.error || value.message || 'That did not work.' };
          }
          return { ok: true, value: value };
        },
        function (err) { return { ok: false, error: errText(err) }; }
      );
    } catch (err) {
      return Promise.resolve({ ok: false, error: errText(err) });
    }
  }
  function errText(err) {
    if (!err) return 'Something went wrong.';
    return String(err.message || err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
  }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function toast(message, isError) {
    var t = $('toast');
    t.textContent = message;
    t.className = 'toast show' + (isError ? ' error' : '');
    t.hidden = false;
    clearTimeout(view.toastTimer);
    view.toastTimer = setTimeout(function () {
      t.className = 'toast' + (isError ? ' error' : '');
      setTimeout(function () { t.hidden = true; }, 300);
    }, isError ? 5200 : 3400);
  }
  function busy(button, on, label) {
    if (!button) return;
    if (on) {
      button.dataset.label = button.textContent;
      button.disabled = true;
      if (label) button.textContent = label;
    } else {
      button.disabled = false;
      if (button.dataset.label) button.textContent = button.dataset.label;
    }
  }
  function fileUrl(path) {
    if (!path) return null;
    var p = String(path);
    if (/^(file:|blob:|data:|https?:)/i.test(p)) return p;
    p = p.replace(/\\/g, '/');
    if (!p.startsWith('/')) p = '/' + p; // C:/... -> /C:/...
    return 'file://' + p.split('/').map(encodeURIComponent).join('/');
  }
  function baseName(path) {
    if (!path) return '';
    var parts = String(path).split(/[\\/]/);
    return parts[parts.length - 1] || String(path);
  }
  function fmtEta(sec) {
    var s = Number(sec);
    if (!isFinite(s) || s < 0) return null;
    if (s < 60) return '~' + Math.max(1, Math.round(s)) + 's left';
    if (s < 3600) return '~' + Math.round(s / 60) + ' min left';
    var h = Math.floor(s / 3600);
    var m = Math.round((s % 3600) / 60);
    return '~' + h + 'h ' + m + 'm left';
  }
  function fmtDate(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
  }
  function progressPct(job) {
    var p = Number(job && job.progress);
    if (!isFinite(p)) return null;
    if (p <= 1) p = p * 100;
    return Math.max(0, Math.min(100, p));
  }
  function stateLabel(id) {
    for (var i = 0; i < view.states.length; i++) {
      if (view.states[i].id === id) return view.states[i].label;
    }
    return id ? String(id) : 'Custom';
  }
  function titleCase(s) {
    s = String(s || '');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  /* ---------------- status / connection ---------------- */

  function normalizeStates(raw) {
    var out = [];
    var seen = {};
    function add(id, label) {
      if (!id || seen[id]) return;
      seen[id] = true;
      out.push({ id: String(id), label: label || titleCase(String(id).replace(/[-_]/g, ' ')) });
    }
    if (Array.isArray(raw)) {
      raw.forEach(function (s) {
        if (typeof s === 'string') add(s);
        else if (s && typeof s === 'object') add(s.id || s.value || s.name, s.label || s.title);
      });
    }
    // The studio's core states always exist, even if main lists a subset.
    DEFAULT_STATES.forEach(function (s) { add(s.id, s.label); });
    // Keep core order first, extras after.
    var core = DEFAULT_STATES.map(function (s) { return s.id; });
    out.sort(function (a, b) {
      var ai = core.indexOf(a.id); var bi = core.indexOf(b.id);
      if (ai === -1 && bi === -1) return 0;
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    });
    // Restore friendly core labels if main sent bare ids.
    out.forEach(function (s) {
      var match = DEFAULT_STATES.filter(function (d) { return d.id === s.id; })[0];
      if (match && s.label.toLowerCase() === s.id) s.label = match.label;
    });
    return out;
  }

  function presetLabel(id, p) {
    p = p || {};
    var bits = [p.label || titleCase(id)];
    var res = p.resolution || (p.width && p.height ? p.width + '×' + p.height : null);
    if (res) bits.push(res);
    if (p.fps) bits.push(p.fps + 'fps');
    var frames = p.frames != null ? p.frames : p.frameCount;
    if (frames) bits.push(frames + ' frames');
    var est = p.est || p.estimate || p.estLabel ||
      (p.estSec ? fmtEta(p.estSec).replace(' left', '') : null) ||
      (p.estMinutes ? '~' + p.estMinutes + ' min' : null);
    if (est) bits.push(est);
    return bits.join(' · ');
  }

  function fillSelect(select, options, keepValue) {
    var current = keepValue ? select.value : null;
    select.textContent = '';
    options.forEach(function (o) {
      var opt = el('option', null, o.label);
      opt.value = o.id;
      select.appendChild(opt);
    });
    if (current && options.some(function (o) { return o.id === current; })) {
      select.value = current;
    }
  }

  function applyStatus(status) {
    view.status = status || null;
    var pill = $('conn-pill');
    var detail = $('conn-detail');
    var guideCard = $('guide-card');

    if (!status) {
      pill.className = 'pill pill-unknown';
      pill.textContent = 'Studio backend not responding';
      detail.textContent = 'The window is fine — main just has not answered yet.';
      guideCard.hidden = true;
      return;
    }

    if (status.connected) {
      pill.className = 'pill pill-ok';
      pill.textContent = '● ComfyUI connected';
      guideCard.hidden = true;
    } else {
      pill.className = 'pill pill-bad';
      pill.textContent = '○ ComfyUI not connected';
      guideCard.hidden = false;
      $('guide-text').textContent = status.guide ||
        'Start ComfyUI locally (default http://127.0.0.1:8188), make sure the Wan 2.2 / LTX models are installed, then hit Re-check.';
      var missing = Array.isArray(status.missing) ? status.missing : [];
      $('missing-wrap').hidden = missing.length === 0;
      var list = $('missing-list');
      list.textContent = '';
      missing.forEach(function (m) { list.appendChild(el('li', null, String(m))); });
    }

    var detailBits = [];
    if (status.comfyUrl) detailBits.push(status.comfyUrl);
    if (status.backend) detailBits.push('backend: ' + (BACKEND_LABELS[status.backend] || status.backend));
    detail.textContent = detailBits.join(' · ');

    // States + presets from main when provided.
    view.states = normalizeStates(status.states);
    fillSelect($('state-select'), view.states, true);
    syncKeyBackground();
    renderIdlePool(status.idlePool);

    var presets = (status.presets && typeof status.presets === 'object' && Object.keys(status.presets).length)
      ? status.presets : DEFAULT_PRESETS;
    var presetOptions = Object.keys(presets).map(function (id) {
      var p = presets[id];
      return { id: id, label: presetLabel(id, typeof p === 'object' ? p : { label: String(p) }) };
    });
    // Draft / standard / hero first, anything extra after.
    var order = ['draft', 'standard', 'hero'];
    presetOptions.sort(function (a, b) {
      var ai = order.indexOf(a.id); var bi = order.indexOf(b.id);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });
    var hadPreset = $('preset-select').value;
    fillSelect($('preset-select'), presetOptions, true);
    if (!hadPreset && presetOptions.some(function (o) { return o.id === 'standard'; })) {
      $('preset-select').value = 'standard';
    }

    // Overnight settings — never stomp values Coffee is editing.
    var on = status.overnight || {};
    if (!view.overnightTouched) {
      if (typeof on.enabled === 'boolean') $('overnight-enabled').checked = on.enabled;
      if (on.startHour != null) $('overnight-hour').value = on.startHour;
      if (on.idleMin != null) $('overnight-idle').value = on.idleMin;
    }
    var activeNote = $('overnight-active');
    if (on.active) {
      activeNote.hidden = false;
      activeNote.innerHTML = '';
      activeNote.appendChild(el('span', 'ok', '🌙 Overnight rendering is active right now.'));
    } else if (on.enabled) {
      activeNote.hidden = false;
      activeNote.textContent = 'Overnight mode is on — waiting for the start hour + idle time.';
    } else {
      activeNote.hidden = true;
    }
  }

  function refreshStatus() {
    return call('studioStatus').then(function (r) {
      applyStatus(r.ok ? r.value : null);
      return r;
    });
  }

  /* ---------------- queue ---------------- */

  function jobCard(job) {
    var card = el('div', 'job');
    var top = el('div', 'job-top');
    top.appendChild(el('span', 'job-prompt', job.prompt || '(no prompt)'));
    var status = String(job.status || 'queued').toLowerCase();
    var badgeClass = 'badge' +
      (DONE_STATUSES.indexOf(status) !== -1 ? ' good' :
       (status === 'error' || status === 'failed' || status === 'cancelled' ? ' bad' :
        (status === 'paused' ? ' chrome' : '')));
    top.appendChild(el('span', badgeClass, titleCase(status)));
    card.appendChild(top);

    var meta = [stateLabel(job.state)];
    if (job.backend) meta.push(BACKEND_LABELS[job.backend] || job.backend);
    if (job.preset) meta.push(titleCase(job.preset));
    var pct = progressPct(job);
    if (pct != null && ACTIVE_STATUSES.indexOf(status) !== -1) meta.push(Math.round(pct) + '%');
    var eta = fmtEta(job.etaSec);
    if (eta && ACTIVE_STATUSES.indexOf(status) !== -1) meta.push(eta);
    if (job.createdAt) meta.push(fmtDate(job.createdAt));
    card.appendChild(el('div', 'job-meta', meta.join(' · ')));

    if (ACTIVE_STATUSES.indexOf(status) !== -1) {
      var bar = el('div', 'progress' + (pct == null ? ' indeterminate' : ''));
      var fill = el('div');
      if (pct != null) fill.style.width = pct + '%';
      bar.appendChild(fill);
      card.appendChild(bar);
    }
    if (job.error) card.appendChild(el('div', 'job-error', String(job.error)));

    if (ACTIVE_STATUSES.indexOf(status) !== -1 && job.id != null) {
      var row = el('div', 'row tight');
      var cancel = el('button', 'danger', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', function () {
        busy(cancel, true, 'Cancelling…');
        call('studioCancel', job.id).then(function (r) {
          busy(cancel, false);
          if (r.ok) { toast('Job cancelled.'); refreshQueue(); }
          else toast('Could not cancel: ' + r.error, true);
        });
      });
      row.appendChild(cancel);
      card.appendChild(row);
    }
    return card;
  }

  function renderQueue(jobs) {
    var list = $('queue-list');
    list.textContent = '';
    if (!Array.isArray(jobs) || jobs.length === 0) {
      list.appendChild(el('div', 'empty',
        'Queue is empty — Mocha is just vibing. Queue an animation, or grab the overnight preset pack. ☕'));
      return;
    }
    jobs.forEach(function (job) { if (job) list.appendChild(jobCard(job)); });
  }

  function refreshQueue() {
    return call('studioQueue').then(function (r) {
      if (r.ok) renderQueue(r.value);
      else renderQueue([]);
      return r;
    });
  }

  /* ---------------- assignments ---------------- */

  function assignmentClipName(ref) {
    if (!ref) return null;
    if (typeof ref === 'string') return baseName(ref);
    return baseName(ref.outputFile || ref.file || ref.path || '') ||
      ref.prompt || (ref.id != null ? 'clip ' + ref.id : null);
  }

  function renderAssignments(raw) {
    var byState = {};
    if (Array.isArray(raw)) {
      raw.forEach(function (a) {
        if (a && a.state) byState[a.state] = a.clip || a.entry || a;
      });
    } else if (raw && typeof raw === 'object') {
      byState = raw;
    }
    var list = $('assignments-list');
    list.textContent = '';
    view.states.forEach(function (s) {
      var row = el('div', 'assign-row');
      row.appendChild(el('span', 'state-name', s.label));
      var name = assignmentClipName(byState[s.id]);
      var clip = el('span', 'clip-name' + (name ? '' : ' none'),
        name || (s.id === 'startup' ? 'Built-in waking clip (placeholder)' : 'Built-in default'));
      clip.title = name || '';
      row.appendChild(clip);
      if (name) row.appendChild(el('span', 'badge good', 'assigned'));
      list.appendChild(row);
    });
  }

  function refreshAssignments() {
    return call('studioAssignments').then(function (r) {
      renderAssignments(r.ok ? r.value : null);
      return r;
    });
  }

  /* v6.1.4 dance rotation: every dance in her pools, with a checkbox.
   * Unchecking persists config.disabledDances in main, which pushes the
   * new set to the pet — the draw itself lives in the pet renderer. */
  function renderDanceToggles(state) {
    var list = $('dance-list');
    if (!list) return;
    list.textContent = '';
    var dances = state && Array.isArray(state.dances) ? state.dances : null;
    if (!dances) {
      list.appendChild(el('div', 'assign-row',
        'Dance list unavailable — main has not reported it yet.'));
      return;
    }
    var lastGroup = null;
    dances.forEach(function (d) {
      if (d.group !== lastGroup) {
        lastGroup = d.group;
        list.appendChild(el('div', 'dance-group', d.group));
      }
      var row = el('label', 'dance-row' + (d.enabled ? '' : ' off'));
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !!d.enabled;
      box.addEventListener('change', function () {
        call('danceSetDisabled', d.key, !box.checked).then(function (r) {
          renderDanceToggles(r.ok ? r.value : null);
        });
      });
      row.appendChild(box);
      row.appendChild(el('span', null, d.name));
      list.appendChild(row);
    });
  }

  function refreshDanceToggles() {
    return call('danceToggles').then(function (r) {
      renderDanceToggles(r.ok ? r.value : null);
      return r;
    });
  }

  /* v6.3.0 recovery break: one toggle for the whole behavior plus the
   * seven-clip roster with hover previews (the clips ship as built-in
   * assets; main reports their absolute paths). */
  function renderRecovery(state) {
    var wrap = $('recovery-card-body');
    if (!wrap) return;
    wrap.textContent = '';
    if (!state || !Array.isArray(state.clips)) {
      wrap.appendChild(el('div', 'assign-row',
        'Recovery status unavailable — main has not reported it yet.'));
      return;
    }
    var toggleRow = el('label', 'dance-row' + (state.enabled ? '' : ' off'));
    var box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !!state.enabled;
    box.addEventListener('change', function () {
      call('recoverySetEnabled', box.checked).then(function (r) {
        renderRecovery(r.ok ? r.value : null);
      });
    });
    toggleRow.appendChild(box);
    toggleRow.appendChild(el('span', null,
      'Recovery break — after 1–5 min of continuous dancing she grabs her water, sits down to rest, then gets up'));
    wrap.appendChild(toggleRow);
    state.clips.forEach(function (c) {
      var row = el('div', 'assign-row');
      row.appendChild(el('span', 'state-name', c.name));
      row.appendChild(el('span', 'clip-name', c.kind + ' · ' + c.file));
      var url = fileUrl(c.path);
      if (url) {
        var video = document.createElement('video');
        video.src = url;
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.className = 'recovery-preview';
        video.title = 'Hover or click to preview';
        var play = function () { var p = video.play(); if (p && p.catch) p.catch(function () {}); };
        var stop = function () { video.pause(); };
        video.addEventListener('mouseenter', play);
        video.addEventListener('mouseleave', stop);
        video.addEventListener('click', function () { video.paused ? play() : stop(); });
        row.appendChild(video);
      }
      wrap.appendChild(row);
    });
  }

  function refreshRecovery() {
    return call('recoveryState').then(function (r) {
      renderRecovery(r.ok ? r.value : null);
      return r;
    });
  }

  /* v5.5.11 idle pool: rarity tiers the pet's idle animations draw from.
   * Fed by status.idlePool (main computes built-ins + Studio assignment
   * per tier). Empty tiers say so — no fake clips. */
  function renderIdlePool(pool) {
    var list = $('idle-pool-list');
    if (!list) return;
    list.textContent = '';
    if (!Array.isArray(pool) || !pool.length) {
      list.appendChild(el('div', 'assign-row',
        'Idle pool status unavailable — main has not reported it yet.'));
      return;
    }
    pool.forEach(function (t) {
      var row = el('div', 'assign-row');
      row.appendChild(el('span', 'state-name',
        titleCase(t.tier) + ' · ' + (t.weight || 0) + '%'));
      if (t.empty) {
        row.appendChild(el('span', 'clip-name none',
          'EMPTY — assign a render to "Idle — ' + t.tier + ' tier" to fill this tier'));
      } else {
        var names = (t.entries || []).map(function (e) {
          return e.label + (e.source === 'studio' ? ' (Studio)' : '');
        });
        row.appendChild(el('span', 'clip-name', names.join(' · ')));
      }
      list.appendChild(row);
    });
  }

  /* ---------------- history gallery ---------------- */

  function clipCard(entry) {
    var card = el('div', 'clip');
    var url = fileUrl(entry.outputFile);
    if (url) {
      var video = document.createElement('video');
      video.src = url;
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.title = 'Hover or click to preview';
      var play = function () { var p = video.play(); if (p && p.catch) p.catch(function () {}); };
      var stop = function () { video.pause(); };
      video.addEventListener('mouseenter', play);
      video.addEventListener('mouseleave', stop);
      video.addEventListener('click', function () { video.paused ? play() : stop(); });
      video.addEventListener('error', function () {
        var fallback = el('div', 'no-video', 'Preview unavailable — file may have moved.\n' + baseName(entry.outputFile));
        video.replaceWith(fallback);
      }, { once: true });
      card.appendChild(video);
    } else {
      card.appendChild(el('div', 'no-video',
        entry.error ? 'Render failed — see details below.' : 'No output file yet.'));
    }

    var body = el('div', 'clip-body');
    body.appendChild(el('div', 'clip-prompt', entry.prompt || '(no prompt)'));

    var meta = el('div', 'clip-meta');
    meta.appendChild(el('span', 'badge lav', stateLabel(entry.state)));
    if (entry.source === 'import') {
      meta.appendChild(el('span', 'badge blue', '⇩ imported'));
      if (entry.keyStatus === 'alpha') meta.appendChild(el('span', 'badge good', 'transparent'));
      else if (entry.keyStatus === 'keyed') meta.appendChild(el('span', 'badge good', 'keyed'));
      else if (entry.keyStatus === 'key-failed') meta.appendChild(el('span', 'badge bad', 'keying failed — background intact'));
      else if (entry.keyStatus === 'no-ffmpeg') meta.appendChild(el('span', 'badge chrome', 'not keyed (no ffmpeg)'));
    }
    if (entry.backend && entry.source !== 'import') meta.appendChild(el('span', 'badge blue', BACKEND_LABELS[entry.backend] || entry.backend));
    if (entry.preset) meta.appendChild(el('span', 'badge chrome', titleCase(entry.preset)));
    if (entry.approved === true) meta.appendChild(el('span', 'badge good', '✓ approved'));
    if (entry.approved === false) meta.appendChild(el('span', 'badge bad', 'rejected'));
    if (entry.assignedState) {
      meta.appendChild(el('span', 'badge good', '★ ' + stateLabel(entry.assignedState)));
    }
    var when = fmtDate(entry.createdAt);
    if (when) meta.appendChild(el('span', null, when));
    body.appendChild(meta);
    if (entry.error) body.appendChild(el('div', 'job-error', String(entry.error)));

    var actions = el('div', 'clip-actions');
    var approve = el('button', null, '✓ Approve');
    approve.type = 'button';
    approve.disabled = entry.approved === true;
    approve.addEventListener('click', function () {
      busy(approve, true, 'Approving…');
      call('studioApprove', entry.id).then(function (r) {
        busy(approve, false);
        if (r.ok) { toast('Approved — she ate. ✦'); refreshHistory(); }
        else toast('Could not approve: ' + r.error, true);
      });
    });
    var reject = el('button', 'danger', 'Reject');
    reject.type = 'button';
    reject.disabled = entry.approved === false;
    reject.addEventListener('click', function () {
      busy(reject, true, 'Rejecting…');
      call('studioReject', entry.id).then(function (r) {
        busy(reject, false);
        if (r.ok) { toast('Rejected. Back to the drawing board.'); refreshHistory(); refreshAssignments(); }
        else toast('Could not reject: ' + r.error, true);
      });
    });
    actions.appendChild(approve);
    actions.appendChild(reject);
    body.appendChild(actions);

    var assignRow = el('div', 'clip-assign');
    var select = document.createElement('select');
    select.setAttribute('aria-label', 'Assign to state');
    fillSelect(select, view.states, false);
    if (entry.assignedState) select.value = entry.assignedState;
    else if (entry.state && view.states.some(function (s) { return s.id === entry.state; })) {
      select.value = entry.state;
    }
    var assign = el('button', 'ghost', 'Assign');
    assign.type = 'button';
    assign.disabled = !url;
    assign.addEventListener('click', function () {
      var state = select.value;
      busy(assign, true, 'Assigning…');
      call('studioAssign', state, entry.id).then(function (r) {
        busy(assign, false);
        if (r.ok) {
          toast('Assigned to ' + stateLabel(state) + ' — Mocha will use it there now. ☕');
          refreshHistory(); refreshAssignments();
        } else {
          toast('Could not assign: ' + r.error, true);
        }
      });
    });
    assignRow.appendChild(select);
    assignRow.appendChild(assign);
    body.appendChild(assignRow);

    card.appendChild(body);
    return card;
  }

  function renderHistory(entries) {
    var list = $('history-list');
    list.textContent = '';
    if (!Array.isArray(entries) || entries.length === 0) {
      list.appendChild(el('div', 'empty',
        'No renders yet. Your finished animations will land here for approval — queue the preset pack tonight and wake up to a gallery. 🌙'));
      return;
    }
    // Newest first when we can tell.
    var sorted = entries.slice().sort(function (a, b) {
      return (new Date(b.createdAt || 0)) - (new Date(a.createdAt || 0));
    });
    sorted.forEach(function (entry) { if (entry) list.appendChild(clipCard(entry)); });
  }

  function refreshHistory() {
    return call('studioHistory').then(function (r) {
      renderHistory(r.ok ? r.value : []);
      return r;
    });
  }

  function refreshAll() {
    return refreshStatus().then(function () {
      return Promise.all([refreshQueue(), refreshHistory(), refreshAssignments(), refreshDanceToggles(), refreshRecovery()]);
    });
  }
  // Progress events can arrive in bursts — coalesce into one refresh.
  function scheduleRefresh(includeHistory) {
    clearTimeout(view.refreshTimer);
    view.refreshTimer = setTimeout(function () {
      refreshQueue();
      if (includeHistory) { refreshHistory(); refreshAssignments(); }
    }, 250);
  }

  /* ---------------- form actions ---------------- */

  function syncKeyBackground() {
    var isStartup = $('state-select').value === 'startup';
    var box = $('key-background');
    if (isStartup) {
      box.checked = false;
      box.disabled = true;
    } else {
      box.disabled = false;
      if (!box.dataset.touched) box.checked = true;
    }
  }

  function wire() {
    fillSelect($('state-select'), view.states, false);
    $('state-select').value = 'idle';
    fillSelect($('preset-select'), Object.keys(DEFAULT_PRESETS).map(function (id) {
      return { id: id, label: presetLabel(id, DEFAULT_PRESETS[id]) };
    }), false);
    $('preset-select').value = 'standard';
    syncKeyBackground();
    renderQueue([]);
    renderHistory([]);
    renderAssignments(null);

    $('state-select').addEventListener('change', syncKeyBackground);
    $('key-background').addEventListener('change', function () {
      this.dataset.touched = '1';
    });

    $('detect-btn').addEventListener('click', function () {
      var btn = this;
      busy(btn, true, 'Checking…');
      call('studioDetect').then(function (r) {
        busy(btn, false);
        if (r.ok && r.value && typeof r.value === 'object' && 'connected' in r.value) {
          applyStatus(r.value);
          toast(r.value.connected ? 'ComfyUI connected. Let’s render. ✦' : 'Still not connected — check the setup guide.', !r.value.connected);
        } else if (r.ok) {
          refreshStatus().then(function () {
            var connected = view.status && view.status.connected;
            toast(connected ? 'ComfyUI connected. Let’s render. ✦' : 'Still not connected — check the setup guide.', !connected);
          });
        } else {
          toast('Re-check failed: ' + r.error, true);
          refreshStatus();
        }
      });
    });

    $('open-folder-btn').addEventListener('click', function () {
      call('studioOpenFolder').then(function (r) {
        if (!r.ok) toast('Could not open folder: ' + r.error, true);
      });
    });

    $('pick-reference-btn').addEventListener('click', function () {
      var btn = this;
      busy(btn, true, 'Picking…');
      call('studioPickReference').then(function (r) {
        busy(btn, false);
        if (!r.ok) { toast('Could not pick a reference: ' + r.error, true); return; }
        var picked = r.value;
        var path = typeof picked === 'string' ? picked :
          (picked && (picked.path || picked.filePath || picked.referencePath || picked.file));
        if (!path) return; // dialog cancelled — keep current choice quietly
        view.referencePath = path;
        $('reference-name').textContent = baseName(path);
        $('reference-name').title = path;
        $('clear-reference-btn').hidden = false;
        toast('Reference set: ' + baseName(path));
      });
    });

    $('import-btn').addEventListener('click', function () {
      var btn = this;
      busy(btn, true, 'Importing…');
      call('studioImport').then(function (r) {
        busy(btn, false);
        if (!r.ok) {
          // A cancelled picker resolves {ok:false, cancelled:true} —
          // that's not an error, stay quiet.
          if (r.value && r.value.cancelled) return;
          toast('Could not import: ' + r.error, true);
          return;
        }
        var entry = r.value && r.value.entry;
        var name = (entry && entry.originalName) || 'clip';
        if (entry && entry.keyStatus === 'key-failed') {
          toast('Imported ' + name + ' — but keying failed, so its background is intact. It can still be assigned.', true);
        } else if (entry && entry.keyStatus === 'no-ffmpeg') {
          toast('Imported ' + name + ' — ffmpeg is not installed, so it could not be keyed. It can still be assigned.', true);
        } else {
          toast('Imported ' + name + ' — it is in your library below, ready to assign. ⇩');
        }
        refreshHistory();
        refreshAssignments();
      });
    });

    $('clear-reference-btn').addEventListener('click', function () {
      view.referencePath = null;
      $('reference-name').textContent = 'Locked Mocha art';
      $('reference-name').title = '';
      this.hidden = true;
    });

    $('enqueue-btn').addEventListener('click', function () {
      var btn = this;
      var prompt = $('prompt').value.trim();
      if (!prompt) {
        toast('Give Mocha something to do first — the prompt is empty.', true);
        $('prompt').focus();
        return;
      }
      var seedRaw = $('seed').value.trim();
      var seed = seedRaw === '' ? null : Number(seedRaw);
      if (seedRaw !== '' && (!isFinite(seed) || seed < 0)) {
        toast('Seed needs to be a non-negative number (or left blank for random).', true);
        return;
      }
      var state = $('state-select').value;
      var job = {
        prompt: prompt,
        negativePrompt: $('negative').value.trim(),
        negative: $('negative').value.trim(),
        state: state,
        backend: $('backend-select').value,
        preset: $('preset-select').value,
        referencePath: view.referencePath,
        referenceImage: view.referencePath,
        keyBackground: state === 'startup' ? false : $('key-background').checked,
        seed: seed,
      };
      busy(btn, true, 'Queueing…');
      call('studioEnqueue', job).then(function (r) {
        busy(btn, false);
        if (r.ok) {
          toast('Queued for ' + stateLabel(state) + '. She’ll cook in the background. ☕');
          refreshQueue();
        } else {
          toast('Could not queue: ' + r.error, true);
        }
      });
    });

    ['overnight-enabled', 'overnight-hour', 'overnight-idle'].forEach(function (id) {
      $(id).addEventListener('input', function () { view.overnightTouched = true; });
      $(id).addEventListener('change', function () { view.overnightTouched = true; });
    });

    $('save-overnight-btn').addEventListener('click', function () {
      var btn = this;
      var hour = Number($('overnight-hour').value);
      var idle = Number($('overnight-idle').value);
      if (!isFinite(hour) || hour < 0 || hour > 23) {
        toast('Start hour needs to be 0–23.', true);
        return;
      }
      if (!isFinite(idle) || idle < 1) {
        toast('Idle minutes needs to be at least 1.', true);
        return;
      }
      var overnight = {
        enabled: $('overnight-enabled').checked,
        startHour: Math.round(hour),
        idleMin: Math.round(idle),
      };
      busy(btn, true, 'Saving…');
      call('studioSaveConfig', { overnight: overnight }).then(function (r) {
        busy(btn, false);
        if (r.ok) {
          view.overnightTouched = false;
          toast(overnight.enabled
            ? 'Overnight mode saved — renders start at ' + overnight.startHour + ':00 after ' + overnight.idleMin + ' idle minutes. 🌙'
            : 'Overnight mode saved (off).');
          refreshStatus();
        } else {
          toast('Could not save: ' + r.error, true);
        }
      });
    });

    function simpleAction(id, method, okMessage) {
      $(id).addEventListener('click', function () {
        var btn = this;
        busy(btn, true, 'Working…');
        call(method).then(function (r) {
          busy(btn, false);
          if (r.ok) { toast(okMessage); scheduleRefresh(true); refreshStatus(); }
          else toast('That did not work: ' + r.error, true);
        });
      });
    }
    simpleAction('run-now-btn', 'studioRunNow', 'Queue running now — full send. ▶');
    simpleAction('pause-btn', 'studioPause', 'Queue paused. Your GPU thanks you.');
    simpleAction('resume-btn', 'studioResume', 'Queue resumed.');
    simpleAction('preset-pack-btn', 'studioEnqueuePresets',
      'Preset pack queued: hero, coffee run, drag, dance, sleepy, pool, driving. 🌙');

    // Live progress from main.
    if (window.mocha && typeof window.mocha.on === 'function') {
      try {
        window.mocha.on('mocha:studio-progress', function (payload) {
          var status = String((payload && (payload.status || (payload.job && payload.job.status))) || '').toLowerCase();
          var finished = DONE_STATUSES.indexOf(status) !== -1 ||
            status === 'error' || status === 'failed' || status === 'cancelled';
          scheduleRefresh(finished);
        });
        window.mocha.on('mocha:studio-assignments', function (payload) {
          if (payload && typeof payload === 'object') renderAssignments(payload);
          else refreshAssignments();
          refreshHistory();
        });
      } catch (err) { /* event bridge not ready — polling covers us */ }
    }

    // Poll fallback (queue only, so previews/assign selects aren't disturbed).
    setInterval(refreshQueue, 5000);
  }

  wire();
  refreshAll().then(function () {
    if (!api('studioStatus')) {
      toast('Studio backend is not wired up yet — the UI is ready when main is.', true);
    }
  });
})();
