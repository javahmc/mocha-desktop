'use strict';
/* Mocha Wardrobe window — outfits tab + dream journal tab.
 * Bridge (preload.js): wardrobeState(), wardrobeWear(id), dreamsList().
 * All outfits are unlocked; "Wear This" persists config.desktopOutfit in
 * main and fires Mocha's quip in the pet bubble. */
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var api = window.mocha || {};
  function call(name) {
    if (typeof api[name] !== 'function') {
      return Promise.reject(new Error(name + ' unavailable (stale preload?)'));
    }
    return api[name].apply(api, Array.prototype.slice.call(arguments, 1));
  }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ---------------- tabs ---------------- */
  var tabW = $('tab-wardrobe'), tabD = $('tab-dreams');
  var paneW = $('pane-wardrobe'), paneD = $('pane-dreams');
  var dreamsLoaded = false;
  function showTab(which) {
    var dreams = which === 'dreams';
    tabW.classList.toggle('active', !dreams);
    tabD.classList.toggle('active', dreams);
    paneW.hidden = dreams;
    paneD.hidden = !dreams;
    if (dreams && !dreamsLoaded) { dreamsLoaded = true; loadDreams(); }
  }
  tabW.addEventListener('click', function () { showTab('wardrobe'); });
  tabD.addEventListener('click', function () { showTab('dreams'); });

  /* ---------------- wardrobe ---------------- */
  var currentId = null;
  function renderOutfits(state) {
    currentId = state.current;
    $('art-note').textContent = state.artNote || '';
    var cur = (state.outfits || []).filter(function (o) { return o.id === currentId; })[0];
    $('current-name').textContent = cur ? cur.name : currentId;
    var box = $('outfits');
    box.innerHTML = '';
    (state.outfits || []).forEach(function (o) {
      var el = document.createElement('div');
      el.className = 'outfit' + (o.id === currentId ? ' wearing' : '');
      var swatches = (o.swatches || []).map(function (c) {
        return '<span class="swatch" style="background:' + esc(c) + '"></span>';
      }).join('');
      var tags = (o.tags || []).map(function (t) {
        return '<span class="tag">' + esc(t) + '</span>';
      }).join('');
      el.innerHTML =
        '<div class="meta"><span class="name">' + esc(o.name) + '</span>'
        + (o.isNew ? '<span class="badge new">NEW ✦</span>' : '')
        + (o.id === currentId ? '<span class="badge wearing-badge">WEARING</span>' : '')
        + (o.needsDance ? '<span class="badge needs-dance">NEEDS DANCE 🎬</span>' : '')
        + '<div class="desc">' + esc(o.desc) + '</div>'
        + '<div class="palette">' + esc(o.palette) + '</div>'
        + '<div class="swatches">' + swatches + '</div>'
        + '<div style="margin-top:6px">' + tags + '</div></div>';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = o.id === currentId ? 'Wearing ✓'
        : o.needsDance ? 'Needs dance render' : 'Wear This';
      btn.disabled = o.id === currentId || !!o.needsDance;
      btn.addEventListener('click', function () { wear(o, btn); });
      el.appendChild(btn);
      box.appendChild(el);
    });
  }
  function wear(outfit, btn) {
    var status = $('wear-status');
    btn.disabled = true;
    call('wardrobeWear', outfit.id).then(function (res) {
      if (!res || !res.ok) {
        status.innerHTML = '<span class="err">Could not wear that: '
          + esc((res && res.error) || 'unknown error') + '</span>';
        btn.disabled = false;
        return;
      }
      status.innerHTML = '<span class="ok">Wearing ' + esc(outfit.name)
        + ' ✓</span> — her still + idle look just swapped to it. Mocha said: “'
        + esc(res.quip || '') + '”<br><span class="fine">Animated state clips '
        + 'stay Signature until a matching Studio render is assigned.</span>';
      return call('wardrobeState').then(renderOutfits);
    }).catch(function (err) {
      status.innerHTML = '<span class="err">' + esc(err.message) + '</span>';
      btn.disabled = false;
    });
  }
  function loadWardrobe() {
    call('wardrobeState').then(renderOutfits).catch(function (err) {
      $('outfits').innerHTML = '<span class="err">' + esc(err.message) + '</span>';
    });
  }

  /* ---------------- dream journal ---------------- */
  function loadDreams() {
    call('dreamsList').then(function (res) {
      var box = $('dreams');
      var entries = (res && res.entries) || [];
      if (!entries.length) {
        box.innerHTML = '<p class="fine">No dreams yet. The first one lands '
          + 'on the first launch after 3:00am — she has to sleep first. 🌙</p>';
        return;
      }
      box.innerHTML = '';
      entries.forEach(function (e) {
        var el = document.createElement('div');
        el.className = 'dream';
        el.innerHTML = '<span class="date">' + esc(e.date) + '</span>'
          + '<span class="src">' + (e.source === 'ollama'
            ? 'local brain (Ollama)' : 'template banks') + '</span>'
          + '<div class="text">' + esc(e.text) + '</div>';
        box.appendChild(el);
      });
    }).catch(function (err) {
      $('dreams').innerHTML = '<span class="err">' + esc(err.message) + '</span>';
    });
  }

  loadWardrobe();
})();
