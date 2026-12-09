import Fastify from "fastify";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import "dotenv/config";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WebSocket } from "ws";
import { VexaClient, VexaError } from "./vexa.js";
import { NotesEngine } from "./notes.js";
import { BudgetExceeded, meetingCosts, spend } from "./spend.js";
import { cleanOwner, meta, type Owner } from "./meta.js";
import { ASSUMPTIONS, ESTIMATE_MODELS, estimateMeeting, measuredPerMinute } from "./estimate.js";
import { renderExportHtml } from "./export.js";
import { ResourceMonitor, SAMPLE_MS, captureConfig, resourceStore } from "./resources.js";
/** RESOURCE_SAMPLE_MS=0 switches per-meeting resource tracking off (demo mode, hosts without Docker). */
const RESOURCES_ON = SAMPLE_MS > 0;
import { actionItemKey } from "./action-items.js";
import { legacyResolver, refKey, type MeetingRef } from "./ref.js";
import { registerSpeakerRoutes } from "./speakers.js";
import { registerHookRoutes } from "./hooks.js";
import { registerCalendarRoutes } from "./calendar.js";
import { authEnabled, registerAuth, type SessionUser } from "./auth.js";
import { users } from "./users.js";
import { AdminOnly, registerUserRoutes, type Access } from "./users-routes.js";
import { graphConfigured, graphFetch } from "./graph.js";
import { TLS_ENABLED, tlsServerOptions, watchTls } from "./tls.js";
import { noteMeetings, storageReady } from "./storage.js";
import { registerSearchRoutes } from "./search.js";
import { canRelease, failPhase, nextPollMs, policyFromEnv, type FailPhase, type FeedState } from "./feed-policy.js";
import { registerGlossaryRoutes } from "./glossary-routes.js";
import { registerSetupRoutes } from "./setup-routes.js";
import { findLive, withViewer } from "./duplicate.js";
import { TERMINAL_STATUSES, type Meeting, type Notes, type Segment, type SendBotRequest, type WsMessage } from "./types.js";

const PORT = Number(process.env.PORT ?? 8790);
const VEXA_API_BASE = process.env.VEXA_API_BASE ?? "http://localhost:18056";
// Transcript feed cadence (feed-policy.ts): TRANSCRIPT_POLL_MS (default 2 s) while a tab watches a
// live call, TRANSCRIPT_IDLE_POLL_MS (default 10 s) while only the watcher holds it, 10x the poll
// after the call ends until its final notes are done, then not at all. TRANSCRIPT_MAX_FAILURES
// (default 30) consecutive Vexa errors drop a feed to the idle cadence; TRANSCRIPT_FAIL_STOP_MS
// (default 10 min) of continuous failure stops and releases it (the watcher re-pins a live call).
const FEED_POLICY = policyFromEnv();
const WATCH_MS = Number(process.env.MEETING_WATCH_MS ?? 10000);
const ROLLING_EVERY_MS = Number(process.env.NOTES_ROLLING_MINUTES ?? 3) * 60_000;
const NOTES_ENABLED = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) && process.env.NOTES_ENABLED !== "false";
const LIVE_STATUSES = new Set(["requested", "joining", "awaiting_admission", "active", "stopping"]);

function loadApiKey(): string {
  if (process.env.VEXA_API_KEY) return process.env.VEXA_API_KEY;
  try {
    return readFileSync(resolve(process.cwd(), "../../.vexa-api-key"), "utf8").trim();
  } catch {
    throw new Error("Set VEXA_API_KEY (or place .vexa-api-key at the project root)");
  }
}

const vexa = new VexaClient(VEXA_API_BASE, loadApiKey());

class NotFound extends Error {}
/** A viewer (meta.viewers) tried to change a meeting they may only read: 403. */
class ViewerOnly extends Error {}

/** Meetings list, cached briefly: route resolution and the watcher both need it. */
let meetingsCache: { at: number; list: Meeting[] } | null = null;
async function listMeetings(): Promise<Meeting[]> {
  if (meetingsCache && Date.now() - meetingsCache.at < 5000) return meetingsCache.list;
  const list = await vexa.listMeetings();
  meetingsCache = { at: Date.now(), list };
  return list;
}

/** Who may see what (access.ts via users-routes.ts); set once the routes are registered below. */
let access: Access;

/**
 * Which call a route is about. Routes are addressed by platform and native meeting id (what Vexa
 * uses), plus `?m=<vexa id>` to pick one call of a recurring series; without `m` the newest call
 * of that series is meant.
 *
 * Every per-meeting route resolves its meeting here, so this is also where visibility is enforced:
 * a meeting the caller may not see answers 404 exactly like one that does not exist. Reads (GET,
 * HEAD, the WebSocket) need canSee; anything else changes the meeting and needs canManage, so a
 * viewer (meta.viewers) who tries gets 403.
 */
async function refOf(req: { params: { platform: string; id: string }; query: unknown; user?: SessionUser | null; method?: string }): Promise<MeetingRef> {
  const { platform, id: native_meeting_id } = req.params;
  const m = Number((req.query as { m?: string } | undefined)?.m);
  let ref: MeetingRef;
  if (Number.isInteger(m) && m > 0) ref = { platform, native_meeting_id, id: m };
  else {
    const hit = (await listMeetings()).filter((x) => x.platform === platform && x.native_meeting_id === native_meeting_id).sort((a, b) => b.id - a.id)[0];
    if (!hit) throw new NotFound(`no ${platform} meeting ${native_meeting_id}`);
    ref = { platform, native_meeting_id, id: hit.id };
  }
  const stored = meta.get(ref);
  if (!access.canSee(req, stored)) throw new NotFound(`no ${platform} meeting ${native_meeting_id}`);
  const reading = !req.method || req.method === "GET" || req.method === "HEAD";
  if (!reading && !access.canManage(req, stored)) throw new ViewerOnly("You were added to this meeting as a viewer: you can read it, but only its owner can change it.");
  return ref;
}
const notesEngine = new NotesEngine();
const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, ...tlsServerOptions() });

// One-time move of series-keyed data (platform + native id) onto the newest call of each series.
try {
  const resolveId = legacyResolver(await listMeetings());
  const moved = [
    ...notesEngine.migrateLegacy(resolveId),
    ...meetingCosts.migrateLegacy(resolveId),
    ...meta.migrateLegacy(resolveId),
    ...resourceStore.migrateLegacy(resolveId),
  ];
  if (moved.length) app.log.info({ moved }, "moved series-keyed records onto their newest call");
} catch (err) {
  app.log.warn({ err }, "legacy key migration skipped (Vexa not reachable)");
}
// Then Postgres, when DATABASE_URL is set: migrations, the JSON import, load into memory. This runs
// before any route or service is registered: the hooks rebuild their retry queue and the calendar
// starts polling at registration, and both must already see the Postgres data.
await storageReady({ log: app.log, meetings: () => listMeetings() });
await users.ready(app.log);
// One-time ownership migration: records written before ownership get owner = organiser / sent_by / null.
const backfilled = meta.backfillOwners();
if (backfilled.set || backfilled.unowned) app.log.info(backfilled, "meeting owners backfilled");

await app.register(websocket);
await registerAuth(app, { onSignIn: (u) => users.signIn(u) });
// Roles, /api/me and the admin routes; `access` is what refOf and the lists below check.
const userRoutes = registerUserRoutes(app, {
  authEnabled: authEnabled(),
  graph: graphConfigured() ? (path, init) => graphFetch(path, init) : null,
  unowned: async () => (await listMeetings()).filter((m) => !meta.get(m).owner).map((m) => meta.decorate(m)),
});
access = userRoutes.access;

app.setErrorHandler((err: unknown, _req, reply) => {
  if (err instanceof VexaError) return reply.status(err.status).send({ error: err.message });
  if (err instanceof BudgetExceeded) return reply.status(429).send({ error: err.message });
  if (err instanceof NotFound) return reply.status(404).send({ error: err.message });
  if (err instanceof ViewerOnly) return reply.status(403).send({ error: err.message });
  if (err instanceof AdminOnly) return reply.status(403).send({ error: err.message });
  const message = err instanceof Error ? err.message : String(err);
  app.log.error(err);
  return reply.status(500).send({ error: message });
});

/**
 * One feed per meeting. It polls Vexa's transcript, pushes diffs to every browser tab watching,
 * and drives the notes engine: a rolling pass every few minutes while live, a final pass when the
 * meeting reaches a terminal status. The watcher below keeps feeds alive for live meetings even
 * when no browser is open, so notes are produced regardless of who is looking.
 */
class TranscriptFeed {
  private clients = new Set<WebSocket>();
  private known = new Map<string, Segment>();
  private meeting: Meeting | null = null;
  private notes: Notes | null;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private lastRollingAt = 0;
  private wordsAtLastRolling = 0;
  private finalDone = false;
  private finalInFlight: Promise<Notes | null> | null = null;
  private pinned = false; // kept alive by the watcher while the meeting is live
  private monitor: ResourceMonitor | null = null;
  private monitorDone = false;
  private containerId: string | null = null;
  private sawLive = false; // meeting-end hooks fire only for calls this process watched live
  private endedFired = false;
  private armedMs: number | null = null; // the cadence `timer` runs at
  private gone = false; // Vexa answered 404: purged or never existed; no hooks, no notes
  private failures = 0; // consecutive failed polls (not 404), reset on the next success
  private failingSince: number | null = null;
  private released = false; // onIdle has run: the feeds map no longer holds this feed

  constructor(private readonly ref: MeetingRef, private readonly onIdle: () => void) {
    this.notes = notesEngine.load(ref);
    this.finalDone = this.notes?.kind === "final";
  }

  private state(): FeedState {
    return {
      clients: this.clients.size,
      pinned: this.pinned,
      terminal: this.meeting ? TERMINAL_STATUSES.has(this.meeting.status) : false,
      settled: (!NOTES_ENABLED || this.finalDone) && !this.finalInFlight,
      gone: this.gone,
      failures: this.failures,
      failingSince: this.failingSince,
      now: Date.now(),
    };
  }

  /** Begin polling, unless the policy says there is nothing left to fetch (call over, notes done). */
  start() {
    if (this.timer || this.released) return;
    const ms = nextPollMs(this.state(), FEED_POLICY);
    if (ms === null) return;
    void this.tick();
    this.armedMs = ms;
    this.timer = setInterval(() => void this.tick(), ms);
  }

  /**
   * Move a running timer to the cadence the policy now asks for, or stop it. Called whenever an
   * input changes (a tab comes or goes, a poll lands) so a tab opening on an idle feed does not wait
   * out the old 10 s interval; `kick` polls at once when the cadence got faster.
   */
  private rearm(kick = false) {
    if (!this.timer) return;
    const ms = nextPollMs(this.state(), FEED_POLICY);
    if (ms === this.armedMs) return;
    const faster = ms !== null && this.armedMs !== null && ms < this.armedMs;
    clearInterval(this.timer);
    this.timer = null;
    this.armedMs = ms;
    if (ms === null) return;
    this.timer = setInterval(() => void this.tick(), ms);
    if (kick && faster) void this.tick();
  }

  pin() {
    this.pinned = true;
    this.start();
    this.rearm();
  }

  private get cost() {
    return meetingCosts.get(this.ref);
  }

  add(ws: WebSocket) {
    this.clients.add(ws);
    if (this.meeting) this.send(ws, { type: "snapshot", meeting: this.meeting, segments: [...this.known.values()], notes: this.notes, cost: this.cost });
    this.start();
    this.rearm(true);
    ws.on("close", () => this.remove(ws));
  }

  private remove(ws: WebSocket) {
    this.clients.delete(ws);
    this.rearm();
    this.maybeStop();
  }

  /**
   * Release the feed (onIdle drops it from the map) once nothing needs it, at most once. This also
   * covers a finished call that stopped polling with tabs still open: the last tab closing lands here.
   */
  private maybeStop() {
    if (this.released || !canRelease(this.state(), FEED_POLICY)) return;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.armedMs = null;
    this.released = true;
    this.onIdle();
  }

  get isLive(): boolean {
    return this.meeting !== null && LIVE_STATUSES.has(this.meeting.status);
  }

  get segments(): Segment[] {
    return [...this.known.values()].sort((a, b) => a.start - b.start);
  }

  /** Push a metadata change (title) to watchers without waiting for the next poll. */
  retitle(title: string | undefined) {
    if (!this.meeting) return;
    this.meeting = { ...this.meeting, title };
    this.broadcast({ type: "update", meeting: this.meeting, upserts: [] });
  }

  /** On-demand final pass. Joins a pass already in flight instead of racing it. */
  async regenerateFinal(): Promise<Notes | null> {
    if (!this.meeting) await this.tick();
    if (!this.meeting) throw new Error("meeting not found");
    if (this.finalInFlight) return this.finalInFlight;
    this.finalDone = false;
    return this.runFinal();
  }

  private async tick() {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const doc = await vexa.getTranscriptById(this.ref.id);
      if (this.failures) app.log.info({ meeting: this.ref, failures: this.failures }, "transcript feed recovered");
      this.failures = 0;
      this.failingSince = null;
      const { segments, ...meeting } = doc;
      const first = this.meeting === null;
      this.meeting = meta.decorate(meeting as Meeting);
      // The transcript payload omits bot_container_id; the meetings list carries it. Fetch it once
      // while the call is live so the resource monitor can attach to the bot container.
      if (!this.meeting.bot_container_id) {
        if (!this.containerId && !TERMINAL_STATUSES.has(this.meeting.status)) {
          this.containerId = (await listMeetings().catch(() => [] as Meeting[])).find((m) => m.id === this.ref.id)?.bot_container_id ?? null;
        }
        if (this.containerId) this.meeting = { ...this.meeting, bot_container_id: this.containerId };
      }
      const upserts: Segment[] = [];
      for (const s of segments ?? []) {
        const prev = this.known.get(s.segment_id);
        if (!prev || prev.text !== s.text || prev.completed !== s.completed || prev.speaker !== s.speaker) {
          this.known.set(s.segment_id, s);
          upserts.push(s);
        }
      }
      const terminal = TERMINAL_STATUSES.has(this.meeting.status);
      if (LIVE_STATUSES.has(this.meeting.status)) this.sawLive = true;
      if (first) this.broadcast({ type: "snapshot", meeting: this.meeting, segments: this.segments, notes: this.notes, cost: this.cost });
      else if (upserts.length || terminal) this.broadcast({ type: "update", meeting: this.meeting, upserts });

      // Resource tracking: sample from the moment the bot container exists until the meeting ends.
      // Vexa names the container (bot_container_id) once it is up; failing that, "joining" or later
      // means it exists and the monitor finds it by the vexa-mtg-<id>-* name pattern.
      const botUp = Boolean(this.meeting.bot_container_id) || this.meeting.status !== "requested";
      if (RESOURCES_ON && !terminal && !this.monitor && !this.monitorDone && botUp && LIVE_STATUSES.has(this.meeting.status)) {
        this.monitor = new ResourceMonitor(
          this.ref,
          this.meeting.bot_container_id ?? null,
          () => [...feeds.values()].filter((f) => f.isLive).length,
          (msg, data) => app.log.warn({ data }, msg),
        );
        void this.monitor.start().catch((err) => app.log.warn({ err }, "resource monitor failed to start"));
      } else if (terminal && this.monitor) {
        const m = this.monitor;
        this.monitor = null;
        this.monitorDone = true;
        void m.stop(this.known.values()).then((rec) => rec && app.log.info({ meeting: rec.meeting, summary: rec.summary }, "resource summary"));
      }

      if (NOTES_ENABLED) {
        if (!terminal && this.meeting.status === "active") void this.maybeRolling();
        else if (terminal && !this.finalDone && !this.finalInFlight) void this.runFinal();
      }
      if (terminal && (!NOTES_ENABLED || this.finalDone) && !this.finalInFlight) this.ended();

      // Terminal: the slow cadence while the final pass runs, then no polling at all (feed-policy.ts).
      this.rearm();
      if (terminal) this.maybeStop();
    } catch (err) {
      this.failed(err as Error);
      this.rearm();
      this.maybeStop();
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * A poll failed. 404 on a meeting this feed has already seen means Vexa no longer has it
   * (purged): the feed is over, with no final notes or end hooks since we never saw it end. A 404
   * before the first successful poll is not trusted (the feed is pinned as soon as sendBot returns,
   * and a just-requested meeting may not be readable yet), so it counts as an ordinary failure.
   * Anything else (Vexa down, 5xx) is counted: tabs hear about it when the failure state changes,
   * not on every poll, and a long outage backs off and finally releases the feed.
   */
  private failed(err: Error) {
    if (err instanceof VexaError && err.status === 404 && this.meeting !== null) {
      if (!this.gone) {
        this.gone = true;
        this.broadcast({ type: "error", message: err.message });
        app.log.info({ meeting: this.ref }, "transcript feed stopped: meeting not found in Vexa");
      }
      return;
    }
    const before: FailPhase = failPhase(this.state(), FEED_POLICY);
    this.failures++;
    this.failingSince ??= Date.now();
    const after = failPhase(this.state(), FEED_POLICY);
    if (before === after) return;
    const note = after === "backoff" ? " (retrying less often)" : after === "stopped" ? " (feed stopped; reload to retry)" : "";
    this.broadcast({ type: "error", message: err.message + note });
    if (after === "stopped") app.log.warn({ meeting: this.ref, failures: this.failures, err: err.message }, "transcript feed stopped after continuous failures");
  }

  private wordCount(): number {
    let n = 0;
    for (const s of this.known.values()) if (s.completed) n += s.text.split(/\s+/).filter(Boolean).length;
    return n;
  }

  private async maybeRolling() {
    const now = Date.now();
    const words = this.wordCount();
    if (now - this.lastRollingAt < ROLLING_EVERY_MS || words - this.wordsAtLastRolling < 40) return;
    this.lastRollingAt = now;
    this.wordsAtLastRolling = words;
    try {
      const notes = await notesEngine.rolling(this.meeting!, this.segments, this.notes);
      if (notes) {
        this.notes = notes;
        this.broadcast({ type: "notes", notes, cost: this.cost });
      }
    } catch (err) {
      if (err instanceof BudgetExceeded) {
        this.lastRollingAt = Date.now() + 60 * 60_000; // back off an hour, then re-check the ledger
        this.broadcast({ type: "error", message: err.message });
        app.log.warn(err.message);
      } else app.log.error({ err }, "rolling notes failed");
    }
  }

  private runFinal(): Promise<Notes | null> {
    if (this.finalInFlight) return this.finalInFlight;
    this.finalInFlight = (async () => {
      try {
        const notes = await notesEngine.final(this.meeting!, this.segments);
        if (notes) {
          this.notes = notes;
          this.finalDone = true;
          this.broadcast({ type: "notes", notes, cost: this.cost });
        }
        return notes;
      } catch (err) {
        if (err instanceof BudgetExceeded) {
          this.finalDone = true; // do not retry on every poll; tomorrow's watcher or a manual regenerate can try again
          this.broadcast({ type: "error", message: err.message });
          app.log.warn(err.message);
          throw err;
        }
        app.log.error({ err }, "final notes failed");
        throw err;
      } finally {
        this.finalInFlight = null;
        if (this.meeting && TERMINAL_STATUSES.has(this.meeting.status)) this.ended();
        this.rearm(); // final notes settled: a finished call stops polling
        this.maybeStop();
      }
    })();
    return this.finalInFlight;
  }

  /** The call ended and its final-notes pass settled: run the meeting-end hooks (hooks.ts) once. */
  private ended() {
    if (this.endedFired || !this.sawLive) return;
    this.endedFired = true;
    void hooks.meetingEnded(this.ref);
  }

  private broadcast(msg: WsMessage) {
    for (const ws of this.clients) this.send(ws, msg);
  }

  private send(ws: WebSocket, msg: WsMessage) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }
}

const feeds = new Map<string, TranscriptFeed>();
function feedFor(ref: MeetingRef): TranscriptFeed {
  const key = refKey(ref);
  let feed = feeds.get(key);
  if (!feed) {
    // Delete only this feed: a released feed's late callbacks must not drop a newer one for the same call.
    const created: TranscriptFeed = new TranscriptFeed({ platform: ref.platform, native_meeting_id: ref.native_meeting_id, id: ref.id }, () => {
      if (feeds.get(key) === created) feeds.delete(key);
    });
    feed = created;
    feeds.set(key, feed);
  }
  return feed;
}

// Meeting-end hooks (hooks.ts): final notes, mail to the sender, Teams post, generic webhook; delivery log and retries.
const hooks = registerHookRoutes(app, {
  refOf,
  transcript: async (ref) => meta.decorate(await vexa.getTranscriptById(ref.id)),
  notes: (ref) => notesEngine.load(ref),
  notesEnabled: NOTES_ENABLED,
  finalNotes: (ref, doc) => feeds.get(refKey(ref))?.regenerateFinal() ?? notesEngine.final(doc, doc.segments),
  cost: (ref) => meetingCosts.get(ref),
  exportHtml: renderExportHtml,
});

/** Keep a feed alive for every live meeting so rolling and final notes happen without a browser. */
async function watchMeetings() {
  try {
    const list = await listMeetings();
    for (const m of list) {
      if (LIVE_STATUSES.has(m.status)) feedFor(m).pin();
    }
    noteMeetings(list, (id) => vexa.getTranscriptById(id)); // Postgres: meeting status and finished transcripts
  } catch (err) {
    app.log.warn({ err }, "meeting watch failed");
  }
}

app.get("/api/health", async () => ({
  ok: true,
  vexa: VEXA_API_BASE,
  notes: NOTES_ENABLED,
  spend: spend.status(),
  auth: { enabled: authEnabled() },
  hooks: hooks.health(),
  calendar: calendar.health(),
}));
app.get("/api/meetings", async (req) => {
  const costs = meetingCosts.all();
  return (await listMeetings())
    .filter((m) => access.canSee(req, meta.get(m)))
    .map((m) => ({ ...meta.decorate(m), cost_usd: costs[refKey(m)]?.usd ?? 0 }));
});
/** Keep only the entries of a refKey-keyed map whose meeting the caller may see. */
function visibleByKey<T>(req: { user?: SessionUser | null }, map: Record<string, T>): Record<string, T> {
  if (access.owners(req) === "all") return map;
  return Object.fromEntries(
    Object.entries(map).filter(([key]) => {
      const [platform, native_meeting_id, id] = key.split("/");
      return access.canSee(req, meta.get({ platform, native_meeting_id, id: Number(id) }));
    }),
  );
}
app.get("/api/costs", async (req) => ({ day: spend.status(), meetings: visibleByKey(req, meetingCosts.all()) }));
app.get("/api/costs/estimate", async () => {
  const costs = meetingCosts.all();
  const meetings = await listMeetings().catch(() => [] as Meeting[]);
  return {
    models: ESTIMATE_MODELS,
    estimates: [15, 30, 45, 60].map(estimateMeeting),
    measured: measuredPerMinute(meetings, costs),
    assumptions: {
      transcript_tokens_per_minute: ASSUMPTIONS.transcript_tokens_per_minute,
      fixed_prompt_tokens: ASSUMPTIONS.fixed_prompt_cached_tokens + ASSUMPTIONS.fixed_prompt_uncached_tokens,
    },
  };
});
app.get<{ Params: { platform: string; id: string } }>("/api/costs/:platform/:id", async (req, reply) => {
  const c = meetingCosts.get(await refOf(req));
  return c ?? reply.status(404).send({ error: "no calls charged to this meeting" });
});
// Admins: set or change who owns a meeting. Body { email, name? } or { owner: null } (unowned).
app.patch<{ Params: { platform: string; id: string }; Body: { email?: unknown; name?: unknown; owner?: unknown } }>("/api/meetings/:platform/:id/owner", async (req, reply) => {
  if (!access.isAdmin(req)) throw new AdminOnly("only admins can change a meeting's owner");
  const key = await refOf(req);
  const body = req.body ?? {};
  let owner: Owner | null = null;
  if (!("owner" in body && body.owner === null)) {
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    owner = cleanOwner({ email, name: typeof body.name === "string" && body.name.trim() ? body.name : users.get(email)?.name ?? email });
    if (!owner) return reply.status(400).send({ error: "email must be an email address, or send { owner: null }" });
  }
  const saved = meta.set(key, { owner });
  req.log.info({ meeting: key, owner: owner?.email ?? null, by: req.user?.email ?? "single-user" }, "meeting owner changed");
  return saved;
});
app.patch<{ Params: { platform: string; id: string }; Body: { title?: string } }>("/api/meetings/:platform/:id", async (req) => {
  const key = await refOf(req);
  const saved = meta.set(key, { title: req.body?.title });
  feeds.get(refKey(key))?.retitle(saved.title);
  return saved;
});
app.get<{ Params: { platform: string; id: string } }>("/api/export/:platform/:id", async (req, reply) => {
  const doc = await vexa.getTranscriptById((await refOf(req)).id);
  const m = meta.decorate(doc);
  const title = m.title ?? `${req.params.platform.replace("_", " ")} meeting ${req.params.id}`;
  const notes = notesEngine.load(doc);
  const cost = meetingCosts.get(doc);
  const stamp = (doc.start_time ?? new Date().toISOString()).slice(0, 10);
  const safe = title.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "meeting";
  return reply
    .header("Content-Type", "text/html; charset=utf-8")
    .header("Content-Disposition", `attachment; filename="${safe}-${stamp}.html"`)
    .send(renderExportHtml(doc, title, notes, cost));
});
/** What sendBot did: a fresh bot, or the bot already in the meeting (existing) and who sent that one. */
interface SendResult {
  meeting: Meeting;
  existing: boolean;
  first_sender: { name: string; email: string } | null;
}

/** Vexa refused the send (409) and no live bot for that meeting could be found to join instead. */
class AlreadyInMeeting extends Error {}

/**
 * The live meeting a send would duplicate, from a fresh list (never the 5 s cache: a bot sent a
 * second ago must count). The fresh list also refreshes the cache for everyone else.
 */
async function liveDuplicate(body: SendBotRequest): Promise<Meeting | null> {
  const list = await vexa.listMeetings();
  meetingsCache = { at: Date.now(), list };
  return findLive(list, body, LIVE_STATUSES);
}

/**
 * Join the bot already in the meeting instead of sending a second one: the person asking becomes
 * a viewer (meta.viewers; never the owner, deduped); sent_by and owner stay as they were.
 */
function joinExisting(existing: Meeting, viewer: Owner | null): SendResult {
  const m = meta.get(existing);
  const viewers = withViewer(m.viewers, m.owner, viewer);
  if (viewers.length !== (m.viewers?.length ?? 0)) meta.set(existing, { viewers });
  feedFor(existing).pin();
  const s = meta.get(existing).sent_by;
  return { meeting: existing, existing: true, first_sender: s ? { name: s.name, email: s.email } : null };
}

/**
 * Send the bot and start following the call. Shared by POST /api/bots and the calendar scheduler.
 *
 * Duplicate guard: everyone shares one Vexa key, and Vexa refuses a second bot for a meeting whose
 * first bot is still live (409). So before sending, a fresh meetings list is checked for a live
 * meeting with the same platform + native id (duplicate.ts); if there is one, nothing is sent and
 * the caller joins it as a viewer. A 409 from Vexa anyway (two sends racing) takes the same path
 * after a re-list; if even that finds nothing, AlreadyInMeeting (409) is surfaced.
 * `viewer` is who gets read access on a join: the sender for POST /api/bots, the event organiser
 * for the calendar (its actor is the notetaker mailbox, which needs no access).
 */
async function sendBot(
  body: SendBotRequest,
  actor: { name: string; email: string } | null,
  owner: Owner | null = cleanOwner(actor),
  viewer: Owner | null = cleanOwner(actor),
): Promise<SendResult> {
  const dup = await liveDuplicate(body);
  if (dup) return joinExisting(dup, viewer);
  let meeting: Meeting;
  try {
    meeting = await vexa.sendBot(body);
  } catch (err) {
    if (!(err instanceof VexaError) || err.status !== 409) throw err;
    const raced = await liveDuplicate(body).catch(() => null);
    if (raced) return joinExisting(raced, viewer);
    throw new AlreadyInMeeting("A bot is already in this meeting");
  }
  meetingsCache = null;
  if (actor) meta.set(meeting, { sent_by: { name: actor.name, email: actor.email } });
  // The owner decides who sees the meeting (access.ts); recorded before anyone can list it.
  meta.set(meeting, { owner });
  feedFor(meeting).pin();
  return { meeting, existing: false, first_sender: null };
}
app.post<{ Body: SendBotRequest }>("/api/bots", async (req, reply) => {
  try {
    const r = await sendBot(req.body ?? {}, req.user);
    if (r.existing) {
      req.log.info({ meeting: refKey(r.meeting), by: req.user?.email ?? "single-user" }, "bot already in the meeting: joined as viewer");
      return reply.status(200).send({ ...meta.decorate(r.meeting), existing: true, first_sender: r.first_sender });
    }
    return reply.status(201).send({ ...meta.decorate(r.meeting), existing: false });
  } catch (err) {
    if (err instanceof AlreadyInMeeting) return reply.status(409).send({ error: err.message });
    throw err;
  }
});
app.delete<{ Params: { platform: string; id: string } }>("/api/bots/:platform/:id", async (req) => {
  await refOf(req); // the owner, their managers and admins may stop the bot; anyone else gets 404
  return vexa.stopBot(req.params.platform, req.params.id);
});
app.get<{ Params: { platform: string; id: string } }>("/api/transcripts/:platform/:id", async (req) => vexa.getTranscriptById((await refOf(req)).id));
app.get<{ Params: { platform: string; id: string } }>("/api/notes/:platform/:id", async (req, reply) => {
  const notes = notesEngine.load(await refOf(req));
  return notes ?? reply.status(404).send({ error: "no notes yet" });
});
app.post<{ Params: { platform: string; id: string } }>("/api/notes/:platform/:id/final", async (req, reply) => {
  if (!NOTES_ENABLED) return reply.status(503).send({ error: "Notes engine disabled: set ANTHROPIC_API_KEY on the server" });
  const notes = await feedFor(await refOf(req)).regenerateFinal();
  return notes ?? reply.status(502).send({ error: "notes generation produced nothing" });
});

// Resource usage per meeting (GPU, bot container, STT work) against the settings in force.
app.get("/api/resources", async (req) => ({
  config: await captureConfig(null),
  meetings: resourceStore.all().filter((r) => access.canSee(req, meta.get(r.meeting))),
}));
app.get<{ Params: { platform: string; id: string } }>("/api/resources/:platform/:id", async (req, reply) => {
  const rec = resourceStore.load(await refOf(req));
  return rec ?? reply.status(404).send({ error: "no resource record for this meeting" });
});

// Calendar-driven joins (calendar.ts): Graph calendar polling and the join scheduler.
// The organiser owns a calendar-sent meeting (null when the event has none: admins only).
const calendar = registerCalendarRoutes(app, {
  sendBot: async (meeting_url, bot_name, actor, organiser) => {
    const r = await sendBot({ meeting_url, bot_name }, actor, null, cleanOwner(organiser));
    return { platform: r.meeting.platform, native_meeting_id: r.meeting.native_meeting_id, id: r.meeting.id, existing: r.existing };
  },
  setMeta: (ref, patch) => meta.set(ref, patch.calendar ? { ...patch, owner: cleanOwner(patch.calendar.organiser) } : patch),
  canSeeOrganiser: (req, email) => access.canSeeOwner(req, email),
});

// Speaker analytics and commitments by person (speakers.ts).
registerSpeakerRoutes(app, { refOf, transcript: (id) => vexa.getTranscriptById(id), notes: (ref) => notesEngine.load(ref), keyOf: actionItemKey, terminal: TERMINAL_STATUSES });

app.get<{ Params: { platform: string; id: string } }>("/ws/transcripts/:platform/:id", { websocket: true }, (socket, req) => {
  void refOf(req)
    .then((ref) => feedFor(ref).add(socket))
    .catch((err: Error) => {
      socket.send(JSON.stringify({ type: "error", message: err.message } satisfies WsMessage));
      socket.close();
    });
});

registerSearchRoutes(app, { owners: (req) => access.owners(req) });
await registerGlossaryRoutes(app, { isAdmin: (req) => access.isAdmin(req) });
registerSetupRoutes(app, { access, calendar, hooks, sync: userRoutes.sync });

if (!NOTES_ENABLED) app.log.warn("ANTHROPIC_API_KEY not set: transcripts work, notes engine is off");

// Production: serve the built client (web/client/dist) from this server, so one process is the whole
// app and the browser talks same-origin for /api and /ws. In dev, Vite on :5173 proxies instead.
const CLIENT_DIST = resolve(process.cwd(), process.env.CLIENT_DIST ?? "../client/dist");
if (existsSync(resolve(CLIENT_DIST, "index.html"))) {
  // The plugin itself answers "/" with index.html (its default index option); only deep links need the fallback.
  // wildcard: true serves whatever is in dist at request time, so a client rebuild needs no server restart.
  await app.register(fastifyStatic, { root: CLIENT_DIST, prefix: "/", wildcard: true });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith("/api/") || req.url.startsWith("/ws/")) return reply.status(404).send({ error: "not found" });
    return reply.sendFile("index.html");
  });
  app.log.info({ dir: CLIENT_DIST }, "serving built client");
} else {
  app.log.info("no client build found (web/client/dist): API only; run the Vite dev server for the UI");
}


// The watcher pins a feed for every live meeting: notes passes and resource tracking run without a browser.
// It starts after storage is ready, so no store is read before Postgres has been loaded.
void watchMeetings();
setInterval(() => void watchMeetings(), WATCH_MS);

await app.listen({ port: PORT, host: "0.0.0.0" });
// A renewed certificate (certbot, tools/mac-certbot) is picked up without a restart.
if (TLS_ENABLED) watchTls(app.server, app.log);
