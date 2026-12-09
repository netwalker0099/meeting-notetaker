"""Speech-to-text engines shared by the shim (app.py) and the bench (bench.py).

Every engine takes mono float audio at 16 kHz and returns a dict in one neutral shape:

    {"language": str | None,
     "segments": [{"start": s, "end": s, "text": str,
                   "words": [{"word", "start", "end", "probability"}],
                   # optional, only when the engine really produces them:
                   "avg_logprob": float, "no_speech_prob": float, "compression_ratio": float,
                   "confidence": float}]}

The shim turns that into Vexa's verbose_json (see app.py). Engine packages are imported lazily, inside
load(), so this module imports on any machine (Windows included) and the fake engine needs nothing
beyond the standard library.

Package names, import paths and call signatures were confirmed on 2026-11-30 against:
  parakeet-mlx 0.8.0  - github.com/senstella/parakeet-mlx (README, parakeet_mlx/parakeet.py,
                        alignment.py, audio.py): from_pretrained(repo); get_logmel(mx.array, model.
                        preprocessor_config); model.generate(mel) -> list[AlignedResult];
                        AlignedResult.sentences[].tokens[] with text/start/end/duration/confidence.
  mlx-whisper 0.4.3   - pypi.org/project/mlx-whisper and ml-explore/mlx-examples whisper/mlx_whisper/
                        transcribe.py: transcribe(audio: str | np.ndarray | mx.array, *,
                        path_or_hf_repo=..., temperature=..., condition_on_previous_text=...,
                        initial_prompt=..., word_timestamps=..., **decode_options).
"""
from __future__ import annotations

import math
import threading
import time
import zlib
from typing import Any

SAMPLE_RATE = 16000

PARAKEET_MODELS = {
    "parakeet-tdt-0.6b-v2": "mlx-community/parakeet-tdt-0.6b-v2",  # English only
    "parakeet-tdt-0.6b-v3": "mlx-community/parakeet-tdt-0.6b-v3",  # 25 European languages
}
DEFAULT_PARAKEET_MODEL = PARAKEET_MODELS["parakeet-tdt-0.6b-v2"]
DEFAULT_WHISPER_MODEL = "mlx-community/whisper-large-v3-turbo"

# Constants used when an engine has no real figure (documented in README "Response shaping").
NO_SPEECH_PROB_DEFAULT = 0.0     # Parakeet has no no-speech head; 0.0 never trips the bot's filter
AVG_LOGPROB_DEFAULT = -0.2       # used only when an engine gives neither logprob nor confidence
CONFIDENCE_EPS = 1e-4            # floor before taking log(confidence)


def compression_ratio(text: str) -> float:
    """Whisper's gzip ratio (len(utf8) / len(zlib(utf8))). A loop of repeated words scores high; the
    bot drops a segment above 2.4 (vexa .../whisper/src/confidence.ts)."""
    raw = text.encode("utf-8")
    if not raw:
        return 0.0
    return len(raw) / len(zlib.compress(raw))


def resolve_model(engine: str, model: str | None) -> str | None:
    if engine == "parakeet-mlx":
        if not model:
            return DEFAULT_PARAKEET_MODEL
        return PARAKEET_MODELS.get(model, model)
    if engine == "mlx-whisper":
        if not model or model in ("large-v3-turbo", "whisper-large-v3-turbo"):
            return DEFAULT_WHISPER_MODEL
        return model
    return model


class Engine:
    """Base class. One instance holds one model; callers serialise calls (see `lock`)."""

    name = "base"
    device = "cpu"
    needs_numpy = True

    def __init__(self, model: str | None = None):
        self.model = model
        self.loaded = False
        # MLX evaluates on one GPU stream per process and its thread-safety for concurrent
        # evaluation from several Python threads is not something we rely on: in-process engines
        # are called one at a time. The shim runs them on a one-thread executor; the bench takes
        # this lock unless --no-engine-lock is given.
        self.lock = threading.Lock()

    def load(self) -> None:
        self.loaded = True

    def transcribe(self, audio, *, language: str | None = None, prompt: str | None = None,
                   word_timestamps: bool = True) -> dict[str, Any]:
        raise NotImplementedError


class FakeEngine(Engine):
    """Sleeps `delay_s + per_audio_s * audio_seconds` and returns placeholder words. No audio content
    is ever looked at beyond its length, so it is safe for tests and for exercising concurrency."""

    name = "fake"
    device = "fake"
    needs_numpy = False

    def __init__(self, model: str | None = None, delay_s: float = 0.05, per_audio_s: float = 0.0):
        super().__init__(model or "fake")
        self.delay_s = delay_s
        self.per_audio_s = per_audio_s
        self.lock = _NullLock()  # a sleep needs no serialising, so fake runs truly concurrent

    def transcribe(self, audio, *, language=None, prompt=None, word_timestamps=True):
        seconds = len(audio) / SAMPLE_RATE
        time.sleep(self.delay_s + self.per_audio_s * seconds)
        segments = []
        t = 0.0
        while t + 0.5 <= seconds:
            end = min(seconds, t + 2.5)
            words, w = [], t
            while w + 0.4 <= end:
                words.append({"word": " lorem", "start": round(w, 3), "end": round(w + 0.4, 3),
                              "probability": 0.9})
                w += 0.5
            text = "".join(x["word"] for x in words) or " lorem"
            segments.append({"start": round(t, 3), "end": round(end, 3), "text": text,
                             "words": words if word_timestamps else [], "confidence": 0.9})
            t = end
        return {"language": language, "segments": segments}


class _NullLock:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _words_from_tokens(tokens) -> list[dict[str, Any]]:
    """Merge Parakeet sub-word tokens into words. A token whose text starts with a space (or the
    SentencePiece marker) begins a new word; word probability is the mean token confidence."""
    words: list[dict[str, Any]] = []
    cur = None
    for tok in tokens:
        text = str(getattr(tok, "text", ""))
        start = float(getattr(tok, "start", 0.0))
        end = float(getattr(tok, "end", 0.0) or start + float(getattr(tok, "duration", 0.0)))
        conf = float(getattr(tok, "confidence", 1.0))
        text = text.replace("▁", " ")
        if cur is None or text.startswith(" "):
            if cur is not None:
                words.append(cur)
            cur = {"word": text if text.startswith(" ") else " " + text, "start": start, "end": end,
                   "_c": [conf]}
        else:
            cur["word"] += text
            cur["end"] = end
            cur["_c"].append(conf)
    if cur is not None:
        words.append(cur)
    for w in words:
        c = w.pop("_c")
        w["probability"] = sum(c) / len(c)
        w["start"] = round(w["start"], 3)
        w["end"] = round(w["end"], 3)
    return [w for w in words if w["word"].strip()]


class ParakeetMlxEngine(Engine):
    """NVIDIA Parakeet TDT 0.6B on MLX via parakeet-mlx. Encodes only the audio it is given (no 30 s
    padding). It takes no language or prompt: v2 is English only, v3 detects among 25 languages."""

    name = "parakeet-mlx"
    device = "mlx"

    def __init__(self, model: str | None = None, dtype: str = "bfloat16"):
        super().__init__(resolve_model("parakeet-mlx", model))
        self.dtype_name = dtype
        self._model = None

    def load(self) -> None:
        import mlx.core as mx  # noqa: F401  (lazy: Apple Silicon only)
        from parakeet_mlx import from_pretrained
        from parakeet_mlx.audio import get_logmel

        self._mx = mx
        self._get_logmel = get_logmel
        self._dtype = getattr(mx, self.dtype_name)
        self._model = from_pretrained(self.model)
        self.loaded = True
        import numpy as np
        self.transcribe(np.zeros(SAMPLE_RATE, dtype=np.float32))  # warm-up: compile kernels

    def transcribe(self, audio, *, language=None, prompt=None, word_timestamps=True):
        mx = self._mx
        # get_logmel reinterprets the FFT output through the input dtype (mx.view), so the audio must be
        # float32 exactly as the library's own load_audio() provides it; a bfloat16 input doubles the
        # bin count and the mel matmul fails. The dtype option therefore applies to the model only.
        x = mx.array(audio).astype(mx.float32)
        mel = self._get_logmel(x, self._model.preprocessor_config)
        result = self._model.generate(mel)[0]
        segments = []
        for sent in result.sentences:
            tokens = list(sent.tokens)
            confs = [float(getattr(t, "confidence", 1.0)) for t in tokens]
            seg: dict[str, Any] = {
                "start": round(float(sent.start), 3),
                "end": round(float(sent.end), 3),
                "text": " " + str(sent.text).strip(),
                "words": _words_from_tokens(tokens) if word_timestamps else [],
            }
            if confs:
                seg["confidence"] = sum(confs) / len(confs)
                seg["token_logprob"] = sum(math.log(max(c, CONFIDENCE_EPS)) for c in confs) / len(confs)
            segments.append(seg)
        return {"language": None, "segments": segments}


class MlxWhisperEngine(Engine):
    """Whisper large-v3-turbo on MLX via mlx-whisper, greedy (mlx-whisper has no beam search),
    temperature 0 only, no conditioning on previous text: the closest MLX match to Vexa's unit."""

    name = "mlx-whisper"
    device = "mlx"

    def __init__(self, model: str | None = None):
        super().__init__(resolve_model("mlx-whisper", model))

    def load(self) -> None:
        import mlx_whisper
        import numpy as np

        self._mlx_whisper = mlx_whisper
        self.loaded = True
        self.transcribe(np.zeros(SAMPLE_RATE, dtype=np.float32), language="en")  # loads + warms up

    def transcribe(self, audio, *, language=None, prompt=None, word_timestamps=True):
        out = self._mlx_whisper.transcribe(
            audio,
            path_or_hf_repo=self.model,
            temperature=0.0,
            condition_on_previous_text=False,
            initial_prompt=prompt or None,
            word_timestamps=word_timestamps,
            language=language or None,
            verbose=None,
        )
        segments = []
        for s in out.get("segments", []):
            segments.append({
                "start": float(s.get("start", 0.0)),
                "end": float(s.get("end", 0.0)),
                "text": s.get("text", ""),
                "avg_logprob": s.get("avg_logprob"),
                "no_speech_prob": s.get("no_speech_prob"),
                "compression_ratio": s.get("compression_ratio"),
                "words": [{"word": w.get("word", ""), "start": float(w.get("start", 0.0)),
                           "end": float(w.get("end", 0.0)), "probability": float(w.get("probability", 0.0))}
                          for w in (s.get("words") or [])] if word_timestamps else [],
            })
        return {"language": out.get("language"), "segments": segments}


IN_PROCESS_ENGINES = ("parakeet-mlx", "mlx-whisper", "fake")


def make_engine(name: str, model: str | None = None, **kw) -> Engine:
    if name == "fake":
        return FakeEngine(model, delay_s=float(kw.get("fake_delay_s", 0.05)),
                          per_audio_s=float(kw.get("fake_per_audio_s", 0.0)))
    if name == "parakeet-mlx":
        return ParakeetMlxEngine(model, dtype=kw.get("parakeet_dtype", "bfloat16"))
    if name == "mlx-whisper":
        return MlxWhisperEngine(model)
    raise ValueError(f"unknown engine {name!r}; choose one of {', '.join(IN_PROCESS_ENGINES)}")
