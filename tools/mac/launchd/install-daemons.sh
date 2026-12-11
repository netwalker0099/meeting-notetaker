#!/bin/bash
# Install the Meeting Notetaker LaunchDaemons. Run by a person, from a shell on the Mac:
#     sudo ~/notetaker/launchd/install-daemons.sh              # install (or reinstall) and start
#     sudo ~/notetaker/launchd/install-daemons.sh --uninstall  # boot out and remove them
#     sudo ~/notetaker/launchd/install-daemons.sh --dry-run    # print what it would do
# The com.meeting-notetaker.*.plist files next to this script are templates: launchd cannot read the
# environment, so @NOTETAKER_HOME@ (this script's parent directory), @NOTETAKER_USER@ / @NOTETAKER_GROUP@ (from
# $NOTETAKER_HOME/etc/notetaker.conf, default: the owner of NOTETAKER_HOME / staff) and
# @NOTETAKER_USER_HOME@, @NOTETAKER_WORKDIR@ and @NOTETAKER_LAUNCHD_LOGS@ are filled in here, the result
# is linted and installed in /Library/LaunchDaemons as root:wheel 644.
# Each daemon runs as NOTETAKER_USER at boot, with no login needed. Re-running is safe: a loaded daemon is
# booted out first. Booting out com.meeting-notetaker.colima stops the VM (Vexa and notetaker-db with it);
# the new copy starts it again. com.meeting-notetaker.certbot-renew is included once etc/cloudflare.ini exists.
set -euo pipefail
NOTETAKER_HOME="$(cd "$(dirname "$0")/.." && pwd -P)"   # the real path, not a ~/notetaker symlink
SRC="$NOTETAKER_HOME/launchd"
DST=/Library/LaunchDaemons
DRY=0; MODE=install
for a in "$@"; do
  case "$a" in
    --uninstall) MODE=uninstall ;;
    --dry-run|-n) DRY=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown argument: $a" >&2; exit 2 ;;
  esac
done
if [[ $DRY -eq 0 && $(id -u) -ne 0 ]]; then echo "run with sudo" >&2; exit 1; fi
run() { if [[ $DRY -eq 1 ]]; then echo "+ $*"; else "$@"; fi; }

conf() {  # key default: key=value from etc/notetaker.conf, read (not sourced); names only [A-Za-z0-9._-]
  local v=""
  if [[ -f "$NOTETAKER_HOME/etc/notetaker.conf" ]]; then
    v="$(sed -n "s/^$1=\([A-Za-z0-9._-]*\)[[:space:]]*\$/\1/p" "$NOTETAKER_HOME/etc/notetaker.conf" | tail -n 1)"
  fi
  echo "${v:-$2}"
}
NOTETAKER_USER="$(conf NOTETAKER_USER "$(stat -f %Su "$NOTETAKER_HOME" 2>/dev/null || id -un)")"
NOTETAKER_GROUP="$(conf NOTETAKER_GROUP staff)"
NOTETAKER_USER_HOME="$(dscl . -read "/Users/$NOTETAKER_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
NOTETAKER_USER_HOME="${NOTETAKER_USER_HOME:-/Users/$NOTETAKER_USER}"
id "$NOTETAKER_USER" >/dev/null 2>&1 || { echo "user $NOTETAKER_USER (NOTETAKER_USER in $NOTETAKER_HOME/etc/notetaker.conf) does not exist" >&2; exit 1; }
# On an external drive (/Volumes/...) macOS refuses to let launchd create the daemons' stdout/stderr files
# there (xpcproxy: "deny file-write-create", the daemon exits 78 before it runs), so those logs and the
# working directory go to the user's home. The daemons' own logs and all data stay under NOTETAKER_HOME;
# the programs themselves need Full Disk Access to read the drive (./setup.sh permissions lists them).
NOTETAKER_WORKDIR="$NOTETAKER_HOME"; NOTETAKER_LAUNCHD_LOGS="$NOTETAKER_HOME/var/logs"
case "$NOTETAKER_HOME" in
  /Volumes/*) NOTETAKER_WORKDIR="$NOTETAKER_USER_HOME"; NOTETAKER_LAUNCHD_LOGS="$NOTETAKER_USER_HOME/Library/Logs/meeting-notetaker" ;;
esac

# Colima first (the others wait for its Docker socket), then the shim, Vexa, the server.
LABELS=(com.meeting-notetaker.colima com.meeting-notetaker.mac-stt com.meeting-notetaker.vexa com.meeting-notetaker.server)
if [[ -f "$NOTETAKER_HOME/etc/cloudflare.ini" && -f "$SRC/com.meeting-notetaker.certbot-renew.plist" ]]; then
  LABELS+=(com.meeting-notetaker.certbot-renew)
fi
ALL=(com.meeting-notetaker.colima com.meeting-notetaker.mac-stt com.meeting-notetaker.vexa com.meeting-notetaker.server com.meeting-notetaker.certbot-renew)

if [[ $MODE == uninstall ]]; then
  for (( i=${#ALL[@]}-1; i>=0; i-- )); do
    l="${ALL[$i]}"
    if [[ $DRY -eq 1 ]]; then echo "+ launchctl bootout system/$l; rm -f $DST/$l.plist"; continue; fi
    launchctl bootout "system/$l" 2>/dev/null && echo "booted out $l" || true
    rm -f "$DST/$l.plist"
  done
  exit 0
fi

GEN="$(mktemp -d "${TMPDIR:-/tmp}/notetaker-plists.XXXXXX")"
trap 'rm -rf "$GEN"' EXIT
for l in "${LABELS[@]}"; do
  [[ -f "$SRC/$l.plist" ]] || { echo "missing template $SRC/$l.plist" >&2; exit 1; }
  sed -e "s|@NOTETAKER_HOME@|$NOTETAKER_HOME|g" -e "s|@NOTETAKER_USER@|$NOTETAKER_USER|g" -e "s|@NOTETAKER_GROUP@|$NOTETAKER_GROUP|g" \
      -e "s|@NOTETAKER_USER_HOME@|$NOTETAKER_USER_HOME|g" -e "s|@NOTETAKER_WORKDIR@|$NOTETAKER_WORKDIR|g" \
      -e "s|@NOTETAKER_LAUNCHD_LOGS@|$NOTETAKER_LAUNCHD_LOGS|g" "$SRC/$l.plist" > "$GEN/$l.plist"
  if grep -q '@NOTETAKER_' "$GEN/$l.plist"; then echo "unfilled placeholder in $l.plist" >&2; exit 1; fi
  if command -v plutil >/dev/null 2>&1; then plutil -lint "$GEN/$l.plist"; fi
done
echo "NOTETAKER_HOME=$NOTETAKER_HOME NOTETAKER_USER=$NOTETAKER_USER NOTETAKER_GROUP=$NOTETAKER_GROUP HOME=$NOTETAKER_USER_HOME"
if [[ $DRY -eq 1 ]]; then
  for l in "${LABELS[@]}"; do
    echo "+ launchctl bootout system/$l (if loaded); install -o root -g wheel -m 644 $GEN/$l.plist $DST/$l.plist"
    echo "+ launchctl enable system/$l; launchctl bootstrap system $DST/$l.plist"
  done
  exit 0
fi
mkdir -p "$NOTETAKER_HOME/var/logs"
install -d -o "$NOTETAKER_USER" -g "$NOTETAKER_GROUP" "$NOTETAKER_LAUNCHD_LOGS"
for l in "${LABELS[@]}"; do
  if launchctl print "system/$l" >/dev/null 2>&1; then
    launchctl bootout "system/$l" || true
    sleep 2
  fi
  install -o root -g wheel -m 644 "$GEN/$l.plist" "$DST/$l.plist"
  launchctl enable "system/$l"
  launchctl bootstrap system "$DST/$l.plist"
  echo "bootstrapped $l"
done
sleep 5
for l in "${LABELS[@]}"; do
  printf '%-26s ' "$l"; launchctl print "system/$l" | awk '/^\tstate =/{s=$3} /^\tpid =/{p=$3} END{print "state=" s, "pid=" p}'
done
echo "Logs: $NOTETAKER_HOME/var/logs (start.log, server-YYYYMMDD.log, mac-stt.log, vexa-compose.log); *.launchd.log in $NOTETAKER_LAUNCHD_LOGS"
case "$NOTETAKER_HOME" in
  /Volumes/*) echo "External drive: the daemons only start once their programs have Full Disk Access (./setup.sh permissions)." ;;
esac
echo "Check: notetaker status   (the VM takes a minute; Vexa and the server wait for its Docker socket)"
