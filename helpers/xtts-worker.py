#!/usr/bin/env python3
"""
Mocha Desktop v5.1 — XTTS-v2 worker (persistent subprocess).

Protocol: JSON lines on stdin/stdout.
  -> {"id": 1, "text": "...", "speakerWav": "C:\\...\\reference.wav",
      "outPath": "C:\\...\\cache\\abc.wav", "language": "en"}
  <- {"type": "progress", "label": "..."}        (model download/load)
  <- {"type": "ready", "device": "cuda"|"cpu"}   (once, after model load)
  <- {"type": "result", "id": 1, "ok": true}
  <- {"type": "result", "id": 1, "ok": false, "error": "..."}

Everything is local: the model downloads once into TTS_HOME
(%APPDATA%\\MochaDesktop\\models\\xtts\\model-cache), reference audio and
generated lines never leave this PC.

License: XTTS-v2 weights are Coqui Public Model License (CPML) —
non-commercial use. COQUI_TOS_AGREED=1 is set by the parent process so
first run doesn't block on an interactive prompt; personal use only.
"""
import json
import os
import re
import sys
import wave


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def split_sentences(text, limit=240):
    """XTTS degrades on very long inputs; chunk on sentence boundaries."""
    parts = re.split(r"(?<=[.!?…])\s+", text.strip())
    chunks, cur = [], ""
    for part in parts:
        if not part:
            continue
        if len(cur) + len(part) + 1 > limit and cur:
            chunks.append(cur)
            cur = part
        else:
            cur = (cur + " " + part).strip()
        while len(cur) > limit:  # one giant sentence: hard-split on spaces
            cut = cur.rfind(" ", 0, limit)
            if cut <= 0:
                cut = limit
            chunks.append(cur[:cut].strip())
            cur = cur[cut:].strip()
    if cur:
        chunks.append(cur)
    return chunks or [text.strip()]


def normalize_wav(path):
    """Loudness-normalize a generated line in place (v5.5.19).

    XTTS output runs hot — Coffee: "loud as hell" (twice, even after the
    -20 target). v5.5.22: target RMS -24 dBFS with a ~-1.5 dBFS peak
    ceiling, applied to every generated line before the result is
    reported (so cached lines are normalized too).
    16-bit PCM only; anything else is left untouched. Never raises."""
    try:
        import array
        import math
        with wave.open(path, "rb") as w:
            params = w.getparams()
            if params.sampwidth != 2 or params.nframes == 0:
                return
            raw = w.readframes(params.nframes)
        samples = array.array("h")
        samples.frombytes(raw)
        if sys.byteorder == "big":
            samples.byteswap()
        if not samples:
            return
        peak = 0
        sumsq = 0.0
        for s in samples:
            a = -s if s < 0 else s
            if a > peak:
                peak = a
            sumsq += float(s) * float(s)
        if peak == 0:
            return
        rms = math.sqrt(sumsq / len(samples))
        gain = (32767.0 * 0.0631) / rms if rms > 0 else 1.0  # -24 dBFS RMS
        gain = min(gain, (32767.0 * 0.84) / peak)           # peak ceiling
        if abs(gain - 1.0) < 0.02:
            return
        for i in range(len(samples)):
            v = int(samples[i] * gain)
            samples[i] = -32768 if v < -32768 else (32767 if v > 32767 else v)
        if sys.byteorder == "big":
            samples.byteswap()
        with wave.open(path, "wb") as w:
            w.setparams(params)
            w.writeframes(samples.tobytes())
    except Exception:
        pass  # normalization must never fail a generated line


def concat_wavs(paths, out_path):
    """Concatenate same-format WAVs (XTTS output is uniform 24kHz mono)."""
    frames = []
    params = None
    for p in paths:
        with wave.open(p, "rb") as w:
            if params is None:
                params = w.getparams()
            frames.append(w.readframes(w.getnframes()))
    with wave.open(out_path, "wb") as w:
        w.setparams(params)
        for f in frames:
            w.writeframes(f)


def main():
    os.environ.setdefault("COQUI_TOS_AGREED", "1")
    emit({"type": "progress",
          "label": "Loading XTTS voice model (first run downloads ~1.8GB)…"})
    try:
        import torch
        from TTS.api import TTS
    except Exception as exc:  # setup incomplete / broken env
        emit({"type": "progress",
              "label": "XTTS imports failed: %s" % exc})
        raise

    device = "cuda" if torch.cuda.is_available() else "cpu"
    tts = TTS(
        model_name="tts_models/multilingual/multi-dataset/xtts_v2",
        progress_bar=False,
    ).to(device)
    emit({"type": "ready", "device": device})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        rid = req.get("id")
        try:
            text = (req.get("text") or "").strip()
            speaker = req.get("speakerWav") or ""
            out_path = req.get("outPath") or ""
            language = req.get("language") or "en"
            if not text or not speaker or not out_path:
                raise ValueError("text, speakerWav and outPath are required")
            if not os.path.isfile(speaker):
                raise ValueError("reference audio not found: %s" % speaker)
            os.makedirs(os.path.dirname(out_path), exist_ok=True)
            chunks = split_sentences(text)
            if len(chunks) == 1:
                tts.tts_to_file(text=chunks[0], speaker_wav=speaker,
                                language=language, file_path=out_path)
            else:
                tmp_paths = []
                for i, chunk in enumerate(chunks):
                    tmp = "%s.part%d.wav" % (out_path, i)
                    tts.tts_to_file(text=chunk, speaker_wav=speaker,
                                    language=language, file_path=tmp)
                    tmp_paths.append(tmp)
                concat_wavs(tmp_paths, out_path)
                for tmp in tmp_paths:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
            normalize_wav(out_path)
            emit({"type": "result", "id": rid, "ok": True})
        except Exception as exc:
            emit({"type": "result", "id": rid, "ok": False,
                  "error": str(exc)[:500]})


if __name__ == "__main__":
    main()
