import { useCallback, useEffect, useState, type ReactNode } from "react";
import { json } from "./api";
import "./setup.css";

/**
 * Admin tab: "Sign-in and Microsoft 365 setup". Live status of each requirement on this server
 * (GET /api/admin/setup, setup-status.ts on the server) and, beside each step, the instructions to
 * complete it with the exact values to copy. The steps condense web/README.md ("Sign-in", "HTTPS",
 * "Entra app registration", "Calendar-driven joins", "Meeting-end hooks") and docs/entra-setup.md;
 * keep them in step when either changes. The server never sends a secret value, only "set".
 */

type StepState = "done" | "needed" | "optional" | "blocked";
type StepId = "dns" | "tls" | "entra" | "graph" | "roles" | "calendar" | "mail";
interface SetupStep {
  id: StepId;
  title: string;
  state: StepState;
  detail: string;
  values: Record<string, string>;
}
interface SetupReport {
  summary: { signin: "on" | "off"; tls: boolean; publicUrl: string | null; nextStep: StepId | null; checkedAt: string; restartCommand?: string };
  steps: SetupStep[];
}

const WAITS_ON: Partial<Record<StepId, string>> = { graph: "Entra sign-in", calendar: "Graph permissions", mail: "Graph permissions" };
const STATE_LABEL: Record<StepState, string> = { done: "Done", needed: "Needed", optional: "Optional", blocked: "Blocked" };
/** The server reports it (summary.restartCommand); this is the fallback for an older server. */
const RESTART = "notetaker restart server";
const SESSION_SECRET_CMD = `node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"`;

const fetchSetup = (force: boolean) => fetch(`/api/admin/setup${force ? "?force=1" : ""}`).then(json<SetupReport>);

/** Clipboard API where allowed (https, localhost); a hidden textarea on plain http by IP. */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1400);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button type="button" className="setup-copy" onClick={async () => setState((await copyText(text)) ? "ok" : "fail")} aria-label={`${label}: ${text}`}>
      {state === "ok" ? "Copied" : state === "fail" ? "Select it" : label}
    </button>
  );
}

/** A value to copy, in mono, with its copy button. */
function Val({ v }: { v: string }) {
  return (
    <span className="setup-val">
      <code>{v}</code>
      <CopyButton text={v} />
    </span>
  );
}

/** A block of commands (PowerShell, shell) with one copy button. */
function Cmd({ text }: { text: string }) {
  return (
    <div className="setup-cmd">
      <pre>{text}</pre>
      <CopyButton text={text} />
    </div>
  );
}

/** Env keys in web/server/.env with their current state on this server ("set", never the value). */
function EnvKeys({ rows }: { rows: [key: string, state: string | undefined, note?: string][] }) {
  return (
    <dl className="setup-env">
      {rows.map(([k, state, note]) => {
        const s = state ?? "not set";
        const good = !/^not set|not a GUID|too short|^false$|unknown|not granted/.test(s);
        return (
          <div key={k}>
            <dt>
              <Val v={k} />
            </dt>
            <dd>
              <span className={`chip ${good ? "good" : ""}`}>{s}</span>
              {note && <span className="muted small"> {note}</span>}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function Perms({ values, names }: { values: Record<string, string>; names: string[] }) {
  return (
    <ul className="setup-perms">
      {names.map((p) => (
        <li key={p}>
          <Val v={p} />
          <span className={`chip ${values[p] === "granted" ? "good" : values[p] === "not granted" ? "amber" : ""}`}>{values[p] ?? "unknown"}</span>
        </li>
      ))}
    </ul>
  );
}

function hostPort(publicUrl: string | null): { port: string } {
  try {
    const u = new URL(publicUrl ?? "");
    return { port: u.port || "8790" };
  } catch {
    return { port: "8790" };
  }
}

/** The condensed instructions for one step. */
function Guide({ step, report }: { step: SetupStep; report: SetupReport }) {
  const v = step.values;
  const entra = report.steps.find((s) => s.id === "entra")?.values ?? {};
  const graph = report.steps.find((s) => s.id === "graph")?.values ?? {};
  const appId = entra.app_id || "<AUTH_CLIENT_ID>";
  const { port } = hostPort(report.summary.publicUrl);
  const lan = (report.steps.find((s) => s.id === "dns")?.values.server_addresses ?? "").split(", ").filter(Boolean)[0] ?? "192.0.2.10";

  switch (step.id) {
    case "dns": {
      const name = v.host && !/^[\d.:]+$/.test(v.host) && v.host !== "localhost" ? v.host : "notetaker.<internal domain>";
      return (
        <ol>
          <li>
            Create an internal DNS <strong>A record</strong> for this server: <Val v={name} /> → <Val v={lan} />. The certificate and{" "}
            <code>PUBLIC_URL</code> both hang off this name.
          </li>
          <li>
            Set <code>PUBLIC_URL</code> in <code>web/server/.env</code> to <Val v={`https://${name}:${port}`} /> (now: <code>{v.PUBLIC_URL}</code>).
          </li>
          <li>Everyone who signs in must reach that name: the login cookie lives there and Entra returns there.</li>
          <li>
            Check from another machine: <Val v={`nslookup ${name}`} />
          </li>
        </ol>
      );
    }
    case "tls": {
      const dnsHost = report.steps.find((s) => s.id === "dns")?.values.host ?? "";
      const domain = dnsHost && !/^[\d.:]+$/.test(dnsHost) && dnsHost !== "localhost" ? dnsHost : "notetaker.example.com";
      const live = `~/notetaker/var/certbot/config/live/${domain}`;
      const tools = "~/notetaker/app/tools/mac-certbot";
      return (
        <ol>
          <li>
            <strong>Recommended: Let&apos;s Encrypt with certbot</strong> (DNS challenge through Cloudflare: no inbound port, renews by itself). Full guide:{" "}
            <code>tools/mac-certbot/README.md</code>.
            {v.source && (
              <span className="muted">
                {" "}
                Now: {v.source}, last renewal run <code>{v.certbot_last_run ?? "never"}</code> ({v.certbot_last_result ?? "unknown"}).
              </span>
            )}
            <ol>
              <li>
                Cloudflare dashboard → My Profile → API Tokens → Create token, template <strong>Edit zone DNS</strong>, permission{" "}
                <strong>Zone : DNS : Edit</strong> on your zone (for example <Val v="example.com" />) only. On the Mac, write it to{" "}
                <code>~/notetaker/etc/cloudflare.ini</code> as <code>dns_cloudflare_api_token = …</code> and <Val v="chmod 600 ~/notetaker/etc/cloudflare.ini" />
              </li>
              <li>
                Internal DNS (your internal zone): A record <Val v={domain} /> → <Val v={lan} />. No public record is needed.
              </li>
              <li>
                Install certbot (no sudo): <Cmd text={`bash ${tools}/install.sh`} />
                then put <code>CERTBOT_DOMAIN={domain}</code> and <code>CERTBOT_EMAIL=…</code> in <code>~/notetaker/etc/certbot.env</code>.
              </li>
              <li>
                Issue against staging first, then for real: <Cmd text={`CERTBOT_STAGING=1 bash ${tools}/issue.sh && bash ${tools}/issue.sh`} />
              </li>
              <li>
                In <code>web/server/.env</code>:
                <Cmd text={`TLS_CERT=${live}/fullchain.pem\nTLS_KEY=${live}/privkey.pem\nPUBLIC_URL=https://${domain}:${port}`} />
                <EnvKeys
                  rows={[
                    ["TLS_CERT", v.TLS_CERT],
                    ["TLS_KEY", v.TLS_KEY],
                  ]}
                />
              </li>
              <li>
                Restart the server once (<Val v={report.summary.restartCommand ?? RESTART} />; launchd starts it again). Renewed certificates are then
                picked up without a restart (checked every <code>TLS_RELOAD_POLL_SEC</code>, default 60 s).
              </li>
              <li>
                Renewal job: once <code>etc/cloudflare.ini</code> exists, <Val v="sudo ~/notetaker/app/tools/mac/install-daemons.sh" /> also installs{" "}
                <code>com.meeting-notetaker.certbot-renew</code> (it restarts every daemon); test with{" "}
                <Val v="sudo launchctl kickstart -k system/com.meeting-notetaker.certbot-renew" />
              </li>
              <li>
                Check: this step shows the renewal status; <Cmd text={`openssl s_client -connect ${domain}:${port} -servername ${domain} </dev/null | openssl x509 -noout -subject -issuer -enddate`} />
              </li>
            </ol>
          </li>
          <li>
            <strong>Alternative: an internal CA.</strong> Request a <strong>Web Server</strong> certificate (domain-joined machines already trust it)
            with these subject alternative names: <Val v={v.suggested_sans || `DNS:${domain}, DNS:<hostname>, IP:${lan}`} /> Export it with the private
            key as a .pfx, store it outside the repository readable only by the service account (for example <code>~/notetaker/etc/certs/notetaker.pfx</code>, mode
            600), and set:
            <EnvKeys
              rows={[
                ["TLS_PFX", v.TLS_PFX, "path to the .pfx"],
                ["TLS_PASSPHRASE", v.TLS_PASSPHRASE],
              ]}
            />
            A .pfx is read at start only: restart after replacing it, and renew it yourself before it expires.
          </li>
          <li>
            Development only: mkcert (every other machine must trust its root; never share <code>rootCA-key.pem</code>):
            <Cmd text={`mkcert -cert-file notetaker.pem -key-file notetaker-key.pem ${(v.suggested_sans || "").replace(/(DNS|IP):/g, "").replace(/,/g, "") || `${domain} ${lan}`} localhost`} />
          </li>
          <li>
            Set <code>PUBLIC_URL</code> to the https address. Plain <code>http://</code> on the port stops answering once TLS is on, so update bookmarks.
          </li>
        </ol>
      );
    }
    case "entra":
      return (
        <ol>
          <li>
            Entra admin center → <strong>App registrations</strong> → New registration. Name <Val v="Meeting Notetaker" />, supported account types{" "}
            <strong>Accounts in this organizational directory only</strong>.
          </li>
          <li>
            Redirect URI, platform <strong>Web</strong>, exactly: <Val v={v.redirect_uri} />
            <br />
            <span className="muted">For development also add </span>
            <code>http://localhost:5173/auth/callback</code>.
          </li>
          <li>
            Authentication → Implicit grant and hybrid flows: tick <strong>ID tokens</strong> only.
          </li>
          <li>
            Certificates &amp; secrets → New client secret. Copy the <strong>Value</strong> (not the Secret ID) into <code>AUTH_CLIENT_SECRET</code> and note
            the expiry date: sign-in and Graph stop when it lapses.
          </li>
          <li>
            API permissions → Microsoft Graph → <strong>Delegated</strong>: <code>openid</code>, <code>profile</code>, <code>email</code>,{" "}
            <code>User.Read</code>, then <strong>Grant admin consent</strong>.
          </li>
          <li>
            Overview: copy the Directory (tenant) id (a GUID, not the domain) and the Application (client) id. Generate the session secret with:
            <Cmd text={SESSION_SECRET_CMD} />
          </li>
          <li>
            Optional: restrict to one security group (Token configuration → Add groups claim, then its object id in <code>AUTH_ALLOWED_GROUP</code>), or set
            Assignment required on the Enterprise application.
          </li>
          <li>
            Set these in <code>web/server/.env</code> and restart:
            <EnvKeys
              rows={[
                ["AUTH_TENANT_ID", v.AUTH_TENANT_ID],
                ["AUTH_CLIENT_ID", v.AUTH_CLIENT_ID, "setting it turns sign-in on"],
                ["AUTH_CLIENT_SECRET", v.AUTH_CLIENT_SECRET],
                ["AUTH_SESSION_SECRET", v.AUTH_SESSION_SECRET, "32+ characters"],
                ["AUTH_REDIRECT_URI", v.AUTH_REDIRECT_URI],
                ["AUTH_ALLOWED_DOMAIN", v.AUTH_ALLOWED_DOMAIN],
                ["AUTH_ALLOWED_GROUP", v.AUTH_ALLOWED_GROUP],
              ]}
            />
          </li>
        </ol>
      );
    case "graph":
      return (
        <ol>
          <li>
            The same app registration → API permissions → Add a permission → Microsoft Graph → <strong>Application permissions</strong>:
            <Perms values={v} names={["Calendars.Read", "Mail.Send"]} />
            <span className="muted">Optional: </span>
            <Perms values={v} names={["User.Read.All", "Organization.Read.All"]} />
            <span className="muted small">
              User.Read.All for the hourly org chart sync (<code>USERS_SYNC_FROM_ENTRA</code>); Organization.Read.All for the probe tool.
            </span>
          </li>
          <li>
            <strong>Grant admin consent for your organisation</strong>; the status column must show a green tick. Then Re-check here (it asks for a fresh token).
          </li>
          <li>
            Application permissions reach every mailbox in the tenant: scope them with Exchange application access policies (see the Calendar and Mail steps).
          </li>
          <li>
            A token error such as <code>AADSTS7000215</code> means the secret is wrong (the Secret ID was copied instead of the Value, or it expired);{" "}
            <code>AADSTS700016</code> means the client id is not in that tenant. Command-line check, from <code>web/server</code>:
            <Cmd text="npx tsx tools/graph-probe.ts" />
          </li>
        </ol>
      );
    case "roles":
      return (
        <ol>
          <li>
            App registration → <strong>App roles</strong> → Create app role, three times, allowed member types Users/Groups:
            <ul className="setup-perms">
              {["Notetaker.User", "Notetaker.Manager", "Notetaker.Admin"].map((r) => (
                <li key={r}>
                  <Val v={r} />
                </li>
              ))}
            </ul>
          </li>
          <li>
            Enterprise applications → Meeting Notetaker → Users and groups: assign each role to a security group (Entra ID P1 or higher; otherwise people one by
            one). Nested groups are not expanded. Optional: Properties → Assignment required = Yes.
          </li>
          <li>
            Fallbacks in <code>web/server/.env</code> while roles are not assigned yet:
            <EnvKeys
              rows={[
                ["ADMIN_EMAILS", v.ADMIN_EMAILS, "always Admin; bootstraps the first admin"],
                ["AUTH_DEFAULT_ROLE", v.AUTH_DEFAULT_ROLE, "user: anyone who signs in; none once groups are assigned"],
                ["MANAGER_SCOPE", v.MANAGER_SCOPE, "tree or direct"],
                ["USERS_SYNC_FROM_ENTRA", v.USERS_SYNC_FROM_ENTRA, `true: hourly whole-tenant org chart; needs User.Read.All (${v["User.Read.All"] ?? "unknown"})`],
                ["MANAGER_FROM_ORG_CHART", v.MANAGER_FROM_ORG_CHART, "true: anyone with an active report is a Manager"],
              ]}
            />
          </li>
          {v.org_chart_result && (
            <li>
              Org chart: {v.org_chart_result}, last sync {v.org_chart_last_sync}; {v.org_chart_people} people, {v.org_chart_lines} lines from Entra,{" "}
              {v.org_chart_managers} managers{v.org_chart_guard ? ` (${v.org_chart_guard})` : ""}. With <code>MANAGER_FROM_ORG_CHART=true</code> the <Val v="Notetaker.Manager" /> role is only needed for someone
              with no reports.
            </li>
          )}
          <li>
            Roles are read at sign-in. Check with <code>/api/me</code> after signing in (<code>roles</code>, <code>token_roles</code>). Full guide:{" "}
            <code>docs/entra-setup.md</code>.
          </li>
        </ol>
      );
    case "calendar": {
      const mb = v.CAL_MAILBOX && v.CAL_MAILBOX !== "not set" ? v.CAL_MAILBOX : "notetaker@example.com";
      return (
        <ol>
          <li>
            Create the notetaker mailbox (a shared mailbox needs no licence). Optionally let it auto-accept so organisers see it accepted:
            <Cmd text={`Set-CalendarProcessing -Identity ${mb} -AutomateProcessing AutoAccept`} />
          </li>
          <li>
            Graph <strong>Application</strong> permission <code>Calendars.Read</code> with admin consent (now: {graph["Calendars.Read"] ?? "unknown"}).
          </li>
          <li>
            Limit it to the notetaker mailbox (and watched users) with an Exchange application access policy, in Exchange Online PowerShell. It can take up
            to an hour to apply:
            <Cmd
              text={[
                `New-DistributionGroup -Name "Meeting Notetaker calendars" -Alias notetaker-calendars -Type Security -Members ${mb}`,
                `New-ApplicationAccessPolicy -AppId ${appId} -PolicyScopeGroupId notetaker-calendars@example.com -AccessRight RestrictAccess -Description "Meeting Notetaker: calendar-driven joins"`,
                `Test-ApplicationAccessPolicy -Identity ${mb} -AppId ${appId}`,
              ].join("\n")}
            />
          </li>
          <li>
            Set and restart:
            <EnvKeys
              rows={[
                ["CAL_MAILBOX", v.CAL_MAILBOX, "the mailbox people invite"],
                ["CAL_WATCH_USERS", v.CAL_WATCH_USERS, "optional; their #notetaker-tagged events"],
              ]}
            />
            <span className="muted small">
              Last poll: {v.last_poll}
              {v.last_error ? ` · ${v.last_error}` : ""}
            </span>
          </li>
        </ol>
      );
    }
    case "mail": {
      const from = v.HOOK_MAIL_FROM && v.HOOK_MAIL_FROM !== "not set" ? v.HOOK_MAIL_FROM : "notetaker@example.com";
      return (
        <ol>
          <li>
            Graph <strong>Application</strong> permission <code>Mail.Send</code> with admin consent (now: {graph["Mail.Send"] ?? "unknown"}).
          </li>
          <li>
            As granted it can send as <em>any</em> mailbox. Restrict it to the sender with an access policy (a mail-enabled security group holding only the
            sending mailbox):
            <Cmd
              text={[
                `New-ApplicationAccessPolicy -AppId ${appId} -PolicyScopeGroupId notetaker-senders@example.com -AccessRight RestrictAccess -Description "Meeting Notetaker may only send as ${from}"`,
                `Test-ApplicationAccessPolicy -Identity ${from} -AppId ${appId}`,
              ].join("\n")}
            />
          </li>
          <li>
            Set and restart, then check <code>/api/hooks/status</code>:
            <EnvKeys
              rows={[
                ["HOOK_MAIL_FROM", v.HOOK_MAIL_FROM, "the mailbox mail is sent as"],
                ["HOOK_MAIL_ENABLED", v.HOOK_MAIL_ENABLED, "true"],
              ]}
            />
          </li>
        </ol>
      );
    }
  }
}

function StepRow({ step, report, next }: { step: SetupStep; report: SetupReport; next: boolean }) {
  const tone = step.state === "needed" ? (next ? "red" : "amber") : step.state === "done" ? "good" : "mute";
  return (
    <li className={`setup-step ${next ? "next" : ""}`}>
      <span className={`setup-dot ${tone}`} aria-hidden="true" />
      <div className="setup-body">
        <div className="setup-line">
          <span className="setup-title">{step.title}</span>
          <span className={`chip ${tone === "mute" ? "" : tone}`}>
            {step.state === "blocked" && WAITS_ON[step.id] ? `Waits on ${WAITS_ON[step.id]}` : STATE_LABEL[step.state]}
          </span>
          {next && <span className="chip info">Next</span>}
        </div>
        <p className="setup-detail">{step.detail}</p>
        <details className="setup-how" open={next}>
          <summary>How to do it</summary>
          <div className="setup-guide">
            <Guide step={step} report={report} />
          </div>
        </details>
      </div>
    </li>
  );
}

export function SetupPanel({ collapsible = false }: { collapsible?: boolean }) {
  const [report, setReport] = useState<SetupReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(!collapsible);

  const load = useCallback(async (force: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setReport(await fetchSetup(force));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => void load(false), [load]);

  const s = report?.summary;
  const nextTitle = report?.steps.find((x) => x.id === s?.nextStep)?.title;
  const done = report?.steps.filter((x) => x.state === "done").length ?? 0;

  let summary: ReactNode = <span className="muted">Checking…</span>;
  if (s) {
    summary = (
      <>
        <span className={`chip ${s.signin === "on" ? "good" : "red"}`}>Sign-in {s.signin.toUpperCase()}</span>
        <span className="mono setup-url">{s.publicUrl ?? "PUBLIC_URL not set"}</span>
        <span className="muted">·</span>
        <span>{nextTitle ? <>next: <strong>{nextTitle}</strong></> : "nothing needed"}</span>
        <span className="muted small">
          · {done}/{report!.steps.length} done
        </span>
      </>
    );
  }

  return (
    <section className="tile setup">
      <div className="setup-head">
        <div className="setup-head-text">
          <h2>Sign-in and Microsoft 365 setup</h2>
          <p className="setup-summary">{summary}</p>
        </div>
        <div className="setup-head-actions">
          {collapsible && (
            <button className="btn" onClick={() => setOpen(!open)} aria-expanded={open}>
              {open ? "Hide" : "Show steps"}
            </button>
          )}
          <button className="btn" disabled={busy} onClick={() => void load(true)} title="Check again now, with a fresh Graph token">
            {busy ? "Checking…" : "Re-check"}
          </button>
        </div>
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {open && report && (
        <>
          <ol className="setup-steps">
            {report.steps.map((st) => (
              <StepRow key={st.id} step={st} report={report} next={st.id === s?.nextStep} />
            ))}
          </ol>
          <div className="setup-foot">
            <span className="muted small">
              Settings live in <code>web/server/.env</code> and are read at start. Restart on the Mac:
            </span>
            <Val v={report.summary.restartCommand ?? RESTART} />
            <span className="muted small setup-checked">Checked {new Date(report.summary.checkedAt).toLocaleTimeString()}</span>
          </div>
        </>
      )}
    </section>
  );
}
