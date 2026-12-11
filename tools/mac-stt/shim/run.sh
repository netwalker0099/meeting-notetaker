#!/bin/zsh
# Start the mac-stt shim with shim/.env exported. Used by launchd/com.meeting-notetaker.mac-stt.plist.
# MAC_STT_PYTHON: the venv's python (default ~/notetaker/venv/mac-stt/bin/python).
# Bind address: STT_HOST, else HOST from shim/.env, else 0.0.0.0. zsh presets HOST to the machine
# name, so an inherited HOST is dropped before .env is read; without that, a missing HOST line in
# .env made uvicorn bind to the machine name's address only instead of all interfaces.
set -eu
HERE="${0:A:h}"
unset HOST
if [[ -f "$HERE/.env" ]]; then
  set -a; source "$HERE/.env"; set +a
fi
BIND="${STT_HOST:-${HOST:-0.0.0.0}}"
PY="${MAC_STT_PYTHON:-$HOME/notetaker/venv/mac-stt/bin/python}"
exec "$PY" -I -m uvicorn app:app --app-dir "$HERE" \
  --host "$BIND" --port "${PORT:-8083}" --log-level info --no-access-log
