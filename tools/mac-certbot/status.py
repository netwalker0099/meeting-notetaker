"""Write var/certbot/status.json for the server's setup panel (tools/mac-certbot/lib.sh write_status).

{ "ran_at": ISO-8601 UTC, "ok": bool, "output_tail": last lines of certbot's output, "next_expiry": ISO or null }
Runs with the certbot venv's python, so `cryptography` (a certbot dependency) reads the certificate.
"""
import argparse
import datetime as dt
import json
import os
import re
import tempfile

ap = argparse.ArgumentParser()
ap.add_argument("--ok", required=True, choices=["true", "false"])
ap.add_argument("--tail-file", default="")
ap.add_argument("--cert", default="")
ap.add_argument("--out", required=True)
a = ap.parse_args()

tail = ""
if a.tail_file and os.path.isfile(a.tail_file):
    with open(a.tail_file, encoding="utf-8", errors="replace") as f:
        lines = [l.rstrip() for l in f.read().splitlines() if l.strip()]
    tail = "\n".join(lines[-20:])
    # Belt and braces: certbot does not print the token, but never let anything token-like through.
    tail = re.sub(r"(dns_cloudflare_api_token\s*=\s*)\S+", r"\1<redacted>", tail)

expiry = None
if a.cert and os.path.isfile(a.cert):
    try:
        from cryptography import x509

        with open(a.cert, "rb") as f:
            c = x509.load_pem_x509_certificate(f.read())
        na = getattr(c, "not_valid_after_utc", None) or c.not_valid_after.replace(tzinfo=dt.timezone.utc)
        expiry = na.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except Exception as e:  # report, do not fail the run
        tail = (tail + "\n" if tail else "") + f"status.py: could not read {a.cert}: {e}"

doc = {
    "ran_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "ok": a.ok == "true",
    "output_tail": tail,
    "next_expiry": expiry,
}
d = os.path.dirname(os.path.abspath(a.out))
fd, tmp = tempfile.mkstemp(dir=d, prefix=".status.", suffix=".json")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(doc, f, indent=2)
    f.write("\n")
os.chmod(tmp, 0o644)
os.replace(tmp, a.out)
