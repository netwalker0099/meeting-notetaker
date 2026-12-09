#!/bin/zsh
# com.meeting-notetaker.vexa: `docker compose up -d` for Vexa's control plane once the restore step has put it in
# $NOTETAKER_VEXA/deploy/compose. Exits 0 (nothing to do) while that folder does not exist; exits non-zero when
# Docker is not reachable so launchd retries (KeepAlive SuccessfulExit=false).
source "${0:A:h}/daemon-env.sh"
DIR="$NOTETAKER_VEXA/deploy/compose"
if [[ ! -f "$DIR/docker-compose.yml" ]]; then log "vexa: $DIR/docker-compose.yml not present yet; skipped"; exit 0; fi
if ! wait_docker 600; then log "vexa: docker not reachable after 10 min; launchd will retry"; exit 1; fi
log "vexa: docker compose up -d in $DIR"
cd "$DIR" && docker compose --project-directory "$DIR" up -d >> "$LOGDIR/vexa-compose.log" 2>&1
rc=$?; log "vexa: compose exited $rc"; exit $rc
