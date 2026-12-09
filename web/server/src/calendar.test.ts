import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { CalendarStore, type Person } from "./calendar-store.js";
import {
  CalendarService,
  calendarConfigFromEnv,
  classifyJoinUrl,
  decide,
  extractJoinUrl,
  graphTime,
  mailboxInvited,
  occurrenceId,
  optedIn,
  toCandidate,
  type CalendarConfig,
  type GraphEvent,
} from "./calendar.js";
import type { MeetingRef } from "./ref.js";

// Synthetic fixtures only: invented people, ids and links.
const TEAMS_JOIN =
  "https://teams.microsoft.com/l/meetup-join/19%3ameeting_ZmFrZQ%40thread.v2/0?context=%7b%22Tid%22%3a%2200000000-0000-0000-0000-000000000000%22%7d";

// ---- join links ---------------------------------------------------------------------------------

test("join link: Teams onlineMeeting.joinUrl wins over links in the body", () => {
  const hit = extractJoinUrl({
    onlineMeeting: { joinUrl: TEAMS_JOIN },
    body: { content: "Zoom backup https://example.zoom.us/j/123456789?pwd=abc" },
  });
  assert.deepEqual(hit, { platform: "teams", url: TEAMS_JOIN });
});

test("join link: Teams link in an HTML body, entities decoded, meeting-options link ignored", () => {
  const html = `<p>Join: <a href="https://teams.microsoft.com/meetingOptions/?organizerId=x&amp;tenantId=y">Meeting options</a>
    <a href="https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%7d&amp;x=1">Click here to join the meeting</a></p>`;
  const hit = extractJoinUrl({ body: { contentType: "html", content: html } });
  assert.equal(hit?.platform, "teams");
  assert.equal(hit?.url, "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%7d&x=1");
});

test("join link: Teams short /meet/ link with passcode in plain text", () => {
  const hit = extractJoinUrl({ bodyPreview: "Meeting ID link: https://teams.microsoft.com/meet/2847081399690?p=AbCdEf." });
  assert.deepEqual(hit, { platform: "teams", url: "https://teams.microsoft.com/meet/2847081399690?p=AbCdEf" });
});

test("join link: Zoom with pwd in the location keeps the password", () => {
  const hit = extractJoinUrl({ location: { displayName: "https://us02web.zoom.us/j/81234567890?pwd=SeCrEt.1" }, body: { content: "agenda" } });
  assert.deepEqual(hit, { platform: "zoom", url: "https://us02web.zoom.us/j/81234567890?pwd=SeCrEt.1" });
});

test("join link: Zoom behind an Outlook Safe Links wrapper", () => {
  const wrapped = `https://nam02.safelinks.protection.outlook.com/?url=${encodeURIComponent("https://zoom.us/j/98765432100?pwd=xyz")}&data=05`;
  assert.deepEqual(classifyJoinUrl(wrapped), { platform: "zoom", url: "https://zoom.us/j/98765432100?pwd=xyz" });
});

test("join link: Google Meet in the body, normalised", () => {
  const hit = extractJoinUrl({ body: { content: "Video call link: https://meet.google.com/abc-defg-hij?authuser=0\nOr dial: +1 555" } });
  assert.deepEqual(hit, { platform: "google_meet", url: "https://meet.google.com/abc-defg-hij" });
});

test("join link: none for an in-person meeting or unrelated links", () => {
  assert.equal(extractJoinUrl({ location: { displayName: "Board room" }, body: { content: "See https://example.com/doc and https://zoom.us/download" } }), null);
  assert.equal(extractJoinUrl({}), null);
  assert.equal(classifyJoinUrl("not a url"), null);
});

test("join link: Teams beats Zoom beats Meet across location and body", () => {
  const hit = extractJoinUrl({
    location: { displayName: "https://meet.google.com/aaa-bbbb-ccc" },
    body: { content: `zoom https://zoom.us/j/111222333 then teams ${TEAMS_JOIN}` },
  });
  assert.equal(hit?.platform, "teams");
});

// ---- opt-in ---------------------------------------------------------------------------------------

test("opt-in: tag in the subject or body, any case, as a whole word", () => {
  assert.equal(optedIn({ subject: "Client review #Notetaker" }, "#notetaker", "Notetaker"), true);
  assert.equal(optedIn({ subject: "Client review", body: { content: "please record\n#notetaker" } }, "#notetaker", "Notetaker"), true);
  assert.equal(optedIn({ subject: "Client review #notetakers" }, "#notetaker", "Notetaker"), false);
  assert.equal(optedIn({ subject: "Client review" }, "#notetaker", "Notetaker"), false);
});

test("opt-in: Outlook category, case-insensitive", () => {
  assert.equal(optedIn({ subject: "Weekly", categories: ["Blue category", "notetaker"] }, "#notetaker", "Notetaker"), true);
  assert.equal(optedIn({ subject: "Weekly", categories: ["Blue category"] }, "#notetaker", "Notetaker"), false);
});

test("mailbox: invited as attendee, via a list, declined, or its own event", () => {
  const mb = "notetaker@example.com";
  const att = [{ emailAddress: { address: "Notetaker@Example.com" } }];
  assert.equal(mailboxInvited({ attendees: att, isOrganizer: false }, mb), true);
  assert.equal(mailboxInvited({ attendees: [], isOrganizer: false }, mb), true);
  assert.equal(mailboxInvited({ attendees: att, isOrganizer: false, responseStatus: { response: "declined" } }, mb), false);
  assert.equal(mailboxInvited({ attendees: [], isOrganizer: true }, mb), false);
});

test("graph time: UTC without offset, seven fractional digits", () => {
  assert.equal(graphTime({ dateTime: "2026-11-25T15:00:00.0000000", timeZone: "UTC" }), "2026-11-25T15:00:00.000Z");
});

test("occurrence id: per occurrence of a series, stable when an instance moves", () => {
  const base = { id: "e1", iCalUId: "ical-1", seriesMasterId: "m1", start: { dateTime: "2026-11-25T15:00:00" } };
  const a = occurrenceId({ ...base, originalStart: "2026-11-25T15:00:00Z" });
  const b = occurrenceId({ ...base, id: "e2", originalStart: "2026-12-02T15:00:00Z", start: { dateTime: "2026-12-02T15:00:00" } });
  const aMoved = occurrenceId({ ...base, originalStart: "2026-11-25T15:00:00Z", start: { dateTime: "2026-11-25T16:30:00" } });
  assert.notEqual(a, b);
  assert.equal(a, aMoved);
  assert.match(a, /^[0-9a-f]{20}$/);
});

// ---- decide() with a fake clock ---------------------------------------------------------------------

const CFG = { leadMinutes: 2, lateJoinMinutes: 15, maxAttempts: 3, retryAfterMs: 60_000 };
const T0 = Date.parse("2026-11-25T15:00:00Z");
const MIN = 60_000;
const occ = (over: Partial<Parameters<typeof decide>[0]> = {}) => ({
  state: "planned" as const,
  start: new Date(T0).toISOString(),
  end: new Date(T0 + 60 * MIN).toISOString(),
  attempts: 0,
  ...over,
});

test("decide: planned waits until start minus lead, then sends", () => {
  assert.deepEqual(decide(occ(), T0 - 10 * MIN, CFG), { action: "wait", until: T0 - 2 * MIN });
  assert.deepEqual(decide(occ(), T0 - 2 * MIN, CFG), { action: "send" });
  assert.deepEqual(decide(occ(), T0 - 1 * MIN, CFG), { action: "send" });
});

test("decide: late join up to 15 minutes after start, missed after", () => {
  assert.deepEqual(decide(occ(), T0 + 14 * MIN, CFG), { action: "send" });
  assert.deepEqual(decide(occ(), T0 + 15 * MIN, CFG), { action: "send" });
  assert.equal(decide(occ(), T0 + 16 * MIN, CFG).action, "miss");
  // A ten-minute meeting cannot be joined after its end.
  assert.equal(decide(occ({ end: new Date(T0 + 10 * MIN).toISOString() }), T0 + 11 * MIN, CFG).action, "miss");
});

test("decide: sent, sending and skipped never send", () => {
  for (const state of ["sent", "sending", "skipped"] as const) assert.deepEqual(decide(occ({ state, attempts: 1 }), T0, CFG), { action: "none" });
});

test("decide: failed retries a minute later, at most three attempts, never after a restart cut", () => {
  const failedAt = new Date(T0 - 2 * MIN).toISOString();
  assert.deepEqual(decide(occ({ state: "failed", attempts: 1, last_attempt_at: failedAt }), T0 - 1.5 * MIN, CFG), { action: "wait", until: T0 - MIN });
  assert.deepEqual(decide(occ({ state: "failed", attempts: 1, last_attempt_at: failedAt }), T0 - MIN, CFG), { action: "send" });
  assert.deepEqual(decide(occ({ state: "failed", attempts: 3, last_attempt_at: failedAt }), T0, CFG), { action: "none" });
  assert.deepEqual(decide(occ({ state: "failed", attempts: 1, last_attempt_at: failedAt, no_retry: true }), T0, CFG), { action: "none" });
  assert.deepEqual(decide(occ({ state: "failed", attempts: 0 }), T0, CFG), { action: "none" }); // missed
});

// ---- the service against a Graph stub ------------------------------------------------------------

function event(id: string, startIso: string, over: Partial<GraphEvent> = {}): GraphEvent {
  const end = new Date(Date.parse(startIso) + 30 * MIN).toISOString().replace("Z", "0000");
  return {
    id: `evt-${id}`,
    iCalUId: `ical-${id}`,
    subject: `Synthetic meeting ${id}`,
    start: { dateTime: startIso.replace("Z", ".0000000"), timeZone: "UTC" },
    end: { dateTime: end, timeZone: "UTC" },
    organizer: { emailAddress: { name: "Pat Example", address: "pat@example.com" } },
    attendees: [{ emailAddress: { address: "notetaker@example.com" } }, { emailAddress: { address: "sam@example.com" } }],
    isOrganizer: false,
    onlineMeeting: { joinUrl: `${TEAMS_JOIN}&n=${id}` },
    ...over,
  };
}

interface Stub {
  server: Server;
  base: string;
  events: Record<string, GraphEvent[]>;
  requests: { url: string; prefer: string | undefined }[];
}

/** A tiny Graph: calendarView per user, two events a page with @odata.nextLink. */
async function startStub(): Promise<Stub> {
  const stub = { events: {} as Record<string, GraphEvent[]>, requests: [] as Stub["requests"] } as Stub;
  stub.server = createServer((req, res) => {
    const url = new URL(req.url!, "http://stub");
    stub.requests.push({ url: req.url!, prefer: req.headers.prefer as string | undefined });
    const m = /^\/v1\.0\/users\/([^/]+)\/calendarView$/.exec(url.pathname);
    if (!m) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "NotFound" } }));
      return;
    }
    const all = stub.events[decodeURIComponent(m[1])];
    if (!all) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "ErrorAccessDenied" } }));
      return;
    }
    const skip = Number(url.searchParams.get("$skip") ?? 0);
    const page = all.slice(skip, skip + 2);
    const body: Record<string, unknown> = { value: page };
    if (skip + 2 < all.length) {
      const next = new URL(url.href.replace("http://stub", stub.base));
      next.searchParams.set("$skip", String(skip + 2));
      body["@odata.nextLink"] = next.href;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => stub.server.listen(0, "127.0.0.1", r));
  stub.base = `http://127.0.0.1:${(stub.server.address() as AddressInfo).port}`;
  return stub;
}

function harness(stub: Stub, clock: { t: number }, over: Partial<CalendarConfig> = {}, dir?: string) {
  const d = dir ?? mkdtempSync(join(tmpdir(), "cal-test-"));
  const sent: { url: string; name: string; actor: Person; organiser?: Person | null }[] = [];
  const metas: { ref: MeetingRef; patch: unknown }[] = [];
  let failNext = false;
  let existingNext = false;
  const svc = new CalendarService({
    config: { ...calendarConfigFromEnv({}), mailbox: "notetaker@example.com", ...over },
    store: new CalendarStore(join(d, "calendar.json")),
    graph: (p, init) => fetch(/^https?:/.test(p) ? p : stub.base + p, init),
    now: () => clock.t,
    sendBot: async (url, name, actor, organiser) => {
      if (failNext) {
        failNext = false;
        throw new Error("Vexa 503: busy");
      }
      if (existingNext) {
        // index.ts sendBot found a live bot already in the meeting: nothing new was sent.
        existingNext = false;
        return { platform: "teams", native_meeting_id: "manual", id: 77, existing: true };
      }
      sent.push({ url, name, actor, organiser });
      return { platform: "teams", native_meeting_id: `n${sent.length}`, id: 100 + sent.length };
    },
    setMeta: (ref, patch) => metas.push({ ref, patch }),
  });
  return { svc, sent, metas, dir: d, failOnce: () => (failNext = true), existingOnce: () => (existingNext = true) };
}

test("service: pages through calendarView, sends once at start minus lead, records meta", async (t) => {
  const stub = await startStub();
  t.after(() => stub.server.close());
  const clock = { t: T0 - 30 * MIN };
  stub.events["notetaker@example.com"] = [
    event("a", "2026-11-25T15:00:00Z"),
    event("b", "2026-11-25T17:00:00Z"),
    event("c", "2026-11-25T18:00:00Z", { onlineMeeting: null }), // no link: not a candidate
    event("d", "2026-11-25T19:00:00Z", { isCancelled: true }),
    event("e", "2026-11-26T09:00:00Z", { onlineMeeting: null, location: { displayName: "https://zoom.us/j/123456789?pwd=x" } }),
  ];
  const { svc, sent, metas, dir } = harness(stub, clock);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  await svc.poll();
  const pages = stub.requests.filter((r) => r.url.includes("calendarView"));
  assert.equal(pages.length, 3, "five events, two a page");
  assert.ok(pages.every((r) => r.prefer?.includes('outlook.timezone="UTC"')));
  assert.match(pages[0].url, /startDateTime=2026-11-25T14%3A30%3A00.000Z/);
  const up = svc.upcoming();
  assert.deepEqual(up.occurrences.map((o) => o.subject), ["Synthetic meeting a", "Synthetic meeting b", "Synthetic meeting e"]);
  assert.ok(up.occurrences.every((o) => o.state === "planned" && !("join_url" in o)));
  assert.equal(up.occurrences[2].platform, "zoom");

  await svc.tick();
  assert.equal(sent.length, 0, "too early");
  clock.t = T0 - 2 * MIN;
  await Promise.all([svc.tick(), svc.tick()]);
  await svc.tick();
  assert.equal(sent.length, 1, "exactly one send");
  assert.equal(sent[0].name, "Meeting Notetaker");
  assert.deepEqual(sent[0].actor, { name: "Calendar", email: "notetaker@example.com" });
  assert.ok(sent[0].url.endsWith("&n=a"));
  const a = svc.upcoming().occurrences[0];
  assert.equal(a.state, "sent");
  assert.deepEqual(a.meeting, { platform: "teams", native_meeting_id: "n1", id: 101 });
  assert.deepEqual(metas[0].patch, {
    title: "Synthetic meeting a",
    calendar: { event_id: "evt-a", organiser: { name: "Pat Example", email: "pat@example.com" }, subject: "Synthetic meeting a" },
  });

  // A later poll keeps the state; still no second send.
  clock.t = T0 + 5 * MIN;
  await svc.poll();
  await svc.tick();
  assert.equal(sent.length, 1);
  assert.equal(svc.upcoming().occurrences[0].state, "sent");
});

test("service: skip, unskip and send-now; send-now is the only re-send", async (t) => {
  const stub = await startStub();
  t.after(() => stub.server.close());
  const clock = { t: T0 - 30 * MIN };
  stub.events["notetaker@example.com"] = [event("a", "2026-11-25T15:00:00Z")];
  const { svc, sent, dir } = harness(stub, clock);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await svc.poll();
  const id = svc.upcoming().occurrences[0].id;
  const me = { name: "Sam Example", email: "sam@example.com" };

  assert.equal(svc.skip(id, me).state, "skipped");
  clock.t = T0 - MIN;
  await svc.tick();
  assert.equal(sent.length, 0, "skipped is not sent");
  assert.equal(svc.unskip(id).state, "planned");
  await svc.tick();
  assert.equal(sent.length, 1, "unskipped inside the window is sent");
  assert.throws(() => svc.skip(id, me), /already sent/);
  const again = await svc.sendNow(id, me);
  assert.equal(again.state, "sent");
  assert.equal(again.attempts, 2);
  assert.equal(sent.length, 2, "send now sends again");
});

test("service: failed send is retried a minute later, then left alone", async (t) => {
  const stub = await startStub();
  t.after(() => stub.server.close());
  const clock = { t: T0 - 2 * MIN };
  stub.events["notetaker@example.com"] = [event("a", "2026-11-25T15:00:00Z")];
  const h = harness(stub, clock);
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  await h.svc.poll();
  h.failOnce();
  await h.svc.tick();
  let o = h.svc.upcoming().occurrences[0];
  assert.equal(o.state, "failed");
  assert.match(o.error ?? "", /503/);
  assert.equal(o.will_retry, true);
  await h.svc.tick();
  assert.equal(h.sent.length, 0, "not before the retry delay");
  clock.t += MIN;
  await h.svc.tick();
  o = h.svc.upcoming().occurrences[0];
  assert.equal(o.state, "sent");
  assert.equal(h.sent.length, 1);
});

test("service: catch-up after a restart joins in-progress meetings, misses old ones, never repeats a cut send", async (t) => {
  const stub = await startStub();
  t.after(() => stub.server.close());
  const clock = { t: T0 - 60 * MIN };
  stub.events["notetaker@example.com"] = [
    event("early", "2026-11-25T14:30:00Z", { end: { dateTime: "2026-11-25T16:00:00.0000000" } }),
    event("now", "2026-11-25T15:00:00Z"),
    event("cut", "2026-11-25T15:05:00Z"),
  ];
  const first = harness(stub, clock);
  t.after(() => rmSync(first.dir, { recursive: true, force: true }));
  clock.t = T0 - 60 * MIN;
  await first.svc.poll(); // the server was up an hour before, saw the meetings, then went down
  const cutId = first.svc.upcoming().occurrences.find((o) => o.subject.endsWith("cut"))!.id;
  const raw = first.svc.store.get(cutId)!;
  first.svc.store.upsert({ ...raw, state: "sending", attempts: 1 }); // crash mid-send

  clock.t = T0 + 10 * MIN; // back up: "early" began 40 min ago, "now" 10 min ago
  const second = harness(stub, clock, {}, first.dir);
  await second.svc.poll();
  await second.svc.tick();
  const by = Object.fromEntries(second.svc.upcoming().occurrences.map((o) => [o.subject.replace("Synthetic meeting ", ""), o]));
  assert.equal(by.now.state, "sent", "in progress, started 10 min ago: joined");
  assert.equal(by.early.state, "failed", "started 40 min ago: missed");
  assert.match(by.early.error ?? "", /missed/);
  assert.equal(by.cut.state, "failed");
  assert.match(by.cut.error ?? "", /restart/);
  assert.equal(second.sent.length, 1);
});

test("service: watched users opt in by tag or category; shared events merge; removed events drop", async (t) => {
  const stub = await startStub();
  t.after(() => stub.server.close());
  const clock = { t: T0 - 60 * MIN };
  const shared = event("shared", "2026-11-25T15:00:00Z");
  stub.events["notetaker@example.com"] = [shared];
  stub.events["alex@example.com"] = [
    { ...shared, id: "alex-copy", isOrganizer: true, categories: ["Notetaker"] }, // also opted in by its organiser
    event("tagged", "2026-11-25T16:00:00Z", { subject: "Review #notetaker", isOrganizer: true, attendees: [] }),
    event("category", "2026-11-25T17:00:00Z", { categories: ["Notetaker"], isOrganizer: true, attendees: [] }),
    event("plain", "2026-11-25T18:00:00Z", { isOrganizer: true, attendees: [] }),
  ];
  const h = harness(stub, clock, { watch: ["alex@example.com", "nobody@example.com"] });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));

  await h.svc.poll();
  // nobody@ answers 403: the poll is incomplete, which is reported, and nothing is removed.
  assert.match(h.svc.lastPollError ?? "", /403 ErrorAccessDenied/);
  const list = h.svc.upcoming().occurrences;
  assert.deepEqual(list.map((o) => o.subject), ["Synthetic meeting shared", "Review #notetaker", "Synthetic meeting category"]);
  assert.deepEqual(list[0].sources.sort(), ["mailbox", "watch:alex@example.com"]);
  assert.deepEqual(list[0].event_ids, { "notetaker@example.com": "evt-shared", "alex@example.com": "alex-copy" });

  // Untagging an event drops it on the next complete poll; a skipped one stays skipped.
  const h2 = harness(stub, clock, { watch: ["alex@example.com"] }, h.dir);
  h2.svc.skip(list[2].id, null);
  stub.events["alex@example.com"] = stub.events["alex@example.com"].filter((e) => e.id !== "evt-tagged" && e.id !== "evt-category");
  await h2.svc.poll();
  assert.equal(h2.svc.lastPollError, null);
  assert.deepEqual(h2.svc.upcoming().occurrences.map((o) => [o.subject, o.state]), [
    ["Synthetic meeting shared", "planned"],
    ["Synthetic meeting category", "skipped"],
  ]);
});

test("candidate: watched-user event needs opt-in even with a link; recurring instances are separate", () => {
  const cfg = { tag: "#notetaker", category: "Notetaker", mailbox: "notetaker@example.com" };
  const ev = event("r", "2026-11-25T15:00:00Z", { seriesMasterId: "series-1", type: "occurrence", originalStart: "2026-11-25T15:00:00Z", iCalUId: "ical-series" });
  assert.equal(toCandidate(ev, { kind: "watch", user: "alex@example.com" }, cfg), null);
  const one = toCandidate(ev, { kind: "mailbox", user: cfg.mailbox }, cfg)!;
  const next = toCandidate({ ...ev, id: "evt-r2", originalStart: "2026-12-02T15:00:00Z", start: { dateTime: "2026-12-02T15:00:00.0000000" } }, { kind: "mailbox", user: cfg.mailbox }, cfg)!;
  assert.notEqual(one.id, next.id);
  assert.equal(one.series_master_id, "series-1");
  assert.equal(one.attendees, 2);
  assert.deepEqual(one.organiser, { name: "Pat Example", email: "pat@example.com" });
  assert.equal(toCandidate({ ...ev, type: "seriesMaster" }, { kind: "mailbox", user: cfg.mailbox }, cfg), null);
});

test("config: defaults and parsing", () => {
  const c = calendarConfigFromEnv({ CAL_WATCH_USERS: "A@x.com, b@x.com;a@x.com", CAL_LEAD_MINUTES: "0", CAL_POLL_MINUTES: "nope" });
  assert.deepEqual(c.watch, ["a@x.com", "b@x.com"]);
  assert.equal(c.leadMinutes, 0);
  assert.equal(c.pollMinutes, 5);
  assert.equal(c.horizonHours, 48);
  assert.equal(c.lateJoinMinutes, 15);
  assert.equal(c.tag, "#notetaker");
  assert.equal(c.category, "Notetaker");
  assert.equal(c.botName, "Meeting Notetaker");
});

test("service: a bot already in the meeting is joined, recorded as sent, no meta overwrite", async (t) => {
  const stub = await startStub();
  t.after(() => stub.server.close());
  const clock = { t: T0 - 30 * MIN };
  stub.events["notetaker@example.com"] = [event("a", "2026-11-25T15:00:00Z")];
  const { svc, sent, metas, dir, existingOnce } = harness(stub, clock);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await svc.poll();
  existingOnce();
  clock.t = T0 - MIN;
  await svc.tick();
  await svc.tick();
  assert.equal(sent.length, 0, "no bot sent, and no retry either");
  const o = svc.upcoming().occurrences[0];
  assert.equal(o.state, "sent");
  assert.deepEqual(o.meeting, { platform: "teams", native_meeting_id: "manual", id: 77 });
  assert.equal(o.joined_existing, true);
  assert.equal(o.note, "joined the bot already in the meeting");
  assert.equal(metas.length, 0, "the existing meeting keeps its own title, sender and owner");
});
