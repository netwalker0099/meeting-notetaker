#!/bin/zsh
# com.meeting-notetaker.server: waits for the Colima Docker
# engine (up to 10 minutes), makes sure notetaker-db is up, then runs the server in the foreground
# (node + tsx src/index.ts). launchd's KeepAlive + ThrottleInterval=10 restart it when it exits.
# The server inherits NOTETAKER_HOME/NOTETAKER_ETC/NOTETAKER_VAR and derives the RESOURCE_STT_ENV and CERTBOT_STATUS_FILE
# defaults from them (web/server/src/notetaker-home.ts).
source "${0:A:h}/daemon-env.sh"
APP="$NOTETAKER_APP"; SERVER="$APP/web/server"
if [[ ! -f "$SERVER/.env" ]]; then log "notetaker: $SERVER/.env missing (restore step); waiting"; sleep 60; exit 78; fi
if wait_docker 600; then
  log "notetaker: docker reachable"
  if [[ -f "$APP/web/db/.env" ]]; then
    docker compose -f "$APP/web/db/docker-compose.yml" --env-file "$APP/web/db/.env" up -d >> "$LOGDIR/start.log" 2>&1
  fi
else
  log "notetaker: docker not reachable in 10 minutes; starting the server anyway"
fi
cd "$SERVER"
LOG="$LOGDIR/server-$(date +%Y%m%d).log"
log "notetaker: starting node $SERVER/node_modules/tsx/dist/cli.mjs src/index.ts (log $LOG)"
exec node "$SERVER/node_modules/tsx/dist/cli.mjs" src/index.ts >> "$LOG" 2>&1
