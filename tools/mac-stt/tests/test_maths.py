"""Bench maths: requests per minute, implied meetings, percentiles, summary fields."""
import json

import pytest

import bench


def test_rpm_and_meetings():
    assert bench.requests_per_minute(120, 60.0) == 120.0
    assert bench.requests_per_minute(5, 0) == 0.0
    # 5060 measured: 0.76 s per request flat out = 78.9 req/min -> 2.40 meetings at 23/min under 70 %
    rpm = 60 / 0.76
    assert bench.implied_meetings(rpm) == pytest.approx(78.947 * 0.7 / 23, rel=1e-3)
    assert bench.implied_meetings(rpm) == pytest.approx(2.40, abs=0.01)
    assert bench.share_per_meeting(rpm) == pytest.approx(23 / rpm)
    assert bench.implied_meetings(46, per_meeting=23, ceiling=1.0) == 2.0


def test_percentile_matches_linear_interpolation():
    xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    assert bench.percentile(xs, 50) == 5.5
    assert bench.percentile(xs, 95) == pytest.approx(9.55)
    assert bench.percentile([3.0], 95) == 3.0


def test_summarise():
    samples = [bench.Sample(i, 8.0, 0.5, True) for i in range(10)]
    samples.append(bench.Sample(10, 8.0, 0.1, False, "busy", rejections=21))
    s = bench.summarise(samples, elapsed_s=5.0, workers=2)
    assert s["requests_ok"] == 10 and s["requests_failed"] == 1 and s["busy_503s"] == 21
    assert s["requests_per_min"] == 120.0
    assert s["box_s_per_request"] == 0.5
    assert s["compute_s_per_audio_s"] == pytest.approx(5.0 / 80.0, abs=1e-4)
    assert s["latency_s_per_audio_s"] == pytest.approx(5.0 / 80.0, abs=1e-4)
    assert s["implied_meetings"] == pytest.approx(120 * 0.7 / 23, abs=0.01)
    assert s["implied_meetings_whole"] == 3
    assert s["r_vs_rtx5060"] == pytest.approx(0.5 / 0.76, abs=1e-3)


def test_fake_bench_end_to_end(tmp_path, capsys):
    out = tmp_path / "r.json"
    rc = bench.main(["--engine", "fake", "--fake-delay", "0.02", "--fake-seconds", "40",
                     "--workers", "1,4", "--json", str(out)])
    assert rc == 0
    text = capsys.readouterr().out
    assert "meetings@70%" in text and "R vs 5060" in text
    data = json.loads(out.read_text())
    assert [lv["workers"] for lv in data["levels"]] == [1, 4]
    assert data["audio"]["windows"] == 10
    for lv in data["levels"]:
        assert lv["requests_ok"] == 10 and lv["requests_failed"] == 0
        assert lv["latency_mean_s"] >= 0.02
    # four unserialised fake workers finish faster than one
    assert data["levels"][1]["requests_per_min"] > data["levels"][0]["requests_per_min"] * 2


def test_fake_serial_does_not_scale(tmp_path):
    out = tmp_path / "r.json"
    bench.main(["--engine", "fake", "--fake-delay", "0.02", "--fake-seconds", "40", "--fake-serial",
                "--workers", "1,4", "--warmup", "0", "--json", str(out)])
    lv = json.loads(out.read_text())["levels"]
    assert lv[1]["requests_per_min"] < lv[0]["requests_per_min"] * 1.5
    assert lv[1]["latency_mean_s"] > lv[0]["latency_mean_s"] * 2      # queueing shows as latency


def test_wav_round_trip_and_multipart(tmp_path):
    import array
    pcm = array.array("h", [0, 1000, -1000, 32767] * 4000)
    p = tmp_path / "a.wav"
    p.write_bytes(bench.wav_bytes(pcm))
    assert bench.load_pcm(p) == pcm
    body, ctype = bench.multipart([("model", "whisper-1"), ("response_format", "verbose_json")],
                                  "file", "audio.wav", "audio/wav", b"RIFF")
    assert ctype.startswith("multipart/form-data; boundary=")
    assert body.index(b'name="file"; filename="audio.wav"') < body.index(b'name="model"')
    assert bench.bot_timeout_s(4.0, 100_000) == 30.0
    assert bench.bot_timeout_s(28.0, 900_000) == 90.0
