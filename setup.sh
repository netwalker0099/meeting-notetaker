#!/bin/bash
# Meeting Notetaker: one-shot setup on an Apple-silicon Mac (macOS 14+).
#
#   git clone <this repo> ~/notetaker/app && cd ~/notetaker/app && ./setup.sh
#
# Creates the ~/notetaker layout (tools/mac/README.md), installs the Homebrew tools, the Python
# venv for the transcription shim, the Node packages, the Colima VM, Vexa's control plane, the
# patched arm64 bot image, the Postgres container, and asks for the few values only you know (an
# Anthropic API key, a Postgres password). Every step is idempotent: re-run it after a failure and
# it continues where it left off. Steps can also be run one at a time:
#
#   ./setup.sh                 everything, in order
#   ./setup.sh <step> [...]    only these: check layout tools secrets python node vm vexa bot db permissions daemons status
#
# Non-interactive: ANTHROPIC_API_KEY, POSTGRES_PASSWORD, STT_TOKEN, NOTETAKER_HOME, VM_CPU, VM_MEMORY,
# VM_DISK and MIN_FREE_GB can be set in the environment; a value given that way is never asked for.
#
# Short on disk? Install on an external drive: NOTETAKER_HOME=/Volumes/<drive>/notetaker ./setup.sh
# (README.md, "Installing on an external drive").
set -eu

REPO="$(cd "$(dirname "$0")" && pwd)"
export NOTETAKER_HOME="${NOTETAKER_HOME:-$HOME/notetaker}"
# VM size: half the Mac's memory (4 to 16 GB) and all but two cores (2 to 8), so the Mac stays usable.
_mem_gb=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 34359738368) / 1073741824 ))
_ncpu=$(sysctl -n hw.ncpu 2>/dev/null || echo 10)
_def_mem=$(( _mem_gb / 2 )); [ "$_def_mem" -gt 16 ] && _def_mem=16; [ "$_def_mem" -lt 4 ] && _def_mem=4
_def_cpu=$(( _ncpu - 2 )); [ "$_def_cpu" -gt 8 ] && _def_cpu=8; [ "$_def_cpu" -lt 2 ] && _def_cpu=2
VM_CPU="${VM_CPU:-$_def_cpu}"; VM_MEMORY="${VM_MEMORY:-$_def_mem}"; VM_DISK="${VM_DISK:-100}"
MIN_FREE_GB="${MIN_FREE_GB:-40}"
VEXA_COMMIT=6b26f7b921756d6db128d42cd70b4b7046381407     # the v0.13.4-rc.2 images
VEXA_IMAGE_TAG=v0.13.4-rc.2                               # Vexa's .env.example at that commit says v0.13.4, which was never published
BOT_IMAGE="vexaai/vexa-bot:v0.13.4-rc.2-notetaker-arm64"
BREW_PKGS="colima docker docker-compose node@22 python@3.12 git make jq"
# Download caches under NOTETAKER_HOME too, so an install on an external drive leaves the internal disk alone.
export npm_config_cache="$NOTETAKER_HOME/var/cache/npm" PIP_CACHE_DIR="$NOTETAKER_HOME/var/cache/pip"

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die()  { printf 'setup: %s\n' "$*" >&2; exit 1; }
ask() {  # ask VAR "prompt" [default]: keeps a value already in the environment
  local var="$1" prompt="$2" def="${3:-}" cur
  eval "cur=\${$var:-}"
  if [ -n "$cur" ]; then return 0; fi
  if [ -n "$def" ]; then printf '%s [%s]: ' "$prompt" "$def"; else printf '%s: ' "$prompt"; fi
  read -r cur < /dev/tty || true
  eval "$var=\${cur:-\$def}"
}
ask_secret() {  # same, no echo
  local var="$1" prompt="$2" cur
  eval "cur=\${$var:-}"
  if [ -n "$cur" ]; then return 0; fi
  printf '%s: ' "$prompt"; read -r -s cur < /dev/tty || true; printf '\n'
  eval "$var=\$cur"
}
yes_no() {  # yes_no "question" [Y|N]
  local def="${2:-Y}" a
  printf '%s [%s]: ' "$1" "$( [ "$def" = Y ] && echo Y/n || echo y/N )"; read -r a < /dev/tty || true
  a="${a:-$def}"; case "$a" in y|Y|yes) return 0;; *) return 1;; esac
}
set_env() {  # set_env FILE KEY VALUE: replace or append KEY=VALUE
  local f="$1" k="$2" v="$3"
  if grep -qE "^${k}=" "$f"; then
    awk -v k="$k" -v v="$v" 'BEGIN{FS=OFS="="} $1==k && !done {print k "=" v; done=1; next} {print}' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  else
    printf '%s=%s\n' "$k" "$v" >> "$f"
  fi
}
env_value() { grep -E "^$2=" "$1" 2>/dev/null | head -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//; s/[[:space:]]+$//'; }
load_paths() { . "$NOTETAKER_HOME/bin/notetaker-paths.sh"; }
real_path() { (cd "$1" 2>/dev/null && pwd -P) || printf '%s' "$1"; }
on_volume() { case "$(real_path "$NOTETAKER_HOME")" in /Volumes/*) return 0 ;; esac; return 1; }

[ "$(uname -s)" = Darwin ] || die "this script is for macOS (see README.md for other hosts)"
[ "$(uname -m)" = arm64 ] || die "this script is for Apple-silicon Macs"

# ---------------------------------------------------------------------------------------------
step_check() {
  say "Checks"
  # Free space where NOTETAKER_HOME lives (or will): the VM disk, images and models need about 40 GB.
  local d="$NOTETAKER_HOME" free
  while [ ! -d "$d" ]; do d="$(dirname "$d")"; done
  free="$(df -g "$d" | awk 'NR==2 {print $4}')"
  if [ -d "$NOTETAKER_HOME/var/colima/notetaker" ]; then
    note "disk: already installed ($free GB free on $(real_path "$d"))"
  elif [ "${free:-0}" -lt "$MIN_FREE_GB" ]; then
    note "only $free GB free on $(real_path "$d"); the install needs about $MIN_FREE_GB GB (VM, images, speech models)."
    note "Free some space, or install on an external drive:"
    note "  NOTETAKER_HOME=/Volumes/<drive>/notetaker ./setup.sh     (README.md: Installing on an external drive)"
    die "not enough disk space (MIN_FREE_GB=0 skips this check)"
  else
    note "disk: $free GB free on $(real_path "$d")"
  fi
  note "VM: $VM_CPU CPU, $VM_MEMORY GB of this Mac's ${_mem_gb} GB (VM_CPU / VM_MEMORY to change)"
  if on_volume; then
    note "NOTETAKER_HOME is on an external drive. macOS will ask whether some programs may access files on"
    note "a removable volume: allow them. Before the daemons step, give the programs Full Disk Access"
    note "(./setup.sh permissions lists them)."
  fi
  note "ok"
}

step_layout() {
  say "Layout under $NOTETAKER_HOME"
  mkdir -p "$NOTETAKER_HOME"/{bin,etc,launchd,var/logs,var/models,var/hf,var/colima,venv,src,tools/bin}
  if [ ! -e "$NOTETAKER_HOME/app" ]; then
    if [ "$REPO" = "$NOTETAKER_HOME/app" ]; then :; else ln -s "$REPO" "$NOTETAKER_HOME/app"; note "app -> $REPO"; fi
  elif [ "$(cd "$NOTETAKER_HOME/app" && pwd -P)" != "$(cd "$REPO" && pwd -P)" ]; then
    die "$NOTETAKER_HOME/app already exists and is not this checkout"
  fi
  if [ ! -f "$NOTETAKER_HOME/etc/notetaker.conf" ]; then
    printf 'NOTETAKER_USER=%s\nNOTETAKER_GROUP=staff\n' "$(id -un)" > "$NOTETAKER_HOME/etc/notetaker.conf"
  fi
  # NOTETAKER_HOME somewhere else (an external drive): ~/notetaker points at it, so the paths in the docs work.
  if [ "$NOTETAKER_HOME" != "$HOME/notetaker" ] && [ ! -e "$HOME/notetaker" ]; then
    ln -s "$NOTETAKER_HOME" "$HOME/notetaker"; note "~/notetaker -> $NOTETAKER_HOME"
  fi
  cp "$REPO"/tools/mac/*.sh "$REPO"/tools/mac/notetaker "$NOTETAKER_HOME/bin/"
  cp "$REPO"/tools/mac/launchd/* "$NOTETAKER_HOME/launchd/"
  chmod +x "$NOTETAKER_HOME"/bin/* "$NOTETAKER_HOME/launchd/install-daemons.sh"
  if [ ! -x /usr/local/bin/notetaker ]; then
    if yes_no "Link $NOTETAKER_HOME/bin/notetaker as /usr/local/bin/notetaker (needs sudo)?"; then
      sudo mkdir -p /usr/local/bin && sudo ln -sfn "$NOTETAKER_HOME/bin/notetaker" /usr/local/bin/notetaker
    else
      note "skipped; use $NOTETAKER_HOME/bin/notetaker or add it to your PATH"
    fi
  fi
  note "ok"
}

step_tools() {
  say "Homebrew tools"
  command -v brew >/dev/null 2>&1 || die "install Homebrew first: https://brew.sh (then open a new terminal, or run: eval \"\$(/opt/homebrew/bin/brew shellenv)\")"
  for p in $BREW_PKGS; do
    if brew list --versions "$p" >/dev/null 2>&1; then note "$p: installed"; else brew install "$p"; fi
  done
  # docker compose as a CLI plugin of the static docker CLI
  mkdir -p "$HOME/.docker/cli-plugins"
  ln -sfn "$(brew --prefix)/opt/docker-compose/bin/docker-compose" "$HOME/.docker/cli-plugins/docker-compose"
  if on_volume; then
    # Full Disk Access is granted per program path, and those paths carry the version: keep them fixed.
    brew pin colima lima docker docker-compose node@22 python@3.12 >/dev/null 2>&1 || true
    note "pinned colima, lima, docker, docker-compose, node@22, python@3.12 (their Full Disk Access is per path)"
  fi
  note "ok"
}

step_secrets() {
  say "Secrets and settings"
  load_paths
  # 1. STT token: shared by the shim (etc/stt-token) and Vexa's TRANSCRIPTION_SERVICE_TOKEN
  if [ ! -s "$NOTETAKER_ETC/stt-token" ] || grep -q '^REPLACE' "$NOTETAKER_ETC/stt-token"; then
    STT_TOKEN="${STT_TOKEN:-$(openssl rand -hex 32)}"
    printf '%s\n' "$STT_TOKEN" > "$NOTETAKER_ETC/stt-token"; chmod 600 "$NOTETAKER_ETC/stt-token"
    note "etc/stt-token: generated"
  else note "etc/stt-token: kept"; fi
  cp "$NOTETAKER_ETC/stt-token" "$REPO/.stt-token"; chmod 600 "$REPO/.stt-token"
  # 2. shim settings
  if [ ! -f "$NOTETAKER_ETC/mac-stt.env" ]; then
    cp "$REPO/tools/mac-stt/shim/.env.example" "$NOTETAKER_ETC/mac-stt.env"; chmod 600 "$NOTETAKER_ETC/mac-stt.env"
    set_env "$NOTETAKER_ETC/mac-stt.env" HF_HUB_OFFLINE 1
    set_env "$NOTETAKER_ETC/mac-stt.env" SPEAKER_MODEL "$NOTETAKER_VAR/models/wespeaker_en_voxceleb_CAM++_LM.onnx"
    set_env "$NOTETAKER_ETC/mac-stt.env" SPEAKER_MIN_SEC 0.7
    note "etc/mac-stt.env: written from tools/mac-stt/shim/.env.example"
  else note "etc/mac-stt.env: kept"; fi
  # 3. the web server
  local senv="$REPO/web/server/.env"
  if [ ! -f "$senv" ]; then cp "$REPO/web/server/.env.example" "$senv"; chmod 600 "$senv"; note "web/server/.env: written from .env.example"; fi
  if [ -z "$(env_value "$senv" ANTHROPIC_API_KEY)" ]; then
    note "Notes (summary, decisions, action items) need an Anthropic API key: https://console.anthropic.com/"
    note "Leave it empty to run transcripts only; add it to web/server/.env later."
    ask_secret ANTHROPIC_API_KEY "Anthropic API key (sk-ant-..., or empty)"
    [ -n "${ANTHROPIC_API_KEY:-}" ] && set_env "$senv" ANTHROPIC_API_KEY "$ANTHROPIC_API_KEY"
  fi
  set_env "$senv" RESOURCE_STT_LOG "$NOTETAKER_LOGS/mac-stt.log"
  set_env "$senv" RESOURCE_STT_ENGINE parakeet-mlx
  set_env "$senv" RESOURCE_STT_MODEL parakeet-tdt-0.6b-v2
  set_env "$senv" RESOURCE_RUNTIME_CONTAINER vexa-v012-runtime-1
  set_env "$senv" RESOURCE_STT_CONTAINERS ""
  # 4. Postgres
  local denv="$REPO/web/db/.env"
  if [ ! -f "$denv" ] || [ "$(env_value "$denv" POSTGRES_PASSWORD)" = change-me ]; then
    POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-$(openssl rand -hex 16)}"
    printf 'POSTGRES_USER=notetaker\nPOSTGRES_PASSWORD=%s\n' "$POSTGRES_PASSWORD" > "$denv"; chmod 600 "$denv"
    set_env "$senv" DATABASE_URL "postgres://notetaker:${POSTGRES_PASSWORD}@127.0.0.1:15432/notetaker"
    note "web/db/.env: password generated; DATABASE_URL set in web/server/.env"
  else note "web/db/.env: kept"; fi
  note "ok"
}

step_python() {
  say "Python venv for the transcription shim ($NOTETAKER_VENV_STT)"
  load_paths
  local py; py="$(brew --prefix)/opt/python@3.12/bin/python3.12"
  [ -x "$py" ] || py="$(command -v python3.12 || true)"
  [ -n "$py" ] || die "python3.12 not found (brew install python@3.12)"
  [ -x "$NOTETAKER_VENV_STT/bin/python" ] || "$py" -m venv "$NOTETAKER_VENV_STT"
  "$NOTETAKER_VENV_STT/bin/python" -m pip install -q --upgrade pip
  "$NOTETAKER_VENV_STT/bin/python" -m pip install -q -r "$REPO/tools/mac-stt/requirements-mac.txt" sherpa-onnx==2.0.3
  say "Speech models (about 1.5 GB, once)"
  export HF_HOME
  "$NOTETAKER_VENV_STT/bin/python" - <<'PY'
from parakeet_mlx import from_pretrained
from_pretrained("mlx-community/parakeet-tdt-0.6b-v2")
print("   parakeet-tdt-0.6b-v2: ready")
PY
  local cam="$NOTETAKER_VAR/models/wespeaker_en_voxceleb_CAM++_LM.onnx"
  if [ ! -s "$cam" ]; then
    curl -L -o "$cam" 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_CAM++_LM.onnx'
  fi
  note "speaker model: $cam"
  note "ok"
}

step_node() {
  say "Node packages and the client build"
  export PATH="$(brew --prefix)/opt/node@22/bin:$PATH"
  (cd "$REPO/web/server" && npm ci --no-audit --no-fund)
  (cd "$REPO/web/client" && npm ci --no-audit --no-fund && npm run build)
  note "ok"
}

step_vm() {
  say "Colima VM \"notetaker\" (${VM_CPU} CPU, ${VM_MEMORY} GB, ${VM_DISK} GB disk)"
  load_paths
  # The bot build runs inside the VM and reads NOTETAKER_HOME and this checkout: mount them when they
  # are not under $HOME (Colima's default mount), at the same path.
  local home_r app_r
  local -a mounts=(--mount "$HOME:w")   # an array: drive names often contain spaces
  home_r="$(real_path "$NOTETAKER_HOME")"; app_r="$(real_path "$REPO")"
  case "$home_r/" in "$HOME"/*) ;; *) mounts+=(--mount "$home_r:w") ;; esac
  case "$app_r/" in "$HOME"/*|"$home_r"/*) ;; *) mounts+=(--mount "$app_r:w") ;; esac
  if colima status notetaker >/dev/null 2>&1; then note "already running"
  elif colima list 2>/dev/null | grep -q '^notetaker'; then colima start notetaker
  else
    colima start notetaker --vm-type vz --vz-rosetta --arch aarch64 --runtime docker \
      --cpu "$VM_CPU" --memory "$VM_MEMORY" --disk "$VM_DISK" --mount-type virtiofs "${mounts[@]}"
  fi
  docker info >/dev/null 2>&1 || die "docker is not reachable through $DOCKER_HOST"
  local p
  for p in "$home_r" "$app_r"; do
    colima ssh -p notetaker -- test -d "$p" 2>/dev/null || die "the VM cannot see $p (the bot build needs it).
   Add it under mounts: in $COLIMA_HOME/notetaker/colima.yaml, next to $HOME:
     - location: $p
       writable: true
   then: colima stop notetaker && colima start notetaker && ./setup.sh vm"
  done
  note "ok"
}

step_vexa() {
  say "Vexa control plane"
  load_paths
  export PATH="$(brew --prefix)/opt/node@22/bin:$PATH"
  # one clone serves both the compose project (vexa/) and the bot build (src/vexa)
  [ -d "$NOTETAKER_SRC/vexa/.git" ] || git clone -q https://github.com/Vexa-ai/vexa.git "$NOTETAKER_SRC/vexa"
  (cd "$NOTETAKER_SRC/vexa" && git checkout -q -B notetaker-bot "$VEXA_COMMIT")
  [ -e "$NOTETAKER_VEXA" ] || ln -s "$NOTETAKER_SRC/vexa" "$NOTETAKER_VEXA"
  local dir="$NOTETAKER_VEXA/deploy/compose" env="$NOTETAKER_VEXA/deploy/compose/.env"
  (cd "$dir" && ./mint-dev-env.sh .env >/dev/null)
  set_env "$env" TRANSCRIPTION_SERVICE_URL "http://host.docker.internal:8083"
  set_env "$env" TRANSCRIPTION_SERVICE_TOKEN "$(tr -d '[:space:]' < "$NOTETAKER_ETC/stt-token")"
  set_env "$env" TRANSCRIPTION_MODEL ""
  set_env "$env" BOT_SPEAKER_SUBMIT_INTERVAL_SEC 4
  set_env "$env" BOT_SPEAKER_MIN_AUDIO_SEC 3
  set_env "$env" NEXTAUTH_URL "http://localhost:13000"
  set_env "$env" DOCKER_GID "$(colima ssh -p notetaker -- stat -c %g /var/run/docker.sock | tr -d '[:space:]')"
  set_env "$env" IMAGE_TAG "$VEXA_IMAGE_TAG"
  # The bot is always the patched arm64 image (step bot): the stock one is published for amd64 only.
  set_env "$env" BROWSER_IMAGE "$BOT_IMAGE"
  docker image inspect "$BOT_IMAGE" >/dev/null 2>&1 || note "the bot image is built in the next step (bot); until then Vexa cannot start a bot"
  # Not `make up`: it also `docker pull`s BROWSER_IMAGE, which is built here and never published. The
  # same pulls without that one, then up.
  (cd "$dir" && docker compose -p vexa-v012 -f docker-compose.yml pull \
     && docker pull "vexaai/vexa-agent-worker:$VEXA_IMAGE_TAG" \
     && docker compose -p vexa-v012 -f docker-compose.yml up -d --no-build)
  # a scoped API key for the web server (bot + transcripts), kept in .vexa-api-key (git-ignored)
  if [ ! -s "$REPO/.vexa-api-key" ] || grep -q '^REPLACE' "$REPO/.vexa-api-key"; then
    local admin; admin="$(env_value "$env" ADMIN_TOKEN)"
    (cd "$dir" && make -s provision-token ADMIN_TOKEN="$admin" EMAIL="notetaker@localhost" SCOPES="bot,tx") > "$REPO/.vexa-api-key"
    chmod 600 "$REPO/.vexa-api-key"
    [ -s "$REPO/.vexa-api-key" ] || die "could not mint a Vexa API key (see deploy/compose/README.md, admin-api)"
    note ".vexa-api-key: minted"
  else note ".vexa-api-key: kept"; fi
  note "ok"
}

step_bot() {
  say "Patched bot image for arm64 ($BOT_IMAGE; 5 to 10 minutes)"
  load_paths
  (cd "$REPO/vexa-patches" && ./build-arm64.sh all)
  set_env "$NOTETAKER_VEXA/deploy/compose/.env" BROWSER_IMAGE "$BOT_IMAGE"
  (cd "$NOTETAKER_VEXA/deploy/compose" && docker compose -p vexa-v012 up -d runtime)
  note "ok"
}

step_db() {
  say "Postgres (notetaker-db on 127.0.0.1:15432)"
  load_paths
  docker compose -f "$REPO/web/db/docker-compose.yml" --env-file "$REPO/web/db/.env" up -d
  note "ok"
}

step_permissions() {
  say "Full Disk Access (external-drive installs only)"
  if ! on_volume; then note "not needed: NOTETAKER_HOME is on the internal disk"; return 0; fi
  local b p py
  note "A launchd daemon may read an external drive only if each program has Full Disk Access itself."
  note "System Settings > Privacy & Security > Full Disk Access > +, type / and paste a path, Open, switch on:"
  for b in colima limactl docker node; do
    p="$(command -v "$b" 2>/dev/null || true)"
    [ -n "$p" ] || p="$(brew --prefix)/opt/node@22/bin/$b"
    note "  $(realpath "$p")"
  done
  note "  $(realpath "$(brew --prefix)/opt/docker-compose/bin/docker-compose")"
  py="$(realpath "$(brew --prefix)/opt/python@3.12/bin/python3.12")"
  note "  $(dirname "$(dirname "$py")")/Resources/Python.app"
  note "  /usr/bin/ssh      (Lima's control socket for the VM is on the drive)"
  note "  /bin/zsh          (runs the daemon scripts)"
  [ -f "$NOTETAKER_HOME/etc/cloudflare.ini" ] && note "  /bin/bash         (certbot renewal)"
  note "Installing over SSH? Also: General > Sharing > Remote Login (i) > Allow full disk access for remote users."
  note "These Homebrew packages are pinned so the paths stay valid; after upgrading one, add its new path."
}

step_daemons() {
  say "launchd daemons (start at boot, no login needed)"
  if yes_no "Install the com.meeting-notetaker.* LaunchDaemons now (sudo)?"; then
    sudo "$NOTETAKER_HOME/launchd/install-daemons.sh"
  else
    note "skipped. Run by hand in three terminals (after eval \"\$(notetaker env)\"):"
    note "  $NOTETAKER_HOME/bin/mac-stt.sh                       # transcription on :8083"
    note "  (cd $REPO/web/server && npm start)                   # the web app on :8790"
    note "Vexa and Postgres are already running in the VM. Later: sudo $NOTETAKER_HOME/launchd/install-daemons.sh"
  fi
}

step_status() {
  say "Status"
  "$NOTETAKER_HOME/bin/notetaker" status || true
  cat <<EOT

Open http://localhost:8790, paste a Teams, Zoom or Google Meet link and press Send bot.
Admit "Meeting Notetaker" from the lobby; the transcript appears within a few seconds.
Settings: web/server/.env (notes, sign-in, hooks), $NOTETAKER_HOME/etc/mac-stt.env (transcription),
$NOTETAKER_HOME/vexa/deploy/compose/.env (the bot). Logs: notetaker logs <server|stt|vexa|colima>.
EOT
}

ALL="check layout tools secrets python node vm vexa bot db permissions daemons status"
STEPS="${*:-$ALL}"
for s in $STEPS; do
  case " $ALL " in *" $s "*) "step_$s" ;; *) die "unknown step: $s (one of: $ALL)" ;; esac
done
