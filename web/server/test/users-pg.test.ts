// Postgres side of multi-user authorization (migration 003): the users store's import, write-through
// and reload, the admin-wins rule for reporting lines, the owner_email column and the owner filter
// in search. Runs against a scratch database created and dropped here (never the real database);
// skipped when no DATABASE_URL is set. Synthetic fixtures only: invented people and text.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "dotenv";
import pg from "pg";

const envFile = resolve(process.cwd(), ".env");
const BASE_URL = ("DATABASE_URL" in process.env ? process.env.DATABASE_URL?.trim() : existsSync(envFile) ? parse(readFileSync(envFile)).DATABASE_URL?.trim() : "") || "";
const skip = BASE_URL ? false : "DATABASE_URL is not set";

const A = "alice@example.com";
const B = "bob@example.com";
const C = "carol@example.com";
const D_ = "dave@example.com";

describe("postgres: users, reporting lines, owners, search filter", { skip }, () => {
  let dir = "";
  let dbName = "";
  let admin: pg.Client;
  let S: typeof import("../src/storage.js");
  let U: typeof import("../src/users.js");
  let M: typeof import("../src/meta.js");
  let Q: typeof import("../src/search.js");
  let D: typeof import("../src/db.js");
  const silent = { info: () => {}, warn: () => {}, error: () => {} } as never;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "notetaker-users-pg-"));
    for (const d of ["notes", "resources"]) mkdirSync(join(dir, d), { recursive: true });
    // A JSON-mode users file and meta file from before Postgres: both are imported.
    writeFileSync(
      join(dir, "users.json"),
      JSON.stringify({
        users: { [B]: { email: B, name: "Bob Example", roles_override: ["notetaker.manager"], token_roles: [], source: "admin", first_seen: "2026-11-01T00:00:00.000Z", last_seen: null } },
        reports: [{ manager_email: B, report_email: A, source: "admin", updated_at: "2026-11-01T00:00:00.000Z" }],
      }),
    );
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify({
        "teams/7001/71": { title: "Synthetic one", sent_by: { name: "Alice Example", email: A } },
        "teams/7002/72": { title: "Synthetic two", calendar: { event_id: "e", organiser: { name: "Carol Example", email: "Carol@Example.com" }, subject: "s" }, sent_by: { name: "Calendar", email: "notetaker@example.com" } },
        "teams/7003/73": { title: "Synthetic three" },
      }),
    );

    dbName = `notetaker_test_users_${process.pid}_${Date.now() % 100000}`;
    admin = new pg.Client({ connectionString: BASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(BASE_URL);
    url.pathname = `/${dbName}`;
    process.env.DATABASE_URL = url.toString();
    process.env.NOTES_DIR = join(dir, "notes");
    process.env.RESOURCE_DIR = join(dir, "resources");
    D = await import("../src/db.js");
    S = await import("../src/storage.js");
    U = await import("../src/users.js");
    M = await import("../src/meta.js");
    Q = await import("../src/search.js");
    await S.storageReady({ log: silent, meetings: async () => [] });
    await U.users.ready(silent);
  });

  after(async () => {
    if (D) await D.closeDb().catch(() => undefined);
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("users.json imported once; overrides canonicalised", async () => {
    const rows = (await D.db().query(`SELECT email, roles_override, source FROM users`)).rows;
    assert.deepEqual(rows, [{ email: B, roles_override: ["Notetaker.Manager"], source: "admin" }]);
    assert.deepEqual(U.users.reportsOf(B), [A]);
    await U.users.ready(silent); // second start: tables not empty, no re-import
    assert.equal(Number((await D.db().query(`SELECT count(*) AS n FROM users`)).rows[0].n), 1);
  });

  test("sign-in, overrides and admin reporting lines write through and survive a reload", async () => {
    U.users.signIn({ email: "Alice@Example.com", name: "Alice Example", roles: ["Notetaker.User"] });
    U.users.setOverride(C, "Notetaker.Admin", true);
    U.users.setReports(C, [D_, A]);
    await S.storageFlush();
    await U.users.reload();
    assert.deepEqual(U.users.get(A)?.token_roles, ["Notetaker.User"]);
    assert.ok(U.users.get(A)?.last_seen);
    assert.deepEqual(U.users.overrides(C), ["Notetaker.Admin"]);
    assert.deepEqual(U.users.reportsOf(C).sort(), [A, D_]);
    assert.deepEqual(U.users.managersOf(A).sort(), [B, C]);
  });

  test("entra sync: adds and removes its own rows, never touches an admin-edited manager", async () => {
    const pairs = [
      { manager: { email: B, name: "Bob Example" }, report: { email: D_, name: "Dave Example" } }, // B's list is admin-edited: ignored
      { manager: { email: D_, name: "Dave Example" }, report: { email: "erin@example.com", name: "Erin Example" } },
    ];
    assert.equal(U.users.applyEntra(pairs), 1);
    assert.deepEqual(U.users.reportsOf(B), [A]);
    assert.deepEqual(U.users.reportsOf(D_), ["erin@example.com"]);
    assert.equal(U.users.get("erin@example.com")?.source, "entra");
    // Next run without that pair: the entra row goes, admin rows stay.
    assert.equal(U.users.applyEntra([]), 0);
    await S.storageFlush();
    await U.users.reload();
    assert.deepEqual(U.users.reportsOf(D_), []);
    assert.deepEqual(U.users.reportsOf(B), [A]);
    const sources = (await D.db().query(`SELECT DISTINCT source FROM user_reports`)).rows.map((r) => r.source);
    assert.deepEqual(sources, ["admin"]);
  });

  test("entra org chart sync over Graph: one paged read, job title, department and active flag survive a reload", async () => {
    const calls: string[] = [];
    const u = (id: string, name: string, manager: string | null) => ({
      id: `id-${id}`,
      displayName: name,
      mail: `${id}@example.com`,
      userPrincipalName: `${id}@example.com`,
      jobTitle: "Synthetic title",
      department: "Synthetic dept",
      userType: "Member",
      accountEnabled: true,
      manager: manager ? { id: `id-${manager}`, mail: `${manager}@example.com` } : null,
    });
    const graph = async (path: string) => {
      calls.push(path);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      if (path.includes("skiptoken")) return json({ value: [u("erin", "Erin Example", "frank")] });
      return json({ value: [u("frank", "Frank Example", null)], "@odata.nextLink": "https://graph.microsoft.com/v1.0/users?$skiptoken=p2" });
    };
    const r = await U.syncFromEntra(U.users, graph, { domain: "example.com" });
    assert.equal(calls.length, 2);
    assert.equal(r.people, 2);
    assert.deepEqual(U.users.reportsOf("frank@example.com"), ["erin@example.com"]);
    // Alice (signed in) is missing from the directory: inactive. Bob was added by an admin: never
    // deactivated by the sync. Admin lines stay.
    assert.equal(U.users.get(A)?.active, false);
    assert.equal(U.users.get(B)?.active, true);
    assert.deepEqual(U.users.reportsOf(B), [A]);
    await S.storageFlush();
    await U.users.reload();
    assert.equal(U.users.get("erin@example.com")?.job_title, "Synthetic title");
    assert.equal(U.users.get("erin@example.com")?.department, "Synthetic dept");
    assert.equal(U.users.get(A)?.active, false);
    assert.equal(U.users.get("frank@example.com")?.active, true);
    assert.deepEqual(U.users.reportsOf("frank@example.com"), ["erin@example.com"]);
  });

  test("meta: owner backfill (organiser, sent_by, null) and the owner_email column", async () => {
    // The import put meta.json into meetings.meta; the backfill sets owner and the column.
    const r = M.meta.backfillOwners();
    assert.deepEqual(r, { set: 2, unowned: 1 });
    assert.deepEqual(M.meta.backfillOwners(), { set: 0, unowned: 0 }, "idempotent");
    await S.storageFlush();
    const rows = (await D.db().query(`SELECT vexa_id, owner_email FROM meetings ORDER BY vexa_id`)).rows;
    assert.deepEqual(rows, [
      { vexa_id: 71, owner_email: A },
      { vexa_id: 72, owner_email: "carol@example.com" },
      { vexa_id: 73, owner_email: null },
    ]);
    M.meta.set({ platform: "teams", native_meeting_id: "7003", id: 73 }, { owner: { email: "DAVE@example.com", name: "Dave Example" } });
    await S.storageFlush();
    assert.equal((await D.db().query(`SELECT owner_email FROM meetings WHERE vexa_id = 73`)).rows[0].owner_email, D_);
    M.meta.set({ platform: "teams", native_meeting_id: "7003", id: 73 }, { owner: null });
    await S.storageFlush();
    assert.equal((await D.db().query(`SELECT owner_email FROM meetings WHERE vexa_id = 73`)).rows[0].owner_email, null);
  });

  test("search: owner filter in SQL; unowned only without a filter", async () => {
    const q = D.db();
    for (const id of [71, 72, 73]) {
      await q.query(
        `INSERT INTO transcripts (platform, native_meeting_id, vexa_id, seg_index, segment_id, speaker, start_s, end_s, text) VALUES ('teams', $1, $2, 0, 's', 'Speaker A', 0, 1, 'the zebra budget review')`,
        [String(7000 + id - 70), id],
      );
    }
    const hits = async (owners: string[] | null) =>
      (await Q.search({ q: "zebra", from: null, to: null, kind: "all", limit: 25, owners })).results.map((r) => r.meeting.id).sort();
    assert.deepEqual(await hits(null), [71, 72, 73]);
    assert.deepEqual(await hits([A]), [71]);
    assert.deepEqual(await hits([A, "carol@example.com"]), [71, 72]);
    assert.deepEqual(await hits([]), []);
  });
});
