# Meeting Notetaker web app

Overview of the whole system (architecture, GPU transcription, running it): [../README.md](../README.md).

The web interface: send a bot to a meeting, see who is in which
meeting, and read the transcript live with speaker names. Two packages:

| Package | What it is | Port |
|---|---|---|
| `server/` | Fastify gateway. Holds the Vexa API key, proxies the capture API, and runs one transcript poller per watched meeting that pushes diffs to every browser tab over WebSocket. The only code that knows Vexa's URL shapes is `server/src/vexa.ts` (the `CaptureProvider` seam). | 8790 |
| `client/` | Vite + React. Meetings list, send-bot form, live transcript view with speaker colors, draft-then-confirmed segments, auto-follow, and the notes panel. | 5173 (dev) |

## Run it

Prerequisites: Node 22+, the Vexa stack up (`../TRIAL-VEXA.md` §7), and a Vexa API key either in
`VEXA_API_KEY` or at `../.vexa-api-key`.

```bash
cd web/server && npm install && npm run dev
```

```bash
cd web/client && npm install && npm run dev
```

Open `http://localhost:5173`. In dev, Vite proxies `/api` and `/ws` to the server, so the browser
never sees the Vexa key.

### Production on the Mac (deploy and restart)

Production runs on the Mac under launchd from `~/notetaker` (layout, daemons and the `notetaker`
command: [`tools/mac/README.md`](../tools/mac/README.md)). `~/notetaker/app` is a clone of this
repository: after `git pull`, run `npm ci` where a `package-lock.json` changed, `npm run build` in
`client/`, and `notetaker restart server`. To push a build from another machine instead:

```sh
git archive --format=tar HEAD > /tmp/notetaker.tar && tar -rf /tmp/notetaker.tar web/client/dist
ssh you@your-mac notetaker deploy --commit $(git rev-parse --short HEAD) < /tmp/notetaker.tar
```

`notetaker deploy` unpacks into `~/notetaker/app` (leaving `.env`, `data/` and `node_modules` alone),
swaps `web/client/dist` in two renames (the previous one stays in `dist.old`), writes
`.archive-commit`, refreshes `~/notetaker/bin` from `tools/mac` and restarts the server. Restart
by hand with `notetaker restart server`; `notetaker status` and `notetaker logs server -f` show the rest.

## Look and feel

The client uses a dark palette by default (charcoal page, `#242321` panels with 22px
corners, red accent, green for good, amber for warnings), Inter with tight tracking and IBM Plex
Mono for numbers, pill inputs and buttons, segment tabs, eyebrow section labels, and a translucent
52px nav. A light palette (navy ink, teal accent) sits behind `data-theme="light"`; the
Light/Dark button in the nav switches it and remembers the choice in the browser. All of it is
plain CSS in `client/src/styles.css` (no Tailwind), keyed to a small set of token names.

The nav carries three tabs: **Meetings** (send-bot form, live and earlier meetings, the transcript
with the notes panel), **Resources** (the running per-meeting resource tab, full width) and
**Costs** (today's spend against the cap, the expected-cost table, cost per meeting). Status chips
on the right show the notes engine, today's spend and whether the
server is reachable. The server serves `client/dist` with wildcard static routing, so a client
rebuild (`npm run build` in `client/`) is picked up without a server restart.

## How the live feed works

1. The browser opens `ws://.../ws/transcripts/{platform}/{native_meeting_id}?m={vexa id}`.
   Platform plus native id names a *series*: a recurring Teams meeting keeps the same native id
   every week, so Vexa's row id (`m`) picks the one call. Every `/api/...` route takes the same
   `?m=`; without it the newest call of the series is meant. Notes, costs, titles and resource records are all keyed by platform, native id and row id (`server/src/ref.ts`),
   and files written before that (series-keyed) are moved onto the newest call at startup.
2. The server starts (or joins) a `TranscriptFeed` for that meeting: it calls Vexa's
   `GET /transcripts/...` every 2 s, keeps segments by `segment_id`, and pushes a `snapshot` on
   first contact then `update` messages with only the changed segments. Vexa marks a segment
   `completed: false` while it is still a draft and may rewrite its text or speaker; the client
   upserts by id, so corrections replace the draft in place.
3. The poll rate follows who is looking (`server/src/feed-policy.ts`): every `TRANSCRIPT_POLL_MS`
   (2 s) while a tab watches a live call, every `TRANSCRIPT_IDLE_POLL_MS` (10 s) while only the
   meeting watcher holds the feed (rolling notes and end detection need no more). Once the meeting
   reaches a terminal status the poll slows to 20 s until the final notes and meeting-end hooks are
   done, then stops even with tabs open (the transcript no longer changes); when the last tab
   closes, the feed is dropped. A Vexa 404 (meeting purged) ends the feed at once, without hooks.
   Other errors are reported to tabs once per change of state; after `TRANSCRIPT_MAX_FAILURES` (30)
   in a row the feed polls at the idle rate, and after `TRANSCRIPT_FAIL_STOP_MS` (10 min) of
   continuous failure it stops and is released.

Swapping the poll for Vexa's `/ws` (or another capture provider entirely) touches `TranscriptFeed`
and `vexa.ts` only.

**Text pacing** (`client/src/useReveal.ts`). Vexa transcribes in roughly 10-second chunks, so
without help the words of a chunk land on screen as one block every 10 s. The hook puts every newly
arrived word (across all segments of a poll, in order) into one queue and drains it linearly at a
rate recomputed on each arrival so the current backlog takes the full 10 s; if the next chunk comes
early the rate steps up and the flow continues with no cliff. A floor of one word per 0.8 s keeps a
one-word chunk from taking 10 s. Each word mounts as its own span and fades up over 420 ms (`.w` in
`styles.css`; off under `prefers-reduced-motion`). History that comes with the first snapshot and
finished meetings render at once. A turn whose words are still queued is not drawn until its first
word lands.

**Reading order.** A live meeting shows newest-first: the current turn stays at the top of the
page and earlier talk is pushed down, so nothing has to be chased while it transcribes. A turn that
arrives live slides in at the top (`.turn.fresh`). Scrolling down to read older text works because
the browser's scroll anchoring keeps that text still while new words push in above; a "Back to the
top" button returns to live. Finished meetings open oldest-first, and the "Newest first" /
"Oldest first" button in the header switches either way. The HTML export is always chronological.

## When the bot leaves

Vexa's bot decides that everyone has left from the audio it receives, not from the participant
list: after a window with no remote audio it hangs up and the meeting completes as `left_alone`,
which triggers the final notes and the hooks. Vexa's default window is 10 minutes. The server sends
`automatic_leave.max_time_left_alone` with every bot from `BOT_LEFT_ALONE_SEC` (default 180 s; 0
keeps Vexa's default). It is a silence window, so a room that stays muted longer than that loses its
bot and would need it sent again; three minutes suits office meetings, one minute misfires.

## Pasting links

`server/src/vexa.ts` recognises:

- Google Meet `https://meet.google.com/abc-defg-hij`
- Teams `https://teams.microsoft.com/meet/<numeric id>?p=<passcode>` (sent as id + passcode, the
  documented shape) and `meetup-join` links (sent as `meeting_url`)
- Zoom links on `zoom.us`, `zoom.com`, `zoomgov.com` (sent as `meeting_url`; the meeting number
  in `/j/<n>` and web-client links is read only for the duplicate check below)

## Sending a bot to a meeting that already has one

Everyone shares one Vexa API key, and Vexa refuses a second bot for a meeting whose first bot is
still live (409). So `sendBot` in `server/src/index.ts` (used by the send form and the calendar)
first lists meetings fresh from Vexa (not the 5 s cache) and looks for one with the same platform
and meeting id (`meetingKeyOf` in `server/src/duplicate.ts`: Teams numeric id, Meet code, Zoom
number; for links without a readable id, the same join URL) in a live status, `stopping` included.
If there is one, no bot is sent: the person asking is added to that meeting's `viewers` (not the
owner; `sent_by`, owner and client stay as they were) and `POST /api/bots` answers **200** with the
meeting plus `existing: true` and `first_sender` (`{ name, email }` from `sent_by`, or null). A fresh
bot is still **201** with `existing: false`. If Vexa answers 409 anyway (two sends racing), the list
is read again and the same path is taken; if even that finds nothing, the answer is **409**
`{ "error": "A bot is already in this meeting" }`. The client opens the meeting and shows "A bot
from <name> is already in this meeting. You've been added as a viewer." ("The calendar already sent
a bot…" for calendar sends). When the calendar finds a bot someone sent by hand, it records the
occurrence as `sent` with that meeting, `joined_existing: true` and the note "joined the bot
already in the meeting", adds the organiser as a viewer, and leaves the meeting's title and owner
alone.

## Notes engine

`server/src/notes.ts`. Turned on by setting `ANTHROPIC_API_KEY` in `server/.env` (copy
`.env.example`). Without it the server runs transcripts only and the panel says so.

- **Rolling pass** every `NOTES_ROLLING_MINUTES` (default 3) while a meeting is `active` and at
  least 40 new words have arrived: `claude-haiku-5-5`, effort low, returns the complete updated
  action-item list. The transcript goes in as one text block per 3-minute window with a cache
  breakpoint on the previous window, so each call pays mostly for the new window.
- **Final pass** when the meeting reaches a terminal status: `claude-opus-5-5`, effort high,
  structured output (summary, decisions, action items with owner / due / client hint /
  confidence).
- The server's meeting watcher pins a feed for every live meeting, so notes are produced even when
  no browser is open. Results are saved under `server/data/notes/` and pushed to the panel over
  the same WebSocket as the transcript. `POST /api/notes/:platform/:id/final` regenerates on
  demand; the panel's "Generate notes" button calls it for finished meetings.
- Refusals: a `stop_reason` of `refusal` yields no notes and is logged rather than retried on a
  different model. Meeting transcripts should not trip the safety classifiers; revisit if it happens.
- **Daily spend cap** (`server/src/spend.ts`): every call's cost is computed from its usage block and
  the per-model prices and written to `server/data/spend.json`. Before each call the engine checks
  today's total plus a size-based estimate against `NOTES_DAILY_BUDGET_USD` (default 5). Over the
  cap, rolling passes back off for an hour and final passes are skipped with an error pushed to the
  panel; it resets at local midnight. This is a soft cap inside this server: also set a hard limit
  on the key in the Anthropic Console. Measured cost so far: about $0.02 per final pass on a
  five-minute meeting; a one-hour meeting should land near $0.15 to $0.25 including rolling passes.

## Cost per meeting

Every Claude call is charged to its meeting as well as to the day ledger: `server/data/costs.json`
holds, per meeting, each call's time, kind (rolling or final), model, tokens in / out / cached /
cache-written, and dollars, plus running totals. `GET /api/costs/:platform/:id` returns one
meeting, `GET /api/costs` returns the day ledger and every meeting. The panel's "Claude cost"
section shows the total and a per-call table, the meetings list shows the dollar total beside the
status, and the HTML export carries a one-line cost note under the notes.

**Expected cost tile** (sidebar, `client/src/CostOutlook.tsx`, data from `GET /api/costs/estimate`):
`server/src/estimate.ts` replays the engine's call pattern for 15, 30, 45 and 60-minute meetings
against the price table: one rolling Haiku call every 3 minutes with earlier windows served from
cache, then one Opus final pass over the whole transcript. The assumptions (170 transcript tokens a
minute, a 2.1k-token fixed prompt, output sizes) are calibrated on the first measured passes and
live in that file. The tile also shows the measured dollars per minute across finished meetings
that had charged calls, so drift between estimate and reality is visible.

## Export and rename

- `GET /api/export/:platform/:id` returns a self-contained HTML file (notes first, then the
  transcript merged into speaker turns) with a download filename built from the title and date.
  The Export button in the live header links to it.
- `PATCH /api/meetings/:platform/:id` with `{ "title": "..." }` stores a title server-side in
  `server/data/meta.json`, independent of the capture provider. Click the heading in the live view to
  rename; Enter saves, Escape cancels, empty clears. Open tabs get the new title over the WebSocket.

## Speaker analytics

`GET /api/meetings/:platform/:id/speakers?m=<vexa id>` returns `{ speakers[], totals, commitments[] }`
for a finished or live call (404 without a transcript). The maths is pure and unit-tested in
`server/src/speakers.ts` (`npm test` in `server/`); finished calls are cached, live calls are
recomputed at most every 10 s. The notes panel shows a Speakers card for finished meetings (share
bar, talk minutes, turns, interruptions per person, a totals line, then commitments by person); the
live header shows compact share bars under the legend, refreshed every 30 s. The HTML export carries
the same "Speakers" table and "Commitments by person" after the notes.

How the numbers are made, and their limits:

- **Speaker attribution is whatever the Teams captions said.** Names, timings and turn boundaries
  come from caption segments, which lag, overlap (about a third of segments start before the
  previous speaker's ends) and are sometimes unattributed. Treat every number as indicative.
- Missing, blank or "unknown" speakers form one `Unknown` row; it gets a share but is left out of
  interruptions and balance. Duplicate captions (same id, or same speaker and text within 1 s) count
  once; segments are sorted by start time.
- **Talk time** is the union of a person's caption intervals; **share** is that over the sum of
  everyone's talk time, so shares add to 100%. **Silence** is the part of the transcript span (first
  caption to last) in which nobody was captioned; crosstalk shows as `overlap_sec`.
- A **turn** is consecutive captions by one person with gaps up to 8 s (as in the export); the
  **longest monologue** is the longest turn.
- An **interruption** is counted when B starts while A's turn is still running or within 0.5 s of
  its end, A had already been talking at least 5 s, B says at least 3 words (so "yeah" does not
  count), and A speaks again within 30 s (A was not finished). Caption lag means quick exchanges are
  undercounted and an eager hand-over can be counted.
- **Balance** is the normalised entropy of named speakers' shares (1 = perfectly even): "dominated"
  when one person has 60% or more, "even" at 0.85 or above, otherwise "uneven".
- **Commitments** group the notes' action items by owner, matched to speaker names ignoring case and
  accents: exact name, then name parts ("Jane", "Doe", "J. Doe", "Doe, Jane"), then initials ("JD").
  A match must be unique, so a first name shared by two speakers stays unmatched. "A and B" goes under
  both. Items without an owner, or whose owner was not a speaker, are grouped under "Unassigned / not
  a speaker".

## Resources per meeting

`server/src/resources.ts`. While a meeting is live the server samples, every `RESOURCE_SAMPLE_MS`
(15 s): the GPU (`nvidia-smi`: utilisation, memory, power; `ioreg` on a Mac, see below), the bot
container and the transcription worker (`docker stats`: CPU, memory, network in/out), and the STT
log (transcription requests completed, GPU seconds, audio seconds since the previous sample: the
worker container's `docker logs`, or the file `RESOURCE_STT_LOG` names). One shared sampler takes
those box-wide readings once per tick however many meetings are live, and tails the STT log
incrementally (only the bytes added since the last tick; parsed lines stay in memory for six hours).
A meeting's record is written at most every `RESOURCE_SAVE_MS` (60 s) and on stop, and the
`/api/resources` config capture is reused for `RESOURCE_CONFIG_TTL_MS` (60 s). At the end it writes a summary:
GPU share of one card (STT seconds per wall second), requests a minute, audio reprocess factor
(audio sent per second of speech), bot CPU and memory, bandwidth in and out. Records live under
`server/data/resources/`.

Each record starts with a configuration snapshot read from the running containers, not from files:
STT image, model, compute type, beam size, best-of, admission limit; bot image, Teams window
cadence, reconfirm setting, language; notes models; GPU and host. Its one-line `tag`
(`beam5/best5 · win 4s/3s · en · mac1`) is what the sidebar "Resource tab" shows beside each
meeting, so two runs with different settings compare on equal terms. The panel's "Resources"
section shows the latest sample while live and the summary afterwards.

**What is attributed to what.** The bot, the STT worker and the "Docker total" (every running
container summed) come from `docker stats` and are container-scoped: someone working on the same
machine does not leak into them. The GPU has no per-process accounting on a Windows CUDA host (WDDM
driver, WSL2 containers: `nvidia-smi` shows no per-process memory and `pmon` is unsupported), so
the card's utilisation, power and memory are recorded as whole-GPU context only and labelled
"desktop included". The attributable GPU figure is the worker's own log: seconds the model spent on
requests, per wall second, shown as "GPU, this meeting". A second, assumption-based figure sits
beside it: whole-card utilisation and power minus a desktop baseline
(`RESOURCE_GPU_DESKTOP_BASELINE_PCT`, default 10 percent; `RESOURCE_GPU_DESKTOP_BASELINE_W`,
default 25 W, the measured idle draw), floored at zero, shown as "GPU util, stack". The baseline in
force is stored in each record's config, so a later change to it does not silently skew comparisons.
The comparison tab shows both as "log/util". Worker-log counters are box-wide; each
sample records how many meetings were live, and the summary divides by that average. `GET /api/resources` returns the current configuration and every summary;
`GET /api/resources/:platform/:id` one record with its samples.
`tools/resource-selftest.ts` exercises the sampler without a meeting.

**Finding the bot container.** Vexa's meetings list reports `bot_container_id` as the compose
service name (`mtg-9-ee44ce5e`), but the runtime creates the container under its project prefix
(`vexa-mtg-9-ee44ce5e`), which is the name `docker stats` prints, so an exact match never hit
and the bot columns stayed empty on every host. `findBotStats` tries the id as given, then any
stats row whose name ends in `-<id>` (or a row whose container id starts with it), and, when
Vexa gave no id at all, the `mtg-<vexa id>-<hash>` name pattern. The resolved name is written back
to the record's `config.bot.container`. The monitor starts once the meeting is past "requested",
not only once Vexa has named the container.

### On the Mac (native Parakeet STT, Apple GPU)

There the transcription is not a container but the shim in `tools/mac-stt/shim`, which writes the
same worker lines (plus `Audio: Ys, Engine: X`) to a file, and there is no `nvidia-smi`. Three
settings in `server/.env`:

| Setting | Mac value | Effect |
|---|---|---|
| `RESOURCE_STT_LOG` | `~/notetaker/var/logs/mac-stt.log` | Read STT work from this file instead of `docker logs`; `Audio:` is the submitted seconds (more exact than `Duration`). Timestamps are the host's local time (Python logging's default) unless `RESOURCE_STT_LOG_TZ=utc` |
| `RESOURCE_STT_ENGINE` | `parakeet-mlx` | Engine named in the record (`config.stt.engine`) and its tag. Without it the shim's env file is read (`RESOURCE_STT_ENV`, default `$NOTETAKER_ETC/mac-stt.env`, i.e. `~/notetaker/etc/mac-stt.env`: `STT_ENGINE`, `STT_MODEL`, `PARAKEET_DTYPE`, `MAX_ACTIVE_REQUESTS`), then the log's latest "starting up" line |
| `RESOURCE_STT_MODEL` | `parakeet-tdt-0.6b-v2` | Model named in the record (`config.stt.model_size`); same fallbacks |

With `RESOURCE_STT_LOG` set the record's tag reads `parakeet-mlx/parakeet-tdt-0.6b-v2 · win 4s/3s
· en · mac1` instead of `beam5/best5 …`, `stt.device` is `mlx`, and the "STT worker" container
column is empty (there is no container). The GPU comes from `ioreg -r -c IOAccelerator -d 1`, which
needs no root: `Device Utilization %` as `gpu_util_pct` and "In use system memory" as
`gpu_mem_mb`; power is not readable without root (`powermetrics`), so `gpu_power_w` stays null.
`config.gpu.name` is the chip (`sysctl -n machdep.cpu.brand_string`, "Apple M3 Ultra") and
`config.gpu.source` says where the card columns came from: `nvidia-smi`, `ioreg`, or null on a
host with neither, where the columns stay empty and the panel says "no GPU sampler". The desktop
baseline is still subtracted from the ioreg utilisation.

### Backfilling a call the monitor missed

`npx tsx tools/resource-backfill.ts <platform> <native id> <vexa id>` (from `server/`) rebuilds a
record for a finished call from the STT log alone (`docker logs` of the worker, or `RESOURCE_STT_LOG`):
requests, GPU seconds and audio seconds
over the call window, so GPU share and the reprocess factor are real; container CPU, memory,
network and card utilisation stay empty, and the record says so in the panel. Settings are captured
from the containers as they are now, so run it only while the stack is still configured as it was
during the call. It refuses to overwrite a live record unless `--force` is given.

## Sign-in

Microsoft Entra ID sign-in (OpenID Connect, authorization code with PKCE, `openid-client`),
restricted to the your organisation tenant, the `example.com` mail domain and optionally one security
group. Code: `server/src/auth.ts` (routes, the request hook, `req.user`), `server/src/session.ts`
(signed cookies), `server/src/entra.ts` (the app registration), `server/src/tls.ts`,
`client/src/Auth.tsx` (the gate, the sign-in screen, the nav slot).

**Off by default.** With `AUTH_CLIENT_ID` empty the server behaves exactly as before: every route
is open, `/api/me` describes a synthetic admin (`"Single-user mode"`, `auth_enabled: false`),
`/api/health` says `auth: { enabled: false }`, and the nav shows a red "No sign-in" chip. With it set, the other `AUTH_*` values and `PUBLIC_URL` must be present or
the server refuses to start.

**When on:**

- Every `/api/*` route (the export included) answers 401 `{ "error": "sign in required" }` without
  a session, and a `/ws/*` upgrade is refused with 401 (403 when the `Origin` is another site).
  `/api/health` and the static client stay public so the browser can draw the sign-in screen.
- `GET /auth/login` sends the browser to Entra with PKCE (S256), `state`, `nonce` and
  `prompt=select_account` (office machines are shared). `GET /auth/callback` checks state, PKCE,
  the ID token (signature, issuer pinned to the tenant, audience, nonce), then the account:
  `preferred_username` (or `email`) must end in `@AUTH_ALLOWED_DOMAIN`, and when
  `AUTH_ALLOWED_GROUP` is set the `groups` claim must contain that object id. Failures return to
  `/?signin_error=<reason>` and the sign-in screen says what went wrong.
- The session is one cookie, `notetaker_session`: `{ sub, name, email, roles, exp }` signed with HMAC-SHA256
  (`AUTH_SESSION_SECRET`), httpOnly, SameSite=Lax, Secure under https, 12 hours. No server-side
  store: a restart signs nobody out; changing the secret signs everyone out. `POST /auth/logout`
  clears it (it does not sign the person out of Microsoft). `GET /api/me` returns the person with
  their roles (see "Users, roles and visibility") or 401. `roles` are the Entra app roles in the
  ID token at sign-in.
- The client calls `/api/me` on load; on 401 it shows the sign-in screen. Any later 401 from the
  API, or the transcript socket closing, makes it check again and return to the sign-in screen
  when the session has gone. The nav shows the person's name and "Sign out".
- Sending the bot records `sent_by: { name, email }` and `owner` for that call; the meetings list
  returns them and the row reads "… · sent by Name".
- Someone who opens the app by IP address or another name is sent to the `PUBLIC_URL` host when
  they click sign-in (the login cookie has to live on the host the callback returns to), and stays
  on that host afterwards.

### Configuration (`server/.env`)

| Variable | Meaning |
|---|---|
| `AUTH_TENANT_ID` | Directory (tenant) id, a GUID (not `example.com`) |
| `AUTH_CLIENT_ID` | Application (client) id; setting it turns sign-in on |
| `AUTH_CLIENT_SECRET` | Client secret value; also used for app-only Graph calls |
| `PUBLIC_URL` | How people reach the server, e.g. `https://notetaker.example.com:8790` (the certbot name; the setup panel's DNS step checks it resolves to this server) |
| `AUTH_REDIRECT_URI` | Optional, default `${PUBLIC_URL}/auth/callback`; must match Entra exactly |
| `AUTH_ALLOWED_DOMAIN` | Default `example.com` |
| `AUTH_ALLOWED_GROUP` | Optional group object id (needs the groups claim, below) |
| `AUTH_SESSION_SECRET` | 32+ characters: `node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"` |
| `TLS_CERT`, `TLS_KEY` | PEM certificate (chain allowed) and key; or `TLS_PFX` (+ `TLS_PASSPHRASE`) |
| `TLS_RELOAD_POLL_SEC` | Seconds between checks of `TLS_CERT`/`TLS_KEY` for a renewed certificate (60; 0 = off) |
| `CERTBOT_STATUS_FILE` | certbot renewal status for the setup panel (default `~/notetaker/var/certbot/status.json`) |

### HTTPS

Entra accepts plain-http redirect URIs only for `localhost`, and other machines reach this server
by address, so sign-in from them needs https on a host name. With `TLS_CERT`/`TLS_KEY` (or `TLS_PFX`) set the server listens with https on
the same port and the client switches to `wss` by itself. Set `PUBLIC_URL` to that host name and
make sure the certificate covers it. Everyone who signs in must be able to reach the `PUBLIC_URL`
host: the login cookie lives there and the Entra callback returns there.

1. **Let's Encrypt with certbot (recommended).** `notetaker.example.com`, publicly trusted, renewed
   automatically, no inbound port: certbot proves the name with the DNS-01 challenge through the
   Cloudflare API (the public zone must be on Cloudflare), while your internal DNS (split-horizon)
   carries the A record for the name. Everything runs as the service account without sudo except
   loading the renewal LaunchDaemon. Paths are the `~/notetaker`
   layout ([`tools/mac/README.md`](../tools/mac/README.md)). The full procedure is in
   [`tools/mac-certbot/README.md`](../tools/mac-certbot/README.md); in short:
   1. Cloudflare API token with **Zone:DNS:Edit** on your zone only, written by hand to
      `~/notetaker/etc/cloudflare.ini` (mode 600).
   2. Internal A record `notetaker.example.com` → `192.0.2.10`.
   3. `tools/mac-certbot/install.sh` (venv `~/notetaker/venv/certbot`), `~/notetaker/etc/certbot.env` with the e-mail.
   4. `CERTBOT_STAGING=1 tools/mac-certbot/issue.sh`, then `tools/mac-certbot/issue.sh`.
   5. `web/server/.env`:
      `TLS_CERT=~/notetaker/var/certbot/config/live/notetaker.example.com/fullchain.pem`,
      `TLS_KEY=~/notetaker/var/certbot/config/live/notetaker.example.com/privkey.pem`,
      `PUBLIC_URL=https://notetaker.example.com:8790`.
   6. Restart the server once (`notetaker restart server`; launchd restarts it).
   7. LaunchDaemon `com.meeting-notetaker.certbot-renew` (twice a day; `sudo ~/notetaker/launchd/install-daemons.sh`
      installs it once `etc/cloudflare.ini` exists), tested with
      `sudo launchctl kickstart -k system/com.meeting-notetaker.certbot-renew` and `notetaker logs certbot`.
   8. Check `~/notetaker/var/certbot/status.json`, `openssl s_client`, and the setup panel's HTTPS step.

   **Hot reload.** With `TLS_CERT`/`TLS_KEY` the server polls both files every
   `TLS_RELOAD_POLL_SEC` (default 60; 0 turns it off), resolving the certbot `live/` symlinks on each
   poll. When they change it checks the new pair (not expired, key matches the certificate) and
   swaps it in with `server.setSecureContext`, logging `TLS certificate reloaded` with the new
   expiry; a bad pair (for example a poll between certbot re-pointing the two links) is logged as a
   warning and the running certificate stays. A renewal therefore needs no restart. `TLS_PFX` is
   not watched.

   **Setup panel.** When `TLS_CERT` is under a `certbot/config/live/` directory or
   `CERTBOT_STATUS_FILE` (default `~/notetaker/var/certbot/status.json`) exists, the HTTPS step adds
   "certbot (Let's Encrypt), renewal last ran …, ok/failed, expires in N days" and asks for
   attention when the last run failed or is more than 3 days old, on top of the usual checks (names
   cover the `PUBLIC_URL` host, at least 30 days left).
2. **Internal CA (alternative).** Domain-joined machines already trust it. Request a Web
   Server certificate with subject alternative names DNS `notetaker.example.com`, DNS
   `<hostname>` and IP `192.0.2.10`, exported with the private key as a .pfx. Store it on the
   Mac outside the repository, readable only by the service account (for example `~/notetaker/etc/certs/notetaker.pfx`,
   mode 600), and set `TLS_PFX` and `TLS_PASSPHRASE` in `web/server/.env` (with `TLS_CERT`/`TLS_KEY`
   empty). A .pfx is read at start only: renew it yourself before it expires and restart. This is
   also the rollback from certbot (`tools/mac-certbot/README.md`, "Rollback").
3. **mkcert (quick start, dev only).** `mkcert -install` on the Mac, then
   `mkcert -cert-file notetaker.pem -key-file notetaker-key.pem notetaker.example.com <hostname> 192.0.2.10 localhost`;
   set `TLS_CERT` and `TLS_KEY`. Every other machine must trust mkcert's root (`mkcert -CAROOT`
   shows `rootCA.pem`; import it by GPO for more than a few machines). Never share `rootCA-key.pem`.

Set `PUBLIC_URL=https://...:8790`, restart once, and open the app on that address. Plain
`http://` on the port stops answering once TLS is on, so update bookmarks.

### Entra app registration

1. Entra admin center, App registrations, New registration. Name `Meeting Notetaker`. Supported
   account types: **Accounts in this organizational directory only** (single tenant).
2. Redirect URI: platform **Web**, `https://<PUBLIC_URL host>:8790/auth/callback` (exactly what
   `PUBLIC_URL` gives). For development add `http://localhost:5173/auth/callback` (Vite) or
   `http://localhost:8790/auth/callback`.
3. Authentication: under Implicit grant and hybrid flows tick **ID tokens**. Leave access tokens
   off; the code flow does not need it, and public client flows stay disabled.
4. Certificates & secrets: New client secret; copy the **Value** (not the Secret ID) into
   `AUTH_CLIENT_SECRET`. Note the expiry date; sign-in and Graph stop when it lapses.
5. API permissions: Microsoft Graph, **Delegated**: `openid`, `profile`, `email`, `User.Read`
   (Grant admin consent so nobody sees a consent prompt).
   The other features use **Application** permissions from the same registration, each with
   admin consent; add them now if convenient: `Calendars.Read` (calendar-driven joins),
   `Mail.Send` (the end-of-call mail) and `User.Read.All` (the hourly org chart sync behind
   `USERS_SYNC_FROM_ENTRA`, see [`docs/entra-setup.md`](../docs/entra-setup.md) §4). `Mail.Send`
   and `Calendars.Read` app-only reach every mailbox, so scope each with an Exchange application
   access policy (`New-ApplicationAccessPolicy`) to the mailboxes it should use; the Calendar and
   Mail sections below have the commands. `tools/graph-probe.ts` also needs `Organization.Read.All`
   (Application) to read the tenant name. The Admin → Setup panel's Graph step shows which of these
   the tenant has actually granted.
6. Optional group restriction: Token configuration, Add groups claim, **Security groups** (or
   "Groups assigned to the application" with the group assigned under Enterprise applications) for
   the ID token, then set `AUTH_ALLOWED_GROUP` to the group's object id. Users in more than 200
   groups get no `groups` claim and are refused. Alternatively set "Assignment required" on the
   Enterprise application and assign the group there; Entra then refuses everyone else itself.
7. Overview: copy the Directory (tenant) id and Application (client) id into `AUTH_TENANT_ID` and
   `AUTH_CLIENT_ID`. Restart the server (`notetaker restart server` on the Mac).
8. App roles (`Notetaker.User`, `Notetaker.Manager`, `Notetaker.Admin`) and their group
   assignments: [`docs/entra-setup.md`](../docs/entra-setup.md). Until they are assigned,
   `ADMIN_EMAILS` makes the first admin and `AUTH_DEFAULT_ROLE=user` lets everyone else in as a User.

### Microsoft Graph (app-only)

`server/src/graph.ts` exports `graphFetch(path, init?)` and `graphConfigured()`: a client
credentials token for `https://graph.microsoft.com/.default` from the same registration, cached
until five minutes before expiry, retried once on 401. The meeting-end mail (see
[Meeting-end hooks](#meeting-end-hooks)) and calendar-driven joins (below) use it. Check the setup with
`npx tsx tools/graph-probe.ts` (from `server/`): it prints the app name, tenant id and granted
application roles from the token, then the tenant display name from `GET /v1.0/organization`.
## Users, roles and visibility

Who may see which meeting. Rules in `server/src/access.ts` (pure functions, unit-tested), people
and reporting lines in `server/src/users.ts`, the HTTP side (role gate, `/api/me`, admin routes) in
`server/src/users-routes.ts`, the Admin tab in `client/src/AdminView.tsx`. Entra steps (app roles,
assignments, the Graph permission for the sync, what each failure looks like):
[`docs/entra-setup.md`](../docs/entra-setup.md).

**Sign-in off** (`AUTH_CLIENT_ID` empty): single-user, as before. Everything is visible, `/api/me`
is a synthetic admin, the Admin tab is there for setting owners and reporting lines in advance.

**Sign-in on.** Roles are Entra app roles from the ID token's `roles` claim, compared
case-insensitively, unioned with the Admin page's overrides and `ADMIN_EMAILS`; Admin implies
Manager implies User. With `MANAGER_FROM_ORG_CHART=true` (default) anyone who manages at least one
active person (any reporting line) is a Manager too, so the Entra `Notetaker.Manager` role is only
needed for someone with no reports. A person the Entra sync marked inactive has no role at all
(unless in `ADMIN_EMAILS`). With `AUTH_DEFAULT_ROLE=user` (default) anyone who gets through sign-in is at
least a User; with `none` a person without a role signs in but every API call except `/api/me`
answers 403, and the client shows a "no role" screen with what the token carried.

| Meeting owned by | User | Manager | Admin |
|---|---|---|---|
| the person | yes | yes | yes |
| someone they manage (direct report) | no | yes | yes |
| their report's report | no | yes with `MANAGER_SCOPE=tree` (default), no with `direct` | yes |
| anyone else | no | no | yes |
| nobody (`owner: null`) | no | no | yes |

- **Owner.** `meta.owner: { email, name } | null`. Set at send from the signed-in person; for a
  calendar send from the event organiser; for older meetings once at startup (calendar organiser,
  else `sent_by`, else null; with sign-in off nobody is recorded, so those stay unowned until an
  admin assigns them). Admins change it from the meeting header ("Owner: … · Change") or the Admin
  page's "Unowned meetings": `PATCH /api/meetings/:platform/:id/owner?m=` with `{ email, name? }`
  or `{ owner: null }`. In Postgres `meetings.owner_email` mirrors it (migration 003) for search.
- **Enforced centrally.** `refOf()` in `index.ts` resolves every per-meeting route (transcript,
  notes, final, export, costs, resources, rename, speakers, deliveries, owner) and the transcript WebSocket, and answers **404**
  (not 403, so existence is not leaked) for a meeting the caller may not see. Stopping a bot goes
  through it too. The lists filter the same way: `/api/meetings`, `/api/costs`, `/api/resources`,
  search (`owner_email = ANY(...)` in SQL; unowned only for admins), the calendar (an occurrence is
  visible to its organiser, their managers and admins, and so are skip and send-now).
- **Viewers.** `meta.viewers: [{ email, name }]`: people who asked for a bot in a meeting that
  already had one (see "Sending a bot to a meeting that already has one"). A viewer reads that
  meeting exactly as its owner would (list, transcript, notes, export, speakers, costs, WebSocket):
  `canSee` is owner-or-viewer. They do not manage it: any non-GET per-meeting route (stop the bot,
  rename, notes pass, delivery retry) checks
  `canManage` (owner, their managers, admins) and answers **403** to a viewer. Being a viewer is
  not being an owner, so the viewer's managers do not see the meeting through them. Search
  (Postgres `owner_email`) does not include viewed meetings yet. The Meetings list shows
  "· shared with N" on a meeting with viewers.
- **People.** Upserted on every sign-in (name, the token's roles, last seen) and by the Entra
  sync (name, job title, department, `active`). Stored memory-first in `data/users.json`, or with
  Postgres in the `users` and `user_reports` tables (migration 003; `job_title`, `department` and
  `active` from migration 005; `users.json` is imported once when they are empty).
- **Reporting lines.** Rows manager → report. An admin edits a manager's list on the Admin page
  ("Team (n)": pick known people or type addresses of people who have not signed in yet). With
  `USERS_SYNC_FROM_ENTRA=true` and Graph configured (`User.Read.All`) the server reads the whole
  tenant's org chart every hour and on "Sync now" in one paged query
  (`GET /v1.0/users?$filter=userType eq 'Member' and accountEnabled eq true&$select=…&$expand=manager(…)&$top=999`,
  with a fallback to `ConsistencyLevel: eventual` + `$count=true`, then to client-side filtering,
  if the tenant answers 400). It keeps people in `AUTH_ALLOWED_DOMAIN`, stores every manager →
  report pair as an Entra line, and marks people it no longer finds inactive (they lose their
  Entra lines and every role; admin lines stay). Admin rows always win: the sync never changes a
  manager whose list an admin saved. With `MANAGER_FROM_ORG_CHART=false` a reporting line shows
  nothing by itself; the manager also needs the Manager role (Entra or an override).
  Details: [`docs/entra-setup.md`](../docs/entra-setup.md) §4.
- **Admin page** (admins only; the routes answer 403 to anyone else): people with their token
  roles, Manager/Admin overrides (an admin cannot remove their own Admin override), why they are a
  manager ("via org chart", "app role", "override", "ADMIN_EMAILS"), manager, source, last seen
  and an "inactive" chip; the team editor; the org chart sync status (people, lines, changed, last
  sync); a collapsed read-only "Org chart" tree of the stored lines; unowned meetings with an
  assign-owner control. The nav shows the person's name and highest role; meeting rows show the
  owner's name to managers and admins when it is not themselves.

| Route | Who | |
|---|---|---|
| `GET /api/me` | anyone signed in | `{ name, email, roles, highest_role, token_roles, is_admin, is_manager, manages, auth_enabled }` |
| `GET /api/admin/users` | admins | people (with `manager_reasons`, `active`, `job_title`, `department`), reporting lines, config, sync status |
| `POST /api/admin/users` | admins | `{ email, name? }`: add someone who has not signed in |
| `PUT /api/admin/users/:email/roles` | admins | `{ role: "Notetaker.Manager" \| "Notetaker.Admin", on }` |
| `PUT /api/admin/users/:email/reports` | admins | `{ reports: [emails] }`: replaces that manager's list |
| `POST /api/admin/users/sync` | admins | run the Entra sync now (409 when not configured) |
| `GET /api/admin/meetings/unowned` | admins | meetings nobody owns |
| `GET /api/admin/setup` | admins | sign-in and Microsoft 365 setup status (`?force=1`: fresh Graph token) |
| `PATCH /api/meetings/:platform/:id/owner?m=` | admins | set or clear the owner |

| Variable | Default | |
|---|---|---|
| `AUTH_DEFAULT_ROLE` | `user` | `none` requires an app role (or override, or `ADMIN_EMAILS`) |
| `ADMIN_EMAILS` | empty | comma list of addresses that are always Admin |
| `MANAGER_SCOPE` | `tree` | `direct`: managers see direct reports only |
| `USERS_SYNC_FROM_ENTRA` | `false` | `true`: hourly whole-tenant org chart sync from Entra (Graph `User.Read.All`) |
| `USERS_SYNC_DEACTIVATE_MAX_PCT` | `20` | a sync that would deactivate more than this percent of active people (and at least 3) deactivates nobody |
| `MANAGER_FROM_ORG_CHART` | `true` | anyone with an active report is a Manager; `false`: the role or an override is required |

**Admin → Setup.** The Admin tab has a "Sign-in and Microsoft 365 setup" panel (first while
sign-in is off, last and folded once it is on) that checks this server live, in order: DNS name
for `PUBLIC_URL`, HTTPS certificate (names and expiry), Entra sign-in keys, the Graph application
permissions actually granted (from a fresh app-only token), app roles and admins, the calendar
mailbox, and the end-of-call mail. Each step has the condensed instructions from this file and
`docs/entra-setup.md` with the values to copy (the exact redirect URI, the certificate names, the
env keys with "set"/"not set", the Exchange access policy commands). It reads
`GET /api/admin/setup` (`server/src/setup-status.ts`, `setup-routes.ts`; admins only, the Graph
check cached five minutes, **Re-check** sends `?force=1`), which never returns a secret value,
only whether a key is set and its length.

Tests: `server/src/access.test.ts` (the matrix), `server/test/access-routes.test.ts` (boots the
server with fake `AUTH_*` values and signed sessions against a fake Vexa: user, manager, admin,
stranger, no role, sign-in off, calendar), `server/test/users-pg.test.ts` (scratch database: the
store, the sync rule, `owner_email`, the search filter).

## Storage (Postgres)

Opt-in. With `DATABASE_URL` unset (or empty) in `server/.env` the server keeps every store on the
JSON files under `server/data/` exactly as before and search is off. With it set, Postgres is the
store for meeting metadata, notes, the Claude call ledger, resource records, and a copy of every finished transcript.

**Database.** `db/docker-compose.yml` runs `postgres:17-alpine` as container `notetaker-db` on
`127.0.0.1:15432` (loopback only) with the data in the named volume `notetaker-pgdata`.
Credentials live in `db/.env` (git-ignored; copy `db/.env.example` and set a password), and
`DATABASE_URL` in `server/.env` uses the same user and password:
`postgres://notetaker:<password>@127.0.0.1:15432/notetaker`.

```powershell
docker compose -f web/db/docker-compose.yml --env-file web/db/.env up -d     # start (restarts with Docker)
docker compose -f web/db/docker-compose.yml --env-file web/db/.env stop      # stop, data kept
docker compose -f web/db/docker-compose.yml --env-file web/db/.env down      # remove container, volume kept
```

**Backup and restore.** A custom-format dump of the whole database (a few MB):

```powershell
# backup: dump inside the container, then copy it out (no binary data through the shell pipe)
docker exec notetaker-db sh -c 'pg_dump -U "$POSTGRES_USER" -d notetaker -Fc -f /tmp/notetaker.dump'
docker cp notetaker-db:/tmp/notetaker.dump "notetaker-$(Get-Date -Format yyyyMMdd).dump"
# restore (stop the server first)
docker cp notetaker-20261125.dump notetaker-db:/tmp/notetaker.dump
docker exec notetaker-db sh -c 'pg_restore -U "$POSTGRES_USER" -d notetaker --clean --if-exists /tmp/notetaker.dump'
```

The dump holds transcripts and notes (real conversation): keep it where the JSON data would be kept.

**What happens at startup** (`server/src/storage.ts`, `server/src/db.ts`):

1. The existing legacy-key move runs on the JSON files as before.
2. Migrations: every `server/db/migrations/NNN_*.sql` not yet in `schema_migrations` runs once, in
   order, in a transaction. Add a new numbered file for a schema change; never edit a shipped one.
3. First start only (recorded in `storage_state`): the JSON files are imported (`meta.json`,
   `notes/`, `costs.json` and `spend.json`, `resources/`) and the
   counts are logged. The import never overwrites rows already in Postgres, so it can be re-run
   safely with `npx tsx tools/json-import.ts` (from `server/`), which prints what it inserted (zeros on
   a re-run). The JSON files are left in place and are no longer written while Postgres is on; to go
   back, unset `DATABASE_URL` (anything written to Postgres since then is not copied back).
   The two stores added later (`calendar.json`, `hooks.json`) are checked on every start instead:
   each is imported while its table is still empty, so a database that was imported before they
   existed picks them up on its next start. The counts are logged as "import: calendar and hooks
   files"; a re-run inserts nothing.
4. Everything the stores need is loaded into memory. Reads are served from memory; each write
   updates memory and is queued to Postgres in order per record, retried for about 100 s, then
   logged and dropped (the next write of that record carries the whole document again). The queue is
   flushed on Ctrl+C / SIGTERM. If Postgres is unreachable at startup the server does not start
   (rather than run on stale JSON); the startup script retries it.

**Schema in brief.** `meetings` (one row per call: platform, native meeting id, Vexa id; title
and `sent_by` pulled out of the `meta` JSONB, status and times from Vexa), `transcripts`
(one row per segment with a generated `tsvector`; the `transcript_documents` view gives the full
text per call), `notes` (current notes per call as JSONB plus searchable text and the cost of the
call that produced them), `claude_calls` (the ledger: every Claude call with its call, purpose,
model, tokens and unrounded cost; the daily cap and per-meeting costs are sums over it),
`resources` (JSONB documents per call), and (migration 002):

- `calendar_occurrences`: one row per occurrence id with the record as JSONB, the start and end
  times and state as columns; upserts and the scheduler's week-old pruning write through.
- `hook_deliveries`: one row per attempt of each meeting-end hook step (meeting, step, status,
  attempt, time, call end, manual flag, entry JSONB); the retry queue is rebuilt from it on restart.
  Memory keeps the newest 20,000 entries, as the file did; the table keeps all of them.

These three switch to Postgres only once storage is ready in the process, and only for the default
stores; a store constructed with its own file (tests, tools) stays on that file. Storage now
starts before any route or service is registered, because the hooks rebuild their retry queue and
the calendar starts polling at registration. `sent_by` holds whoever sent the bot (for
calendar-sent calls that is the calendar mailbox, `{name: "Calendar", ...}`); the event organiser
stays in `meta.calendar.organiser` in the JSONB; the client filter reads only `client`.

`npm test` includes `test/storage-pg.test.ts`, which runs against the container in a scratch
database it creates and drops (skipped when `DATABASE_URL` is not set in the environment or
`server/.env`; an empty `DATABASE_URL` in the environment also skips it).

**Transcripts.** Vexa may not keep transcripts forever. The meetings poll copies the transcript of
every finished call into `transcripts` once (on the first start that is every finished call Vexa
still lists). `npx tsx tools/transcript-import.ts <vexa id>` re-copies one call.

**Cost history.** Before costs were keyed by Vexa id, every Claude call of a recurring meeting was
charged to its newest call. The import moves a call that was made before the call it is charged to
had started onto the earlier call whose window (start to end plus three hours for the final pass)
contains it, and notes it on the row (`claude_calls.note`); calls it cannot place are logged and
left where they were.

## Search

The **Search** tab (`client/src/SearchView.tsx`) and `GET /api/search` (`server/src/search.ts`)
search every archived transcript and the notes of every meeting. Needs Postgres; without it the
route answers 503 and the tab says so.

`GET /api/search?q=&from=&to=&client=&kind=transcript|notes|all&limit=`

- `q` uses web-search syntax (`websearch_to_tsquery('english')`): plain words, `"exact phrase"`,
  `or`, `-exclude`. English stemming, so `ticket` finds `tickets`.
- `from` / `to`: dates (`YYYY-MM-DD`, `to` inclusive) or ISO timestamps, on the call's start.
- `client`: case-insensitive prefix of the meeting's client name (`meetings.client->>'name'`).
- `kind`: search transcripts, notes, or both (default). `limit`: meetings returned (default 25, max 100).

Results are grouped per call and ranked with `ts_rank_cd` (best transcript segment, a little for
each further match, notes weighted double). Each carries the title, start, client, the number of
transcript matches, up to three best segments (speaker, offset from the start of the call, wall
time) and the notes sections that match (summary, decisions, action items). Snippets come from
`ts_headline` and are sent as plain-text parts with a `hit` flag, so the browser highlights them
without rendering any HTML. Clicking a result opens that call in the Meetings tab. On this data a
query takes 10 to 25 ms.

## Glossary

Speech recognition mishears proper nouns: the documentation platform Hudu comes out as "Hoodoo", the
client Womble as "Wumble". The **Glossary** tab (`client/src/GlossaryView.tsx`, server
`server/src/glossary.ts` and `glossary-routes.ts`) is where people teach the app those words. Each
term has a right spelling (**Means**), the forms the transcriber produces instead (**Heard as**,
comma-separated), a kind (client, product, person, place, other) and an optional note.

What it does:

- **Corrects transcript text where it enters the server.** `vexa.ts` runs every segment it returns
  through `glossary.correct()`, so the live feed, the notes passes, the export, speaker analytics,
  meeting-end hooks and the search archive all see the right spelling. Matching is
  whole-word and case-insensitive, Unicode-aware, keeps possessives and punctuation (`Hoodoo's` ->
  `Hudu's`, `Wumble,` -> `Womble,`), accepts multi-word forms with spaces or hyphens (`Hoo Doo`,
  `hoo-doo`), prefers the longest form, and keeps an all-caps match all caps. A form inside another
  word does not match (`Hoodoos` stays). All forms compile into one cached regex, rebuilt only when
  the glossary changes (about 3 µs a segment with 600 forms); an empty glossary costs nothing.
- **Tells the notes model the names.** `glossary.prompt()` is appended to the notes system prompt
  (rolling and final): "Known names (spell exactly like this ...): Hudu (product; the documentation
  platform; often heard as Hoodoo, Hoo Doo); ...". It changes only when the glossary does, so the
  prompt cache keeps working.

Where it does **not** apply retroactively:

- **Notes already written** keep the old spelling. Press **Regenerate notes** in the meeting's notes panel and they are rebuilt from the corrected transcript with the new prompt.
- **The search archive** (Postgres `transcripts`) is copied once when a call ends; calls archived
  before a term was added keep the misheard form there, so search for the old spelling too.
- **Mail/Teams/webhook deliveries already sent** are not changed. Re-export the meeting for a
  corrected file.

Anything read from Vexa again (opening a past call's transcript, the export, speaker analytics) is
corrected on that read, since the correction happens at fetch time.

Routes: `GET /api/glossary` (anyone who may use the app), `POST /api/glossary` (create or update:
right spelling non-empty, at least one heard-as form, forms distinct from it and from each other and
not used by another term; 400 or 409 otherwise), `DELETE /api/glossary/:id` (admins or the person who
added the term), `POST /api/glossary/preview { text }` -> `{ text }` (the tab's "Try it" box).
`created_by` is the signed-in email, else the `X-Notetaker-User` header, else `anonymous`. Storage:
`data/glossary.json`, or the `glossary_terms` table (migration 004) with Postgres; the JSON file is
imported once into an empty table.

## Meeting-end hooks

When a call the server watched ends (Vexa reports a terminal status and the feed's final-notes
pass has settled), `server/src/hooks.ts` runs four steps in order. Each is independent: a failure
in one never stops the next, and each writes an entry to the delivery log
(`server/data/hooks.json`: time, meeting, step, `ok` / `skipped` / `failed`, detail, attempt).

1. **Final notes.** If the meeting has no final notes yet (the live feed normally writes them a few
   seconds after the call), ask the notes engine for them, under the daily cap. Cap reached: logged
   `skipped: cap`, and the later steps carry whatever notes exist (rolling action items, or none).
2. **Email.** The HTML export, attached as `<title>.html`, to the person who sent the bot plus
   `HOOK_MAIL_ALWAYS_TO`, from `HOOK_MAIL_FROM`, through Graph `sendMail`. Subject
   `Meeting notes: <title> (<date>)`; the body is a short block (summary, decision and action item
   counts, Claude cost, link to the meeting). No sender and no always-to: `skipped: no recipient`.
3. **Teams.** An Adaptive Card (1.4) in a channel: title, date and length, who sent the bot, the
   summary (about 600 characters), up to 8 action items with owners, the number of decisions, and an
   "Open in Meeting Notetaker" button. Calls shorter
   than `HOOK_TEAMS_MIN_MINUTES` are skipped. Notes text is flattened to plain text first (no HTML,
   no Markdown links), so a transcript cannot put markup into the channel.
4. **Webhook.** A JSON `POST` for automation (Power Automate, a ticketing system, anything).

Only calls this server process saw live trigger the hooks, once each: opening an old meeting does
not, and the automatic run never repeats a step that already has a log entry for that call, so a
restart does not mail twice. A call that ended while the server was down gets no automatic run;
use the buttons below. Failed email, Teams and webhook steps retry three times, 1, 5 and 15 minutes
apart; the queue lives in memory and is rebuilt from the log at startup for calls that ended in the
last 24 hours. Final notes are never retried automatically (they cost money).

The notes panel of a finished meeting has an **After the call** card: one line per channel
(Final notes, Email, Teams, Webhook) with its state (Sent, Skipped: reason, Failed: reason, Off,
Not run), when it ran, and a button to retry a failure, resend a delivery, or run a step that never
ran. The links in mails and cards open `PUBLIC_URL/?meeting=<id>`, which selects that call.

Routes: `GET /api/meetings/:platform/:id/deliveries?m=` (per-channel state, queued retry, full
log), `POST /api/meetings/:platform/:id/deliveries/:step/retry?m=` (`step` is `final_notes`,
`email`, `teams` or `webhook`; 409 when the channel is off or already running), `GET
/api/hooks/status` (flags per channel, queue). `/api/health` has a `hooks` block.

### Configuration (`server/.env`)

| Variable | Default | |
| --- | --- | --- |
| `HOOK_AUTO_FINAL_NOTES` | `true` | Step 1. `false` logs `skipped: off` (the live feed still writes final notes when the engine is on). |
| `HOOK_MAIL_ENABLED` | `false` | Step 2. Leave off until the Graph permission below is in place. |
| `HOOK_MAIL_FROM` | | Mailbox the mail is sent as (UPN), e.g. a shared mailbox `notetaker@example.com`. |
| `HOOK_MAIL_ALWAYS_TO` | | Optional comma list that gets every mail (e.g. a team archive). |
| `HOOK_TEAMS_WEBHOOK_URL` | | Step 3: the workflow URL (below). Empty: Teams is off. Treat it as a secret. |
| `HOOK_TEAMS_MIN_MINUTES` | `3` | Calls shorter than this are not posted. |
| `HOOK_WEBHOOK_URL` | | Step 4. Empty: off. |
| `HOOK_WEBHOOK_SECRET` | | Optional; signs the webhook body. |
| `HOOK_RETRY_DELAYS_MIN` | `1,5,15` | Minutes between retries; the count is the number of retries. |
| `HOOK_TIME_ZONE` | server's | IANA zone for dates in mails and cards, e.g. `America/New_York`. |
| `PUBLIC_URL` | `http://192.0.2.10:8790` | Base of the links (shared with sign-in). |

### Mail: Graph permission

Sending uses the app registration from [Sign-in](#sign-in), app-only, so `AUTH_TENANT_ID`,
`AUTH_CLIENT_ID` and `AUTH_CLIENT_SECRET` must be set (sign-in itself may stay off).

1. Entra admin center > App registrations > the app > API permissions > Add > Microsoft Graph >
   **Application permissions** > `Mail.Send`. Then **Grant admin consent for your organisation**.
2. Scope it. As granted, `Mail.Send` lets the app send as *any* mailbox in the tenant. Restrict it
   to the sending mailbox with an Exchange Online application access policy (Exchange Online
   PowerShell, as an Exchange admin):

   ```powershell
   # a mail-enabled security group containing only the sending mailbox
   New-ApplicationAccessPolicy -AppId <AUTH_CLIENT_ID> -PolicyScopeGroupId notetaker-senders@example.com `
     -AccessRight RestrictAccess -Description "Meeting Notetaker may only send as notetaker@"
   Test-ApplicationAccessPolicy -Identity notetaker@example.com -AppId <AUTH_CLIENT_ID>   # Granted
   Test-ApplicationAccessPolicy -Identity someone.else@example.com -AppId <AUTH_CLIENT_ID> # Denied
   ```

   Policies can take up to an hour to apply. Microsoft's newer alternative is RBAC for Applications
   in Exchange Online (a management scope plus the `Application Mail.Send` role assigned to the
   app's service principal); with that, do not grant `Mail.Send` in Entra at all.
3. Set `HOOK_MAIL_FROM` and `HOOK_MAIL_ENABLED=true`, restart, and check
   `GET /api/hooks/status` (`email.graph_configured: true`). `npx tsx tools/graph-probe.ts` lists
   `Mail.Send` among the granted roles.

Graph refuses `sendMail` requests over 4 MB; an export that large (a very long call) fails with
`export too large to attach` in the log.

### Teams: the Power Automate workflow

Office 365 connectors (incoming webhooks) are retired; a Workflows webhook replaces them.

1. In Teams, open the channel > **...** > **Workflows** and choose the template **Post to a
   channel when a webhook request is received** (trigger "When a Teams webhook request is received", action "Post card in a
   chat or channel"). Or build it in Power Automate with that trigger and action: post as Flow bot,
   to the channel, with the Adaptive Card set to the trigger's `attachments` content.
2. Name it (e.g. "Meeting Notetaker"), pick the team and channel, create it, and copy the URL it shows.
3. Paste it into `HOOK_TEAMS_WEBHOOK_URL` and restart. The URL carries its own signature; anyone
   with it can post to the channel, so keep it in `.env` only.

The body sent is `{ "type": "message", "attachments": [ { "contentType":
"application/vnd.microsoft.card.adaptive", "content": <AdaptiveCard 1.4> } ] }`, the envelope the
template expects. The workflow answers 202; a failed post shows its HTTP status on the After the call card.

### Webhook payload

`POST HOOK_WEBHOOK_URL` with `Content-Type: application/json`, `X-Notetaker-Event: meeting.ended` and,
when `HOOK_WEBHOOK_SECRET` is set, `X-Notetaker-Signature: sha256=<hex HMAC-SHA256 of the raw body with
the secret>`. Verify it over the exact bytes received, with a constant-time compare. Body:

```json
{
  "event": "meeting.ended", "sent_at": "…",
  "meeting": { "platform": "teams", "native_meeting_id": "…", "id": 7 },
  "title": "…", "start_time": "…", "end_time": "…", "duration_minutes": 35.5, "status": "completed",
  "sent_by": { "name": "…", "email": "…" },
  "notes_kind": "final", "summary": "…", "decisions": ["…"],
  "action_items": [{ "text": "…", "owner": "…", "due": null, "client_hint": null, "confidence": "high" }],
  "cost_usd": 0.41,
  "url": "PUBLIC_URL/?meeting=7", "export_url": "PUBLIC_URL/api/export/teams/…?m=7"
}
```

`sent_by` is null for bots sent with sign-in off. With sign-in on, `export_url` needs a session.

### Testing

`npm test` covers the card builder, the mail payload, signing, the retry schedule and the run
guards with fakes. End to end without sending anything: start `node tools/hooks-stub.mjs`
(Graph, Teams and webhook stubs on 127.0.0.1:8807), then a server on a spare port with
`NODE_ENV=test`, `NOTES_ENABLED=false`, `HOOK_TEST_GRAPH_URL=http://127.0.0.1:8807/graph`,
`HOOK_TEST_FAKE_NOTES=1`, the channel URLs pointed at the stub (`/teams`, `/webhook`,
`HOOK_WEBHOOK_SECRET=testsecret`), and `NOTES_DIR` pointed at a copy of `data/notes`. In test mode
only, `POST /api/test/hooks/:platform/:id/end?m=` runs the end-of-call hooks for a meeting;
`GET http://127.0.0.1:8807/log` shows what the stubs received. The `HOOK_TEST_*` variables are
ignored unless `NODE_ENV=test`.

## Calendar-driven joins

The server can read Microsoft 365 calendars and send the bot by itself, a couple of minutes before
each meeting starts. Code: `server/src/calendar.ts` (Graph reads, link extraction, the scheduler,
the routes), `server/src/calendar-store.ts` (state per occurrence in `server/data/calendar.json`),
`client/src/CalendarView.tsx` (the Calendar tab).

**How people use it**

- **Invite the notetaker** (the primary path). Add the notetaker mailbox (`CAL_MAILBOX`, e.g.
  `notetaker@example.com`) to a Teams, Zoom or Google Meet meeting like any colleague. Any event in
  its calendar that it was invited to (directly or through a list), that it has not declined and that
  carries a join link is joined. Recurring meetings are joined every occurrence.
- **Tag your own meeting** (watched users only). For people listed in `CAL_WATCH_USERS`, an event is
  joined only when opted in: `#notetaker` (`CAL_TAG`) in the subject or body, or the Outlook category
  `Notetaker` (`CAL_CATEGORY`). Untagged events are never touched.
- The **Calendar** tab lists what is coming up in the next 48 hours with its state (Planned,
  Skipped, Sent, Failed) and a countdown to the join. **Skip** keeps the bot out of that one
  occurrence (Unskip undoes it); **Send now** sends immediately, and is the only way to send to an
  occurrence a second time; **Refresh** reads the calendars now instead of waiting for the next poll.
- A meeting the calendar joined shows the event subject as its title and reads
  "… · via calendar · Organiser" in the Meetings list.

**How it decides**

- Every `CAL_POLL_MINUTES` the server reads `GET /users/{upn}/calendarView` (UTC, all pages) from now
  to `CAL_HORIZON_HOURS` ahead for the mailbox and each watched user. One record per occurrence
  (keyed by the event's iCalUId, plus the original start for series instances); the same meeting in
  several calendars is one record.
- Join link: the Teams `onlineMeeting.joinUrl` first, then links in the location and the body (Safe
  Links unwrapped), Teams before Zoom (password kept) before Google Meet. Events without one are
  ignored, as are cancelled ones.
- Every 15 s each record is checked: the bot is sent `CAL_LEAD_MINUTES` before start as
  `CAL_BOT_NAME`, and still sent up to `CAL_LATE_JOIN_MINUTES` after start, so after a restart
  meetings in progress are caught up; later than that it is marked Failed ("missed"). A failed send
  is retried a minute later, at most three attempts, while joining is still useful. A send cut short
  by a restart is never repeated automatically. Sent and skipped occurrences are left alone.
- An occurrence still Planned that disappears from the calendars (cancelled, untagged, the
  notetaker removed) is dropped, but only after a poll that read every calendar successfully.
  Records are kept a week after the meeting ends.
- The bot is recorded as sent by `Calendar <mailbox or watched user>`; the meeting's meta gets the
  subject as title and `calendar: { event_id, organiser, subject }`.
- Routes: `GET /api/calendar/upcoming`, `POST /api/calendar/refresh`,
  `POST /api/calendar/:occurrenceId/skip | unskip | send-now`. `/api/health` reports
  `calendar: { enabled, mailbox, watched, last_poll_at }`. When the feature is off every calendar
  route answers `{ "enabled": false, "missing": [...] }` and the tab says what to configure.
  Join links stay on the server (they can carry Zoom passwords and Teams passcodes).

**Configuration (`server/.env`)**

| Variable | Default | Meaning |
|---|---|---|
| `CAL_MAILBOX` | | The notetaker mailbox people invite |
| `CAL_WATCH_USERS` | | Comma-separated UPNs whose tagged events are joined |
| `CAL_TAG` | `#notetaker` | Opt-in tag for watched users (subject or body) |
| `CAL_CATEGORY` | `Notetaker` | Opt-in Outlook category for watched users |
| `CAL_POLL_MINUTES` | 5 | How often the calendars are read |
| `CAL_HORIZON_HOURS` | 48 | How far ahead |
| `CAL_LEAD_MINUTES` | 2 | Send the bot this long before start |
| `CAL_LATE_JOIN_MINUTES` | 15 | Still join this long after start |
| `CAL_BOT_NAME` | `Meeting Notetaker` | Bot display name |

The feature is on when Graph is configured (`AUTH_TENANT_ID`, `AUTH_CLIENT_ID`,
`AUTH_CLIENT_SECRET`; `AUTH_CLIENT_ID` also turns sign-in on, see Sign-in) and at least one of
`CAL_MAILBOX` / `CAL_WATCH_USERS` is set.

**Entra and Exchange setup**

1. Create the notetaker mailbox (a shared mailbox needs no licence). Optionally let it auto-accept
   invitations so organisers see it accepted
   (`Set-CalendarProcessing -Identity notetaker@example.com -AutomateProcessing AutoAccept`); the
   scheduler also reads events the mailbox has not answered.
2. In the app registration (see Entra app registration above): API permissions, Microsoft Graph,
   **Application** permission `Calendars.Read`, then **Grant admin consent**.
3. `Calendars.Read` as an application permission can read **every** calendar in the tenant. Limit it
   with an Exchange application access policy to the notetaker mailbox and the watched users
   (Exchange Online PowerShell):

   ```powershell
   # A mail-enabled security group holding the mailboxes the app may read
   New-DistributionGroup -Name "Meeting Notetaker calendars" -Alias notetaker-calendars -Type Security -Members notetaker@example.com
   New-ApplicationAccessPolicy -AppId <AUTH_CLIENT_ID> -PolicyScopeGroupId notetaker-calendars@example.com -AccessRight RestrictAccess -Description "Meeting Notetaker: calendar-driven joins"
   Test-ApplicationAccessPolicy -Identity notetaker@example.com -AppId <AUTH_CLIENT_ID>    # Granted
   Test-ApplicationAccessPolicy -Identity someone.else@example.com -AppId <AUTH_CLIENT_ID> # Denied
   ```

   Add a person to the group when you add them to `CAL_WATCH_USERS`. (Microsoft is moving these
   policies to RBAC for Applications, `New-ManagementRoleAssignment` with a management scope; either
   works.) A policy can take up to an hour to apply. A calendar the app may not read shows as
   "Last check incomplete: Graph 403 ErrorAccessDenied ..." in the Calendar tab.
4. Set `CAL_MAILBOX` (and `CAL_WATCH_USERS` if used) and restart the server (`notetaker restart server`).

**Testing without Microsoft 365.** `npm test` covers link extraction, the opt-in rules, the
decision function with a fake clock and the poller against a local Graph stub with paging.
`npx tsx tools/calendar-e2e.ts` (from `server/`, after building the client) serves the Calendar tab
on port 8805 with a Graph stub of synthetic events and a fake `sendBot` that records calls instead
of sending a bot (`GET /test/sent`).

## Next

- Click-to-rename for `Unknown` speakers, back-filled across the transcript.
- Search over viewed (shared) meetings.

## Reaching it from other machines

The server listens on all interfaces on port 8790. Until sign-in is configured (see Sign-in) it has
no login, so anyone who can reach the port can send bots and read transcripts: keep it on a trusted
LAN, or turn on sign-in and HTTPS before exposing it further.
