"""The window cutter reproduces the bot's submit pattern: every 4 s, trailing window, >= 3 s."""
import pytest

import bench

SR = bench.SAMPLE_RATE


def secs(windows):
    return [(w.start / SR, w.end / SR) for w in windows]


def test_default_pattern_counts_and_overlap():
    ws = bench.cut_windows(60 * SR, stride_s=4, window_s=8, min_audio_s=3)
    assert len(ws) == 15                      # submits at 4, 8, ..., 60
    assert secs(ws)[:3] == [(0, 4), (0, 8), (4, 12)]
    for a, b in zip(ws[1:], ws[2:]):
        assert b.end - a.end == 4 * SR        # one submit every stride
        assert a.end - b.start == 4 * SR      # consecutive windows overlap by window - stride
    st = bench.window_stats(ws, 60 * SR)
    assert st["submitted_audio_s"] == 4 + 14 * 8
    assert st["reprocess_factor"] == pytest.approx(116 / 60, abs=1e-3)   # about 2x, like the 2.04 measured


def test_min_audio_skips_short_submits():
    ws = bench.cut_windows(60 * SR, stride_s=2, window_s=6, min_audio_s=3)
    assert ws[0].start == 0 and ws[0].end == 4 * SR     # the 2 s submit is skipped
    assert all(w.seconds >= 3 for w in ws)
    assert [w.index for w in ws] == list(range(len(ws)))


def test_tail_submit_and_max_window():
    ws = bench.cut_windows(int(10.5 * SR), stride_s=4, window_s=40, min_audio_s=3, max_window_s=30)
    assert secs(ws) == [(0, 4), (0, 8), (0, 10.5)]      # final submit at end of audio
    ws = bench.cut_windows(100 * SR, stride_s=4, window_s=40, min_audio_s=3, max_window_s=30)
    assert max(w.seconds for w in ws) == 30


def test_short_audio_gives_no_windows_and_bad_args_raise():
    assert bench.cut_windows(2 * SR, min_audio_s=3) == []
    assert bench.cut_windows(0) == []
    with pytest.raises(ValueError):
        bench.cut_windows(SR, stride_s=0)
