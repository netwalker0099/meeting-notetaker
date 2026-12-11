#!/bin/sh
# Build the patched Vexa bot natively for linux/arm64 on an Apple-silicon Mac (Colima VM, no Rosetta):
# the stock Vexa source at COMMIT plus the five patches in this directory, applied at source level,
# then the two upstream Dockerfiles exactly as Vexa's release workflow (release-images.yml, job
# build-bot) runs them.
#
#   ./build-arm64.sh source   clone (or reuse) $SRC, branch $BRANCH at $COMMIT, apply + commit the patches
#   ./build-arm64.sh base     vexa/meet-join-env:dev            (core/meetings/modules/join/Dockerfile.env)
#   ./build-arm64.sh bot      vexaai/vexa-bot:$TAG               (core/meetings/services/bot/Dockerfile)
#   ./build-arm64.sh verify   static checks inside the built image (--network none)
#   ./build-arm64.sh smoke    bring-up under the entrypoint, no meeting (--network none)
#   ./build-arm64.sh all      the five in order
#
# Run on the Mac from this directory (vexa-patches/), after `. ~/notetaker/bin/env.sh` (or `eval "$(notetaker env)"`). Parameters (env):
COMMIT=${COMMIT:-6b26f7b921756d6db128d42cd70b4b7046381407}   # = the v0.13.4-rc.2 images
TAG=${TAG:-v0.13.4-rc.2-notetaker-arm64}
# SRC: the Vexa clone, $NOTETAKER_SRC/vexa from env.sh, else ~/notetaker/src/vexa
SRC=${SRC:-${NOTETAKER_SRC:-${NOTETAKER_HOME:-$HOME/notetaker}/src}/vexa}
BRANCH=${BRANCH:-notetaker-bot}
REPO=${REPO:-https://github.com/Vexa-ai/vexa.git}
PATCHES=${PATCHES:-$(cd "$(dirname "$0")" && pwd)}
IMAGE=vexaai/vexa-bot:$TAG
#
# Docker: the Mac's static docker CLI has no buildx plugin, and the bot Dockerfile needs BuildKit
# (`# syntax=docker/dockerfile:1.7`, `RUN --mount=type=cache`). The Colima VM's own docker CLI has
# buildx (v0.34, default "docker" driver, which sees the locally built base just like CI's classic
# driver), and the VM mounts $HOME (where $SRC lives) at the same path, so builds run there via `colima ssh`.
# Override with DOCKER="docker" where the host CLI has buildx.
if [ -z "${DOCKER:-}" ]; then
  if docker buildx version >/dev/null 2>&1; then DOCKER=docker; else DOCKER="colima ssh -p notetaker -- docker"; fi
fi
set -eu
BOT=core/meetings/services/bot
# Real paths: the Colima VM mounts directories, not the symlinks pointing at them.
PATCHES="$(cd "$PATCHES" && pwd -P)"
[ -d "$SRC" ] && SRC="$(cd "$SRC" && pwd -P)"

vm_check() {
  # Builds run inside the VM (see DOCKER above), which sees only what Colima mounts: $HOME by default.
  # setup.sh's vm step also mounts NOTETAKER_HOME when it lives elsewhere (an external drive).
  case "$DOCKER" in
    colima*)
      for d in "$SRC/core" "$PATCHES"; do
        colima ssh -p notetaker -- test -d "$d" 2>/dev/null || {
          echo "build-arm64: the Colima VM cannot see $d." >&2
          echo "  Add its directory under mounts: in \$COLIMA_HOME/notetaker/colima.yaml (writable: true), then" >&2
          echo "  colima stop notetaker && colima start notetaker. README.md: Installing on an external drive." >&2
          exit 1; }
      done ;;
  esac
}

source_tree() {
  [ -d "$SRC/.git" ] || git clone -q "$REPO" "$SRC"
  cd "$SRC"
  git fetch -q origin 2>/dev/null || true
  # A build workspace: whatever an earlier or interrupted run left behind is thrown away (ignored files,
  # such as the compose project's .env, are kept).
  git reset -q --hard 2>/dev/null || true
  git clean -fdq
  git checkout -q -f -B "$BRANCH" "$COMMIT"
  # In this order: each later patch assumes the earlier ones.
  for patch in teams-window-cadence teams-empty-room teams-speaker-centroids teams-codec-guard teams-namer-open-span; do
    git apply -v "$PATCHES/$patch.patch"
  done
  git add -A   # the patches add new files too; `commit -a` alone would leave them untracked
  git -c user.name="notetaker build" -c user.email="build@localhost" commit -q -m \
    "notetaker $TAG: window cadence, empty room, speaker centroids, codec guard, namer open span (local build workspace)"
  git log --oneline -2
}

base() {
  # CI: docker build -f core/meetings/modules/join/Dockerfile.env -t vexa/meet-join-env:dev core/meetings/modules/join
  # The FROM digest is a manifest list (amd64 + arm64), so --platform linux/arm64 picks the arm64 child.
  $DOCKER build --platform linux/arm64 --progress=plain \
    -f "$SRC/core/meetings/modules/join/Dockerfile.env" -t vexa/meet-join-env:dev \
    "$SRC/core/meetings/modules/join"
}

bot() {
  # CI: docker build -f core/meetings/services/bot/Dockerfile --build-arg VEXA_IMAGE_VERSION=$VERSION -t ... .
  # (CI's --cache-from vexaai/vexa-bot:v012 is an amd64 cache: useless here, so not passed.)
  $DOCKER build --platform linux/arm64 --progress=plain \
    -f "$SRC/$BOT/Dockerfile" \
    --build-arg "VEXA_IMAGE_VERSION=$TAG" \
    --label org.meeting-notetaker.vexa-patch=teams-window-cadence,teams-empty-room,teams-speaker-centroids,teams-codec-guard,teams-namer-open-span \
    --label "org.meeting-notetaker.base=Vexa-ai/vexa@$COMMIT" \
    -t "$IMAGE" "$SRC"
}

verify() {
  # The check script goes in on stdin (`colima ssh` re-joins its arguments, so no nested quoting).
  $DOCKER image inspect "$IMAGE" --format 'os/arch={{.Os}}/{{.Architecture}} id={{.Id}} size={{.Size}} labels={{json .Config.Labels}} user={{.Config.User}} entrypoint={{json .Config.Entrypoint}}'
  $DOCKER run --rm -i --network none --entrypoint bash "$IMAGE" -s <<'CHECKS'
set -e
cd /app/core/meetings/services/bot
echo "VEXA_IMAGE_VERSION=$VEXA_IMAGE_VERSION  uname -m=$(uname -m)  node $(node --version) ($(node -p process.arch))  uid=$(id -u)"
echo "dist/pipeline.js teamsBufferFromEnv: $(grep -c teamsBufferFromEnv dist/pipeline.js)"
for s in 'roster shows only the bot' __vexaTeamsRoster TEAMS_ROSTER_FRESH_MS; do
  echo "dist/capture-bridge.js '$s': $(grep -c "$s" dist/capture-bridge.js)"; done
# The image has no `file`/`readelf`; read the ELF header's e_machine with node (0xB7 AArch64, 0x3E x86-64).
cat > /tmp/elf.cjs <<'JS'
const fs = require('fs');
for (const f of process.argv.slice(2)) {
  const b = Buffer.alloc(20); const fd = fs.openSync(fs.realpathSync(f), 'r'); fs.readSync(fd, b, 0, 20, 0); fs.closeSync(fd);
  const elf = b.readUInt32BE(0) === 0x7f454c46, m = b.readUInt16LE(18);
  console.log(`  ${elf ? ({0xb7: 'ELF AArch64', 0x3e: 'ELF x86-64'}[m] || 'ELF machine 0x' + m.toString(16)) : 'not ELF (' + b.subarray(0, 4).toString('hex') + ')'}  ${f.replace('/app/node_modules/.pnpm/', '')}`);
}
JS
elf() { node /tmp/elf.cjs "$@"; }
# Every installed copy of the native packages, loaded by absolute path.
for m in onnxruntime-node @livekit/rtc-node; do
  for d in $(find /app/node_modules/.pnpm -mindepth 3 -maxdepth 4 -type d -path "*/node_modules/$m" | sort); do
    v=$(node -p "require('$d/package.json').version")
    node -e "require('$d')" && echo "load OK  $m@$v  (${d#/app/node_modules/.pnpm/})" || echo "load FAIL  $m@$v  ($d)"
  done
done
# sharp: the workspace overrides it with core/meetings/modules/no-image-backend (pnpm-workspace.yaml), so
# there is no native sharp/libvips at all; resolve it the way @huggingface/transformers does.
tf=$(find /app/node_modules/.pnpm -mindepth 3 -maxdepth 4 -type d -path '*/node_modules/@huggingface/transformers' | head -1)
node -e "const p=require.resolve('sharp',{paths:['$tf']}); require(p); console.log('load OK  sharp -> '+require('fs').realpathSync(p).replace('/app/',''))"
echo "native .node files (all platforms onnxruntime-node ships; linux/arm64 is the one it loads):"
elf $(find /app/node_modules/.pnpm -name '*.node' -type f | sort)
echo "platform packages: $(ls /app/node_modules/.pnpm | grep -E 'rtc-ffi-bindings-|^@img' | tr '\n' ' ')"
c=$(ls -d /ms-playwright/chromium-*/chrome-linux/chrome)
echo "ms-playwright: $(ls /ms-playwright | tr '\n' ' ')"
elf "$c" /ms-playwright/chromium_headless_shell-*/chrome-linux/headless_shell /ms-playwright/ffmpeg-*/ffmpeg-linux "$(command -v node)" /usr/bin/Xvfb /usr/bin/pulseaudio
"$c" --version
echo "VEXA_HF_CACHE=$VEXA_HF_CACHE"
find /opt/hf-cache -type f -exec ls -l {} + | awk '{print "  "$5"  "$9}'
echo "offline model load (warm-hf-cache.mjs VERIFY mode, --network none):"
VEXA_HF_OFFLINE=1 node warm-hf-cache.mjs 2>&1 | grep -v '^/opt'
CHECKS
}

smoke() {
  # The runtime's docker backend starts a bot with CapDrop ALL, no-new-privileges, the seccomp profile
  # core/runtime/src/runtime_kernel/seccomp-userns.json (so Chromium can build its sandbox) and a 2 GB
  # /dev/shm, as the image's own user (10002) and entrypoint. Same here, with --network none and the
  # entrypoint's worker swapped for smoke-arm64.cjs (BOT_WORKER_ENTRY), so nothing joins anything.
  $DOCKER run --rm --network none --cap-drop ALL --security-opt no-new-privileges \
    --security-opt "seccomp=$SRC/core/runtime/src/runtime_kernel/seccomp-userns.json" --shm-size 2g \
    -v "$PATCHES/smoke-arm64.cjs:/smoke/smoke-arm64.cjs:ro" -e BOT_WORKER_ENTRY=/smoke/smoke-arm64.cjs \
    --name notetaker-smoke "$IMAGE"
  # And the real worker with no invocation at all: it must boot under the entrypoint and refuse cleanly.
  $DOCKER run --rm --network none --cap-drop ALL --security-opt no-new-privileges \
    --security-opt "seccomp=$SRC/core/runtime/src/runtime_kernel/seccomp-userns.json" --shm-size 2g \
    --name notetaker-smoke-noconfig "$IMAGE" || echo "(worker exit $? with no VEXA_BOT_CONFIG, as expected)"
}

case "${1:-all}" in
  source) source_tree ;;
  base) vm_check; base ;;
  bot) vm_check; bot ;;
  verify) verify ;;
  smoke) vm_check; smoke ;;
  all) source_tree; SRC="$(cd "$SRC" && pwd -P)"; vm_check; base; bot; verify; smoke ;;
  *) echo "usage: $0 source|base|bot|verify|smoke|all" >&2; exit 2 ;;
esac
