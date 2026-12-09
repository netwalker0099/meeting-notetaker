import { test } from "node:test";
import assert from "node:assert/strict";
import type { ActionItem, Segment } from "./types.js";
import {
  UNASSIGNED,
  UNKNOWN,
  balanceOf,
  cleanSegments,
  commitmentsByPerson,
  matchOwner,
  speakerReport,
  speakerStats,
  unionSeconds,
} from "./speakers.js";

// Synthetic fixtures only: invented names and filler text.
let n = 0;
function seg(speaker: string | null, start: number, end: number, text = "one two three four", extra: Partial<Segment> = {}): Segment {
  return { segment_id: `s${n++}`, speaker, start, end, text, completed: true, ...extra };
}

test("union of intervals ignores overlap", () => {
  assert.equal(unionSeconds([{ t0: 0, t1: 10 }, { t0: 5, t1: 12 }, { t0: 20, t1: 25 }]), 17);
  assert.equal(unionSeconds([]), 0);
});

test("talk time, shares, turns, words, silence", () => {
  const r = speakerStats([
    seg("Alice Archer", 0, 10, "a b c d e"),
    seg("Alice Archer", 11, 20, "f g h"), // same turn (gap 1 s)
    seg("Bob Baker", 25, 35, "i j"),
    seg("Alice Archer", 40, 50, "k"),
  ]);
  const a = r.speakers.find((s) => s.name === "Alice Archer")!;
  const b = r.speakers.find((s) => s.name === "Bob Baker")!;
  assert.equal(a.talk_sec, 29);
  assert.equal(b.talk_sec, 10);
  assert.equal(a.turns, 2);
  assert.equal(b.turns, 1);
  assert.equal(a.words, 9);
  assert.equal(a.longest_turn_sec, 20);
  assert.equal(a.longest_turn_at_sec, 0);
  assert.equal(a.avg_turn_sec, 15);
  assert.equal(a.first_heard_sec, 0);
  assert.equal(a.last_heard_sec, 50);
  assert.ok(Math.abs(a.share + b.share - 1) < 1e-3);
  assert.equal(r.totals.span_sec, 50);
  assert.equal(r.totals.talk_sec, 39);
  assert.equal(r.totals.silence_share, 0.22);
  assert.equal(r.totals.speakers, 2);
  assert.equal(r.totals.turns, 3);
  assert.equal(r.speakers[0].name, "Alice Archer"); // biggest talker first
});

test("missing, blank and 'unknown' speakers collapse to one Unknown row, listed last", () => {
  const r = speakerStats([seg(null, 0, 30), seg("", 40, 45), seg("unknown", 50, 55), seg("Cara", 60, 62)]);
  assert.deepEqual(
    r.speakers.map((s) => s.name),
    ["Cara", UNKNOWN],
  );
  assert.equal(r.speakers[1].unknown, true);
  assert.equal(r.totals.speakers, 1);
  assert.equal(r.totals.balance.label, "single");
});

test("duplicated, overlapping and out-of-order captions", () => {
  const segs = [
    seg("Bob", 20, 30, "later words here"),
    seg("Alice", 0, 10, "hello there everyone"),
    seg("Alice", 0.4, 10, "Hello there  everyone"), // duplicate caption (same text, within 1 s)
    seg("Alice", 5, 12, "more words"), // overlaps her own segment
  ];
  const dupId = { ...segs[0], text: "later words here again" }; // same segment_id re-delivered: last wins
  const r = speakerStats([...segs, dupId]);
  const a = r.speakers.find((s) => s.name === "Alice")!;
  assert.equal(a.talk_sec, 12);
  assert.equal(a.words, 5);
  assert.equal(r.speakers.find((s) => s.name === "Bob")!.words, 4);
  assert.equal(cleanSegments(segs).length, 3);
});

test("end before start is clamped, no NaN anywhere", () => {
  const r = speakerStats([seg("A", 10, 5), seg("B", 12, Number.NaN), seg("A", 20, 22)]);
  for (const s of r.speakers) for (const v of Object.values(s)) if (typeof v === "number") assert.ok(Number.isFinite(v), `${s.name} ${v}`);
  for (const v of Object.values(r.totals)) if (typeof v === "number") assert.ok(Number.isFinite(v));
});

test("absolute times are used when every segment has them, relative to meeting start", () => {
  const t0 = Date.parse("2026-01-01T10:00:00Z");
  const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
  const r = speakerStats(
    [seg("A", 999, 1000, "x y", { absolute_start_time: iso(60), absolute_end_time: iso(70) })],
    { startMs: t0 },
  );
  assert.equal(r.speakers[0].first_heard_sec, 60);
  assert.equal(r.speakers[0].talk_sec, 10);
});

test("empty transcript", () => {
  const r = speakerStats([seg("A", 0, 1, "   ")]);
  assert.equal(r.speakers.length, 0);
  assert.equal(r.totals.silence_share, 0);
  assert.equal(r.totals.balance.label, "none");
});

test("interruption: B cuts into A's long turn and A comes back", () => {
  const r = speakerStats([
    seg("A", 0, 10, "a long point being made here"),
    seg("B", 9, 14, "sorry can I just say"),
    seg("A", 14.2, 18, "yes go on then"),
  ]);
  const a = r.speakers.find((s) => s.name === "A")!;
  const b = r.speakers.find((s) => s.name === "B")!;
  assert.equal(a.interrupted, 1);
  assert.equal(b.interrupted_others, 1);
  assert.equal(r.totals.interruptions, 1);
});

test("not interruptions: pause first, short previous turn, backchannel, Unknown, no resume", () => {
  const cases: [string, Segment[]][] = [
    ["pause before hand-over", [seg("A", 0, 10), seg("B", 11, 15, "fine by me then"), seg("A", 16, 18)]],
    ["previous turn under 5 s", [seg("A", 0, 3), seg("B", 2.5, 6, "fine by me then"), seg("A", 6, 8)]],
    ["backchannel", [seg("A", 0, 10), seg("B", 9, 10, "yeah"), seg("A", 10, 15)]],
    ["unknown speaker", [seg("A", 0, 10), seg(null, 9, 12, "fine by me then"), seg("A", 12, 15)]],
    ["A never resumes", [seg("A", 0, 10), seg("B", 9.8, 20, "my turn to speak now")]],
  ];
  for (const [name, segs] of cases) assert.equal(speakerStats(segs).totals.interruptions, 0, name);
});

test("within the 0.5 s grace counts; options are honoured", () => {
  const segs = [seg("A", 0, 10), seg("B", 10.4, 14, "fine by me then"), seg("A", 14, 16)];
  assert.equal(speakerStats(segs).totals.interruptions, 1);
  assert.equal(speakerStats(segs, { interruptGraceSec: 0.2 }).totals.interruptions, 0);
});

test("balance labels", () => {
  const row = (name: string, talk_sec: number) => ({ name, unknown: false, talk_sec });
  assert.equal(balanceOf([row("A", 50), row("B", 50)]).label, "even");
  assert.equal(balanceOf([row("A", 50), row("B", 50)]).index, 1);
  const dom = balanceOf([row("A", 80), row("B", 10), row("C", 10)]);
  assert.equal(dom.label, "dominated");
  assert.equal(dom.most?.name, "A");
  assert.equal(balanceOf([row("A", 50), row("B", 30), row("C", 5)]).label, "uneven");
  // Unknown does not count towards balance.
  assert.equal(balanceOf([row("A", 50), { name: UNKNOWN, unknown: true, talk_sec: 500 }]).label, "single");
});

// ---- owners ---------------------------------------------------------------------

const SPEAKERS = ["John Smith", "Jane Doe", "Mary-Ann O'Neil", "Doe, Peter (Contoso)", "José Álvarez"];

test("matchOwner: exact, case, accents, first name, surname, initials, last-first", () => {
  assert.deepEqual(matchOwner("John Smith", SPEAKERS), { speaker: "John Smith", by: "exact" });
  assert.deepEqual(matchOwner("john smith", SPEAKERS), { speaker: "John Smith", by: "exact" });
  assert.deepEqual(matchOwner("Jose Alvarez", SPEAKERS), { speaker: "José Álvarez", by: "exact" });
  assert.deepEqual(matchOwner("John", SPEAKERS), { speaker: "John Smith", by: "name" });
  assert.deepEqual(matchOwner("Smith", SPEAKERS), { speaker: "John Smith", by: "name" });
  assert.deepEqual(matchOwner("J. Smith", SPEAKERS), { speaker: "John Smith", by: "name" });
  assert.deepEqual(matchOwner("JS", SPEAKERS), { speaker: "John Smith", by: "initials" });
  assert.deepEqual(matchOwner("Peter Doe", SPEAKERS), { speaker: "Doe, Peter (Contoso)", by: "exact" });
  assert.deepEqual(matchOwner("Mary-Ann", SPEAKERS), { speaker: "Mary-Ann O'Neil", by: "name" });
});

test("matchOwner: ambiguous and unknown owners stay unmatched", () => {
  assert.equal(matchOwner("Doe", SPEAKERS), null); // Jane Doe and Peter Doe
  assert.equal(matchOwner("Bob", SPEAKERS), null);
  assert.equal(matchOwner("Platform team", SPEAKERS), null);
  assert.equal(matchOwner("", SPEAKERS), null);
  assert.equal(matchOwner("JD", ["Jane Doe", "John Doe"]), null);
});

const item = (text: string, owner: string | null, extra: Partial<ActionItem> = {}): ActionItem => ({
  text,
  owner,
  due: null,
  client_hint: null,
  confidence: "high",
  ...extra,
});
const keyOf = (it: ActionItem) => `k:${it.text}`;

test("commitmentsByPerson groups by matched speaker, unassigned last", () => {
  const groups = commitmentsByPerson(
    [
      item("Send the quote", "jane", { due: "Friday", client_hint: "Contoso", confidence: "medium" }),
      item("Book the engineer", "John Smith"),
      item("Check licences", null),
      item("Call the vendor", "Someone Else"),
      item("Review the runbook", "J. Smith"),
      item("Joint follow-up", "John and Jane"),
    ],
    ["John Smith", "Jane Doe", UNKNOWN],
    keyOf,
  );
  assert.deepEqual(
    groups.map((g) => [g.person, g.items.map((i) => i.text)]),
    [
      ["John Smith", ["Book the engineer", "Review the runbook", "Joint follow-up"]],
      ["Jane Doe", ["Send the quote", "Joint follow-up"]],
      [UNASSIGNED, ["Check licences", "Call the vendor"]],
    ],
  );
  const jane = groups[1].items[0];
  assert.deepEqual(jane, { key: "k:Send the quote", text: "Send the quote", owner: "jane", due: "Friday", client: "Contoso", confidence: "medium" });
  assert.equal(groups[0].matched_by, "exact");
  assert.equal(groups[1].matched_by, "name");
  assert.equal(groups[2].speaker, null);
});

test("speakerReport ties it together and tolerates no notes", () => {
  const doc = { segments: [seg("John Smith", 0, 10), seg("Jane Doe", 12, 20)], start_time: null };
  const r = speakerReport(doc, null, keyOf);
  assert.equal(r.commitments.length, 0);
  assert.equal(r.notes_kind, null);
  const withNotes = speakerReport(
    doc,
    { kind: "final", generated_at: "", model: "", summary: null, decisions: [], action_items: [item("Do it", "Jane")] },
    keyOf,
  );
  assert.equal(withNotes.commitments[0].person, "Jane Doe");
  assert.equal(withNotes.notes_kind, "final");
});

test("HTML export carries the Speakers table and Commitments by person, no scripts", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { renderExportHtml } = await import("./export.js");
  const doc = {
    id: 1,
    platform: "teams",
    native_meeting_id: "1",
    status: "completed",
    start_time: null,
    segments: [seg("John Smith", 0, 10, "<b>tag</b> words here"), seg("Jane Doe", 12, 20)],
  };
  const notes = { kind: "final" as const, generated_at: new Date(0).toISOString(), model: "m", summary: null, decisions: [], action_items: [item("Send <it>", "Jane", { due: "Monday" }), item("Orphan", "Nobody Here")] };
  const html = renderExportHtml(doc, "T", notes);
  assert.match(html, /<h2>Speakers<\/h2>/);
  assert.match(html, /<h3>Commitments by person(<span class="count">\d+<\/span>)?<\/h3>/);
  assert.match(html, /Send &lt;it&gt;.*due Monday/);
  assert.match(html, new RegExp(`${UNASSIGNED}.*Orphan.*owner: Nobody Here`));
  assert.ok(html.indexOf("Action items") < html.indexOf("<h2>Speakers</h2>"));
  assert.doesNotMatch(html, /<script|NaN/);
});

test("route: live calls recompute after the TTL window, finished calls cache, 404 without transcript", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerSpeakerRoutes } = await import("./speakers.js");
  let fetches = 0;
  let status = "active";
  const segments: Segment[] = [seg("John Smith", 0, 10)];
  const app = Fastify();
  registerSpeakerRoutes(app, {
    refOf: async (req) => ({ platform: req.params.platform, native_meeting_id: req.params.id, id: Number((req.query as { m?: string }).m) }),
    transcript: async (id) => {
      fetches++;
      return { id, platform: "teams", native_meeting_id: "1", status, segments: id === 2 ? [] : segments };
    },
    notes: () => null,
    keyOf,
    terminal: new Set(["completed"]),
  });
  const get = (m: number) => app.inject({ method: "GET", url: `/api/meetings/teams/1/speakers?m=${m}` });
  const a = await get(1);
  assert.equal(a.statusCode, 200);
  assert.equal(a.json().live, true);
  assert.equal(a.json().speakers[0].name, "John Smith");
  await get(1);
  assert.equal(fetches, 1); // within the live TTL: served from cache
  assert.equal((await get(2)).statusCode, 404);
  status = "completed";
  const b = await app.inject({ method: "GET", url: "/api/meetings/teams/1/speakers?m=3" });
  assert.equal(b.json().live, false);
  await app.inject({ method: "GET", url: "/api/meetings/teams/1/speakers?m=3" });
  assert.equal(fetches, 3);
  await app.close();
});
