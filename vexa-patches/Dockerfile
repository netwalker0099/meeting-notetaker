# Derived Vexa bot image for linux/amd64: the stock image plus two patches, recompiled in place.
#   teams-window-cadence  (bot-pipeline.ts       -> src/pipeline.ts)
#   teams-empty-room      (bot-capture-bridge.ts -> src/capture-bridge.ts)
# The other three patches (speaker centroids, codec guard, namer open span) need a source build:
# see build-arm64.sh, which applies all five. Build from this directory:
#   docker build --platform linux/amd64 -t vexaai/vexa-bot:v0.13.4-rc.2-notetaker-amd64 .
ARG BASE=vexaai/vexa-bot:v0.13.4-rc.2
FROM ${BASE}
USER root
COPY bot-pipeline.ts /app/core/meetings/services/bot/src/pipeline.ts
COPY bot-capture-bridge.ts /app/core/meetings/services/bot/src/capture-bridge.ts
RUN cd /app/core/meetings/services/bot \
 && node_modules/.bin/tsc \
 && grep -q teamsBufferFromEnv dist/pipeline.js \
 && grep -q 'roster shows only the bot' dist/capture-bridge.js \
 && grep -q '__vexaTeamsRoster' dist/capture-bridge.js
USER 10002:10002
LABEL org.meeting-notetaker.vexa-patch="teams-window-cadence,teams-empty-room" org.meeting-notetaker.base="vexaai/vexa-bot:v0.13.4-rc.2"
