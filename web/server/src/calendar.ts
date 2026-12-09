/**
 * Calendar-driven joins: find meetings the notetaker should attend in Microsoft 365 calendars
 * (Graph, application permission Calendars.Read) and send the bot shortly before each starts.
 *
 * Two sources, both optional, both can be on:
 *  - The notetaker mailbox (CAL_MAILBOX). People invite it like a colleague; every event in its
 *    calendar where it is an invitee and that carries an online-meeting link is a candidate.
 *  - Watched users (CAL_WATCH_USERS). Their events are candidates only when opted in: CAL_TAG
 *    (default #notetaker) in the subject or body, or the Outlook category CAL_CATEGORY (Notetaker).
 *
 * Every CAL_POLL_MINUTES the poller reads calendarView over the next CAL_HORIZON_HOURS and upserts
 * one record per occurrence (calendar-store.ts). A tick every 15 s asks `decide()` what to do with
 * each record: send CAL_LEAD_MINUTES before start, still join up to CAL_LATE_JOIN_MINUTES after
 * start (catch-up after a restart), never send twice. A person can skip, unskip or "Send now"
 * (the only way to send again). Recurring meetings are tracked per occurrence.
 *
 * Pure parts (link extraction, opt-in, decide) are exported for the tests in calendar.test.ts.
 */
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { CalendarStore, type Occurrence, type Person } from "./calendar-store.js";
import { graphConfigured, graphFetch } from "./graph.js";
import type { MeetingRef } from "./ref.js";

// ---- configuration ------------------------------------------------------------------------------

export interface CalendarConfig {
  mailbox: string;
  watch: string[];
  tag: string;
  category: string;
  pollMinutes: number;
  horizonHours: number;
  leadMinutes: number;
  lateJoinMinutes: number;
  botName: string;
  /** Automatic sends per occurrence (first try plus retries a minute apart while joining is still useful). */
  maxAttempts: number;
  retryAfterMs: number;
  tickMs: number;
}

const positive = (fallback: number) => z.coerce.number().positive().catch(fallback);
const nonNegative = (fallback: number) => z.coerce.number().min(0).catch(fallback);

export function calendarConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CalendarConfig {
  const list = (s: string | undefined) =>
    (s ?? "")
      .split(/[,;\s]+/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
  return {
    mailbox: (env.CAL_MAILBOX ?? "").trim().toLowerCase(),
    watch: [...new Set(list(env.CAL_WATCH_USERS))],
    tag: (env.CAL_TAG ?? "").trim() || "#notetaker",
    category: (env.CAL_CATEGORY ?? "").trim() || "Notetaker",
    pollMinutes: positive(5).parse(env.CAL_POLL_MINUTES || 5),
    horizonHours: positive(48).parse(env.CAL_HORIZON_HOURS || 48),
    leadMinutes: nonNegative(2).parse(env.CAL_LEAD_MINUTES || 2),
    lateJoinMinutes: nonNegative(15).parse(env.CAL_LATE_JOIN_MINUTES || 15),
    botName: (env.CAL_BOT_NAME ?? "").trim() || "Meeting Notetaker",
    maxAttempts: 3,
    retryAfterMs: 60_000,
    tickMs: 15_000,
  };
}

// ---- Graph event shape (v1.0, the fields we select) ----------------------------------------------

export interface GraphDateTime {
  dateTime: string;
  timeZone?: string;
}
export interface GraphEmail {
  emailAddress?: { name?: string; address?: string };
}
export interface GraphLocation {
  displayName?: string | null;
  locationUri?: string | null;
}
export interface GraphEvent {
  id: string;
  iCalUId?: string | null;
  seriesMasterId?: string | null;
  type?: string; // singleInstance | occurrence | exception | seriesMaster
  originalStart?: string | null;
  subject?: string | null;
  body?: { contentType?: string; content?: string } | null;
  bodyPreview?: string | null;
  location?: GraphLocation | null;
  locations?: GraphLocation[] | null;
  start: GraphDateTime;
  end: GraphDateTime;
  organizer?: GraphEmail | null;
  attendees?: (GraphEmail & { type?: string })[] | null;
  onlineMeeting?: { joinUrl?: string | null } | null;
  onlineMeetingUrl?: string | null;
  isOnlineMeeting?: boolean;
  categories?: string[] | null;
  isCancelled?: boolean;
  isOrganizer?: boolean;
  responseStatus?: { response?: string } | null;
}

export const EVENT_SELECT = [
  "id", "iCalUId", "seriesMasterId", "type", "originalStart", "subject", "body", "bodyPreview", "location", "locations",
  "start", "end", "organizer", "attendees", "onlineMeeting", "onlineMeetingUrl", "isOnlineMeeting", "categories",
  "isCancelled", "isOrganizer", "responseStatus",
].join(",");

/** Graph dateTime in UTC (Prefer: outlook.timezone="UTC") has no offset: "2026-11-25T15:00:00.0000000". */
export function graphTime(t: GraphDateTime): string {
  const raw = t.dateTime;
  const hasOffset = /[zZ]$|[+-]\d\d:?\d\d$/.test(raw);
  const ms = Date.parse(hasOffset ? raw : `${raw.replace(/(\.\d{3})\d+$/, "$1")}Z`);
  if (Number.isNaN(ms)) throw new Error(`unparseable Graph time ${raw}`);
  return new Date(ms).toISOString();
}

// ---- join links -----------------------------------------------------------------------------------

export type JoinPlatform = "teams" | "zoom" | "google_meet";
export interface JoinLink {
  platform: JoinPlatform;
  url: string;
}

const PRIORITY: JoinPlatform[] = ["teams", "zoom", "google_meet"];
const URL_RE = /https?:\/\/[^\s"'<>()[\]{}]+/gi;

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, "&")
    .replace(/&#0*58;|&#x0*3a;/gi, ":")
    .replace(/&#0*47;|&#x0*2f;/gi, "/")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

const TEAMS_HOST = /(^|\.)teams\.microsoft\.com$|(^|\.)teams\.live\.com$|(^|\.)teams\.cloud\.microsoft$/;
const ZOOM_HOST = /(^|\.)zoom\.us$|(^|\.)zoom\.com$|(^|\.)zoomgov\.com$/;

/** Recognise one URL as a meeting join link. Outlook Safe Links wrappers are unwrapped first. */
export function classifyJoinUrl(raw: string): JoinLink | null {
  let url: URL;
  try {
    url = new URL(decodeEntities(raw.trim()).replace(/[.,;:!?]+$/, ""));
  } catch {
    return null;
  }
  if (/(^|\.)safelinks\.protection\.outlook\.com$/i.test(url.hostname)) {
    const inner = url.searchParams.get("url");
    return inner ? classifyJoinUrl(inner) : null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  if (TEAMS_HOST.test(host)) {
    if (/^\/l\/meetup-join\//i.test(path) || /^\/meet\/\d{6,}/i.test(path)) return { platform: "teams", url: url.href };
    return null; // meeting options, chat links, downloads
  }
  if (ZOOM_HOST.test(host)) {
    if (/^\/(j|w|s)\/\d{9,}/i.test(path) || /^\/wc\/(join\/)?\d{9,}/i.test(path) || /^\/my\/[\w.-]+/i.test(path)) {
      return { platform: "zoom", url: url.href };
    }
    return null;
  }
  if (host === "meet.google.com") {
    const m = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:$|[/?#])/i.exec(path);
    if (m) return { platform: "google_meet", url: `https://meet.google.com/${m[1].toLowerCase()}` };
    return null;
  }
  return null;
}

/** Every recognised join link in a piece of text (HTML or plain), in order of appearance. */
export function joinLinksIn(text: string | null | undefined): JoinLink[] {
  if (!text) return [];
  const out: JoinLink[] = [];
  for (const m of decodeEntities(text).matchAll(URL_RE)) {
    const hit = classifyJoinUrl(m[0]);
    if (hit && !out.some((x) => x.url === hit.url)) out.push(hit);
  }
  return out;
}

/**
 * The link the bot should use: the Teams online meeting first, then links in the location(s), then
 * the body. Across those, Teams beats Zoom beats Google Meet; within a platform, the first seen.
 */
export function extractJoinUrl(ev: Partial<GraphEvent>): JoinLink | null {
  for (const direct of [ev.onlineMeeting?.joinUrl, ev.onlineMeetingUrl]) {
    if (direct) {
      const hit = classifyJoinUrl(direct);
      if (hit) return hit;
    }
  }
  const texts = [
    ev.location?.displayName,
    ev.location?.locationUri,
    ...(ev.locations ?? []).flatMap((l) => [l.displayName, l.locationUri]),
    ev.body?.content,
    ev.bodyPreview,
  ];
  const all = texts.flatMap((t) => joinLinksIn(t));
  for (const p of PRIORITY) {
    const hit = all.find((l) => l.platform === p);
    if (hit) return hit;
  }
  return null;
}

// ---- who counts as a candidate --------------------------------------------------------------------

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A watched user's event is in only when tagged (subject or body) or carrying the category. */
export function optedIn(ev: Partial<GraphEvent>, tag: string, category: string): boolean {
  const cat = category.trim().toLowerCase();
  if (cat && (ev.categories ?? []).some((c) => c.trim().toLowerCase() === cat)) return true;
  if (!tag) return false;
  const re = new RegExp(`(^|[^\\w#])${escapeRe(tag)}(?![\\w-])`, "i");
  return [ev.subject, ev.body?.content, ev.bodyPreview].some((t) => !!t && re.test(decodeEntities(t)));
}

/** An event in the notetaker mailbox counts when the mailbox was invited (and did not decline). */
export function mailboxInvited(ev: Partial<GraphEvent>, mailbox: string): boolean {
  if (ev.responseStatus?.response === "declined") return false;
  const mb = mailbox.toLowerCase();
  if ((ev.attendees ?? []).some((a) => a.emailAddress?.address?.toLowerCase() === mb)) return true;
  // Invited through a distribution list: the mailbox is not listed itself, but the event is in its
  // calendar and someone else organises it.
  return ev.isOrganizer === false;
}

/** Stable id for one occurrence. iCalUId is per occurrence in Graph; series instances add the original start. */
export function occurrenceId(ev: Pick<GraphEvent, "id" | "iCalUId" | "seriesMasterId" | "originalStart" | "start">): string {
  const instance = ev.seriesMasterId ? (ev.originalStart ? new Date(ev.originalStart).toISOString() : graphTime(ev.start)) : "";
  return createHash("sha256").update(`${ev.iCalUId || ev.id}|${instance}`).digest("hex").slice(0, 20);
}

export type Candidate = Omit<Occurrence, "state" | "state_at" | "attempts" | "first_seen_at" | "last_seen_at">;
export interface CalendarSource {
  kind: "mailbox" | "watch";
  user: string;
}

/** Graph event to candidate, or null when it is not one (cancelled, no join link, not opted in). */
export function toCandidate(ev: GraphEvent, source: CalendarSource, cfg: Pick<CalendarConfig, "tag" | "category" | "mailbox">): Candidate | null {
  if (ev.isCancelled || ev.type === "seriesMaster") return null;
  if (source.kind === "mailbox" ? !mailboxInvited(ev, cfg.mailbox) : !optedIn(ev, cfg.tag, cfg.category)) return null;
  const link = extractJoinUrl(ev);
  if (!link) return null;
  const org = ev.organizer?.emailAddress;
  return {
    id: occurrenceId(ev),
    sources: [source.kind === "mailbox" ? "mailbox" : `watch:${source.user}`],
    event_ids: { [source.user]: ev.id },
    ical_uid: ev.iCalUId ?? null,
    series_master_id: ev.seriesMasterId ?? null,
    subject: (ev.subject ?? "").trim() || "(no subject)",
    organiser: org?.address ? { name: org.name?.trim() || org.address, email: org.address.toLowerCase() } : null,
    start: graphTime(ev.start),
    end: graphTime(ev.end),
    attendees: (ev.attendees ?? []).length,
    platform: link.platform,
    join_url: link.url,
  };
}

// ---- the scheduler's decision -----------------------------------------------------------------------

export type Decision =
  | { action: "send" }
  | { action: "wait"; until: number }
  | { action: "miss"; reason: string }
  | { action: "none" };

export type DecideInput = Pick<Occurrence, "state" | "start" | "end" | "attempts" | "last_attempt_at"> & { no_retry?: boolean };

/**
 * What to do with one occurrence at `now`. Pure: the scheduler applies the answer.
 *  - planned: wait until start - lead; send from then until start + lateJoin (or the end, if
 *    sooner); after that it is missed (recorded as failed).
 *  - failed after a real attempt: retry a minute later while joining is still useful, up to
 *    maxAttempts in all; never after a send interrupted by a restart (no_retry).
 *  - sending / sent / skipped: nothing. Only "Send now" sends again.
 */
export function decide(o: DecideInput, now: number, cfg: Pick<CalendarConfig, "leadMinutes" | "lateJoinMinutes" | "maxAttempts" | "retryAfterMs">): Decision {
  const start = Date.parse(o.start);
  const end = Date.parse(o.end);
  const sendAt = start - cfg.leadMinutes * 60_000;
  const lastJoin = Math.min(start + cfg.lateJoinMinutes * 60_000, end);
  if (o.state === "planned") {
    if (now < sendAt) return { action: "wait", until: sendAt };
    if (now > lastJoin || now >= end) {
      return { action: "miss", reason: `missed: the scheduler did not run between ${new Date(sendAt).toISOString()} and ${new Date(lastJoin).toISOString()}` };
    }
    return { action: "send" };
  }
  if (o.state === "failed") {
    if (o.no_retry || o.attempts === 0 || o.attempts >= cfg.maxAttempts) return { action: "none" };
    if (now > lastJoin || now >= end) return { action: "none" };
    const retryAt = Math.max(sendAt, (o.last_attempt_at ? Date.parse(o.last_attempt_at) : 0) + cfg.retryAfterMs);
    if (now < retryAt) return { action: "wait", until: retryAt };
    return { action: "send" };
  }
  return { action: "none" };
}

// ---- the service ----------------------------------------------------------------------------------

/** What meta.ts records on a meeting the calendar sent the bot to. */
export interface CalendarMeta {
  event_id: string;
  organiser: Person | null;
  subject: string;
}

export type GraphFetcher = (pathOrUrl: string, init?: RequestInit) => Promise<Response>;

export interface CalendarDeps {
  /**
   * Send the bot; returns the Vexa meeting (the same function POST /api/bots uses). `existing`:
   * a bot was already in that meeting, none was sent, and `organiser` was added as its viewer.
   */
  sendBot: (url: string, botName: string, actor: Person, organiser: Person | null) => Promise<MeetingRef & { existing?: boolean }>;
  /** Record title and calendar origin on the meeting (meta.ts). */
  setMeta: (ref: MeetingRef, patch: { title?: string; calendar?: CalendarMeta }) => unknown;
  /**
   * Whether the caller may see an occurrence organised by this address (access.ts: the organiser,
   * their managers, admins). Default: everyone (sign-in off, tests).
   */
  canSeeOrganiser?: (req: { user?: { email: string; roles?: string[] } | null }, email: string | null) => boolean;
  /** Graph fetch (default: graph.ts graphFetch). Tests pass a stub. */
  graph?: GraphFetcher;
  /** Whether Graph credentials exist (default: graphConfigured()). */
  graphReady?: boolean;
  config?: CalendarConfig;
  store?: CalendarStore;
  now?: () => number;
  log?: { info: (o: unknown, msg?: string) => void; warn: (o: unknown, msg?: string) => void };
}

export class CalendarConflict extends Error {}
export class CalendarNotFound extends Error {}

type Stored = Occurrence & { no_retry?: boolean; requested_by?: Person | null };

export class CalendarService {
  readonly cfg: CalendarConfig;
  readonly store: CalendarStore;
  private readonly graph: GraphFetcher;
  private readonly now: () => number;
  private readonly graphReady: boolean;
  private readonly inflight = new Set<string>();
  private timers: NodeJS.Timeout[] = [];
  private polling: Promise<void> | null = null;
  private ticking: Promise<void> | null = null;
  lastPollAt: string | null = null;
  lastPollError: string | null = null;

  constructor(private readonly deps: CalendarDeps) {
    this.cfg = deps.config ?? calendarConfigFromEnv();
    this.store = deps.store ?? new CalendarStore();
    this.graph = deps.graph ?? graphFetch;
    this.graphReady = deps.graphReady ?? (deps.graph ? true : graphConfigured());
    this.now = deps.now ?? Date.now;
    // A send cut short by a restart may or may not have reached Vexa: never repeat it automatically.
    for (const o of this.store.list() as Stored[]) {
      if (o.state === "sending") {
        this.store.upsert({
          ...o,
          state: "failed",
          state_at: this.iso(),
          no_retry: true,
          error: "interrupted by a server restart while sending; check the Meetings tab before using Send now",
        } as Stored);
      }
    }
  }

  /** What is missing for the feature to run (empty when it is on). */
  get missing(): string[] {
    const out: string[] = [];
    if (!this.graphReady) out.push("AUTH_TENANT_ID, AUTH_CLIENT_ID and AUTH_CLIENT_SECRET (the Entra app registration, with the Calendars.Read application permission)");
    if (!this.cfg.mailbox && this.cfg.watch.length === 0) out.push("CAL_MAILBOX (the notetaker mailbox) and/or CAL_WATCH_USERS");
    return out;
  }

  get enabled(): boolean {
    return this.missing.length === 0;
  }

  health() {
    return {
      enabled: this.enabled,
      ...(this.cfg.mailbox ? { mailbox: this.cfg.mailbox } : {}),
      watched: this.cfg.watch.length,
      last_poll_at: this.lastPollAt,
    };
  }

  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  start(): void {
    if (!this.enabled || this.timers.length) return;
    void this.poll().finally(() => void this.tick());
    this.timers.push(setInterval(() => void this.tick(), this.cfg.tickMs));
    this.timers.push(setInterval(() => void this.poll(), this.cfg.pollMinutes * 60_000));
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** All calendarView pages for one user over [from, to). */
  async fetchEvents(user: string, from: number, to: number): Promise<GraphEvent[]> {
    const q = new URLSearchParams({ startDateTime: this.iso(from), endDateTime: this.iso(to), $select: EVENT_SELECT, $top: "50" });
    let next: string | null = `/v1.0/users/${encodeURIComponent(user)}/calendarView?${q.toString()}`;
    const out: GraphEvent[] = [];
    for (let page = 0; next && page < 40; page++) {
      const res = await this.graph(next, { headers: { Prefer: 'outlook.timezone="UTC", outlook.body-content-type="text"' } });
      if (!res.ok) {
        let code = "";
        try {
          code = ((await res.json()) as { error?: { code?: string } }).error?.code ?? "";
        } catch {
          /* not JSON */
        }
        throw new Error(`Graph ${res.status}${code ? ` ${code}` : ""} reading the calendar of ${user}`);
      }
      const body = (await res.json()) as { value?: GraphEvent[]; "@odata.nextLink"?: string };
      out.push(...(body.value ?? []));
      next = body["@odata.nextLink"] ?? null;
    }
    return out;
  }

  /** Read every configured calendar and reconcile the store. Concurrent calls share one run. */
  poll(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (!this.polling) this.polling = this.doPoll().finally(() => (this.polling = null));
    return this.polling;
  }

  private async doPoll(): Promise<void> {
    const now = this.now();
    const to = now + this.cfg.horizonHours * 3_600_000;
    const sources: CalendarSource[] = [
      ...(this.cfg.mailbox ? [{ kind: "mailbox" as const, user: this.cfg.mailbox }] : []),
      ...this.cfg.watch.map((user) => ({ kind: "watch" as const, user })),
    ];
    const found = new Map<string, Candidate>();
    const errors: string[] = [];
    for (const src of sources) {
      try {
        for (const ev of await this.fetchEvents(src.user, now, to)) {
          let c: Candidate | null = null;
          try {
            c = toCandidate(ev, src, this.cfg);
          } catch (err) {
            this.deps.log?.warn({ err: (err as Error).message }, "calendar: skipped an event that could not be read");
          }
          if (!c) continue;
          const prev = found.get(c.id);
          if (prev) {
            prev.sources = [...new Set([...prev.sources, ...c.sources])];
            prev.event_ids = { ...prev.event_ids, ...c.event_ids };
          } else found.set(c.id, c);
        }
      } catch (err) {
        errors.push((err as Error).message);
      }
    }

    const at = this.iso(now);
    for (const c of found.values()) {
      const prev = this.store.get(c.id) as Stored | undefined;
      // Keep the state; refresh what the calendar says (time moved, link changed, subject edited).
      if (prev) this.store.upsert({ ...prev, ...c, last_seen_at: at });
      else this.store.upsert({ ...c, state: "planned", state_at: at, attempts: 0, first_seen_at: at, last_seen_at: at });
    }
    // Planned occurrences no longer offered (cancelled, untagged, uninvited) go away, but only when
    // every calendar was read, so a Graph hiccup does not drop them. Week-old records are pruned.
    const stale: string[] = [];
    for (const o of this.store.list()) {
      const end = Date.parse(o.end);
      if (end < now - 7 * 86_400_000) stale.push(o.id);
      else if (!errors.length && o.state === "planned" && !found.has(o.id) && end > now && Date.parse(o.start) < to) stale.push(o.id);
    }
    this.store.remove(stale);
    this.lastPollAt = at;
    this.lastPollError = errors.length ? errors.join("; ") : null;
    if (errors.length) this.deps.log?.warn({ errors }, "calendar poll incomplete");
    else this.deps.log?.info({ candidates: found.size, removed: stale.length }, "calendar poll");
  }

  /** Apply decide() to every stored occurrence. Overlapping ticks share one run. */
  tick(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (!this.ticking) this.ticking = this.doTick().finally(() => (this.ticking = null));
    return this.ticking;
  }

  private async doTick(): Promise<void> {
    for (const o of this.store.list() as Stored[]) {
      if (this.inflight.has(o.id)) continue;
      const now = this.now();
      const d = decide(o, now, this.cfg);
      if (d.action === "send") await this.send(o, null).catch(() => undefined);
      else if (d.action === "miss") this.store.upsert({ ...o, state: "failed", state_at: this.iso(now), error: d.reason });
    }
  }

  private calendarUser(o: Occurrence): string {
    if (o.sources.includes("mailbox") && this.cfg.mailbox) return this.cfg.mailbox;
    return o.sources.find((s) => s.startsWith("watch:"))?.slice(6) ?? this.cfg.mailbox;
  }

  private async send(o: Stored, by: Person | null): Promise<Stored> {
    if (this.inflight.has(o.id)) throw new CalendarConflict("a send for this occurrence is already in progress");
    this.inflight.add(o.id);
    try {
      const user = this.calendarUser(o);
      const sending: Stored = {
        ...o,
        state: "sending",
        state_at: this.iso(),
        attempts: o.attempts + 1,
        last_attempt_at: this.iso(),
        ...(by ? { requested_by: by } : {}),
      };
      this.store.upsert(sending);
      try {
        const m = await this.deps.sendBot(o.join_url, this.cfg.botName, { name: "Calendar", email: user }, o.organiser);
        const ref: MeetingRef = { platform: m.platform, native_meeting_id: m.native_meeting_id, id: m.id };
        if (m.existing) {
          // Someone already sent a bot by hand: no second bot, and that meeting keeps its own title,
          // sender and owner (the organiser was added as a viewer by sendBot).
          this.deps.log?.info({ occurrence: o.id, meeting: ref, manual: Boolean(by) }, "calendar: joined the bot already in the meeting");
          return this.store.upsert({
            ...sending, state: "sent", state_at: this.iso(), sent_at: this.iso(), meeting: ref, error: undefined, no_retry: undefined,
            joined_existing: true, note: "joined the bot already in the meeting",
          } as Stored);
        }
        try {
          const event_id = o.event_ids[user] ?? Object.values(o.event_ids)[0] ?? "";
          this.deps.setMeta(ref, { title: o.subject, calendar: { event_id, organiser: o.organiser, subject: o.subject } });
        } catch (err) {
          this.deps.log?.warn({ err: (err as Error).message }, "calendar: could not record meeting meta");
        }
        this.deps.log?.info({ occurrence: o.id, meeting: ref, manual: Boolean(by) }, "calendar: bot sent");
        return this.store.upsert({ ...sending, state: "sent", state_at: this.iso(), sent_at: this.iso(), meeting: ref, error: undefined, no_retry: undefined, joined_existing: undefined, note: undefined } as Stored);
      } catch (err) {
        const error = (err as Error).message.slice(0, 300);
        this.deps.log?.warn({ occurrence: o.id, err: error }, "calendar: send failed");
        this.store.upsert({ ...sending, state: "failed", state_at: this.iso(), error } as Stored);
        throw err;
      }
    } finally {
      this.inflight.delete(o.id);
    }
  }

  private mustGet(id: string): Stored {
    const o = this.store.get(id) as Stored | undefined;
    if (!o) throw new CalendarNotFound(`no calendar occurrence ${id}`);
    return o;
  }

  skip(id: string, by: Person | null): Occurrence {
    const o = this.mustGet(id);
    if (o.state === "sending" || this.inflight.has(id)) throw new CalendarConflict("the bot is being sent right now");
    if (o.state === "sent") throw new CalendarConflict("the bot was already sent; stop it from the Meetings tab");
    return this.store.upsert({ ...o, state: "skipped", state_at: this.iso(), skipped_by: by } as Stored);
  }

  unskip(id: string): Occurrence {
    const o = this.mustGet(id);
    if (o.state !== "skipped") throw new CalendarConflict(`not skipped (it is ${o.state})`);
    // Back to planned, attempts kept: if its join window has passed, the next tick marks it missed.
    return this.store.upsert({ ...o, state: "planned", state_at: this.iso(), skipped_by: undefined } as Stored);
  }

  /** Explicit send, whatever the state: the only way to send the bot to an occurrence twice. */
  async sendNow(id: string, by: Person | null): Promise<Occurrence> {
    const o = this.mustGet(id);
    if (o.state === "sending" || this.inflight.has(id)) throw new CalendarConflict("the bot is being sent right now");
    try {
      return await this.send(o, by);
    } catch (err) {
      if (err instanceof CalendarConflict) throw err;
      return this.mustGet(id); // failed, with the error recorded
    }
  }

  /** One occurrence as the API shows it. Join links (Zoom passwords, Teams passcodes) stay server-side. */
  view(o: Occurrence, now = this.now()) {
    const { join_url: _omit, ...rest } = o as Stored;
    return {
      ...rest,
      join_at: this.iso(Date.parse(o.start) - this.cfg.leadMinutes * 60_000),
      /** A failed automatic send that the scheduler will try again. */
      will_retry: o.state === "failed" && decide(o as Stored, now, this.cfg).action !== "none",
    };
  }

  /** Occurrences for the UI, from three hours ago to the horizon. */
  upcoming() {
    const now = this.now();
    const occurrences = this.store
      .list()
      .filter((o) => Date.parse(o.end) >= now - 3 * 3_600_000)
      .map((o) => this.view(o, now));
    return {
      enabled: true as const,
      now: this.iso(now),
      mailbox: this.cfg.mailbox || null,
      watched: this.cfg.watch,
      tag: this.cfg.tag,
      category: this.cfg.category,
      lead_minutes: this.cfg.leadMinutes,
      late_join_minutes: this.cfg.lateJoinMinutes,
      horizon_hours: this.cfg.horizonHours,
      poll_minutes: this.cfg.pollMinutes,
      bot_name: this.cfg.botName,
      last_poll_at: this.lastPollAt,
      last_poll_error: this.lastPollError,
      occurrences,
    };
  }
}

// ---- routes -----------------------------------------------------------------------------------------

const OCC_ID = z.string().regex(/^[0-9a-f]{20}$/);

/**
 * GET /api/calendar/upcoming, POST /api/calendar/refresh,
 * POST /api/calendar/:occurrenceId/skip | unskip | send-now.
 * With the feature off every route answers 200 { enabled: false, missing: [...] }. Starts the
 * scheduler unless `autoStart` is false. Returns the service (index.ts reports health() in /api/health).
 */
export function registerCalendarRoutes(app: FastifyInstance, deps: CalendarDeps & { autoStart?: boolean }): CalendarService {
  const svc = new CalendarService({ ...deps, log: deps.log ?? app.log });
  const off = () => ({ enabled: false as const, missing: svc.missing });
  const person = (u: { name: string; email: string } | null | undefined): Person | null => (u ? { name: u.name, email: u.email } : null);

  type Params = { Params: { occurrenceId: string } };
  type Req = { params: { occurrenceId: string }; user?: { name: string; email: string; roles?: string[] } | null };
  const visible = (req: Pick<Req, "user">, o: Pick<Occurrence, "organiser">) => !deps.canSeeOrganiser || deps.canSeeOrganiser(req, o.organiser?.email ?? null);
  const listFor = (req: Pick<Req, "user">) => {
    const all = svc.upcoming();
    return { ...all, occurrences: all.occurrences.filter((o) => visible(req, o)) };
  };
  const action = (fn: (id: string, by: Person | null) => Occurrence | Promise<Occurrence>) => async (req: Req, reply: FastifyReply) => {
    if (!svc.enabled) return off();
    const parsed = OCC_ID.safeParse(req.params.occurrenceId);
    if (!parsed.success) return reply.status(400).send({ error: "bad occurrence id" });
    // An occurrence the caller may not see answers like one that does not exist.
    const existing = svc.store.get(parsed.data);
    if (existing && !visible(req, existing)) return reply.status(404).send({ error: `no calendar occurrence ${parsed.data}` });
    try {
      return svc.view(await fn(parsed.data, person(req.user)));
    } catch (err) {
      if (err instanceof CalendarNotFound) return reply.status(404).send({ error: err.message });
      if (err instanceof CalendarConflict) return reply.status(409).send({ error: err.message });
      throw err;
    }
  };

  app.get("/api/calendar/upcoming", async (req) => (svc.enabled ? listFor(req) : off()));
  app.post("/api/calendar/refresh", async (req) => {
    if (!svc.enabled) return off();
    await svc.poll();
    await svc.tick();
    return listFor(req);
  });
  app.post<Params>("/api/calendar/:occurrenceId/skip", action((id, by) => svc.skip(id, by)));
  app.post<Params>("/api/calendar/:occurrenceId/unskip", action((id) => svc.unskip(id)));
  app.post<Params>("/api/calendar/:occurrenceId/send-now", action((id, by) => svc.sendNow(id, by)));

  if (deps.autoStart !== false) {
    if (svc.enabled) {
      svc.start();
      app.addHook("onClose", async () => svc.stop());
      app.log.info({ mailbox: svc.cfg.mailbox || null, watched: svc.cfg.watch.length }, "calendar-driven joins on");
    } else app.log.info({ missing: svc.missing }, "calendar-driven joins off");
  }
  return svc;
}
