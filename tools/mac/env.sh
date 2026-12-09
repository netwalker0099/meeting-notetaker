# Meeting Notetaker shell environment on the Mac. Source it:  . ~/notetaker/bin/env.sh
# (`notetaker env` prints the same as lines to eval). Paths come from notetaker-paths.sh.
#
# The VM (Colima profile "notetaker", Lima instance "colima-notetaker", COLIMA_HOME=var/colima) is
# created by setup.sh with:
#   colima start notetaker --vm-type vz --vz-rosetta --arch aarch64 --runtime docker \
#     --cpu 8 --memory 16 --disk 100 --mount-type virtiofs
# Later starts:  colima start notetaker    Stop:  colima stop notetaker    Status: colima status notetaker
# (normally launchd's com.meeting-notetaker.colima does this; see `notetaker status`).
# amd64 images run through Rosetta (binfmt "rosetta"); the bot is built natively for arm64 instead.
# From containers, the Mac host is host.docker.internal (= host.lima.internal = 192.168.5.2).
#
# Docker endpoint: the Colima socket only, never /var/run/docker.sock (which may belong to a Docker
# Desktop install). notetaker-paths.sh sets DOCKER_HOST and unsets DOCKER_CONTEXT.

if [ -n "${ZSH_VERSION:-}" ]; then
  . "${${(%):-%x}:A:h}/notetaker-paths.sh"
else
  . "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/notetaker-paths.sh"
fi
