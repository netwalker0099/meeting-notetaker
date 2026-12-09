// Store-level tests for the Postgres storage of calendar occurrences and hook deliveries, against a
// real Postgres (the notetaker-db container). Each run creates its own scratch database and drops
// it afterwards; it never touches the notetaker database. Skipped when no DATABASE_URL is set (in
// the environment or in web/server/.env).
// Synthetic fixtures only: invented meetings, keys and names.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "dotenv";
import pg from "pg";

const envFile = resolve(process.cwd(), ".env");
// An explicitly empty DATABASE_URL in the environment means "off", as it does for the server.
const BASE_URL = ("DATABASE_URL" in process.env ? process.env.DATABASE_URL?.trim() : existsSync(envFile) ? parse(readFileSync(envFile)).DATABASE_URL?.trim() : "") || "";
const skip = BASE_URL ? false : "DATABASE_URL is not set";

const ref = { platform: "teams", native_meeting_id: "1000000001", id: 9001 };

function occurrence(id: string, start: string, state = "planned") {
  return {
    id, sources: ["mailbox"], event_ids: { mailbox: `ev-${id}` }, ical_uid: `uid-${id}`, series_master_id: null, subject: `Test meeting ${id}`,
    organiser: { name: "Alex Example", email: "alex@example.com" }, start, end: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
    attendees: 3, platform: "teams", join_url: "https://teams.microsoft.com/meet/1000000001?p=x", state, state_at: start, attempts: 0,
    first_seen_at: start, last_seen_at: start,
  };
}

function delivery(step: string, status: string, attempt: number, at: string) {
  return { at, meeting: ref, step, status, detail: `${status} (test)`, attempt, ended_at: "2026-11-20T09:55:00.000Z" };
}

describe("postgres storage: calendar, hooks", { skip }, () => {
  let dir = "";
  let dbName = "";
  let admin: pg.Client;
  let S: typeof import("../src/storage.js");
  let cal: typeof import("../src/calendar-store.js");
  let hooks: typeof import("../src/hooks-store.js");
  let imp: typeof import("../src/storage-import.js");
  let D: typeof import("../src/db.js");
  const count = async (table: string) => Number((await D.db().query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  const silent = { info: () => {}, warn: () => {}, error: () => {} } as never;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "notetaker-pg-test-"));
    for (const d of ["notes", "resources"]) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, "calendar.json"), JSON.stringify({ a: occurrence("a", "2026-11-26T15:00:00.000Z"), b: occurrence("b", "2026-11-27T15:00:00.000Z") }));
    writeFileSync(
      join(dir, "hooks.json"),
      JSON.stringify({ entries: [delivery("final_notes", "ok", 1, "2026-11-20T10:00:00.000Z"), delivery("email", "failed", 1, "2026-11-20T10:00:05.000Z"), delivery("teams", "skipped", 1, "2026-11-20T10:00:06.000Z")] }),
    );

    dbName = `notetaker_test_${process.pid}_${Date.now() % 100000}`;
    admin = new pg.Client({ connectionString: BASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(BASE_URL);
    url.pathname = `/${dbName}`;
    // Everything below reads its configuration at import time.
    process.env.DATABASE_URL = url.toString();
    process.env.NOTES_DIR = join(dir, "notes");
    process.env.RESOURCE_DIR = join(dir, "resources");
    D = await import("../src/db.js");
    S = await import("../src/storage.js");
    cal = await import("../src/calendar-store.js");
    hooks = await import("../src/hooks-store.js");
    imp = await import("../src/storage-import.js");
    assert.equal(S.pgActive(), false, "nothing is Postgres-backed before storageReady");
    await S.storageReady({ log: silent, meetings: async () => [] });
  });

  after(async () => {
    if (D) await D.closeDb().catch(() => undefined);
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("first start imports the two files", async () => {
    assert.equal(S.pgActive(), true);
    assert.equal(await count("calendar_occurrences"), 2);
    assert.equal(await count("hook_deliveries"), 3);
    assert.deepEqual(new cal.CalendarStore().list().map((o) => o.id), ["a", "b"]);
    assert.equal(new hooks.HooksStore().last(ref, "email")?.status, "failed");
  });

  test("calendar: upsert, in-place change + save, remove write through", async () => {
    const store = new cal.CalendarStore();
    const a = store.get("a")!;
    store.upsert({ ...a, state: "sent", attempts: 1 });
    const b = store.get("b")!;
    b.attempts = 2; // changed in place, then save()
    store.save();
    store.upsert(occurrence("c", "2026-11-28T15:00:00.000Z") as never);
    store.remove(["c"]);
    await S.storageFlush();
    const rows = (await D.db().query(`SELECT id, state, body FROM calendar_occurrences ORDER BY id`)).rows;
    assert.deepEqual(rows.map((r) => [r.id, r.state]), [["a", "sent"], ["b", "planned"]]);
    assert.equal(rows[1].body.attempts, 2);
    await S.loadAll();
    assert.equal(new cal.CalendarStore().get("a")?.state, "sent");
  });

  test("hooks: append writes through in order and survives a restart", async () => {
    const store = new hooks.HooksStore();
    store.append(delivery("email", "ok", 2, "2026-11-20T10:10:00.000Z") as never);
    assert.equal(store.last(ref, "email")?.attempt, 2);
    await S.storageFlush();
    assert.equal(await count("hook_deliveries"), 4);
    await S.loadAll();
    const restarted = new hooks.HooksStore();
    assert.equal(restarted.last(ref, "email")?.status, "ok");
    assert.deepEqual(restarted.list(ref).map((e) => e.step), ["final_notes", "email", "teams", "email"]);
  });

  test("import is idempotent", async () => {
    const before = { c: await count("calendar_occurrences"), h: await count("hook_deliveries") };
    const again = await imp.importLateStores({ log: silent });
    assert.deepEqual(again.inserted, { calendar_occurrences: 0, hook_deliveries: 0 });
    const first = await imp.importJsonData({ meetings: [], log: silent });
    assert.equal(first.claude_calls + first.notes + first.resources, 0);
    assert.deepEqual({ c: await count("calendar_occurrences"), h: await count("hook_deliveries") }, before);
  });

  test("custom-file stores stay on their files", async () => {
    const f = join(dir, "own-calendar.json");
    const own = new cal.CalendarStore(f);
    own.upsert(occurrence("own", "2026-11-29T15:00:00.000Z") as never);
    assert.ok(existsSync(f));
    assert.equal(new cal.CalendarStore().get("own"), undefined);
  });
});
