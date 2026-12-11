# Shared settings for tools/mac-certbot (sourced, not run). Plain bash 3.2 (macOS /bin/bash), no sudo.
# Paths come from tools/mac/notetaker-paths.sh: venv $NOTETAKER_HOME/venv/certbot, state in
# var/certbot/{config,work,logs}, the Cloudflare token in etc/cloudflare.ini (mode 600), domain and
# e-mail in etc/certbot.env, the renewal status for the setup panel in var/certbot/status.json.
# CERTBOT_VENV, CERTBOT_ROOT, CERTBOT_ENV_FILE, CERTBOT_INI and CERTBOT_STATUS_FILE override each one.

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${HOME:=/Users/$(id -un)}"
# shellcheck source=../mac/notetaker-paths.sh
. "$HERE/../mac/notetaker-paths.sh"
VENV="${CERTBOT_VENV:-$NOTETAKER_VENV_CERTBOT}"
CB_ROOT="${CERTBOT_ROOT:-$NOTETAKER_CERTBOT}"
CB_CONFIG="$CB_ROOT/config"
CB_WORK="$CB_ROOT/work"
CB_LOGS="$CB_ROOT/logs"
CB_INI="${CERTBOT_INI:-$NOTETAKER_ETC/cloudflare.ini}"
CB_ENV="${CERTBOT_ENV_FILE:-$NOTETAKER_ETC/certbot.env}"
CB_STATUS="${CERTBOT_STATUS_FILE:-$CB_ROOT/status.json}"
CERTBOT="$VENV/bin/certbot"
VPY="$VENV/bin/python"

die() { echo "error: $*" >&2; exit 1; }
say() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }

# Octal permission bits of a file (BSD stat on macOS, GNU stat elsewhere).
perm_of() {
  if [ "$(uname -s)" = Darwin ]; then stat -f %Lp "$1"; else stat -c %a "$1"; fi 2>/dev/null
}

# The Cloudflare credentials must exist and be readable by the owner only. The token is never printed.
check_ini() {
  [ -f "$CB_INI" ] || die "$CB_INI is missing. Create it from tools/mac-certbot/cloudflare.ini.example and run: chmod 600 $CB_INI"
  local p; p="$(perm_of "$CB_INI")" || p=""
  case "$p" in ''|*[!0-7]*) die "cannot read the permissions of $CB_INI (got '$p')" ;; esac
  if [ $(( 8#$p & 8#077 )) -ne 0 ]; then
    die "$CB_INI is group/world accessible (mode $p). Run: chmod 600 $CB_INI"
  fi
  grep -Eq '^[[:space:]]*dns_cloudflare_api_token[[:space:]]*=[[:space:]]*[^[:space:]<]' "$CB_INI" \
    || die "$CB_INI has no dns_cloudflare_api_token = <token> line"
}

# CERTBOT_DOMAIN / CERTBOT_EMAIL from etc/certbot.env (environment wins when already set).
load_env() {
  local d="${CERTBOT_DOMAIN:-}" e="${CERTBOT_EMAIL:-}"
  if [ -f "$CB_ENV" ]; then
    # shellcheck disable=SC1090
    . "$CB_ENV"
  fi
  CERTBOT_DOMAIN="${d:-${CERTBOT_DOMAIN:-}}"
  CERTBOT_EMAIL="${e:-${CERTBOT_EMAIL:-}}"
  [ -n "$CERTBOT_DOMAIN" ] || die "CERTBOT_DOMAIN is not set (put it in $CB_ENV; see tools/mac-certbot/certbot.env.example)"
}

check_venv() {
  [ -x "$CERTBOT" ] || die "$CERTBOT not found; run tools/mac-certbot/install.sh first"
}

# write_status OK(true|false) TAIL_FILE  -> $CB_STATUS {ran_at, ok, output_tail, next_expiry}
# next_expiry is read from the domain's live cert (null when there is none). Atomic replace.
write_status() {
  local ok="$1" tail_file="${2:-}" cert="$CB_CONFIG/live/${CERTBOT_DOMAIN:-none}/cert.pem"
  mkdir -p "$(dirname "$CB_STATUS")"
  "$VPY" -I "$HERE/status.py" --ok "$ok" --tail-file "$tail_file" --cert "$cert" --out "$CB_STATUS" \
    || echo "warning: could not write $CB_STATUS" >&2
}
