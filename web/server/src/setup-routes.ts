/**
 * GET /api/admin/setup (admins only, like /api/admin/users): the sign-in and Microsoft 365 setup
 * status the Admin page's Setup panel draws (setup-status.ts judges, SetupPanel.tsx explains).
 * `?force=1` skips the five-minute cache of the Graph token check. No secret value is returned.
 */
import { lookup } from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { ROLE, rolesOf } from "./access.js";
import { authEnabled } from "./auth.js";
import { entraConfigured } from "./entra.js";
import { graphToken } from "./graph.js";
import { certbotStatusFile } from "./notetaker-home.js";
import { TLS_ENABLED } from "./tls.js";
import { users as defaultUsers, type SyncStatus, type UsersStore } from "./users.js";
import { AdminOnly, type Access, type WithUser } from "./users-routes.js";
import { certInfoFromPem, rolesFromToken, setupStatus, shortGraphError, type CalendarHealth, type CertbotStatus, type CertInfo, type GraphRoles, type HooksHealth, type SetupCtx } from "./setup-status.js";

export interface SetupRouteDeps {
  access: Pick<Access, "isAdmin" | "cfg">;
  calendar?: { health(): Omit<CalendarHealth, "last_error">; lastPollError?: string | null };
  hooks?: { health(): HooksHealth };
  /** The Entra org chart sync (users-routes.ts), for the roles step. */
  sync?: { status: SyncStatus };
  store?: UsersStore;
  env?: NodeJS.ProcessEnv;
  /** Replace any probe (tests). */
  probes?: Partial<SetupCtx>;
}

const GRAPH_CACHE_MS = 5 * 60_000;

/** Granted application roles from a fresh app-only token, cached five minutes. */
function graphRolesProbe(): (force?: boolean) => Promise<GraphRoles> {
  let cached: { at: number; value: GraphRoles } | null = null;
  return async (force = false) => {
    if (!force && cached && Date.now() - cached.at < GRAPH_CACHE_MS) return cached.value;
    let value: GraphRoles;
    try {
      if (!entraConfigured()) throw new Error("Entra ID is not configured");
      value = { roles: rolesFromToken(await graphToken(force)) };
    } catch (err) {
      value = { error: shortGraphError(err) };
    }
    cached = { at: Date.now(), value };
    return value;
  };
}

function tlsCertProbe(env: NodeJS.ProcessEnv): () => CertInfo | null {
  return () => {
    if (env.TLS_PFX) return { subject: "", sans: [], validTo: "", pfx: true };
    if (!env.TLS_CERT) return null;
    try {
      return certInfoFromPem(readFileSync(resolve(process.cwd(), env.TLS_CERT)));
    } catch {
      return null;
    }
  };
}

/** tools/mac-certbot's status.json: CERTBOT_STATUS_FILE, else $NOTETAKER_VAR (or $NOTETAKER_HOME/var)/certbot/status.json,
 *  else ~/notetaker/var/certbot/status.json (notetaker-home.ts). */
export function certbotStatusProbe(env: NodeJS.ProcessEnv): () => CertbotStatus | null {
  return () => {
    const raw = (env.CERTBOT_STATUS_FILE ?? "").trim();
    const file = raw ? resolve(process.cwd(), raw.replace(/^~(?=$|[\\/])/, homedir())) : certbotStatusFile({ env });
    if (!existsSync(file)) return null;
    try {
      const j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === "string" && v ? v : null);
      return {
        ran_at: str(j.ran_at),
        ok: typeof j.ok === "boolean" ? j.ok : null,
        next_expiry: str(j.next_expiry),
        output_tail: str(j.output_tail) ?? undefined,
      };
    } catch (err) {
      return { error: (err as Error).message.split(/\r?\n/)[0].slice(0, 120) };
    }
  };
}

function localAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a): a is NonNullable<typeof a> => Boolean(a))
    .map((a) => a.address.toLowerCase());
}

export function registerSetupRoutes(app: FastifyInstance, deps: SetupRouteDeps): void {
  const env = deps.env ?? process.env;
  const store = deps.store ?? defaultUsers;
  const graphRoles = graphRolesProbe();

  const ctx = (force: boolean): SetupCtx => ({
    signinOn: authEnabled(),
    tlsActive: TLS_ENABLED,
    resolveHost: async (host) => (await lookup(host, { all: true })).map((a) => a.address.toLowerCase()),
    localAddresses,
    hostName: () => hostname().split(".")[0],
    graphRoles,
    tlsCert: tlsCertProbe(env),
    certbotStatus: certbotStatusProbe(env),
    userCounts: () => {
      const list = store.list();
      return {
        people: list.length,
        with_roles: list.filter((u) => u.token_roles.length > 0 || u.roles_override.length > 0).length,
        admins: list.filter((u) => rolesOf({ email: u.email, roles: u.token_roles }, store, deps.access.cfg).includes(ROLE.admin)).length,
      };
    },
    calendarHealth: () => (deps.calendar ? { ...deps.calendar.health(), last_error: deps.calendar.lastPollError ?? null } : null),
    hooksHealth: () => deps.hooks?.health() ?? null,
    orgChart: () => {
      if (!deps.sync) return null;
      const st = deps.sync.status;
      const rows = store.reportRows();
      return {
        configured: st.configured,
        last_run_at: st.last_run_at,
        last_ok_at: st.last_ok_at,
        last_error: st.last_error,
        people: st.people,
        entra_lines: rows.filter((r) => r.source === "entra").length,
        managers: new Set(rows.map((r) => r.manager_email)).size,
        deactivation_skipped: st.deactivation_skipped,
      };
    },
    ...deps.probes,
    force,
  });

  app.get<{ Querystring: { force?: string } }>("/api/admin/setup", async (req) => {
    if (!deps.access.isAdmin(req as WithUser)) throw new AdminOnly("admins only");
    const force = req.query.force === "1" || req.query.force === "true";
    return setupStatus(env, ctx(force));
  });
}
