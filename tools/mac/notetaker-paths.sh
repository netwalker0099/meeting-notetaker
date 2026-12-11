# Meeting Notetaker: the one place that knows where everything lives on the Mac. Sourced (never run)
# by env.sh, daemon-env.sh, mac-stt.sh, the `notetaker` command and tools/mac-certbot/lib.sh.
# Plain POSIX sh so it works from zsh (the daemons) and from macOS's bash 3.2 alike.
#
# One root: NOTETAKER_HOME (default ~/notetaker). Everything the install needs sits under it:
#   app/            this repository (a clone, or what `notetaker deploy` unpacked)
#   bin/            copies of tools/mac (the daemons run these)
#   etc/            notetaker.conf, mac-stt.env, stt-token (600), certbot.env, cloudflare.ini (600)
#   launchd/        the LaunchDaemon templates + install-daemons.sh
#   var/            logs/, colima/ (the VM), hf/ (speech models), models/, certbot/
#   venv/           mac-stt and certbot Python environments
#   vexa/           the Vexa compose project (deploy/compose)
#   src/vexa        the Vexa source clone for bot builds
#   tools/bin       optional self-contained tools; Homebrew's /opt/homebrew/bin is on the PATH too
#
# Exports: NOTETAKER_HOME NOTETAKER_USER NOTETAKER_GROUP NOTETAKER_APP NOTETAKER_ETC NOTETAKER_VAR
#   NOTETAKER_LOGS NOTETAKER_LAUNCHD_LOGS NOTETAKER_TOOLS_BIN NOTETAKER_VEXA NOTETAKER_SRC NOTETAKER_CERTBOT NOTETAKER_VENV_STT
#   NOTETAKER_VENV_CERTBOT COLIMA_HOME LIMA_HOME HF_HOME DOCKER_HOST PATH (and DOCKER_CONFIG when
#   etc/docker/config.json exists). Unsets DOCKER_CONTEXT.

: "${HOME:=/Users/${USER:-$(id -un)}}"
NOTETAKER_HOME="${NOTETAKER_HOME:-$HOME/notetaker}"

NOTETAKER_APP="$NOTETAKER_HOME/app"
NOTETAKER_ETC="$NOTETAKER_HOME/etc"
NOTETAKER_VAR="$NOTETAKER_HOME/var"
NOTETAKER_TOOLS_BIN="$NOTETAKER_HOME/tools/bin"
NOTETAKER_VEXA="$NOTETAKER_HOME/vexa"
NOTETAKER_SRC="$NOTETAKER_HOME/src"
NOTETAKER_VENV_STT="$NOTETAKER_HOME/venv/mac-stt"
NOTETAKER_VENV_CERTBOT="$NOTETAKER_HOME/venv/certbot"
NOTETAKER_LOGS="$NOTETAKER_VAR/logs"
# On an external drive (/Volumes/...), macOS will not let launchd create files there before a daemon
# starts, so the daemons' own stdout/stderr logs (*.launchd.log) live in ~/Library/Logs instead
# (install-daemons.sh makes the same choice). Everything else stays under NOTETAKER_HOME.
NOTETAKER_LAUNCHD_LOGS="$NOTETAKER_LOGS"
case "$(cd "$NOTETAKER_HOME" 2>/dev/null && pwd -P)" in
  /Volumes/*) NOTETAKER_LAUNCHD_LOGS="$HOME/Library/Logs/meeting-notetaker" ;;
esac
NOTETAKER_CERTBOT="$NOTETAKER_VAR/certbot"
COLIMA_HOME="$NOTETAKER_VAR/colima"
HF_HOME="$NOTETAKER_VAR/hf"
LIMA_HOME="$COLIMA_HOME/_lima"   # what colima sets for limactl anyway; exported so `limactl list` works by hand
# An optional docker CLI config of its own (for example cliPluginsExtraDirs pointing at tools/cli-plugins).
if [ -f "$NOTETAKER_ETC/docker/config.json" ]; then DOCKER_CONFIG="$NOTETAKER_ETC/docker"; export DOCKER_CONFIG; fi

# The account the daemons run as (UserName in the plists): etc/notetaker.conf is key=value, read, not
# sourced. Default: whoever owns NOTETAKER_HOME.
NOTETAKER_USER="${NOTETAKER_USER:-}"; NOTETAKER_GROUP="${NOTETAKER_GROUP:-}"
if [ -f "$NOTETAKER_ETC/notetaker.conf" ]; then
  [ -n "$NOTETAKER_USER" ] || NOTETAKER_USER="$(sed -n 's/^NOTETAKER_USER=\([A-Za-z0-9._-]*\)[[:space:]]*$/\1/p' "$NOTETAKER_ETC/notetaker.conf" | tail -n 1)"
  [ -n "$NOTETAKER_GROUP" ] || NOTETAKER_GROUP="$(sed -n 's/^NOTETAKER_GROUP=\([A-Za-z0-9._-]*\)[[:space:]]*$/\1/p' "$NOTETAKER_ETC/notetaker.conf" | tail -n 1)"
fi
if [ -z "$NOTETAKER_USER" ]; then
  NOTETAKER_USER="$(stat -f %Su "$NOTETAKER_HOME" 2>/dev/null || id -un)"
fi
NOTETAKER_GROUP="${NOTETAKER_GROUP:-staff}"

# Docker endpoint: the Colima socket only, never /var/run/docker.sock (which may belong to a Docker
# Desktop install). DOCKER_HOST pins the socket rather than DOCKER_CONTEXT because `colima stop`
# deletes the "colima-notetaker" context and `colima start` recreates it late; while it is missing the
# CLI would fall back to the "default" context, which is /var/run/docker.sock.
DOCKER_HOST="unix://$COLIMA_HOME/notetaker/docker.sock"
unset DOCKER_CONTEXT

# Our own tools first, then Homebrew, then the system.
PATH="$NOTETAKER_TOOLS_BIN:$NOTETAKER_HOME/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

export NOTETAKER_HOME NOTETAKER_USER NOTETAKER_GROUP NOTETAKER_APP NOTETAKER_ETC NOTETAKER_VAR NOTETAKER_LOGS NOTETAKER_LAUNCHD_LOGS \
  NOTETAKER_TOOLS_BIN NOTETAKER_VEXA NOTETAKER_SRC NOTETAKER_CERTBOT NOTETAKER_VENV_STT NOTETAKER_VENV_CERTBOT \
  COLIMA_HOME LIMA_HOME HF_HOME DOCKER_HOST PATH
