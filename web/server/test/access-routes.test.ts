// Route-level visibility: boots the real server (src/index.ts) as a child process with fake AUTH_*
// values against a fake Vexa and a scratch JSON data set, signs sessions with the test secret
// (session.ts) and checks every kind of route for a user, a manager, an admin, a stranger and a
// person with no role. A second boot with sign-in off checks the single-user path.
//
// The child runs in a temporary directory with an explicit environment: no .env is read, so it
// never sees the real database, Vexa key or Graph settings, and DATABASE_URL is empty
// (JSON stores). Synthetic fixtures only: invented people, meetings and text.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import WebSocket from "ws";
import { CookieSigner } from "../src/session.js";
import { CalendarStore } from "../src/calendar-store.js";
import { calendarConfigFromEnv, registerCalendarRoutes } from "../src/calendar.js";

const SERVER_DIR = resolve(import.meta.dirname, "..");
const SECRET = "test-secret-".padEnd(48, "x");
const TENANT = "00000000-0000-0000-0000-000000000001";

const P = (email: string, name: string) => ({ email, name });
const alice = P("alice@example.com", "Alice Example"); // User; reports to bob; dave reports to her
const bob = P("bob@example.com", "Bob Example"); // User in the token + Manager override
const dave = P("dave@example.com", "Dave Example"); // alice's report
const root = P("root@example.com", "Root Example"); // admin through ADMIN_EMAILS
const eve = P("eve@example.com", "Eve Example"); // User, manages nobody
const nora = P("nora@example.com", "Nora Example"); // no role at all

// 101 alice's, 102 bob's, 103 nobody's, 104 dave's (owner backfilled from sent_by).
const MEETINGS = [101, 102, 103, 104].map((id) => ({
  id,
  platform: "teams",
  native_meeting_id: String(900 + id),
  status: "completed",
  start_time: "2026-11-20T10:00:00Z",
  end_time: "2026-11-20T10:30:00Z",
}));
const nat = (id: number) => String(900 + id);

function seed(dir: string) {
  const data = join(dir, "data");
  for (const d of ["notes", "resources"]) mkdirSync(join(data, d), { recursive: true });
  writeFileSync(
    join(data, "meta.json"),
    JSON.stringify({
      "teams/1001/101": { title: "Alice's call", owner: alice },
      "teams/1002/102": { title: "Bob's call", owner: bob },
      "teams/1003/103": { title: "Nobody's call" },
      "teams/1004/104": { title: "Dave's call", sent_by: dave },
    }),
  );
  writeFileSync(
    join(data, "users.json"),
    JSON.stringify({
      users: {
        [bob.email]: { ...bob, roles_override: ["Notetaker.Manager"], token_roles: [], source: "admin", first_seen: "2026-11-01T00:00:00Z", last_seen: null },
      },
      reports: [
        { manager_email: bob.email, report_email: alice.email, source: "admin", updated_at: "2026-11-01T00:00:00Z" },
        { manager_email: alice.email, report_email: dave.email, source: "admin", updated_at: "2026-11-01T00:00:00Z" },
      ],
    }),
  );
  const cost = { calls: [], input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, usd: 0.01 };
  writeFileSync(join(data, "costs.json"), JSON.stringify({ "teams/1001/101": cost, "teams/1003/103": cost }));
  for (const id of [101, 103]) {
    writeFileSync(
      join(data, "resources", `teams__${nat(id)}__${id}.json`),
      JSON.stringify({ meeting: { platform: "teams", native_meeting_id: nat(id), id }, config: {}, started_at: "2026-11-20T10:00:00Z", ended_at: "2026-11-20T10:30:00Z", samples: [], summary: null }),
    );
  }
}

/** Fake Vexa: the meetings list, transcripts by id and stop-bot. */
async function fakeVexa(): Promise<{ server: Server; base: string; stops: string[] }> {
  const stops: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (code: number, body: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/meetings") return send(200, { meetings: MEETINGS });
    const t = /^\/transcripts\/by-id\/(\d+)$/.exec(url);
    if (req.method === "GET" && t) {
      const m = MEETINGS.find((x) => x.id === Number(t[1]));
      if (!m) return send(404, { detail: "not found" });
      return send(200, { ...m, segments: [{ segment_id: `s${m.id}`, start: 0, end: 2, text: "synthetic test words", speaker: "Speaker A", completed: true }] });
    }
    if (req.method === "DELETE" && url.startsWith("/bots/")) {
      stops.push(url);
      return send(200, { ok: true });
    }
    return send(404, { detail: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stops };
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

interface Booted {
  base: string;
  port: number;
  child: ChildProcess;
  log: string[];
}

async function boot(dir: string, vexa: string, extra: Record<string, string>): Promise<Booted> {
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot ?? "",
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir(),
    PORT: String(port),
    VEXA_API_BASE: vexa,
    VEXA_API_KEY: "test-key",
    DATABASE_URL: "",
    NOTES_ENABLED: "false",
    ANTHROPIC_API_KEY: "",
    LOG_LEVEL: "warn",
    MEETING_WATCH_MS: "600000",
    CLIENT_DIST: join(dir, "no-client"),
    TSX_TSCONFIG_PATH: join(SERVER_DIR, "tsconfig.json"),
    ...extra,
  };
  const loader = pathToFileURL(join(SERVER_DIR, "node_modules", "tsx", "dist", "esm", "index.mjs")).href;
  const child = spawn(process.execPath, ["--import", loader, join(SERVER_DIR, "src", "index.ts")], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  const log: string[] = [];
  child.stdout?.on("data", (b) => log.push(String(b)));
  child.stderr?.on("data", (b) => log.push(String(b)));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${log.join("")}`);
    try {
      if ((await fetch(`${base}/api/health`)).ok) return { base, port, child, log };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  throw new Error(`server did not start:\n${log.join("")}`);
}

/** Stop the child and wait for it: Windows keeps its working directory locked until it exits. */
async function stop(b: Booted | undefined) {
  if (!b || b.child.exitCode !== null) return;
  const exited = new Promise((r) => b.child.once("exit", r));
  b.child.kill();
  await exited;
}

const signer = new CookieSigner(SECRET, "session");
function cookie(p: { email: string; name: string }, roles: string[]): string {
  return `notetaker_session=${signer.sign({ sub: `sub-${p.email}`, name: p.name, email: p.email, roles, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
}

const SESSIONS = {
  alice: cookie(alice, ["notetaker.user"]), // lower case on purpose: roles compare case-insensitively
  bob: cookie(bob, ["Notetaker.User"]),
  root: cookie(root, []),
  eve: cookie(eve, ["Notetaker.User"]),
  nora: cookie(nora, []),
};
type Who = keyof typeof SESSIONS;

describe("routes: visibility with sign-in on", () => {
  let dir = "";
  let vexa: Awaited<ReturnType<typeof fakeVexa>>;
  let srv: Booted | undefined;
  const call = (who: Who | null, method: string, path: string, body?: unknown) =>
    fetch(`${srv!.base}${path}`, {
      method,
      headers: { ...(who ? { cookie: SESSIONS[who] } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const ids = async (who: Who) => ((await (await call(who, "GET", "/api/meetings")).json()) as { id: number }[]).map((m) => m.id).sort();
  const mp = (id: number, suffix = "") => `/teams/${nat(id)}${suffix}?m=${id}`;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "notetaker-access-test-"));
    seed(dir);
    vexa = await fakeVexa();
    srv = await boot(dir, vexa.base, {
      AUTH_CLIENT_ID: "11111111-1111-1111-1111-111111111111",
      AUTH_TENANT_ID: TENANT,
      AUTH_CLIENT_SECRET: "fake-client-secret",
      AUTH_SESSION_SECRET: SECRET,
      PUBLIC_URL: "http://localhost:1",
      AUTH_ALLOWED_DOMAIN: "example.com",
      AUTH_DEFAULT_ROLE: "none",
      ADMIN_EMAILS: root.email,
      MANAGER_SCOPE: "tree",
      // This block checks the app-role rule; "routes: manager from the org chart" checks the default.
      MANAGER_FROM_ORG_CHART: "false",
    });
  });

  after(async () => {
    await stop(srv);
    vexa?.server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test("no session: 401", async () => {
    assert.equal((await call(null, "GET", "/api/meetings")).status, 401);
    assert.equal((await call(null, "GET", "/api/me")).status, 401);
  });

  test("ownership backfill: sent_by became the owner, nothing became null", async () => {
    const meta = JSON.parse(readFileSync(join(dir, "data", "meta.json"), "utf8"));
    assert.equal(meta["teams/1004/104"].owner.email, dave.email);
    assert.equal(meta["teams/1003/103"].owner, null);
  });

  test("/api/me: roles, manager reach, synthetic nothing", async () => {
    const me = async (who: Who) => (await call(who, "GET", "/api/me")).json() as Promise<Record<string, unknown>>;
    const a = await me("alice");
    assert.deepEqual(a.roles, ["Notetaker.User"]);
    assert.equal(a.is_admin, false);
    assert.equal(a.auth_enabled, true);
    const b = await me("bob");
    assert.deepEqual(b.roles, ["Notetaker.User", "Notetaker.Manager"]);
    assert.deepEqual((b.manages as string[]).sort(), [alice.email, dave.email]);
    const r = await me("root");
    assert.equal(r.is_admin, true);
    assert.equal(r.highest_role, "Notetaker.Admin");
    const n = await call("nora", "GET", "/api/me");
    assert.equal(n.status, 200);
    assert.deepEqual((await n.json()).roles, []);
  });

  test("no role: authenticated but denied everywhere except /api/me", async () => {
    for (const path of ["/api/meetings", `/api/transcripts${mp(101)}`, "/api/costs", "/api/resources", "/api/admin/users"]) {
      assert.equal((await call("nora", "GET", path)).status, 403, path);
    }
  });

  test("/api/meetings: own, reports (tree), all for admin, none for a stranger", async () => {
    assert.deepEqual(await ids("alice"), [101]);
    assert.deepEqual(await ids("bob"), [101, 102, 104]);
    assert.deepEqual(await ids("root"), [101, 102, 103, 104]);
    assert.deepEqual(await ids("eve"), []);
  });

  test("per-meeting routes: 200 when visible, 404 (not 403) when not", async () => {
    const reads = [
      (id: number) => `/api/transcripts${mp(id)}`,
      (id: number) => `/api/export${mp(id)}`,
      (id: number) => `/api/meetings${mp(id, "/speakers")}`,
      (id: number) => `/api/meetings${mp(id, "/deliveries")}`,
    ];
    const matrix: [Who, number, number][] = [
      ["alice", 101, 200], ["alice", 102, 404], ["alice", 103, 404], ["alice", 104, 404],
      ["bob", 101, 200], ["bob", 102, 200], ["bob", 103, 404], ["bob", 104, 200],
      ["root", 101, 200], ["root", 103, 200],
      ["eve", 101, 404], ["eve", 103, 404],
    ];
    for (const [who, id, want] of matrix) {
      for (const r of reads) assert.equal((await call(who, "GET", r(id))).status, want, `${who} ${r(id)}`);
    }
    // Routes whose own answer is a 404 when there is nothing to show: a hidden meeting must say the same.
    const hidden = await call("eve", "GET", `/api/notes${mp(101)}`);
    assert.equal(hidden.status, 404);
    assert.match((await hidden.json()).error, /no teams meeting/);
    assert.equal((await call("eve", "GET", `/api/costs${mp(101)}`)).status, 404);
    assert.equal((await call("alice", "GET", `/api/costs${mp(101)}`)).status, 200);
    assert.equal((await call("eve", "GET", `/api/resources${mp(101)}`)).status, 404);
    // Without ?m= the newest call of the series is resolved first, then checked.
    assert.equal((await call("eve", "GET", `/api/transcripts/teams/${nat(101)}`)).status, 404);
    assert.equal((await call("alice", "GET", `/api/transcripts/teams/${nat(101)}`)).status, 200);
  });

  test("writes on a meeting: rename and stop-bot follow visibility", async () => {
    assert.equal((await call("eve", "PATCH", `/api/meetings${mp(101)}`, { title: "x" })).status, 404);
    assert.equal((await call("alice", "PATCH", `/api/meetings${mp(101)}`, { title: "Alice's call" })).status, 200);
    const before = vexa.stops.length;
    assert.equal((await call("eve", "DELETE", `/api/bots${mp(101)}`)).status, 404);
    assert.equal(vexa.stops.length, before, "a hidden meeting's bot is not stopped");
    assert.equal((await call("alice", "DELETE", `/api/bots${mp(101)}`)).status, 200);
    assert.equal((await call("bob", "DELETE", `/api/bots${mp(104)}`)).status, 200); // manager of the owner's manager (tree)
    assert.equal((await call("bob", "DELETE", `/api/bots${mp(103)}`)).status, 404);
  });

  test("lists: costs and resources only for visible meetings", async () => {
    const costs = async (who: Who) => Object.keys(((await (await call(who, "GET", "/api/costs")).json()) as { meetings: object }).meetings).sort();
    assert.deepEqual(await costs("alice"), ["teams/1001/101"]);
    assert.deepEqual(await costs("eve"), []);
    assert.deepEqual(await costs("root"), ["teams/1001/101", "teams/1003/103"]);
    const res = async (who: Who) => ((await (await call(who, "GET", "/api/resources")).json()) as { meetings: { meeting: { id: number } }[] }).meetings.map((r) => r.meeting.id).sort();
    assert.deepEqual(await res("alice"), [101]);
    assert.deepEqual(await res("bob"), [101]);
    assert.deepEqual(await res("root"), [101, 103]);
  });

  test("admin-only routes: admin users, unowned list", async () => {
    for (const who of ["alice", "bob", "eve"] as Who[]) {
      assert.equal((await call(who, "GET", "/api/admin/users")).status, 403, who);
      assert.equal((await call(who, "GET", "/api/admin/setup")).status, 403, who);
      assert.equal((await call(who, "GET", "/api/admin/meetings/unowned")).status, 403, who);
      assert.equal((await call(who, "PUT", `/api/admin/users/${eve.email}/roles`, { role: "Notetaker.Admin", on: true })).status, 403, who);
    }
    const list = (await (await call("root", "GET", "/api/admin/users")).json()) as { users: { email: string; manages: { email: string }[]; roles: string[] }[] };
    const b = list.users.find((u) => u.email === bob.email)!;
    assert.deepEqual(b.manages.map((m) => m.email), [alice.email]);
    assert.ok(b.roles.includes("Notetaker.Manager"));
    // Everyone who called /api/me with a session was recorded.
    assert.ok(list.users.some((u) => u.email === alice.email));
    const unowned = (await (await call("root", "GET", "/api/admin/meetings/unowned")).json()) as { id: number }[];
    assert.deepEqual(unowned.map((m) => m.id), [103]);
  });

  test("owner route: admins only; a new owner sees the meeting", async () => {
    assert.equal((await call("bob", "PATCH", `/api/meetings${mp(101, "/owner")}`, { email: bob.email })).status, 403);
    assert.equal((await call("eve", "PATCH", `/api/meetings${mp(103, "/owner")}`, { email: eve.email })).status, 403);
    assert.equal((await call("root", "PATCH", `/api/meetings${mp(103, "/owner")}`, { email: "not an address" })).status, 400);
    const r = await call("root", "PATCH", `/api/meetings${mp(103, "/owner")}`, { email: "EVE@example.com" });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).owner.email, eve.email);
    assert.deepEqual(await ids("eve"), [103]);
    assert.equal((await call("root", "PATCH", `/api/meetings${mp(103, "/owner")}`, { owner: null })).status, 200);
    assert.deepEqual(await ids("eve"), []);
  });

  test("admin overrides and reporting lines take effect at once", async () => {
    assert.equal((await call("root", "PUT", `/api/admin/users/${eve.email}/roles`, { role: "notetaker.manager", on: true })).status, 200);
    assert.equal((await call("root", "PUT", `/api/admin/users/${eve.email}/reports`, { reports: [alice.email] })).status, 200);
    assert.deepEqual(await ids("eve"), [101, 104]); // alice, and alice's report dave (tree)
    assert.equal((await call("root", "PUT", `/api/admin/users/${eve.email}/roles`, { role: "Notetaker.Manager", on: false })).status, 200);
    assert.deepEqual(await ids("eve"), []);
    assert.equal((await call("root", "PUT", `/api/admin/users/${eve.email}/roles`, { role: "Notetaker.User", on: true })).status, 400);
    assert.equal((await call("root", "PUT", `/api/admin/users/${eve.email}/reports`, { reports: ["nope"] })).status, 400);
    assert.equal((await call("root", "POST", "/api/admin/users/sync")).status, 409); // not configured
    const saved = JSON.parse(readFileSync(join(dir, "data", "users.json"), "utf8"));
    assert.ok(saved.reports.some((r: { manager_email: string; report_email: string }) => r.manager_email === eve.email && r.report_email === alice.email));
  });

  test("WebSocket: same check as refOf", async () => {
    const first = (who: Who, id: number) =>
      new Promise<{ type: string }>((res, rej) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv!.port}/ws/transcripts${mp(id)}`, { headers: { cookie: SESSIONS[who] } });
        ws.on("message", (d) => {
          res(JSON.parse(String(d)));
          ws.close();
        });
        ws.on("error", rej);
        setTimeout(() => rej(new Error("no message")), 10_000);
      });
    assert.equal((await first("alice", 101)).type, "snapshot");
    const denied = await first("eve", 101);
    assert.equal(denied.type, "error");
    assert.equal((await first("root", 103)).type, "snapshot");
  });
});

describe("routes: manager from the org chart (MANAGER_FROM_ORG_CHART default)", () => {
  let dir = "";
  let vexa: Awaited<ReturnType<typeof fakeVexa>>;
  let srv: Booted | undefined;
  const call = (who: Who, path: string) => fetch(`${srv!.base}${path}`, { headers: { cookie: SESSIONS[who] } });

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "notetaker-access-chart-"));
    seed(dir);
    vexa = await fakeVexa();
    srv = await boot(dir, vexa.base, {
      AUTH_CLIENT_ID: "11111111-1111-1111-1111-111111111111",
      AUTH_TENANT_ID: TENANT,
      AUTH_CLIENT_SECRET: "fake-client-secret",
      AUTH_SESSION_SECRET: SECRET,
      PUBLIC_URL: "http://localhost:1",
      AUTH_ALLOWED_DOMAIN: "example.com",
      AUTH_DEFAULT_ROLE: "none",
      ADMIN_EMAILS: root.email,
    });
  });

  after(async () => {
    await stop(srv);
    vexa?.server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test("a reporting line makes a manager: alice sees dave's meeting; the Admin list says why", async () => {
    const me = (await (await call("alice", "/api/me")).json()) as { roles: string[]; manages: string[] };
    assert.deepEqual(me.roles, ["Notetaker.User", "Notetaker.Manager"]);
    assert.deepEqual(me.manages, [dave.email]);
    const ids = ((await (await call("alice", "/api/meetings")).json()) as { id: number }[]).map((m) => m.id).sort();
    assert.deepEqual(ids, [101, 104]);
    await call("eve", "/api/me"); // recorded, manages nobody
    await call("root", "/api/me");
    const list = (await (await call("root", "/api/admin/users")).json()) as {
      users: { email: string; manager_reasons: string[]; active: boolean; roles: string[] }[];
      config: { manager_from_org_chart: boolean; sync_from_entra: boolean };
    };
    assert.equal(list.config.manager_from_org_chart, true);
    assert.equal(list.config.sync_from_entra, false);
    const by = (e: string) => list.users.find((u) => u.email === e)!;
    assert.deepEqual(by(alice.email).manager_reasons, ["org_chart"]);
    assert.deepEqual(by(bob.email).manager_reasons, ["override", "org_chart"]);
    assert.deepEqual(by(root.email).manager_reasons, ["admin_email"]);
    assert.deepEqual(by(eve.email).manager_reasons, []);
    assert.equal(by(alice.email).active, true);
  });
});

describe("routes: sign-in off stays single-user", () => {
  let dir = "";
  let vexa: Awaited<ReturnType<typeof fakeVexa>>;
  let srv: Booted | undefined;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "notetaker-access-off-"));
    seed(dir);
    vexa = await fakeVexa();
    srv = await boot(dir, vexa.base, { AUTH_DEFAULT_ROLE: "none" });
  });

  after(async () => {
    await stop(srv);
    vexa?.server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test("everything visible, /api/me is the synthetic admin, admin page allowed", async () => {
    const me = (await (await fetch(`${srv!.base}/api/me`)).json()) as Record<string, unknown>;
    assert.deepEqual(me, { name: "Single-user mode", email: "", roles: ["Notetaker.Admin"], token_roles: [], is_admin: true, is_manager: true, manages: [], auth_enabled: false });
    const list = (await (await fetch(`${srv!.base}/api/meetings`)).json()) as { id: number }[];
    assert.deepEqual(list.map((m) => m.id).sort(), [101, 102, 103, 104]);
    assert.equal((await fetch(`${srv!.base}/api/transcripts/teams/${nat(103)}?m=103`)).status, 200);
    assert.equal((await fetch(`${srv!.base}/api/admin/users`)).status, 200);
    assert.equal((await fetch(`${srv!.base}/api/admin/setup`)).status, 200);
  });
});

describe("calendar: occurrences follow the organiser", () => {
  test("upcoming lists, skip and send-now are limited to what the caller may see", async () => {
    const dir = mkdtempSync(join(tmpdir(), "notetaker-access-cal-"));
    const store = new CalendarStore(join(dir, "calendar.json"));
    const occ = (id: string, organiser: { name: string; email: string } | null) => ({
      id, sources: ["mailbox"], event_ids: { mailbox: `ev-${id}` }, ical_uid: null, series_master_id: null, subject: "Synthetic", organiser,
      start: new Date(Date.now() + 3_600_000).toISOString(), end: new Date(Date.now() + 5_400_000).toISOString(), attendees: 2, platform: "teams",
      join_url: "https://teams.microsoft.com/meet/1000000001?p=x", state: "planned" as const, state_at: new Date().toISOString(), attempts: 0,
      first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(),
    });
    const A = "a".repeat(20);
    const B = "b".repeat(20);
    const C = "c".repeat(20);
    store.upsert(occ(A, alice));
    store.upsert(occ(B, eve));
    store.upsert(occ(C, null));
    const app = Fastify();
    app.decorateRequest("user", null);
    app.addHook("onRequest", async (req) => {
      const e = req.headers["x-test-user"];
      req.user = typeof e === "string" ? { sub: e, name: e, email: e, roles: [] } : null;
    });
    // Visibility stub with the same shape as access.canSeeOwner: alice sees hers, root everything.
    registerCalendarRoutes(app, {
      autoStart: false,
      graphReady: true,
      store,
      config: { ...calendarConfigFromEnv({}), mailbox: "notetaker@example.com" },
      graph: async () => new Response("{}", { status: 503 }),
      sendBot: async () => ({ platform: "teams", native_meeting_id: "1", id: 1 }),
      setMeta: () => undefined,
      canSeeOrganiser: (req, email) => req.user?.email === root.email || (Boolean(email) && req.user?.email === email),
    });
    const list = async (who: string) =>
      ((await app.inject({ method: "GET", url: "/api/calendar/upcoming", headers: { "x-test-user": who } })).json() as { occurrences: { id: string }[] }).occurrences.map((o) => o.id).sort();
    assert.deepEqual(await list(alice.email), [A]);
    assert.deepEqual(await list(root.email), [A, B, C]);
    assert.equal((await app.inject({ method: "POST", url: `/api/calendar/${B}/skip`, headers: { "x-test-user": alice.email } })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/api/calendar/${C}/send-now`, headers: { "x-test-user": alice.email } })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/api/calendar/${A}/skip`, headers: { "x-test-user": alice.email } })).statusCode, 200);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * Fake Vexa that also creates bots: POST /bots adds a live meeting (status "active") keyed by the
 * Teams numeric id the server sends, and counts every create. `next409` answers the next create
 * with 409, optionally inserting someone else's live bot first (the race).
 */
async function fakeVexaWithBots() {
  const list: { id: number; platform: string; native_meeting_id: string; status: string; start_time: string }[] = [];
  const state = { creates: 0, stops: [] as string[], next409: null as null | { insert: string | null } };
  let nextId = 500;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (code: number, body: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    const url = req.url ?? "";
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method === "GET" && url === "/meetings") return send(200, { meetings: list });
      const t = /^\/transcripts\/by-id\/(\d+)$/.exec(url);
      if (req.method === "GET" && t) {
        const m = list.find((x) => x.id === Number(t[1]));
        return m ? send(200, { ...m, segments: [{ segment_id: `s${m.id}`, start: 0, end: 2, text: "synthetic test words", speaker: "Speaker A", completed: true }] }) : send(404, { detail: "not found" });
      }
      if (req.method === "POST" && url === "/bots") {
        state.creates++;
        const body = JSON.parse(raw || "{}") as { platform?: string; native_meeting_id?: string };
        if (state.next409) {
          const { insert } = state.next409;
          state.next409 = null;
          if (insert) list.push({ id: nextId++, platform: "teams", native_meeting_id: insert, status: "active", start_time: "2026-11-20T10:00:00Z" });
          return send(409, { detail: "An active bot already exists for this meeting" });
        }
        const m = { id: nextId++, platform: body.platform ?? "teams", native_meeting_id: body.native_meeting_id ?? "x", status: "requested", start_time: "2026-11-20T10:00:00Z" };
        list.push(m);
        return send(201, m);
      }
      if (req.method === "DELETE" && url.startsWith("/bots/")) {
        state.stops.push(url);
        return send(200, { ok: true });
      }
      return send(404, { detail: "not found" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state, list };
}

describe("routes: a second bot for the same meeting joins the first", () => {
  let dir = "";
  let vexa: Awaited<ReturnType<typeof fakeVexaWithBots>>;
  let srv: Booted | undefined;
  const sam = P("sam@example.com", "Sam Example"); // User, no relation to anyone
  const who = { ...SESSIONS, sam: cookie(sam, ["Notetaker.User"]) };
  const call = (w: keyof typeof who, method: string, path: string, body?: unknown) =>
    fetch(`${srv!.base}${path}`, {
      method,
      headers: { cookie: who[w], ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const link = (n: string) => `https://teams.microsoft.com/meet/${n}?p=SyntheticPass`;
  const metaOf = (key: string) => JSON.parse(readFileSync(join(dir, "data", "meta.json"), "utf8"))[key];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "notetaker-access-dup-"));
    seed(dir);
    vexa = await fakeVexaWithBots();
    srv = await boot(dir, vexa.base, {
      AUTH_CLIENT_ID: "11111111-1111-1111-1111-111111111111",
      AUTH_TENANT_ID: TENANT,
      AUTH_CLIENT_SECRET: "fake-client-secret",
      AUTH_SESSION_SECRET: SECRET,
      PUBLIC_URL: "http://localhost:1",
      AUTH_ALLOWED_DOMAIN: "example.com",
      AUTH_DEFAULT_ROLE: "none",
      ADMIN_EMAILS: root.email,
      MANAGER_FROM_ORG_CHART: "false",
    });
  });

  after(async () => {
    await stop(srv);
    vexa?.server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test("first send 201; second sender gets 200 existing, becomes a viewer, no second bot", async () => {
    const n = "1357913579135";
    const first = await call("alice", "POST", "/api/bots", { meeting_url: link(n) });
    assert.equal(first.status, 201);
    const m = (await first.json()) as { id: number; existing: boolean; owner: { email: string } };
    assert.equal(m.existing, false);
    assert.equal(m.owner.email, alice.email);
    assert.equal(vexa.state.creates, 1);

    const second = await call("eve", "POST", "/api/bots", { meeting_url: link(n) });
    assert.equal(second.status, 200);
    const j = (await second.json()) as { id: number; existing: boolean; first_sender: { email: string; name: string }; owner: { email: string }; sent_by: { email: string }; viewers: { email: string }[] };
    assert.equal(j.existing, true);
    assert.equal(j.id, m.id);
    assert.deepEqual(j.first_sender, { name: alice.name, email: alice.email });
    assert.equal(j.owner.email, alice.email, "the owner stays the first sender");
    assert.equal(j.sent_by.email, alice.email);
    assert.deepEqual(j.viewers.map((v) => v.email), [eve.email]);
    assert.equal(vexa.state.creates, 1, "no second bot was sent to Vexa");

    // Again from eve (deduped) and from alice herself (the owner is never a viewer): still one viewer.
    assert.equal((await call("eve", "POST", "/api/bots", { meeting_url: link(n) })).status, 200);
    const own = await call("alice", "POST", "/api/bots", { meeting_url: link(n) });
    assert.equal(own.status, 200);
    assert.equal(((await own.json()) as { existing: boolean }).existing, true);
    assert.equal(vexa.state.creates, 1);
    assert.deepEqual(metaOf(`teams/${n}/${m.id}`).viewers, [{ email: eve.email, name: eve.name }]);

    // The viewer reads it like the owner; a stranger still gets 404.
    const mp = (s = "") => `/teams/${n}${s}?m=${m.id}`;
    for (const path of [`/api/transcripts${mp()}`, `/api/export${mp()}`, `/api/meetings${mp("/speakers")}`]) {
      assert.equal((await call("eve", "GET", path)).status, 200, `eve ${path}`);
      assert.equal((await call("sam", "GET", path)).status, 404, `sam ${path}`);
    }
    const list = (await (await call("eve", "GET", "/api/meetings")).json()) as { id: number }[];
    assert.deepEqual(list.map((x) => x.id), [m.id]);
    assert.deepEqual(((await (await call("sam", "GET", "/api/meetings")).json()) as unknown[]).length, 0);
    // A viewer does not manage it: stopping the bot or renaming answers 403 and does nothing.
    const stops = vexa.state.stops.length;
    assert.equal((await call("eve", "DELETE", `/api/bots${mp()}`)).status, 403);
    assert.equal(vexa.state.stops.length, stops);
    assert.equal((await call("eve", "PATCH", `/api/meetings${mp()}`, { title: "x" })).status, 403);
    assert.equal((await call("sam", "DELETE", `/api/bots${mp()}`)).status, 404);
    // Viewing is not owning: bob (alice's manager) sees it through alice, not through eve.
    assert.equal((await call("bob", "GET", `/api/transcripts${mp()}`)).status, 200);
  });

  test("race: Vexa answers 409, the re-list finds the live bot, joined as viewer", async () => {
    const n = "2468024680246";
    vexa.state.next409 = { insert: n };
    const before = vexa.state.creates;
    const r = await call("sam", "POST", "/api/bots", { meeting_url: link(n) });
    assert.equal(r.status, 200);
    const j = (await r.json()) as { existing: boolean; native_meeting_id: string; first_sender: unknown; viewers: { email: string }[] };
    assert.equal(j.existing, true);
    assert.equal(j.native_meeting_id, n);
    assert.equal(j.first_sender, null, "that bot was not sent through this server");
    assert.deepEqual(j.viewers.map((v) => v.email), [sam.email]);
    assert.equal(vexa.state.creates, before + 1, "one create attempt, refused");
  });

  test("409 with no live bot to be found: a clear 409", async () => {
    vexa.state.next409 = { insert: null };
    const r = await call("sam", "POST", "/api/bots", { meeting_url: link("3692581470369") });
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: "A bot is already in this meeting" });
  });

  test("a finished call does not block a new bot", async () => {
    const n = "1357913579135";
    for (const m of vexa.list) if (m.native_meeting_id === n) m.status = "completed";
    await new Promise((r) => setTimeout(r, 50));
    const before = vexa.state.creates;
    const r = await call("eve", "POST", "/api/bots", { meeting_url: link(n) });
    assert.equal(r.status, 201);
    assert.equal(vexa.state.creates, before + 1);
  });
});
