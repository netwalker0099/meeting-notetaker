// Visibility matrix for access.ts. Synthetic people and addresses only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accessConfigFromEnv,
  canManage,
  canSee,
  canonicalRole,
  highestRole,
  isAdmin,
  isManager,
  managedBy,
  managerReasons,
  ROLE,
  rolesOf,
  visibleOwners,
  type AccessConfig,
  type Directory,
} from "./access.js";

/** In-memory directory: overrides per person, reporting lines manager -> reports. */
function dir(overrides: Record<string, string[]> = {}, reports: Record<string, string[]> = {}): Directory {
  return {
    overrides: (e) => overrides[e] ?? [],
    reportsOf: (m) => reports[m] ?? [],
  };
}

// The matrix below checks the app-role rule (MANAGER_FROM_ORG_CHART=false); `chart` turns the
// org-chart rule (the default) on.
const on = (over: Partial<AccessConfig> = {}): AccessConfig => ({ ...accessConfigFromEnv({}, true), managerFromOrgChart: false, ...over });
const chart = (over: Partial<AccessConfig> = {}): AccessConfig => ({ ...accessConfigFromEnv({}, true), ...over });
const off = accessConfigFromEnv({}, false);

// boss manages lead; lead manages dev; dev manages lead (a cycle in bad data).
const D = dir(
  { "boss@example.com": [ROLE.manager] },
  { "boss@example.com": ["lead@example.com"], "lead@example.com": ["dev@example.com"], "dev@example.com": ["lead@example.com"] },
);
const owned = (email: string | null) => ({ owner: email ? { email, name: email } : null });
const me = (email: string, roles: string[] = []) => ({ email, name: email, roles });

test("config: defaults and parsing", () => {
  const c = accessConfigFromEnv({}, true);
  assert.equal(c.defaultRole, "user");
  assert.equal(c.managerScope, "tree");
  assert.equal(c.adminEmails.size, 0);
  const d = accessConfigFromEnv({ AUTH_DEFAULT_ROLE: "None", MANAGER_SCOPE: "DIRECT", ADMIN_EMAILS: " A@Example.com, b@example.com ;c@example.com" }, true);
  assert.equal(d.defaultRole, "none");
  assert.equal(d.managerScope, "direct");
  assert.deepEqual([...d.adminEmails].sort(), ["a@example.com", "b@example.com", "c@example.com"]);
  assert.equal(accessConfigFromEnv({ AUTH_DEFAULT_ROLE: "admin" }, true).defaultRole, "user"); // only "none" changes it
});

test("roles: case-insensitive values, admin implies manager and user, unknown values ignored", () => {
  assert.equal(canonicalRole(" notetaker.ADMIN "), ROLE.admin);
  assert.equal(canonicalRole("Notetaker.Owner"), null);
  assert.deepEqual(rolesOf(me("x@example.com", ["notetaker.admin"]), dir(), on()), [ROLE.user, ROLE.manager, ROLE.admin]);
  assert.deepEqual(rolesOf(me("x@example.com", ["NOTETAKER.MANAGER"]), dir(), on()), [ROLE.user, ROLE.manager]);
  assert.deepEqual(rolesOf(me("x@example.com", ["Something.Else"]), dir(), on()), [ROLE.user]); // default role
  assert.equal(highestRole(rolesOf(me("x@example.com", ["notetaker.manager"]), dir(), on())), ROLE.manager);
});

test("roles: default role, ADMIN_EMAILS and overrides are unioned with the token", () => {
  assert.deepEqual(rolesOf(me("x@example.com"), dir(), on()), [ROLE.user]);
  assert.deepEqual(rolesOf(me("x@example.com"), dir(), on({ defaultRole: "none" })), []);
  assert.deepEqual(rolesOf(me("x@example.com", ["Notetaker.User"]), dir(), on({ defaultRole: "none" })), [ROLE.user]);
  assert.ok(isAdmin(me("Root@Example.com"), dir(), on({ defaultRole: "none", adminEmails: new Set(["root@example.com"]) })));
  assert.ok(isManager(me("boss@example.com"), D, on({ defaultRole: "none" })));
  assert.ok(isAdmin(me("x@example.com", ["Notetaker.User"]), dir({ "x@example.com": ["notetaker.admin"] }), on()));
  assert.deepEqual(rolesOf(null, dir(), on()), []);
});

test("auth off: single user, everything visible, synthetic admin", () => {
  assert.equal(visibleOwners(null, dir(), off), "all");
  assert.ok(canSee(null, owned(null), dir(), off));
  assert.ok(canSee(null, undefined, dir(), off));
  assert.ok(isAdmin(null, dir(), off));
});

test("own meetings: a user sees their own and nothing else; unowned is admins only", () => {
  const u = me("dev@example.com");
  assert.ok(canSee(u, owned("dev@example.com"), D, on()));
  assert.ok(canSee(u, owned("DEV@example.com"), D, on())); // stored addresses compare case-insensitively
  assert.equal(canSee(u, owned("lead@example.com"), D, on()), false);
  assert.equal(canSee(u, owned(null), D, on()), false);
  assert.equal(canSee(u, undefined, D, on()), false);
});

test("stranger and no-role person see nothing", () => {
  assert.equal(canSee(me("eve@example.com"), owned("dev@example.com"), D, on()), false);
  const none = me("norole@example.com");
  assert.deepEqual(visibleOwners(none, D, on({ defaultRole: "none" })), new Set());
  assert.equal(canSee(none, owned("norole@example.com"), D, on({ defaultRole: "none" })), false);
});

test("manager: report's meetings; report's report only with scope tree", () => {
  const boss = me("boss@example.com");
  assert.ok(canSee(boss, owned("lead@example.com"), D, on({ managerScope: "direct" })));
  assert.equal(canSee(boss, owned("dev@example.com"), D, on({ managerScope: "direct" })), false);
  assert.ok(canSee(boss, owned("lead@example.com"), D, on({ managerScope: "tree" })));
  assert.ok(canSee(boss, owned("dev@example.com"), D, on({ managerScope: "tree" })));
  assert.equal(canSee(boss, owned(null), D, on()), false);
  assert.equal(canSee(boss, owned("eve@example.com"), D, on()), false);
});

test("MANAGER_FROM_ORG_CHART=false: reporting lines alone do not make a manager", () => {
  const lead = me("lead@example.com");
  const offChart = on({ managerFromOrgChart: false });
  assert.equal(canSee(lead, owned("dev@example.com"), D, offChart), false);
  assert.ok(canSee(me("lead@example.com", ["Notetaker.Manager"]), owned("dev@example.com"), D, offChart));
  assert.deepEqual(managerReasons(lead, D, offChart), []);
});

test("MANAGER_FROM_ORG_CHART (default on): managing an active person makes a manager", () => {
  assert.equal(accessConfigFromEnv({}, true).managerFromOrgChart, true);
  assert.equal(accessConfigFromEnv({ MANAGER_FROM_ORG_CHART: "FALSE" }, true).managerFromOrgChart, false);
  const lead = me("lead@example.com", ["Notetaker.User"]);
  assert.deepEqual(rolesOf(lead, D, chart()), [ROLE.user, ROLE.manager]);
  assert.ok(canSee(lead, owned("dev@example.com"), D, chart()));
  assert.deepEqual(managerReasons(lead, D, chart()), ["org_chart"]);
  // Works with AUTH_DEFAULT_ROLE=none too: the org chart alone grants the role.
  assert.deepEqual(rolesOf(me("lead@example.com"), D, chart({ defaultRole: "none" })), [ROLE.user, ROLE.manager]);
  // Reasons are listed side by side.
  const boss = me("boss@example.com", ["notetaker.manager"]);
  assert.deepEqual(managerReasons(boss, D, chart({ adminEmails: new Set(["boss@example.com"]) })), ["app_role", "override", "admin_email", "org_chart"]);
  // Someone with no reports is not a manager.
  assert.deepEqual(rolesOf(me("eve@example.com"), D, chart()), [ROLE.user]);
});

test("inactive people: no role, never a manager through them, ADMIN_EMAILS still admin", () => {
  const inactive = new Set(["dev@example.com", "gone@example.com"]);
  const X: Directory = { ...dir({}, { "lead@example.com": ["dev@example.com"], "boss@example.com": ["lead@example.com"], "gone@example.com": ["lead@example.com"] }), isActive: (e) => !inactive.has(e) };
  assert.deepEqual(rolesOf(me("lead@example.com"), X, chart()), [ROLE.user], "only report is inactive");
  assert.deepEqual(managerReasons(me("lead@example.com"), X, chart()), []);
  assert.deepEqual(rolesOf(me("boss@example.com"), X, chart()), [ROLE.user, ROLE.manager]);
  assert.deepEqual(rolesOf(me("gone@example.com", ["Notetaker.Manager"]), X, chart()), []);
  assert.deepEqual(visibleOwners(me("gone@example.com", ["Notetaker.Manager"]), X, chart()), new Set());
  assert.equal(canSee(me("dev@example.com"), owned("dev@example.com"), X, chart()), false);
  assert.ok(isAdmin(me("gone@example.com"), X, chart({ adminEmails: new Set(["gone@example.com"]) })));
});

test("deep tree: a 5000-level chain with a cycle back to the top terminates", () => {
  const reports: Record<string, string[]> = {};
  for (let i = 0; i < 5000; i++) reports[`p${i}@example.com`] = [`p${i + 1}@example.com`];
  reports["p5000@example.com"] = ["p0@example.com"];
  const deep = dir({}, reports);
  const all = managedBy("p0@example.com", deep, "tree");
  assert.equal(all.length, 5000);
  assert.ok(!all.includes("p0@example.com"));
  assert.equal(visibleOwners(me("p0@example.com"), deep, chart()) instanceof Set && (visibleOwners(me("p0@example.com"), deep, chart()) as Set<string>).size, 5001);
});

test("tree walk survives cycles and never lists the manager", () => {
  assert.deepEqual(managedBy("boss@example.com", D, "tree").sort(), ["dev@example.com", "lead@example.com"]);
  assert.deepEqual(managedBy("lead@example.com", D, "tree"), ["dev@example.com"]); // dev -> lead cycle stops
  assert.deepEqual(managedBy("boss@example.com", D, "direct"), ["lead@example.com"]);
});

test("admin sees everything, unowned included", () => {
  const a = me("root@example.com", ["Notetaker.Admin"]);
  assert.equal(visibleOwners(a, D, chart()), "all");
  assert.ok(canSee(a, owned(null), D, chart()));
  assert.ok(canSee(a, owned("eve@example.com"), D, chart()));
});

test("viewers: read the one meeting like its owner, but do not manage it", () => {
  const m = { owner: { email: "dev@example.com", name: "Dev" }, viewers: [{ email: "Eve@Example.com", name: "Eve" }] };
  const eve = me("eve@example.com");
  assert.ok(canSee(eve, m, D, on()), "listed viewer sees it (addresses compare case-insensitively)");
  assert.equal(canManage(eve, m, D, on()), false, "a viewer does not manage it");
  assert.ok(canManage(me("dev@example.com"), m, D, on()), "the owner still manages it");
  assert.equal(canSee(me("sam@example.com"), m, D, on()), false, "a stranger still does not see it");
  // Viewing does not make an owner: it adds nothing to visibleOwners, so nothing flows to managers.
  const ev = visibleOwners(eve, D, on());
  assert.ok(ev !== "all" && !ev.has("dev@example.com"));
  // A viewer who lost every role sees nothing.
  assert.equal(canSee(me("eve@example.com"), m, D, on({ defaultRole: "none" })), false);
  // Unowned meeting with a viewer: the viewer sees it, still admins only to manage.
  const unowned = { owner: null, viewers: [{ email: "eve@example.com" }] };
  assert.ok(canSee(eve, unowned, D, on()));
  assert.equal(canManage(eve, unowned, D, on()), false);
  // Sign-in off: single-user, everything visible and manageable.
  assert.ok(canManage(null, m, dir(), off));
});
