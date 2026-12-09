#!/bin/bash
# certbot --deploy-hook: runs once after each successful issuance or renewal (certbot sets
# RENEWED_LINEAGE to $NOTETAKER_CERTBOT/config/live/<domain>). It only records the new expiry in
# $NOTETAKER_CERTBOT/status.json. It does NOT restart the server: the server polls TLS_CERT / TLS_KEY every
# TLS_RELOAD_POLL_SEC (default 60 s) and swaps the certificate in place (web/server/src/tls.ts watchTls).
set -uo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"

LINEAGE="${RENEWED_LINEAGE:-}"
if [ -n "$LINEAGE" ]; then
  CERTBOT_DOMAIN="$(basename "$LINEAGE")"
else
  load_env
  LINEAGE="$CB_CONFIG/live/$CERTBOT_DOMAIN"
fi

END="$(openssl x509 -enddate -noout -in "$LINEAGE/cert.pem" 2>/dev/null || echo "notAfter=unknown")"
NOTE="$(mktemp "${TMPDIR:-/tmp}/certbot-deploy.XXXXXX")"
trap 'rm -f "$NOTE"' EXIT
echo "deploy-hook: new certificate for $CERTBOT_DOMAIN, expires ${END#notAfter=}; the server reloads it within TLS_RELOAD_POLL_SEC" | tee "$NOTE"
write_status true "$NOTE"

# Fallback, only if the hot reload is turned off (TLS_RELOAD_POLL_SEC=0): restart the server;
# launchd (com.meeting-notetaker.server, KeepAlive) starts it again within ~10 s.
# notetaker restart server
exit 0
