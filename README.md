# Mocha Desktop — floating edition ☕️

Mocha as a transparent, always-on-top desktop companion for Windows:
animated (idle / working / making / milestone confetti / waking), draggable,
with a Y2K speech bubble you can type prompts into. Prompts run
**silently in the background** — no browser popping open, no pasting.

> **Assumption:** built for **Windows x64** (Coffee's RTX 3080 / Ryzen 9 PC).
> It was packaged from a Linux VM and has **not** been run on Windows yet —
> first launch is the real test.

## Run it

1. Unzip `MochaDesktop-v51-win32-x64.zip` (v5.1; v1–v5 zips are older builds) anywhere (e.g. `C:\Apps\MochaDesktop`).
2. Run **`MochaDesktop.exe`** inside the unzipped folder.
3. **SmartScreen note:** the build is unsigned, so Windows may show
   "Windows protected your PC." Click **More info → Run anyway**. That's
   expected for a homemade app; signing costs money we are not spending on a
   desktop pet.
4. Mocha appears bottom-right with her waking animation and lives in your
   system tray. A one-time **bridge setup** window opens on first run (see
   below) — after that, launches go straight to floating Mocha.

Run from source instead (needs Node.js on Windows):

```
npm install
npm start
```

Repackage for Windows from any OS:

```
npm run package:win
```

## One-time bridge setup (then fully background)

The app talks to the **Mocha Desktop Avatar space** through a hidden
background window with its own remembered sign-in. Setup happens once:

1. On first launch (or tray → **Bridge setup / reconnect**), paste the
   Mocha Desktop Avatar space URL and hit **Save & open sign-in**.
2. A window opens with the space. Sign into Muse there if asked. When you
   can see the space, **close that window** — closing only hides it; the
   bridge keeps running invisibly and the sign-in is remembered across
   restarts and close-everything sessions.
3. The setup window shows **✓ Bridge connected**. Close it and you're done.

After that, typing in Mocha's speech bubble submits the prompt into the
space silently, she switches to her working animation, and the reply pops
into the bubble with confetti when Mocha-in-chat answers. Nothing opens
visibly. If a reply takes over ~10 minutes, the bubble says it's still
queued and keeps watching.

**Fragility note:** submitting uses the space's action endpoint when it can
be discovered from the page, otherwise it automates the space's prompt box
(DOM automation). If Muse's page layout changes, silent submit can break —
tray → **Show bridge window (debug)** shows exactly what the bridge sees,
and clipboard copy is offered in the bubble as an explicit manual fallback.
It is never the default path, and the app never opens an external browser
on its own. (The **Open Muse** button in the bubble is manual-only.)

There is **no fake AI in this app** — Mocha never invents a reply locally.
Every prompt is also appended to `%APPDATA%\MochaDesktop\prompts.jsonl`
(id + timestamp) as a local backup queue.

Other reply paths, if ever needed:

- **Replies file:** the app watches `replies.json` (default
  `%APPDATA%\MochaDesktop\replies.json`). Drop in `[{id, text}]` entries
  and they appear in the bubble the same way.
- **HTTP bridge:** set `bridgeUrl` in config to `POST /prompts` +
  poll `GET /replies?since=` on your own service. Not needed with the
  space bridge.

## Behavior engine — she lives on your desktop

Not fake consciousness, just a small state machine with local signals —
but she does have a life now:

- **Taskbar perch:** her home spot sits her feet on the taskbar's top edge
  (detected from display work-area geometry; bottom taskbar assumed, other
  edges degrade gracefully to the work-area floor). Tray →
  **Sit on taskbar** sends her home. Resolution/monitor changes re-perch her.
- **Wander mode** (tray toggle, **on by default**, low frequency): every
  few minutes she might get up and stroll along the taskbar (flipping to
  face her direction, gentle bob), pause, stretch, do a confetti dance
  burst, peek from the screen edge, or drop a quip from her perch, then
  wander home. **Mischief level** (Calm / Normal / Feral) controls how
  often. She never wanders while you're typing in the bubble, while a
  prompt is pending, or for a minute after you drag/click her.
- **Desktop awareness (local only, no screenshots):** morning and
  late-night greetings, sleepy after long system idle with a welcome-back
  stretch when you return, and an occasional playful hop if your cursor
  gets too close (rate-limited, subtle).
- **Screen-aware comments — ON by default, with Coffee's explicit consent
  (2026-12-26: "I'm good with the screenshot stuff, you can leave it on,
  just make the button easy to toggle").** At most every ~15 minutes the
  app captures the screen and submits the screenshot through the
  background bridge to Mocha, asking for one short bubble comment about
  what he's doing. That is the only place screenshots go: through the
  bridge into the Mocha Desktop Avatar space, for the comment. Captures
  are never secret — a "✦ peek ✦" cue pops on the bubble at capture
  moment — and never happen while he's typing in the bubble.
  **Easy toggles, three places, all immediate and persisted:**
  1. the **eye button** in the speech bubble header (green dot = on,
     amber = paused, slashed eye = off),
  2. the **tray menu** checkbox "Screen-aware comments (sends screenshots
     to Mocha)",
  3. **`Ctrl+Shift+E`** from anywhere.
  Tray also has **Pause screen comments for 1 hour**. When toggled off or
  paused, the capture API is never touched — no screenshots, period. If
  the bridge isn't connected, the feature stays inert and says so.

Deferred to v2: sitting on other apps' window title bars/edges — that
needs native window enumeration Electron doesn't expose.

## Clean startup & exit

Coffee closes all his programs a lot, so:

- **Single instance:** launching `MochaDesktop.exe` again just summons the
  existing Mocha — never a duplicate pet or duplicate tray icon.
- **Fast clean startup:** straight to floating Mocha in her last
  position/size/state with the waking animation. No setup window on
  relaunch once the bridge is configured (or once you've dismissed it —
  reopen anytime from the tray).
- **Pending prompts survive:** unanswered prompts are saved to disk and
  reply polling resumes on startup. If a reply arrived while she was
  closed, it shows in the bubble with the milestone animation.
- **Full exit:** tray → **Quit Mocha (full exit)**, or `Ctrl+Q` while the
  bubble is focused. Quit flushes position/config/queue to disk, destroys
  the tray icon, unregisters global shortcuts, and closes the hidden
  bridge window — no zombie processes. Merely closing/hiding the pet
  window hides her to the tray; she is still running.
- **Windows shutdown / close-everything:** session-end and before-quit
  handlers flush state synchronously, so position and queue survive even
  when everything closes at once.
- **Start with Windows:** tray toggle, **off by default** — opt in if you
  want her greeting you at login. Persisted in config.

## Controls

| Action | How |
| --- | --- |
| Move her | Drag Mocha or the bubble header |
| Quip + confetti | Click Mocha |
| Menu | Right-click Mocha, or right-click the tray icon |
| Show/hide | Click the tray icon |
| Toggle speech bubble | `Ctrl+Shift+M` (global) |
| Toggle click-through | `Ctrl+Shift+N` (global) or tray menu |
| Send a prompt | Type in the bubble, `Enter` sends, `Shift+Enter` = newline |
| Full exit | Tray → Quit, or `Ctrl+Q` with bubble focused |
| Toggle screen-aware comments | Eye button in bubble, tray checkbox, or `Ctrl+Shift+E` |
| Size S/M/L, always-on-top, start-with-Windows, animation | Tray menu |
| Cycle idle mood profile | `Ctrl+Shift+I` (global) or tray → Ambient Mode → Idle mood |
| Animation Studio / hero replay | Tray menu |

Click-through means clicks pass through Mocha to whatever is behind her —
use the tray icon or `Ctrl+Shift+N` to turn it back off. After 23:00 she
gets sleepy: slower idle + floating Zzz.

## Config

On first run the app creates an editable config at
`%APPDATA%\MochaDesktop\config.json` (tray → **Open config folder**).
Restart Mocha after editing. The `config.json` in the source folder holds
the defaults it seeds from.

```json
{
  "spaceUrl": "",
  "bridgeUrl": "",
  "repliesPath": "",
  "size": "M",
  "alwaysOnTop": true,
  "startWithWindows": false,
  "wander": true,
  "mischief": "normal",
  "screenAware": true
}
```

- `spaceUrl` — Mocha Desktop Avatar space URL (set by bridge setup).
- `bridgeUrl` — optional HTTP bridge base URL. Usually leave empty.
- `repliesPath` — absolute path, or relative to the config folder.
  Empty = `replies.json` in the config folder.
- `size` — `S`, `M`, or `L` starting size (tray changes are remembered
  separately and win after first run).
- `alwaysOnTop` — starting value; tray toggle is remembered.
- `startWithWindows` — login-item toggle; tray changes persist here.
- `wander` / `mischief` — behavior engine on/off and frequency (`calm`/`normal`/`feral`).
- `screenAware` — screenshot comments, default `true` per Coffee's 2026-12-26 consent. Toggle via bubble eye, tray, or `Ctrl+Shift+E`; persists here.

State (position, size, toggles) lives in
`%APPDATA%\MochaDesktop\state.json`; pending prompts in `pending.json`.
Delete `state.json` to reset her to the bottom-right corner.

## Known limits

- **Not tested on Windows.** Packaged from Linux; transparency, tray,
  global shortcuts, login items, and the hidden bridge window use standard
  Electron APIs, but the first real run is on Coffee's PC. The bridge's
  page automation could not be verified against the live space from the
  build VM (no Muse login there) — the debug tray option exists for
  exactly that first-run check.
- **Unsigned build:** SmartScreen warning on first run (see above). No
  custom exe icon either — packaging from Linux without Wine skips the
  Windows resource editor, so the exe carries the default Electron icon.
  The tray icon is Mocha, though.
- Fullscreen games: she is always-on-top at screen-saver level and shows
  on all workspaces; use click-through or hide her from the tray if she's
  photobombing a match.

## Layout

```
main.js            Electron main: pet window, hidden bridge window, tray,
                   shortcuts, prompt queue, clean startup/exit
preload.js         Safe IPC surface for the renderers
renderer/          Bubble + character UI, bridge setup page (no framework)
assets/            Mocha still + RGBA WebM clips (idle/working/making/
                   milestone/waking) + tray icon
config.json        Default config seed
```

## What's new in v2

- **Live activity status** — a status dot + label in the bubble header
  (Idle / Thinking / Making something / Happy / Sleepy / Syncing /
  Disconnected), refreshed about every 10 seconds from the Desktop Avatar
  space's presence and prompt queue. Her animation follows the status when
  she isn't wandering and you aren't typing. Honest limit: this reflects
  the space's presence/queue, not every internal thing Muse is doing.
- **Unread-reply indicator** — if a reply lands while the bubble is hidden
  or the window isn't focused, she gets a pink badge (on her and in the
  bubble header), does a gentle bounce, the tray tooltip shows the count,
  and a Windows notification pops (click it to open the bubble). Opening/
  focusing the bubble clears the badge. Tray → **Notify on reply** toggles
  the Windows notification (on by default).
- **Mini task center** — the **Tasks** button in the bubble expands a
  compact list of queued / on-it prompts and recent replies with status
  chips. Collapsed by default so she stays a pet, not a dashboard.
- **Image input** — drag-and-drop an image onto Mocha, or paste one into
  the prompt box. It shows as a thumbnail chip; on Send the app tries to
  paste it into the space through the bridge and always saves a copy under
  `%APPDATA%\MochaDesktop\attachments\`. If the paste doesn't take, the
  prompt honestly says the image is saved locally and where.
- **Voice draft** — the 🎙 button uses the Web Speech API when Electron's
  Chromium supports it: speak, the transcript lands in the prompt box for
  review, and nothing sends until you hit Send. If speech recognition
  isn't available in the build, the button hides itself. (Electron speech
  recognition can depend on network/Google services and may error; typing
  always works.)

All v1 behavior is preserved: transparent always-on-top pet, taskbar
perch, wander + mischief levels, screen-aware comments ON by default with
eye/tray/Ctrl+Shift+E toggles and pause-for-1-hour, silent background
bridge, single-instance clean startup/exit, prompt-queue survival across
restarts, Ctrl+Shift+M/N/E and Ctrl+Q. Still unsigned, still packaged from
Linux, still **not tested on Windows** — first launch is the real test.

## What's new in v3 — Mocha Ambient (fullscreen sleep mode) 🌙

A separate higher-quality Mocha that fills the whole monitor, made for
leaving up while you sleep. Six 2560×1440 scenes, designed to scale
cleanly on a 32" 1440p/4K display:

1. **Cheeks Squished** — face and palms pressed flat against the inside
   of the monitor glass, breath fog, fourth-wall funny. The hero scene.
2. **Cozy Bedroom Night** — Y2K sleep set, fairy lights, laptop glow.
3. **Pool Day** — floating on a pink ring, sunny and lazy.
4. **Sunset Drive** — passenger seat, city lights passing.
5. **Coffee Shop Morning** — window seat, mug steam, people-watching.
6. **Neon Gaming Night** — LED glow, controller, focused then celebrating.

**Open it:** tray → **Ambient Mode → Open**, or **Ctrl+Shift+A** from
anywhere. The floating pet steps aside; **Esc** or a click in the center
exits back to her. Arrow keys (or clicking the left/right screen edges)
switch scenes manually.

- **Random switching** (on by default, tray or **R** key): crossfades to
  a new scene every ~2–5 minutes, weighted by time of day — pool/coffee/
  drive by day, bedroom/gaming/cheeks at night.
- **Daytime/nighttime detection** from your PC clock: after 20:00 the
  picture warms and dims, deeper after 22:00, deepest after midnight, so
  she doesn't blast your retinas at 2am.
- **Sleep timer** (tray, or **T** key to cycle): off / 30 / 60 / 90
  minutes, then a slow gentle fade to black (burn-in friendly). Any key
  or mouse move wakes her back up.
- **Burn-in safety:** the whole scene drifts a few pixels constantly,
  plus slow breathing/Ken Burns motion and sparkle drift.
- **Clock overlay** (off by default, tray or **C** key): minimal time in
  the corner.
- **Weather tint** (off by default, tray or **W** key): checks Orlando
  weather at most once an hour (cached, fixed city — **no GPS, no
  continuous tracking**) and adds a rain overlay when it's raining. Your
  PC is plugged in, so it costs nothing; it stays off unless you flip it.
- While Ambient is up, wandering and screen-aware screenshots pause —
  she's sleeping, not peeking. Clean exit preserved: closing Ambient
  fully closes that window and returns the pet, no zombies.

**Browser fallback:** `ambient.html` in the app folder runs the same
scenes in any browser — open it, press F11 for fullscreen. Prefs save
in the browser there; in the app they save to config and persist.

Scene motion: see the v3 release notes for which scenes ship as true
looping video vs. high-res animated still (Ken Burns + breathing +
sparkle drift). Either way the still is the poster/fallback, so a scene
never shows black.

### Ambient maximal update (resources unlocked)

Coffee's PC is always on (RTX 3080 / Ryzen 9), so Ambient goes big:

- **10 scenes** — the core six plus **Rainy Window**, **Rooftop City
  Night**, **Beach Sunset**, and **Lofi Study Desk**.
- **Particle overlays** — sparkles, fireflies, steam, or rain streaks
  depending on the scene (and real Orlando rain). **P** toggles.
- **Mouse parallax** — scene layers shift subtly against your cursor.
- **Ambient audio** (off by default, **A** toggles, **+ / −** volume):
  synthesized loops matched to the scene — rain, cafe murmur, ocean
  waves, night crickets. No audio files, generated live, stops cleanly.
- **Weather ON by default** — hourly cached Orlando weather (city-level,
  no GPS, no continuous tracking); rain adds glass-rain + rain sound
  mode. **W** toggles.
- **Multi-monitor** — tray → Ambient Mode → **Display** picks which
  monitor she fills (primary by default).
- GPU-friendly playback: hardware-decoded looping video where a scene
  has one, high-res still + Ken Burns otherwise, canvas particles capped
  at 90.
- **Deferred to v4:** true live-wallpaper mode behind desktop icons.
  That needs the Windows WorkerW shell hack — fragile across Windows
  updates and Explorer restarts, so it was not risked in v3. Fullscreen
  Ambient + sleep timer covers the sleep use case today.
- Screen-aware screenshot comments stay at their existing ~15-minute
  cap; that frequency does not increase without new consent.

## What's new in v4 — music dancing, voice, weather window, gremlin 🎵🐾

Coffee's feature wave ("all of them"), music-reactive dancing first.

### 🎵 Music-reactive dancing (#1)
- **Dance to music** is ON by default; toggle in tray → *Dance to music ♪*
  or **Ctrl+Shift+D**. She listens to your **system audio** (WASAPI loopback
  via Electron's display-media handler — no picker, no prompt in the normal
  case; Windows may show its capture indicator while dancing is on).
- Beat/onset detection + BPM estimation run locally with a Web Audio
  analyser. **Audio is never recorded, stored, or transmitted** — analysis
  only, on this PC, and capture stops the moment dancing toggles off.
- Her dance clip tempo syncs to BPM, bounce scales with bass/energy, drops
  trigger confetti, genre quips appear occasionally. She never dances over
  typing or a pending reply; ~4s of silence eases her back to idle.
- Sources (tray submenu): System audio (loopback) / Microphone /
  Manual BPM + tap-tempo panel. Sensitivity: Chill / Normal / Feral.
- First-run notes: loopback follows the default playback device (switching
  speakers↔headset mid-session may need a dance off/on). Exclusive-mode
  audio apps (some DAWs/games) bypass loopback — use mic/manual there.
  Microphone mode may need Settings → Privacy & security → Microphone →
  "Let desktop apps access your microphone" = On; that toggle can also
  affect loopback on some Windows builds if system audio hears nothing.

### 🗣️ Voice lines
- Short spoken quips (wake greeting, welcome back, reply landed, recruiter
  cannon, sleepy goodnight, music drop, cat parade, rain, golden hour)
  via speechSynthesis, best feminine voice picked automatically.
- Tray toggles: *Voice lines (Mocha talks)*, *Voice quiet hours (11pm–7am)*
  (silent overnight unless you interact). Never talks while you type.
  Synthesis is v1; pre-generated Mocha voice clips can swap in later.

### 🌧️ Weather window
- Hourly Orlando weather (Open-Meteo, city-level, no GPS, cached ≤1 fetch/hr).
- Rain = droplets on glass + fog patch where she draws a heart with her
  finger; storm = rare soft lightning glow (photosensitivity-safe);
  golden-hour tint; clear-night stars. Full effect + °F/°C chip in Ambient
  Mode, subtle over the pet. Tray toggle *Weather window*; `W` key in ambient.

### 🐾 Desktop gremlin
- **Window-edge sitting** (tray toggle, on by default): she occasionally
  perches on your foreground window's title bar, left-of-center, clear of
  min/max/close; hops down when it moves/minimizes/closes or you type.
  Foreground window is probed every ~2s by a hidden PowerShell helper
  (`helpers/foreground-window.ps1`, unpacked next to the app). Window
  titles stay on this PC, renderer-only, never logged or sent anywhere.
- **Icon mischief** (tray): fake prop icons only — real desktop icons are
  never touched. She tiptoes, tips one over, hides behind a folder, peeks.
- **Cursor toy**: tray or **Ctrl+Shift+T** throws a star; she chases your
  cursor until she catches it (confetti). Esc cancels (pet focused).
- **Cat parade** (tray *Cat parade! 🐾*): 8–14 Y2K cats march across with
  confetti — one goth purple cat for Lex. Also fires on replies
  (rate-limited to once per 3 minutes). No mini-Mocha army, per Coffee.

### v4 honest limits
- Still **not tested on real Windows** — packaged from a Linux VM; first
  launch on Coffee's PC is the test (loopback capture, tray, PowerShell
  perch probe, speech voices, notifications).
- Cat parade crosses the pet window, not the whole screen (full-screen
  parade would need a separate overlay window).
- Title-bar perch is heuristic (window top edge, left-of-center);
  maximized/custom-chrome windows are skipped or approximate.
- PowerShell one-shot polling costs ~100–300ms CPU per 2s sample while
  the pet is visible and window-edge sitting is on.
- Unsigned build: SmartScreen "More info → Run anyway" once.

## What's new in v5 — use the hardware (RTX 3080 + Ryzen 9) 🔥

Everything below is tray-toggleable, degrades gracefully when the
dependency/hardware is absent, and never breaks v4 behavior. Models and
large binaries download on first use into
`%APPDATA%\MochaDesktop\models\` with progress in the bubble — the zip
stays lean. Nothing auto-installs silently.

### 🗣️ Local voice + "Hey Mocha" wake word (priority)
- Tray → **Set up local voice** once (~320MB: Piper TTS + Amy feminine
  voice + whisper.cpp + base.en/tiny.en models). After that her voice
  lines are synthesized locally by Piper; until then speechSynthesis.
- Mic button = offline whisper dictation into the prompt box (review,
  never auto-send). Optional `small.en` accuracy upgrade via
  `helpers\setup-voice.ps1 -IncludeSmall` + `voiceSttModel: "small.en"`.
- **Wake word** tray toggle, **OFF by default**. When on, a pink
  "Listening for 'Hey Mocha' — local only" pill shows; VAD-gated mic
  chunks are transcribed by whisper-tiny on this PC only, audio is
  never stored or transmitted. Honest cost: ~1–3s latency, occasional
  misses/false hits (it's whisper chunking, not a dedicated spotter).

### 🧠 Local AI brain (Ollama)
- Install Ollama yourself from ollama.com/download (Mocha never
  auto-installs), then `ollama pull qwen2.5:7b` (chat) and optionally
  `ollama pull qwen2.5vl:7b` (screen quips) — or
  `helpers\setup-brain.ps1 -Pull`. Sized for the 3080's 10GB.
- Tray → **Local brain (Ollama)** → model status/picker + cloud/local
  mode. Local replies stream into the bubble labeled **local Mocha**;
  cloud Mocha (bridge, memory + tools) stays the default. Local mode
  screen-aware quips never leave the PC. Local chat logs to
  `local-brain-log.jsonl` in the config folder.

### 🖼️ GPU live wallpaper
- Ambient mode now renders a WebGL shader layer: parallax depth,
  GPU particles (rain/sparkles/fireflies), dynamic time/weather/music
  lighting, cheeks-squished press warp that follows your cursor.
  **G** toggles in ambient; quality/FPS cap in config
  (`wallpaperQuality`, `wallpaperFpsCap` — 144 ready). Falls back to
  classic ambient art/video if WebGL fails.
- Tray → Ambient → **Live wallpaper behind desktop icons (WorkerW)**:
  she becomes the actual desktop wallpaper, icons clickable above her,
  pet still floats. Falls back to fullscreen ambient if the shell
  refuses. Explorer is never killed or restarted.

### 👀 Face tracking (webcam)
- Tray → Ambient → **Face tracking**, or **F** in ambient. **OFF by
  default, every session** — camera starts only from your toggle,
  indicator pill + Windows camera light while on, local only, no
  frames stored or transmitted.
- First toggle downloads the MediaPipe face model (~14MB,
  hash-verified) into `models\mediapipe\`. Her gaze/head follow you,
  lean-in makes the cheeks scene press harder, smile/blink mirroring.

### 🎨 Local image generation (ComfyUI / A1111)
- Run ComfyUI portable (`run_nvidia_gpu.bat`, 127.0.0.1:8188) with an
  SDXL painterly checkpoint, or A1111 with `--api` (127.0.0.1:7860).
  Mocha detects either; she never installs them.
- Tray **New outfit / New ambient scene (local GPU)**, or type
  `new outfit: pink cargo fit` / `new scene: rainy window` in the
  bubble. Locked-look prompt template; LoRA + IP-Adapter reference
  slots in config (`imageGenLora`, `imageGenReferenceImage`,
  `imageGenIpAdapterEnabled`) — prompt alone drifts, LoRA/IP-Adapter
  is the real identity anchor. `workflows\mocha-comfyui.json` ships
  beside the exe. Results save to `generated\`; scenes join ambient
  rotation via `ambient-generated\`.

### 🎮 Playful game commentary
- Tray toggle, **OFF by default**, every ~35s (20–60s submenu).
  Roblox/friendslop couch mode: hype and roasts, **never coaching**,
  GTA spoiler-free hard rule. Manual start/stop in tray; 🎮 chip in
  the bubble, click to stop.
- Route: Ollama vision model locally if present → bridge screenshot
  (only under your existing screen-aware consent) → local quip bank
  with no screenshot. Capture cue flashes before every screenshot;
  pauses while you type or work. Wins fire the cat parade.

### v5 honest limits
- Still **not tested on real Windows** — packaged from a Linux VM.
  First launch on Coffee's PC tests: Piper/whisper binaries, WorkerW
  attach on Win11, MediaPipe camera, Ollama/ComfyUI detection.
- Wake word is whisper-tiny chunking (latency/false hits possible);
  a dedicated keyword spotter is the v5.1 path if it annoys.
- GL wallpaper uses scene stills + shader motion, not scene videos;
  depth is luminance-approximated until depth maps exist.
- Local brain has no tools/memory/job context by design.
- Unsigned build: SmartScreen "More info → Run anyway" once.

## What's new in v5.1 — Voice Lab 🎙️✨

Mocha speaks in a **cloned voice, generated locally on your 3080** with
XTTS-v2. Tray → **Voice Lab** opens the lab window.

### Consent first, always
- A profile can only be created with the **consent confirmation checkbox**
  ticked, and the consent note you write is stored with the profile
  (`%APPDATA%\MochaDesktop\voice-lab\profiles\<id>\profile.json`).
- Only clone a voice whose owner said yes, or a synthetic/licensed voice
  you have rights to. A profile without consent on record can never be
  activated or spoken with, even if config is hand-edited.
- Samples, reference audio, and generated lines **never leave this PC**.
  Delete in the lab removes the whole profile folder — samples and cache
  included.

### Setup (one time, explicit)
1. Tray → **Voice Lab** → **Set up XTTS**. Downloads a self-contained
   Python 3.11 + PyTorch CUDA + Coqui TTS into
   `%APPDATA%\MochaDesktop\models\xtts\` (~3GB), progress in the lab
   window and Mocha's bubble. Nothing system-wide, nothing silent.
   By hand instead: `helpers\setup-xtts.ps1`.
2. The XTTS-v2 model itself (~1.8GB) downloads on first voice use.
   Total first-run footprint: roughly **5–6GB**. A VC++ redistributable
   may be needed if the worker fails to start.
3. **License:** XTTS-v2 weights are Coqui Public Model License (CPML) —
   **non-commercial use**. Personal desktop pet is fine; selling a
   product with this voice is not.

### Making her voice
- **Upload:** drop a wav/mp3/m4a (30s–5min clean speech; 60–120s clones
  best). The lab decodes, trims silence, and normalizes it locally.
- **Record:** script lines one at a time with a live level meter; takes
  are trimmed and stitched into a 60–120s reference. A friend who said
  yes can read the lines straight into your mic.
- **Synthetic route:** describe the voice in ElevenLabs Voice Design
  (e.g. "young Black woman, warm, playful, slightly mischievous,
  homegirl energy"), export ~1 minute of varied lines, upload here and
  mark it synthetic/licensed. The voice belongs to nobody; the clone
  then runs locally forever with no per-line cost.
- Name the profile, tick consent, write the consent note, create. It
  activates immediately and **pre-generates the core quip bank** in the
  background so everyday lines are instant.

### How speaking works
- Voice lines prefer the cloned voice: cache hits are instant, a fresh
  line waits ~1.5s for XTTS and otherwise **Piper covers that line now**
  while XTTS finishes and caches it for next time. Quiet hours, typing
  holds, and the interruption ladder are unchanged.
- Fresh-line latency on the 3080: a few seconds once the model is
  loaded; first line after boot also pays model load. CPU fallback works
  but is much slower (tens of seconds) — cache still saves you.
- Tray toggle **Cloned voice (Voice Lab) for voice lines** turns the
  clone off without deleting anything; Piper/speechSynthesis resume.

### v5.1 honest limits
- Still **not tested on real Windows** — packaged from a Linux VM. First
  run tests the setup script downloads, torch CUDA on the 3080, and the
  worker protocol end to end.
- Clone quality lives and dies by the reference: clean, close-mic,
  varied, expressive 60–120s beats a noisy 5 minutes every time.
- XTTS can occasionally mispronounce or add artifacts on unusual text;
  cached quips are consistent, one-off lines are best-effort.
# v5.2 notes (merged into README on publish)

## Auto-update
Installed builds (NSIS installer from GitHub Releases) update themselves:
check on launch, every 6 hours, and tray → **Check for updates**. Downloads
happen in the background, the bubble announces "update ready", and it
installs on quit (tray toggle **Install updates on quit**) or immediately
via tray → **Restart to update**. Offline / no release yet fails quietly.
Portable/dev builds cannot self-update. Releases are built by
`.github/workflows/release.yml` on `v*` tags (Windows runner, NSIS +
portable + `latest.yml`).

## Music vs sound: dedicated dance mode
She can tell music from random sound now. Full dance (dedicated
`assets/dance.mp4` clip, distinct from the milestone/confetti clip,
tempo-synced to BPM, confetti only on drops) requires ALL of, sustained
for a confirm window:

- **Regular beat**: BPM confidence ≥ 0.45 (median interval stability)
- **Beat density**: ≥ 5–8 detected beats in a 6 s window (sensitivity-scaled)
- **Harmonic/tonal energy** ≥ 0.25 (spectral-peak share, 100 Hz–4 kHz;
  notes/chords concentrate energy, noise/effects spread it flat)
- **Classifier score** `0.45·confidence + 0.25·density + 0.30·tonal`
  ≥ 0.44–0.64 (tray sensitivity: eager → strict)
- Held for **1.8–4.2 s** (sensitivity-scaled) before she commits

Sound effects, voices and notifications that don't pass only get a subtle
idle sway/head-bob — no clip switch. Dance exits after ~4 s with no beat.
Manual BPM / external tempo bypass the classifier (you asked for it).

## Full body / hidden taskbar
With an auto-hidden taskbar (`workArea == bounds`) her legs used to crop
at the screen edge. v5.2 detects that, lifts her perch, clamps the whole
window on-screen, and scales the full character with `object-fit: contain`.
Tray → **Full body (legs visible)** toggles back to the old perch crop.

## Privacy toggles (defaults)
Mic/wake word OFF, webcam face tracking OFF every session, game commentary
OFF, screen-aware ON only by explicit owner consent with eye/tray/shortcut
toggles. Audio/video analysis is local; voice samples and models live in
`%APPDATA%\MochaDesktop\`, never in this repo.

## Setup extras
- Local brain: install Ollama, `ollama pull qwen2.5:7b` (+ `qwen2.5vl:7b` vision)
- Local image gen: ComfyUI portable or A1111 `--api`, SDXL checkpoint
- Voice: tray → Voice Lab (Piper instant voice; XTTS cloned voice from
  consented samples only). **XTTS-v2 weights are Coqui Public Model
  License (CPML) — non-commercial use.**

## Building from source
```
npm install
node scripts/fetch-assets.js   # decodes assets-pack/*.b64 -> assets/
npm start
npm run dist:win               # NSIS installer + portable (Windows)
```
Binary art/video ships as a base64 assets pack so the repo snapshot stays
text-only; ambient clips in the pack are 1920×1080 re-encodes.

## What's new in v5.3 — Animation Studio, hero startup, super-idle 🎬🌙

### 🎬 Animation Studio (tray → Animation Studio)

Mocha's animations can now be rendered on **your own GPU** — no cloud
generation limits. The Studio queues image-to-video renders in a local
**ComfyUI** (http://127.0.0.1:8188) using her locked reference art as the
start frame, so her face/body/style stay hers and only the motion is new.

- **Backends:** Wan 2.2 image-to-video GGUF (quality) and LTX-Video
  (fast). Workflow JSON ships in `workflows/wan22-i2v-gguf.json` and
  `workflows/ltx-video-fast.json`; the app builds the API graph per job.
- **Presets tuned for a 10 GB card (RTX 3080):** draft / standard / hero
  resolutions, fps and frame counts with estimated render times. Expect
  roughly **6–15 min per Wan clip** at standard size and **1–3 min per
  LTX clip** on a 3080 (estimates — first render also loads models).
  40/50-series cards render the same clips faster; quality is the same.
- **Queue + overnight mode:** queue a batch, enable overnight mode, and
  renders run while you're AFK (after the configured hour + idle
  minutes). If you come back / start gaming, the queue pauses and
  resumes later. "Queue overnight preset pack" one-clicks: hero startup,
  coffee run, drag dangle, dance variant, sleepy yawn, pool float,
  seamless driving loop. **Run now** overrides the overnight gate.
- **Review:** render history gallery with previews — approve, reject, or
  assign a clip to a state (startup hero, idle, working, dance, drag,
  sleepy, milestone, custom). Assigned clips swap in live.
- **Transparency:** jobs render on a solid key-color background; if
  `ffmpeg` is on PATH the Studio chroma-keys the result to a transparent
  WebM automatically. Without ffmpeg the clip is assigned as-is with a
  CSS `mix-blend-mode: screen` fallback in the pet window. Startup-hero
  clips keep their scene background (no keying).
- Outputs, queue, history and assignments live in
  `%APPDATA%\MochaDesktop\animations\` and survive restarts.

**ComfyUI setup (one time):** install ComfyUI portable, add the
ComfyUI-GGUF custom node, download the quantized Wan 2.2 / LTX models
listed in the Studio's built-in setup guide (exact filenames + folders),
launch `run_nvidia_gpu.bat`, then open the Studio — it detects ComfyUI
and reports anything missing. Nothing is auto-installed.

### ✦ Hero startup

On launch (tray toggle, replay anytime from tray) she plays a fullscreen
hero sequence — coffee steam, stretch awake, sparkles — then settles
into the floating pet. Click / Esc skips instantly; it can never trap
you. Until you render + assign a startup clip in the Studio, the waking
clip with steam/sparkle particles is the placeholder hero.

### 🌙 AFK super-idle (default ON)

No keyboard/mouse for the configured stretch (tray: 30m / 1h / 90m
default / 2h / off) → sleepy stretch, then fullscreen Ambient Mode
(scenes, random day/night switching, sleep timer and dim respected).
Any input wakes her back to the floating pet with a welcome-back
stretch. Never triggers while typing, a prompt is pending, a game
commentary session is live, or a fullscreen app/game is in front.

### ♪ Music super-idle + idle mood profiles

Music playing continuously (tray: 30–120 min, default 45) while you're
AFK → fullscreen **Dance Party**: hero dancing scene, BPM-synced clip,
music-reactive lighting. Input or the music stopping exits gracefully
back to the pet.

Idle mood profiles (tray → Ambient Mode → Idle mood, or
**Ctrl+Shift+I** to cycle; bubble announces the switch):

- **Auto** — context decides: long music → Dance Party, otherwise Cozy.
- **Dance Party ♪ / Cozy-Sleepy / Ambient Scenes / Cheeks** — manual
  mood overrides auto until you change it.
- **Off** — she never auto-enters ambient.

### v5.3 honest limits

- Studio renders are only as good as the local models + reference;
  Wan/LTX can drift on hands/locs — that's what approve/reject is for.
- ComfyUI integration is verified headlessly with fakes, not against a
  live ComfyUI on the build VM; first real render is on Coffee's PC.
- Fullscreen-app detection is a foreground-window geometry heuristic.
- AFK/music super-idle use system idle time; a video playing with no
  input counts as AFK (that's the point), typing/gaming never trigger.


## v5.4 — Privacy Dashboard, gaming mode, DND, clean close/open

- **Tray → 🔒 Privacy Dashboard**: every sensor on one screen (mic/wake
  word, webcam, screen-aware screenshots with frequency + last capture +
  destination, music analysis, game capture, foreground probe), live
  status dots, local-vs-cloud routing, local processes, data stored on
  this PC with sizes + delete buttons, and a **master pause-all-sensors**
  switch. Changes apply immediately.
- **Gaming performance mode** (default on): a fullscreen game/app drops
  her to near-zero CPU/GPU — wander/perch/music FFT/animations paused, no
  screen peeks, no super-idle — and she resumes cleanly after. Tray shows
  ACTIVE while it's on.
- **Do Not Disturb** (tray or **Ctrl+Shift+Q**): quiet and small, no
  voice/quips/confetti/cat parade/peeks/notification sounds; unread
  replies badge silently; exit bubble summarizes what she held. Schedule
  (quiet hours), auto-DND on fullscreen, and auto-DND when a window title
  looks like an interview/meeting (title checked locally, never stored).
- **Clean close/open**: tray has Hide to tray / **Restart Mocha** /
  **Quit everything** as distinct actions. Quit flushes config, pending
  prompts and the render queue, disposes every module, kills her whole
  child process tree (XTTS, Piper, whisper, PowerShell probes — verified
  empty), releases shortcuts/tray/single-instance lock. Ollama and
  ComfyUI are yours and are never killed. Relaunch restores saved state,
  resumes pending prompts/render queue/voice profile/local brain, no
  repeated setup, hero only if enabled, and a startup health check that
  only speaks up if something actually failed.

- **BPM-tier dancing**: slow (<90) sway/groove, mid (90–125) bounce with
  the existing dance clip, fast (>125) hype/jump. Hysteresis bands + 2.5s
  dwell prevent flicker on boundary tempos; playback rate tempo-syncs
  within each tier; tier changes crossfade. Slow/fast ship as CSS motion
  variants until Animation Studio renders replace them — the overnight
  preset pack now includes `dance-slow`, `dance-mid`, `dance-fast`,
  assignable per tier in Studio.
- **Crash logs + watchdog**: structured rotating logs in
  `%APPDATA%\MochaDesktop\logs` (5 × 1MB), crash-session marker,
  renderer auto-reload and main-process relaunch with backoff (gives up
  after repeated crashes instead of looping), tray **Open logs** +
  **Copy diagnostic bundle** (redacted: no secrets, emails, personal
  paths, or space URL) to paste to Mocha, and a startup bubble +
  notification if the last session crashed.

## v5.5 — transparent dance, full-body geometry, model persistence

- **Dance clip alpha-keyed**: `assets/dance.webm` is a transparent VP9
  WebM (AI segmentation matte, temporal smoothing, magenta despill) —
  no pink stage card/rectangle. Confetti returns as a CSS particle layer.
- **Full-body geometry fix**: window height is now dynamic —
  padding + measured speech-bubble height + aspect-locked character
  stage — and resizes when the bubble opens/closes, size changes, or
  Full body toggles, anchored so her feet stay planted and clamped to
  the work area (hidden taskbar included). Waist-up state clips sit in
  the top of the stage with a legs layer below, so pants + platforms
  are visible. Tray → **Reset window size/position** recovers any
  weird saved bounds. Geometry math is unit-tested at S/M/L on 1080p.
- **Models never re-download**: userData is pinned to
  `%APPDATA%\MochaDesktop` (legacy folders migrated), installed models
  are detected by existence + size validation, setup writes
  `models\setup-state.json` (sizes + SHA-256), downloads resume partial
  `.part` files via HTTP Range, and the bubble shows a **Cancel
  download** button during setup. XTTS setup exits early when already
  installed. Version swaps do not reset any of this.
- **Mechanic update mode**: while an update downloads she goes mechanic
  (wrench + sparks overlay, progress bar in the bubble, "upgrading
  myself…"); when ready she asks "restart me?" with **Restart now /
  Later** — silent badge under DND/gaming, never forced while typing, a
  prompt is pending, or a game is fullscreen. Restart preserves
  state/position; on return she announces the new version + changelog.
  Animation Studio gains a mechanic-update overnight preset.
- **Installed-build fixes**: asset URLs no longer percent-encode the
  Windows drive colon (the invisible-Mocha bug), the still image always
  falls back instead of showing a broken-image icon, legacy
  `%APPDATA%\mocha-desktop` config (bridge spaceUrl) is merged/migrated
  so the bridge survives portable→installed, the hero overlay is fully
  isolated (crash/timeout falls back to the pet and logs), and the NSIS
  installer is per-user/no-admin, prompts to close a running Mocha
  instead of dying with "Can't initialize plug-ins directory", and
  never deletes AppData on uninstall.
- **Quick resize**: drag the pink corner handle, Ctrl+mouse-wheel over
  Mocha, bubble size slider, or tray S/M/L/XL presets. Continuous
  70–160% scale, aspect locked, full body preserved, persisted across
  launches, with live-preview quips.
