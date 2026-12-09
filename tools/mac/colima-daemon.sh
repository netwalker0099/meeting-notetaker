#!/bin/zsh
# com.meeting-notetaker.colima: the notetaker Colima VM under launchd (KeepAlive). Settings live in
# $COLIMA_HOME/notetaker/colima.yaml (vz + Rosetta; CPU, memory, disk and mounts as created by setup.sh).
# - VM stopped: `colima start notetaker --foreground`, which stays in the foreground while the VM runs.
# - VM already running (started by hand): supervise it, polling every 30 s, and exit when it stops
#   so launchd starts it again. (`colima start --foreground` on a running VM just exits.)
# SIGTERM (launchctl bootout / shutdown) stops the VM cleanly.
source "${0:A:h}/daemon-env.sh"
if colima status notetaker >/dev/null 2>&1; then
  log "colima: notetaker already running; supervising"
  trap 'log "colima: TERM, stopping notetaker"; colima stop notetaker >> "$LOGDIR/start.log" 2>&1; exit 0' TERM INT
  while colima status notetaker >/dev/null 2>&1; do sleep 30 & wait $!; done
  log "colima: notetaker no longer running; exiting so launchd restarts it"
  exit 1
fi
log "colima: start notetaker --foreground (COLIMA_HOME=$COLIMA_HOME)"
exec colima start notetaker --foreground
