#!/bin/bash
# First issuance of the Let's Encrypt certificate (DNS-01 through Cloudflare; no inbound port).
#   CERTBOT_STAGING=1 $NOTETAKER_APP/tools/mac-certbot/issue.sh   # staging CA first (untrusted cert, generous limits)
#   $NOTETAKER_APP/tools/mac-certbot/issue.sh                     # the real one (replaces a staging cert)
#   $NOTETAKER_APP/tools/mac-certbot/issue.sh --check             # validate settings only, run nothing
# Domain and e-mail come from $NOTETAKER_ETC/certbot.env (CERTBOT_DOMAIN, CERTBOT_EMAIL; lib.sh has the paths).
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"

CHECK=0
case "${1:-}" in
  --check) CHECK=1 ;;
  "") ;;
  -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
  *) die "unknown argument: $1" ;;
esac
[ "$(id -u)" -ne 0 ] || die "do not run this with sudo"

load_env
[ -n "${CERTBOT_EMAIL:-}" ] || die "CERTBOT_EMAIL is not set (in $CB_ENV); Let's Encrypt sends expiry warnings there"
check_ini
[ $CHECK -eq 1 ] || check_venv

ARGS=(certonly --non-interactive --agree-tos -m "$CERTBOT_EMAIL"
  --dns-cloudflare --dns-cloudflare-credentials "$CB_INI" --dns-cloudflare-propagation-seconds 30
  -d "$CERTBOT_DOMAIN"
  --config-dir "$CB_CONFIG" --work-dir "$CB_WORK" --logs-dir "$CB_LOGS"
  --key-type ecdsa
  --deploy-hook "/bin/bash $HERE/deploy-hook.sh")
if [ "${CERTBOT_STAGING:-0}" = "1" ]; then
  ARGS+=(--staging)
  echo "STAGING: this certificate is not trusted by browsers; run again without CERTBOT_STAGING for the real one."
elif [ -f "$CB_CONFIG/renewal/$CERTBOT_DOMAIN.conf" ] && grep -q 'acme-staging' "$CB_CONFIG/renewal/$CERTBOT_DOMAIN.conf"; then
  # A staging certificate of the same name exists: replace it with a real one.
  ARGS+=(--break-my-certs --force-renewal)
fi

if [ $CHECK -eq 1 ]; then
  echo "settings ok: domain $CERTBOT_DOMAIN, e-mail set, $CB_INI mode ok"
  echo "would run: $CERTBOT ${ARGS[*]}"
  exit 0
fi

mkdir -p "$CB_CONFIG" "$CB_WORK" "$CB_LOGS"
"$CERTBOT" "${ARGS[@]}"

LIVE="$CB_CONFIG/live/$CERTBOT_DOMAIN"
[ -f "$LIVE/fullchain.pem" ] || die "certbot finished but $LIVE/fullchain.pem is missing"
openssl x509 -in "$LIVE/cert.pem" -noout -subject -issuer -enddate || true

echo
echo "Certificate:  $LIVE/fullchain.pem"
echo "Private key:  $LIVE/privkey.pem"
echo "(live/ holds symlinks that renewals re-point; always use these paths.)"
echo
echo "Put these in $NOTETAKER_APP/web/server/.env (and empty TLS_PFX / TLS_PASSPHRASE if set):"
echo "TLS_CERT=$LIVE/fullchain.pem"
echo "TLS_KEY=$LIVE/privkey.pem"
echo "PUBLIC_URL=https://$CERTBOT_DOMAIN:8790"
echo
echo "Then restart the server once:  notetaker restart server   (launchd starts it again)"
echo "Later renewals are picked up without a restart."
