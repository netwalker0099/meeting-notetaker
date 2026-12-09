// GET /api/admin/setup: the same admin guard as /api/admin/users (users-routes.ts access), with
// every probe stubbed so nothing reaches DNS, Graph or the disk. Synthetic values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { AdminOnly, registerUserRoutes } from "../src/users-routes.js";
import { certbotStatusProbe, registerSetupRoutes } from "../src/setup-routes.js";
import { UsersStore } from "../src/users.js";
import type { SetupCtx } from "../src/setup-status.js";

const probes: Partial<SetupCtx> = {
  signinOn: false,
  tlsActive: false,
  resolveHost: async () => [],
  localAddresses: () => ["127.0.0.1"],
  hostName: () => "box-1",
  graphRoles: async () => ({ error: "should not be called" }),
  tlsCert: () => null,
  certbotStatus: () => null,
};

async function app(authEnabled: boolean, env: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(join(tmpdir(), "notetaker-setup-routes-"));
  const store = new UsersStore(join(dir, "users.json"));
  const a = Fastify();
  a.decorateRequest("user", null);
  a.addHook("onRequest", async (req) => {
    const e = req.headers["x-test-user"];
    req.user = typeof e === "string" ? { sub: e, name: e, email: e, roles: ["Notetaker.User"] } : null;
  });
  a.setErrorHandler((err, _req, reply) => (err instanceof AdminOnly ? reply.status(403).send({ error: err.message }) : reply.status(500).send({ error: String(err) })));
  const { access } = registerUserRoutes(a, { authEnabled, store, env, graph: null, unowned: async () => [] });
  registerSetupRoutes(a, { access, store, env, probes: { ...probes, signinOn: authEnabled } });
  return { a, done: async () => (await a.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("sign-in off: the single user is admin and gets the report", async () => {
  const { a, done } = await app(false, { PUBLIC_URL: "http://10.0.0.5:8790" });
  const res = await a.inject({ method: "GET", url: "/api/admin/setup?force=1" });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { summary: Record<string, unknown>; steps: { id: string; state: string }[] };
  assert.equal(body.summary.signin, "off");
  assert.equal(body.summary.nextStep, "dns");
  assert.deepEqual(body.steps.map((s) => s.id), ["dns", "tls", "entra", "graph", "roles", "calendar", "mail"]);
  assert.equal(body.steps.find((s) => s.id === "graph")!.state, "blocked");
  await done();
});

test("sign-in on: a non-admin gets 403, an ADMIN_EMAILS admin gets 200", async () => {
  const { a, done } = await app(true, { ADMIN_EMAILS: "root@example.com", PUBLIC_URL: "https://notetaker.corp.test" });
  assert.equal((await a.inject({ method: "GET", url: "/api/admin/setup", headers: { "x-test-user": "alice@example.com" } })).statusCode, 403);
  const ok = await a.inject({ method: "GET", url: "/api/admin/setup", headers: { "x-test-user": "root@example.com" } });
  assert.equal(ok.statusCode, 200);
  assert.equal((ok.json() as { summary: { signin: string } }).summary.signin, "on");
  await done();
});

test("certbotStatusProbe: missing file, good file, bad JSON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "certbot-status-"));
  try {
    const f = join(dir, "status.json");
    assert.equal(certbotStatusProbe({ CERTBOT_STATUS_FILE: f })(), null);
    writeFileSync(f, JSON.stringify({ ran_at: "2026-12-01T06:17:00Z", ok: true, output_tail: "", next_expiry: "2027-02-20T00:00:00Z" }));
    assert.deepEqual(certbotStatusProbe({ CERTBOT_STATUS_FILE: f })(), { ran_at: "2026-12-01T06:17:00Z", ok: true, next_expiry: "2027-02-20T00:00:00Z", output_tail: undefined });
    writeFileSync(f, "{not json");
    assert.ok("error" in (certbotStatusProbe({ CERTBOT_STATUS_FILE: f })() ?? {}));
    // Default from NOTETAKER_VAR / NOTETAKER_HOME when CERTBOT_STATUS_FILE is unset.
    mkdirSync(join(dir, "var", "certbot"), { recursive: true });
    writeFileSync(join(dir, "var", "certbot", "status.json"), JSON.stringify({ ran_at: "2026-12-02T03:17:00Z", ok: false, next_expiry: null }));
    assert.deepEqual(certbotStatusProbe({ NOTETAKER_HOME: dir })(), { ran_at: "2026-12-02T03:17:00Z", ok: false, next_expiry: null, output_tail: undefined });
    assert.deepEqual(certbotStatusProbe({ NOTETAKER_VAR: join(dir, "var") })(), { ran_at: "2026-12-02T03:17:00Z", ok: false, next_expiry: null, output_tail: undefined });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
