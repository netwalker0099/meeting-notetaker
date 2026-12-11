#!/bin/bash
# Install certbot + the Cloudflare DNS plugin for Meeting Notetaker, as the service account, no sudo.
#   $NOTETAKER_APP/tools/mac-certbot/install.sh            # install or upgrade (idempotent)
#   $NOTETAKER_APP/tools/mac-certbot/install.sh --dry-run  # print what it would do, change nothing
# Creates the venv ($NOTETAKER_HOME/venv/certbot; ~/certbot-venv in the old layout) with uv, falling back to
# python3.12 -m venv, and var/certbot/{config,work,logs} (paths: lib.sh, tools/mac/notetaker-paths.sh).
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"

DRY=0
case "${1:-}" in
  --dry-run|-n) DRY=1 ;;
  "") ;;
  -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
  *) die "unknown argument: $1 (use --dry-run)" ;;
esac
[ "$(id -u)" -ne 0 ] || die "do not run this with sudo; run it as the service account"

run() { if [ $DRY -eq 1 ]; then echo "+ $*"; else "$@"; fi; }

PY312="${PYTHON312:-$NOTETAKER_TOOLS_BIN/python3.12}"
# uv is installed for the system python3 on the Mac (python3 -m uv); try that first.
UVPY=""
for p in python3 /usr/bin/python3 "$PY312"; do
  if command -v "$p" >/dev/null 2>&1 && "$p" -m uv --version >/dev/null 2>&1; then UVPY="$p"; break; fi
done

run mkdir -p "$CB_CONFIG" "$CB_WORK" "$CB_LOGS" "$NOTETAKER_LOGS"
run chmod 700 "$CB_ROOT"

if [ -x "$VPY" ]; then
  echo "venv exists: $VENV (upgrading packages)"
elif [ -n "$UVPY" ]; then
  echo "creating $VENV with uv ($UVPY -m uv)"
  run "$UVPY" -m uv venv --python "$PY312" "$VENV"
elif [ -x "$PY312" ]; then
  echo "uv not found; creating $VENV with $PY312 -m venv"
  run "$PY312" -m venv "$VENV"
elif [ $DRY -eq 1 ]; then
  echo "(dry run) neither 'python3 -m uv' nor $PY312 found here; a real run would stop"
else
  die "neither 'python3 -m uv' nor $PY312 is available"
fi

if [ -n "$UVPY" ]; then
  run "$UVPY" -m uv pip install --python "$VPY" --upgrade certbot certbot-dns-cloudflare
else
  run "$VPY" -m pip install --upgrade pip certbot certbot-dns-cloudflare
fi

if [ $DRY -eq 0 ]; then
  "$CERTBOT" --version
  if "$CERTBOT" plugins --config-dir "$CB_CONFIG" --work-dir "$CB_WORK" --logs-dir "$CB_LOGS" 2>/dev/null | grep -q dns-cloudflare; then
    echo "dns-cloudflare plugin: present"
  else
    die "the dns-cloudflare plugin did not register"
  fi
fi

echo
echo "Next steps (tools/mac-certbot/README.md):"
echo "  1. Cloudflare API token (Zone:DNS:Edit on your zone) into $CB_INI, then: chmod 600 $CB_INI"
echo "     (template: $HERE/cloudflare.ini.example)"
echo "  2. cp $HERE/certbot.env.example $CB_ENV   and set CERTBOT_EMAIL"
echo "  3. CERTBOT_STAGING=1 bash $HERE/issue.sh   (staging first), then: bash $HERE/issue.sh"
if [ -f "$CB_INI" ]; then
  if ( check_ini ); then echo "  ($CB_INI present, mode ok)"; fi
else
  echo "  ($CB_INI not created yet)"
fi
if [ -f "$CB_ENV" ]; then echo "  ($CB_ENV present)"; else echo "  ($CB_ENV not created yet)"; fi
