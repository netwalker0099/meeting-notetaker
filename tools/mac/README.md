# tools/mac: running everything on one Apple-silicon Mac

Everything Meeting Notetaker needs on the Mac lives under one root, `~/notetaker`
(`NOTETAKER_HOME`), so anyone administering the machine can find and change it. The daemons run as
one account (`NOTETAKER_USER`, by default the owner of that directory); `etc/notetaker.conf` can
name another one.

`setup.sh` at the repository root creates this layout and copies the scripts here into `bin/` and
`launchd/`. `notetaker deploy` (optional, for pushing a new build from another machine) refreshes
them on every deploy, so the repository is the source.

## Layout

```
~/notetaker                         NOTETAKER_HOME
  app/                              this repository (a clone, or what `notetaker deploy` unpacked);
                                    web/server/.env and web/db/.env live here
  bin/                              notetaker, notetaker-paths.sh, env.sh, daemon-env.sh, *-daemon.sh, mac-stt.sh
  etc/                              notetaker.conf, mac-stt.env, stt-token (600), certbot.env, cloudflare.ini (600),
                                    certs/ (a .pfx, if ever used), docker/config.json (optional)
  launchd/                          com.meeting-notetaker.*.plist templates + install-daemons.sh
  tools/bin                         optional self-contained tools (Homebrew's /opt/homebrew/bin is on the PATH too)
  venv/mac-stt, venv/certbot        Python environments (venvs are not relocatable)
  var/logs                          start.log, server-YYYYMMDD.log, mac-stt.log, vexa-compose.log, *.launchd.log
                                    (*.launchd.log in ~/Library/Logs/meeting-notetaker on an external drive)
  var/colima                        COLIMA_HOME (the "notetaker" VM; Lima in var/colima/_lima)
  var/hf                            HF_HOME (Parakeet and Whisper models, a few GB)
  var/models                        the CAM++ speaker model
  var/certbot                       certbot config/work/logs + status.json
  vexa/deploy/compose               the Vexa compose project and its .env
  src/vexa                          the Vexa source clone (arm64 bot builds, vexa-patches/build-arm64.sh)
/usr/local/bin/notetaker -> ~/notetaker/bin/notetaker
```

Docker is always the Colima socket (`DOCKER_HOST=unix://$COLIMA_HOME/notetaker/docker.sock`), never
`/var/run/docker.sock`, so a Docker Desktop install on the same Mac is left alone.

## NOTETAKER_HOME: one rule for scripts and server

`notetaker-paths.sh` (sourced by every script here and by `tools/mac-certbot/lib.sh`) exports
`NOTETAKER_HOME` (default `~/notetaker`) and, derived from it, `NOTETAKER_APP NOTETAKER_ETC
NOTETAKER_VAR NOTETAKER_LOGS NOTETAKER_TOOLS_BIN NOTETAKER_VEXA NOTETAKER_SRC NOTETAKER_CERTBOT
NOTETAKER_VENV_STT NOTETAKER_VENV_CERTBOT COLIMA_HOME LIMA_HOME HF_HOME DOCKER_HOST PATH`, plus
`NOTETAKER_USER`/`NOTETAKER_GROUP` from `etc/notetaker.conf`.

The server (`web/server/src/notetaker-home.ts`) derives its `RESOURCE_STT_ENV` and
`CERTBOT_STATUS_FILE` defaults the same way: `NOTETAKER_ETC`/`NOTETAKER_VAR` when exported (the
daemons do), else `NOTETAKER_HOME/etc|var`, else `~/notetaker/...`. The setup panel's restart command
is `notetaker restart server`.

## The `notetaker` command

| Command | What it does |
|---|---|
| `notetaker status` | each daemon's launchd state (`needs sudo` when not readable), server and shim processes, `colima status notetaker`, `docker ps`, `:8790/api/health`, `:8083/health`, disk use of `var/` |
| `notetaker logs <server\|stt\|vexa\|colima\|certbot> [-f] [-n N]` | the service's log files (server log of the day, mac-stt.log, ...) |
| `notetaker restart <server\|stt\|vexa\|colima>` | `launchctl kickstart -k` under sudo; without sudo, `pkill` for server and stt (KeepAlive restarts them) |
| `notetaker deploy --commit <sha> [file.tar\|-]` | unpack a tar into `app/` (never `.env`, `data/`), swap `web/client/dist` (old one in `dist.old`), write `.archive-commit`, refresh `bin/` and `launchd/`, restart the server |
| `notetaker env` | `export` lines: `eval "$(notetaker env)"` (or `. ~/notetaker/bin/env.sh`) |
| `notetaker paths` | where everything is |

Deploy from another machine (repo root, after `npm run build` in `web/client`):

```sh
git archive --format=tar HEAD > /tmp/notetaker.tar && tar -rf /tmp/notetaker.tar web/client/dist
ssh you@your-mac notetaker deploy --commit $(git rev-parse --short HEAD) < /tmp/notetaker.tar
```

If `web/server/package-lock.json` changed, it says so: run `npm ci` in `app/web/server`. If a plist
template changed, it says so: `sudo ~/notetaker/launchd/install-daemons.sh`.

## Daemons

| Label | Wrapper | Behaviour |
|---|---|---|
| `com.meeting-notetaker.colima` | `colima-daemon.sh` | `colima start notetaker --foreground` (KeepAlive); supervises a VM started by hand; SIGTERM stops the VM |
| `com.meeting-notetaker.mac-stt` | `mac-stt-daemon.sh` → `mac-stt.sh` | the Parakeet shim on :8083; `etc/mac-stt.env`, token `etc/stt-token`, models from `var/hf` offline |
| `com.meeting-notetaker.vexa` | `vexa-daemon.sh` | `docker compose up -d` in `vexa/deploy/compose` once Docker answers; relaunched only on failure |
| `com.meeting-notetaker.server` | `server-daemon.sh` | waits for Docker, brings up `notetaker-db`, runs the server; KeepAlive |
| `com.meeting-notetaker.certbot-renew` | `app/tools/mac-certbot/renew.sh` | 03:17 and 15:17; installed only once `etc/cloudflare.ini` exists |

The plists in `launchd/` are templates (`@NOTETAKER_HOME@`, `@NOTETAKER_USER@`, `@NOTETAKER_GROUP@`,
`@NOTETAKER_USER_HOME@`): launchd cannot read the environment, so `install-daemons.sh` fills them in
(NOTETAKER_HOME = its parent directory, the user from `etc/notetaker.conf`), lints them and installs
them in `/Library/LaunchDaemons`. `sudo install-daemons.sh --uninstall` removes them; `--dry-run`
prints. Until the daemons are installed, everything can be run by hand from a terminal (the top-level
README's quick start does exactly that).

## Doing it by hand

What `setup.sh` automates, for reference:

1. **Layout:** `mkdir -p ~/notetaker/{bin,etc,launchd,var/logs,var/models,var/hf,venv,vexa,src}`,
   `ln -s <this checkout> ~/notetaker/app`, write `etc/notetaker.conf` (`NOTETAKER_USER=$(id -un)`,
   `NOTETAKER_GROUP=staff`), copy `tools/mac/*` into `bin/` and `tools/mac/launchd/*` into
   `launchd/`, `sudo ln -s ~/notetaker/bin/notetaker /usr/local/bin/notetaker`.
2. **Tools:** `brew install colima docker docker-compose node@22 python@3.12` (or any equivalent;
   `tools/bin` is for self-contained copies if you prefer to keep Homebrew out of it).
3. **Venvs:** `python3.12 -m venv ~/notetaker/venv/mac-stt`, then
   `~/notetaker/venv/mac-stt/bin/pip install -r tools/mac-stt/requirements-mac.txt sherpa-onnx`;
   `tools/mac-certbot/install.sh` for `venv/certbot` (only if you want Let's Encrypt). Models:
   `HF_HOME=~/notetaker/var/hf` and fetch the Parakeet model once (see `tools/mac-stt/README.md`),
   the CAM++ model into `var/models`.
4. **VM:** `eval "$(notetaker env)"`, then
   `colima start notetaker --vm-type vz --vz-rosetta --arch aarch64 --runtime docker --cpu 8 --memory 16 --disk 100 --mount-type virtiofs`.
5. **Vexa:** the compose project into `vexa/deploy/compose`, its `.env` with
   `TRANSCRIPTION_SERVICE_URL=http://host.docker.internal:8083`, `TRANSCRIPTION_SERVICE_TOKEN` =
   the value in `etc/stt-token`, and `BROWSER_IMAGE` = the bot image built with
   `vexa-patches/build-arm64.sh`.
6. **App:** `npm ci` in `app/web/server` and `app/web/client`, `app/web/server/.env` and
   `app/web/db/.env` from their `.env.example`, `etc/mac-stt.env` from
   `tools/mac-stt/shim/.env.example`, `etc/stt-token` (600).
7. **Daemons:** `sudo ~/notetaker/launchd/install-daemons.sh`, then `notetaker status`.
