import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSans, rolesFromToken, sanCovers, secretState, setupStatus, shortGraphError, type SetupCtx, type SetupReport } from "./setup-status.js";

// Synthetic values only: invented hosts, addresses, ids and secrets.

const TENANT = "00000000-0000-0000-0000-000000000001";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const FULL = {
  PUBLIC_URL: "https://notetaker.corp.test:8790",
  AUTH_TENANT_ID: TENANT,
  AUTH_CLIENT_ID: "11111111-1111-1111-1111-111111111111",
  AUTH_CLIENT_SECRET: "client-secret-value-xyz",
  AUTH_SESSION_SECRET: "s".repeat(48),
  TLS_CERT: "cert.pem",
  TLS_KEY: "key.pem",
  CAL_MAILBOX: "notetaker@example.com",
  HOOK_MAIL_ENABLED: "true",
  HOOK_MAIL_FROM: "notetaker@example.com",
  ADMIN_EMAILS: "root@example.com",
};

function ctx(over: Partial<SetupCtx> = {}): SetupCtx {
  return {
    signinOn: true,
    tlsActive: true,
    resolveHost: async () => ["10.0.0.5"],
    localAddresses: () => ["127.0.0.1", "10.0.0.5", "::1"],
    hostName: () => "box-1",
    graphRoles: async () => ({ roles: ["Calendars.Read", "Mail.Send"] }),
    tlsCert: () => ({ subject: "CN=notetaker.corp.test", sans: ["DNS:notetaker.corp.test", "IP:10.0.0.5"], validTo: "2027-06-01T00:00:00.000Z", pfx: false }),
    userCounts: () => ({ people: 3, with_roles: 2, admins: 1 }),
    calendarHealth: () => ({ enabled: true, mailbox: "notetaker@example.com", watched: 0, last_poll_at: "2026-12-01T11:58:00Z", last_error: null }),
    hooksHealth: () => ({ email: true }),
    now: () => NOW,
    ...over,
  };
}

const step = (r: SetupReport, id: string) => r.steps.find((s) => s.id === id)!;

test("everything configured: all done, no next step, order fixed", async () => {
  const r = await setupStatus(FULL, ctx());
  assert.deepEqual(r.steps.map((s) => s.id), ["dns", "tls", "entra", "graph", "roles", "calendar", "mail"]);
  assert.deepEqual(r.steps.map((s) => s.state), ["done", "done", "done", "done", "done", "done", "done"]);
  assert.deepEqual(r.summary, { signin: "on", tls: true, publicUrl: FULL.PUBLIC_URL, nextStep: null, checkedAt: new Date(NOW).toISOString(), restartCommand: "notetaker restart server" });
  assert.equal(step(r, "entra").values.redirect_uri, "https://notetaker.corp.test:8790/auth/callback");
});

test("no secret value ever appears in the report", async () => {
  const json = JSON.stringify(await setupStatus(FULL, ctx()));
  for (const secret of [FULL.AUTH_CLIENT_SECRET, FULL.AUTH_SESSION_SECRET]) assert.ok(!json.includes(secret));
  assert.match(json, /set \(23 chars\)/);
});

test("dns: IP literal, localhost, unresolvable, resolves elsewhere", async () => {
  const ip = await setupStatus({ PUBLIC_URL: "http://10.0.0.5:8790" }, ctx({ signinOn: false, tlsActive: false }));
  assert.equal(step(ip, "dns").state, "needed");
  assert.match(step(ip, "dns").detail, /IP address 10\.0\.0\.5/);
  assert.equal(ip.summary.nextStep, "dns");
  assert.equal(ip.summary.signin, "off");

  const v6 = await setupStatus({ PUBLIC_URL: "https://[fd00::5]:8790" }, ctx());
  assert.match(step(v6, "dns").detail, /IP address fd00::5/);

  const lh = await setupStatus({ PUBLIC_URL: "http://localhost:5173" }, ctx());
  assert.match(step(lh, "dns").detail, /localhost/);

  const nx = await setupStatus(FULL, ctx({ resolveHost: async () => Promise.reject(Object.assign(new Error("x"), { code: "ENOTFOUND" })) }));
  assert.equal(step(nx, "dns").state, "needed");
  assert.match(step(nx, "dns").detail, /does not resolve \(ENOTFOUND\)/);

  const away = await setupStatus(FULL, ctx({ resolveHost: async () => ["10.9.9.9"] }));
  assert.equal(step(away, "dns").state, "needed");
  assert.match(step(away, "dns").detail, /10\.9\.9\.9, not to this server \(10\.0\.0\.5\)/);

  const none = await setupStatus({}, ctx());
  assert.equal(step(none, "dns").detail, "PUBLIC_URL is not set.");
});

test("tls: missing, http PUBLIC_URL, SAN mismatch, near expiry, pfx", async () => {
  const off = await setupStatus({ ...FULL, TLS_CERT: "", TLS_KEY: "" }, ctx({ tlsActive: false }));
  assert.equal(step(off, "tls").state, "needed");
  assert.equal(off.summary.tls, false);
  assert.equal(step(off, "tls").values.suggested_sans, "DNS:notetaker.corp.test, DNS:box-1, IP:10.0.0.5");

  const http = await setupStatus({ ...FULL, PUBLIC_URL: "http://notetaker.corp.test:8790" }, ctx());
  assert.match(step(http, "tls").detail, /not https/);

  const mismatch = await setupStatus(FULL, ctx({ tlsCert: () => ({ subject: "CN=other", sans: ["DNS:other.corp.test"], validTo: "2027-06-01T00:00:00Z", pfx: false }) }));
  assert.equal(step(mismatch, "tls").state, "needed");
  assert.match(step(mismatch, "tls").detail, /do not cover notetaker\.corp\.test/);

  const soon = await setupStatus(FULL, ctx({ tlsCert: () => ({ subject: "CN=x", sans: ["DNS:*.corp.test"], validTo: "2026-12-11T00:00:00Z", pfx: false }) }));
  assert.equal(step(soon, "tls").state, "needed");
  assert.match(step(soon, "tls").detail, /expires in 9 days/);

  const pfx = await setupStatus({ ...FULL, TLS_CERT: "", TLS_KEY: "", TLS_PFX: "c.pfx" }, ctx({ tlsCert: () => ({ subject: "", sans: [], validTo: "", pfx: true }) }));
  assert.equal(step(pfx, "tls").state, "done");
  assert.equal(step(pfx, "tls").values.TLS_PFX, "set");
});

test("entra: GUID check, short session secret, sign-in off", async () => {
  const domain = await setupStatus({ ...FULL, AUTH_TENANT_ID: "corp.test" }, ctx({ signinOn: false }));
  const e = step(domain, "entra");
  assert.equal(e.state, "needed");
  assert.equal(e.values.AUTH_TENANT_ID, "set, not a GUID");
  assert.match(e.detail, /AUTH_TENANT_ID as a GUID/);
  // Graph waits on a valid tenant id; calendar waits on Graph.
  assert.equal(step(domain, "graph").state, "blocked");
  assert.equal(step(domain, "calendar").state, "blocked");

  const short = await setupStatus({ ...FULL, AUTH_SESSION_SECRET: "tooshort" }, ctx({ signinOn: false }));
  assert.equal(step(short, "entra").values.AUTH_SESSION_SECRET, "set (8 chars), too short");
  assert.match(step(short, "entra").detail, /32\+ characters/);

  const ready = await setupStatus(FULL, ctx({ signinOn: false }));
  assert.match(step(ready, "entra").detail, /restart the server \(notetaker restart server\)/);
  assert.equal(ready.summary.restartCommand, "notetaker restart server");

  const custom = await setupStatus({ ...FULL, AUTH_REDIRECT_URI: "https://x.corp.test/auth/callback" }, ctx());
  assert.equal(step(custom, "entra").values.redirect_uri, "https://x.corp.test/auth/callback");
});

test("graph: roles present or missing, token failure blocks calendar", async () => {
  const partial = await setupStatus(FULL, ctx({ graphRoles: async () => ({ roles: ["User.Read.All"] }) }));
  const g = step(partial, "graph");
  assert.equal(g.state, "done");
  assert.match(g.detail, /Not granted: Calendars\.Read, Mail\.Send/);
  assert.equal(g.values["User.Read.All"], "granted");
  assert.equal(step(partial, "calendar").state, "needed");
  assert.equal(step(partial, "mail").state, "optional");
  assert.equal(partial.summary.nextStep, "calendar");

  const fail = await setupStatus(FULL, ctx({ graphRoles: async () => ({ error: "AADSTS7000215: Invalid client secret provided." }) }));
  assert.equal(step(fail, "graph").state, "needed");
  assert.equal(step(fail, "calendar").state, "blocked");
  assert.equal(fail.summary.nextStep, "graph");

  let forced: boolean | undefined;
  await setupStatus(FULL, ctx({ force: true, graphRoles: async (f) => ((forced = f), { roles: [] }) }));
  assert.equal(forced, true);
});

test("roles: optional without an admin, done with ADMIN_EMAILS or a store admin", async () => {
  const none = await setupStatus({ ...FULL, ADMIN_EMAILS: "" }, ctx({ userCounts: () => ({ people: 0, with_roles: 0, admins: 0 }) }));
  assert.equal(step(none, "roles").state, "optional");
  const store = await setupStatus({ ...FULL, ADMIN_EMAILS: "" }, ctx());
  assert.equal(step(store, "roles").state, "done");
  assert.equal(step(store, "roles").values.ADMIN_EMAILS, "not set");
});

test("calendar: last poll error, mailbox missing", async () => {
  const err = await setupStatus(FULL, ctx({ calendarHealth: () => ({ enabled: true, watched: 0, last_poll_at: null, last_error: "Graph 403 ErrorAccessDenied" }) }));
  assert.equal(step(err, "calendar").state, "needed");
  assert.match(step(err, "calendar").detail, /403/);
  const nomb = await setupStatus({ ...FULL, CAL_MAILBOX: "" }, ctx());
  assert.equal(step(nomb, "calendar").detail, "CAL_MAILBOX is not set.");
});

test("helpers", () => {
  assert.equal(secretState(""), "not set");
  assert.deepEqual(parseSans("DNS:a.test, DNS:b, IP Address:10.0.0.5"), ["DNS:a.test", "DNS:b", "IP:10.0.0.5"]);
  assert.ok(sanCovers("a.corp.test", ["DNS:*.corp.test"]));
  assert.ok(!sanCovers("x.a.corp.test", ["DNS:*.corp.test"]));
  assert.ok(sanCovers("10.0.0.5", ["IP:10.0.0.5"]));
  assert.ok(!sanCovers("corp.test", ["DNS:*.corp.test"]));
  const token = `h.${Buffer.from(JSON.stringify({ roles: ["Mail.Send"] })).toString("base64url")}.sig`;
  assert.deepEqual(rolesFromToken(token), ["Mail.Send"]);
  assert.equal(
    shortGraphError({ error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided. Ensure the secret is right.\r\nTrace ID: abc\r\nCorrelation ID: def" }),
    "AADSTS7000215: Invalid client secret provided.",
  );
  assert.equal(shortGraphError(new Error("fetch failed")), "fetch failed");
});

test("roles: org chart state; needed when sign-in is on, the sync is on and User.Read.All is missing", async () => {
  const org = () => ({ configured: true, last_run_at: "2026-12-01T11:00:00Z", last_ok_at: "2026-12-01T11:00:00Z", last_error: null, people: 42, entra_lines: 40, managers: 7 });
  const ok = await setupStatus({ ...FULL, USERS_SYNC_FROM_ENTRA: "true" }, ctx({ graphRoles: async () => ({ roles: ["Calendars.Read", "Mail.Send", "User.Read.All"] }), orgChart: org }));
  const r = step(ok, "roles");
  assert.equal(r.state, "done");
  assert.equal(r.values["User.Read.All"], "granted");
  assert.equal(r.values.MANAGER_FROM_ORG_CHART, "true");
  assert.equal(r.values.org_chart_people, "42");
  assert.equal(r.values.org_chart_lines, "40");
  assert.equal(r.values.org_chart_result, "ok");
  assert.match(r.detail, /42 people, 40 reporting lines/);

  const missing = await setupStatus({ ...FULL, USERS_SYNC_FROM_ENTRA: "true" }, ctx({ orgChart: org }));
  assert.equal(step(missing, "roles").state, "needed");
  assert.equal(step(missing, "roles").values["User.Read.All"], "not granted");
  assert.match(step(missing, "roles").detail, /User\.Read\.All/);
  assert.equal(missing.summary.nextStep, "roles");

  const signinOff = await setupStatus({ ...FULL, USERS_SYNC_FROM_ENTRA: "true" }, ctx({ signinOn: false }));
  assert.notEqual(step(signinOff, "roles").state, "needed");
  const syncOff = await setupStatus({ ...FULL, MANAGER_FROM_ORG_CHART: "false" }, ctx());
  assert.equal(step(syncOff, "roles").state, "done");
  assert.equal(step(syncOff, "roles").values.MANAGER_FROM_ORG_CHART, "false");
  assert.match(step(syncOff, "roles").detail, /sync off/);

  const failed = await setupStatus({ ...FULL, USERS_SYNC_FROM_ENTRA: "true" }, ctx({ graphRoles: async () => ({ roles: ["Calendars.Read", "Mail.Send", "User.Read.All"] }), orgChart: () => ({ ...org(), last_error: "Graph 403 on /users" }) }));
  assert.match(step(failed, "roles").values.org_chart_result, /failed: Graph 403/);

  const guarded = await setupStatus({ ...FULL, USERS_SYNC_FROM_ENTRA: "true" }, ctx({ graphRoles: async () => ({ roles: ["Calendars.Read", "Mail.Send", "User.Read.All"] }), orgChart: () => ({ ...org(), deactivation_skipped: 9 }) }));
  assert.equal(step(guarded, "roles").values.org_chart_guard, "deactivation skipped: 9 people missing, guard");
  assert.match(step(guarded, "roles").detail, /Deactivation skipped: 9 people missing, guard/);
});

test("tls: certbot status (Let's Encrypt renewal job)", async () => {
  const LE = { ...FULL, TLS_CERT: "/Users/admin/notetaker/var/certbot/config/live/notetaker.corp.test/fullchain.pem", TLS_KEY: "/Users/admin/notetaker/var/certbot/config/live/notetaker.corp.test/privkey.pem" };
  const cert = () => ({ subject: "CN=notetaker.corp.test", sans: ["DNS:notetaker.corp.test"], validTo: "2027-02-20T00:00:00.000Z", pfx: false });
  const good = { ran_at: "2026-12-01T06:17:00Z", ok: true, next_expiry: "2027-02-20T00:00:00Z" };

  const ok = await setupStatus(LE, ctx({ tlsCert: cert, certbotStatus: () => good }));
  assert.equal(step(ok, "tls").state, "done");
  assert.equal(step(ok, "tls").values.source, "certbot (Let's Encrypt)");
  assert.equal(step(ok, "tls").values.certbot_last_result, "ok");
  assert.match(step(ok, "tls").detail, /certbot \(Let's Encrypt\), renewal last ran 2026-12-01 06:17 \(today\), ok, expires in 80 days\./);

  // The live/ path alone marks it as certbot; no status file yet is a problem.
  const noStatus = await setupStatus(LE, ctx({ tlsCert: cert, certbotStatus: () => null }));
  assert.equal(step(noStatus, "tls").state, "needed");
  assert.match(step(noStatus, "tls").detail, /no renewal status yet/);

  const stale = await setupStatus(LE, ctx({ tlsCert: cert, certbotStatus: () => ({ ...good, ran_at: "2026-11-27T06:17:00Z" }) }));
  assert.equal(step(stale, "tls").state, "needed");
  assert.match(step(stale, "tls").detail, /has not run for 4 days/);

  const failed = await setupStatus(LE, ctx({ tlsCert: cert, certbotStatus: () => ({ ...good, ok: false, output_tail: "Attempting to renew\nEncountered exception during recovery: PluginError\n" }) }));
  assert.equal(step(failed, "tls").state, "needed");
  assert.match(step(failed, "tls").detail, /last renewal failed \(Encountered exception during recovery: PluginError\); see "notetaker logs certbot"/);

  const unreadable = await setupStatus(LE, ctx({ tlsCert: cert, certbotStatus: () => ({ error: "Unexpected token" }) }));
  assert.equal(step(unreadable, "tls").state, "needed");
  assert.match(step(unreadable, "tls").detail, /could not be read/);

  // A status file alone (cert elsewhere) also switches the report on; the existing checks still apply.
  const soon = await setupStatus(FULL, ctx({ tlsCert: () => ({ ...cert(), validTo: "2026-12-20T00:00:00Z" }), certbotStatus: () => good }));
  assert.equal(step(soon, "tls").values.source, "certbot (Let's Encrypt)");
  assert.match(step(soon, "tls").detail, /expires in 18 days/);

  // No certbot: no source value, detail unchanged.
  const plain = await setupStatus(FULL, ctx());
  assert.equal(step(plain, "tls").values.source, undefined);
  assert.doesNotMatch(step(plain, "tls").detail, /certbot/);
});
