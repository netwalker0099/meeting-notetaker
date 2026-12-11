#!/bin/zsh
# Start the mac-stt shim (Vexa-compatible transcription unit) for the notetaker. Used by the
# com.meeting-notetaker.mac-stt LaunchDaemon; can be run by hand. Settings: $NOTETAKER_ETC/mac-stt.env.
# Token: the file in STT_TOKEN_FILE (default $NOTETAKER_ETC/stt-token, chmod 600), which must hold the same
# value as TRANSCRIPTION_SERVICE_TOKEN in Vexa's compose .env. Refuses to start without a real token.
# Models load from HF_HOME ($NOTETAKER_VAR/hf) with HF_HUB_OFFLINE=1 (mac-stt.env): no network at boot.
set -eu
export HOME="${HOME:-/Users/$(id -un)}"
source "${0:A:h}/notetaker-paths.sh"
export HF_HOME
source "$NOTETAKER_ETC/mac-stt.env"
TOKEN_FILE="${STT_TOKEN_FILE:-$NOTETAKER_ETC/stt-token}"
if [[ ! -r "$TOKEN_FILE" ]]; then echo "mac-stt: token file $TOKEN_FILE missing" >&2; sleep 30; exit 78; fi
API_TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
if [[ -z "$API_TOKEN" || "$API_TOKEN" == REPLACE* ]]; then
  echo "mac-stt: $TOKEN_FILE still holds the placeholder; the restore step must fill it" >&2; sleep 30; exit 78
fi
export API_TOKEN
export MAC_STT_PYTHON="${MAC_STT_PYTHON:-$NOTETAKER_VENV_STT/bin/python}"
exec /bin/zsh "$NOTETAKER_APP/tools/mac-stt/shim/run.sh"
