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
- Config: `~/.aibroker/tts.json` with `backend`, `firstAudioMs`, `installedAt`, `languages` and `voices` (see below).
- Piper voices: `~/.cache/aibroker-tts/piper/<voice>.onnx` and `.onnx.json`; catalog cache `~/.cache/aibroker-tts/piper-voices.json`.

## Setup flags

- `--no-tts`: skip the TTS step.
- `--yes`: install without asking (needed in a non-interactive shell).
- `--dry-run`: print each step as `would run (<label>): <command>`; nothing is executed and `tts.json` is not written.
- `--tts-langs en,de,fr`: languages to speak and understand (English is always included).
- `--tts-voice-<lang> <name>`: voice for one language, e.g. `--tts-voice-de kerstin-low` (also `--tts-voice-de=kerstin-low`).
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

## Languages and voices

After the backend, setup asks which languages to speak and understand. English is always on; the default adds the system locale's language when it is one the runtime detects (de, fr, pl). Every language of Kokoro (en, fr, es, it, pt, hi, ja, zh) and of the official [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices) catalog can be chosen: setup fetches the catalog (`voices.json`) once into the cache and merges it with the curated list.

For each chosen language setup offers a voice, with the current choice as default, and can play a short sample on the local speakers before you decide. Curated voices:

| Language | Voices (default first) |
|----------|------------------------|
| en | bm_fable, af_heart, af_bella, am_adam (Kokoro) |
| de | thorsten-high, thorsten-medium, thorsten_emotional-medium, kerstin-low, ramona-low, eva_k-x_low, karlsson-low, pavoque-low (Piper) |
| fr | ff_siwis (Kokoro), fr_FR-siwis-medium, fr_FR-tom-medium, fr_FR-gilles-low, fr_FR-upmc-medium (Piper) |
| pl | darkman-medium, gosia-medium, mc_speech-medium (Piper) |

Only the Piper voices you chose are downloaded (`.onnx` plus `.onnx.json`, size-checked); Kokoro voices ship with the sidecar. A short name such as `kerstin` is accepted and stored as `kerstin-low`.

The choice lands in `tts.json`:

```json
{ "languages": ["en", "de"], "voices": { "en": "bm_fable", "de": "kerstin-low" } }
```

Precedence at runtime: env keys win, then `tts.json`, then the registry default.

- Voice per language: `AIBROKER_TTS_VOICE_<LANG>` (for example `AIBROKER_TTS_VOICE_DE=de_DE-thorsten-high`), then `voices.<lang>`, then the default.
- Allowed speech-recognition languages: `AIBROKER_STT_LANGS`, then `languages`, then `de,en,fr,pl`.

Spoken-reply language detection currently routes en, de, fr and pl; the other chosen languages are stored, downloaded and understood by speech recognition, and the sidecar speaks any Piper voice it is asked for by name.

`--yes` or a non-interactive shell takes the defaults (or the stored choices when setup is re-run); `--dry-run` prints what would be stored and downloaded.

## Changing the choice later

```
aibroker tts languages                         # show current languages and voices
aibroker tts languages --tts-langs en,de,fr    # change the languages
aibroker tts languages --tts-voice-de kerstin-low
aibroker tts languages --ask                   # walk the questions, current values as defaults
```
