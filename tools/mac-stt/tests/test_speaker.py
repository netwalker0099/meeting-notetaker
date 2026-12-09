"""POST /v1/speaker/embeddings with the fake embedder (no model, no real audio: synthetic tones)."""
import io
import json
import logging
import re

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

import app as shim
import speaker

SR = 16000


def tone(seconds, hz=220.0, amp=0.1, phase=0.0):
    t = np.arange(int(round(seconds * SR))) / SR
    return (amp * np.sin(2 * np.pi * hz * t + phase)).astype(np.float32)


def encode(audio, fmt):
    buf = io.BytesIO()
    sf.write(buf, audio, SR, format=fmt, subtype="PCM_16")
    return buf.getvalue()


def upload(audio, fmt="FLAC"):
    ctype = "audio/flac" if fmt == "FLAC" else "audio/wav"
    return {"file": (f"clip.{fmt.lower()}", encode(audio, fmt), ctype)}


def make_client(embedder="fake", **kw):
    settings = shim.Settings(engine="fake", fake_delay_s=0.0, **kw)
    emb = speaker.FakeSpeakerEmbedder() if embedder == "fake" else embedder
    return TestClient(shim.create_app(settings, speaker_embedder=emb))


def cos(a, b):
    return float(np.dot(np.asarray(a), np.asarray(b)))


# ------------------------------------------------------------- fake embedder

def test_fake_embedder_separates_voices_and_is_deterministic():
    e = speaker.FakeSpeakerEmbedder()
    low_a = e.embed(tone(3.0, 140))
    low_b = e.embed(tone(2.0, 140, amp=0.3, phase=1.0))        # same "voice", louder, shorter
    high = e.embed(tone(3.0, 260))
    assert low_a.shape == (e.dim,) and low_a.dtype == np.float32
    assert np.linalg.norm(low_a) == pytest.approx(1.0, abs=1e-5)
    assert cos(low_a, low_b) > 0.9
    assert cos(low_a, high) < 0.3
    assert np.array_equal(e.embed(tone(3.0, 140)), low_a)        # deterministic
    assert np.linalg.norm(e.embed(np.zeros(SR, np.float32))) == pytest.approx(1.0, abs=1e-5)


def test_make_speaker_embedder():
    assert speaker.make_speaker_embedder(None) is None
    assert isinstance(speaker.make_speaker_embedder("fake"), speaker.FakeSpeakerEmbedder)
    real = speaker.make_speaker_embedder("~/notetaker/models/x.onnx", num_threads=2)
    assert isinstance(real, speaker.SherpaOnnxSpeakerEmbedder)
    assert real.model_name == "x" and real.num_threads == 2      # nothing imported or loaded yet


# ------------------------------------------------------------- endpoint

@pytest.mark.parametrize("fmt", ["FLAC", "WAV"])
def test_whole_clip(fmt):
    with make_client() as c:
        r = c.post("/v1/speaker/embeddings", files=upload(tone(3.0, 140), fmt))
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body) == {"model", "dim", "sample_rate", "embeddings", "durations"}
    assert body["model"] == "fake-speaker" and body["sample_rate"] == 16000
    assert len(body["embeddings"]) == 1 and len(body["embeddings"][0]) == body["dim"]
    assert body["durations"] == [pytest.approx(3.0, abs=0.01)]
    assert np.linalg.norm(body["embeddings"][0]) == pytest.approx(1.0, abs=1e-4)


def test_segments_pick_out_two_voices():
    clip = np.concatenate([tone(2.0, 140), tone(2.5, 260), tone(1.5, 140)])
    with make_client() as c:
        r = c.post("/v1/speaker/embeddings", files=upload(clip),
                   data={"segments": json.dumps([[0, 2.0], [2.0, 4.5], [4.5, 6.0]])})
    assert r.status_code == 200, r.text
    body = r.json()
    a, b, a2 = body["embeddings"]
    assert body["durations"] == [pytest.approx(2.0), pytest.approx(2.5), pytest.approx(1.5)]
    assert cos(a, a2) > 0.9 and cos(a, b) < 0.3


def test_long_clip_capped_at_max_sec():
    with make_client(speaker_max_sec=4.0) as c:
        r = c.post("/v1/speaker/embeddings", files=upload(tone(6.0)))
    assert r.status_code == 200
    assert r.json()["durations"] == [pytest.approx(4.0)]


@pytest.mark.parametrize("segments,needle", [
    (None, "clip is 0.80s"),
    (json.dumps([[0, 0.5]]), "segments[0] is 0.50s"),
])
def test_too_short_is_422(segments, needle):
    data = {"segments": segments} if segments else None
    with make_client() as c:
        r = c.post("/v1/speaker/embeddings", files=upload(tone(0.8 if not segments else 3.0)), data=data)
    assert r.status_code == 422
    assert needle in r.json()["error"] and "SPEAKER_MIN_SEC=1s" in r.json()["error"]


@pytest.mark.parametrize("segments", ["not json", "[]", "[[1]]", "[[2, 1]]", "[[0, 9]]", '[["a", 2]]'])
def test_bad_segments_is_422(segments):
    with make_client() as c:
        r = c.post("/v1/speaker/embeddings", files=upload(tone(3.0)), data={"segments": segments})
    assert r.status_code == 422 and "segments" in r.json()["error"]


def test_bad_audio_is_400():
    with make_client() as c:
        r = c.post("/v1/speaker/embeddings", files={"file": ("x.flac", b"not audio", "audio/flac")})
    assert r.status_code == 400 and "decode" in r.json()["error"].lower()


def test_unconfigured_is_503_and_health_says_so():
    with make_client(embedder=None) as c:
        r = c.post("/v1/speaker/embeddings", files=upload(tone(3.0)))
        h = c.get("/health")
    assert r.status_code == 503
    assert r.json() == {"error": "speaker embeddings not configured"}
    assert h.status_code == 200 and h.json()["status"] == "healthy"     # STT unaffected
    assert h.json()["speaker"] == {"configured": False, "model": None, "dim": None}


def test_missing_sherpa_or_model_is_503_not_a_crash():
    emb = speaker.SherpaOnnxSpeakerEmbedder("does-not-exist.onnx")
    with make_client(embedder=emb) as c:
        r = c.post("/v1/speaker/embeddings", files=upload(tone(3.0)))
        h = c.get("/health").json()
    assert r.status_code == 503 and r.json()["error"].startswith("speaker embeddings unavailable")
    assert h["status"] == "healthy" and h["speaker"]["configured"] is False


def test_health_reports_speaker_model():
    with make_client() as c:
        h = c.get("/health").json()
    assert h["speaker"] == {"configured": True, "model": "fake-speaker", "dim": 32}
    for k in ("status", "worker_id", "timestamp", "model", "engine", "device", "gpu_available"):
        assert k in h                                                    # existing shape kept


def test_auth():
    with make_client(api_token="t0ken-for-tests") as c:
        assert c.post("/v1/speaker/embeddings", files=upload(tone(3.0))).status_code == 401
        r = c.post("/v1/speaker/embeddings", files=upload(tone(3.0)), headers={"Authorization": "Bearer nope"})
        assert r.status_code == 401
        r = c.post("/v1/speaker/embeddings", files=upload(tone(3.0)),
                   headers={"Authorization": "Bearer t0ken-for-tests"})
        assert r.status_code == 200
        r = c.post("/v1/speaker/embeddings", files=upload(tone(3.0)), headers={"X-API-Key": "t0ken-for-tests"})
        assert r.status_code == 200


def test_not_counted_against_stt_gate_and_off_the_stt_thread():
    seen = {}

    class Spy(speaker.FakeSpeakerEmbedder):
        def _embed_raw(self, audio):
            import threading
            seen["thread"] = threading.current_thread().name
            return super()._embed_raw(audio)

    with make_client(embedder=Spy(), max_active_requests=1) as c:
        svc = c.app.state.service
        import asyncio
        asyncio.run(svc.semaphore.acquire())        # STT gate full
        try:
            r = c.post("/v1/speaker/embeddings", files=upload(tone(3.0)))
        finally:
            svc.semaphore.release()
    assert r.status_code == 200
    assert seen["thread"].startswith("speaker")


def test_log_line_and_stt_line_untouched():
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(logging.Formatter(shim.LOG_FORMAT))
    shim.logger.addHandler(handler)
    try:
        with make_client() as c:
            c.post("/v1/speaker/embeddings", files=upload(np.concatenate([tone(2.0), tone(1.1)])),
                   data={"segments": "[[0, 2], [2, 3.1]]"})
    finally:
        shim.logger.removeHandler(handler)
    lines = [ln for ln in stream.getvalue().splitlines() if "speaker embeddings:" in ln]
    assert len(lines) == 1, stream.getvalue()
    assert re.search(r" - transcription\.main - INFO - speaker embeddings: n=2 audio=3\.10s in [\d.]+s "
                     r"model=fake-speaker$", lines[0])
    assert "completed in" not in stream.getvalue()      # never mistaken for an STT request by the tracker


def test_settings_from_env_speaker():
    s = shim.Settings.from_env({"SPEAKER_MODEL": " ~/notetaker/models/m.onnx ", "SPEAKER_NUM_THREADS": "2",
                                "SPEAKER_MIN_SEC": "1.5", "SPEAKER_MAX_SEC": "8"})
    assert (s.speaker_model, s.speaker_num_threads, s.speaker_min_sec, s.speaker_max_sec) == \
        ("~/notetaker/models/m.onnx", 2, 1.5, 8.0)
    d = shim.Settings.from_env({})
    assert (d.speaker_model, d.speaker_num_threads, d.speaker_min_sec, d.speaker_max_sec) == (None, 1, 1.0, 10.0)
