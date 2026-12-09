/**
 * Roles in the HTTP layer: the role gate, GET /api/me and the admin routes.
 *
 *  - Role gate: with sign-in on, a signed-in person with no role (AUTH_DEFAULT_ROLE=none and no
 *    app role, override or ADMIN_EMAILS entry) gets 403 on every /api route except /api/me and
 *    /api/health, and on /ws. /api/me still answers, with the empty role list, so it can be
 *    diagnosed.
 *  - GET /api/me: { name, email, roles, token_roles, is_admin, is_manager, manages, auth_enabled }.
 *    With sign-in off: a synthetic admin ("Single-user mode") so the client has one code path.
 *  - /api/admin/users...: admins only (403 otherwise). List people with roles and reporting
 *    lines, add a person, set the Manager/Admin overrides, edit who a manager manages, run the
 *    Entra sync. Each person carries `manager_reasons` (app_role, override, admin_email,
 *    org_chart: why they hold the Manager role) and `active`. /api/admin/meetings/unowned lists
 *    meetings nobody owns.
 *
 * Returns the `Access` helper the rest of the server uses on a request (index.ts refOf, the lists,
 * search, calendar).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  accessConfigFromEnv,
  canManage,
  canSee,
  canSeeOwner,
  highestRole,
  managedBy,
  managerReasons,
  ROLE,
  rolesOf,
  visibleOwners,
  type AccessConfig,
  type Caller,
  type OwnedMeta,
  type Role,
} from "./access.js";
import { deactivateMaxPct, EntraSync, users as defaultUsers, validEmail, type GraphGet, type UsersStore } from "./users.js";

/** Anything carrying the signed-in person (a FastifyRequest). */
export type WithUser = { user?: Caller | null };

export interface Access {
  cfg: AccessConfig;
  roles(req: WithUser): Role[];
  isAdmin(req: WithUser): boolean;
  /** Owner addresses the caller may see, or "all". */
  owners(req: WithUser): Set<string> | "all";
  /** Read access: owner, their managers, admins, and the meeting's viewers. */
  canSee(req: WithUser, meta: OwnedMeta | null | undefined): boolean;
  /** Management (stop, rename, notes passes): as canSee, without the viewers. */
  canManage(req: WithUser, meta: OwnedMeta | null | undefined): boolean;
  canSeeOwner(req: WithUser, email: string | null | undefined): boolean;
}

export interface UserRouteDeps {
  authEnabled: boolean;
  store?: UsersStore;
  env?: NodeJS.ProcessEnv;
  /** Graph GET as the app (graph.ts graphFetch), when Graph is configured. */
  graph?: GraphGet | null;
  /** Meetings nobody owns, for the Admin page. */
  unowned: () => Promise<unknown[]>;
}

export class AdminOnly extends Error {}

function gated(req: FastifyRequest): boolean {
  const paths = [req.url.split("?")[0], req.routeOptions.url ?? ""];
  if (paths.some((p) => p === "/api/health" || p === "/api/me")) return false;
  return paths.some((p) => p.startsWith("/api/") || p.startsWith("/ws/"));
}

export function registerUserRoutes(app: FastifyInstance, deps: UserRouteDeps): { access: Access; sync: EntraSync } {
  const store = deps.store ?? defaultUsers;
  const env = deps.env ?? process.env;
  const cfg = accessConfigFromEnv(env, deps.authEnabled);
  const caller = (req: WithUser) => req.user ?? null;

  const access: Access = {
    cfg,
    roles: (req) => rolesOf(caller(req), store, cfg),
    isAdmin: (req) => rolesOf(caller(req), store, cfg).includes(ROLE.admin),
    owners: (req) => visibleOwners(caller(req), store, cfg),
    canSee: (req, meta) => canSee(caller(req), meta, store, cfg),
    canManage: (req, meta) => canManage(caller(req), meta, store, cfg),
    canSeeOwner: (req, email) => canSeeOwner(caller(req), email, store, cfg),
  };

  const syncConfigured = Boolean(deps.graph) && env.USERS_SYNC_FROM_ENTRA === "true";
  const domain = (env.AUTH_ALLOWED_DOMAIN || "example.com").trim().toLowerCase().replace(/^@/, "");
  const sync = new EntraSync(store, deps.graph ?? (async () => new Response(null, { status: 503 })), syncConfigured, domain, app.log, deactivateMaxPct(env));
  if (deps.authEnabled) sync.start();
  app.addHook("onClose", async () => sync.stop());

  if (deps.authEnabled) {
    // Runs after auth.ts's hook (registered first), which has set req.user or already answered 401.
    app.addHook("onRequest", async (req, reply) => {
      if (!req.user || !gated(req)) return;
      if (access.roles(req).length === 0) {
        return reply.status(403).send({ error: "Your account has no Meeting Notetaker role. Ask an admin to assign one (Notetaker.User).", roles: [] });
      }
    });
  }

  const requireAdmin = (req: WithUser) => {
    if (!access.isAdmin(req)) throw new AdminOnly("admins only");
  };

  app.get("/api/me", async (req, reply) => {
    if (!deps.authEnabled) {
      return { name: "Single-user mode", email: "", roles: [ROLE.admin], token_roles: [], is_admin: true, is_manager: true, manages: [], auth_enabled: false };
    }
    const u = req.user;
    if (!u) return reply.status(401).send({ error: "sign in required" });
    store.touch(u);
    const roles = access.roles(req);
    const manager = roles.includes(ROLE.manager);
    return {
      name: u.name,
      email: u.email,
      roles,
      highest_role: highestRole(roles),
      token_roles: u.roles ?? [],
      is_admin: roles.includes(ROLE.admin),
      is_manager: manager,
      manages: manager ? managedBy(u.email, store, cfg.managerScope) : [],
      auth_enabled: true,
    };
  });

  // ---- admin ---------------------------------------------------------------------------------------

  const view = () => {
    const rows = store.reportRows();
    return {
      users: store.list().map((u) => {
        const who = { email: u.email, roles: u.token_roles };
        const roles = rolesOf(who, store, cfg);
        return {
          ...u,
          job_title: u.job_title ?? null,
          department: u.department ?? null,
          active: u.active !== false,
          roles,
          manager_reasons: managerReasons(who, store, cfg),
          admin_email: cfg.adminEmails.has(u.email),
          manager_email: store.managersOf(u.email)[0] ?? null,
          managers: store.managersOf(u.email),
          manages: rows.filter((r) => r.manager_email === u.email).map((r) => ({ email: r.report_email, source: r.source })),
        };
      }),
      config: {
        auth_enabled: cfg.authEnabled,
        default_role: cfg.defaultRole,
        manager_scope: cfg.managerScope,
        admin_emails: [...cfg.adminEmails],
        manager_from_org_chart: cfg.managerFromOrgChart,
        sync_from_entra: env.USERS_SYNC_FROM_ENTRA === "true",
      },
      sync: sync.status,
    };
  };

  app.get("/api/admin/users", async (req) => {
    requireAdmin(req);
    return view();
  });

  app.post<{ Body: { email?: unknown; name?: unknown } }>("/api/admin/users", async (req, reply) => {
    requireAdmin(req);
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    if (!validEmail(email)) return reply.status(400).send({ error: "a valid email address is required" });
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 120) : null;
    store.ensure(email, name || null, "admin");
    return view();
  });

  app.put<{ Params: { email: string }; Body: { role?: unknown; on?: unknown } }>("/api/admin/users/:email/roles", async (req, reply) => {
    requireAdmin(req);
    const email = req.params.email.trim().toLowerCase();
    if (!validEmail(email)) return reply.status(400).send({ error: "bad email address" });
    const role = String(req.body?.role ?? "");
    if (typeof req.body?.on !== "boolean") return reply.status(400).send({ error: "on must be true or false" });
    // An admin cannot take their own Admin override away (no locking yourself out by a click).
    if (!req.body.on && email === req.user?.email?.toLowerCase() && role.toLowerCase() === ROLE.admin.toLowerCase()) {
      return reply.status(409).send({ error: "you cannot remove your own Admin override" });
    }
    try {
      store.setOverride(email, role, req.body.on);
    } catch (err) {
      return reply.status(400).send({ error: (err as Error).message });
    }
    req.log.info({ target: email, role, on: req.body.on, by: req.user?.email ?? "single-user" }, "admin: role override");
    return view();
  });

  app.put<{ Params: { email: string }; Body: { reports?: unknown } }>("/api/admin/users/:email/reports", async (req, reply) => {
    requireAdmin(req);
    const email = req.params.email.trim().toLowerCase();
    if (!validEmail(email)) return reply.status(400).send({ error: "bad email address" });
    const list = req.body?.reports;
    if (!Array.isArray(list) || list.length > 500) return reply.status(400).send({ error: "reports must be a list of email addresses" });
    const emails = list.map((e) => String(e).trim().toLowerCase()).filter(Boolean);
    const bad = emails.filter((e) => !validEmail(e));
    if (bad.length) return reply.status(400).send({ error: `not email addresses: ${bad.slice(0, 3).join(", ")}` });
    store.setReports(email, emails);
    req.log.info({ manager: email, reports: emails.length, by: req.user?.email ?? "single-user" }, "admin: reporting lines");
    return view();
  });

  app.post("/api/admin/users/sync", async (req, reply) => {
    requireAdmin(req);
    if (!sync.status.configured) return reply.status(409).send({ error: "Entra sync is not configured: set USERS_SYNC_FROM_ENTRA=true with Graph credentials", sync: sync.status });
    await sync.run();
    return view();
  });

  app.get("/api/admin/meetings/unowned", async (req) => {
    requireAdmin(req);
    return deps.unowned();
  });

  return { access, sync };
}
