# Changelog

## v6.0.2 — Wear Chain + True Alpha

- **Wear This works again (the headline):** the `mocha:outfit` channel was missing from the preload bridge's listener allowlist, so every wear event from main was silently dropped before it reached the pet — for EVERY outfit, since v5.5.10. Config saved and the quip played, but the pet never swapped. The channel is registered now, a successful wear visibly holds the new outfit's still up for a beat (dances swap straight to the outfit's own dance), and a refused wear is announced in her bubble, not just in the wardrobe window's status line.
- **The black box is actually dead this time:** the v6.0.0 extras-pack WebMs turned out to have a 100%-opaque alpha plane — their re-encode decoded VP9 with ffmpeg's native decoder, which discards WebM alpha side-data and synthesizes a solid alpha channel. (v6.0.1's decode switch was correctly applied; it just can't recover alpha that isn't in the file.) All 36 extras clips were re-encoded from the alpha-bearing masters with the libvpx decoder forced, and every shipped WebM was verified BY DECODING: each file's alpha plane was extracted and measured (real transparency in every file, no exceptions). The turnaround set uses the staged, frame-exact verified encodes.
- **Overwrite guard:** the extras overlay can no longer silently replace a file an earlier pack shipped — extraction now skips same-named entries with a loud log warning, the pack itself is built duplicate-free against the earlier packs, and any overlay replacement is reported in the fetch log.
- **Three more outfits are fully alive:** Cozy Morning, Espresso and Cold Day join the wearable lineup with keyed dance + idle clips and boomerang groove pairs (intro + groove), measured and decode-verified like the original five. That leaves Hot Day, Rainy Day, Sleep Set and Pool Swim still gated on dance renders.

## v6.0.1 — Dance Variety + Black-Box Fix

- **Dance variety (the headline):** dances are now drawn from per-BPM lane pools instead of a fixed map — the mid lane alternates the signature groove and the turnaround (never the same pick twice in a row), and a continuous music session re-draws every ~25 seconds, since playlist gaps never break the session for the old every-3rd-start rule. Manual dances (♪ / Ctrl+Shift+D / tray) draw from the pool too.
- **Black-box fix:** software video decode is now forced. The shipped WebMs carry real alpha (verified frame-by-frame), but the Windows/NVIDIA hardware VP9 decode path drops the alpha channel and shows the clips' hidden black RGB as a solid rectangle. GPU compositing is untouched; only video decode moves to the CPU.
- **Random dance restarts killed:** framing-tag corrections from the background classifier no longer force-restart the playing dance when the clip's playability didn't actually change, and the groove rescue reload now counts genuinely frozen watcher ticks (not wall-clock time, which misfired after PC stalls) and restores the saved position instead of restarting at 0.

## v6.0.0 — The Animation Update

- **Boomerang groove loops (the fix):** the signature dance now plays a short intro once, then hands off to a pre-rendered forward+reversed groove file that loops natively — no timers, no seeks, no twin-element crossfade. The runtime region engine that failed live in v5.5.23 is retired for groove-mapped clips. Dance Room plays the same groove file.
- **Boomerang treatment across the dances:** slow-tier body-roll dance and the Coffee-locked turnaround variant (groove = source frames 46–65) join the signature dance, and all five outfit dances (Pink Satin, Y2K Baddie, Lavender Mini, Baby Blue Chrome, Goth Y2K) ship as intro + boomerang groove pairs.
- **Outfit animation unlock:** every unlocked outfit now ships with its own keyed dance and idle clips, so Wear This outfits animate instead of standing as stills.
- **Signature idle pool:** calm living idle, stretch + yawn, playful locs-flip, coffee sip, fries snack, bubblegum, and the fourth-wall knock + kiss one-shots join the rarity-weighted idle rotation; the slow dance also appears as a rare idle treat.
- **Phone-check sequence:** after 30 minutes away she takes her phone out, stays in the reading loop until you return, puts it away, and greets you with the stretch + yawn.
- **App peek:** when a new regular (non-gaming) app takes focus, she turns around to look at it, then resumes — with a ~40s cooldown.
- **Walk video:** the video walk cycle replaces the sprite walk in wander mode (region looped, mirrored when walking left).

## v5.5.24

- Boomerang groove loop for the signature dance (intro + pre-rendered boomerang groove, native loop, ended-event handoff); Dance Room groove tiers; Release B wiring (app-peek, idle pool, outfit grooves, tier variants).
