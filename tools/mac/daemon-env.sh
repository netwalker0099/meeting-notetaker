# Shared environment for the com.meeting-notetaker.* LaunchDaemons (they run as $NOTETAKER_USER, outside
# any login session, with launchd's bare environment). Sourced by the zsh *-daemon.sh wrappers.
# Docker is always the Colima socket, never /var/run/docker.sock (that is the another account's Docker
# Desktop); notetaker-paths.sh pins DOCKER_HOST and unsets DOCKER_CONTEXT.
# NOTETAKER_HOME comes from the plist (EnvironmentVariables); without it, the parent of this bin directory.
export USER="$(id -un)"; export LOGNAME="$USER"
export HOME="$(dscl . -read "/Users/$USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
[[ -n "$HOME" ]] || export HOME="/Users/$USER"
: "${NOTETAKER_HOME:=${${(%):-%x}:A:h:h}}"
export NOTETAKER_HOME
source "${${(%):-%x}:A:h}/notetaker-paths.sh"
LOGDIR="$NOTETAKER_LOGS"; mkdir -p "$LOGDIR"
log() { print -r -- "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOGDIR/start.log"; }
docker_up() { docker info >/dev/null 2>&1; }
wait_docker() {  # $1 = seconds
  local deadline=$(( $(date +%s) + ${1:-600} ))
  until docker_up; do
    (( $(date +%s) > deadline )) && return 1
    sleep 5
  done
}
