#!/bin/zsh
# com.meeting-notetaker.mac-stt: the Parakeet shim on 0.0.0.0:8083 (no Docker dependency).
source "${0:A:h}/daemon-env.sh"
log "mac-stt: starting"
exec /bin/zsh "$NOTETAKER_HOME/bin/mac-stt.sh" >> "$LOGDIR/mac-stt.log" 2>&1
