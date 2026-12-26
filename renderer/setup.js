'use strict';
const urlEl = document.getElementById('space-url');
const statusEl = document.getElementById('status');

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = cls || '';
}

async function refresh() {
  const s = await window.mocha.setupStatus();
  if (s.bridgeReady) {
    setStatus('✓ Bridge connected — prompts run silently in the background. Close this window, Coffee ☕️', 'ready');
  } else if (s.spaceUrl) {
    setStatus('Space URL saved. If the sign-in window is open, sign in there, then close it and check again.');
  } else {
    setStatus('Not set up yet — paste the space URL above.');
  }
}

document.getElementById('save').addEventListener('click', async () => {
  const res = await window.mocha.setupSave(urlEl.value);
  if (!res.ok) { setStatus(res.error, 'error'); return; }
  setStatus('Saved. Sign in in the window that just opened, then close it (closing only hides the bridge).');
});

document.getElementById('signin').addEventListener('click', async () => {
  const res = await window.mocha.setupSignIn();
  if (!res.ok) setStatus(res.error, 'error');
});

document.getElementById('check').addEventListener('click', refresh);

(async () => {
  const init = await window.mocha.setupInit();
  if (init.spaceUrl) urlEl.value = init.spaceUrl;
  refresh();
  setInterval(refresh, 5000);
})();
