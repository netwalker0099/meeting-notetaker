# Patches to the Vexa bot

Meeting Notetaker runs Vexa's stock control-plane images (`v0.13.4-rc.2`, source commit
`6b26f7b`) with five local changes to the **bot** (the headless browser that joins the call), all of
them for Microsoft Teams. They are carried as unified diffs in this directory and built into a
derived bot image, not as a fork of the repository. Each one is the kind of change Vexa's
contributor guide asks to be filed upstream first; the problems and the reasoning are written up
below so they can be.

| Patch | What it fixes |
|---|---|
| `teams-window-cadence.patch` | The Teams lane ignored the `BOT_SPEAKER_*` window settings, so it sent an STT request every 2 s |
| `teams-empty-room.patch` | A Teams bot never left an empty room (the server-mixed audio track stays "live") |
| `teams-speaker-centroids.patch` | Two open microphones published the same words twice; resolve by voice |
| `teams-codec-guard.patch` | Joins where Teams enables its SATIN codec produced no audio at all |
| `teams-namer-open-span.patch` | Long speaking turns were published with no speaker name |

Two images are built from them:

| Image | Platform | Patches | How |
|---|---|---|---|
| `vexaai/vexa-bot:v0.13.4-rc.2-notetaker-arm64` | linux/arm64, native (Apple silicon) | all five | `build-arm64.sh`: Vexa source + patches, then Vexa's own Dockerfiles |
| `vexaai/vexa-bot:v0.13.4-rc.2-notetaker-amd64` | linux/amd64 | window-cadence, empty-room | `Dockerfile`: the stock image plus the two patched files, recompiled in place |

The arm64 image is the one the quick start uses. `bot-pipeline.ts` and `bot-capture-bridge.ts`
are the two fully patched files the amd64 Dockerfile copies in (stock file plus the first two
patches); the other three patches touch modules that only the source build can rebuild.

## Building the arm64 image

On the Mac, after `setup.sh` (or `eval "$(notetaker env)"`), from this directory:

```sh
./build-arm64.sh all        # source, base, bot, verify, smoke
```

- `source` clones Vexa into `~/notetaker/src/vexa` (`$NOTETAKER_SRC`), checks out branch
  `notetaker-bot` at the release commit and applies the five patches in order with `git apply`,
  one commit each.
- `base` and `bot` run Vexa's own `Dockerfile.env` and bot `Dockerfile` exactly as its release
  workflow does, with `--build-arg VEXA_IMAGE_VERSION=<tag>`. The builds run inside the Colima VM
  (`colima ssh -p notetaker -- docker`) because the bot Dockerfile needs BuildKit and the VM mounts
  your home directory at the same path; set `DOCKER=docker` if your host CLI has buildx. About two
  minutes on an M3 Ultra, cold.
- `verify` checks, inside the image with `--network none`, that it is linux/arm64, that each
  patch's marker is present in the compiled JavaScript, that the native modules (onnxruntime,
  LiveKit) load, and that Chromium, ffmpeg, Xvfb and PulseAudio are arm64 binaries.
- `smoke` runs the image's entrypoint under the runtime's container settings (uid 10002,
  cap-drop ALL, seccomp, no network) with the worker swapped for `smoke-arm64.cjs`: Xvfb, window
  manager and PulseAudio come up, Chromium launches sandboxed, the capture bundle evaluates and the
  bundled pyannote model runs offline.

Parameters are environment variables: `TAG`, `BRANCH`, `SRC`, `COMMIT`, `DOCKER`. Then in Vexa's
`deploy/compose/.env`: `BROWSER_IMAGE=vexaai/vexa-bot:v0.13.4-rc.2-notetaker-arm64`,
`BOT_SPEAKER_SUBMIT_INTERVAL_SEC=4`, `BOT_SPEAKER_MIN_AUDIO_SEC=3`, and `docker compose up -d
runtime`. New bots use the new image; running bots keep theirs. Rolling back is the same edit with
the previous tag. The image is about 6.3 GB (1.5 GB of content).

The amd64 image, for a Linux host or Rosetta: `docker build --platform linux/amd64 -t
vexaai/vexa-bot:v0.13.4-rc.2-notetaker-amd64 .` from this directory. It needs no source checkout.

## Tests

```sh
node --test vexa-patches/      # Node 23.6+; needs a Vexa checkout at ../vexa or in VEXA_BOT_SRC
```

`teams-empty-room.test.mjs` runs the real patched presence helper (cut from
`bot-capture-bridge.ts`) against Vexa's stock `aloneness.ts` on a fake clock. The centroid resolver
and the namer fix carry their own unit tests inside the patches (`*.test.ts` in the Vexa tree), run
with Vexa's own test runner after `build-arm64.sh source`.

## teams-window-cadence

**Problem.** Teams meetings go through the bot's CSRC lane (`createTeamsBotPipeline` in
`core/meetings/services/bot/src/pipeline.ts`), which built its own transcript buffer with the shared
defaults: submit the unconfirmed window every 2 s, minimum 2 s of audio, 30 s cap. The lane received
neither the `BOT_SPEAKER_*` configuration that the Meet and Zoom lanes read nor
`BOT_TRANSCRIPT_RECONFIRM_SEC`. On a 40-minute, six-speaker call that meant 37 STT requests a
minute and 2.7x reprocessing of every second of audio.

**Change.** `teamsBufferFromEnv()` reads `BOT_SPEAKER_SUBMIT_INTERVAL_SEC`,
`BOT_SPEAKER_MIN_AUDIO_SEC`, `BOT_SPEAKER_MAX_BUFFER_SEC` and `BOT_SPEAKER_CONFIRM_THRESHOLD` from
the bot environment (the runtime already forwards them) and passes them as the Teams lane's buffer
tuning. Unset keeps the stock behaviour exactly. With 4 s / 3 s the replay harness showed 15 → 10
requests a minute and 16 → 11 percent of GPU time with the same word coverage.

## teams-empty-room

**Problem.** A Teams bot never leaves an empty meeting: after everyone has gone it logs
`aloneness: capture-fault suspected (streams=1, no frames for window) — holding left_alone` every
minute until it is stopped by API or hits the 4-hour cap.

**Cause.** The deaf-capture guard (`aloneness.ts`) holds `left_alone` while the page reports at
least one live remote stream and no frames arrive. Teams sends one server-side mixed audio track
that stays live in an empty room, so presence never drops to zero and the "streams gone" rule can
never apply.

**Change.** Teams only, page side, two hunks in `capture-bridge.ts`: the roster scanner's latest
count is kept as `window.__vexaTeamsRoster = { found, at }`, and `reportStreamPresence` reports 0
when that scan is fresh (15 s) and found only the bot's own tile; otherwise exactly today's count.
An empty room now leaves about *last remote audio + max_time_left_alone* after the last person
goes. A single empty scan in an occupied room is debounced by the guard's 30 s staleness rule, and
every other platform is untouched. The test above covers the state table.

## teams-speaker-centroids

**Problem.** Teams supplies one mixed audio stream plus the list of contributing sources, and the
bot feeds the same audio to one transcription lane per contributing source. Two open microphones
therefore publish the same phrase twice, under two names. Vexa detects the pair
(`teams-contested-word-marker.ts`) but keeps both rows by design.

**Change.** A resolver: a 90 s ring of routed PCM, a per-lane voice centroid built from windows
where exactly one source was live, and on each detected contest one embedding of the shared audio
compared by cosine with both centroids. The loser's shared words are removed (or its row retracted
when nothing remains) only when the winner scores at least 0.45 with a margin of at least 0.12;
otherwise both rows stay. Embeddings come from the Mac shim's `POST /v1/speaker/embeddings`
(`tools/mac-stt`, WeSpeaker CAM++ via sherpa-onnx, about 45 ms per clip); its URL is derived from
the STT URL, so no new setting is needed. The `VEXA_SPEAKER_*` tunables are baked into the bot
Dockerfile because the runtime forwards only an allowlist of env (`VEXA_SPEAKER_EMBED=0` is the
kill switch). Health exposes `speaker: {lanesEnrolled, contests, resolved, abstained, retracted,
trimmed, embedErrors}` and each decision logs one `[teams-speaker]` line with similarities, never
text. The design is in [`docs/speaker-centroids.md`](../docs/speaker-centroids.md).

Measured on real calls with three to five open microphones: centroids ready one to seven minutes
after a lane's first audio; roughly half the detected contests resolved (winner cosine median
0.76 to 0.85), the rest abstained for want of a centroid or margin; every resolved decision reached
the published transcript. Run the shim with `SPEAKER_MIN_SEC=0.7`, since the bot sends clips from
0.8 s.

## teams-codec-guard

**Problem.** Some Teams joins enable Microsoft's own audio codec (SATIN) through the calling
config the web client fetches (`audioWasmCodec: {enable: true, codec: "SatinFB"}`). The receiver
then negotiates `audio/L16`, Teams decodes in its own WASM worklet, and the native remote track the
bot mirrors stays silent for the whole call: admitted, roster visible, `frames_delivered=0`.
Reported as [Vexa-ai/vexa#2084](https://github.com/Vexa-ai/vexa/issues/2084); found and fixed
first in [attendee-labs/attendee#1208](https://github.com/attendee-labs/attendee/pull/1208).

**Change.** `teams-codec-guard.ts` holds an init script that `capture-bridge.ts` installs on Teams
joins before the remote-audio hook. It wraps `window.fetch`; for 200 responses whose path is
`/config/v<n>/…` it sets every enabled `audioWasmCodec.enable` to false and hands Teams a new
`Response` with the same status, headers and url. Anything else passes through unchanged.
`VEXA_TEAMS_CODEC_GUARD=0` turns it off. Each config seen is logged as `[codec-guard] capture:
config N …` with what was disabled and every codec-shaped key found, so a config that enables the
codec under a new name is visible rather than silently broken. Verified on a join whose config
enabled SatinFB: the guard disabled it and audio flowed.

## teams-namer-open-span

**Problem.** A large meeting with long speaking turns transcribed fine but published almost every
row with a blank speaker, while small meetings with short turns named everyone.

**Cause (Vexa's `TrackNamer`, `mixed-pipeline/src/track-namer.ts`).** The namer credits a lane
with a name for every instant in which exactly one source is audible and exactly one tile is lit,
sweeping time with a 3 s settle lag. The transport emits one activation edge per contribution and
nothing until the source falls silent; the namer stored that edge as a zero-length span and only
gave it an end when the deactivation arrived. By then the sweep had passed: a turn of any length
earned its last 3 s of evidence, and a turn longer than the 120 s retention window was pruned
before it closed. Replaying a captured signal tape through the shipped namer reproduced it exactly.

**Change.** A track span is marked `open` on activation; the sweep reads an open span as covering
every instant since its start, `prune` keeps it, and the deactivation edge closes it. The same tape
names six of ten lanes instead of one, the dominant lane 39 s into the call. The patch adds a
monologue case to `track-namer.smoke.test.ts` (red before, green after). On the next real call every
row carried a name.
