// Whole-tenant org chart sync (users.ts): page parsing, domain filtering, query fallback, inactive
// people, the admin-wins rule and the implicit Manager role it feeds (access.ts). JSON mode in a
// scratch directory; Graph is a stub. Synthetic people and addresses only.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessConfigFromEnv, managerReasons, rolesOf, ROLE, visibleOwners } from "./access.js";

// users.ts builds its default store from NOTES_DIR at import: point it at scratch first.
const dir = mkdtempSync(join(tmpdir(), "notetaker-users-sync-"));
process.env.NOTES_DIR = join(dir, "notes");
let U: typeof import("./users.js");
before(async () => {
  U = await import("./users.js");
});
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
const fresh = () => new U.UsersStore(join(dir, `users-${++n}.json`));
const DOM = "example.com";

type G = Record<string, unknown>;
const person = (id: string, name: string, manager?: string | null, extra: G = {}): G => ({
  id: `id-${id}`,
  displayName: name,
  mail: `${id}@example.com`,
  userPrincipalName: `${id}@example.com`,
  jobTitle: `${name} title`,
  department: "Synthetic Dept",
  userType: "Member",
  accountEnabled: true,
  manager: manager ? { id: `id-${manager}`, mail: `${manager}@example.com`, userPrincipalName: `${manager}@example.com`, displayName: manager } : null,
  ...extra,
});
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

/** Graph stub: two pages for the plain query (or the given form), recording every call. */
function twoPages(page1: G[], page2: G[], opts: { reject?: ("plain" | "advanced")[] } = {}) {
  const calls: { path: string; headers: Headers }[] = [];
  const graph = async (path: string, init?: RequestInit) => {
    calls.push({ path, headers: new Headers(init?.headers) });
    if (path.startsWith("https://graph.microsoft.com/next")) return json({ value: page2 });
    const advanced = path.includes("$count=true");
    const filtered = path.includes("$filter=");
    if (filtered && !advanced && opts.reject?.includes("plain")) return json({ error: { code: "Request_UnsupportedQuery", message: "unsupported" } }, 400);
    if (advanced && opts.reject?.includes("advanced")) return json({ error: { code: "Request_UnsupportedQuery", message: "unsupported" } }, 400);
    return json({ value: page1, "@odata.nextLink": "https://graph.microsoft.com/next?$skiptoken=x" });
  };
  return { graph, calls };
}

const ORG = {
  p1: [
    person("ceo", "Ceo Example"),
    person("boss", "Boss Example", "ceo"),
    person("lead", "Lead Example", "boss"),
    person("guest", "Guest Example", "boss", { userType: "Guest", mail: "guest@other.test", userPrincipalName: "guest_other.test#EXT#@example.com" }),
    person("outsider", "Outsider", "boss", { mail: "outsider@other.test", userPrincipalName: "outsider@other.test" }),
  ],
  p2: [
    person("dev", "Dev Example", "lead"),
    person("off", "Off Example", "lead", { accountEnabled: false }),
    { "@odata.type": "#microsoft.graph.orgContact", mail: "contact@example.com" },
    person("alias", "Alias Example", "lead", { mail: "alias@example.com", userPrincipalName: "alias.upn@example.com" }),
  ],
};

test("query: one paged read, the documented filter, select and expand", () => {
  const q = U.directoryQuery("plain");
  assert.match(q, /^\/v1\.0\/users\?/);
  assert.ok(decodeURIComponent(q).includes("$filter=userType eq 'Member' and accountEnabled eq true"));
  assert.ok(q.includes("$select=id,displayName,mail,userPrincipalName,jobTitle,department"));
  assert.ok(decodeURIComponent(q).includes("$expand=manager($select=id,mail,userPrincipalName,displayName)"));
  assert.ok(q.includes("$top=999"));
  assert.ok(U.directoryQuery("advanced").includes("$count=true"));
  assert.ok(!U.directoryQuery("client").includes("$filter"));
});

test("parse: two pages, domain filter, guests, disabled accounts and org contacts dropped", () => {
  const people = U.parseDirectory([{ value: ORG.p1 as never }, { value: ORG.p2 as never }], DOM);
  assert.deepEqual(people.map((p) => p.email).sort(), ["alias@example.com", "boss@example.com", "ceo@example.com", "dev@example.com", "lead@example.com"]);
  const dev = people.find((p) => p.email === "dev@example.com")!;
  assert.equal(dev.manager, "lead@example.com");
  assert.equal(dev.job_title, "Dev Example title");
  assert.equal(dev.department, "Synthetic Dept");
  assert.equal(people.find((p) => p.email === "ceo@example.com")!.manager, null);
  assert.equal(people.find((p) => p.email === "alias@example.com")!.alt, "alias.upn@example.com");
});

test("sync: two pages, people and lines stored as entra, one call per page", async () => {
  const s = fresh();
  const { graph, calls } = twoPages(ORG.p1, ORG.p2);
  const r = await U.syncFromEntra(s, graph, { domain: DOM });
  assert.equal(calls.length, 2);
  assert.equal(r.mode, "plain");
  assert.equal(r.people, 5);
  assert.equal(r.lines, 4); // ceo>boss, boss>lead, lead>dev, lead>alias
  assert.deepEqual(s.reportsOf("lead@example.com").sort(), ["alias@example.com", "dev@example.com"]);
  assert.equal(s.get("dev@example.com")?.source, "entra");
  assert.equal(s.get("dev@example.com")?.job_title, "Dev Example title");
  assert.equal(s.get("dev@example.com")?.active, true);
  assert.equal(s.get("guest@other.test"), undefined);
  assert.equal(s.get("off@example.com"), undefined);
  // A second identical run changes nothing.
  const again = await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  assert.equal(again.changed, 0);
});

test("sync: a rejected filter falls back to the advanced form, then to client-side filtering", async () => {
  const adv = twoPages(ORG.p1, ORG.p2, { reject: ["plain"] });
  const r1 = await U.syncFromEntra(fresh(), adv.graph, { domain: DOM });
  assert.equal(r1.mode, "advanced");
  assert.equal(adv.calls[1].headers.get("ConsistencyLevel"), "eventual");
  assert.equal(r1.people, 5);
  const cli = twoPages(ORG.p1, ORG.p2, { reject: ["plain", "advanced"] });
  const r2 = await U.syncFromEntra(fresh(), cli.graph, { domain: DOM });
  assert.equal(r2.mode, "client");
  assert.equal(r2.people, 5); // guests and disabled accounts still dropped here
  // The remembered form is tried first.
  const again = twoPages(ORG.p1, ORG.p2);
  await U.syncFromEntra(fresh(), again.graph, { domain: DOM, mode: "client" });
  assert.ok(!again.calls[0].path.includes("$filter"));
});

test("sync: a non-400 failure or an empty domain changes nothing", async () => {
  const s = fresh();
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  const before = JSON.stringify(s.reportRows());
  await assert.rejects(U.syncFromEntra(s, async () => json({ error: { code: "Authorization_RequestDenied" } }, 403), { domain: DOM }), /Graph 403 on \/users: Authorization_RequestDenied/);
  await assert.rejects(U.syncFromEntra(s, twoPages([], []).graph, { domain: DOM }), /nobody in @example\.com/);
  assert.equal(JSON.stringify(s.reportRows()), before);
  assert.ok(s.list().every((u) => u.active !== false));
});

test("inactive: removed or disabled people lose entra lines, keep admin lines, never gain visibility", async () => {
  const s = fresh();
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  s.signIn({ email: "alias.upn@example.com", name: "Alias Example" }); // signs in with the UPN
  s.setReports("ceo@example.com", ["dev@example.com"]); // an admin line to dev
  // dev leaves: gone from the directory. lead is disabled.
  const p2 = ORG.p2.filter((p) => p.id !== "id-dev");
  const p1 = ORG.p1.map((p) => (p.id === "id-lead" ? { ...p, accountEnabled: false } : p));
  const r = await U.syncFromEntra(s, twoPages(p1, p2).graph, { domain: DOM });
  assert.equal(s.get("dev@example.com")?.active, false);
  assert.equal(s.get("lead@example.com")?.active, false);
  assert.ok(s.get("dev@example.com"), "marked inactive, not deleted");
  assert.equal(s.get("alias.upn@example.com")?.active, true, "the UPN of a present person counts as present");
  assert.deepEqual(s.reportsOf("lead@example.com"), [], "entra lines of an inactive manager go");
  assert.deepEqual(s.reportsOf("boss@example.com"), [], "the line to an inactive report goes");
  assert.deepEqual(s.reportsOf("ceo@example.com"), ["dev@example.com"], "the admin line stays");
  assert.ok(r.changed >= 4);
  const cfg = accessConfigFromEnv({}, true);
  assert.deepEqual(rolesOf({ email: "dev@example.com", roles: ["Notetaker.Manager"] }, s, cfg), [], "inactive: no role at all");
  assert.deepEqual(visibleOwners({ email: "lead@example.com", roles: ["Notetaker.User"] }, s, cfg), new Set());
  // ceo's only report is inactive: not a manager through the org chart.
  assert.deepEqual(managerReasons({ email: "ceo@example.com" }, s, cfg), []);
  assert.ok(rolesOf({ email: "lead@example.com" }, s, { ...cfg, adminEmails: new Set(["lead@example.com"]) }).includes(ROLE.admin), "ADMIN_EMAILS still works");
  // dev comes back: active again, entra line restored.
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  assert.equal(s.get("dev@example.com")?.active, true);
  assert.deepEqual(s.reportsOf("lead@example.com").sort(), ["alias@example.com", "dev@example.com"]);
});

test("admin wins: a manager whose list an admin saved keeps it across syncs", async () => {
  const s = fresh();
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  s.setReports("lead@example.com", ["ceo@example.com"]);
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  assert.deepEqual(s.reportsOf("lead@example.com"), ["ceo@example.com"]);
  assert.ok(s.reportRows().filter((r) => r.manager_email === "lead@example.com").every((r) => r.source === "admin"));
  // Clearing the admin list hands the manager back to the sync.
  s.setReports("lead@example.com", []);
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  assert.deepEqual(s.reportsOf("lead@example.com").sort(), ["alias@example.com", "dev@example.com"]);
});

test("manager from org chart: on by default, off keeps the app-role rule; tree visibility", async () => {
  const s = fresh();
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  const onCfg = accessConfigFromEnv({}, true);
  const offCfg = accessConfigFromEnv({ MANAGER_FROM_ORG_CHART: "false" }, true);
  const boss = { email: "boss@example.com", roles: ["Notetaker.User"] };
  assert.deepEqual(rolesOf(boss, s, onCfg), [ROLE.user, ROLE.manager]);
  assert.deepEqual(managerReasons(boss, s, onCfg), ["org_chart"]);
  assert.deepEqual(rolesOf(boss, s, offCfg), [ROLE.user]);
  assert.deepEqual(managerReasons(boss, s, offCfg), []);
  assert.deepEqual([...(visibleOwners(boss, s, onCfg) as Set<string>)].sort(), ["alias@example.com", "boss@example.com", "dev@example.com", "lead@example.com"]);
  assert.deepEqual(rolesOf({ email: "dev@example.com" }, s, onCfg), [ROLE.user], "no reports: not a manager");
});

test("JSON file keeps job title, department and the active flag across a restart", async () => {
  const file = join(dir, "restart.json");
  const s = new U.UsersStore(file);
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2.filter((p) => p.id !== "id-dev")).graph, { domain: DOM });
  const t = new U.UsersStore(file);
  assert.equal(t.get("dev@example.com")?.active, false);
  assert.equal(t.get("lead@example.com")?.department, "Synthetic Dept");
  assert.equal(t.isActive("nobody@example.com"), true, "unknown people are active");
});

test("guard: more than 20% (and at least 3) missing deactivates nobody and keeps their lines", async () => {
  const s = fresh();
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  // A partial answer: only ceo and boss come back (3 of 5 active people missing).
  const r = await U.syncFromEntra(s, twoPages(ORG.p1.filter((p) => p.id === "id-ceo" || p.id === "id-boss"), []).graph, { domain: DOM });
  assert.equal(r.deactivation_skipped, 3);
  assert.ok(s.list().every((u) => u.active !== false), "nobody deactivated");
  assert.deepEqual(s.reportsOf("lead@example.com").sort(), ["alias@example.com", "dev@example.com"], "lines of the missing people stay");
  assert.deepEqual(s.reportsOf("boss@example.com"), ["lead@example.com"]);
  // A higher threshold lets the same answer through.
  const r2 = await U.syncFromEntra(s, twoPages(ORG.p1.filter((p) => p.id === "id-ceo" || p.id === "id-boss"), []).graph, { domain: DOM, maxPct: 80 });
  assert.equal(r2.deactivation_skipped, 0);
  assert.equal(s.get("dev@example.com")?.active, false);
  assert.equal(U.deactivateMaxPct({}), 20);
  assert.equal(U.deactivateMaxPct({ USERS_SYNC_DEACTIVATE_MAX_PCT: "35" }), 35);
  assert.equal(U.deactivateMaxPct({ USERS_SYNC_DEACTIVATE_MAX_PCT: "junk" }), 20);
});

test("guard: EntraSync status and one warn line when it holds", async () => {
  const s = fresh();
  await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  const warns: string[] = [];
  let partial = false;
  const graph = async (path: string, init?: RequestInit) => (partial ? twoPages([ORG.p1[0]], []) : twoPages(ORG.p1, ORG.p2)).graph(path, init);
  const sync = new U.EntraSync(s, graph, true, DOM, { info: () => {}, warn: (_o, m) => warns.push(String(m)) });
  partial = true;
  const st = await sync.run();
  assert.equal(st.deactivation_skipped, 4);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /would have deactivated 4 people.*guard held/);
});

test("people an admin added by hand are never deactivated by the sync", async () => {
  const s = fresh();
  s.ensure("handmade@example.com", "Hand Made", "admin");
  s.setReports("handmade@example.com", ["dev@example.com"]);
  const r = await U.syncFromEntra(s, twoPages(ORG.p1, ORG.p2).graph, { domain: DOM });
  assert.equal(r.deactivation_skipped, 0);
  assert.equal(s.get("handmade@example.com")?.active, true);
  assert.deepEqual(s.reportsOf("handmade@example.com"), ["dev@example.com"]);
  // An entra-sourced person missing next time is deactivated (1 of 7 missing: under the guard).
  // dev was added by the admin's team list before the sync saw them: source admin, kept too.
  assert.equal(s.get("dev@example.com")?.source, "admin");
  await U.syncFromEntra(s, twoPages(ORG.p1.filter((p) => p.id !== "id-lead"), ORG.p2.filter((p) => p.id !== "id-dev")).graph, { domain: DOM });
  assert.equal(s.get("lead@example.com")?.active, false);
  assert.equal(s.get("dev@example.com")?.active, true);
  assert.equal(s.get("handmade@example.com")?.active, true);
});
