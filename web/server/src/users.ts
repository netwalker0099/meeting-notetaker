/**
 * The people who use the app and who manages whom (access.ts reads it to decide visibility).
 *
 * Memory first, like every other store: reads never wait. Without Postgres (DATABASE_URL unset)
 * the whole store is data/users.json (next to meta.json), rewritten on each change. With Postgres
 * the tables `users` and `user_reports` (migration 003) are the store: `ready()` imports
 * users.json once (when the tables are empty) and loads them; every change updates memory and
 * queues an ordered write-through (storage.ts queueWrite).
 *
 * A person is upserted on every sign-in (source "signin"), found by the Entra sync ("entra") or
 * added by an admin ("admin"). Reporting lines are rows manager -> report with a source: rows an
 * admin saved always win; the Entra sync (USERS_SYNC_FROM_ENTRA=true, hourly) reads the whole
 * tenant's org chart in one paged directory query, adds and removes only its own rows and leaves
 * alone every manager whose list an admin has edited. People in AUTH_ALLOWED_DOMAIN whom the
 * directory no longer returns (removed or disabled) are marked inactive, never deleted: they lose
 * their Entra lines and every role (access.ts), and keep their admin lines.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalRole, ROLE, type Directory, type Role } from "./access.js";
import { db } from "./db.js";
import { pgActive, queueWrite } from "./storage.js";

export type UserSource = "signin" | "entra" | "admin";

export interface UserRecord {
  email: string;
  name: string;
  /** Extra roles an admin gave this person here (Manager, Admin), unioned with the token's. */
  roles_override: Role[];
  /** App roles in the ID token at the last sign-in (shown on the Admin page). */
  token_roles: string[];
  source: UserSource;
  first_seen: string;
  /** Last sign-in or visit; null for someone who has never signed in. */
  last_seen: string | null;
  /** From the Entra directory (null when unknown). */
  job_title?: string | null;
  department?: string | null;
  /** False once the Entra sync no longer finds the person (removed or disabled). Default true. */
  active?: boolean;
}

export interface ReportRow {
  manager_email: string;
  report_email: string;
  source: "admin" | "entra";
  updated_at: string;
}

export interface SyncStatus {
  /** Graph configured and USERS_SYNC_FROM_ENTRA=true. */
  configured: boolean;
  running: boolean;
  last_run_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
  /** Rows the last successful run left from Entra. */
  entra_rows: number;
  /** People the last successful run read from the directory (in the allowed domain). */
  people: number;
  /** People and lines the last successful run added, changed, deactivated or removed. */
  changed: number;
  /** People the last successful run would have deactivated but the guard kept (0: guard not hit). */
  deactivation_skipped: number;
}

/** One person from the directory read, already filtered to the allowed domain. */
export interface DirectoryPerson {
  email: string;
  /** The UPN when it differs from `email` (sign-in uses the UPN): counts as present too. */
  alt?: string | null;
  name: string;
  job_title: string | null;
  department: string | null;
  /** Manager's address (mail or UPN), or null. */
  manager: string | null;
}

export interface DirectoryResult {
  people: number;
  lines: number;
  changed: number;
  /** Missing people left active because the deactivation guard held (0 when it did not). */
  deactivation_skipped: number;
}

/** USERS_SYNC_DEACTIVATE_MAX_PCT: default 20; a bad value falls back to it. */
export function deactivateMaxPct(env: NodeJS.ProcessEnv): number {
  const n = Number((env.USERS_SYNC_DEACTIVATE_MAX_PCT ?? "").trim() || 20);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 20;
}

interface FileShape {
  users: Record<string, UserRecord>;
  reports: ReportRow[];
}

export const DEFAULT_USERS_FILE = resolve(process.cwd(), process.env.NOTES_DIR ?? "data/notes", "../users.json");

const lower = (s: unknown) => (typeof s === "string" ? s.trim().toLowerCase() : "");
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const validEmail = (s: string) => EMAIL.test(s) && s.length <= 254;
const OVERRIDABLE: Role[] = [ROLE.manager, ROLE.admin];
const pairKey = (m: string, r: string) => `${m}>${r}`;

export class UsersStore implements Directory {
  private users = new Map<string, UserRecord>();
  private reports = new Map<string, ReportRow>(); // pairKey -> row
  /** Queued visits: last_seen is written at most every 15 minutes per person. */
  private static readonly TOUCH_MS = 15 * 60_000;

  constructor(private readonly file: string = DEFAULT_USERS_FILE) {
    this.loadFile();
  }

  // ---- Directory (access.ts) ---------------------------------------------------------------------

  overrides(email: string): string[] {
    return this.users.get(lower(email))?.roles_override ?? [];
  }

  reportsOf(managerEmail: string): string[] {
    const m = lower(managerEmail);
    const out: string[] = [];
    for (const r of this.reports.values()) if (r.manager_email === m) out.push(r.report_email);
    return out;
  }

  isActive(email: string): boolean {
    return this.users.get(lower(email))?.active !== false;
  }

  // ---- reads ---------------------------------------------------------------------------------------

  get(email: string): UserRecord | undefined {
    return this.users.get(lower(email));
  }

  list(): UserRecord[] {
    return [...this.users.values()].sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
  }

  reportRows(): ReportRow[] {
    return [...this.reports.values()].sort((a, b) => a.manager_email.localeCompare(b.manager_email) || a.report_email.localeCompare(b.report_email));
  }

  /** The person's manager(s): admin rows first. */
  managersOf(email: string): string[] {
    const e = lower(email);
    return this.reportRows()
      .filter((r) => r.report_email === e)
      .sort((a, b) => (a.source === b.source ? 0 : a.source === "admin" ? -1 : 1))
      .map((r) => r.manager_email);
  }

  /** Whether an admin has saved this manager's list (the sync then leaves it alone). */
  adminManaged(managerEmail: string): boolean {
    const m = lower(managerEmail);
    for (const r of this.reports.values()) if (r.manager_email === m && r.source === "admin") return true;
    return false;
  }

  // ---- writes --------------------------------------------------------------------------------------

  /** Every sign-in: create or refresh the person, record the token's roles and the time. */
  signIn(p: { email: string; name: string; roles?: string[] }, now = new Date()): UserRecord {
    const email = lower(p.email);
    const prev = this.users.get(email);
    const rec: UserRecord = {
      email,
      name: p.name?.trim() || prev?.name || email,
      roles_override: prev?.roles_override ?? [],
      token_roles: [...new Set((p.roles ?? []).map(String))].slice(0, 20),
      source: prev?.source ?? "signin",
      first_seen: prev?.first_seen ?? now.toISOString(),
      last_seen: now.toISOString(),
      job_title: prev?.job_title ?? null,
      department: prev?.department ?? null,
      active: prev?.active ?? true,
    };
    this.putUser(rec);
    return rec;
  }

  /** A visit with a valid session (GET /api/me): refresh last_seen, at most every 15 minutes. */
  touch(p: { email: string; name: string; roles?: string[] }, now = new Date()) {
    const prev = this.users.get(lower(p.email));
    if (prev?.last_seen && now.getTime() - Date.parse(prev.last_seen) < UsersStore.TOUCH_MS) return;
    this.signIn(p, now);
  }

  /** Admin: add someone who has not signed in yet (so they can be given a manager or roles). */
  ensure(email: string, name: string | null, source: UserSource, now = new Date()): UserRecord {
    const e = lower(email);
    const prev = this.users.get(e);
    if (prev) {
      if (name && (prev.name === prev.email || source === "entra") && prev.name !== name) this.putUser({ ...prev, name });
      return this.users.get(e)!;
    }
    const rec: UserRecord = { email: e, name: name?.trim() || e, roles_override: [], token_roles: [], source, first_seen: now.toISOString(), last_seen: null, job_title: null, department: null, active: true };
    this.putUser(rec);
    return rec;
  }

  /** Admin: add or remove a local role override (Manager or Admin). */
  setOverride(email: string, role: string, on: boolean): UserRecord {
    const r = canonicalRole(role);
    if (!r || !OVERRIDABLE.includes(r)) throw new Error(`override must be one of ${OVERRIDABLE.join(", ")}`);
    const rec = this.ensure(email, null, "admin");
    const set = new Set(rec.roles_override);
    if (on) set.add(r);
    else set.delete(r);
    const next = { ...rec, roles_override: OVERRIDABLE.filter((x) => set.has(x)) };
    this.putUser(next);
    return next;
  }

  /**
   * Admin: who this manager manages, replacing their whole list with admin rows. An empty list
   * removes the admin rows (the Entra sync may then fill the list again).
   */
  setReports(managerEmail: string, reportEmails: string[], now = new Date()): string[] {
    const m = lower(managerEmail);
    const want = [...new Set(reportEmails.map(lower).filter((e) => e && e !== m))];
    this.ensure(m, null, "admin", now);
    for (const e of want) this.ensure(e, null, "admin", now);
    const removed: ReportRow[] = [];
    for (const [k, r] of this.reports) {
      if (r.manager_email === m) {
        this.reports.delete(k);
        removed.push(r);
      }
    }
    const added: ReportRow[] = want.map((e) => ({ manager_email: m, report_email: e, source: "admin", updated_at: now.toISOString() }));
    for (const r of added) this.reports.set(pairKey(r.manager_email, r.report_email), r);
    this.persistReports(`manager ${m}`, async () => {
      const c = db();
      await c.query(`DELETE FROM user_reports WHERE manager_email = $1`, [m]);
      for (const r of added) {
        await c.query(`INSERT INTO user_reports (manager_email, report_email, source, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (manager_email, report_email) DO UPDATE SET source = EXCLUDED.source, updated_at = EXCLUDED.updated_at`, [r.manager_email, r.report_email, r.source, r.updated_at]);
      }
    });
    return want;
  }

  /**
   * Entra sync result: replace the store's "entra" rows with these pairs, except for managers an
   * admin has edited and pairs an admin row already covers. Returns the number of entra rows kept.
   */
  applyEntra(pairs: { manager: { email: string; name?: string }; report: { email: string; name?: string } }[], now = new Date()): number {
    for (const p of pairs) {
      const m = lower(p.manager.email);
      const r = lower(p.report.email);
      if (!validEmail(m) || !validEmail(r) || m === r) continue;
      this.ensure(m, p.manager.name ?? null, "entra", now);
      this.ensure(r, p.report.name ?? null, "entra", now);
    }
    return this.replaceEntraLines(pairs.map((p) => [p.manager.email, p.report.email] as [string, string]), now).rows;
  }

  /**
   * The whole-tenant org chart (syncFromEntra): upsert every person (name, job title, department,
   * active again), mark people in `domain` whom the directory did not return inactive, and replace
   * the entra lines with manager -> report pairs between active people (admin-edited managers keep
   * their lists). Writes once per changed person and once for the lines.
   *
   * People an admin added by hand (source "admin") are never deactivated. Guard against a partial
   * or wrong answer: when more than `maxPct` percent of the active people in the domain (and at
   * least 3) would be deactivated, nobody is, and their Entra lines stay; additions and lines for
   * the people returned still apply.
   */
  applyDirectory(people: DirectoryPerson[], domain: string, now = new Date(), maxPct = 20): DirectoryResult {
    const dom = `@${lower(domain).replace(/^@/, "")}`;
    const present = new Set<string>();
    const changed: UserRecord[] = [];
    for (const p of people) {
      const email = lower(p.email);
      if (!validEmail(email)) continue;
      present.add(email);
      if (p.alt) present.add(lower(p.alt));
      const prev = this.users.get(email);
      const next: UserRecord = prev
        ? { ...prev, name: p.name?.trim() || prev.name, job_title: p.job_title ?? null, department: p.department ?? null, active: true }
        : { email, name: p.name?.trim() || email, roles_override: [], token_roles: [], source: "entra", first_seen: now.toISOString(), last_seen: null, job_title: p.job_title ?? null, department: p.department ?? null, active: true };
      if (!prev || prev.name !== next.name || (prev.job_title ?? null) !== next.job_title || (prev.department ?? null) !== next.department || prev.active === false) changed.push(next);
    }
    for (const u of changed) this.users.set(u.email, u); // the people returned first: they count as active
    const activeInDomain = [...this.users.values()].filter((u) => u.active !== false && u.email.endsWith(dom));
    const missing = activeInDomain.filter((u) => !present.has(u.email) && u.source !== "admin");
    const guard = missing.length >= 3 && missing.length > (activeInDomain.length * maxPct) / 100;
    const keep = new Set<string>();
    if (guard) for (const u of missing) keep.add(u.email);
    else for (const u of missing) changed.push({ ...u, active: false });
    for (const u of changed) this.users.set(u.email, u);
    this.persistUsers(changed);
    const pairs: [string, string][] = [];
    for (const p of people) {
      const m = lower(p.manager);
      const r = lower(p.email);
      if (m && present.has(m) && this.isActive(m) && this.isActive(r)) pairs.push([m, r]);
    }
    const lines = this.replaceEntraLines(pairs, now, keep);
    return { people: people.length, lines: lines.rows, changed: changed.length + lines.changed, deactivation_skipped: guard ? missing.length : 0 };
  }

  /** Replace the "entra" rows (see applyEntra); returns the rows kept and the rows added or removed. */
  private replaceEntraLines(pairs: [string, string][], now: Date, keep: Set<string> = new Set()): { rows: number; changed: number } {
    const want = new Map<string, ReportRow>();
    for (const [mRaw, rRaw] of pairs) {
      const m = lower(mRaw);
      const r = lower(rRaw);
      if (!validEmail(m) || !validEmail(r) || m === r) continue;
      if (this.adminManaged(m)) continue;
      want.set(pairKey(m, r), { manager_email: m, report_email: r, source: "entra", updated_at: now.toISOString() });
    }
    let changed = 0;
    for (const [k, row] of this.reports) {
      if (row.source === "entra" && !want.has(k) && !keep.has(row.manager_email) && !keep.has(row.report_email)) {
        this.reports.delete(k);
        changed++;
      }
    }
    for (const [k, row] of want) {
      if (this.reports.has(k)) continue; // an admin row wins; an existing entra row stays as is
      this.reports.set(k, row);
      changed++;
    }
    const rows = [...this.reports.values()].filter((r) => r.source === "entra");
    if (changed) {
      this.persistReports("entra sync", async () => {
        const c = db();
        await c.query(`DELETE FROM user_reports WHERE source = 'entra'`);
        for (const r of rows) {
          await c.query(`INSERT INTO user_reports (manager_email, report_email, source, updated_at) VALUES ($1, $2, 'entra', $3) ON CONFLICT (manager_email, report_email) DO NOTHING`, [r.manager_email, r.report_email, r.updated_at]);
        }
      });
    }
    return { rows: rows.length, changed };
  }

  private putUser(rec: UserRecord) {
    this.users.set(rec.email, rec);
    this.persistUsers([rec]);
  }

  /** Write people already set in memory: one queued upsert each (Postgres), or one file write. */
  private persistUsers(recs: UserRecord[]) {
    if (!recs.length) return;
    if (!pgActive()) return this.saveFile();
    for (const rec of recs) {
      const snap = structuredClone(rec);
      queueWrite(`users:${rec.email}`, `users ${rec.email}`, async () => {
        await db().query(
          `INSERT INTO users (email, name, roles_override, token_roles, source, first_seen, last_seen, job_title, department, active, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
           ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, roles_override = EXCLUDED.roles_override,
             token_roles = EXCLUDED.token_roles, source = EXCLUDED.source, last_seen = EXCLUDED.last_seen,
             job_title = EXCLUDED.job_title, department = EXCLUDED.department, active = EXCLUDED.active, updated_at = now()`,
          [snap.email, snap.name, snap.roles_override, snap.token_roles, snap.source, snap.first_seen, snap.last_seen, snap.job_title ?? null, snap.department ?? null, snap.active !== false],
        );
      });
    }
  }

  private persistReports(label: string, run: () => Promise<void>) {
    // One ordered queue for all reporting-line writes: a sync and an admin edit never interleave.
    if (pgActive()) queueWrite("user_reports", `user_reports ${label}`, run, false);
    else this.saveFile();
  }

  // ---- JSON file -----------------------------------------------------------------------------------

  private loadFile() {
    try {
      if (!existsSync(this.file)) return;
      const d = JSON.parse(readFileSync(this.file, "utf8")) as Partial<FileShape>;
      this.fill(Object.values(d.users ?? {}), d.reports ?? []);
    } catch {
      /* unreadable: start empty; the next change rewrites it */
    }
  }

  private fill(users: UserRecord[], reports: ReportRow[]) {
    this.users.clear();
    this.reports.clear();
    for (const u of users) {
      if (!u?.email) continue;
      const email = lower(u.email);
      this.users.set(email, {
        email,
        name: u.name || email,
        roles_override: (u.roles_override ?? []).map((r) => canonicalRole(r)).filter((r): r is Role => Boolean(r)),
        token_roles: u.token_roles ?? [],
        source: u.source ?? "signin",
        first_seen: u.first_seen ?? new Date().toISOString(),
        last_seen: u.last_seen ?? null,
        job_title: u.job_title ?? null,
        department: u.department ?? null,
        active: u.active !== false,
      });
    }
    for (const r of reports) {
      const m = lower(r?.manager_email);
      const e = lower(r?.report_email);
      if (!m || !e || m === e) continue;
      this.reports.set(pairKey(m, e), { manager_email: m, report_email: e, source: r.source === "entra" ? "entra" : "admin", updated_at: r.updated_at ?? new Date().toISOString() });
    }
  }

  private saveFile() {
    mkdirSync(dirname(this.file), { recursive: true });
    const body: FileShape = { users: Object.fromEntries(this.users), reports: this.reportRows() };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(body, null, 1));
    renameSync(tmp, this.file);
  }

  // ---- Postgres ------------------------------------------------------------------------------------

  /**
   * After storageReady(): with Postgres, import users.json once (both tables empty) and load the
   * tables into memory. Without Postgres: nothing (the file was read at construction).
   */
  async ready(log?: { info: (o: unknown, m?: string) => void }): Promise<void> {
    if (!pgActive()) return;
    const q = db();
    const empty = (await q.query(`SELECT (SELECT count(*) FROM users) + (SELECT count(*) FROM user_reports) AS n`)).rows[0].n === 0;
    if (empty && (this.users.size || this.reports.size)) {
      for (const u of this.users.values()) {
        await q.query(
          `INSERT INTO users (email, name, roles_override, token_roles, source, first_seen, last_seen, job_title, department, active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (email) DO NOTHING`,
          [u.email, u.name, u.roles_override, u.token_roles, u.source, u.first_seen, u.last_seen, u.job_title ?? null, u.department ?? null, u.active !== false],
        );
      }
      for (const r of this.reports.values()) {
        await q.query(`INSERT INTO user_reports (manager_email, report_email, source, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [r.manager_email, r.report_email, r.source, r.updated_at]);
      }
      log?.info({ users: this.users.size, reports: this.reports.size }, "import: users.json into postgres");
    }
    await this.reload();
  }

  /** Load both tables into memory (startup; tests use it to simulate a restart). */
  async reload(): Promise<void> {
    const q = db();
    const users = (await q.query<UserRecord>(`SELECT email, name, roles_override, token_roles, source, first_seen, last_seen, job_title, department, active FROM users`)).rows;
    const reports = (await q.query<ReportRow>(`SELECT manager_email, report_email, source, updated_at FROM user_reports`)).rows;
    this.fill(users, reports);
  }
}

export const users = new UsersStore();

// ---- Entra sync ----------------------------------------------------------------------------------

export type GraphGet = (path: string, init?: RequestInit) => Promise<Response>;

interface GraphUser {
  id?: string;
  displayName?: string | null;
  mail?: string | null;
  userPrincipalName?: string | null;
  jobTitle?: string | null;
  department?: string | null;
  userType?: string | null;
  accountEnabled?: boolean | null;
  manager?: GraphUser | null;
  "@odata.type"?: string;
}

/**
 * How the directory is read. "plain": the filter as a standard query (userType and accountEnabled
 * both support `eq` without advanced query); "advanced": the same with ConsistencyLevel: eventual
 * and $count=true, for a tenant that rejects the plain form; "client": no $filter at all, members
 * with enabled accounts picked here. Only a 400 moves on to the next form; the form that worked is
 * tried first next time.
 */
export type QueryMode = "plain" | "advanced" | "client";
export const QUERY_MODES: QueryMode[] = ["plain", "advanced", "client"];

const FILTER = "userType eq 'Member' and accountEnabled eq true";
const USER_SELECT = "id,displayName,mail,userPrincipalName,jobTitle,department,userType,accountEnabled";
const MANAGER_EXPAND = "manager($select=id,mail,userPrincipalName,displayName)";
const MAX_PAGES = 500; // 999 a page: far beyond any tenant this serves; stops a nextLink loop

/** The first page's path for a query form. */
export function directoryQuery(mode: QueryMode): string {
  const q = [
    mode === "client" ? "" : `$filter=${encodeURIComponent(FILTER)}`,
    `$select=${USER_SELECT}`,
    `$expand=${encodeURIComponent(MANAGER_EXPAND)}`,
    "$top=999",
    mode === "advanced" ? "$count=true" : "",
  ].filter(Boolean);
  return `/v1.0/users?${q.join("&")}`;
}

/** The person's address in the allowed domain: mail first, then the UPN; null when neither is. */
export function addressIn(u: GraphUser, domain: string): string | null {
  const dom = `@${lower(domain).replace(/^@/, "")}`;
  for (const a of [lower(u.mail), lower(u.userPrincipalName)]) if (a && a.endsWith(dom)) return a;
  return null;
}

/**
 * Directory pages as people: members with an enabled account (checked again here, so the "client"
 * form and a lax server agree), in the allowed domain, one per address. A manager outside the
 * domain (or an org contact) counts as no manager.
 */
export function parseDirectory(pages: { value?: GraphUser[] }[], domain: string): DirectoryPerson[] {
  const out = new Map<string, DirectoryPerson>();
  const isUser = (u: GraphUser) => !u["@odata.type"] || u["@odata.type"] === "#microsoft.graph.user";
  for (const page of pages) {
    for (const u of page.value ?? []) {
      if (!isUser(u)) continue;
      if (u.userType && u.userType !== "Member") continue;
      if (u.accountEnabled === false) continue;
      const email = addressIn(u, domain);
      if (!email || !validEmail(email)) continue;
      const upn = lower(u.userPrincipalName);
      const m = u.manager && isUser(u.manager) ? addressIn(u.manager, domain) : null;
      out.set(email, {
        email,
        alt: upn && upn !== email ? upn : null,
        name: (u.displayName ?? "").trim() || email,
        job_title: u.jobTitle?.trim() || null,
        department: u.department?.trim() || null,
        manager: m && m !== email ? m : null,
      });
    }
  }
  return [...out.values()];
}

export class GraphError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Every page of one query form. Error messages carry the status and Graph's error code, never a token. */
async function readDirectory(graph: GraphGet, mode: QueryMode): Promise<{ value?: GraphUser[] }[]> {
  const init: RequestInit | undefined = mode === "advanced" ? { headers: { ConsistencyLevel: "eventual" } } : undefined;
  const pages: { value?: GraphUser[] }[] = [];
  let next: string | null = directoryQuery(mode);
  while (next) {
    if (pages.length >= MAX_PAGES) throw new Error(`Graph /users returned more than ${MAX_PAGES} pages; stopped`);
    const res = await graph(next, init);
    if (!res.ok) {
      let code = "";
      try {
        const body = (await res.json()) as { error?: { code?: string; message?: string } };
        code = [body.error?.code, body.error?.message].filter(Boolean).join(": ").slice(0, 200);
      } catch {
        /* not JSON */
      }
      throw new GraphError(res.status, `Graph ${res.status} on /users${code ? `: ${code}` : ""}`);
    }
    const page = (await res.json()) as { value?: GraphUser[]; "@odata.nextLink"?: string };
    pages.push(page);
    next = page["@odata.nextLink"] ?? null;
  }
  return pages;
}

export interface SyncOptions {
  /** AUTH_ALLOWED_DOMAIN (default example.com: set it). */
  domain: string;
  /** The query form that worked last time (tried first). */
  mode?: QueryMode;
  /** Deactivation guard threshold in percent (USERS_SYNC_DEACTIVATE_MAX_PCT, default 20). */
  maxPct?: number;
}

/**
 * One pass of the Entra sync: one paged read of the whole directory
 * (GET /v1.0/users?$filter=userType eq 'Member' and accountEnabled eq true&$select=...
 * &$expand=manager($select=...)&$top=999, following @odata.nextLink), then
 * UsersStore.applyDirectory. Needs the User.Read.All application permission. A 400 moves to the
 * next query form (QueryMode); any other failure, or a directory with nobody in the domain, aborts
 * the pass and leaves the store as it was.
 */
export async function syncFromEntra(store: UsersStore, graph: GraphGet, opts: SyncOptions): Promise<DirectoryResult & { mode: QueryMode }> {
  const domain = lower(opts.domain || "example.com").replace(/^@/, "");
  const order = opts.mode ? [opts.mode, ...QUERY_MODES.filter((m) => m !== opts.mode)] : QUERY_MODES;
  let last: unknown = null;
  for (const mode of order) {
    let pages: { value?: GraphUser[] }[];
    try {
      pages = await readDirectory(graph, mode);
    } catch (err) {
      last = err;
      if (err instanceof GraphError && err.status === 400) continue;
      throw err;
    }
    const people = parseDirectory(pages, domain);
    if (!people.length) throw new Error(`Graph /users returned nobody in @${domain}; nothing changed`);
    return { ...store.applyDirectory(people, domain, new Date(), opts.maxPct ?? 20), mode };
  }
  throw last instanceof Error ? last : new Error("Graph /users failed");
}

type Log = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void };

/** Hourly scheduler and status for the Admin page. */
export class EntraSync {
  status: SyncStatus;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<SyncStatus> | null = null;
  private mode: QueryMode | undefined;

  constructor(
    private readonly store: UsersStore,
    private readonly graph: GraphGet,
    configured: boolean,
    private readonly domain: string,
    private readonly log?: Log,
    private readonly maxPct = 20,
  ) {
    this.status = {
      configured,
      running: false,
      last_run_at: null,
      last_ok_at: null,
      last_error: null,
      entra_rows: store.reportRows().filter((r) => r.source === "entra").length,
      people: store.list().filter((u) => u.source === "entra" || u.job_title || u.department).length,
      changed: 0,
      deactivation_skipped: 0,
    };
  }

  start(everyMs = 60 * 60_000) {
    if (!this.status.configured || this.timer) return;
    setTimeout(() => void this.run(), 30_000).unref();
    this.timer = setInterval(() => void this.run(), everyMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  run(): Promise<SyncStatus> {
    if (!this.status.configured) return Promise.resolve(this.status);
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      this.status = { ...this.status, running: true, last_run_at: new Date().toISOString() };
      try {
        const r = await syncFromEntra(this.store, this.graph, { domain: this.domain, mode: this.mode, maxPct: this.maxPct });
        this.mode = r.mode;
        this.status = { ...this.status, last_ok_at: new Date().toISOString(), last_error: null, entra_rows: r.lines, people: r.people, changed: r.changed, deactivation_skipped: r.deactivation_skipped };
        if (r.deactivation_skipped) {
          this.log?.warn({ missing: r.deactivation_skipped, max_pct: this.maxPct }, `users: entra sync would have deactivated ${r.deactivation_skipped} people (over ${this.maxPct}% of active); guard held, nobody deactivated`);
        }
        this.log?.info({ people: r.people, lines: r.lines, changed: r.changed, query: r.mode }, "users: entra org chart sync done");
      } catch (err) {
        const message = (err as Error).message.slice(0, 300);
        this.status = { ...this.status, last_error: message };
        this.log?.warn({ status: err instanceof GraphError ? err.status : null, err: message }, "users: entra org chart sync failed");
      } finally {
        this.status = { ...this.status, running: false };
        this.inFlight = null;
      }
      return this.status;
    })();
    return this.inFlight;
  }
}
