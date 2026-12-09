"""mac-stt shim: Vexa's transcription API on an Apple-native engine.

Exposes exactly what Vexa's bot calls (POST /v1/audio/transcriptions, GET /health) in the shape of
Vexa's own unit, core/meetings/services/transcription/src/transcription/main.py (commit 6b26f7b):
the same form fields, the same verbose_json, the same 503 + Retry-After admission, the same bearer /
X-API-Key auth and the same "Worker N completed in Xs - Duration: Ys" log line. The engine behind it
is pluggable (engines.py): parakeet-mlx (default), mlx-whisper, or fake.

It also serves POST /v1/speaker/embeddings (speaker.py; README "Speaker embeddings"): a fixed-dimension
speaker vector per clip or segment, on its own one-thread executor and outside the STT admission gate.

Run (Mac):   python -I -m uvicorn app:app --app-dir tools/mac-stt/shim --host 0.0.0.0 --port 8083
       or:   python -I tools/mac-stt/shim/app.py          (reads HOST / PORT from the environment)
Config is environment only; see .env.example. Nothing here reads a .env file by itself.
"""
from __future__ import annotations

import asyncio
import io
import json
import logging
import math
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))  # engines.py sits beside this file

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from fastapi.security import APIKeyHeader  # noqa: E402

import engines as engines_mod  # noqa: E402
import speaker as speaker_mod  # noqa: E402

# Same logger name and format as Vexa's worker, so the server's resource tracker regex
# (web/server/src/resources.ts LOG_LINE) matches these lines unchanged.
LOG_FORMAT = "%(asctime)s - %(name)s - %(levelname)s - %(message)s"
logger = logging.getLogger("transcription.main")
if not logger.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(logging.Formatter(LOG_FORMAT))
    logger.addHandler(_h)
    logger.setLevel(logging.INFO)
    logger.propagate = False


def _env_bool(env, name, default):
    raw = env.get(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "y", "on")


def _env_float(env, name, default):
    raw = env.get(name)
    if raw is None or raw.strip() == "":
        return default
    if raw.strip().lower() in ("none", "off"):
        return None
    return float(raw)


@dataclass
class Settings:
    engine: str = "parakeet-mlx"
    model: Optional[str] = None
    worker_id: str = "1"
    api_token: str = ""
    max_active_requests: int = 2          # Vexa default for any non-cuda device (main.py line 184)
    fail_fast_when_busy: bool = True      # Vexa default (main.py line 195)
    busy_retry_after_s: int = 1           # Vexa default (main.py line 196)
    max_queue_size: int = 10              # only used when fail-fast is off (Vexa main.py line 190)
    default_language: str = "en"          # reported when the engine detects none (Parakeet)
    avg_logprob_floor: Optional[float] = -1.0
    no_speech_prob: float = engines_mod.NO_SPEECH_PROB_DEFAULT
    engine_threads: int = 1
    transcription_timeout_s: float = 120.0
    fake_delay_s: float = 0.05
    fake_per_audio_s: float = 0.0
    parakeet_dtype: str = "bfloat16"
    speaker_model: Optional[str] = None   # path to a sherpa-onnx .onnx speaker model, or "fake"
    speaker_num_threads: int = 1
    speaker_min_sec: float = 1.0
    speaker_max_sec: float = 10.0
    speaker_timeout_s: float = 30.0
    extra: dict = field(default_factory=dict)

    @classmethod
    def from_env(cls, env=None) -> "Settings":
        env = os.environ if env is None else env
        s = cls()
        s.engine = env.get("STT_ENGINE", s.engine).strip() or s.engine
        s.model = (env.get("STT_MODEL") or "").strip() or None
        s.worker_id = (env.get("WORKER_ID") or s.worker_id).strip()
        s.api_token = (env.get("API_TOKEN") or "").strip()
        s.max_active_requests = int(env.get("MAX_ACTIVE_REQUESTS") or s.max_active_requests)
        s.fail_fast_when_busy = _env_bool(env, "FAIL_FAST_WHEN_BUSY", s.fail_fast_when_busy)
        s.busy_retry_after_s = int(env.get("BUSY_RETRY_AFTER_S") or s.busy_retry_after_s)
        s.max_queue_size = int(env.get("MAX_QUEUE_SIZE") or s.max_queue_size)
        s.default_language = (env.get("DEFAULT_LANGUAGE") or s.default_language).strip()
        s.avg_logprob_floor = _env_float(env, "AVG_LOGPROB_FLOOR", s.avg_logprob_floor)
        s.no_speech_prob = _env_float(env, "NO_SPEECH_PROB", s.no_speech_prob) or 0.0
        s.engine_threads = int(env.get("ENGINE_THREADS") or s.engine_threads)
        s.transcription_timeout_s = float(env.get("TRANSCRIPTION_TIMEOUT_S") or s.transcription_timeout_s)
        s.fake_delay_s = float(env.get("FAKE_DELAY_S") or s.fake_delay_s)
        s.fake_per_audio_s = float(env.get("FAKE_PER_AUDIO_S") or s.fake_per_audio_s)
        s.parakeet_dtype = (env.get("PARAKEET_DTYPE") or s.parakeet_dtype).strip()
        s.speaker_model = (env.get("SPEAKER_MODEL") or "").strip() or None
        s.speaker_num_threads = int(env.get("SPEAKER_NUM_THREADS") or s.speaker_num_threads)
        s.speaker_min_sec = float(env.get("SPEAKER_MIN_SEC") or s.speaker_min_sec)
        s.speaker_max_sec = float(env.get("SPEAKER_MAX_SEC") or s.speaker_max_sec)
        return s


# ---------------------------------------------------------------- audio decoding

def decode_audio(data: bytes):
    """FLAC or WAV bytes -> mono float32 numpy array at 16 kHz (soundfile; its Windows and macOS
    wheels bundle libsndfile with FLAC). Anything else is a 400, whose text contains "decode" so
    the bot's FLAC->WAV fallback rule (transcription-client.ts line 272) can trigger."""
    import numpy as np
    import soundfile as sf

    audio, sr = sf.read(io.BytesIO(data), dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if sr != engines_mod.SAMPLE_RATE and len(audio):
        n = int(round(len(audio) * engines_mod.SAMPLE_RATE / sr))
        audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio).astype(np.float32)
    return np.ascontiguousarray(audio, dtype=np.float32)


# ---------------------------------------------------------------- response shaping

def shape_response(out: dict[str, Any], *, requested_language: Optional[str], want_words: bool,
                   settings: Settings) -> dict[str, Any]:
    """Engine-neutral result -> Vexa verbose_json (main.py lines 561-634).

    avg_logprob: the engine's own value (mlx-whisper); else mean ln(token confidence) (parakeet-mlx's
    per-token confidence, entropy based); else AVG_LOGPROB_DEFAULT. Synthesised values are floored at
    AVG_LOGPROB_FLOOR (default -1.0) because Parakeet's confidence is not calibrated against
    Whisper's log-probabilities and the bot drops any segment below -1.3 (confidence.ts).
    no_speech_prob: the engine's own value, else NO_SPEECH_PROB (0.0). compression_ratio: the engine's
    value, else computed from the text with zlib exactly as Whisper does."""
    segments = []
    for idx, s in enumerate(out.get("segments") or []):
        text = s.get("text") or ""
        if s.get("avg_logprob") is not None:
            avg_logprob = float(s["avg_logprob"])
        else:
            if s.get("token_logprob") is not None:
                avg_logprob = float(s["token_logprob"])
            elif s.get("confidence") is not None:
                avg_logprob = math.log(max(float(s["confidence"]), engines_mod.CONFIDENCE_EPS))
            else:
                avg_logprob = engines_mod.AVG_LOGPROB_DEFAULT
            if settings.avg_logprob_floor is not None:
                avg_logprob = max(avg_logprob, settings.avg_logprob_floor)
        no_speech = s.get("no_speech_prob")
        cr = s.get("compression_ratio")
        seg = {
            "id": idx,
            "seek": 0,
            "start": float(s.get("start", 0.0)),
            "end": float(s.get("end", 0.0)),
            "text": text,
            "tokens": [],
            "temperature": 0.0,
            "avg_logprob": avg_logprob,
            "compression_ratio": float(cr) if cr is not None else engines_mod.compression_ratio(text.strip()),
            "no_speech_prob": float(no_speech) if no_speech is not None else settings.no_speech_prob,
            "audio_start": float(s.get("start", 0.0)),
            "audio_end": float(s.get("end", 0.0)),
        }
        if want_words and s.get("words"):
            seg["words"] = [{"word": w["word"], "start": float(w["start"]), "end": float(w["end"]),
                             "probability": float(w["probability"])} for w in s["words"]]
        segments.append(seg)
    language = out.get("language") or requested_language or settings.default_language
    return {
        "text": " ".join(x["text"].strip() for x in segments).strip(),
        "language": language,
        "language_probability": 1.0 if requested_language else float(out.get("language_probability") or 0.0),
        "duration": segments[-1]["end"] if segments else 0.0,
        "segments": segments,
    }


# ---------------------------------------------------------------- service

class Service:
    def __init__(self, settings: Settings, engine: Optional[engines_mod.Engine] = None):
        self.settings = settings
        self.engine = engine or engines_mod.make_engine(
            settings.engine, settings.model, fake_delay_s=settings.fake_delay_s,
            fake_per_audio_s=settings.fake_per_audio_s, parakeet_dtype=settings.parakeet_dtype)
        self.semaphore = asyncio.Semaphore(max(1, settings.max_active_requests))
        self.waiting = 0
        # One model, one GPU stream: engine calls run one at a time on this executor.
        self.executor = ThreadPoolExecutor(max_workers=max(1, settings.engine_threads),
                                           thread_name_prefix="stt-engine")
        self.ready = False

    def load(self) -> None:
        if self.ready:
            return
        logger.info(f"Worker {self.settings.worker_id} starting up - engine={self.engine.name}, "
                    f"model={self.engine.model}, max_active={self.settings.max_active_requests}, "
                    f"fail_fast={self.settings.fail_fast_when_busy}")
        t0 = time.time()
        self.engine.load()
        self.ready = True
        logger.info(f"Worker {self.settings.worker_id} ready - model loaded in {time.time() - t0:.1f}s")


class SpeakerService:
    """The speaker embedder, its own one-thread executor and its load state. Never shares the STT
    engine's executor or admission semaphore."""

    MAX_SEGMENTS = 32

    def __init__(self, settings: Settings, embedder: Optional[speaker_mod.SpeakerEmbedder] = None):
        self.settings = settings
        self.embedder = embedder or speaker_mod.make_speaker_embedder(settings.speaker_model,
                                                                       settings.speaker_num_threads)
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="speaker")
        self.ready = False
        self.error: Optional[str] = None   # set once when loading failed; never retried

    @property
    def configured(self) -> bool:
        return self.embedder is not None

    def load(self) -> None:
        if self.ready or self.error or self.embedder is None:
            return
        t0 = time.time()
        try:
            self.embedder.load()
        except ImportError as e:
            self.error = "speaker embeddings unavailable: sherpa_onnx is not installed"
            logger.error(f"{self.error} ({e})")
            return
        except Exception as e:  # noqa: BLE001  missing file, bad model, ...
            self.error = "speaker embeddings unavailable: model failed to load"
            logger.error(f"{self.error}: {type(e).__name__}: {e}")
            return
        self.ready = True
        logger.info(f"Speaker embeddings ready - model={self.embedder.model_name}, dim={self.embedder.dim}, "
                    f"loaded in {time.time() - t0:.1f}s")

    def health(self) -> dict:
        ok = self.ready and self.embedder is not None
        return {"configured": ok,
                "model": self.embedder.model_name if ok else None,
                "dim": int(self.embedder.dim) if ok else None}


def parse_segments(raw: Optional[str], clip_s: float) -> list[tuple[float, float]]:
    """The optional `segments` form field: JSON [[start_sec, end_sec], ...]. Raises ValueError with a
    message meant for the caller."""
    if raw is None or raw.strip() == "":
        return [(0.0, clip_s)]
    try:
        val = json.loads(raw)
    except ValueError:
        raise ValueError("segments must be a JSON array of [start_sec, end_sec] pairs")
    if not isinstance(val, list) or not val:
        raise ValueError("segments must be a non-empty JSON array of [start_sec, end_sec] pairs")
    if len(val) > SpeakerService.MAX_SEGMENTS:
        raise ValueError(f"at most {SpeakerService.MAX_SEGMENTS} segments per request")
    out = []
    for i, pair in enumerate(val):
        if (not isinstance(pair, list) or len(pair) != 2
                or not all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in pair)):
            raise ValueError(f"segments[{i}] must be [start_sec, end_sec]")
        start, end = float(pair[0]), float(pair[1])
        if not (math.isfinite(start) and math.isfinite(end)) or start < 0 or end <= start:
            raise ValueError(f"segments[{i}] needs 0 <= start_sec < end_sec")
        if end > clip_s + 0.01:
            raise ValueError(f"segments[{i}] ends at {end:.2f}s, past the end of the clip ({clip_s:.2f}s)")
        out.append((start, min(end, clip_s)))
    return out


API_KEY_HEADER = APIKeyHeader(name="X-API-Key", auto_error=False)


def create_app(settings: Optional[Settings] = None, engine: Optional[engines_mod.Engine] = None,
               speaker_embedder: Optional[speaker_mod.SpeakerEmbedder] = None) -> FastAPI:
    settings = settings or Settings.from_env()
    service = Service(settings, engine)
    speakers = SpeakerService(settings, speaker_embedder)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        loop = asyncio.get_running_loop()
        await asyncio.gather(loop.run_in_executor(service.executor, service.load),
                             loop.run_in_executor(speakers.executor, speakers.load))
        yield
        service.executor.shutdown(wait=False, cancel_futures=True)
        speakers.executor.shutdown(wait=False, cancel_futures=True)

    app = FastAPI(title="mac-stt (Vexa-compatible transcription)", lifespan=lifespan)
    app.state.service = service
    app.state.speakers = speakers

    async def verify_api_token(request: Request, api_key: Optional[str] = Depends(API_KEY_HEADER)) -> bool:
        if not settings.api_token:
            return True
        if api_key and api_key == settings.api_token:
            return True
        auth = request.headers.get("Authorization", "")
        if auth.startswith("Bearer ") and auth[len("Bearer "):].strip() == settings.api_token:
            return True
        logger.warning(f"Invalid or missing API token - X-API-Key: {api_key is not None}, "
                       f"Authorization: {bool(auth)}")
        raise HTTPException(status_code=401, detail="Invalid or missing API token")

    @app.get("/health")
    async def health():
        body = {
            "status": "healthy" if service.ready else "unhealthy",
            "worker_id": settings.worker_id,
            "timestamp": datetime.now(timezone.utc).replace(tzinfo=None).isoformat(),
            "model": service.engine.model,
            "engine": service.engine.name,
            "device": service.engine.device,
            "gpu_available": service.engine.device == "mlx",
            "speaker": speakers.health(),
        }
        return body if service.ready else JSONResponse(content=body, status_code=503)

    @app.get("/")
    async def root():
        return {"service": "mac-stt (Vexa-compatible transcription)", "worker_id": settings.worker_id,
                "engine": service.engine.name, "model": service.engine.model,
                "status": "ready" if service.ready else "initializing",
                "endpoints": {"transcribe": "/v1/audio/transcriptions", "health": "/health",
                              "speaker_embeddings": "/v1/speaker/embeddings"}}

    @app.post("/v1/audio/transcriptions")
    async def transcribe_audio(
        request: Request,
        file: UploadFile = File(...),
        requested_model: str = Form(..., alias="model"),          # required, ignored (as in Vexa)
        temperature: str = Form("0"),                              # accepted; engines run at 0
        language: Optional[str] = Form(None),
        prompt: Optional[str] = Form(None),
        response_format: str = Form("verbose_json"),               # Vexa always answers verbose_json
        timestamp_granularities: str = Form("segment"),
        max_speech_duration_s: Optional[str] = Form(None),         # accepted; no VAD stage here
        min_silence_duration_ms: Optional[str] = Form(None),       # accepted; no VAD stage here
        transcription_tier: Optional[str] = Form(None),            # accepted; one tier here
        task: str = Form("transcribe"),
        _: bool = Depends(verify_api_token),
    ):
        if not requested_model:
            raise HTTPException(status_code=400, detail="Model parameter is required")
        if not service.ready:
            raise HTTPException(status_code=503, detail="Model loading. Please retry later.",
                                headers={"Retry-After": str(max(1, settings.busy_retry_after_s))})
        retry = {"Retry-After": str(max(1, settings.busy_retry_after_s))}
        # Admission, as Vexa main.py lines 413-431: fail fast the moment no slot is free.
        if settings.fail_fast_when_busy and (service.semaphore.locked() or service.waiting > 0):
            raise HTTPException(status_code=503, detail="Service busy. Please retry later.", headers=retry)
        if service.waiting >= settings.max_queue_size:
            logger.warning(f"Worker {settings.worker_id} queue full ({service.waiting}/{settings.max_queue_size}). "
                           f"Rejecting request with 503.")
            raise HTTPException(status_code=503, detail="Service temporarily overloaded. Please retry later.",
                                headers=retry)
        service.waiting += 1
        try:
            await service.semaphore.acquire()
        finally:
            service.waiting -= 1
        try:
            start = time.time()
            data = await file.read()
            try:
                audio = decode_audio(data)
            except Exception as e:  # soundfile raises its own error types
                raise HTTPException(status_code=400, detail=f"Failed to decode audio file: {e}")
            audio_s = len(audio) / engines_mod.SAMPLE_RATE
            want_words = "word" in (timestamp_granularities or "")
            lang = (language or "").strip() or None

            def _run():
                return service.engine.transcribe(audio, language=lang, prompt=prompt or None,
                                                 word_timestamps=want_words)

            try:
                out = await asyncio.wait_for(
                    asyncio.get_running_loop().run_in_executor(service.executor, _run),
                    timeout=settings.transcription_timeout_s)
            except asyncio.TimeoutError:
                logger.error(f"Worker {settings.worker_id} transcription exceeded TRANSCRIPTION_TIMEOUT_S="
                             f"{settings.transcription_timeout_s}s")
                raise HTTPException(status_code=504, detail="Transcription timed out")
            response = shape_response(out, requested_language=lang, want_words=want_words, settings=settings)
            elapsed = time.time() - start
            # Vexa's line (main.py 622-625) plus two trailing fields Vexa lacks: the real clip
            # length and the engine. The tracker regex only reads the leading part.
            logger.info(f"Worker {settings.worker_id} completed in {elapsed:.2f}s - "
                        f"Duration: {response['duration']:.2f}s, Segments: {len(response['segments'])}, "
                        f"Language: {response['language']}, Audio: {audio_s:.2f}s, Engine: {service.engine.name}")
            return response
        except HTTPException:
            raise
        except Exception as e:
            logger.error(f"Worker {settings.worker_id} transcription failed: {e}", exc_info=True)
            raise HTTPException(status_code=500, detail=str(e))
        finally:
            service.semaphore.release()

    def _speaker_error(status: int, message: str, headers: Optional[dict] = None) -> JSONResponse:
        return JSONResponse(status_code=status, content={"error": message}, headers=headers)

    @app.post("/v1/speaker/embeddings")
    async def speaker_embeddings(
        file: UploadFile = File(...),
        segments: Optional[str] = Form(None),
        _: bool = Depends(verify_api_token),
    ):
        # Own executor, no STT semaphore: a busy transcriber never delays or 503s these requests.
        if not speakers.configured:
            return _speaker_error(503, "speaker embeddings not configured")
        if speakers.error:
            return _speaker_error(503, speakers.error)
        if not speakers.ready:
            return _speaker_error(503, "speaker model loading", {"Retry-After": "1"})
        start = time.time()
        data = await file.read()
        try:
            audio = decode_audio(data)
        except Exception as e:  # noqa: BLE001  soundfile raises its own error types
            return _speaker_error(400, f"Failed to decode audio file: {e}")
        sr = engines_mod.SAMPLE_RATE
        clip_s = len(audio) / sr
        try:
            spans = parse_segments(segments, clip_s)
        except ValueError as e:
            return _speaker_error(422, str(e))
        whole = segments is None or not segments.strip()
        min_s, max_s = settings.speaker_min_sec, settings.speaker_max_sec
        pieces = []
        for i, (a, b) in enumerate(spans):
            s0, s1 = int(round(a * sr)), int(round(b * sr))
            if (s1 - s0) / sr < min_s - 1e-6:
                what = "clip" if whole else f"segments[{i}]"
                return _speaker_error(422, f"{what} is {(s1 - s0) / sr:.2f}s; speaker embeddings need at "
                                           f"least SPEAKER_MIN_SEC={min_s:g}s of audio")
            s1 = min(s1, s0 + int(round(max_s * sr)))      # cap: embed the first SPEAKER_MAX_SEC
            pieces.append(audio[s0:s1])
        embedder = speakers.embedder

        def _run():
            return [embedder.embed(p) for p in pieces]

        try:
            vecs = await asyncio.wait_for(
                asyncio.get_running_loop().run_in_executor(speakers.executor, _run),
                timeout=settings.speaker_timeout_s)
        except asyncio.TimeoutError:
            logger.error(f"speaker embeddings exceeded {settings.speaker_timeout_s}s")
            return _speaker_error(504, "speaker embedding timed out")
        except ValueError as e:
            return _speaker_error(422, str(e))
        except Exception as e:  # noqa: BLE001
            logger.error(f"speaker embeddings failed: {e}", exc_info=True)
            return _speaker_error(500, str(e))
        durations = [round(len(p) / sr, 3) for p in pieces]
        logger.info(f"speaker embeddings: n={len(vecs)} audio={sum(durations):.2f}s in "
                    f"{time.time() - start:.3f}s model={embedder.model_name}")
        return {"model": embedder.model_name, "dim": int(embedder.dim), "sample_rate": sr,
                "embeddings": [[float(x) for x in v] for v in vecs], "durations": durations}

    return app


def _app_from_env() -> FastAPI:
    return create_app(Settings.from_env())


# `uvicorn app:app` imports this module; building the app does not load the model (lifespan does).
app = _app_from_env()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=os.environ.get("STT_HOST") or os.environ.get("HOST") or "0.0.0.0", port=int(os.environ.get("PORT", "8083")),
                log_level="info")
