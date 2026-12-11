#!/bin/bash
# Renew the Let's Encrypt certificate if due (certbot renews within 30 days of expiry) and record the
# result in $NOTETAKER_CERTBOT/status.json (var/certbot/status.json) for the server's setup panel. Run by the
# com.meeting-notetaker.certbot-renew LaunchDaemon twice a day; safe to run by hand any time.
#   renew.sh                               # what the job runs
#   renew.sh --no-random-sleep-on-renew    # extra arguments go to certbot (also --dry-run, --force-renewal)
#   renew.sh --check                       # validate settings only, run nothing
set -uo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"

if [ "${1:-}" = "--check" ]; then
  set -e
  load_env
  check_ini
  echo "settings ok: domain $CERTBOT_DOMAIN, $CB_INI mode ok, status file $CB_STATUS"
  echo "would run: $CERTBOT renew --non-interactive --config-dir $CB_CONFIG --work-dir $CB_WORK --logs-dir $CB_LOGS --deploy-hook \"/bin/bash $HERE/deploy-hook.sh\""
  exit 0
fi
[ "$(id -u)" -ne 0 ] || die "do not run this as root (the daemon runs as the service account)"

load_env
check_venv
TAIL="$(mktemp "${TMPDIR:-/tmp}/certbot-renew.XXXXXX")"
trap 'rm -f "$TAIL"' EXIT

say "certbot renew: start"
rc=0
if ( check_ini ) >>"$TAIL" 2>&1; then
  "$CERTBOT" renew --non-interactive \
    --config-dir "$CB_CONFIG" --work-dir "$CB_WORK" --logs-dir "$CB_LOGS" \
    --deploy-hook "/bin/bash $HERE/deploy-hook.sh" "$@" >>"$TAIL" 2>&1 || rc=$?
else
  rc=1
fi
cat "$TAIL"
if [ $rc -eq 0 ]; then write_status true "$TAIL"; else write_status false "$TAIL"; fi
say "certbot renew: exit $rc; status in $CB_STATUS"
exit $rc
