'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mocha', {
  init: () => ipcRenderer.invoke('mocha:init'),
  sendPrompt: (payload) => ipcRenderer.invoke('mocha:send-prompt', payload),
  markRead: () => ipcRenderer.send('mocha:read'),
  openMuse: () => ipcRenderer.send('mocha:open-muse'),
  quit: () => ipcRenderer.send('mocha:quit'),
  drag: (dx, dy) => ipcRenderer.send('mocha:drag', { dx, dy }),
  dragEnd: () => ipcRenderer.send('mocha:drag-end'),
  contextMenu: () => ipcRenderer.send('mocha:context-menu'),
  typing: (focused, hasText) => ipcRenderer.send('mocha:typing', { focused, hasText }),
  interacted: () => ipcRenderer.send('mocha:interacted'),
  toggleBubble: () => ipcRenderer.send('mocha:toggle-bubble'),
  reportBubbleHeight: (h) => ipcRenderer.send('mocha:bubble-height', h),
  cancelVoiceSetup: () => ipcRenderer.invoke('mocha:voice-local-cancel-setup'),
  updateRestart: () => ipcRenderer.invoke('mocha:update-restart'),
  updateLater: () => ipcRenderer.invoke('mocha:update-later'),
  resize: (scale, final) => ipcRenderer.send('mocha:resize', { scale, final }),
  // v5 local voice + brain
  voiceLocalStatus: () => ipcRenderer.invoke('mocha:voice-local-status'),
  voiceLocalSetup: (opts) => ipcRenderer.invoke('mocha:voice-local-setup', opts),
  voiceLocalSpeak: (payload) => ipcRenderer.invoke('mocha:voice-local-speak', payload),
  voiceLocalTranscribe: (payload) => ipcRenderer.invoke('mocha:voice-local-transcribe', payload),
  voiceLocalWake: (payload) => ipcRenderer.send('mocha:voice-local-wake', payload),
  voiceLocalState: (payload) => ipcRenderer.send('mocha:voice-local-state', payload),
  voiceEnergy: (payload) => ipcRenderer.send('mocha:voice-energy', payload),
  assetFraming: (payload) => ipcRenderer.send('mocha:asset-framing', payload),
  loopReport: (payload) => ipcRenderer.send('mocha:loop-report', payload),
  // v5.1 Voice Lab (XTTS cloned voice, consented profiles)
  voiceLabStatus: () => ipcRenderer.invoke('mocha:voice-lab-status'),
  voiceLabSetVolume: (payload) => ipcRenderer.invoke('mocha:voice-lab-set-volume', payload),
  voiceLabSetup: (opts) => ipcRenderer.invoke('mocha:voice-lab-setup', opts),
  voiceLabProbe: () => ipcRenderer.invoke('mocha:voice-lab-probe'),
  voiceLabCreateProfile: (payload) => ipcRenderer.invoke('mocha:voice-lab-create-profile', payload),
  voiceLabSetActive: (payload) => ipcRenderer.invoke('mocha:voice-lab-set-active', payload),
  voiceLabDeleteProfile: (payload) => ipcRenderer.invoke('mocha:voice-lab-delete-profile', payload),
  voiceLabSpeak: (payload) => ipcRenderer.invoke('mocha:voice-lab-speak', payload),
  voiceLabPregenerate: (payload) => ipcRenderer.invoke('mocha:voice-lab-pregenerate', payload),
  voiceLabPregenerateAll: () => ipcRenderer.invoke('mocha:voice-lab-pregenerate-all'),
  voiceLabOpen: () => ipcRenderer.invoke('mocha:voice-lab-open'),
  brainStatus: () => ipcRenderer.invoke('mocha:brain-status'),
  brainChat: (payload) => ipcRenderer.invoke('mocha:brain-chat', payload),
  brainRoute: (payload) => ipcRenderer.invoke('mocha:brain-route', payload),
  brainVisionQuip: (payload) => ipcRenderer.invoke('mocha:brain-vision-quip', payload),
  brainAbort: () => ipcRenderer.send('mocha:brain-abort'),
  brainSave: (patch) => ipcRenderer.send('mocha:brain-save', patch),
  // v5 image gen + game commentary
  imageGenRequest: (req) => ipcRenderer.invoke('mocha:image-gen-request', req),
  imageGenStatus: () => ipcRenderer.invoke('mocha:image-gen-status'),
  imageGenDetect: () => ipcRenderer.invoke('mocha:image-gen-detect'),
  imageGenList: () => ipcRenderer.invoke('mocha:image-gen-list'),
  imageGenCancel: (id) => ipcRenderer.send('mocha:image-gen-cancel', id),
  imageGenOpenFolder: () => ipcRenderer.send('mocha:image-gen-open-folder'),
  gameCommentaryState: () => ipcRenderer.invoke('mocha:game-commentary-state'),
  gameCommentaryNow: () => ipcRenderer.invoke('mocha:game-commentary-now'),
  gameCommentaryManual: (action, game) =>
    ipcRenderer.send('mocha:game-commentary-manual', { action, game }),
  gameCommentarySetEnabled: (enabled) =>
    ipcRenderer.send('mocha:game-commentary-set-enabled', !!enabled),
  // v5.3 Animation Studio (local ComfyUI renders + overnight queue)
  studioStatus: () => ipcRenderer.invoke('mocha:studio-status'),
  studioDetect: () => ipcRenderer.invoke('mocha:studio-detect'),
  studioQueue: () => ipcRenderer.invoke('mocha:studio-queue'),
  studioEnqueue: (job) => ipcRenderer.invoke('mocha:studio-enqueue', job),
  studioEnqueuePresets: () => ipcRenderer.invoke('mocha:studio-enqueue-presets'),
  studioCancel: (id) => ipcRenderer.invoke('mocha:studio-cancel', id),
  studioPause: () => ipcRenderer.invoke('mocha:studio-pause'),
  studioResume: () => ipcRenderer.invoke('mocha:studio-resume'),
  studioRunNow: () => ipcRenderer.invoke('mocha:studio-run-now'),
  studioHistory: () => ipcRenderer.invoke('mocha:studio-history'),
  studioApprove: (id) => ipcRenderer.invoke('mocha:studio-approve', id),
  studioReject: (id) => ipcRenderer.invoke('mocha:studio-reject', id),
  studioAssign: (state, id) => ipcRenderer.invoke('mocha:studio-assign', { state, id }),
  studioAssignments: () => ipcRenderer.invoke('mocha:studio-assignments'),
  studioSaveConfig: (patch) => ipcRenderer.invoke('mocha:studio-save-config', patch),
  studioPickReference: () => ipcRenderer.invoke('mocha:studio-pick-reference'),
  studioImport: () => ipcRenderer.invoke('mocha:studio-import'),
  studioOpen: () => ipcRenderer.invoke('mocha:studio-open'),
  studioOpenFolder: () => ipcRenderer.invoke('mocha:studio-open-folder'),
  // v5.6 ideas-W: wardrobe + dream journal (watch-together is main->pet only)
  wardrobeState: () => ipcRenderer.invoke('mocha:wardrobe-state'),
  wardrobeWear: (id) => ipcRenderer.invoke('mocha:wardrobe-wear', { id }),
  wardrobeOpen: () => ipcRenderer.invoke('mocha:wardrobe-open'),
  // v6.1.4 dance rotation toggles (Studio card)
  danceToggles: () => ipcRenderer.invoke('mocha:dance-toggles'),
  danceSetDisabled: (key, disabled) =>
    ipcRenderer.invoke('mocha:dance-set-disabled', { key, disabled: !!disabled }),
  // v6.3.0 recovery break (Studio card + renderer wander suppression)
  recoveryState: () => ipcRenderer.invoke('mocha:recovery-state'),
  recoverySetEnabled: (enabled) =>
    ipcRenderer.invoke('mocha:recovery-set-enabled', { enabled: !!enabled }),
  recoveryReport: (active) => ipcRenderer.send('mocha:recovery-active', { active: !!active }),
  dreamsList: () => ipcRenderer.invoke('mocha:dreams-list'),
  // v5.3 hero startup overlay
  heroDone: () => ipcRenderer.send('mocha:hero-done'),
  // v5.4 Privacy Dashboard
  privacyStatus: () => ipcRenderer.invoke('mocha:privacy-status'),
  privacySet: (key, value) => ipcRenderer.invoke('mocha:privacy-set', key, value),
  privacyDelete: (id) => ipcRenderer.invoke('mocha:privacy-delete', id),
  // v5 wallpaper/face
  musicEnergy: (e) => ipcRenderer.send('mocha:music-energy', e),
  faceModelEnsure: (onProgress) => {
    const handler = (_e, p) => { if (onProgress) onProgress(p); };
    ipcRenderer.on('mocha:face-model-progress', handler);
    return ipcRenderer.invoke('mocha:face-model-ensure')
      .finally(() => ipcRenderer.removeListener('mocha:face-model-progress', handler));
  },
  // v4 music-reactive dancing
  musicSave: (patch) => ipcRenderer.send('mocha:music-save', patch),
  musicReport: (report) => ipcRenderer.send('mocha:music-state-report', report),
  // v4 desktop gremlin
  gremlinMoveTo: (x, y, durationMs) => ipcRenderer.send('mocha:gremlin-move-to', { x, y, durationMs }),
  gremlinReturnHome: () => ipcRenderer.send('mocha:gremlin-return-home'),
  gremlinPetBounds: () => ipcRenderer.invoke('mocha:gremlin-pet-bounds'),
  gremlinCursor: () => ipcRenderer.invoke('mocha:gremlin-cursor'),
  // Ambient fullscreen window
  ambientInit: () => ipcRenderer.invoke('mocha:ambient-init'),
  ambientExit: () => ipcRenderer.send('mocha:ambient-exit'),
  ambientInput: () => ipcRenderer.send('mocha:ambient-input'),
  ambientSave: (prefs) => ipcRenderer.send('mocha:ambient-save', prefs),
  // Bridge setup window
  setupInit: () => ipcRenderer.invoke('mocha:setup-init'),
  setupSave: (url) => ipcRenderer.invoke('mocha:setup-save', url),
  setupSignIn: () => ipcRenderer.invoke('mocha:setup-signin'),
  setupStatus: () => ipcRenderer.invoke('mocha:setup-status'),
  on: (channel, handler) => {
    const allowed = [
      'mocha:reply', 'mocha:prompt-ack', 'mocha:animate',
      'mocha:bubble', 'mocha:size', 'mocha:layout', 'mocha:update-state', 'mocha:status', 'mocha:restored',
      'mocha:quip', 'mocha:behavior',
      'mocha:screen-aware', 'mocha:capture-cue', 'mocha:activity', 'mocha:unread',
      'mocha:music', 'mocha:foreground-window', 'mocha:gremlin',
      'mocha:voice', 'mocha:voice-config',
      'mocha:voice-local-config', 'mocha:voice-local-progress',
      'mocha:voice-lab-config', 'mocha:voice-lab-progress',
      'mocha:voice-lab-pregenerate',
      'mocha:brain-token', 'mocha:brain-config',
      'mocha:image-gen', 'mocha:game-commentary',
      'mocha:wallpaper-music', 'mocha:wallpaper-cursor', 'mocha:face-toggle',
      'mocha:studio-progress', 'mocha:studio-assignments', 'mocha:hero', 'mocha:perf-mode',
      'mocha:watch', 'mocha:thought', 'mocha:mail', 'mocha:voice-interrupt',
      'mocha:idle-anim-config',
      'mocha:confetti-dots',
      // v6.0.2: 'mocha:outfit' was MISSING from this allowlist since the
      // channel was introduced (v5.5.10) — window.mocha.on() silently
      // dropped every registration, so main's wear events (manual Wear
      // This + the random outfit switcher) reached the pet's
      // webContents but no handler ever ran: config persisted, the
      // quip played, and the pet visibly did nothing. The whole wear
      // chain was dead on every install until this line landed.
      'mocha:outfit',
      // v6.1.4: dance toggle pushes (config.disabledDances) to the pet.
      'mocha:dance-config',
      // v6.3.0: recovery toggle pushes (config.recoveryEnabled) to the pet.
      'mocha:recovery-config',
    ];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => handler(payload));
  },
});
