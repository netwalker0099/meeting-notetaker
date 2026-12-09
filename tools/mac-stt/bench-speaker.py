"""Latency bench for the shim's POST /v1/speaker/embeddings (README "Speaker embeddings").

Sends N clips of --seconds each, the way the Vexa bot will (16 kHz mono FLAC, or WAV), to a running
shim and prints p50 / p95 / mean / max client-side latency. Clips are cut from a speech file when one
is given (consecutive slices, wrapping round), else synthesised: a harmonic tone with a little noise,
pitch varying per clip, which costs the model the same compute as speech.

  python -I tools/mac-stt/bench-speaker.py --url http://127.0.0.1:8083 --n 200 --seconds 3
  python -I tools/mac-stt/bench-speaker.py ~/stt-sample/sample.wav --n 200 --concurrency 4

Target on the M3 Ultra (CPU, SPEAKER_NUM_THREADS=1): p50 <= 0.05 s for a 3 s clip. The latency
includes upload, FLAC decode and JSON; the shim's own log line ("speaker embeddings: ... in Xs")
gives the server-side figure. The token is read from --token-env / --token-file and never printed.
"""
from __future__ import annotations

import argparse
import array
import json
import math
import os
import random
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import bench  # noqa: E402  (load_pcm, wav_bytes, flac_bytes, multipart, percentile)

SR = bench.SAMPLE_RATE


def synth_clip(seconds: float, seed: int) -> array.array:
    rnd = random.Random(seed)
    f0 = rnd.uniform(90.0, 260.0)
    n = int(round(seconds * SR))
    out = array.array("h", bytes(2 * n))
    for i in range(n):
        t = i / SR
        x = sum(math.sin(2 * math.pi * f0 * k * t) / k for k in range(1, 6))
        out[i] = int(max(-1.0, min(1.0, 0.08 * x + rnd.gauss(0.0, 0.005))) * 32767)
    return out


def clips_from(pcm: array.array, seconds: float, n: int) -> list[array.array]:
    size = int(round(seconds * SR))
    if len(pcm) < size:
        raise SystemExit(f"source has {len(pcm) / SR:.1f}s, need at least {seconds}s")
    count = max(1, len(pcm) // size)
    return [pcm[(i % count) * size:(i % count + 1) * size] for i in range(n)]


def read_token(args) -> str | None:
    if args.token_file:
        return Path(args.token_file).read_text(encoding="utf-8").strip() or None
    return (os.environ.get(args.token_env) or "").strip() or None


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0],
                                formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    p.add_argument("audio", nargs="?", help="optional speech file or directory (.wav/.flac) to cut clips from")
    p.add_argument("--url", default="http://127.0.0.1:8083", help="shim base URL")
    p.add_argument("--n", type=int, default=200, help="timed requests")
    p.add_argument("--seconds", type=float, default=3.0, help="clip length")
    p.add_argument("--segments", type=int, default=0,
                   help="split each clip into this many equal segments (0 = whole clip, no segments field)")
    p.add_argument("--concurrency", type=int, default=1, help="parallel clients")
    p.add_argument("--warmup", type=int, default=5, help="untimed requests first")
    p.add_argument("--format", default="flac", choices=["flac", "wav"])
    p.add_argument("--token-env", default="STT_TOKEN", help="environment variable holding the bearer token")
    p.add_argument("--token-file", help="file holding the bearer token, e.g. .stt-token")
    p.add_argument("--json", dest="json_out", help="write the result as JSON here")
    args = p.parse_args(argv)

    url = args.url.rstrip("/") + "/v1/speaker/embeddings"
    token = read_token(args)
    total = args.n + args.warmup
    if args.audio:
        clips = clips_from(bench.load_pcm(Path(args.audio).expanduser()), args.seconds, total)
    else:
        uniq = [synth_clip(args.seconds, s) for s in range(min(total, 16))]
        clips = [uniq[i % len(uniq)] for i in range(total)]
    encode = bench.flac_bytes if args.format == "flac" else bench.wav_bytes
    ctype = "audio/flac" if args.format == "flac" else "audio/wav"
    fields = []
    if args.segments > 0:
        step = args.seconds / args.segments
        fields.append(("segments", json.dumps([[round(i * step, 3), round((i + 1) * step, 3)]
                                                for i in range(args.segments)])))
    bodies = [bench.multipart(fields, "file", f"clip.{args.format}", ctype, encode(c)) for c in clips]

    def post(i: int) -> tuple[float, dict]:
        body, content_type = bodies[i]
        req = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": content_type})
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                out = json.loads(r.read())
        except urllib.error.HTTPError as e:
            raise SystemExit(f"HTTP {e.code}: {e.read()[:300].decode('utf-8', 'replace')}")
        return time.perf_counter() - t0, out

    first = None
    for i in range(args.warmup):
        _, first = post(i)
    lat: list[float] = []
    lock = threading.Lock()
    next_i = [args.warmup]

    def worker():
        while True:
            with lock:
                i = next_i[0]
                if i >= total:
                    return
                next_i[0] += 1
            dt, out = post(i)
            with lock:
                lat.append(dt)

    t0 = time.perf_counter()
    threads = [threading.Thread(target=worker) for _ in range(max(1, args.concurrency))]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    wall = time.perf_counter() - t0

    info = first or post(0)[1]
    res = {
        "url": url, "model": info.get("model"), "dim": info.get("dim"), "n": len(lat),
        "seconds": args.seconds, "segments": args.segments, "concurrency": args.concurrency,
        "format": args.format, "source": "file" if args.audio else "synthetic",
        "p50_s": round(bench.percentile(lat, 50), 4), "p95_s": round(bench.percentile(lat, 95), 4),
        "mean_s": round(sum(lat) / len(lat), 4), "max_s": round(max(lat), 4),
        "req_per_s": round(len(lat) / wall, 2), "host": bench.host_info(),
    }
    print(f"{res['model']} dim={res['dim']}  {res['n']} x {args.seconds:g}s {args.format}"
          f"{f' ({args.segments} segments)' if args.segments else ''}, concurrency {args.concurrency}")
    print(f"p50 {res['p50_s'] * 1000:.1f} ms   p95 {res['p95_s'] * 1000:.1f} ms   "
          f"mean {res['mean_s'] * 1000:.1f} ms   max {res['max_s'] * 1000:.1f} ms   {res['req_per_s']} req/s")
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(res, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
