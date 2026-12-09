# mac-stt: transcription and speaker embeddings on an Apple-silicon Mac

Two tools:

- **`shim/`** is a FastAPI service that speaks exactly the API Vexa's bot uses
  (`POST /v1/audio/transcriptions`, `GET /health`) on top of parakeet-mlx (default), mlx-whisper or a
  fake engine, with Vexa's 503 admission, bearer auth and worker log line. It also serves
  `POST /v1/speaker/embeddings` for the Teams speaker-centroid patch (section 7).
- **`bench.py`** replays Vexa's request pattern (a submit every 4 s carrying the trailing window,
  about 2x overlap) against an Apple-native engine at 1, 2, 4 and 8 concurrent workers, and prints
  latency, seconds per request, compute seconds per audio second, requests per minute and the
  meetings that implies. With `--engine http` it runs the same pattern against any
  OpenAI-compatible endpoint, for a like-for-like comparison with a CUDA box.

| File | What it is |
|---|---|
| `shim/app.py` | the Vexa-compatible service |
| `shim/engines.py` | parakeet-mlx, mlx-whisper and fake engines, shared by both tools |
| `shim/speaker.py` | speaker embedders for `POST /v1/speaker/embeddings`: sherpa-onnx and fake (section 7) |
| `shim/.env.example`, `shim/run.sh`, `shim/launchd/com.meeting-notetaker.mac-stt.plist` | configuration and a per-user launchd service (the system-wide daemon is in `tools/mac`) |
| `bench.py` | the bench (standard library only, except the engine you choose and FLAC) |
| `bench-speaker.py` | latency bench for the speaker endpoint (section 7) |
| `results/*.json` | bench results from an M3 Ultra (settings, host chip, timings; no transcript text) |
| `requirements-mac.txt` | pinned packages for the Mac |
| `requirements-dev.txt` | pinned packages for the tests (any OS) |
| `tests/` | `python -I -m pytest tools/mac-stt/tests` |

## 1. Ten-minute quick start

Any Apple Silicon Mac with macOS 14 or later works. Use Python 3.12 (python.org or `brew install
python@3.12`) and `brew install ffmpeg` (needed only to convert the sample).

```bash
# 1. code and packages (only tools/mac-stt is needed for this part)
cd ~/notetaker/app
python3.12 -m venv ~/notetaker/venv/mac-stt
~/notetaker/venv/mac-stt/bin/python -m pip install -r tools/mac-stt/requirements-mac.txt

# 2. a public-domain speech sample: LibriVox "Around the World in 80 Days", chapter 1
#    (about 12 minutes, one reader; LibriVox recordings are public domain). 5.7 MB.
mkdir -p ~/stt-sample && cd ~/stt-sample
curl -LO https://archive.org/download/around_the_world1_librivox/around80days_01_verne_64kb.mp3
ffmpeg -i around80days_01_verne_64kb.mp3 -ar 16000 -ac 1 -c:a pcm_s16le sample.wav
cd ~/notetaker/app
# Alternative: any LibriSpeech folder (openslr.org/12, CC BY 4.0), e.g. one speaker directory of
# dev-clean; bench.py accepts a directory and concatenates its .flac files in name order.

# 3. the bench: Parakeet v2, v3, then Whisper turbo (greedy). Models download on first use (~2.5 GB in all).
PY=~/notetaker/venv/mac-stt/bin/python
mkdir -p results
$PY -I tools/mac-stt/bench.py ~/stt-sample/sample.wav --engine parakeet-mlx --model parakeet-tdt-0.6b-v2 --json results/parakeet-v2.json
$PY -I tools/mac-stt/bench.py ~/stt-sample/sample.wav --engine parakeet-mlx --model parakeet-tdt-0.6b-v3 --json results/parakeet-v3.json
$PY -I tools/mac-stt/bench.py ~/stt-sample/sample.wav --engine mlx-whisper --model large-v3-turbo   --json results/mlx-whisper-turbo.json

# 4. the shim, then the same bench through it over HTTP (what a bot would really see)
cp tools/mac-stt/shim/.env.example tools/mac-stt/shim/.env && chmod 600 tools/mac-stt/shim/.env
#    edit .env: API_TOKEN = the value of .stt-token at the repo root (= Vexa's TRANSCRIPTION_SERVICE_TOKEN)
zsh tools/mac-stt/shim/run.sh          # leave running; in a second terminal:
curl -s http://127.0.0.1:8083/health
STT_TOKEN='paste-token' $PY -I tools/mac-stt/bench.py ~/stt-sample/sample.wav --engine http \
    --url http://127.0.0.1:8083 --json results/shim-parakeet-v2.json
```

Run the bench with the Mac otherwise idle and on mains power. Each run prints a table and, with
`--json`, writes the full result: settings, window statistics, host chip and memory (`sysctl`),
package versions, and every level. The JSON holds no transcript text, so `results/*.json` can be
committed. The `results/` here are from an M3 Ultra: Parakeet v2 answers a 4 s window in well under
100 ms, so one Mac carries many concurrent meetings.

## 2. What the bench does and prints

**Window cutter.** `cut_windows()` reproduces the bot's cadence on one speaker's audio: a submit at
every `--stride` seconds (4, the bot's `BOT_SPEAKER_SUBMIT_INTERVAL_SEC`), plus one at the end of the
audio, each carrying the trailing `--window` seconds (default stride x `--overlap` 2 = 8 s), skipping
any submit with less than `--min-audio` (3 s, `BOT_SPEAKER_MIN_AUDIO_SEC`) and never more than
`--max-window` (30 s, the bot's cap). With the defaults every second of speech is sent about twice
(reprocess factor 1.93 to 2.0). The real bot grows a window until two answers agree and then drops
the confirmed part, so its windows vary; this cutter is the fixed-window equivalent with the same
request rate and overlap.

**Levels.** For each N in `--workers 1,2,4,8`, N threads drain one queue holding every window, as
fast as the engine answers (closed loop: this measures capacity). In-process MLX engines are
serialised behind one lock unless `--no-engine-lock` is given, because one model on one GPU stream
does not run two requests at once and MLX thread safety is not assumed; through the shim
(`--engine http`) the shim does the same. A 503 or 429 is counted in `503s` and the window is
retried after `min(Retry-After, 0.25 s)`; latency is that of the attempt that succeeded.

| Column | Meaning |
|---|---|
| `mean s`, `p95 s` | per-request latency (time from send to answer) |
| `box s/req` | wall time of the level / requests answered: the box's cost per request |
| `s/audio-s` | wall time / audio seconds submitted (the compute seconds per submitted audio second) |
| `req/min` | requests answered per minute, flat out |
| `meetings@70%` | `req/min x 0.70 / 23`: meetings carried at 23 requests a minute each under a 70 % busy ceiling (`--rpm-per-meeting`, `--busy-ceiling`) |

The JSON adds `latency_p50_s`, `latency_max_s`, `latency_s_per_audio_s` (sum of latencies / audio),
`share_per_meeting` (23 / req/min) and `implied_meetings_whole`.

Parakeet's cost grows with the audio sent while Whisper's is a fixed 30 s encode, so for Parakeet
the window length matters; run it at `--window 5` and `--window 8` to bracket the real bot.
Throughput is not the only test: at the chosen load the p95 latency must stay well under the bot's
per-request timeout and under the 4 s submit interval for drafts to keep up. Quality is not
measured here.

Other engines: `--engine whisper-cpp-server --url http://127.0.0.1:8080` posts WAV to whisper.cpp's
`whisper-server` (`/inference`, form fields `file`, `temperature`, `response_format`, `prompt`;
language is fixed at server start with `-l en`); `--engine fake --fake-delay 0.2 [--fake-serial]`
exercises the bench anywhere.

## 3. Vexa's request and response, as the shim implements them

Read from the Vexa source at commit 6b26f7b (the `v0.13.4-rc.2` images). Client:
`core/meetings/modules/whisper/src/transcription-client.ts`. Unit:
`core/meetings/services/transcription/src/transcription/main.py`.

**Request:**

| Part | Value |
|---|---|
| URL | `{TRANSCRIPTION_SERVICE_URL}/v1/audio/transcriptions`; the path is appended when missing |
| `file` | `audio.flac`, `Content-Type: audio/flac`: 16 kHz mono 16-bit FLAC from the bot's own encoder. Falls back to `audio.wav` (16-bit PCM WAV) for this and later requests when a 4xx body matches `/flac\|format\|decode\|unsupported\|invalid (audio\|file)/i` |
| `model` | `TRANSCRIPTION_MODEL`, default `whisper-1`. Required by the unit and ignored by it |
| `response_format` | `verbose_json`; downgraded to `json` once if a 4xx mentions verbose_json |
| `language` | only when set (`BOT_LANGUAGE`; the server sends `en` by default) |
| `timestamp_granularities` | `word`, always. The unit returns `words` only when this contains `word` |
| `max_speech_duration_s`, `min_silence_duration_ms` | only when configured; the Teams lane sets neither |
| `prompt` | the previous confirmed text, when there is one |
| Auth | `Authorization: Bearer <token>` when a token is configured. The unit also accepts `X-API-Key`; with `API_TOKEN` unset it accepts everything |
| Timeout | `max(30 s, 3 x audio seconds + body bytes / 16 KiB/s)`, capped at 90 s (`BOT_STT_TIMEOUT_SEC`) |
| Concurrency, back-off | per bot at most 8 in flight (`stt-gate.ts`). 429 and 503 are "overloaded": the shared gate pauses all submissions for `Retry-After` and 3 consecutive overloads open a breaker; other 5xx retry 3 times at 1, 2, 4 s |

**Response the bot parses:**

| Field | Use |
|---|---|
| `segments[]` | each mapped to `start`, `end`, `text`, `avg_logprob`, `no_speech_prob`, `compression_ratio`, `words`. The unit also sends `id`, `seek` (0), `tokens` ([]), `temperature`, `audio_start`, `audio_end` |
| `words[]` | `{word, start, end, probability}` |
| `text` | used only when there are no segments; otherwise the bot rebuilds text from the kept segments |
| `language` | falls back to the requested language, then `unknown` |
| `language_probability` | optional, default 0 |
| `duration` | the unit reports the **end of the last segment**, 0 for silence, not the clip length |

Segments are then filtered by the bot (`confidence.ts`): dropped when `no_speech_prob > 0.6` and
`avg_logprob < -1.0`, when `compression_ratio > 2.4`, or when `avg_logprob < -1.3`; with
`BOT_STT_CONFIDENCE_FILTER=strict`, also below -1.0 on windows of 8 s or more. A segment whose audio
RMS is under 0.004 is dropped as text invented over silence.

**Admission:** `MAX_ACTIVE_REQUESTS` (alias `MAX_CONCURRENT_TRANSCRIPTIONS`) defaults to 20 for
`DEVICE=cuda` and 2 for anything else. With `FAIL_FAST_WHEN_BUSY=true` (Vexa's default) a request
that finds the semaphore full gets **503 `Service busy. Please retry later.` with `Retry-After: 1`**
(`BUSY_RETRY_AFTER_S`) at once; with it off, requests queue up to `MAX_QUEUE_SIZE` and then get 503.
On a Mac run with fail-fast off and a queue of 20 (`.env.example` does): a single 503 pauses every
submission from that bot for the Retry-After and three in a row open its breaker, whereas Parakeet
clears a full queue in under two seconds. `TRANSCRIPTION_TIMEOUT_S` (120 s) answers 504. `/health`
returns 200 with `status: healthy` or 503 before the model loads.

**Log line**, with the format `%(asctime)s - %(name)s - %(levelname)s - %(message)s` and logger
`transcription.main`:

```
2026-11-30 08:45:02,396 - transcription.main - INFO - Worker 2 completed in 0.10s - Duration: 30.00s, Segments: 12, Language: en, Audio: 30.00s, Engine: fake
```

X is wall time from taking a slot to the response (read, decode, engine, shaping). The server's
resource tracker (`web/server/src/resources.ts`) matches the prefix up to `Duration: Ys`; the shim
appends `Audio:` (the real clip length, which Vexa's line lacks) and `Engine:` after Vexa's fields,
so the regex still matches. `WORKER_ID` must be digits.

## 4. The shim

Same form fields and answers as the unit (above). Differences, all deliberate:

| Topic | Vexa unit | Shim |
|---|---|---|
| Engine | faster-whisper, beam 5, Silero VAD | `STT_ENGINE`: `parakeet-mlx` (default, `parakeet-tdt-0.6b-v2`), `mlx-whisper` (`large-v3-turbo`, greedy, temperature 0, no conditioning on previous text), `fake` |
| VAD, `max_speech_duration_s`, `min_silence_duration_ms` | used | accepted and ignored: no VAD stage. The bot's own RMS filter still removes text over silence |
| `prompt` | Whisper initial prompt | passed to mlx-whisper; Parakeet has no prompt and ignores it |
| `language` | forced when sent | passed to mlx-whisper. Parakeet takes none: v2 is English only, v3 detects among 25 European languages and reports nothing, so the shim reports the requested language, else `DEFAULT_LANGUAGE` (`en`) |
| `MAX_ACTIVE_REQUESTS` default | 20 on CUDA, 2 otherwise | 2 (the non-CUDA default). Engine calls run one at a time on one thread (`ENGINE_THREADS=1`); the second slot only lets one request upload and decode while another runs |
| `transcription_tier` | realtime / deferred split | accepted, one tier |

**Response shaping** (`shape_response` in `app.py`):

- `avg_logprob`: the engine's own value (mlx-whisper). For Parakeet, the mean of `ln(confidence)`
  over the segment's tokens, where `confidence` is parakeet-mlx's per-token score (entropy based for
  greedy TDT decoding, 0 to 1). Because that score is not calibrated against Whisper's
  log-probabilities, synthesised values are floored at `AVG_LOGPROB_FLOOR` (default -1.0), so the
  bot's `-1.3` rule never drops Parakeet text on a guess alone. Set `AVG_LOGPROB_FLOOR=none` to
  let low-confidence Parakeet segments be filtered. With no figure at all: -0.2.
- `no_speech_prob`: the engine's own value, else `NO_SPEECH_PROB` (0.0; Parakeet has no no-speech
  head, and confidence.ts notes some Vexa routes report 0 too).
- `compression_ratio`: the engine's own value, else computed from the segment text with zlib as
  Whisper does, so repetition loops are still caught by the bot's 2.4 rule.
- `words`: Parakeet sub-word tokens merged into words (a token starting with a space starts a word;
  probability is the mean token confidence). Segments are parakeet-mlx's sentences.
- `language_probability`: 1.0 when the language was given, else the engine's or 0.0.
- `duration`: end of the last segment, 0 with no segments, as the unit.

**Run it as a service.** The full install uses the system-wide LaunchDaemon in `tools/mac`
(`com.meeting-notetaker.mac-stt`, settings in `~/notetaker/etc/mac-stt.env`, token in
`~/notetaker/etc/stt-token`). For a single-user Mac, `shim/launchd/com.meeting-notetaker.mac-stt.plist`
is a per-user LaunchAgent instead: replace `REPLACE_ME` with the account name, copy to
`~/Library/LaunchAgents/`, then
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.meeting-notetaker.mac-stt.plist`. The
GPU is used from the logged-in session, so give the Mac automatic login. It runs `shim/run.sh`,
which exports `shim/.env` and starts uvicorn on `HOST`:`PORT` (default `0.0.0.0:8083`); logs go to
`~/Library/Logs/mac-stt.log`. Restart with `launchctl kickstart -k gui/$(id -u)/com.meeting-notetaker.mac-stt`.

## 5. Firewall and network

- When Vexa runs on the same Mac (the default install), the bots reach the shim as
  `http://host.docker.internal:8083` and nothing leaves the machine.
- When the bots run elsewhere, only transcription crosses the LAN, about 0.2 Mbps per meeting. On
  the Mac: System Settings > Network > Firewall. When the shim first listens, allow incoming
  connections for Python, or from a shell with the real interpreter behind the venv
  (`P=$(readlink -f ~/notetaker/venv/mac-stt/bin/python)`):
  `sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add "$P"` then `--unblockapp "$P"`. Give the Mac a DHCP reservation.
- Always set `API_TOKEN` (the same value as `TRANSCRIPTION_SERVICE_TOKEN`); the shim listens on all
  interfaces. To admit only one host, add a pf rule or bind `HOST` to the Mac's LAN address.
- Check reachability before touching Vexa: `curl http://<mac>:8083/health`.

## 6. Pointing a bot at the shim

Vexa reads the STT endpoint from the control plane's environment: `meeting-api` passes
`TRANSCRIPTION_SERVICE_URL` and `TRANSCRIPTION_SERVICE_TOKEN` into each bot it spawns
(`deploy/compose/docker-compose.yml`; Vexa's docs say it may be "any OpenAI-compatible endpoint").
In `deploy/compose/.env`:

```text
TRANSCRIPTION_SERVICE_URL=http://host.docker.internal:8083
TRANSCRIPTION_SERVICE_TOKEN=<the same token the shim's API_TOKEN holds>
```

then `docker compose up -d meeting-api`. Bots already running keep the URL they were spawned with.
The bot's logs show `[STT-OVERLOAD]` lines if the shim sheds load; the shim's log shows one
`completed in` line per request.

## 7. Speaker embeddings

`POST /v1/speaker/embeddings` gives the patched Teams bot a fixed-dimension speaker vector per clip,
so it can keep per-speaker centroids and decide which of two speakers produced a duplicated phrase
(`vexa-patches/teams-speaker-centroids.patch`, `docs/speaker-centroids.md`). It is off until
`SPEAKER_MODEL` is set and never touches transcription: the embedder runs on its own one-thread
executor (not the STT engine thread, not the event loop) and is not counted against
`MAX_ACTIVE_REQUESTS` / the 503 gate.

**Request.** Same auth as transcriptions (`Authorization: Bearer <API_TOKEN>` or `X-API-Key`).
Multipart:

| Field | Value |
|---|---|
| `file` | FLAC or WAV, decoded exactly like transcription uploads (16 kHz mono float32; other rates are resampled). The bot sends 0.8 to 6 s clips |
| `segments` | optional JSON array of `[start_sec, end_sec]` pairs within the clip, at most 32. Without it the whole clip is one segment |

**Response** (200):

```json
{"model": "wespeaker_en_voxceleb_CAM++_LM", "dim": 512, "sample_rate": 16000,
 "embeddings": [[0.013, -0.042, ...], ...], "durations": [3.1, ...]}
```

One embedding per segment, in order, each L2-normalised, so cosine similarity is a dot product.
`model` is the model file's name without `.onnx`. `durations` are the seconds actually embedded.

| Status | When |
|---|---|
| 422 `{"error": ...}` | a clip or segment shorter than `SPEAKER_MIN_SEC` (message names it and its length); `segments` not valid JSON pairs, `end <= start`, or ending past the clip |
| 400 `{"error": "Failed to decode audio file: ..."}` | not FLAC/WAV |
| 401 | bad or missing token (same body as transcriptions) |
| 503 `{"error": "speaker embeddings not configured"}` | `SPEAKER_MODEL` unset |
| 503 `{"error": "speaker embeddings unavailable: ..."}` | `sherpa_onnx` not installed or the model failed to load (logged once at start-up; restart after fixing) |

A segment longer than `SPEAKER_MAX_SEC` is not refused: its first `SPEAKER_MAX_SEC` seconds are
embedded and `durations` says so.

**Log line**, one per request, on the same logger as the STT line but without "completed in", so
the server's tracker regex never counts it as a transcription:

```
2026-12-01 14:28:09,467 - transcription.main - INFO - speaker embeddings: n=2 audio=3.00s in 0.041s model=wespeaker_en_voxceleb_CAM++_LM
```

`GET /health` gains `"speaker": {"configured": true, "model": "wespeaker_en_voxceleb_CAM++_LM",
"dim": 512}`; `configured` is false (and `model`, `dim` null) when unset or failed to load. Every
existing field and the 200/503 rule are unchanged: a speaker failure never makes health 503.

**Environment** (`shim/.env`, commented out in `.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `SPEAKER_MODEL` | unset (off) | path to the `.onnx` file (`~` is expanded); `fake` = the test embedder |
| `SPEAKER_NUM_THREADS` | 1 | ONNX Runtime threads per embedding (CPU provider) |
| `SPEAKER_MIN_SEC` | 1.0 | shortest clip or segment accepted; run 0.7 with the patched bot so its 0.8 s contested clips are not refused (CAM++ embeds 0.8 s in 14 ms) |
| `SPEAKER_MAX_SEC` | 10 | longest stretch embedded per segment |

**Recommended model: `wespeaker_en_voxceleb_CAM++_LM.onnx`**, from sherpa-onnx's GitHub release
`speaker-recongition-models` (the tag really is spelled that way):

- URL: `https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_CAM++_LM.onnx`
  (the `+` signs may also be written `%2B`)
- Size 29,281,639 bytes (29.3 MB). SHA-256 (the release's `checksum.txt`):
  `231fe146b6ee64ffc39042e9953a1640fa3bd28c043ff3fcf0ea619e3aacb7ae`
- Embedding dim 512 (WeSpeaker `conf/campplus.yaml`, `embed_dim: 512`; the shim reports
  `extractor.dim` from the model itself). 16 kHz, 80-bin fbank computed inside sherpa-onnx.
- Trained on VoxCeleb2 dev (celebrity interviews, mostly English but multilingual; speaker
  embeddings are largely language independent). WeSpeaker's VoxCeleb v2 results: EER **0.707 %** on
  VoxCeleb1-O-clean without score normalisation; 7.18 M parameters.
- Why: inside the EER <= 1 % target with no score normalisation, and CAM++ is built for CPU speed
  (densely connected TDNN at 7 M parameters), so it meets 50 ms per 3 s clip on one thread. "LM" is
  the large-margin fine-tune, which helps on short clips like the bot's.

Alternatives in the same release, all directly loadable by the same code: `wespeaker_en_voxceleb_resnet34_LM.onnx`
(26.5 MB, dim 256, EER 0.797 %), `wespeaker_en_voxceleb_resnet293_LM.onnx` (114 MB, dim 256, EER
0.532 %, several times slower), `3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx` (26.5 MB),
`3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx` (29.6 MB), `nemo_en_titanet_small.onnx` (40 MB)
and `nemo_en_titanet_large.onnx` (101 MB). The `zh` / `cnceleb` files are Mandarin-trained; skip them.
Changing model changes `dim` and the vector space, so the bot must drop its centroids when `model`
changes.

**Install on the Mac** (sherpa-onnx 2.0.3 on PyPI: a `cp312 macosx_11_0_arm64` wheel whose only
dependency is `sherpa-onnx-core`, the native library with ONNX Runtime):

```bash
~/notetaker/venv/mac-stt/bin/python -m pip install sherpa-onnx==2.0.3
mkdir -p ~/notetaker/var/models && cd ~/notetaker/var/models
curl -L -o wespeaker_en_voxceleb_CAM++_LM.onnx \
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_CAM++_LM.onnx'
shasum -a 256 wespeaker_en_voxceleb_CAM++_LM.onnx   # expect 231fe146...aacb7ae
# then in the shim's env file (shim/.env, or ~/notetaker/etc/mac-stt.env with the daemons):
#   SPEAKER_MODEL=/Users/<account>/notetaker/var/models/wespeaker_en_voxceleb_CAM++_LM.onnx
#   SPEAKER_MIN_SEC=0.7
notetaker restart stt
curl -s http://127.0.0.1:8083/health      # "speaker": {"configured": true, ..., "dim": 512}
```

**Bench** (run on the Mac against the live shim; target p50 <= 50 ms per 3 s clip):

```bash
STT_TOKEN='paste-token' ~/notetaker/venv/mac-stt/bin/python -I tools/mac-stt/bench-speaker.py \
    --url http://127.0.0.1:8083 --n 200 --seconds 3 --json results/speaker-campplus.json
# with real speech instead of synthetic tones, and the bot's worst case of 4 clients at once:
STT_TOKEN='paste-token' ~/notetaker/venv/mac-stt/bin/python -I tools/mac-stt/bench-speaker.py \
    ~/stt-sample/sample.wav --n 200 --concurrency 4
```

It prints p50, p95, mean and max client latency (upload, decode, embed, JSON). If p50 misses the
target, try `SPEAKER_NUM_THREADS=2` before a smaller model. Measured on an M3 Ultra: 43 ms per 3 s
clip, 14 ms per 0.8 s clip.

sherpa-onnx API used (from `python-api-examples/speaker-identification.py` in k2-fsa/sherpa-onnx):
`SpeakerEmbeddingExtractorConfig(model=, num_threads=, debug=, provider="cpu")`, `.validate()`,
`SpeakerEmbeddingExtractor(config)`, `.dim`, `.create_stream()`, `stream.accept_waveform(sample_rate=,
waveform=)`, `stream.input_finished()`, `.is_ready(stream)`, `.compute(stream)`.

## 8. Engine packages

| Engine | Package (pinned) | Import and call | Models |
|---|---|---|---|
| parakeet-mlx | `parakeet-mlx==0.8.0`. Requires Python >= 3.10, `mlx>=0.22.1`, `numpy>=2.2.5` | `from parakeet_mlx import from_pretrained`; `from parakeet_mlx.audio import get_logmel`; `model.generate(get_logmel(mx.array(audio), model.preprocessor_config))[0]` returns an `AlignedResult` with `sentences[].tokens[]` (`text`, `start`, `end`, `duration`, `confidence`) | `mlx-community/parakeet-tdt-0.6b-v2` (English), `mlx-community/parakeet-tdt-0.6b-v3` (25 languages) |
| mlx-whisper | `mlx-whisper==0.4.3`. Pulls torch, numba, scipy, tiktoken | `mlx_whisper.transcribe(audio, *, path_or_hf_repo=..., temperature=..., condition_on_previous_text=..., initial_prompt=..., word_timestamps=..., **decode_options)`; segments carry `avg_logprob`, `compression_ratio`, `no_speech_prob` and, with word timestamps, `words`. No beam search | `mlx-community/whisper-large-v3-turbo` |
| whisper.cpp server | not pip-installed; build `whisper-server` from ggml-org/whisper.cpp | `POST /inference` (`--inference-path`), default `127.0.0.1:8080` | any ggml model |

## 9. Tests (any OS)

```bash
python -m venv .venv
.venv/bin/python -m pip install -r tools/mac-stt/requirements-dev.txt      # Windows: .venv\Scripts\python
.venv/bin/python -I -m pytest tools/mac-stt/tests
```

They cover the window cutter (counts, overlap, minimum length, the 30 s cap), the bench maths
(requests per minute, implied meetings, percentiles, a full fake run with JSON), and the shim
against the fake engine: every field the bot reads, FLAC and WAV uploads (soundfile, whose wheels
bundle libsndfile on Windows and macOS), 400 with a decode message for bad audio, 422 without
`model`, 401 for a missing or wrong token and 200 for Bearer or `X-API-Key`, 503 with
`Retry-After: 1` when full, `/health` 503 before load, and the log line against the server's
tracker regex. `test_speaker.py` covers the speaker endpoint with the fake embedder: whole clip and
segments (FLAC and WAV), the `SPEAKER_MAX_SEC` cap, 422 for short or bad segments, 400, 401, 503
when unconfigured or when sherpa-onnx / the model is missing, the health field, that it bypasses the
STT gate and runs on its own thread, its log line, and the fake embedder's separation of two
synthetic voices. No real audio or transcript is used anywhere: tests synthesise tones and the fake
engine answers "lorem".
