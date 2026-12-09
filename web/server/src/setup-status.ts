/**
 * Sign-in and Microsoft 365 setup status for the Admin page (setup-routes.ts serves it).
 *
 * `setupStatus(env, ctx)` judges each requirement on this server from the environment plus a few
 * probes the caller injects (DNS, local addresses, the Graph token's roles, the TLS certificate,
 * the users store, calendar and hook health), so tests can stub every one. The report is
 * JSON-able and never carries a secret value: secrets are reported as "set" / "not set" with a
 * length at most. The client (SetupPanel.tsx) holds the instructions; this file holds the checks.
 */
import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";

export type StepState = "done" | "needed" | "optional" | "blocked";
export type StepId = "dns" | "tls" | "entra" | "graph" | "roles" | "calendar" | "mail";

export interface SetupStep {
  id: StepId;
  title: string;
  state: StepState;
  detail: string;
  values: Record<string, string>;
}

/** How an admin restarts the server on the Mac (tools/mac/notetaker; launchd starts it again). */
export const RESTART_COMMAND = "notetaker restart server";

export interface SetupReport {
  summary: { signin: "on" | "off"; tls: boolean; publicUrl: string | null; nextStep: StepId | null; checkedAt: string; restartCommand: string };
  steps: SetupStep[];
}

export interface CertInfo {
  subject: string;
  sans: string[];
  validTo: string;
  /** PFX is configured but not parsed (node:crypto reads PEM only). */
  pfx: boolean;
}

/**
 * var/certbot/status.json (notetaker-home.ts) as tools/mac-certbot/renew.sh and deploy-hook.sh write it, or the
 * reason it could not be read. null: no status file.
 */
export type CertbotStatus = { ran_at: string | null; ok: boolean | null; next_expiry: string | null; output_tail?: string } | { error: string };

export type GraphRoles = { roles: string[] } | { error: string };

export interface UserCounts {
  people: number;
  /** People with an app role from the token or an admin override. */
  with_roles: number;
  admins: number;
}

export interface CalendarHealth {
  enabled: boolean;
  mailbox?: string;
  watched: number;
  last_poll_at: string | null;
  last_error?: string | null;
}

export interface HooksHealth {
  email: boolean;
}

/** The Entra org chart sync (users.ts EntraSync status) and what the store holds now. */
export interface OrgChartHealth {
  /** Graph configured and USERS_SYNC_FROM_ENTRA=true in the running server. */
  configured: boolean;
  last_run_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
  /** People the last successful run read; reporting lines from Entra now; people with a report. */
  people: number;
  entra_lines: number;
  managers: number;
  /** People the last run would have deactivated but the guard kept (0: not hit). */
  deactivation_skipped?: number;
}

export interface SetupCtx {
  /** Sign-in is on in the running server (auth.ts authEnabled()). */
  signinOn: boolean;
  /** The running server listens with TLS (tls.ts TLS_ENABLED). */
  tlsActive: boolean;
  resolveHost: (host: string) => Promise<string[]>;
  localAddresses: () => string[];
  /** This machine's short host name, for the suggested certificate names. */
  hostName?: () => string;
  /** Granted application roles from an app-only Graph token; `force` bypasses the cache. */
  graphRoles: (force?: boolean) => Promise<GraphRoles>;
  tlsCert: () => CertInfo | null;
  /** The certbot renewal status file (CERTBOT_STATUS_FILE); null or absent when there is none. */
  certbotStatus?: () => CertbotStatus | null;
  userCounts: () => UserCounts;
  calendarHealth: () => CalendarHealth | null;
  hooksHealth: () => HooksHealth | null;
  /** The org chart sync; null or absent when unknown (tests, older callers). */
  orgChart?: () => OrgChartHealth | null;
  force?: boolean;
  now?: () => number;
}

export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const GRAPH_PERMISSIONS = {
  required: ["Calendars.Read", "Mail.Send"],
  optional: ["User.Read.All", "Organization.Read.All"],
};
const DAY_MS = 24 * 3600_000;

// ---- helpers (pure, exported for the tests) ------------------------------------------------------

const s = (v: string | undefined) => (v ?? "").trim();
const hasRole = (roles: string[], r: string) => roles.some((x) => x.toLowerCase() === r.toLowerCase());
const yesNo = (b: boolean) => (b ? "set" : "not set");
const flag = (v: string | undefined) => s(v).toLowerCase() === "true";

/** "set (40 chars)" / "not set": never the value. */
export function secretState(v: string | undefined): string {
  const t = v ?? "";
  return t ? `set (${t.length} chars)` : "not set";
}

/** Host of a URL without brackets, lower-cased; null when unparseable. */
export function urlHost(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
}

export function isIpLiteral(host: string): boolean {
  return isIP(host) !== 0;
}

export function isLocalhost(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1";
}

/** Subject alternative names from X509Certificate.subjectAltName ("DNS:a, IP Address:1.2.3.4"). */
export function parseSans(text: string | undefined): string[] {
  if (!text) return [];
  return text
    .split(/,\s*/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.replace(/^IP Address:/i, "IP:"));
}

/** Whether the SANs cover a host name or IP (wildcards match one label, as browsers do). */
export function sanCovers(host: string, sans: string[]): boolean {
  const h = host.toLowerCase();
  for (const san of sans) {
    const [kind, ...rest] = san.split(":");
    const v = rest.join(":").trim().toLowerCase();
    if (kind.toUpperCase() === "IP") {
      if (v === h) return true;
      continue;
    }
    if (kind.toUpperCase() !== "DNS") continue;
    if (v === h) return true;
    if (v.startsWith("*.")) {
      const suffix = v.slice(1);
      if (h.endsWith(suffix) && !h.slice(0, -suffix.length).includes(".") && h.length > suffix.length) return true;
    }
  }
  return false;
}

/** Parse the first certificate of a PEM file (the leaf; a chain may follow). */
export function certInfoFromPem(pem: string | Buffer): CertInfo {
  const x = new X509Certificate(pem);
  return { subject: x.subject.replace(/\n/g, ", "), sans: parseSans(x.subjectAltName), validTo: new Date(x.validTo).toISOString(), pfx: false };
}

/**
 * A short, secret-free description of a token failure: the AADSTS code with the first sentence of
 * Entra's description, or the error's first line. Trace and correlation ids are dropped.
 */
export function shortGraphError(err: unknown): string {
  const e = err as { error?: unknown; error_description?: unknown; message?: unknown; cause?: unknown };
  const desc = typeof e?.error_description === "string" ? e.error_description : "";
  const msg = typeof e?.message === "string" ? e.message : String(err);
  const text = desc || msg;
  const code = /AADSTS\d+/.exec(text)?.[0];
  let first = text.split(/\r?\n|Trace ID:|Correlation ID:/)[0].replace(/AADSTS\d+:\s*/, "").trim();
  const dot = first.indexOf(". ");
  if (dot > 0) first = first.slice(0, dot + 1);
  if (first.length > 180) first = `${first.slice(0, 177)}...`;
  return code ? `${code}: ${first}` : first || "token request failed";
}

/** The `roles` claim of a JWT access token (no signature check: it came straight from Entra). */
export function rolesFromToken(token: string): string[] {
  const part = token.split(".")[1];
  if (!part) return [];
  try {
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { roles?: unknown };
    return Array.isArray(claims.roles) ? claims.roles.map(String) : [];
  } catch {
    return [];
  }
}

// ---- the report ---------------------------------------------------------------------------------

export async function setupStatus(env: NodeJS.ProcessEnv, ctx: SetupCtx): Promise<SetupReport> {
  const now = ctx.now ?? Date.now;
  const publicUrlRaw = s(env.PUBLIC_URL).replace(/\/+$/, "");
  const publicUrl = publicUrlRaw || null;
  const host = publicUrl ? urlHost(publicUrl) : null;
  const https = publicUrl ? publicUrl.toLowerCase().startsWith("https://") : false;
  const local = ctx.localAddresses();
  // Office LAN ranges first (10/8, 192.168/16), then 172.16/12 (often virtual switches), then the rest (tunnels).
  const rank = (a: string) => (/^(10|192\.168)\./.test(a) ? 0 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 1 : 2);
  const allV4 = local.filter((a) => isIP(a) === 4 && !a.startsWith("127.") && !a.startsWith("169.254.")).sort((x, y) => rank(x) - rank(y));
  // The address people already use (an IP PUBLIC_URL on this machine) is the one to name; otherwise
  // every LAN address, since virtual adapters cannot be told apart from here.
  const lanV4 = host && allV4.includes(host) ? [host] : allV4;
  const steps: SetupStep[] = [];
  let sanIps = lanV4; // narrowed to the addresses the name resolves to, when it resolves here

  // ---- dns ----
  {
    const values: Record<string, string> = { PUBLIC_URL: publicUrl ?? "not set", host: host ?? "", server_addresses: lanV4.join(", ") };
    let state: StepState = "needed";
    let detail: string;
    if (!publicUrl) detail = "PUBLIC_URL is not set.";
    else if (!host) detail = "PUBLIC_URL is not a valid URL.";
    else if (isIpLiteral(host)) detail = `PUBLIC_URL uses the IP address ${host}; Entra needs a host name for an https redirect URI.`;
    else if (isLocalhost(host)) detail = "PUBLIC_URL is localhost, which works only on this machine.";
    else {
      let addrs: string[] = [];
      let err = "";
      try {
        addrs = await ctx.resolveHost(host);
      } catch (e) {
        err = (e as { code?: string }).code ?? (e as Error).message;
      }
      values.resolves_to = addrs.join(", ");
      if (!addrs.length) detail = `${host} does not resolve${err ? ` (${err})` : ""}.`;
      else if (addrs.some((a) => local.includes(a))) {
        state = "done";
        sanIps = addrs.filter((a) => local.includes(a) && isIP(a) === 4);
        detail = `${host} resolves to ${addrs.join(", ")}, this server.`;
      } else detail = `${host} resolves to ${addrs.join(", ")}, not to this server (${lanV4.join(", ") || "no LAN address"}).`;
    }
    steps.push({ id: "dns", title: "DNS name", state, detail, values });
  }

  // ---- tls ----
  {
    const pfxSet = Boolean(s(env.TLS_PFX));
    const pemSet = Boolean(s(env.TLS_CERT) && s(env.TLS_KEY));
    const configured = pfxSet || pemSet;
    const suggested = [host && !isIpLiteral(host) && !isLocalhost(host) ? `DNS:${host}` : "", ctx.hostName ? `DNS:${ctx.hostName()}` : "", ...sanIps.map((a) => `IP:${a}`)].filter(Boolean);
    const values: Record<string, string> = {
      TLS_CERT: yesNo(Boolean(s(env.TLS_CERT))),
      TLS_KEY: yesNo(Boolean(s(env.TLS_KEY))),
      TLS_PFX: yesNo(pfxSet),
      TLS_PASSPHRASE: yesNo(Boolean(env.TLS_PASSPHRASE)),
      suggested_sans: [...new Set(suggested)].join(", "),
    };
    const problems: string[] = [];
    if (!configured) problems.push("No certificate configured (TLS_CERT + TLS_KEY, or TLS_PFX).");
    else if (!ctx.tlsActive) problems.push(`A certificate is configured but the server is not listening with TLS; restart it (${RESTART_COMMAND}).`);
    if (!https) problems.push(publicUrl ? "PUBLIC_URL is not https." : "PUBLIC_URL is not set.");
    let certLine = "";
    if (configured) {
      const cert = ctx.tlsCert();
      if (cert && !cert.pfx) {
        values.subject = cert.subject;
        values.sans = cert.sans.join(", ");
        values.expires = cert.validTo;
        const left = Math.floor((Date.parse(cert.validTo) - now()) / DAY_MS);
        certLine = ` Certificate ${cert.subject || "(no subject)"}, expires ${cert.validTo.slice(0, 10)} (${left} days).`;
        if (host && !sanCovers(host, cert.sans)) problems.push(`The certificate's names do not cover ${host}.`);
        if (left < 0) problems.push("The certificate has expired.");
        else if (left < 30) problems.push(`The certificate expires in ${left} days.`);
      } else if (cert?.pfx) certLine = " PFX configured (its names are not read here; check them when requesting it).";
      else problems.push("The certificate file could not be read.");
    }
    // Let's Encrypt via tools/mac-certbot: TLS_CERT under a certbot live/ dir, or its status file.
    const status = ctx.certbotStatus?.() ?? null;
    const viaCertbot = /[\\/]certbot[\\/]config[\\/]live[\\/]/.test(s(env.TLS_CERT));
    if (viaCertbot || status) {
      values.source = "certbot (Let's Encrypt)";
      const parts: string[] = [];
      if (!status) {
        parts.push("renewal has not run yet (no status file)");
        problems.push("certbot: no renewal status yet; load the com.meeting-notetaker.certbot-renew LaunchDaemon and kickstart it once.");
      } else if ("error" in status) {
        parts.push(`renewal status unreadable (${status.error})`);
        problems.push("certbot: the renewal status file could not be read.");
      } else {
        const ranAt = status.ran_at ? Date.parse(status.ran_at) : NaN;
        const ago = Number.isFinite(ranAt) ? Math.max(0, Math.floor((now() - ranAt) / DAY_MS)) : null;
        values.certbot_last_run = status.ran_at ?? "unknown";
        values.certbot_last_result = status.ok === null ? "unknown" : status.ok ? "ok" : "failed";
        const when = ago === null ? "" : ago === 0 ? " (today)" : ` (${ago} day${ago === 1 ? "" : "s"} ago)`;
        parts.push(`renewal last ran ${status.ran_at ? `${status.ran_at.slice(0, 16).replace("T", " ")}${when}` : "at an unknown time"}, ${values.certbot_last_result}`);
        const exp = status.next_expiry ? Date.parse(status.next_expiry) : NaN;
        if (Number.isFinite(exp)) {
          values.certbot_expiry = new Date(exp).toISOString();
          parts.push(`expires in ${Math.floor((exp - now()) / DAY_MS)} days`);
        }
        if (status.ok === false) {
          const last = (status.output_tail ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1)?.slice(0, 160);
          problems.push(`certbot: the last renewal failed${last ? ` (${last})` : ""}; see "notetaker logs certbot".`);
        }
        if (ago === null || ago > 3) problems.push(`certbot: the renewal job has not run for ${ago === null ? "an unknown time" : `${ago} days`}; check the com.meeting-notetaker.certbot-renew LaunchDaemon.`);
      }
      certLine += ` certbot (Let's Encrypt), ${parts.join(", ")}.`;
    }
    const ok = problems.length === 0;
    steps.push({ id: "tls", title: "HTTPS certificate", state: ok ? "done" : "needed", detail: ok ? `Serving https.${certLine}` : `${problems.join(" ")}${certLine}`, values });
  }

  // ---- entra ----
  const tenant = s(env.AUTH_TENANT_ID);
  const clientId = s(env.AUTH_CLIENT_ID);
  const tenantOk = GUID.test(tenant);
  const entraConfigured = Boolean(tenantOk && clientId && env.AUTH_CLIENT_SECRET);
  {
    const redirect = s(env.AUTH_REDIRECT_URI) || (publicUrl ? `${publicUrl}/auth/callback` : "");
    const session = env.AUTH_SESSION_SECRET ?? "";
    const values: Record<string, string> = {
      redirect_uri: redirect || "(set PUBLIC_URL first)",
      AUTH_TENANT_ID: tenant ? (tenantOk ? "set (GUID)" : "set, not a GUID") : "not set",
      AUTH_CLIENT_ID: clientId ? "set" : "not set",
      AUTH_CLIENT_SECRET: secretState(env.AUTH_CLIENT_SECRET),
      AUTH_SESSION_SECRET: session ? `${secretState(session)}${session.length < 32 ? ", too short" : ""}` : "not set",
      AUTH_REDIRECT_URI: s(env.AUTH_REDIRECT_URI) ? "set" : "not set (derived from PUBLIC_URL)",
      AUTH_ALLOWED_DOMAIN: (s(env.AUTH_ALLOWED_DOMAIN) || "example.com").toLowerCase().replace(/^@/, ""),
      AUTH_ALLOWED_GROUP: yesNo(Boolean(s(env.AUTH_ALLOWED_GROUP))),
    };
    // The application (client) id is not a secret (every sign-in URL carries it); the Exchange
    // access policy commands need it.
    if (clientId) values.app_id = clientId;
    const missing: string[] = [];
    if (!tenant) missing.push("AUTH_TENANT_ID");
    else if (!tenantOk) missing.push("AUTH_TENANT_ID as a GUID (not a domain)");
    if (!clientId) missing.push("AUTH_CLIENT_ID");
    if (!env.AUTH_CLIENT_SECRET) missing.push("AUTH_CLIENT_SECRET");
    if (!session) missing.push("AUTH_SESSION_SECRET");
    else if (session.length < 32) missing.push("AUTH_SESSION_SECRET of 32+ characters");
    if (!redirect) missing.push("PUBLIC_URL");
    let detail: string;
    if (ctx.signinOn) detail = `Sign-in is on for @${values.AUTH_ALLOWED_DOMAIN}${values.AUTH_ALLOWED_GROUP === "set" ? " (group restricted)" : ""}.`;
    else if (missing.length) detail = `Sign-in is off. Missing: ${missing.join(", ")}.`;
    else detail = `Sign-in is off but everything is set: restart the server (${RESTART_COMMAND}).`;
    steps.push({ id: "entra", title: "Entra sign-in", state: ctx.signinOn ? "done" : "needed", detail, values });
  }

  // ---- graph ----
  let granted: string[] | null = null;
  let graphError = "";
  {
    const values: Record<string, string> = {};
    let state: StepState;
    let detail: string;
    if (!entraConfigured) {
      state = "blocked";
      detail = "Waits on Entra: AUTH_TENANT_ID (GUID), AUTH_CLIENT_ID and AUTH_CLIENT_SECRET.";
    } else {
      const r = await ctx.graphRoles(ctx.force);
      if ("error" in r) {
        state = "needed";
        graphError = r.error;
        detail = `App-only token failed: ${r.error}`;
      } else {
        granted = r.roles;
        state = "done";
        const missing = GRAPH_PERMISSIONS.required.filter((p) => !hasRole(r.roles, p));
        detail = `Token OK. Granted: ${r.roles.length ? r.roles.join(", ") : "nothing"}.${missing.length ? ` Not granted: ${missing.join(", ")}.` : ""}`;
      }
    }
    for (const p of [...GRAPH_PERMISSIONS.required, ...GRAPH_PERMISSIONS.optional]) {
      values[p] = granted ? (hasRole(granted, p) ? "granted" : "not granted") : "unknown";
    }
    steps.push({ id: "graph", title: "Graph permissions", state, detail, values });
  }
  const graphOk = granted !== null;

  // ---- roles ----
  {
    const adminEmails = s(env.ADMIN_EMAILS)
      .split(/[,;\s]+/)
      .filter(Boolean);
    const counts = ctx.userCounts();
    const syncOn = flag(env.USERS_SYNC_FROM_ENTRA);
    const fromChart = s(env.MANAGER_FROM_ORG_CHART).toLowerCase() !== "false";
    const userRead = graphOk ? hasRole(granted!, "User.Read.All") : null;
    const org = ctx.orgChart?.() ?? null;
    const values: Record<string, string> = {
      ADMIN_EMAILS: adminEmails.length ? `${adminEmails.length} address${adminEmails.length === 1 ? "" : "es"}` : "not set",
      AUTH_DEFAULT_ROLE: s(env.AUTH_DEFAULT_ROLE).toLowerCase() === "none" ? "none" : "user",
      MANAGER_SCOPE: s(env.MANAGER_SCOPE).toLowerCase() === "direct" ? "direct" : "tree",
      USERS_SYNC_FROM_ENTRA: syncOn ? "true" : "false",
      MANAGER_FROM_ORG_CHART: fromChart ? "true" : "false",
      "User.Read.All": userRead === null ? "unknown" : userRead ? "granted" : "not granted",
      people: String(counts.people),
      people_with_roles: String(counts.with_roles),
      admins_in_store: String(counts.admins),
    };
    if (org) {
      values.org_chart_last_sync = org.last_ok_at ?? "never";
      values.org_chart_result = org.last_error ? `failed: ${org.last_error}` : org.last_ok_at ? "ok" : org.configured ? "not run yet" : "off";
      values.org_chart_people = String(org.people);
      values.org_chart_lines = String(org.entra_lines);
      values.org_chart_managers = String(org.managers);
      if (org.deactivation_skipped) values.org_chart_guard = `deactivation skipped: ${org.deactivation_skipped} people missing, guard`;
    }
    const hasAdmin = adminEmails.length > 0 || counts.admins > 0;
    const parts = [`${hasAdmin ? "An admin exists" : "No admin yet (set ADMIN_EMAILS or assign Notetaker.Admin)"}. ${counts.with_roles} of ${counts.people} known people have a role; default role ${values.AUTH_DEFAULT_ROLE}.`];
    let state: StepState = hasAdmin ? "done" : "optional";
    if (!syncOn) parts.push("Org chart sync off (USERS_SYNC_FROM_ENTRA=false): reporting lines come from the Admin page only.");
    else if (userRead === false) {
      parts.push("USERS_SYNC_FROM_ENTRA is true but User.Read.All (Application) is not granted, so the org chart cannot be read.");
      if (ctx.signinOn) state = "needed";
    } else if (org?.last_error) parts.push(`Last org chart sync failed: ${org.last_error}`);
    else if (org?.last_ok_at) {
      parts.push(`Org chart: ${org.people} people, ${org.entra_lines} reporting lines from Entra, last sync ${org.last_ok_at}.`);
      if (org.deactivation_skipped) parts.push(`Deactivation skipped: ${org.deactivation_skipped} people missing, guard (USERS_SYNC_DEACTIVATE_MAX_PCT=${s(env.USERS_SYNC_DEACTIVATE_MAX_PCT) || "20"}).`);
    }
    else parts.push("Org chart sync on; not run yet.");
    parts.push(fromChart ? "Anyone with an active report is a Manager (MANAGER_FROM_ORG_CHART)." : "Managers need the Notetaker.Manager role or an override (MANAGER_FROM_ORG_CHART=false).");
    steps.push({ id: "roles", title: "App roles and admins", state, detail: parts.join(" "), values });
  }

  // ---- calendar ----
  {
    const mailbox = s(env.CAL_MAILBOX).toLowerCase();
    const watch = s(env.CAL_WATCH_USERS).split(/[,;\s]+/).filter(Boolean);
    const h = ctx.calendarHealth();
    const calRead = graphOk && hasRole(granted!, "Calendars.Read");
    const values: Record<string, string> = {
      CAL_MAILBOX: mailbox || "not set",
      CAL_WATCH_USERS: watch.length ? `${watch.length} user${watch.length === 1 ? "" : "s"}` : "not set",
      "Calendars.Read": graphOk ? (calRead ? "granted" : "not granted") : "unknown",
      last_poll: h?.last_poll_at ?? "never",
    };
    if (h?.last_error) values.last_error = h.last_error;
    let state: StepState;
    let detail: string;
    if (!graphOk) {
      state = "blocked";
      detail = `Waits on Graph${graphError ? ` (${graphError})` : ""}.`;
    } else if (!mailbox && !watch.length) {
      state = "needed";
      detail = "CAL_MAILBOX is not set.";
    } else if (!calRead) {
      state = "needed";
      detail = "Calendars.Read (Application) is not granted.";
    } else if (h && !h.enabled) {
      state = "needed";
      detail = `Configured but the scheduler is off: restart the server (${RESTART_COMMAND}).`;
    } else if (h?.last_error) {
      state = "needed";
      detail = `Last poll failed: ${h.last_error}`;
    } else {
      state = "done";
      detail = `Reading ${mailbox || "watched calendars"}${watch.length ? ` and ${watch.length} watched` : ""}; last poll ${h?.last_poll_at ?? "not yet"}.`;
    }
    steps.push({ id: "calendar", title: "Calendar mailbox", state, detail, values });
  }

  // ---- mail ----
  {
    const enabled = flag(env.HOOK_MAIL_ENABLED);
    const from = s(env.HOOK_MAIL_FROM);
    const send = graphOk && hasRole(granted!, "Mail.Send");
    const values: Record<string, string> = {
      HOOK_MAIL_ENABLED: enabled ? "true" : "false",
      HOOK_MAIL_FROM: from || "not set",
      "Mail.Send": graphOk ? (send ? "granted" : "not granted") : "unknown",
    };
    const missing: string[] = [];
    if (!enabled) missing.push("HOOK_MAIL_ENABLED=true");
    if (!from) missing.push("HOOK_MAIL_FROM");
    if (!graphOk) missing.push("a working Graph token");
    else if (!send) missing.push("Mail.Send (Application)");
    const running = ctx.hooksHealth()?.email ?? enabled;
    let detail = missing.length ? `Off. Needs ${missing.join(", ")}.` : `Mail goes out as ${from}.`;
    if (!missing.length && !running) detail += ` Restart the server to pick it up (${RESTART_COMMAND}).`;
    steps.push({ id: "mail", title: "End-of-call mail", state: missing.length ? "optional" : "done", detail, values });
  }

  return {
    summary: {
      signin: ctx.signinOn ? "on" : "off",
      tls: ctx.tlsActive && https,
      publicUrl,
      nextStep: steps.find((st) => st.state === "needed")?.id ?? null,
      checkedAt: new Date(now()).toISOString(),
      restartCommand: RESTART_COMMAND,
    },
    steps,
  };
}
