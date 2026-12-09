"""The shim answers in exactly the shape Vexa's bot reads (fake engine; no model, no real audio)."""
import asyncio
import io
import logging
import re

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

import app as shim
import engines

SR = 16000
# web/server/src/resources.ts line 262: the server's resource tracker reads the worker log with this.
TRACKER_LOG_LINE = re.compile(
    r"^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}),(\d{3}) - transcription\.main - INFO - "
    r"Worker \d+ completed in ([\d.]+)s - Duration: ([\d.]+)s")


def tone(seconds=4.0):
    t = np.arange(int(seconds * SR)) / SR
    return (0.1 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


def encode(audio, fmt):
    buf = io.BytesIO()
    sf.write(buf, audio, SR, format=fmt, subtype="PCM_16")
    return buf.getvalue()


def bot_form(language="en", prompt=None):
    """The fields transcription-client.ts sends (lines 391-455)."""
    data = {"model": "whisper-1", "response_format": "verbose_json", "timestamp_granularities": "word"}
    if language:
        data["language"] = language
    if prompt:
        data["prompt"] = prompt
    return data


def make_client(**kw):
    settings = shim.Settings(engine="fake", fake_delay_s=kw.pop("fake_delay_s", 0.0), **kw)
    return TestClient(shim.create_app(settings))


@pytest.mark.parametrize("fmt,ctype", [("FLAC", "audio/flac"), ("WAV", "audio/wav")])
def test_response_has_every_field_the_bot_reads(fmt, ctype):
    with make_client() as c:
        r = c.post("/v1/audio/transcriptions", data=bot_form(prompt="earlier confirmed text"),
                   files={"file": (f"audio.{fmt.lower()}", encode(tone(4.0), fmt), ctype)})
    assert r.status_code == 200, r.text
    body = r.json()
    # top level: transcription-client.ts lines 514-520, Vexa main.py lines 628-634
    assert set(body) >= {"text", "language", "language_probability", "duration", "segments"}
    assert body["language"] == "en"
    assert isinstance(body["text"], str) and body["text"]
    assert body["segments"], "fake engine returns segments for 4 s of audio"
    assert body["duration"] == body["segments"][-1]["end"]
    for i, s in enumerate(body["segments"]):
        # segment fields: client lines 490-498; Vexa main.py lines 561-579
        for k in ("id", "start", "end", "text", "avg_logprob", "no_speech_prob", "compression_ratio", "words"):
            assert k in s, k
        assert s["id"] == i
        assert isinstance(s["avg_logprob"], float) and isinstance(s["no_speech_prob"], float)
        assert s["end"] >= s["start"]
        for w in s["words"]:
            assert set(w) == {"word", "start", "end", "probability"}
        # nothing the shim synthesises trips the bot's always-on filter (confidence.ts)
        assert not (s["no_speech_prob"] > 0.6 and s["avg_logprob"] < -1.0)
        assert s["avg_logprob"] >= -1.3 and s["compression_ratio"] <= 2.4
    assert body["text"] == " ".join(s["text"].strip() for s in body["segments"])


def test_no_words_unless_asked_and_language_honoured():
    with make_client() as c:
        form = bot_form(language="de")
        form["timestamp_granularities"] = "segment"
        r = c.post("/v1/audio/transcriptions", data=form,
                   files={"file": ("audio.wav", encode(tone(3.0), "WAV"), "audio/wav")})
    body = r.json()
    assert body["language"] == "de"
    assert all("words" not in s for s in body["segments"])


def test_language_omitted_falls_back_to_default():
    with make_client(default_language="en") as c:
        r = c.post("/v1/audio/transcriptions", data=bot_form(language=None),
                   files={"file": ("audio.wav", encode(tone(3.0), "WAV"), "audio/wav")})
    assert r.json()["language"] == "en"
    assert r.json()["language_probability"] == 0.0


def test_silence_shape():
    with make_client() as c:
        r = c.post("/v1/audio/transcriptions", data=bot_form(),
                   files={"file": ("audio.wav", encode(np.zeros(SR // 4, np.float32), "WAV"), "audio/wav")})
    assert r.json() == {"text": "", "language": "en", "language_probability": 1.0, "duration": 0.0,
                        "segments": []}


def test_model_field_required_and_bad_audio_is_400():
    with make_client() as c:
        r = c.post("/v1/audio/transcriptions", data={"response_format": "verbose_json"},
                   files={"file": ("audio.wav", encode(tone(), "WAV"), "audio/wav")})
        assert r.status_code == 422                       # FastAPI's answer for a missing Form(...)
        r = c.post("/v1/audio/transcriptions", data=bot_form(),
                   files={"file": ("audio.flac", b"not audio at all", "audio/flac")})
        assert r.status_code == 400
        # the bot switches to WAV when a refusal mentions decode / format (client line 272)
        assert re.search(r"flac|format|decode|unsupported|invalid (audio|file)", r.json()["detail"], re.I)


def test_auth_bearer_and_x_api_key():
    with make_client(api_token="t0ken-for-tests") as c:
        files = {"file": ("audio.wav", encode(tone(3.0), "WAV"), "audio/wav")}
        assert c.post("/v1/audio/transcriptions", data=bot_form(), files=files).status_code == 401
        r = c.post("/v1/audio/transcriptions", data=bot_form(), files=files,
                   headers={"Authorization": "Bearer wrong"})
        assert r.status_code == 401
        r = c.post("/v1/audio/transcriptions", data=bot_form(), files=files,
                   headers={"Authorization": "Bearer t0ken-for-tests"})
        assert r.status_code == 200
        r = c.post("/v1/audio/transcriptions", data=bot_form(), files=files,
                   headers={"X-API-Key": "t0ken-for-tests"})
        assert r.status_code == 200
        assert c.get("/health").status_code == 200        # health is open, as in Vexa


def test_health_shape():
    with make_client(worker_id="7") as c:
        h = c.get("/health").json()
    assert h["status"] == "healthy" and h["worker_id"] == "7" and h["engine"] == "fake"


def test_health_503_before_model_loaded():
    application = shim.create_app(shim.Settings(engine="fake"))
    import httpx

    async def go():
        transport = httpx.ASGITransport(app=application)   # no lifespan: model never loads
        async with httpx.AsyncClient(transport=transport, base_url="http://shim") as c:
            return await c.get("/health")

    assert asyncio.run(go()).status_code == 503


def test_503_with_retry_after_when_full():
    settings = shim.Settings(engine="fake", fake_delay_s=0.5, max_active_requests=1)
    application = shim.create_app(settings)
    application.state.service.load()
    import httpx

    async def go():
        transport = httpx.ASGITransport(app=application)
        async with httpx.AsyncClient(transport=transport, base_url="http://shim") as c:
            def post():
                return c.post("/v1/audio/transcriptions", data=bot_form(),
                              files={"file": ("audio.wav", encode(tone(3.0), "WAV"), "audio/wav")})
            first = asyncio.create_task(post())
            await asyncio.sleep(0.15)                     # first now holds the only slot
            second = await post()
            return await first, second

    first, second = asyncio.run(go())
    assert first.status_code == 200
    assert second.status_code == 503
    assert second.headers["retry-after"] == "1"
    assert "busy" in second.json()["detail"].lower()


def test_log_line_matches_vexa_and_server_tracker():
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(logging.Formatter(shim.LOG_FORMAT))
    shim.logger.addHandler(handler)
    try:
        with make_client(worker_id="2") as c:
            c.post("/v1/audio/transcriptions", data=bot_form(),
                   files={"file": ("audio.wav", encode(tone(4.0), "WAV"), "audio/wav")})
    finally:
        shim.logger.removeHandler(handler)
    lines = [ln for ln in stream.getvalue().splitlines() if "completed in" in ln]
    assert len(lines) == 1, stream.getvalue()
    m = TRACKER_LOG_LINE.match(lines[0])
    assert m, lines[0]
    assert float(m.group(5)) == pytest.approx(4.0, abs=0.01)    # Duration = end of last segment
    assert re.search(r"Segments: \d+, Language: en, Audio: 4\.00s, Engine: fake$", lines[0])


def test_shape_response_synthesis_rules():
    s = shim.Settings(engine="fake")
    out = {"language": None, "segments": [
        {"start": 0.0, "end": 1.0, "text": " sure", "confidence": 0.05},          # very unsure
        {"start": 1.0, "end": 2.0, "text": " fine", "token_logprob": -0.1},
        {"start": 2.0, "end": 3.0, "text": " real", "avg_logprob": -1.5, "no_speech_prob": 0.7,
         "compression_ratio": 1.1},                                               # engine's own values
        {"start": 3.0, "end": 4.0, "text": " none"},
    ]}
    r = shim.shape_response(out, requested_language=None, want_words=False, settings=s)
    seg = r["segments"]
    assert seg[0]["avg_logprob"] == -1.0                    # floored (AVG_LOGPROB_FLOOR)
    assert seg[1]["avg_logprob"] == -0.1
    assert seg[2]["avg_logprob"] == -1.5 and seg[2]["no_speech_prob"] == 0.7   # passed through
    assert seg[3]["avg_logprob"] == engines.AVG_LOGPROB_DEFAULT
    assert seg[0]["no_speech_prob"] == engines.NO_SPEECH_PROB_DEFAULT
    assert seg[0]["compression_ratio"] == pytest.approx(engines.compression_ratio("sure"))
    s.avg_logprob_floor = None
    r = shim.shape_response(out, requested_language=None, want_words=False, settings=s)
    assert r["segments"][0]["avg_logprob"] < -2.9


def test_compression_ratio_flags_loops():
    assert engines.compression_ratio("the cat sat on the mat") < 2.4
    assert engines.compression_ratio("thank you " * 40) > 2.4


def test_parakeet_token_merge():
    class T:
        def __init__(self, text, start, end, confidence):
            self.text, self.start, self.end = text, start, end
            self.duration, self.confidence = end - start, confidence

    words = engines._words_from_tokens([T(" Hel", 0.0, 0.2, 0.9), T("lo", 0.2, 0.4, 0.7),
                                        T(" world", 0.5, 0.9, 0.8), T(".", 0.9, 0.95, 1.0)])
    assert [w["word"] for w in words] == [" Hello", " world."]
    assert words[0]["start"] == 0.0 and words[0]["end"] == 0.4
    assert words[0]["probability"] == pytest.approx(0.8)


def test_settings_from_env():
    s = shim.Settings.from_env({"STT_ENGINE": "mlx-whisper", "MAX_ACTIVE_REQUESTS": "4",
                                "FAIL_FAST_WHEN_BUSY": "false", "AVG_LOGPROB_FLOOR": "none",
                                "API_TOKEN": " x ", "WORKER_ID": "3"})
    assert (s.engine, s.max_active_requests, s.fail_fast_when_busy, s.avg_logprob_floor, s.api_token,
            s.worker_id) == ("mlx-whisper", 4, False, None, "x", "3")
    assert engines.resolve_model("parakeet-mlx", "parakeet-tdt-0.6b-v3") == "mlx-community/parakeet-tdt-0.6b-v3"
    assert engines.resolve_model("mlx-whisper", "large-v3-turbo") == "mlx-community/whisper-large-v3-turbo"
