#!/usr/bin/env python3
"""TTS sidecar — Kokoro-82M, pluggable backend: mlx (Apple Metal), torch (CUDA/CPU), onnx.

Backend: --backend <name> or AIBROKER_TTS_BACKEND (default mlx). Imports are lazy,
so each venv only needs its own packages. The socket protocol is the same for all.

The daemon spawns this with the cached venv interpreter (`-I`) and talks to it
over 127.0.0.1 TCP: one JSON request per line, streamed PCM back. The model is
loaded once and warmed up at start, so requests answer in ~100 ms instead of
the ~4.5 s cold cost of the kokoro-js CPU path.

Protocol (all frames newline-delimited JSON):
  request : {"text": str, "voice": "bm_fable", "speed": 1.0, "lang": "en|de|fr|pl"}   (one line; lang optional)
  response: {"ok": true, "sample_rate": 24000}                  (header line)
            {"chunk_b64": "<int16 mono PCM>"}                   (0..n lines)
            {"done": true}                                      (final line)
  error   : {"error": "..."}                                   (instead of header)

Each sentence is generated separately (same segmentation the CPU path uses, so
voice quality and pauses match), with a silence gap between sentences. Chunks
are flushed as soon as generation yields them, so the client starts playing on
the first chunk.
"""

import base64
import json
import math
import os
import re
import sys
import time

MODEL_ID = "mlx-community/Kokoro-82M-bf16"
WARM_TEXT = "The report is ready, and the numbers on the hard set changed quite a lot overnight."

ABBREVIATIONS = {
    "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "e.g", "i.e",
    "inc", "ltd", "no", "approx", "fig", "u.s", "a.m", "p.m",
}


def ends_with_abbreviation(s: str) -> bool:
    import re
    m = re.search(r"([A-Za-z][A-Za-z.]*)\.$", s)
    if not m:
        return False
    w = m.group(1).lower()
    return w in ABBREVIATIONS or re.fullmatch(r"[a-z]", w)


def split_into_sentences(text: str, max_chars: int = 300):
    """Mirror of tts.ts splitIntoSentences: sentence chunks ≤ max_chars."""
    flat = " ".join(text.split())
    if not flat:
        return []
    sentences = []
    cur = ""
    for tok in flat.split():
        cur = f"{cur} {tok}" if cur else tok
        import re
        if re.search(r'[.!?]["\')\]]*$', tok) and not (
            tok.endswith(".") and ends_with_abbreviation(tok)
        ):
            sentences.append(cur)
            cur = ""
    if cur:
        sentences.append(cur)
    return [s for s in sentences if s]


def lang_code(voice: str) -> str:
    """Voice prefix maps to mlx-audio's lang_code: a* → American, b* → British."""
    v = voice.lower().strip()
    if v.startswith("a"):
        return "a"
    if v.startswith("b"):
        return "b"
    return "a"


PIPER_DIR = os.path.join(os.path.expanduser("~"), ".cache", "aibroker-tts", "piper")
PIPER_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/main"
_piper_voices = {}
_warned = set()


def warn_once(key: str, msg: str) -> None:
    if key not in _warned:
        _warned.add(key)
        print(f"tts-sidecar: {msg}", file=sys.stderr, flush=True)


def piper_voice(name: str):
    """Load (downloading on first use) a Piper voice like 'thorsten-medium' or 'de_DE-thorsten-medium'."""
    if name in _piper_voices:
        return _piper_voices[name]
    full = name if "_" in name.split("-")[0] else {**{k: "de_DE-" for k in ("thorsten", "thorsten_emotional", "kerstin", "ramona", "eva_k", "karlsson", "pavoque")}, **{k: "pl_PL-" for k in ("darkman", "gosia", "mc_speech")}}.get(name.split("-")[0], "") + name
    m = re.fullmatch(r"([a-z]{2})_([A-Z]{2})-([a-z0-9_]+)-([a-z_]+)", full)
    if not m:
        raise RuntimeError(f"bad piper voice name {name!r}")
    lang, region, speaker, quality = m.groups()
    os.makedirs(PIPER_DIR, exist_ok=True)
    onnx = os.path.join(PIPER_DIR, full + ".onnx")
    for suffix in (".onnx", ".onnx.json"):
        dest = os.path.join(PIPER_DIR, full + suffix)
        if not os.path.exists(dest) or os.path.getsize(dest) == 0:
            import urllib.request
            url = f"{PIPER_BASE}/{lang}/{lang}_{region}/{speaker}/{quality}/{full}{suffix}"
            print(f"tts-sidecar: downloading {url}", file=sys.stderr, flush=True)
            urllib.request.urlretrieve(url, dest + ".part")
            os.replace(dest + ".part", dest)
        if not os.path.exists(dest) or os.path.getsize(dest) == 0:
            raise RuntimeError(f"piper voice file missing: {dest}")
    from piper import PiperVoice  # lazy: only needs piper-tts in the venv

    v = PiperVoice.load(onnx)
    _piper_voices[name] = v
    return v


def piper_generate(text: str, voice: str, speed: float, out_rate: int):
    """Yield float32 mono arrays at out_rate."""
    import numpy as np

    v = piper_voice(voice)
    try:
        from piper import SynthesisConfig
        cfg = SynthesisConfig(length_scale=1.0 / speed)
    except Exception:
        cfg = None
    for ch in v.synthesize(text, cfg) if cfg else v.synthesize(text):
        a = np.asarray(ch.audio_float_array, dtype=np.float32).reshape(-1)
        sr = int(ch.sample_rate)
        if sr != out_rate and a.shape[-1] > 0:
            from math import gcd
            from scipy.signal import resample_poly
            g = gcd(out_rate, sr)
            a = resample_poly(a, out_rate // g, sr // g).astype(np.float32)
        if a.shape[-1] > 0:
            yield a


class Backend:
    """A loaded Kokoro model. generate() yields float32 mono numpy arrays."""

    sample_rate = 24000

    def load(self) -> None:
        raise NotImplementedError

    def generate(self, text: str, voice: str, speed: float, lang: str):
        raise NotImplementedError


class MlxBackend(Backend):
    def load(self) -> None:
        from mlx_audio.tts.utils import load_model  # lazy: only in the mlx venv

        self.model = load_model(MODEL_ID)
        self.sample_rate = int(getattr(self.model, "sample_rate", 24000))

    def generate(self, text, voice, speed, lang):
        for r in self.model.generate(text=text, voice=voice, speed=speed, lang_code=lang):
            a = getattr(r, "audio", None)
            if a is not None and a.shape[-1] > 0:
                import numpy as np
                yield np.array(a, dtype=np.float32).reshape(-1)


class TorchBackend(Backend):
    def load(self) -> None:
        import torch  # lazy: only in the torch venv
        from kokoro import KPipeline

        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.pipelines = {}
        self.KPipeline = KPipeline
        self._pipeline("a")

    def _pipeline(self, lang):
        if lang not in self.pipelines:
            self.pipelines[lang] = self.KPipeline(lang_code=lang, repo_id="hexgrad/Kokoro-82M", device=self.device)
        return self.pipelines[lang]

    def generate(self, text, voice, speed, lang):
        import numpy as np
        for _gs, _ps, audio in self._pipeline(lang)(text, voice=voice, speed=speed):
            if audio is not None and len(audio) > 0:
                yield np.asarray(audio, dtype=np.float32).reshape(-1)


class OnnxBackend(Backend):
    def load(self) -> None:
        from huggingface_hub import snapshot_download
        from kokoro_onnx import Kokoro  # lazy: only in the onnx venv

        d = snapshot_download("onnx-community/Kokoro-82M-v1.0-ONNX")
        self.kokoro = Kokoro(os.path.join(d, "onnx", "model.onnx"), os.path.join(d, "voices.bin"))

    def generate(self, text, voice, speed, lang):
        samples, sr = self.kokoro.create(text, voice=voice, speed=speed, lang="en-gb" if lang == "b" else "en-us")
        self.sample_rate = int(sr)
        if len(samples) > 0:
            import numpy as np
            yield np.asarray(samples, dtype=np.float32).reshape(-1)


BACKENDS = {"mlx": MlxBackend, "torch": TorchBackend, "onnx": OnnxBackend}


def pick_backend() -> Backend:
    name = os.environ.get("AIBROKER_TTS_BACKEND", "mlx")
    if "--backend" in sys.argv:
        i = sys.argv.index("--backend")
        if i + 1 < len(sys.argv):
            name = sys.argv[i + 1]
    name = name.lower().strip()
    if name not in BACKENDS:
        print(f"tts-sidecar: unknown backend {name!r} (mlx|torch|onnx)", file=sys.stderr)
        sys.exit(2)
    return BACKENDS[name]()


def main() -> None:
    port = int(os.environ.get("AIBROKER_TTS_SIDECAR_PORT", "0"))
    if port <= 0:
        print("tts-sidecar: AIBROKER_TTS_SIDECAR_PORT not set", file=sys.stderr)
        sys.exit(2)

    t0 = time.time()
    backend = pick_backend()
    backend.load()
    sample_rate = backend.sample_rate
    print(f"tts-sidecar: loaded {MODEL_ID} in {1000*(time.time()-t0):.0f} ms", file=sys.stderr, flush=True)

    # Warm-up: the first Metal generate pays kernel compilation (~8 s).
    t0 = time.time()
    n = 0
    for a in backend.generate(WARM_TEXT, "bm_fable", 1.0, "b"):
        n += int(a.shape[-1])
    print(f"tts-sidecar: warm-up {n} samples in {1000*(time.time()-t0):.0f} ms", file=sys.stderr, flush=True)

    import socketserver

    class Handler(socketserver.StreamRequestHandler):
        def send(self, obj: dict) -> None:
            self.wfile.write((json.dumps(obj) + "\n").encode("ascii"))
            self.wfile.flush()

        def handle(self) -> None:
            line = self.rfile.readline()
            if not line:
                return
            try:
                req = json.loads(line)
                text = str(req.get("text", ""))
                # The configured English voice (AIBROKER_TTS_VOICE_EN / AIBROKER_TTS_VOICE)
                # is passed in by the daemon; this env default only applies if it was omitted.
                voice = str(req.get("voice", os.environ.get("AIBROKER_DEFAULT_TTS_VOICE", "bm_fable")))
                req_lang = str(req.get("lang", "en")).lower()
                speed = float(req.get("speed", 1.0))
                if not math.isfinite(speed) or speed <= 0:
                    speed = 1.0
            except Exception as e:
                self.send({"error": f"bad request: {e}"})
                return

            sentences = split_into_sentences(text)
            if not sentences:
                self.send({"ok": True, "sample_rate": sample_rate})
                self.send({"done": True})
                return

            lang = lang_code(voice)
            engine = "kokoro"
            if req_lang == "fr":
                # Full Piper names ("fr_FR-tom-medium") route to Piper; Kokoro
                # names (ff_siwis, f*) stay on Kokoro.
                # Piper names are case-sensitive on disk (fr_FR-…): match as given.
                if re.fullmatch(r"fr_[A-Z]{2}-[a-z0-9_]+-[a-z_]+", voice.strip()):
                    try:
                        piper_voice(voice)
                        engine = "piper"
                    except Exception as e:
                        warn_once("fr", f"piper unavailable for fr ({e}); falling back to Kokoro ff_siwis")
                        voice = "ff_siwis"
                        lang = "f"
                else:
                    lang = "f"
                    if not voice.lower().startswith("f"):
                        voice = "ff_siwis"
            elif req_lang != "en":  # any other language: Piper voice (de, pl, es, ...)
                try:
                    piper_voice(voice)
                    engine = "piper"
                except Exception as e:
                    warn_once(req_lang, f"piper unavailable for {req_lang} ({e}); falling back to English Kokoro")
                    # Fall back to the configured English voice (env default set by the
                    # daemon), not a hard-coded one.
                    voice = os.environ.get("AIBROKER_DEFAULT_TTS_VOICE", "bm_fable")
                    lang = lang_code(voice)
            try:
                self.send({"ok": True, "sample_rate": sample_rate})
                gap = int(sample_rate * 0.25)
                for i, s in enumerate(sentences):
                    if i > 0:
                        self.send({"chunk_b64": base64.b64encode(bytes(gap * 2)).decode("ascii")})
                    gen = piper_generate(s, voice, speed, sample_rate) if engine == "piper" else backend.generate(s, voice, speed, lang)
                    for pcm in gen:
                        pcm = pcm.clip(-1.0, 1.0)
                        int16 = (pcm * 32767.0).astype("<i2").tobytes()
                        self.send({"chunk_b64": base64.b64encode(int16).decode("ascii")})
                self.send({"done": True})
            except Exception as e:
                try:
                    self.send({"error": str(e)})
                except Exception:
                    pass

    class Server(socketserver.ThreadingTCPServer):
        allow_reuse_address = True
        daemon_threads = True

    with Server(("127.0.0.1", port), Handler) as srv:
        print("tts-sidecar: ready", file=sys.stderr, flush=True)
        srv.serve_forever()


if __name__ == "__main__":
    main()
