import { useEffect, useState } from "react";
import {
  api,
  LIVE_STATUSES,
  PLATFORM_LABEL,
  type Meeting,
  type SendBotResult,
  type Spend,
} from "./api";
import { LiveTranscript } from "./LiveTranscript";
import { CostOutlook } from "./CostOutlook";
import { ResourceTab } from "./ResourceTab";
import { AuthNav, useAuth, type User } from "./Auth";
import { AdminView } from "./AdminView";
import { SearchView } from "./SearchView";
import { CalendarView } from "./CalendarView";
import { GlossaryView } from "./GlossaryView";

type Tab = "meetings" | "search" | "glossary" | "calendar" | "resources" | "costs" | "admin";
const TABS: { id: Tab; label: string; admin?: boolean }[] = [
  { id: "meetings", label: "Meetings" },
  { id: "search", label: "Search" },
  { id: "glossary", label: "Glossary" },
  { id: "calendar", label: "Calendar" },
  { id: "resources", label: "Resources" },
  { id: "costs", label: "Costs" },
  { id: "admin", label: "Admin", admin: true },
];

type Theme = "dark" | "light";
function readTheme(): Theme {
  try {
    return localStorage.getItem("notetaker-theme") === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function App() {
  const { user } = useAuth();
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [selected, setSelected] = useState<Meeting | null>(null);
  const [link, setLink] = useState("");
  const [botName, setBotName] = useState("Meeting Notetaker");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Shown above the transcript when a send found a bot already in the meeting (meeting id + text).
  const [joined, setJoined] = useState<{ id: number; text: string } | null>(null);
  const [tab, setTab] = useState<Tab>("meetings");
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [health, setHealth] = useState<{
    ok: boolean;
    notes: boolean;
    spend: Spend;
  } | null>(null);
  const [healthErr, setHealthErr] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("notetaker-theme", theme);
    } catch {
      /* private window or storage blocked: the choice just does not persist */
    }
  }, [theme]);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .meetings()
        .then((m) => {
          if (!alive) return;
          setMeetings(m);
          // Deep link from the end-of-call mail/Teams card: /?meeting=<vexa id> opens that call once.
          const want = Number(new URLSearchParams(window.location.search).get("meeting"));
          const hit = want ? m.find((x) => x.id === want) : undefined;
          if (hit) {
            setSelected(hit);
            window.history.replaceState(null, "", window.location.pathname);
          }
        })
        .catch((e) => alive && setError(e.message));
    const loadHealth = () =>
      api
        .health()
        .then((h) => {
          if (!alive) return;
          setHealth(h);
          setHealthErr(false);
        })
        .catch(() => alive && setHealthErr(true));
    load();
    loadHealth();
    const t = setInterval(load, 5000);
    const h = setInterval(loadHealth, 15000);
    return () => {
      alive = false;
      clearInterval(t);
      clearInterval(h);
    };
  }, []);

  async function send() {
    setBusy(true);
    setError(null);
    try {
      const m = await api.sendBot(link.trim(), botName.trim() || "Meeting Notetaker");
      setMeetings((ms) => [m, ...ms.filter((x) => x.id !== m.id)]);
      setSelected(m);
      setJoined(m.existing ? { id: m.id, text: joinedNotice(m, user) } : null);
      setLink("");
      setTab("meetings");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const live = meetings.filter((m) => LIVE_STATUSES.has(m.status));
  const past = meetings.filter((m) => !LIVE_STATUSES.has(m.status));
  const spend = health?.spend;

  return (
    <div className="app">
      <header className="nav">
        <div className="brand">
          <span className={"mark" + (live.length ? " pulse" : "")} aria-hidden />
          Meeting Notetaker
        </div>
        <nav className="seg" aria-label="Sections">
          {TABS.filter((t) => !t.admin || user?.is_admin).map((t) => (
            <button
              key={t.id}
              className={tab === t.id ? "on" : ""}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <div className="right">
          {health && !health.notes && (
            <span className="chip red" title="No Anthropic key on the server">
              Notes off
            </span>
          )}
          {spend && (
            <span
              className={"chip hide-sm" + (spend.exhausted ? " red" : "")}
              title="Claude spend today against the daily cap"
            >
              ${spend.today_usd.toFixed(2)} of ${spend.cap_usd.toFixed(0)} today
            </span>
          )}
          <span className="status" title={healthErr ? "Server unreachable" : "Server connected"}>
            <span className={"dot " + (healthErr ? "failed" : live.length ? "active" : "")} />
            {healthErr ? "Offline" : live.length ? `${live.length} live` : "Idle"}
          </span>
          <AuthNav />
          <button
            className="btn"
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            title="Switch between the dark and the light palette"
          >
            {theme === "dark" ? "Light" : "Dark"}
          </button>
        </div>
      </header>

      {tab === "meetings" && (
        <div className="work">
          <aside className="side">
            <form
              className="send"
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <h2 className="eyebrow">Send the bot</h2>
              <label>
                <span>Meeting link</span>
                <input
                  value={link}
                  onChange={(e) => setLink(e.target.value)}
                  placeholder="Teams, Zoom or Google Meet link"
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
              <label>
                <span>Bot name</span>
                <input value={botName} onChange={(e) => setBotName(e.target.value)} />
              </label>
              <button type="submit" disabled={busy || !link.trim()}>
                {busy ? "Sending…" : "Send bot"}
              </button>
              {error && <p className="err">{error}</p>}
            </form>

            <MeetingGroup
              title="Live"
              items={live}
              selected={selected}
              onSelect={setSelected}
              empty="No bot in a meeting right now."
              me={user}
            />
            <MeetingGroup
              title="Earlier"
              items={past}
              selected={selected}
              onSelect={setSelected}
              empty="Nothing yet."
              me={user}
            />
          </aside>

          <main className="main">
            {selected && joined?.id === selected.id && (
              <div className="joined-notice" role="status">
                <span className="eyebrow">Bot already there</span>
                <p>{joined.text}</p>
                <button type="button" className="btn" onClick={() => setJoined(null)} aria-label="Dismiss this notice">
                  Dismiss
                </button>
              </div>
            )}
            {selected ? (
              <LiveTranscript
                key={selected.id}
                meeting={selected}
                onStopped={() => void api.meetings().then(setMeetings)}
                onRenamed={(title) =>
                  setMeetings((ms) => ms.map((m) => (m.id === selected.id ? { ...m, title } : m)))
                }
              />
            ) : (
              <div className="empty">
                <p>Pick a meeting on the left, or paste a link to send the bot.</p>
              </div>
            )}
          </main>
        </div>
      )}

      {tab === "search" && (
        <div className="work single">
          <main className="view">
            <SearchView
              onOpen={(hit) => {
                // Prefer the live record from the meetings list; fall back to what search knows
                // (a call Vexa no longer lists still opens, from the archived data).
                const m = meetings.find((x) => x.id === hit.meeting.id) ?? {
                  ...hit.meeting,
                  status: hit.status ?? "completed",
                  start_time: hit.start_time,
                  end_time: hit.end_time,
                  title: hit.title ?? undefined,
                };
                setSelected(m);
                setTab("meetings");
              }}
            />
          </main>
        </div>
      )}

      {tab === "glossary" && (
        <div className="work single">
          <main className="view">
            <GlossaryView />
          </main>
        </div>
      )}

      {tab === "calendar" && (
        <div className="work single">
          <main className="view">
            <CalendarView />
          </main>
        </div>
      )}

      {tab === "resources" && (
        <div className="work single">
          <main className="view">
            <ResourceTab limit={40} />
          </main>
        </div>
      )}

      {tab === "admin" && user?.is_admin && (
        <div className="work single">
          <main className="view">
            <AdminView />
          </main>
        </div>
      )}

      {tab === "costs" && (
        <div className="work single">
          <main className="view">
            <section className="tile">
              <h2>Claude spend</h2>
              <div className="stats">
                <div className={"stat" + (spend?.exhausted ? " red" : "")}>
                  <div className="v">${spend ? spend.today_usd.toFixed(2) : "–"}</div>
                  <div className="k">today, cap ${spend ? spend.cap_usd.toFixed(0) : "–"}</div>
                </div>
                <div className="stat">
                  <div className="v">{spend ? spend.calls : "–"}</div>
                  <div className="k">Claude calls today</div>
                </div>
                <div className="stat">
                  <div className="v">
                    ${meetings.reduce((n, m) => n + (m.cost_usd ?? 0), 0).toFixed(2)}
                  </div>
                  <div className="k">all meetings on record</div>
                </div>
              </div>
            </section>
            <CostOutlook />
            <section className="tile">
              <h2>Cost per meeting</h2>
              <table className="outlook">
                <thead>
                  <tr>
                    <th>Meeting</th>
                    <th>When</th>
                    <th className="num">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {meetings
                    .filter((m) => m.cost_usd)
                    .map((m) => (
                      <tr key={m.id}>
                        <td>
                          {m.title || `${PLATFORM_LABEL[m.platform] ?? m.platform} · ${m.native_meeting_id}`}
                        </td>
                        <td className="muted">
                          {m.start_time
                            ? new Date(m.start_time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })
                            : "–"}
                        </td>
                        <td className="num">${(m.cost_usd ?? 0).toFixed(2)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </section>
          </main>
        </div>
      )}
    </div>
  );
}

function MeetingGroup({
  title,
  items,
  selected,
  onSelect,
  empty,
  me,
}: {
  title: string;
  items: Meeting[];
  selected: Meeting | null;
  onSelect: (m: Meeting) => void;
  empty: string;
  me: User | null;
}) {
  // Managers and admins see other people's meetings: say whose, unless it is their own.
  const showOwner = Boolean(me && (me.is_manager || me.is_admin) && me.auth_enabled);
  return (
    <section className="group">
      <h2>
        {title} <span className="count">{items.length}</span>
      </h2>
      {items.length === 0 && <p className="muted">{empty}</p>}
      <ul>
        {items.map((m) => (
          <li key={m.id}>
            <button className={"row" + (selected?.id === m.id ? " on" : "")} onClick={() => onSelect(m)}>
              <span className={"dot " + m.status} aria-hidden />
              <span className="row-main">
                <span className="row-title">
                  {m.title || `${PLATFORM_LABEL[m.platform] ?? m.platform} · ${m.native_meeting_id}`}
                </span>
                <span className="row-sub">
                  {m.title ? `${PLATFORM_LABEL[m.platform] ?? m.platform} · ` : ""}
                  {statusLabel(m)}{" "}
                  {m.start_time
                    ? "· " + new Date(m.start_time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })
                    : ""}
                  {m.cost_usd ? ` · $${m.cost_usd.toFixed(2)}` : ""}
                  {showOwner && m.owner && m.owner.email !== me?.email ? ` · ${m.owner.name}'s` : ""}
                  {showOwner && !m.owner ? " · no owner" : ""}
                  {m.calendar
                    ? ` · via calendar${m.calendar.organiser ? ` · ${m.calendar.organiser.name}` : ""}`
                    : m.sent_by
                      ? ` · sent by ${m.sent_by.name}`
                      : ""}
                  {m.viewers?.length ? ` · shared with ${m.viewers.length}` : ""}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What the notice above the transcript says when a send joined the bot already in the meeting. */
function joinedNotice(m: SendBotResult, me: User | null): string {
  const s = m.first_sender;
  const mine = Boolean(me?.email) && [s?.email, m.owner?.email].some((e) => e && e.toLowerCase() === me!.email.toLowerCase());
  if (mine) return "Your bot is already in this meeting. Nothing new was sent.";
  const added = me?.auth_enabled ? " You've been added as a viewer." : "";
  if (m.calendar || s?.name === "Calendar") return `The calendar already sent a bot to this meeting.${added}`;
  if (s?.name) return `A bot from ${s.name} is already in this meeting.${added}`;
  return `A bot is already in this meeting.${added}`;
}

export function statusLabel(m: Meeting): string {
  switch (m.status) {
    case "requested":
      return "Starting bot";
    case "joining":
      return "Joining";
    case "awaiting_admission":
      return "Waiting in lobby";
    case "active":
      return "In meeting";
    case "stopping":
      return "Leaving";
    case "completed":
      return "Finished";
    case "failed":
      return "Failed" + (m.completion_reason ? ` (${m.completion_reason})` : "");
    default:
      return m.status;
  }
}
