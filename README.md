# Meeting Notetaker

A self-hosted meeting notetaker for one Apple-silicon Mac. A bot joins your Teams, Zoom or
Google Meet call, the audio is transcribed on the Mac itself, and Claude writes rolling action
items during the call and full notes (summary, decisions, action items with owners) when it ends.
You follow the transcript live in a browser with named speakers, search past meetings, export a
self-contained HTML file, and optionally have the notes mailed, posted to a Teams channel or sent to
a webhook. Audio and transcripts never leave the machine; the only outbound calls are to the Claude
API for the notes (and to Microsoft Graph if you turn on sign-in, calendar joins or mail).

Capture is the open-source [Vexa](https://github.com/Vexa-ai/vexa) stack, run unmodified except
for five small patches to its bot (`vexa-patches/`). Transcription is NVIDIA Parakeet on Apple
silicon through a small FastAPI shim (`tools/mac-stt/`) that speaks Vexa's transcription API. The
web app is a Fastify + React application of its own (`web/`).

| | |
|---|---|
| ![Meeting list](docs/screenshots/meetings.png) | ![Live transcript with named speakers and rolling action items](docs/screenshots/live-transcript.png) |
| ![Final notes: summary, decisions, action items](docs/screenshots/notes.png) | ![HTML export](docs/screenshots/export.png) |

(Screenshots from [demo mode](#demo-mode-no-bot-no-meeting): every name and line is invented.)

## Contents

1. [Architecture](#architecture)
2. [Prerequisites](#prerequisites)
3. [Quick start](#quick-start)
4. [Joining a meeting and reading the notes](#joining-a-meeting-and-reading-the-notes)
5. [Demo mode](#demo-mode-no-bot-no-meeting)
6. [Configuration](#configuration)
7. [Troubleshooting](#troubleshooting)
8. [Repository layout and development](#repository-layout-and-development)
9. [Security and privacy](#security-and-privacy)
10. [License](#license)

## Architecture

Everything runs on one Mac. Vexa's control plane runs in a Colima VM (Linux, Docker); the
transcription shim and the web server run natively under launchd.

```mermaid
flowchart LR
  subgraph Meeting["Teams / Zoom / Meet"]
    M[Call]
  end
  subgraph VM["Colima VM (Docker)"]
    RT[vexa runtime]
    BOT["bot container, one per meeting<br/>headless Chromium"]
    R[(valkey stream)]
    MA[meeting-api]
    GW[gateway :18056]
    PG1[(vexa postgres)]
    DB[(notetaker-db<br/>Postgres :15432)]
  end
  subgraph Mac["macOS, native (launchd)"]
    STT["mac-stt shim :8083<br/>Parakeet on MLX<br/>speaker embeddings (CAM++)"]
    S["Meeting Notetaker server<br/>Fastify :8790"]
  end
  C[Claude API]
  G[Microsoft Graph<br/>sign-in, calendar, mail]
  B[Browser]

  RT -- spawns --> BOT
  M <-->|web client audio| BOT
  BOT -- "FLAC windows<br/>POST /v1/audio/transcriptions" --> STT
  BOT -- segments --> R --> MA --> PG1
  GW --> MA
  S -- "POST /bots, GET /transcripts every 2 s" --> GW
  S --> DB
  S -- notes --> C
  S -. optional .-> G
  B <-->|"HTTP + WebSocket"| S
```

**The data path.** You paste a link (or the calendar finds an invite); the server asks Vexa's
gateway for a bot; Vexa starts a bot container that joins the call as a participant and waits in
the lobby until admitted. The bot captures each speaker's audio, posts short windows to the shim,
and writes the returned text as segments (drafts first, confirmed when two consecutive answers
agree). The server polls the gateway every two seconds, diffs the segments and pushes them to every
open browser tab over a WebSocket. While the call is live it runs a rolling Claude pass every few
minutes for action items; when the call ends it runs the final pass, stores everything in Postgres
(or JSON files), archives the transcript, and runs the meeting-end hooks.

**Why these pieces.** Vexa does the hard part (joining three platforms as a browser participant,
speaker attribution from the platform's own UI, a clean API). It expects a GPU transcription
service; on a Mac, Parakeet on MLX answers a 4-second window in well under 100 ms, so one machine
carries several meetings at once with no CUDA. The five bot patches fix things that only show up on
Teams (window cadence, leaving an empty room, duplicate speech from two open microphones, a codec
that silences the bot, speaker names on long turns); each is documented in
[`vexa-patches/README.md`](vexa-patches/README.md) with the reasoning, for upstreaming.

## Prerequisites

- An Apple-silicon Mac (M1 or later; tested on an M3 Ultra) with macOS 14+, about 40 GB of free
  disk (the VM, the Vexa images, the bot image and the speech models; an external drive works, see
  [Installing on an external drive](#installing-on-an-external-drive)) and 16 GB of memory or more.
  The VM gets half the Mac's memory (up to 16 GB) and all but two cores. A Mac mini is fine for a
  handful of concurrent meetings.
- [Homebrew](https://brew.sh), installed with the command on its home page (it asks for your
  password once). `setup.sh` installs the rest with it: Colima (the Linux VM that
  runs Docker), the docker CLI and compose plugin, Node 22, Python 3.12, git, make, jq.
- An **Anthropic API key** for the notes (https://console.anthropic.com). Without one everything
  else works and the app shows transcripts only.
- An account on the meeting platforms you use, to admit the bot from the lobby. The bot needs no
  account of its own.
- Optional, later: a Microsoft Entra app registration for sign-in, calendar-driven joins and mail
  ([`docs/entra-setup.md`](docs/entra-setup.md)); a Cloudflare-hosted DNS zone for a Let's Encrypt
  certificate ([`tools/mac-certbot/README.md`](tools/mac-certbot/README.md)).

## Quick start

About 45 minutes on a fast connection, most of it downloads and the bot image build.

```sh
mkdir -p ~/notetaker && git clone https://github.com/netwalker0099/meeting-notetaker.git ~/notetaker/app
cd ~/notetaker/app
./setup.sh
```

`setup.sh` runs these steps in order; each is idempotent, so re-run it after a failure (or run one
step: `./setup.sh vexa`):

| Step | What it does | Asks you |
|---|---|---|
| `check` | Free disk space (stops below about 40 GB, with the external-drive hint) and the VM size it will use | |
| `layout` | Creates `~/notetaker/{bin,etc,launchd,var,venv,src}` ([`tools/mac/README.md`](tools/mac/README.md)), links `app` to this checkout, installs the `notetaker` command | whether to link `/usr/local/bin/notetaker` (sudo) |
| `tools` | `brew install` of the tools above | |
| `secrets` | Generates the STT token and the Postgres password, writes `web/server/.env`, `web/db/.env` and `~/notetaker/etc/mac-stt.env` from their `.example` files | your Anthropic API key (or empty) |
| `python` | The shim's venv (`parakeet-mlx`, `sherpa-onnx`), downloads the Parakeet model (about 1.2 GB) and the speaker model | |
| `node` | `npm ci` in `web/server` and `web/client`, builds the client | |
| `vm` | `colima start notetaker` (all but two cores up to 8, half the memory up to 16 GB, 100 GB disk; `VM_CPU`/`VM_MEMORY`/`VM_DISK` to change); mounts `NOTETAKER_HOME` into the VM when it is outside your home folder | |
| `vexa` | Clones Vexa at the pinned release commit, points it at the shim, `make up` (pulls the images), mints a scoped API key into `.vexa-api-key` | |
| `bot` | Builds the patched bot image for arm64 inside the VM (`vexa-patches/build-arm64.sh all`, 5 to 10 minutes) and switches Vexa to it | |
| `db` | Starts `notetaker-db` (Postgres 17 in the VM, loopback only) | |
| `permissions` | External-drive installs only: lists the programs to give Full Disk Access before the daemons | |
| `daemons` | Installs the launchd daemons so everything starts at boot | whether to install them (sudo) |
| `status` | `notetaker status` and what to do next | |

If you skip the daemons, run the two native pieces by hand in two terminals:

```sh
eval "$(notetaker env)"; ~/notetaker/bin/mac-stt.sh           # transcription on :8083
cd ~/notetaker/app/web/server && npm start                      # the web app on :8790
```

Then open http://localhost:8790. Check the pieces with `notetaker status`:
`curl -s localhost:8083/health` (the shim), `curl -s localhost:18056/health` (Vexa),
`curl -s localhost:8790/api/health` (the server).

**Other hosts.** The web app and the patches are not Mac-specific. On a Linux box with an NVIDIA
card, run Vexa's own transcription unit (`deploy/transcription` in the Vexa repo, faster-whisper on
CUDA) instead of the shim, build the bot with `vexa-patches/Dockerfile` (amd64, the first two
patches) or `build-arm64.sh` with `DOCKER=docker`, and run the server with `npm start`. The
`tools/mac` scripts and `setup.sh` are the only Mac-only parts.

### Installing on an external drive

Everything the install writes (the VM disk, images, models, Python environment, Vexa, logs and the
npm/pip caches) lives under one folder, `NOTETAKER_HOME`. On a Mac with little free space, put that
folder on an external drive (APFS, SSD preferred) and only Homebrew's tools, about 2 GB, stay on the
internal disk:

```sh
mkdir -p /Volumes/<drive>/notetaker
git clone https://github.com/netwalker0099/meeting-notetaker.git /Volumes/<drive>/notetaker/app
cd /Volumes/<drive>/notetaker/app
NOTETAKER_HOME=/Volumes/<drive>/notetaker ./setup.sh
```

Add `export NOTETAKER_HOME=/Volumes/<drive>/notetaker` to `~/.zshenv` so later runs and the
`notetaker` command find it; setup also links `~/notetaker` to it. Turning Spotlight off for the drive
(`sudo mdutil -i off /Volumes/<drive>`) keeps it from indexing the VM disk.

macOS guards external drives, which brings three extra steps:

1. **Prompts while installing.** macOS asks whether programs (ruby, docker, python...) may access files
   on a removable volume. Allow each one. Installing over SSH, turn on *System Settings > General >
   Sharing > Remote Login (i) > Allow full disk access for remote users* first, and nothing prompts.
2. **Full Disk Access for the daemons.** A launchd daemon has no app to ask on its behalf, so each
   program it runs needs Full Disk Access itself: `./setup.sh permissions` prints the exact list
   (colima, limactl, docker, docker-compose, node, Python.app, /usr/bin/ssh, /bin/zsh). Add them in
   *System Settings > Privacy & Security > Full Disk Access* with **+** (type `/` to paste a path).
   Those Homebrew packages are pinned (`brew list --pinned`) because the permission is tied to the
   versioned path; after upgrading one, add its new path.
3. **The drive must be connected at boot.** The daemons' launchd logs go to
   `~/Library/Logs/meeting-notetaker` (launchd cannot create files on the drive), everything else stays
   on it; if the drive is missing, the daemons keep retrying until it is back.

## Joining a meeting and reading the notes

1. **Send the bot.** Paste the meeting link in the Meetings tab and press *Send bot*. Teams
   `meet/<id>?p=<passcode>` links, Teams `meetup-join` links, Zoom `/j/` links and Meet
   `xxx-yyyy-zzz` links all work. The meeting appears under *Live* as "Starting bot", then "Waiting
   in lobby".
2. **Admit it.** A participant named "Meeting Notetaker" (the name is editable on the form) asks
   to join; admit it like anyone else. Teams shows it as unverified, since it has no account. About
   30 seconds after admission the status is "In meeting" and text starts arriving.
3. **Follow the transcript.** Newest first while live, speaker names as the platform shows them,
   drafts in grey until confirmed, a share-of-talk bar per speaker. Click the title to rename the
   meeting. The *Action items* card on the right updates every three minutes.
4. **When the call ends** (everyone leaves, or you press *Leave meeting*), the final notes
   appear within about a minute: summary, decisions, action items with owner, due date and
   confidence, and speaker analytics (talk time, turns, interruptions, commitments by person).
   *Export* downloads one self-contained HTML file with notes and the transcript merged into turns.
   *Regenerate notes* runs the final pass again.
5. **Later.** *Search* finds any phrase across every archived transcript and the notes (needs
   Postgres, which `setup.sh` set up). *Glossary* fixes names the transcriber mishears, for every
   future segment and for the notes prompt. *Costs* shows today's Claude spend against the daily cap
   (`NOTES_DAILY_BUDGET_USD`, default $5; a 40-minute meeting costs about $0.20).

Calendar-driven joins (invite a mailbox to a meeting, or tag your own meetings), sign-in with
Microsoft Entra ID with per-person visibility, mail and Teams delivery of the notes, and the signed
webhook are all in the code and off until configured: [`web/README.md`](web/README.md) has every
route and setting, [`docs/entra-setup.md`](docs/entra-setup.md) the Entra side.

## Demo mode (no bot, no meeting)

To see the UI without a meeting, a VM or any key:

```sh
cd web/client && npm ci && npm run build
cd ../server && npm ci && npm run demo        # http://localhost:8790
```

`tools/demo.mjs` seeds three invented meetings into `web/server/data-demo/` (one of them "live",
with lines arriving every few seconds) and runs the server against a stub of Vexa's gateway on
127.0.0.1:18099. Nothing is contacted outside the machine. The screenshots above come from it.

## Configuration

Everything the server does is switched on by the presence of its settings in `web/server/.env`
(the `.env.example` documents every key):

| Feature | Keys | On when |
|---|---|---|
| Capture | `VEXA_API_BASE`, `VEXA_API_KEY` (else `.vexa-api-key`), `BOT_LANGUAGE`, `BOT_LEFT_ALONE_SEC` | always |
| Notes | `ANTHROPIC_API_KEY`, `NOTES_ROLLING_MODEL`, `NOTES_FINAL_MODEL`, `NOTES_ROLLING_MINUTES`, `NOTES_DAILY_BUDGET_USD`, `NOTES_ORG_CONTEXT` | the key is set |
| Storage and search | `DATABASE_URL` | set (else JSON files under `web/server/data/`) |
| Resource tracking | `RESOURCE_SAMPLE_MS` (0 = off), `RESOURCE_STT_LOG`, … | always |
| Sign-in | `AUTH_TENANT_ID`, `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET`, `PUBLIC_URL`, `AUTH_ALLOWED_DOMAIN`, `AUTH_SESSION_SECRET`, `ADMIN_EMAILS` | `AUTH_CLIENT_ID` is set |
| TLS | `TLS_CERT` + `TLS_KEY`, or `TLS_PFX` | either pair |
| Meeting-end hooks | `HOOK_MAIL_*`, `HOOK_TEAMS_WEBHOOK_URL`, `HOOK_WEBHOOK_URL`, `HOOK_WEBHOOK_SECRET` | per step |
| Calendar joins | `CAL_MAILBOX`, `CAL_WATCH_USERS`, `CAL_TAG`, `CAL_LEAD_MINUTES` | Graph configured and a mailbox or users set |

Transcription settings are in `~/notetaker/etc/mac-stt.env` (engine, model, admission, speaker
model; [`tools/mac-stt/README.md`](tools/mac-stt/README.md)). The bot's settings are in Vexa's
`deploy/compose/.env` under `~/notetaker/vexa` (`BROWSER_IMAGE`, `BOT_SPEAKER_SUBMIT_INTERVAL_SEC`,
`BOT_SPEAKER_MIN_AUDIO_SEC`, `TRANSCRIPTION_SERVICE_URL`). After changing any of them:
`notetaker restart server|stt|vexa`.

## Troubleshooting

| Symptom | Look at | Usually |
|---|---|---|
| "Starting bot" never becomes "Waiting in lobby" | `notetaker logs vexa`; `docker ps` for a `vexa-mtg-*` container | The bot image is missing or the wrong architecture: `./setup.sh bot`. Vexa answering 503 on `POST /bots` means it has no transcription service: check `TRANSCRIPTION_SERVICE_URL` and that the shim answers on :8083 |
| Bot is admitted but no text arrives | `docker logs vexa-mtg-<id>-…` for `[STT-OVERLOAD]`, `401` or `codec-guard`; `notetaker logs stt` | Token mismatch between `etc/stt-token` and Vexa's `TRANSCRIPTION_SERVICE_TOKEN` (`./setup.sh secrets vexa` rewrites both), or the shim is down |
| Text arrives but every speaker is "Unknown" | the bot log's `[TeamsSpeakers] health` line | Platform UI changed; make sure the bot image carries `teams-namer-open-span` (`build-arm64.sh verify`) |
| No notes, panel says the engine is off | `/api/health` → `notes: false` | `ANTHROPIC_API_KEY` missing in `web/server/.env`; restart the server |
| Notes stop mid-day | the Costs tab | Daily cap reached (`NOTES_DAILY_BUDGET_USD`); it resets at local midnight |
| Search answers 503 | `/api/health`, `docker ps` for `notetaker-db` | `DATABASE_URL` unset or Postgres down: `./setup.sh db` |
| Bot never leaves an empty Teams room | the bot log for `roster shows only the bot` | The image lacks `teams-empty-room`; rebuild. Otherwise `BOT_LEFT_ALONE_SEC` (default 180 s of silence) |
| Server refuses to start | `notetaker logs server` | With `DATABASE_URL` set it waits for Postgres rather than run on stale files; with `AUTH_CLIENT_ID` set every other `AUTH_*` key must be present |
| Nothing starts after a reboot | `notetaker status`, `~/notetaker/var/logs/start.log` | Daemons not installed: `sudo ~/notetaker/launchd/install-daemons.sh` |
| `./setup.sh` says "not enough disk space" | the `check` step | Free space, or install on an external drive (above); `MIN_FREE_GB=0` skips the check |
| `make up` / `docker pull` fails with `v0.13.4: not found` or `no matching manifest for linux/arm64` | `IMAGE_TAG` and `BROWSER_IMAGE` in `~/notetaker/vexa/deploy/compose/.env` | An older setup.sh: pull this repo and run `./setup.sh vexa` (it pins `v0.13.4-rc.2` and never pulls the locally built bot) |
| Bot build: `path ".../core/meetings/modules/join" not found` | `colima ssh -p notetaker -- ls <that path>` | The VM cannot see `NOTETAKER_HOME` (an install outside your home folder): `./setup.sh vm` explains the mount to add |
| External drive: daemons exit 78, nothing in their logs | `sudo log show --last 5m \| grep -i deny` | `xpcproxy deny file-write-create`: reinstall the daemons with this version (`sudo ~/notetaker/launchd/install-daemons.sh`) |
| External drive: `colima status` hangs under launchd, the server logs "Operation not permitted" | `./setup.sh permissions` | A program without Full Disk Access; add every path it lists, then `sudo launchctl kickstart -k system/com.meeting-notetaker.colima` |
| Docker commands see a different Docker | `echo $DOCKER_HOST` | Run `eval "$(notetaker env)"` first: everything uses the Colima socket, never `/var/run/docker.sock` |

Logs: `notetaker logs server|stt|vexa|colima [-f]`, all under `~/notetaker/var/logs`.

## Repository layout and development

```
setup.sh                   one-shot install on the Mac (steps above)
web/
  server/                  Fastify + TypeScript (run with tsx): routes, transcript feeds, notes engine,
                           storage (JSON or Postgres), sign-in, hooks, calendar; `npm test` (180 tests)
  client/                  Vite + React, plain CSS, dark and light palettes
  db/                      docker-compose.yml for notetaker-db
  README.md                the full reference: every route, setting and store
tools/
  mac/                     the ~/notetaker layout, the `notetaker` command, launchd daemons
  mac-stt/                 the transcription shim (FastAPI, parakeet-mlx / mlx-whisper, sherpa-onnx
                           speaker embeddings), bench, 47 tests (`pytest tools/mac-stt/tests`)
  mac-certbot/             Let's Encrypt via Cloudflare DNS-01, renewal daemon
vexa-patches/              the five bot patches, build-arm64.sh, Dockerfile (amd64), tests
docs/                      Entra setup, the speaker-centroid design, screenshots
```

Development on any OS: `npm run dev` in `web/server` (port 8790) and `web/client` (Vite on 5173,
proxying `/api` and `/ws`); `npm run typecheck` and `npm test` in the server, `npm run build` in
the client. The Postgres test suites run only when `DATABASE_URL` points at a scratch database.
Schema changes are numbered files in `web/server/db/migrations/`; never edit a shipped one.

## Security and privacy

- **What leaves the box:** transcript text to the Claude API, for the notes. With sign-in,
  calendar or mail configured: Microsoft Graph. With a Teams or webhook URL: the summary and action
  items, markup stripped. The bot itself is a participant on the meeting platform.
- **What never leaves:** audio, the transcription, the transcript store, Postgres.
- **Secrets** live only in git-ignored files: `web/server/.env`, `web/db/.env`, `.vexa-api-key`,
  `.stt-token`, `~/notetaker/etc/*`. The `*.example` files are the templates.
- **Exposure.** Port 8790 listens on all interfaces and has no login until sign-in is configured;
  keep it on a trusted network or turn on sign-in and TLS before exposing it. Every Vexa port and
  the database bind to loopback. The shim's 8083 is reachable from the VM and protected by its
  token.
- **Consent.** The bot joins under a visible name; tell participants they are being transcribed
  where that is required.

## License

MIT ([`LICENSE`](LICENSE)). Vexa is Apache-2.0; the patches under `vexa-patches/` and the two
patched source files there are derived from it and stay under Apache-2.0.
