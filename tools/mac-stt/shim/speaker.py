"""Speaker embeddings for the shim's POST /v1/speaker/embeddings (see app.py and README "Speaker
embeddings").

Every embedder takes mono float32 audio at 16 kHz and returns one fixed-dimension, L2-normalised
numpy vector, so the caller can compare clips by dot product (cosine similarity).

  FakeSpeakerEmbedder      tests and plumbing checks; numpy only, no model.
  SherpaOnnxSpeakerEmbedder an x-vector style ONNX model through sherpa-onnx's
                           SpeakerEmbeddingExtractor (CPU). sherpa_onnx is imported in load(), so this
                           module, and the shim, import on any machine without it.

sherpa-onnx API confirmed 2026-12-01 against k2-fsa/sherpa-onnx python-api-examples/
speaker-identification.py (sherpa-onnx 2.0.3 on PyPI, 2026-11-22):
    config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=..., num_threads=..., debug=..., provider=...)
    config.validate() -> bool
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config); extractor.dim
    stream = extractor.create_stream()
    stream.accept_waveform(sample_rate=16000, waveform=samples)   # float32 in [-1, 1]
    stream.input_finished(); extractor.is_ready(stream)
    extractor.compute(stream) -> list[float] of length dim
"""
from __future__ import annotations

from pathlib import Path

import numpy as np

SAMPLE_RATE = 16000


def l2_normalise(v) -> np.ndarray:
    v = np.asarray(v, dtype=np.float32).reshape(-1)
    n = float(np.linalg.norm(v))
    if not np.isfinite(n) or n == 0.0:
        raise ValueError("embedding has zero or non-finite norm")
    return (v / n).astype(np.float32)


class SpeakerEmbedder:
    """Base class. One instance holds one model; the shim calls it from a single thread."""

    dim: int = 0
    model_name: str = "base"

    def load(self) -> None:
        """Load the model (may raise ImportError / FileNotFoundError / ValueError)."""

    def _embed_raw(self, audio: np.ndarray) -> np.ndarray:
        raise NotImplementedError

    def embed(self, audio_f32_16k) -> np.ndarray:
        """Mono float32 samples at 16 kHz -> np.ndarray of shape (dim,), L2-normalised."""
        audio = np.ascontiguousarray(audio_f32_16k, dtype=np.float32).reshape(-1)
        out = l2_normalise(self._embed_raw(audio))
        if out.shape != (self.dim,):
            raise ValueError(f"embedder returned {out.shape[0]} values, expected {self.dim}")
        return out


class FakeSpeakerEmbedder(SpeakerEmbedder):
    """Deterministic stand-in: the square root of the clip's share of spectral energy in `dim`
    log-spaced bands between 50 Hz and 4 kHz. Two sine "voices" at different pitches fall in
    different bands (cosine near 0); the same pitch at another loudness, offset or length lands on
    the same vector (cosine near 1). Silence maps to the uniform vector. Not a speaker model."""

    def __init__(self, dim: int = 32, model_name: str = "fake-speaker"):
        self.dim = int(dim)
        self.model_name = model_name
        self.edges = np.geomspace(50.0, 4000.0, self.dim + 1)

    def _embed_raw(self, audio: np.ndarray) -> np.ndarray:
        if len(audio) == 0:
            return np.ones(self.dim, dtype=np.float32)
        spec = np.abs(np.fft.rfft(audio.astype(np.float64) * np.hanning(len(audio)))) ** 2
        freqs = np.fft.rfftfreq(len(audio), 1.0 / SAMPLE_RATE)
        band = np.searchsorted(self.edges, freqs, side="right") - 1
        keep = (band >= 0) & (band < self.dim)
        energy = np.bincount(band[keep], weights=spec[keep], minlength=self.dim)
        total = float(energy.sum())
        if total <= 1e-12:
            return np.ones(self.dim, dtype=np.float32)
        return np.sqrt(energy / total).astype(np.float32)


class SherpaOnnxSpeakerEmbedder(SpeakerEmbedder):
    """sherpa-onnx SpeakerEmbeddingExtractor on CPU. `model_path` is a local .onnx file from the
    k2-fsa/sherpa-onnx "speaker-recongition-models" release (README "Speaker embeddings")."""

    def __init__(self, model_path: str, num_threads: int = 1, provider: str = "cpu"):
        self.model_path = str(Path(model_path).expanduser())
        self.num_threads = max(1, int(num_threads))
        self.provider = provider
        self.model_name = Path(self.model_path).stem
        self.dim = 0
        self._extractor = None

    def load(self) -> None:
        import sherpa_onnx  # lazy: optional dependency

        if not Path(self.model_path).is_file():
            raise FileNotFoundError(f"SPEAKER_MODEL file not found: {self.model_path}")
        config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=self.model_path, num_threads=self.num_threads, debug=False, provider=self.provider)
        if not config.validate():
            raise ValueError(f"sherpa-onnx rejected the speaker model config for {self.model_path}")
        self._extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        self.dim = int(self._extractor.dim)
        # warm-up: the first ONNX Runtime call allocates; keep that out of the first request
        rng = np.random.default_rng(0)
        self.embed((0.01 * rng.standard_normal(2 * SAMPLE_RATE)).astype(np.float32))

    def _embed_raw(self, audio: np.ndarray) -> np.ndarray:
        ex = self._extractor
        if ex is None:
            raise RuntimeError("speaker model not loaded")
        stream = ex.create_stream()
        stream.accept_waveform(sample_rate=SAMPLE_RATE, waveform=audio)
        stream.input_finished()
        if not ex.is_ready(stream):
            raise ValueError("audio too short for the speaker model")
        return np.asarray(ex.compute(stream), dtype=np.float32)


def make_speaker_embedder(model: str | None, num_threads: int = 1) -> SpeakerEmbedder | None:
    """None when SPEAKER_MODEL is unset; "fake" gives the fake embedder (plumbing checks)."""
    if not model:
        return None
    if model == "fake":
        return FakeSpeakerEmbedder()
    return SherpaOnnxSpeakerEmbedder(model, num_threads=num_threads)
