# TTS backends

`aibroker setup` picks a text-to-speech backend for your machine, installs it if needed, times it and remembers the result.

## Platform detection

| Platform | Backend | Runtime |
|----------|---------|---------|
| Apple Silicon | `mlx` | Metal |
| Linux with `nvidia-smi` | `torch` | CUDA |
| Linux otherwise | `onnx` | CPU |
| Anything else, or any detection failure | `cpu` | bundled kokoro-js, CPU |

## Download sizes (approximate)

| Backend | Download |
|---------|----------|
| `mlx` | ~570 MB |
| `torch` | ~2720 MB |
| `onnx` | ~470 MB |
| `cpu` | nothing to install |

Every Python backend also installs `piper-tts` and `scipy` (~120 MB): German/Polish speech runs Piper inside the sidecar and resamples its output with `scipy.signal.resample_poly`. Without them a fresh install would silently fall back to English for de/pl.

## Files

- Virtualenv: `~/.cache/aibroker-tts/<backend>-venv`
- Config: `~/.aibroker/tts.json` with `backend`, `firstAudioMs` and `installedAt`.

## Setup flags

- `--no-tts`: skip the TTS step.
- `--yes`: install without asking (needed in a non-interactive shell).
- `--dry-run`: print each step as `would run (<label>): <command>`; nothing is executed and `tts.json` is not written.
- `--force`: reinstall even if the detected backend is already stored.

## Doctor

`aibroker doctor` checks the install. `aibroker doctor --remeasure` re-times the TTS backend and updates `firstAudioMs`.

## Override

`AIBROKER_TTS_BACKEND=cpu|mlx|torch|onnx` forces a backend regardless of detection or `tts.json`.

## Sidecar and fallback

Python backends run through the sidecar `tts-sidecar/server.py`. On any error (missing venv, crash, timeout) synthesis falls back to kokoro-js on CPU, so voice replies keep working.

## Languages

Voice replies speak German, French, Polish and English. `src/adapters/kokoro/lang-detect.ts` scores the text against stopword sets and distinctive characters (ä ö ü ß / é è ê à ç / ą ć ę ł ń ó ś ź ż) and picks the majority language; ties, weak signals and very short text fall back to English. The detected `lang` is sent in the sidecar request so the engine picks the right voice:

| Language | Engine | Default voice | Override |
|----------|--------|---------------|----------|
| en | Kokoro (sidecar) | `AIBROKER_TTS_VOICE` / `bm_fable` | `AIBROKER_TTS_VOICE_EN` |
| fr | Kokoro (sidecar) | `ff_siwis` | `AIBROKER_TTS_VOICE_FR` |
| de | Piper | `thorsten-medium` | `AIBROKER_TTS_VOICE_DE` |
| pl | Piper | `darkman-medium` | `AIBROKER_TTS_VOICE_PL` |

Piper voices (de/pl) auto-download to `~/.cache/aibroker-tts/piper/` on first use; they are never committed. A caller-supplied voice is honored for English only; other languages use their configured voice. The CPU kokoro-js fallback speaks everything with an English voice — it cannot synthesize de/fr/pl correctly, so multilingual replies require a sidecar backend (`mlx`, `torch` or `onnx`).

When Piper is unavailable at runtime (missing `piper-tts`/`scipy`, download failure), the sidecar falls back to English Kokoro using the configured English voice (`AIBROKER_TTS_VOICE_EN` / `AIBROKER_TTS_VOICE`, passed to the sidecar as `AIBROKER_DEFAULT_TTS_VOICE`) rather than a hard-coded voice name.

## Measured

- kokoro-js CPU: ~4500 ms to first audio, warm.
- mlx on Metal: ~110 ms per sentence after a 7.9 s first call.
