/**
 * End-to-end check of calendar-driven joins without Microsoft 365 or Vexa: a Graph stub serves
 * synthetic calendarView pages, a fake sendBot records calls instead of sending a bot, and the real
 * calendar routes plus the built client are served on CAL_E2E_PORT (default 8805).
 *
 *   npx tsx tools/calendar-e2e.ts            (from web/server; build the client first)
 *
 * GET /test/sent lists the fake sends. Nothing here talks to Vexa or Graph. Synthetic data only.
 */
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { CalendarStore, type Person } from "../src/calendar-store.js";
import { calendarConfigFromEnv, registerCalendarRoutes, type CalendarMeta, type GraphEvent } from "../src/calendar.js";
import type { MeetingRef } from "../src/ref.js";

const PORT = Number(process.env.CAL_E2E_PORT ?? 8805);
const MAILBOX = "notetaker@example.com";
const WATCHED = "alex@example.com";
const MIN = 60_000;
const t0 = Date.now();

const gtime = (ms: number) => ({ dateTime: new Date(ms).toISOString().replace("Z", "0000"), timeZone: "UTC" });
function ev(id: string, startMs: number, minutes: number, over: Partial<GraphEvent> = {}): GraphEvent {
  return {
    id: `evt-${id}`,
    iCalUId: `ical-${id}`,
    subject: `Synthetic ${id}`,
    start: gtime(startMs),
    end: gtime(startMs + minutes * MIN),
    organizer: { emailAddress: { name: "Pat Example", address: "pat@example.com" } },
    attendees: [{ emailAddress: { address: MAILBOX } }, { emailAddress: { address: "sam@example.com" } }, { emailAddress: { address: "lee@example.com" } }],
    isOrganizer: false,
    onlineMeeting: { joinUrl: `https://teams.microsoft.com/l/meetup-join/19%3ameeting_${id}%40thread.v2/0?context=%7b%7d` },
    ...over,
  };
}

const calendars: Record<string, GraphEvent[]> = {
  [MAILBOX]: [
    ev("in-progress client call", t0 - 5 * MIN, 30, { subject: "Client onboarding (started 5 min ago)" }),
    ev("soon", t0 + 2 * MIN + 40_000, 30, { subject: "Quarterly review, joins in ~40 s" }),
    ev("zoom", t0 + 60 * MIN, 45, { subject: "Vendor call on Zoom", onlineMeeting: null, location: { displayName: "https://us02web.zoom.us/j/81234567890?pwd=SyntheticPwd" } }),
    ev("weekly-1", t0 + 26 * 60 * MIN, 30, { subject: "Weekly standup", seriesMasterId: "series-weekly", type: "occurrence", originalStart: new Date(t0 + 26 * 60 * MIN).toISOString(), onlineMeeting: null, body: { contentType: "text", content: "Join: https://meet.google.com/abc-defg-hij" } }),
    ev("no link", t0 + 90 * MIN, 30, { subject: "In-person lunch", onlineMeeting: null, location: { displayName: "Board room" } }),
  ],
  [WATCHED]: [
    ev("tagged", t0 + 3 * 60 * MIN, 30, { subject: "Project kickoff #notetaker", organizer: { emailAddress: { name: "Alex Example", address: WATCHED } }, isOrganizer: true, attendees: [{ emailAddress: { address: "sam@example.com" } }] }),
    ev("untagged", t0 + 4 * 60 * MIN, 30, { subject: "Private 1:1", organizer: { emailAddress: { name: "Alex Example", address: WATCHED } }, isOrganizer: true }),
  ],
};

// ---- Graph stub: calendarView, two events a page, with @odata.nextLink ----
let graphCalls = 0;
const stub = createServer((req, res) => {
  graphCalls++;
  const url = new URL(req.url!, "http://stub");
  const m = /^\/v1\.0\/users\/([^/]+)\/calendarView$/.exec(url.pathname);
  const all = m ? calendars[decodeURIComponent(m[1])] : undefined;
  if (!all) return void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "ErrorItemNotFound" } }));
  if (!String(req.headers.prefer ?? "").includes('outlook.timezone="UTC"')) return void res.writeHead(400).end("missing Prefer");
  const skip = Number(url.searchParams.get("$skip") ?? 0);
  const body: Record<string, unknown> = { value: all.slice(skip, skip + 2) };
  if (skip + 2 < all.length) {
    url.searchParams.set("$skip", String(skip + 2));
    body["@odata.nextLink"] = `${stubBase}${url.pathname}?${url.searchParams}`;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
const stubBase = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

// ---- fake Vexa side ----
const sent: { at: string; url: string; bot_name: string; actor: Person; meeting: MeetingRef }[] = [];
const metas = new Map<number, { title?: string; calendar?: CalendarMeta; sent_by?: Person }>();

const app = Fastify({ logger: { level: "info" } });
app.decorateRequest("user", null);
const svc = registerCalendarRoutes(app, {
  config: { ...calendarConfigFromEnv({ CAL_MAILBOX: MAILBOX, CAL_WATCH_USERS: WATCHED }), tickMs: 5000 },
  store: new CalendarStore(join(mkdtempSync(join(tmpdir(), "cal-e2e-")), "calendar.json")),
  graph: (p, init) => fetch(/^https?:/.test(p) ? p : stubBase + p, init),
  sendBot: async (url, bot_name, actor) => {
    const meeting = { platform: url.includes("zoom") ? "zoom" : url.includes("meet.google") ? "google_meet" : "teams", native_meeting_id: `fake${sent.length + 1}`, id: 9000 + sent.length + 1 };
    sent.push({ at: new Date().toISOString(), url: url.replace(/pwd=[^&]+/, "pwd=***"), bot_name, actor, meeting });
    metas.set(meeting.id, { sent_by: actor });
    app.log.info({ meeting, actor }, "FAKE sendBot called (no bot sent)");
    return meeting;
  },
  setMeta: (ref, patch) => metas.set(ref.id, { ...metas.get(ref.id), ...patch }),
});

app.get("/api/health", async () => ({ ok: true, notes: true, spend: { date: "", today_usd: 0, cap_usd: 5, calls: 0, exhausted: false }, auth: { enabled: false }, calendar: svc.health() }));
app.get("/api/me", async (_req, reply) => reply.status(404).send({ error: "sign-in is not configured on this server" }));
app.get("/api/meetings", async () =>
  sent
    .map((s) => ({ ...s.meeting, status: "requested", start_time: s.at, ...metas.get(s.meeting.id), cost_usd: 0 }))
    .reverse(),
);
app.get("/api/resources", async () => ({ config: { tag: "e2e" }, meetings: [] }));
app.get("/test/sent", async () => ({ sent, graph_calls: graphCalls }));

const dist = resolve(process.cwd(), "../client/dist");
await app.register(fastifyStatic, { root: dist, prefix: "/" });
await app.listen({ port: PORT, host: "127.0.0.1" });
app.log.info({ stub: stubBase, port: PORT }, "calendar e2e harness up (Graph stub, fake sendBot)");
