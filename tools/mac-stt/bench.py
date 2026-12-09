"""Vexa-pattern STT capacity bench for Apple Silicon (and, via --engine http, for any
OpenAI-compatible endpoint such as a CUDA transcription unit).

What it does
  1. Loads one speech file (WAV, or FLAC with soundfile installed) or a directory of them
     (concatenated in name order), 16 kHz mono.
  2. Cuts it the way Vexa's bot submits audio: a submit every --stride seconds (4, the Teams
     cadence patch) carrying the trailing --window seconds (default stride x overlap = 8 s, i.e.
     each second of speech is sent about twice, the 2.04 reprocess factor measured on 2026-11-24),
     never less than --min-audio (3 s) and never more than --max-window (30 s, the bot's cap).
  3. For each concurrency level in --workers (1,2,4,8), N workers pull those windows from one queue
     as fast as the engine answers (closed loop = capacity), and the bench reports per-request
     latency (mean, p50, p95), box seconds per request, compute seconds per submitted audio second,
     achieved requests per minute and the implied concurrent meetings at 23 requests/min/meeting
     under a 70 percent busy ceiling.

Engines (--engine): parakeet-mlx, mlx-whisper (in process, Apple Silicon only), whisper-cpp-server
(HTTP to whisper.cpp's whisper-server), http (Vexa / OpenAI-compatible POST /v1/audio/transcriptions,
sent exactly as the bot sends it), fake (sleeps; for testing this script anywhere).

Run with `python -I tools/mac-stt/bench.py ...`. Engine packages are imported only when that engine
is chosen, so --help, --engine fake and the window cutter work on any OS with the standard library.
No audio ships with this tool; see tools/mac-stt/README.md for a public-domain sample.
"""
from __future__ import annotations

import argparse
import array
import io
import json
import math
import os
import platform
import queue
import statistics
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
import wave
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "shim"))  # engines.py is shared with the shim (python -I drops the script dir)

SAMPLE_RATE = 16000

# A measured CUDA baseline for comparison (one RTX 5060 worker, a 35.5 min Teams call).
RTX5060_S_PER_REQUEST = 0.76
RTX5060_S_PER_AUDIO_S = 0.159
RTX5060_REQ_PER_MIN = 23.6
DEFAULT_REQ_PER_MIN_PER_MEETING = 23.0
DEFAULT_BUSY_CEILING = 0.70

# The bot's per-request timeout (vexa transcription-client.ts lines 98-119): max(30 s, 3 x audio
# seconds + body bytes / 16 KiB/s), capped at 90 s.
BOT_TIMEOUT_FLOOR_S = 30.0
BOT_TIMEOUT_CAP_S = 90.0
BOT_TIMEOUT_PER_AUDIO_S = 3.0
BOT_MIN_UPLOAD_BYTES_PER_S = 16 * 1024


# ============================================================== window cutter

@dataclass(frozen=True)
class Window:
    index: int
    start: int   # sample offsets into the source audio
    end: int

    @property
    def samples(self) -> int:
        return self.end - self.start

    @property
    def seconds(self) -> float:
        return self.samples / SAMPLE_RATE


def cut_windows(total_samples: int, *, stride_s: float = 4.0, window_s: float = 8.0,
                min_audio_s: float = 3.0, max_window_s: float = 30.0,
                sample_rate: int = SAMPLE_RATE) -> list[Window]:
    """Windows as the bot submits them: one submit every `stride_s` (at t = stride, 2*stride, ...
    up to the end of the audio, plus a final submit at the very end if audio remains), each carrying
    the trailing min(window_s, max_window_s, t) seconds; a submit with less than `min_audio_s` is
    skipped (the bot waits for the minimum). Consecutive windows overlap by window_s - stride_s."""
    if stride_s <= 0 or window_s <= 0:
        raise ValueError("stride and window must be positive")
    stride = int(round(stride_s * sample_rate))
    length = int(round(min(window_s, max_window_s) * sample_rate))
    min_len = int(round(min_audio_s * sample_rate))
    ends = list(range(stride, total_samples + 1, stride))
    if total_samples > 0 and (not ends or ends[-1] != total_samples):
        ends.append(total_samples)
    out: list[Window] = []
    for end in ends:
        start = max(0, end - length)
        if end - start < min_len:
            continue
        out.append(Window(len(out), start, end))
    return out


def window_stats(windows: list[Window], total_samples: int) -> dict:
    submitted = sum(w.samples for w in windows) / SAMPLE_RATE
    source = total_samples / SAMPLE_RATE
    return {
        "windows": len(windows),
        "source_audio_s": round(source, 3),
        "submitted_audio_s": round(submitted, 3),
        "mean_window_s": round(submitted / len(windows), 3) if windows else 0.0,
        "reprocess_factor": round(submitted / source, 3) if source else 0.0,
    }


# ============================================================== maths

def percentile(values: list[float], pct: float) -> float:
    """Linear-interpolated percentile (same as numpy's default), pct in [0, 100]."""
    if not values:
        return float("nan")
    xs = sorted(values)
    if len(xs) == 1:
        return xs[0]
    k = (len(xs) - 1) * pct / 100.0
    lo = math.floor(k)
    hi = math.ceil(k)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def requests_per_minute(ok_requests: int, elapsed_s: float) -> float:
    return ok_requests / elapsed_s * 60.0 if elapsed_s > 0 else 0.0


def implied_meetings(req_per_min: float, per_meeting: float = DEFAULT_REQ_PER_MIN_PER_MEETING,
                     ceiling: float = DEFAULT_BUSY_CEILING) -> float:
    """Meetings the box carries if it can answer `req_per_min` flat out and is kept under
    `ceiling` busy: each meeting takes per_meeting / req_per_min of the box (its 'share')."""
    return req_per_min * ceiling / per_meeting if per_meeting > 0 else 0.0


def share_per_meeting(req_per_min: float, per_meeting: float = DEFAULT_REQ_PER_MIN_PER_MEETING) -> float:
    return per_meeting / req_per_min if req_per_min > 0 else float("inf")


@dataclass
class Sample:
    window: int
    audio_s: float
    latency_s: float
    ok: bool
    status: str = "ok"
    rejections: int = 0


def summarise(samples: list[Sample], elapsed_s: float, workers: int, *,
              per_meeting: float = DEFAULT_REQ_PER_MIN_PER_MEETING,
              ceiling: float = DEFAULT_BUSY_CEILING) -> dict:
    ok = [s for s in samples if s.ok]
    lat = [s.latency_s for s in ok]
    audio = sum(s.audio_s for s in ok)
    rpm = requests_per_minute(len(ok), elapsed_s)
    meetings = implied_meetings(rpm, per_meeting, ceiling)
    box_s_per_req = elapsed_s / len(ok) if ok else float("nan")
    return {
        "workers": workers,
        "requests_ok": len(ok),
        "requests_failed": len(samples) - len(ok),
        "busy_503s": sum(s.rejections for s in samples),
        "elapsed_s": round(elapsed_s, 3),
        "audio_s": round(audio, 3),
        "latency_mean_s": round(statistics.fmean(lat), 4) if lat else None,
        "latency_p50_s": round(percentile(lat, 50), 4) if lat else None,
        "latency_p95_s": round(percentile(lat, 95), 4) if lat else None,
        "latency_max_s": round(max(lat), 4) if lat else None,
        "box_s_per_request": round(box_s_per_req, 4) if ok else None,
        "compute_s_per_audio_s": round(elapsed_s / audio, 4) if audio else None,
        "latency_s_per_audio_s": round(sum(lat) / audio, 4) if audio else None,
        "requests_per_min": round(rpm, 2),
        "share_per_meeting": round(share_per_meeting(rpm, per_meeting), 4) if rpm else None,
        "implied_meetings": round(meetings, 2),
        "implied_meetings_whole": int(math.floor(meetings + 1e-9)),
        "r_vs_rtx5060": round(box_s_per_req / RTX5060_S_PER_REQUEST, 3) if ok else None,
    }


# ============================================================== audio I/O (stdlib first)

def _read_wav_stdlib(path: Path) -> array.array | None:
    with wave.open(str(path), "rb") as w:
        if w.getsampwidth() != 2 or w.getnchannels() != 1 or w.getframerate() != SAMPLE_RATE:
            return None
        pcm = array.array("h")
        pcm.frombytes(w.readframes(w.getnframes()))
        if sys.byteorder == "big":
            pcm.byteswap()
        return pcm


def _read_any_soundfile(path: Path) -> array.array:
    try:
        import numpy as np
        import soundfile as sf
    except ImportError as e:
        raise SystemExit(f"{path.name}: not 16 kHz mono 16-bit WAV, and soundfile/numpy are not installed "
                         f"({e}). Convert first: ffmpeg -i IN -ar 16000 -ac 1 -c:a pcm_s16le OUT.wav")
    data, sr = sf.read(str(path), dtype="float32", always_2d=False)
    if data.ndim > 1:
        data = data.mean(axis=1)
    if sr != SAMPLE_RATE:
        n = int(round(len(data) * SAMPLE_RATE / sr))
        data = np.interp(np.linspace(0, len(data) - 1, n), np.arange(len(data)), data)
    pcm = array.array("h")
    pcm.frombytes((np.clip(data, -1.0, 1.0) * 32767.0).astype("<i2").tobytes())
    return pcm


def load_pcm(path: Path, max_seconds: float | None = None) -> array.array:
    """Int16 PCM at 16 kHz mono from a file, or from every .wav/.flac in a directory (name order)."""
    files = sorted(p for p in path.iterdir() if p.suffix.lower() in (".wav", ".flac")) if path.is_dir() else [path]
    if not files:
        raise SystemExit(f"no .wav or .flac files in {path}")
    out = array.array("h")
    limit = int(max_seconds * SAMPLE_RATE) if max_seconds else None
    for f in files:
        pcm = _read_wav_stdlib(f) if f.suffix.lower() == ".wav" else None
        if pcm is None:
            pcm = _read_any_soundfile(f)
        out.extend(pcm)
        if limit and len(out) >= limit:
            del out[limit:]
            break
    return out


def wav_bytes(pcm: array.array) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        data = pcm
        if sys.byteorder == "big":
            data = array.array("h", pcm)
            data.byteswap()
        w.writeframes(data.tobytes())
    return buf.getvalue()


def flac_bytes(pcm: array.array) -> bytes:
    import numpy as np
    import soundfile as sf

    buf = io.BytesIO()
    sf.write(buf, np.frombuffer(pcm.tobytes(), dtype="<i2"), SAMPLE_RATE, format="FLAC", subtype="PCM_16")
    return buf.getvalue()


def multipart(fields: list[tuple[str, str]], file_field: str, filename: str, content_type: str,
              payload: bytes) -> tuple[bytes, str]:
    """A body laid out like the bot's (transcription-client.ts lines 386-458): file part first."""
    boundary = f"----FormBoundary{uuid.uuid4().hex[:12]}"
    parts = [(f'--{boundary}\r\nContent-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\n'
              f"Content-Type: {content_type}\r\n\r\n").encode(), payload, b"\r\n"]
    for name, value in fields:
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def bot_timeout_s(audio_s: float, body_bytes: int) -> float:
    return min(BOT_TIMEOUT_CAP_S, max(BOT_TIMEOUT_FLOOR_S,
                                      BOT_TIMEOUT_PER_AUDIO_S * audio_s + body_bytes / BOT_MIN_UPLOAD_BYTES_PER_S))


# ============================================================== bench engines

class Busy(Exception):
    def __init__(self, retry_after_s: float):
        super().__init__(f"503 busy, Retry-After {retry_after_s}")
        self.retry_after_s = retry_after_s


class InProcess:
    """Wraps an engines.Engine; converts int16 windows to float32 only for real engines."""

    def __init__(self, engine, language: str | None, prompt: str | None, use_lock: bool):
        self.engine = engine
        self.language = language
        self.prompt = prompt
        self.use_lock = use_lock
        self.label = f"{engine.name}:{engine.model}"

    def setup(self):
        self.engine.load()

    def __call__(self, pcm: array.array) -> dict:
        if self.engine.needs_numpy:
            import numpy as np
            audio = np.frombuffer(pcm.tobytes(), dtype="<i2").astype(np.float32) / 32768.0
        else:
            audio = pcm
        if self.use_lock:
            with self.engine.lock:
                return self.engine.transcribe(audio, language=self.language, prompt=self.prompt)
        return self.engine.transcribe(audio, language=self.language, prompt=self.prompt)


class HttpVexa:
    """POST {url}/v1/audio/transcriptions exactly as Vexa's bot does."""

    def __init__(self, url: str, token: str | None, language: str | None, prompt: str | None,
                 audio_format: str, model: str, min_silence_ms: str | None, max_speech_s: str | None):
        base = url.rstrip("/")
        self.url = base if base.endswith("/v1/audio/transcriptions") else base + "/v1/audio/transcriptions"
        self.token = token
        self.language = language
        self.prompt = prompt
        self.format = audio_format
        self.model = model
        self.min_silence_ms = min_silence_ms
        self.max_speech_s = max_speech_s
        self.label = f"http:{self.url}"

    def setup(self):
        if self.format == "flac":
            try:
                flac_bytes(array.array("h", [0] * 160))
            except Exception as e:  # noqa: BLE001
                print(f"note: FLAC encoding unavailable ({e}); sending WAV like the bot's fallback",
                      file=sys.stderr)
                self.format = "wav"

    def __call__(self, pcm: array.array) -> dict:
        payload = flac_bytes(pcm) if self.format == "flac" else wav_bytes(pcm)
        fields = [("model", self.model), ("response_format", "verbose_json")]
        if self.language:
            fields.append(("language", self.language))
        fields.append(("timestamp_granularities", "word"))
        if self.max_speech_s:
            fields.append(("max_speech_duration_s", self.max_speech_s))
        if self.min_silence_ms:
            fields.append(("min_silence_duration_ms", self.min_silence_ms))
        if self.prompt:
            fields.append(("prompt", self.prompt))
        body, ctype = multipart(fields, "file", f"audio.{self.format}", f"audio/{self.format}", payload)
        headers = {"Content-Type": ctype}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        req = urllib.request.Request(self.url, data=body, headers=headers, method="POST")
        timeout = bot_timeout_s(len(pcm) / SAMPLE_RATE, len(body))
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code in (429, 503):
                ra = e.headers.get("Retry-After") if e.headers else None
                try:
                    raise Busy(float(ra) if ra else 1.0) from None
                except ValueError:
                    raise Busy(1.0) from None
            raise RuntimeError(f"HTTP {e.code}: {e.read()[:200]!r}") from None


class WhisperCppServer:
    """POST {url}{inference_path} to whisper.cpp's whisper-server (examples/server). Its documented
    form fields are file, temperature, response_format (and prompt); language is set at server start
    with -l. It serialises inference behind one mutex, so concurrency shows queueing, not speed-up."""

    def __init__(self, url: str, inference_path: str, prompt: str | None):
        self.url = url.rstrip("/") + inference_path
        self.prompt = prompt
        self.label = f"whisper-cpp-server:{self.url}"

    def setup(self):
        pass

    def __call__(self, pcm: array.array) -> dict:
        fields = [("temperature", "0.0"), ("response_format", "json")]
        if self.prompt:
            fields.append(("prompt", self.prompt))
        body, ctype = multipart(fields, "file", "audio.wav", "audio/wav", wav_bytes(pcm))
        req = urllib.request.Request(self.url, data=body, headers={"Content-Type": ctype}, method="POST")
        with urllib.request.urlopen(req, timeout=bot_timeout_s(len(pcm) / SAMPLE_RATE, len(body))) as resp:
            return json.loads(resp.read().decode("utf-8"))


# ============================================================== runner

def run_level(call, pcm: array.array, windows: list[Window], workers: int, *, max_busy_retries: int = 20,
              busy_sleep_cap_s: float = 0.25) -> tuple[list[Sample], float]:
    """N workers drain one queue of windows as fast as the engine answers. A 503/429 is counted
    and the window retried after min(Retry-After, busy_sleep_cap_s)."""
    q: queue.Queue = queue.Queue()
    for w in windows:
        q.put(w)
    samples: list[Sample] = []
    lock = threading.Lock()

    def worker():
        while True:
            try:
                w = q.get_nowait()
            except queue.Empty:
                return
            chunk = pcm[w.start:w.end]
            rejections = 0
            while True:
                t0 = time.perf_counter()
                try:
                    call(chunk)
                    s = Sample(w.index, w.seconds, time.perf_counter() - t0, True, "ok", rejections)
                    break
                except Busy as b:
                    rejections += 1
                    if rejections > max_busy_retries:
                        s = Sample(w.index, w.seconds, time.perf_counter() - t0, False, "busy", rejections)
                        break
                    time.sleep(min(b.retry_after_s, busy_sleep_cap_s))
                except Exception as e:  # noqa: BLE001
                    s = Sample(w.index, w.seconds, time.perf_counter() - t0, False, f"error: {e}"[:200], rejections)
                    break
            with lock:
                samples.append(s)

    threads = [threading.Thread(target=worker, daemon=True) for _ in range(workers)]
    t0 = time.perf_counter()
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return samples, time.perf_counter() - t0


def host_info() -> dict:
    info = {"platform": platform.platform(), "machine": platform.machine(), "python": platform.python_version(),
            "processor": platform.processor()}
    if sys.platform == "darwin":
        import subprocess
        for key, cmd in (("chip", ["sysctl", "-n", "machdep.cpu.brand_string"]),
                         ("memory_bytes", ["sysctl", "-n", "hw.memsize"]),
                         ("model", ["sysctl", "-n", "hw.model"])):
            try:
                info[key] = subprocess.run(cmd, capture_output=True, text=True, timeout=5).stdout.strip()
            except Exception:  # noqa: BLE001
                pass
    return info


def package_versions(names=("parakeet-mlx", "mlx-whisper", "mlx", "numpy", "soundfile")) -> dict:
    from importlib import metadata
    out = {}
    for n in names:
        try:
            out[n] = metadata.version(n)
        except metadata.PackageNotFoundError:
            pass
    return out


def format_table(levels: list[dict]) -> str:
    cols = [("workers", "N", "{}"), ("requests_ok", "ok", "{}"), ("busy_503s", "503s", "{}"),
            ("latency_mean_s", "mean s", "{:.3f}"), ("latency_p95_s", "p95 s", "{:.3f}"),
            ("box_s_per_request", "box s/req", "{:.3f}"), ("compute_s_per_audio_s", "s/audio-s", "{:.4f}"),
            ("requests_per_min", "req/min", "{:.1f}"), ("implied_meetings", "meetings@70%", "{:.2f}"),
            ("r_vs_rtx5060", "R vs 5060", "{:.2f}")]
    rows = [[h for _, h, _ in cols]]
    for lv in levels:
        rows.append(["-" if lv.get(k) is None else f.format(lv[k]) for k, _, f in cols])
    widths = [max(len(r[i]) for r in rows) for i in range(len(cols))]
    lines = ["  ".join(c.rjust(widths[i]) for i, c in enumerate(r)) for r in rows]
    lines.insert(1, "  ".join("-" * w for w in widths))
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="bench.py",
        description="Replay Vexa's STT request pattern against an engine and report capacity.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    p.add_argument("audio", nargs="?", help="speech file (.wav/.flac, 16 kHz mono preferred) or a directory of them")
    p.add_argument("--engine", default="fake",
                   choices=["parakeet-mlx", "mlx-whisper", "whisper-cpp-server", "http", "fake"])
    p.add_argument("--model", help="engine model id: parakeet-tdt-0.6b-v2 | parakeet-tdt-0.6b-v3 | an HF repo "
                                   "(parakeet-mlx); large-v3-turbo or an HF repo (mlx-whisper); the form 'model' "
                                   "value for http (default whisper-1)")
    p.add_argument("--workers", default="1,2,4,8", help="comma-separated concurrency levels")
    p.add_argument("--stride", type=float, default=4.0, help="seconds between submits (BOT_SPEAKER_SUBMIT_INTERVAL_SEC)")
    p.add_argument("--min-audio", type=float, default=3.0, help="minimum seconds per submit (BOT_SPEAKER_MIN_AUDIO_SEC)")
    p.add_argument("--overlap", type=float, default=2.0, help="window = stride x overlap unless --window is given")
    p.add_argument("--window", type=float, help="seconds of trailing audio per submit (default stride x overlap)")
    p.add_argument("--max-window", type=float, default=30.0, help="the bot's buffer cap")
    p.add_argument("--max-audio", type=float, help="use only the first N seconds of the source")
    p.add_argument("--limit", type=int, help="use at most N windows per level")
    p.add_argument("--warmup", type=int, default=2, help="untimed requests before the levels")
    p.add_argument("--language", default="en", help="sent as 'language' ('' to omit, as BOT_LANGUAGE=auto)")
    p.add_argument("--prompt", help="sent as 'prompt' on every request (the bot sends prior confirmed text)")
    p.add_argument("--rpm-per-meeting", type=float, default=DEFAULT_REQ_PER_MIN_PER_MEETING)
    p.add_argument("--busy-ceiling", type=float, default=DEFAULT_BUSY_CEILING)
    p.add_argument("--json", dest="json_out", help="write the full result as JSON to this path")
    g = p.add_argument_group("in-process engines")
    g.add_argument("--no-engine-lock", action="store_true",
                   help="let N threads call the model at once (MLX thread safety is not assumed by default)")
    g.add_argument("--parakeet-dtype", default="bfloat16", choices=["bfloat16", "float32", "float16"])
    g = p.add_argument_group("http / whisper-cpp-server")
    g.add_argument("--url", default="http://127.0.0.1:8083", help="base URL of the service")
    g.add_argument("--token-env", default="STT_TOKEN", help="environment variable holding the bearer token (never printed)")
    g.add_argument("--token-file", help="file holding the bearer token, e.g. .stt-token (never printed)")
    g.add_argument("--format", default="flac", choices=["flac", "wav"], help="upload encoding (bot default flac)")
    g.add_argument("--min-silence-ms", help="send min_silence_duration_ms (bot sends it only when configured)")
    g.add_argument("--max-speech-s", help="send max_speech_duration_s (bot sends it only when configured)")
    g.add_argument("--inference-path", default="/inference", help="whisper-cpp-server path")
    g = p.add_argument_group("fake engine")
    g.add_argument("--fake-delay", type=float, default=0.2, help="seconds per request")
    g.add_argument("--fake-per-audio", type=float, default=0.0, help="extra seconds per audio second")
    g.add_argument("--fake-serial", action="store_true",
                   help="serialise fake calls behind the engine lock, like one GPU stream")
    g.add_argument("--fake-seconds", type=float, default=120.0,
                   help="with --engine fake and no audio path, synthesise this much silence to cut")
    return p


def make_call(args):
    language = args.language or None
    if args.engine in ("http", "whisper-cpp-server"):
        token = None
        if args.token_file:
            token = Path(args.token_file).read_text(encoding="utf-8").strip() or None
        elif args.token_env:
            token = os.environ.get(args.token_env) or None
        if args.engine == "whisper-cpp-server":
            return WhisperCppServer(args.url, args.inference_path, args.prompt)
        return HttpVexa(args.url, token, language, args.prompt, args.format, args.model or "whisper-1",
                        args.min_silence_ms, args.max_speech_s)
    import engines
    eng = engines.make_engine(args.engine, args.model, fake_delay_s=args.fake_delay,
                              fake_per_audio_s=args.fake_per_audio, parakeet_dtype=args.parakeet_dtype)
    if args.engine == "fake" and args.fake_serial:
        eng.lock = threading.Lock()
    return InProcess(eng, language, args.prompt, use_lock=not args.no_engine_lock)


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        levels_n = [int(x) for x in str(args.workers).split(",") if x.strip()]
    except ValueError:
        raise SystemExit("--workers takes integers, e.g. 1,2,4,8")
    if not levels_n or min(levels_n) < 1:
        raise SystemExit("--workers needs at least one level >= 1")

    if args.audio:
        src = Path(args.audio)
        if not src.exists():
            raise SystemExit(f"audio not found: {src}")
        pcm = load_pcm(src, args.max_audio)
        source_name = src.name
    elif args.engine == "fake":
        pcm = array.array("h", bytes(int(args.fake_seconds * SAMPLE_RATE) * 2))
        source_name = f"<{args.fake_seconds:g}s of synthetic silence>"
    else:
        raise SystemExit("an audio path is required for real engines (see README for a sample)")

    window_s = args.window if args.window else args.stride * args.overlap
    windows = cut_windows(len(pcm), stride_s=args.stride, window_s=window_s, min_audio_s=args.min_audio,
                          max_window_s=args.max_window)
    if args.limit:
        windows = windows[:args.limit]
    if not windows:
        raise SystemExit("no windows: the audio is shorter than --min-audio")
    wstats = window_stats(windows, len(pcm))

    call = make_call(args)
    print(f"engine   {call.label}")
    print(f"audio    {source_name}: {wstats['source_audio_s']:.1f} s -> {wstats['windows']} windows, "
          f"mean {wstats['mean_window_s']:.2f} s, reprocess x{wstats['reprocess_factor']:.2f} "
          f"(stride {args.stride:g} s, window {window_s:g} s, min {args.min_audio:g} s)")
    t0 = time.perf_counter()
    call.setup()
    load_s = time.perf_counter() - t0
    print(f"setup    {load_s:.1f} s (model load / warm-up)")
    for i in range(max(0, args.warmup)):
        w = windows[i % len(windows)]
        try:
            call(pcm[w.start:w.end])
        except Busy:
            pass

    levels = []
    for n in levels_n:
        samples, elapsed = run_level(call, pcm, windows, n)
        lv = summarise(samples, elapsed, n, per_meeting=args.rpm_per_meeting, ceiling=args.busy_ceiling)
        errs = [s.status for s in samples if not s.ok]
        if errs:
            lv["first_error"] = errs[0]
        levels.append(lv)
        print(f"  level N={n}: {lv['requests_ok']} ok in {elapsed:.1f} s" + (f", {len(errs)} failed: {errs[0]}" if errs else ""))

    print()
    print(format_table(levels))
    best = max(levels, key=lambda lv: lv["requests_per_min"])
    print()
    print(f"Best level N={best['workers']}: {best['requests_per_min']:.1f} req/min flat out -> "
          f"{best['implied_meetings']:.2f} meetings at {args.rpm_per_meeting:g} req/min/meeting under "
          f"{args.busy_ceiling:.0%} busy (whole: {best['implied_meetings_whole']}).")
    print(f"RTX 5060 reference: {RTX5060_S_PER_REQUEST} s/request, "
          f"{RTX5060_S_PER_AUDIO_S} compute-s per audio-s -> "
          f"{implied_meetings(60 / RTX5060_S_PER_REQUEST, args.rpm_per_meeting, args.busy_ceiling):.2f} meetings "
          f"by the same rule.")

    result = {
        "tool": "tools/mac-stt/bench.py",
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "engine": args.engine,
        "engine_label": call.label,
        "model": getattr(getattr(call, "engine", None), "model", args.model),
        "settings": {"stride_s": args.stride, "window_s": window_s, "min_audio_s": args.min_audio,
                     "max_window_s": args.max_window, "language": args.language or None,
                     "prompt_sent": bool(args.prompt), "engine_lock": not args.no_engine_lock,
                     "rpm_per_meeting": args.rpm_per_meeting, "busy_ceiling": args.busy_ceiling,
                     "upload_format": getattr(call, "format", None),
                     "fake_delay_s": args.fake_delay if args.engine == "fake" else None},
        "audio": {"source": source_name, **wstats},
        "setup_s": round(load_s, 2),
        "host": host_info(),
        "packages": package_versions(),
        "reference_rtx5060": {"s_per_request": RTX5060_S_PER_REQUEST, "compute_s_per_audio_s": RTX5060_S_PER_AUDIO_S,
                              "req_per_min_measured": RTX5060_REQ_PER_MIN, "source": "RTX 5060 CUDA worker, 35.5 min Teams call"},
        "levels": levels,
    }
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(result, indent=2), encoding="utf-8")
        print(f"JSON     {args.json_out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
