import { useCallback, useEffect, useMemo, useState } from "react";
import { api, PLATFORM_LABEL, type AdminUser, type AdminUsers, type ManagerReason, type Meeting, type Person, type Role } from "./api";
import { useAuth } from "./Auth";
import { SetupPanel } from "./SetupPanel";
import "./admin.css";

/**
 * Admin tab (admins only): people with their roles and reporting lines, local role overrides,
 * who a manager manages, the Entra org chart sync (with a read-only tree of what it holds) and
 * meetings nobody owns. Everything here is enforced by
 * the server (/api/admin/..., 403 for anyone else); this view only drives it.
 */

const SHORT: Record<Role, string> = { "Notetaker.User": "User", "Notetaker.Manager": "Manager", "Notetaker.Admin": "Admin" };
const OVERRIDES: Role[] = ["Notetaker.Manager", "Notetaker.Admin"];
const REASON: Record<ManagerReason, { label: string; title: string }> = {
  org_chart: { label: "via org chart", title: "Manages at least one active person (MANAGER_FROM_ORG_CHART)" },
  app_role: { label: "app role", title: "Notetaker.Manager or Notetaker.Admin app role in Entra" },
  override: { label: "override", title: "Manager or Admin override set on this page" },
  admin_email: { label: "ADMIN_EMAILS", title: "Listed in ADMIN_EMAILS on the server" },
};

function Reasons({ reasons }: { reasons: ManagerReason[] }) {
  if (!reasons.length) return <span className="muted small">–</span>;
  return (
    <>
      {reasons.map((r) => (
        <span key={r} className={"chip" + (r === "org_chart" ? " info" : "")} title={REASON[r].title}>
          {REASON[r].label}
        </span>
      ))}
    </>
  );
}

function when(iso: string | null): string {
  if (!iso) return "never";
  return new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

export function AdminView() {
  const [data, setData] = useState<AdminUsers | null>(null);
  const [unowned, setUnowned] = useState<Meeting[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [filter, setFilter] = useState("");

  const load = useCallback(() => {
    api.adminUsers().then(setData).catch((e: Error) => setError(e.message));
    api.adminUnowned().then(setUnowned).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  async function run(key: string, fn: () => Promise<AdminUsers>) {
    setBusy(key);
    setError(null);
    try {
      setData(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const users = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = data?.users ?? [];
    return q ? list.filter((u) => u.name.toLowerCase().includes(q) || u.email.includes(q)) : list;
  }, [data, filter]);
  const nameOf = useCallback((email: string) => data?.users.find((u) => u.email === email)?.name ?? email, [data]);

  if (!data) {
    return (
      <section className="tile">
        <h2>People and roles</h2>
        {error ? <p className="err">{error}</p> : <p className="muted">Loading…</p>}
      </section>
    );
  }

  return (
    <>
      {/* Setup first while sign-in is off (it is the job to do), last and folded once it is on. */}
      {!data.config.auth_enabled && <SetupPanel />}
      <section className="tile admin-head">
        <div className="admin-head-row">
          <div>
            <h2>People and roles</h2>
            <p className="admin-config">
              Default role <strong>{data.config.default_role === "user" ? "User" : "none"}</strong> · managers see{" "}
              <strong>{data.config.manager_scope === "tree" ? "their whole team" : "direct reports"}</strong>
              {" "}· managers are{" "}
              <strong>{data.config.manager_from_org_chart ? "anyone with a report, plus app roles" : "app roles and overrides only"}</strong>
              {data.config.admin_emails.length > 0 && <> · {data.config.admin_emails.length} admin(s) from ADMIN_EMAILS</>}
              {!data.config.auth_enabled && <> · sign-in is off, so everyone sees everything</>}
            </p>
          </div>
          <SyncStatus data={data} busy={busy === "sync"} onSync={() => void run("sync", api.adminSync)} />
        </div>
        <AddPerson busy={busy === "add"} onAdd={(email, name) => run("add", () => api.adminAddUser(email, name))} />
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
      </section>

      <section className="tile">
        <div className="admin-table-head">
          <h2>
            People <span className="count">{data.users.length}</span>
          </h2>
          <input className="input admin-filter" placeholder="Filter by name or email" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <div className="admin-scroll">
          <table className="outlook admin-users">
            <thead>
              <tr>
                <th>Person</th>
                <th>Roles from Entra</th>
                <th>Overrides here</th>
                <th>Manager role</th>
                <th>Reports to</th>
                <th>Source</th>
                <th>Last seen</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <UserRow
                  key={u.email}
                  user={u}
                  all={data.users}
                  busy={busy}
                  editing={editing === u.email}
                  nameOf={nameOf}
                  onToggle={(role, on) => void run(`${u.email}:${role}`, () => api.adminSetRole(u.email, role, on))}
                  onEdit={() => setEditing(editing === u.email ? null : u.email)}
                  onSaveReports={async (list) => {
                    await run(`${u.email}:reports`, () => api.adminSetReports(u.email, list));
                    setEditing(null);
                  }}
                />
              ))}
              {users.length === 0 && (
                <tr>
                  <td colSpan={8} className="muted">
                    {data.users.length ? "Nobody matches." : "Nobody has signed in yet."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <OrgChart users={data.users} />
      <UnownedMeetings meetings={unowned} people={data.users} onAssigned={load} />
      {data.config.auth_enabled && <SetupPanel collapsible />}
    </>
  );
}

function SyncStatus({ data, busy, onSync }: { data: AdminUsers; busy: boolean; onSync: () => void }) {
  const s = data.sync;
  const chart = data.config.manager_from_org_chart ? "managers from org chart" : "org chart grants no role";
  if (!s.configured) {
    return (
      <p
        className="admin-sync muted small"
        title={
          data.config.sync_from_entra
            ? "USERS_SYNC_FROM_ENTRA is true but Graph is not configured (AUTH_TENANT_ID, AUTH_CLIENT_ID, AUTH_CLIENT_SECRET)"
            : "Set USERS_SYNC_FROM_ENTRA=true with Graph credentials (User.Read.All) to read the org chart from Entra"
        }
      >
        Org chart sync off · {chart}
      </p>
    );
  }
  return (
    <div className="admin-sync">
      <span className="small">
        Org chart: {s.running ? "syncing…" : s.last_ok_at ? `last sync ${when(s.last_ok_at)}` : "not synced yet"} · {s.people} people · {s.entra_rows} line(s) from Entra
        {s.last_ok_at && ` · ${s.changed} changed`} · {chart}
        {s.deactivation_skipped > 0 && (
          <span className="err small" title="More people were missing from Entra than USERS_SYNC_DEACTIVATE_MAX_PCT allows; nobody was deactivated">
            {" "}· deactivation skipped: {s.deactivation_skipped} people missing, guard
          </span>
        )}
        {s.last_error && <span className="err small"> · failed: {s.last_error}</span>}
      </span>
      <button className="btn" disabled={busy || s.running} onClick={onSync}>
        {busy ? "Syncing…" : "Sync now"}
      </button>
    </div>
  );
}

function AddPerson({ busy, onAdd }: { busy: boolean; onAdd: (email: string, name: string) => Promise<void> }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  return (
    <form
      className="admin-add"
      onSubmit={(e) => {
        e.preventDefault();
        void onAdd(email.trim(), name.trim()).then(() => {
          setEmail("");
          setName("");
        });
      }}
    >
      <span className="muted small">Add someone who has not signed in yet:</span>
      <input className="input" type="email" placeholder="name@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
      <input className="input" placeholder="Display name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
      <button className="btn" type="submit" disabled={busy || !email.includes("@")}>
        Add
      </button>
    </form>
  );
}

function UserRow({
  user: u,
  all,
  busy,
  editing,
  nameOf,
  onToggle,
  onEdit,
  onSaveReports,
}: {
  user: AdminUser;
  all: AdminUser[];
  busy: string | null;
  editing: boolean;
  nameOf: (email: string) => string;
  onToggle: (role: Role, on: boolean) => void;
  onEdit: () => void;
  onSaveReports: (list: string[]) => Promise<void>;
}) {
  const { user: me } = useAuth();
  const isManager = u.roles.includes("Notetaker.Manager") || u.manages.length > 0;
  const tokenRoles = u.token_roles.length ? u.token_roles : null;
  return (
    <>
      <tr className={(editing ? "admin-open" : "") + (u.active ? "" : " admin-inactive")}>
        <td>
          <div className="admin-person">
            <span className="admin-name">
              {u.name}
              {!u.active && (
                <span className="chip amber" title="No longer found in Entra (removed or disabled): no role, no visibility">
                  inactive
                </span>
              )}
            </span>
            <span className="muted small admin-email">{u.email}</span>
            {(u.job_title || u.department) && <span className="muted small">{[u.job_title, u.department].filter(Boolean).join(" · ")}</span>}
          </div>
        </td>
        <td>
          {tokenRoles ? tokenRoles.map((r) => <span key={r} className="chip">{r.replace(/^notetaker\./i, "")}</span>) : <span className="muted small">none</span>}
          {u.admin_email && <span className="chip info" title="Listed in ADMIN_EMAILS on the server">ADMIN_EMAILS</span>}
        </td>
        <td>
          <div className="admin-toggles">
            {OVERRIDES.map((role) => {
              const on = u.roles_override.includes(role);
              const self = role === "Notetaker.Admin" && on && me?.email === u.email;
              return (
                <button
                  key={role}
                  className={"admin-toggle" + (on ? " on" : "")}
                  aria-pressed={on}
                  disabled={busy === `${u.email}:${role}` || self}
                  title={self ? "You cannot remove your own Admin override" : on ? `Remove the ${SHORT[role]} override` : `Make ${u.name} ${SHORT[role]} here`}
                  onClick={() => onToggle(role, !on)}
                >
                  {SHORT[role]}
                </button>
              );
            })}
          </div>
        </td>
        <td>
          <Reasons reasons={u.manager_reasons} />
        </td>
        <td>{u.managers.length ? u.managers.map(nameOf).join(", ") : <span className="muted small">–</span>}</td>
        <td>
          <span className="muted small">{u.source}</span>
        </td>
        <td className="muted small">{when(u.last_seen)}</td>
        <td className="admin-actions">
          {isManager && (
            <button className="btn" onClick={onEdit} aria-expanded={editing}>
              Team ({u.manages.length})
            </button>
          )}
        </td>
      </tr>
      {editing && (
        <tr className="admin-editor-row">
          <td colSpan={8}>
            <ReportsEditor manager={u} all={all} busy={busy === `${u.email}:reports`} onSave={onSaveReports} onCancel={onEdit} />
          </td>
        </tr>
      )}
    </>
  );
}

function ReportsEditor({
  manager,
  all,
  busy,
  onSave,
  onCancel,
}: {
  manager: AdminUser;
  all: AdminUser[];
  busy: boolean;
  onSave: (list: string[]) => Promise<void>;
  onCancel: () => void;
}) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(manager.manages.map((m) => m.email)));
  const [extra, setExtra] = useState("");
  const [q, setQ] = useState("");
  const fromEntra = manager.manages.some((m) => m.source === "entra");
  const candidates = all.filter((u) => u.email !== manager.email && (!q || u.name.toLowerCase().includes(q.toLowerCase()) || u.email.includes(q.toLowerCase())));
  const unknown = [...picked].filter((e) => !all.some((u) => u.email === e));
  const toggle = (email: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(email)) n.delete(email);
      else n.add(email);
      return n;
    });
  const addExtra = () => {
    const emails = extra.split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@") && e !== manager.email);
    if (!emails.length) return;
    setPicked((p) => new Set([...p, ...emails]));
    setExtra("");
  };
  return (
    <div className="admin-editor">
      <p className="small">
        Who <strong>{manager.name}</strong> manages. Saving makes this list an admin list: the Entra sync will not change it.
        {fromEntra && " Lines marked Entra came from the sync."}
      </p>
      <input className="input admin-filter" placeholder="Filter people" value={q} onChange={(e) => setQ(e.target.value)} />
      <ul className="admin-picks">
        {candidates.map((u) => {
          const src = manager.manages.find((m) => m.email === u.email)?.source;
          return (
            <li key={u.email}>
              <label>
                <input type="checkbox" checked={picked.has(u.email)} onChange={() => toggle(u.email)} />
                <span>{u.name}</span>
                <span className="muted small">{u.email}</span>
                {src === "entra" && <span className="chip info">Entra</span>}
              </label>
            </li>
          );
        })}
        {unknown.map((e) => (
          <li key={e}>
            <label>
              <input type="checkbox" checked onChange={() => toggle(e)} />
              <span>{e}</span>
              <span className="muted small">has not signed in yet</span>
            </label>
          </li>
        ))}
      </ul>
      <div className="admin-editor-foot">
        <input
          className="input"
          placeholder="Add by email (people who have not signed in yet)"
          value={extra}
          onChange={(e) => setExtra(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addExtra();
            }
          }}
        />
        <button className="btn" onClick={addExtra} disabled={!extra.includes("@")}>
          Add
        </button>
        <span className="admin-spacer" />
        <button className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn primary" disabled={busy} onClick={() => void onSave([...picked])}>
          {busy ? "Saving…" : `Save (${picked.size})`}
        </button>
      </div>
    </div>
  );
}

/**
 * Read-only org chart from the stored reporting lines (Entra and admin), collapsed by default, so
 * an admin can check what the sync returned. Top-level: managers nobody manages (or who only sit
 * in a cycle). Each person appears once; a cycle is cut where it closes.
 */
function OrgChart({ users }: { users: AdminUser[] }) {
  const [open, setOpen] = useState(false);
  const byEmail = useMemo(() => new Map(users.map((u) => [u.email, u])), [users]);
  const lines = users.reduce((n, u) => n + u.manages.length, 0);
  const roots = useMemo(() => {
    const managed = new Set(users.flatMap((u) => u.manages.map((m) => m.email)));
    const top = users.filter((u) => u.manages.length > 0 && !managed.has(u.email));
    // Managers reachable only through a cycle get a root too.
    const reached = new Set<string>();
    const walk = (e: string) => {
      if (reached.has(e)) return;
      reached.add(e);
      for (const m of byEmail.get(e)?.manages ?? []) walk(m.email);
    };
    top.forEach((u) => walk(u.email));
    for (const u of users) {
      if (u.manages.length && !reached.has(u.email)) {
        top.push(u);
        walk(u.email);
      }
    }
    return top.sort((a, b) => a.name.localeCompare(b.name));
  }, [users, byEmail]);

  const render = (email: string, source: "admin" | "entra" | null, seen: Set<string>) => {
    const u = byEmail.get(email);
    const kids = seen.has(email) ? [] : [...(u?.manages ?? [])].sort((a, b) => (byEmail.get(a.email)?.name ?? a.email).localeCompare(byEmail.get(b.email)?.name ?? b.email));
    const next = new Set(seen).add(email);
    return (
      <li key={email}>
        <div className="org-node">
          <span className={"admin-name" + (u && !u.active ? " muted" : "")}>{u?.name ?? email}</span>
          {u?.job_title && <span className="muted small">{u.job_title}</span>}
          {u && !u.active && <span className="chip amber">inactive</span>}
          {source === "admin" && (
            <span className="chip" title="Line saved on this page (the sync leaves it alone)">
              admin
            </span>
          )}
          {u && u.manages.length > 0 && <Reasons reasons={u.manager_reasons} />}
          {seen.has(email) && <span className="muted small">(cycle)</span>}
        </div>
        {kids.length > 0 && <ul>{kids.map((k) => render(k.email, k.source, next))}</ul>}
      </li>
    );
  };

  return (
    <section className="tile">
      <div className="admin-table-head">
        <h2>
          Org chart <span className="count">{lines}</span>
        </h2>
        <button className="btn" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? "Hide" : "Show"}
        </button>
      </div>
      <p className="small muted">
        Manager → reports from the stored reporting lines ({lines} line{lines === 1 ? "" : "s"}, {roots.length} top-level manager{roots.length === 1 ? "" : "s"}). Read-only: edit a
        manager's team in the table above.
      </p>
      {open && (roots.length ? <ul className="org-tree">{roots.map((r) => render(r.email, null, new Set()))}</ul> : <p className="muted">No reporting lines yet.</p>)}
    </section>
  );
}

function meetingTitle(m: Meeting): string {
  return m.title || `${PLATFORM_LABEL[m.platform] ?? m.platform} · ${m.native_meeting_id}`;
}

function UnownedMeetings({ meetings, people, onAssigned }: { meetings: Meeting[] | null; people: AdminUser[]; onAssigned: () => void }) {
  return (
    <section className="tile">
      <h2>
        Unowned meetings <span className="count">{meetings?.length ?? "–"}</span>
      </h2>
      <p className="small muted">Only admins see these. Give each an owner so that person and their managers can see it.</p>
      {meetings && meetings.length === 0 && <p className="muted">Every meeting has an owner.</p>}
      <ul className="admin-unowned">
        {(meetings ?? []).map((m) => (
          <li key={m.id}>
            <div className="admin-person">
              <span className="admin-name">{meetingTitle(m)}</span>
              <span className="muted small">
                {m.start_time ? new Date(m.start_time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "–"}
                {m.sent_by ? ` · sent by ${m.sent_by.name}` : ""}
              </span>
            </div>
            <OwnerPicker meeting={m} people={people} onSaved={onAssigned} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Choose a person (known, or typed as an address) and save them as the meeting's owner. */
export function OwnerPicker({
  meeting,
  people,
  onSaved,
  allowUnowned = false,
  onCancel,
}: {
  meeting: Meeting;
  people: Pick<AdminUser, "email" | "name">[];
  onSaved: (owner: Person | null) => void;
  allowUnowned?: boolean;
  onCancel?: () => void;
}) {
  const [value, setValue] = useState(meeting.owner?.email ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listId = `owners-${meeting.id}`;
  async function save(owner: Person | null) {
    setBusy(true);
    setError(null);
    try {
      const saved = await api.setOwner(meeting, owner);
      onSaved(saved.owner ?? null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const email = value.trim().toLowerCase();
  return (
    <span className="owner-picker">
      <input
        className="input"
        list={listId}
        placeholder="Owner's email"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-label="Owner"
      />
      <datalist id={listId}>
        {people.map((p) => (
          <option key={p.email} value={p.email}>
            {p.name}
          </option>
        ))}
      </datalist>
      <button className="btn" disabled={busy || !email.includes("@")} onClick={() => void save({ email, name: people.find((p) => p.email === email)?.name ?? email })}>
        {busy ? "Saving…" : "Assign"}
      </button>
      {allowUnowned && meeting.owner && (
        <button className="btn" disabled={busy} onClick={() => void save(null)} title="Nobody owns it: only admins will see it">
          Unowned
        </button>
      )}
      {onCancel && (
        <button className="btn" onClick={onCancel}>
          Cancel
        </button>
      )}
      {error && <span className="err small">{error}</span>}
    </span>
  );
}

/**
 * Meeting header: who owns it. Everyone who can see the meeting sees the owner when it is not
 * themselves; admins can change it.
 */
export function OwnerControl({ meeting }: { meeting: Meeting }) {
  const { user, enabled } = useAuth();
  const [owner, setOwner] = useState<Person | null>(meeting.owner ?? null);
  const [editing, setEditing] = useState(false);
  const [people, setPeople] = useState<{ email: string; name: string }[]>([]);
  useEffect(() => setOwner(meeting.owner ?? null), [meeting.owner?.email, meeting.owner]);
  useEffect(() => {
    if (editing && user?.is_admin) api.adminUsers().then((d) => setPeople(d.users)).catch(() => setPeople([]));
  }, [editing, user?.is_admin]);
  if (!user) return null;
  const mine = owner && owner.email === user.email;
  if (!user.is_admin && (mine || !owner)) return null;
  if (editing) {
    return (
      <OwnerPicker
        meeting={{ ...meeting, owner }}
        people={people}
        allowUnowned
        onCancel={() => setEditing(false)}
        onSaved={(o) => {
          setOwner(o);
          setEditing(false);
        }}
      />
    );
  }
  return (
    <span className="owner-line">
      <span className={"chip" + (owner ? "" : " amber")} title={owner ? owner.email : "Nobody owns this meeting: only admins see it"}>
        {owner ? `Owner: ${mine ? "you" : owner.name}` : enabled === false ? "No owner" : "No owner · admins only"}
      </span>
      {user.is_admin && (
        <button className="btn owner-change" onClick={() => setEditing(true)}>
          Change
        </button>
      )}
    </span>
  );
}
