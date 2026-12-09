# Teams duplicate speech: session-local voice centroids

Status: implemented as `vexa-patches/teams-speaker-centroids.patch` and in production since 2026-12-01; tuned after the first real call (centroids ready in 1 to 7 minutes instead of 14; the shim's `SPEAKER_MIN_SEC` lowered to 0.7 for the 0.8 s clips). Results, and the two later patches that share the branch (the Teams codec guard and the namer open-span fix), are in `vexa-patches/README.md`.

## 1. The problem, measured

Teams gives the bot one server-mixed audio stream plus the list of participants currently
contributing to the mix (`RTCRtpReceiver.getContributingSources()`, polled every 100 ms, a source
counts as gone 400 ms after it was last seen). Vexa opens one transcription lane per contributing
source and feeds **the same mixed audio to every active lane**
(`core/meetings/modules/mixed-pipeline/src/teams-csrc-channelizer.ts`: "during overlap the same
immutable frame is routed to every active lane"). Two open microphones therefore produce the same
words under two names.

Meeting 12 (engineering meeting, 2026-12-01, 933 segments, 12 speakers): 19 pairs of segments with
identical normalised text under two speakers within 3 s, plus 40 near-duplicates (one text contains
the other), about 4 % of rows; adjacent rows, median gap under 0.5 s, spread over eight different
speaker pairs. Every earlier Teams meeting shows the same rate.

Vexa detects exactly these pairs after confirmation (`teams-contested-word-marker.ts`,
`TeamsWordContest` with both segment ids, both CSRCs, the shared token range and the shared routed
interval) but keeps both rows on purpose: `TEAMS_CSRC_CONTESTED_TRANSCRIPTS.md` marks the resolver
"explicitly unresolved" and rejects every text/timing heuristic because both lanes received
bit-identical audio. Its stated future fix is acoustic: **session-local diarization centroids**.
This plan builds that fix. Our own check of the obvious heuristic (give the row to whoever owns the
neighbouring turns) decided only 8 of the 19 pairs, which confirms the heuristic is not usable.

## 2. Design

Two pieces, mirroring how transcription already works (bot → HTTP → Mac shim):

### 2a. Shim: `POST /v1/speaker/embeddings` (tools/mac-stt/shim)

Same bearer auth and audio upload as `/v1/audio/transcriptions` (FLAC/WAV, 16 kHz mono). Optional
form field `segments` (JSON `[[start_s, end_s], …]`) embeds several windows of one clip in one
request. Response `{model, dim, sample_rate, embeddings: [[…]], durations: […]}`, vectors
L2-normalised. Engine: a sherpa-onnx speaker-embedding model (x-vector class, EER ≲ 1 % VoxCeleb1-O,
~25 MB, CPU) on its own single-thread executor, never on the STT engine thread and never counted
against the STT admission gate. `SPEAKER_MODEL` unset → 503, so a bot without the service simply
keeps today's behaviour. Env: `SPEAKER_MODEL`, `SPEAKER_NUM_THREADS` (1), `SPEAKER_MIN_SEC` (1.0),
`SPEAKER_MAX_SEC` (10). `/health` reports `speaker: {configured, model, dim}`.

### 2b. Bot: `TeamsSpeakerResolver` in `@vexa/mixed-pipeline`

Runs after Vexa's duplicate detection and before/around publication, never touching the shared
GMeet-compatible buffer. Pure logic with an injected `embed(pcm) → Promise<Float32Array>` so unit
tests use a fake embedder.

**Audio retention.** A ring of routed mixed PCM keyed by `tsMs`, `VEXA_SPEAKER_RETAIN_SEC` (90 s,
~5.8 MB at 16 kHz float32). Contests are detected post-confirm, seconds after the audio; the
channelizer's own ring (≈2 s) is far too short.

**Enrollment (reference centroids per CSRC).** A window is admitted as a reference for CSRC *c*
only when, for its whole interior: exactly one CSRC (*c*) is routed (from the pipeline's routed
spans / ownership intervals, excluding onset lookback and backfilled frames and the
`flickerHoldMs` edges); no contested phrase overlaps it; it is at least `VEXA_SPEAKER_ENROLL_MIN_SEC`
(2.0 s) and at most 4 s (longer solo stretches are cut into 3 s windows); and RMS says it is voiced
(reuse the buffer's silence floor). Keep up to 12 windows per CSRC from distinct turns (not
adjacent in time). The centroid is ready when ≥ `VEXA_SPEAKER_ENROLL_WINDOWS` (3) windows from
distinct turns exist and the leave-one-out cosine of each window to the centroid of the others is
≥ `VEXA_SPEAKER_ENROLL_MIN_COHESION` (0.35); an outlier window is dropped rather than poisoning the
centroid. Centroid = L2-normalised mean. Enrollment keeps running for the whole call (centroids
tighten), bounded to one embed request per CSRC per 10 s.

**Resolution.** On a new `TeamsWordContest` (pair L/R, CSRCs cL/cR, shared routed interval
`sharedRoutedMs`, token ranges): take the contested audio interval from the ring (the shared
routed span, trimmed to the contested words' time span when word times exist); require ≥ 1.2 s;
embed it once; cosine against both centroids. Decide for a winner only when both centroids are
ready, the winner's similarity ≥ `VEXA_SPEAKER_MIN_SIM` (0.45) and the margin over the other
≥ `VEXA_SPEAKER_MIN_MARGIN` (0.12). Otherwise **abstain**: both rows stay exactly as today. True
crosstalk (both really talking) yields a mixture embedding that is far from both centroids, so it
abstains by construction; that is the intended behaviour.

**Action on a decision.** The winner's row is untouched. The loser's row loses only the contested
token range (the words it shares with the winner); surrounding words that were its own remain.
If nothing remains, the row is retracted through the existing port
(`onSegment({...row, text: '', completed: false})` → `sink.retract`, already wired in
`services/bot/src/pipeline.ts`). Otherwise the trimmed row is re-published under the same
`segmentId` (the collector upserts by id; the notetaker server's feed accepts text changes). A later
contest on an already-trimmed row is evaluated against the trimmed text.

**Telemetry.** Pipeline health gains `speaker: {lanesEnrolled, enrollWindows, contests, resolved,
abstained, retracted, trimmed, embedErrors}` and the bot logs one `[teams-speaker]` line per
decision with CSRC ids, similarities and the action (never the text). Nothing is written to the
public row text except the trim.

**Wiring (services/bot).** When `transcriptionServiceUrl` is set and `VEXA_SPEAKER_EMBED` is not
`0`, the bot builds an embed client from the STT URL with the path replaced by
`/v1/speaker/embeddings` (`VEXA_SPEAKER_EMBED_URL` overrides) and the same token, encoding FLAC as
the transcription client does. A 503/404 from the service disables the resolver for the rest of
the call after one warning; every other failure is counted and the contest is left unresolved.
Env for the thresholds above is read in the bot and passed as options, like `BOT_SPEAKER_*`.

### 2c. Notetaker server

No change required: the feed already accepts text changes and the export/notes ignore empty rows.
The resource tracker's config capture will show the new `VEXA_SPEAKER_*` values with the other bot
env.

## 3. Build and rollout

1. Shim endpoint + tests (fake embedder) → on the Mac: `pip install sherpa-onnx` into the shim's
   venv, model under `~/notetaker/var/models/`, `SPEAKER_MODEL` in `~/notetaker/etc/mac-stt.env`,
   restart, `bench-speaker.py` for latency.
2. Resolver + wiring on a Vexa branch (`notetaker-bot`, on top of the window-cadence and empty-room
   patches); unit tests with the fake embedder; patch exported to
   `vexa-patches/teams-speaker-centroids.patch`.
3. `vexa-patches/build-arm64.sh` (static verify + no-meeting smoke), then the `BROWSER_IMAGE` switch
   in Vexa's compose `.env`. Rollback: the previous image tag.
4. Test call with two people and one open mic; check `[teams-speaker]` lines, health counters and
   the duplicate query from §1 on the new meeting.

## 4. Risks and limits

- Two voices that embed alike (same person on two devices, very similar voices): small margin →
  abstain. Correct by design.
- A participant who never speaks alone for 2 s (only backchannel) never gets a centroid; contests
  involving them abstain. Fine: the alternative is a guess.
- Mixed audio during the contested window may contain both voices; then it abstains.
- Latency: embedding a 3 s clip is tens of milliseconds on the M3 Ultra; the decision lands a few
  seconds after the rows, which the UI already handles as an update.
- Upstream: this follows Vexa's own plan, so the resolver can be offered to Vexa once proven.
