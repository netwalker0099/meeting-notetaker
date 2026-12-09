/**
 * Who may see which meeting. Pure functions over the signed-in person, the users directory
 * (users.ts) and the configuration; every route that reads or lists meetings goes through them
 * (index.ts refOf, the lists, search, calendar, the WebSocket).
 *
 * Roles are Entra app roles from the ID token's `roles` claim (`Notetaker.User`,
 * `Notetaker.Manager`, `Notetaker.Admin`), compared case-insensitively because they are typed by
 * hand in the portal, unioned with the local overrides an admin sets on the Admin page and with
 * ADMIN_EMAILS. With MANAGER_FROM_ORG_CHART=true (the default) anyone who manages at least one
 * active person (a reporting line from the Entra org chart or the Admin page) is a Manager too.
 * Admin implies Manager and User. A person the Entra sync marked inactive (removed or disabled in
 * Entra) has no role at all, unless listed in ADMIN_EMAILS. AUTH_DEFAULT_ROLE=user (the default) makes anyone
 * who got through sign-in a User even without a roles claim; `none` requires a role.
 *
 * Visibility with sign-in on: a person sees the meetings they own; a manager also sees the meetings
 * owned by the people they manage (MANAGER_SCOPE=tree: their reports' reports too); an admin sees
 * everything, including meetings with no owner, which nobody else sees. With sign-in off the app
 * is single-user and everything is visible.
 *
 * Viewers: a person listed in a meeting's `viewers` (they asked for a bot in a meeting that already
 * had one; index.ts sendBot) reads that one meeting as its owner would: canSee is true for them.
 * They do not manage it: canManage (stop the bot, rename, notes passes) follows the
 * owner alone, and a viewer is not an owner for visibleOwners, so their managers do not inherit it.
 */

export const ROLE = {
  user: "Notetaker.User",
  manager: "Notetaker.Manager",
  admin: "Notetaker.Admin",
} as const;
export type Role = (typeof ROLE)[keyof typeof ROLE];
export const ROLES: Role[] = [ROLE.user, ROLE.manager, ROLE.admin];

export interface AccessConfig {
  authEnabled: boolean;
  /** Role given to a signed-in person with no role from any source. */
  defaultRole: "user" | "none";
  /** Lower-cased addresses that are always admins (bootstrap without a tenant change). */
  adminEmails: Set<string>;
  /** direct: a manager sees their direct reports; tree: the whole subtree under them. */
  managerScope: "direct" | "tree";
  /** Anyone who manages at least one active person holds the Manager role (MANAGER_FROM_ORG_CHART). */
  managerFromOrgChart: boolean;
}

/** The person making a request (session.ts payload); `roles` are the token's app roles at sign-in. */
export interface Caller {
  email: string;
  name?: string;
  roles?: string[];
}

/** What access needs from the users store. */
export interface Directory {
  /** Admin-set extra roles for a person (empty when none or unknown). */
  overrides(email: string): string[];
  /** Direct reports of a manager (lower-cased addresses). */
  reportsOf(managerEmail: string): string[];
  /** False for someone the Entra sync marked inactive; unknown people are active. Optional (tests). */
  isActive?(email: string): boolean;
}

export interface OwnedMeta {
  owner?: { email: string; name?: string } | null;
  /** Read-only access for these people (meta.ts viewers). */
  viewers?: { email: string; name?: string }[] | null;
}

export function accessConfigFromEnv(env: NodeJS.ProcessEnv, authEnabled: boolean): AccessConfig {
  const def = (env.AUTH_DEFAULT_ROLE ?? "user").trim().toLowerCase();
  const scope = (env.MANAGER_SCOPE ?? "tree").trim().toLowerCase();
  return {
    authEnabled,
    defaultRole: def === "none" ? "none" : "user",
    adminEmails: new Set(
      (env.ADMIN_EMAILS ?? "")
        .split(/[,;\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
    managerScope: scope === "direct" ? "direct" : "tree",
    managerFromOrgChart: (env.MANAGER_FROM_ORG_CHART ?? "true").trim().toLowerCase() !== "false",
  };
}

/** A hand-typed role value as the canonical role, or null when it is not one of ours. */
export function canonicalRole(v: string): Role | null {
  const s = String(v ?? "").trim().toLowerCase();
  return ROLES.find((r) => r.toLowerCase() === s) ?? null;
}

const lower = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

const active = (dir: Directory, email: string) => dir.isActive?.(email) ?? true;

/** Whether the person manages at least one active person (any line source). */
export function managesActive(email: string, dir: Directory): boolean {
  return dir.reportsOf(lower(email)).some((r) => active(dir, lower(r)));
}

/**
 * The person's effective roles, canonical and sorted User, Manager, Admin. With sign-in off: the
 * synthetic single-user admin. Admin implies the other two; Manager implies User. With
 * managerFromOrgChart, managing an active person makes a Manager. An inactive person (removed or
 * disabled in Entra) has none, unless in ADMIN_EMAILS.
 */
export function rolesOf(user: Caller | null, dir: Directory, cfg: AccessConfig): Role[] {
  if (!cfg.authEnabled) return [...ROLES];
  if (!user?.email) return [];
  const email = lower(user.email);
  const have = new Set<Role>();
  if (cfg.adminEmails.has(email)) have.add(ROLE.admin);
  else if (!active(dir, email)) return [];
  for (const r of [...(user.roles ?? []), ...dir.overrides(email)]) {
    const c = canonicalRole(r);
    if (c) have.add(c);
  }
  if (cfg.managerFromOrgChart && managesActive(email, dir)) have.add(ROLE.manager);
  if (have.size === 0 && cfg.defaultRole === "user") have.add(ROLE.user);
  if (have.has(ROLE.admin)) have.add(ROLE.manager);
  if (have.has(ROLE.manager)) have.add(ROLE.user);
  return ROLES.filter((r) => have.has(r));
}

export type ManagerReason = "app_role" | "override" | "admin_email" | "org_chart";

/**
 * Why a person holds the Manager role (the Admin list shows it): an Entra app role (Manager or
 * Admin in the token), a local override, ADMIN_EMAILS, or the org chart (managerFromOrgChart and at
 * least one active report). Computed from the data even with sign-in off; empty for an inactive
 * person outside ADMIN_EMAILS.
 */
export function managerReasons(user: Caller, dir: Directory, cfg: AccessConfig): ManagerReason[] {
  const email = lower(user.email);
  const out: ManagerReason[] = [];
  const admin = cfg.adminEmails.has(email);
  if (!admin && !active(dir, email)) return out;
  const isMgr = (r: string) => {
    const c = canonicalRole(r);
    return c === ROLE.manager || c === ROLE.admin;
  };
  if ((user.roles ?? []).some(isMgr)) out.push("app_role");
  if (dir.overrides(email).some(isMgr)) out.push("override");
  if (admin) out.push("admin_email");
  if (cfg.managerFromOrgChart && managesActive(email, dir)) out.push("org_chart");
  return out;
}

export function isAdmin(user: Caller | null, dir: Directory, cfg: AccessConfig): boolean {
  return rolesOf(user, dir, cfg).includes(ROLE.admin);
}

export function isManager(user: Caller | null, dir: Directory, cfg: AccessConfig): boolean {
  return rolesOf(user, dir, cfg).includes(ROLE.manager);
}

/** The highest role, for the nav chip. */
export function highestRole(roles: string[]): Role | null {
  for (const r of [ROLE.admin, ROLE.manager, ROLE.user]) if (roles.includes(r)) return r;
  return null;
}

/**
 * Everyone a manager manages: direct reports, or with scope "tree" the whole subtree. Cycles in
 * the reporting data (A manages B manages A) are walked once; the manager is never their own report.
 */
export function managedBy(managerEmail: string, dir: Directory, scope: AccessConfig["managerScope"]): string[] {
  const root = lower(managerEmail);
  const seen = new Set<string>([root]);
  const out: string[] = [];
  let frontier = [root];
  while (frontier.length) {
    const next: string[] = [];
    for (const m of frontier) {
      for (const r of dir.reportsOf(m)) {
        const e = lower(r);
        if (!e || seen.has(e)) continue;
        seen.add(e);
        out.push(e);
        next.push(e);
      }
    }
    if (scope === "direct") break;
    frontier = next;
  }
  return out;
}

/**
 * Owner addresses whose meetings the person may see, or "all" (admins, sign-in off). A person with
 * no role sees nothing; a User sees their own; a Manager also sees the people they manage.
 */
export function visibleOwners(user: Caller | null, dir: Directory, cfg: AccessConfig): Set<string> | "all" {
  if (!cfg.authEnabled) return "all";
  const roles = rolesOf(user, dir, cfg);
  if (roles.includes(ROLE.admin)) return "all";
  if (!user?.email || roles.length === 0) return new Set();
  const own = lower(user.email);
  const out = new Set([own]);
  if (roles.includes(ROLE.manager)) for (const e of managedBy(own, dir, cfg.managerScope)) out.add(e);
  return out;
}

/**
 * May the person manage a meeting with this metadata (stop the bot, rename it, notes
 * passes)? Owner, their managers, admins. Unowned meetings: admins only (sign-in on). Viewers: no.
 */
export function canManage(user: Caller | null, meta: OwnedMeta | null | undefined, dir: Directory, cfg: AccessConfig): boolean {
  const owners = visibleOwners(user, dir, cfg);
  if (owners === "all") return true;
  const owner = lower(meta?.owner?.email);
  return Boolean(owner) && owners.has(owner);
}

/** Whether the person is listed as a viewer of the meeting (and still holds a role). */
export function isViewer(user: Caller | null, meta: OwnedMeta | null | undefined, dir: Directory, cfg: AccessConfig): boolean {
  if (!cfg.authEnabled || !user?.email || !meta?.viewers?.length) return false;
  if (rolesOf(user, dir, cfg).length === 0) return false;
  const me = lower(user.email);
  return meta.viewers.some((v) => lower(v?.email) === me);
}

/** May the person see (read) a meeting with this metadata? canManage, or listed as a viewer. */
export function canSee(user: Caller | null, meta: OwnedMeta | null | undefined, dir: Directory, cfg: AccessConfig): boolean {
  return canManage(user, meta, dir, cfg) || isViewer(user, meta, dir, cfg);
}

/** Same rule for anything identified only by a person's address (calendar organisers). */
export function canSeeOwner(user: Caller | null, ownerEmail: string | null | undefined, dir: Directory, cfg: AccessConfig): boolean {
  return canSee(user, ownerEmail ? { owner: { email: ownerEmail } } : null, dir, cfg);
}
