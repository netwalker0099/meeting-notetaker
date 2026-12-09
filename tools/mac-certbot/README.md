# Let's Encrypt certificate on the Mac (certbot, DNS-01 via Cloudflare)

Sign-in needs https on a host name. This folder gets a publicly trusted certificate for your
notetaker host name (`notetaker.example.com` below) from Let's Encrypt and keeps it renewed, on the
Mac, without sudo for the certificate itself and without any inbound port: the DNS-01 challenge
proves control of the name by writing a TXT record through the Cloudflare API (the public zone must
live on Cloudflare). The name itself only has to resolve inside your network (split-horizon DNS); no
public A record is needed.

Paths are the `~/notetaker` layout (`tools/mac/README.md`); `lib.sh` takes them from
`tools/mac/notetaker-paths.sh`. Below, `$APP` is `~/notetaker/app`.

| File | Purpose |
|---|---|
| `install.sh` | Creates `~/notetaker/venv/certbot` (uv, else `python3.12 -m venv`), installs `certbot` + `certbot-dns-cloudflare`, creates `var/certbot/{config,work,logs}`. Idempotent; `--dry-run` prints the actions |
| `cloudflare.ini.example` | Template for `~/notetaker/etc/cloudflare.ini` (the API token; mode 600, never in the repo) |
| `certbot.env.example` | Template for `~/notetaker/etc/certbot.env` (`CERTBOT_DOMAIN`, `CERTBOT_EMAIL`) |
| `issue.sh` | First issuance (`CERTBOT_STAGING=1` for the staging CA); `--check` validates settings only |
| `renew.sh` | `certbot renew` + `var/certbot/status.json`; what the LaunchDaemon runs; `--check` validates only |
| `deploy-hook.sh` | After each issuance/renewal: records the new expiry in `status.json`. Does not restart the server |
| `../mac/launchd/com.meeting-notetaker.certbot-renew.plist` | LaunchDaemon template (runs as the service account) calling `renew.sh` at 03:17 and 15:17; installed by `install-daemons.sh` once `etc/cloudflare.ini` exists |
| `lib.sh`, `status.py` | Shared paths and checks; the `status.json` writer (runs in the venv) |

The scripts refuse to run when `etc/cloudflare.ini` is missing, has no token line, or is
group/world accessible. They never print the token.

## The flow, in order

All commands run on the Mac as the service account (ssh is fine) unless marked **sudo**. The scripts
are run with `bash` so they work whether or not the copy on the Mac kept the executable bit.

1. **Cloudflare API token.** Cloudflare dashboard → My Profile → API Tokens → Create Token →
   template *Edit zone DNS*. Permissions **Zone / DNS / Edit**; Zone Resources **Include / Specific
   zone / your zone**. Nothing else. Copy the token, then on the Mac:

   ```sh
   cp ~/notetaker/app/tools/mac-certbot/cloudflare.ini.example ~/notetaker/etc/cloudflare.ini
   chmod 600 ~/notetaker/etc/cloudflare.ini
   nano ~/notetaker/etc/cloudflare.ini   # replace the <...> placeholder with the token
   ```

2. **Internal DNS.** In your internal DNS zone: A record `notetaker.example.com` → the Mac's LAN
   address. Check from a workstation: `nslookup notetaker.example.com`.

3. **Install certbot** (no sudo):

   ```sh
   bash ~/notetaker/app/tools/mac-certbot/install.sh
   cp ~/notetaker/app/tools/mac-certbot/certbot.env.example ~/notetaker/etc/certbot.env
   nano ~/notetaker/etc/certbot.env     # CERTBOT_DOMAIN, CERTBOT_EMAIL=<a mailbox that is read>
   ```

4. **Issue, staging first.** The staging run proves the token, the zone and the propagation delay
   without touching Let's Encrypt's production rate limits; the second run replaces it with the real
   certificate.

   ```sh
   bash ~/notetaker/app/tools/mac-certbot/issue.sh --check
   CERTBOT_STAGING=1 bash ~/notetaker/app/tools/mac-certbot/issue.sh
   bash ~/notetaker/app/tools/mac-certbot/issue.sh
   ```

   If the staging run fails with "Incorrect TXT record", raise
   `--dns-cloudflare-propagation-seconds` in `issue.sh` (30 by default) and retry.

5. **Point the server at it.** In `~/notetaker/app/web/server/.env` (`issue.sh` prints these):

   ```sh
   TLS_CERT=/Users/<account>/notetaker/var/certbot/config/live/notetaker.example.com/fullchain.pem
   TLS_KEY=/Users/<account>/notetaker/var/certbot/config/live/notetaker.example.com/privkey.pem
   PUBLIC_URL=https://notetaker.example.com:8790
   ```

   Empty `TLS_PFX` / `TLS_PASSPHRASE` if they were set (`TLS_PFX` wins otherwise). Always use the
   `live/` paths: they are symlinks that each renewal re-points into `archive/`.

6. **Restart the server once:** `notetaker restart server` (launchd's KeepAlive starts it again within
   about 10 s). From then on the server checks the two files every
   `TLS_RELOAD_POLL_SEC` (default 60) and swaps in a renewed certificate by itself
   (`web/server/src/tls.ts`, `watchTls`): it resolves the symlinks on each poll, and only installs a
   pair that is not expired and whose key matches; a bad pair is logged and the old one kept.

7. **Renewal job.** The LaunchDaemon template is `tools/mac/launchd/com.meeting-notetaker.certbot-renew.plist`
   (in `~/notetaker/launchd` on the Mac). `install-daemons.sh` installs it with the other daemons as
   soon as `~/notetaker/etc/cloudflare.ini` exists; this is the only step that needs **sudo**:

   ```sh
   sudo ~/notetaker/launchd/install-daemons.sh
   ```

   (that re-bootstraps every daemon, which restarts Colima, Vexa and the server).

   Test it now instead of waiting for 03:17 / 15:17:

   ```sh
   sudo launchctl kickstart -k system/com.meeting-notetaker.certbot-renew
   notetaker logs certbot
   ```

   certbot only renews within 30 days of expiry (Let's Encrypt certificates last 90 days); the other
   runs just refresh `status.json`. A scheduled run may sleep a few random minutes first (certbot's
   own load spreading); by hand, `renew.sh --no-random-sleep-on-renew` skips that and
   `renew.sh --dry-run` exercises a full renewal against staging without saving anything.

8. **Check.**
   - `cat ~/notetaker/var/certbot/status.json` → `ran_at`, `ok`, `next_expiry`, `output_tail`.
   - From a workstation:
     `openssl s_client -connect notetaker.example.com:8790 -servername notetaker.example.com </dev/null | openssl x509 -noout -subject -issuer -enddate`
     (issuer should be Let's Encrypt, not "(STAGING)").
   - Admin → Setup, step **HTTPS certificate**: "certbot (Let's Encrypt), renewal last ran …, ok,
     expires in N days". It turns to *needed* when the last run failed or is more than 3 days old,
     when the certificate is under 30 days from expiry, or when its names do not cover the
     `PUBLIC_URL` host. The server reads `CERTBOT_STATUS_FILE` (default `$NOTETAKER_VAR/certbot/status.json`,
     i.e. `~/notetaker/var/certbot/status.json`).
   - After a renewal the server log has one line `TLS certificate reloaded` with the new expiry.

## Switching to a .pfx from an internal CA instead

1. In `web/server/.env`: empty `TLS_CERT` and `TLS_KEY`, set `TLS_PFX=/Users/<account>/notetaker/etc/certs/notetaker.pfx`
   and `TLS_PASSPHRASE`, and keep `PUBLIC_URL` on a name the .pfx covers.
2. Restart the server once (`notetaker restart server`). A .pfx is read at start
   only: it is not hot-reloaded.
3. Stop the renewal job: `sudo launchctl bootout system/com.meeting-notetaker.certbot-renew` and
   `sudo rm /Library/LaunchDaemons/com.meeting-notetaker.certbot-renew.plist`, and move
   `~/notetaker/etc/cloudflare.ini` away so `install-daemons.sh` does not install it again. Optionally
   delete `~/notetaker/var/certbot/status.json` so the setup panel stops reporting certbot, and revoke
   the Cloudflare token in the dashboard.

`var/certbot` and `venv/certbot` can stay; nothing else on the Mac depends on them.
