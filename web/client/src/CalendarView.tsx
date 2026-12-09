import { useCallback, useEffect, useState } from "react";
import { PLATFORM_LABEL } from "./api";
import {
  calendarApi,
  type CalendarOccurrence,
  type CalendarOff,
  type CalendarOn,
  type CalendarUpcoming,
  type OccurrenceState,
} from "./calendarApi";
import "./calendar.css";

const STATE: Record<OccurrenceState, { label: string; chip: string }> = {
  planned: { label: "Planned", chip: "" },
  sending: { label: "Sending", chip: "amber" },
  skipped: { label: "Skipped", chip: "" },
  sent: { label: "Sent", chip: "good" },
  failed: { label: "Failed", chip: "red" },
};

/** The Calendar tab: meetings the scheduler will join, with skip / unskip / send now. */
export function CalendarView() {
  const [data, setData] = useState<CalendarUpcoming | null>(null);
  const [skew, setSkew] = useState(0); // server clock minus browser clock
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const take = useCallback((d: CalendarUpcoming) => {
    setData(d);
    if (d.enabled) setSkew(Date.parse(d.now) - Date.now());
  }, []);

  useEffect(() => {
    let alive = true;
    const load = () =>
      calendarApi
        .upcoming()
        .then((d) => {
          if (!alive) return;
          take(d);
          setError(null);
        })
        .catch((e) => alive && setError((e as Error).message));
    load();
    const t = setInterval(load, 30_000);
    const c = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      alive = false;
      clearInterval(t);
      clearInterval(c);
    };
  }, [take]);

  // While a join is due (countdown reached zero or a send is in flight), re-read every 5 s so the
  // row turns Sent / Failed promptly instead of waiting for the 30 s poll.
  const due =
    data?.enabled === true &&
    data.occurrences.some((o) => o.state === "sending" || (o.state === "planned" && Date.parse(o.join_at) <= now + skew));
  useEffect(() => {
    if (!due) return;
    const t = setInterval(() => void calendarApi.upcoming().then(take).catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [due, take]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      const res = await fn();
      if (res && typeof res === "object" && "occurrences" in res) take(res as CalendarUpcoming);
      else if (res && typeof res === "object" && "id" in res) {
        const o = res as CalendarOccurrence;
        setData((d) => (d && d.enabled ? { ...d, occurrences: d.occurrences.map((x) => (x.id === o.id ? { ...x, ...o } : x)) } : d));
      } else take(await calendarApi.upcoming());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  if (!data) {
    return (
      <section className="tile">
        <h2>Calendar</h2>
        <p className="muted">{error ?? "Loading…"}</p>
      </section>
    );
  }
  if (!data.enabled) return <CalendarSetup off={data} />;

  const t = now + skew;
  const days = groupByDay(data.occurrences);

  return (
    <>
      <section className="tile cal-head">
        <div className="cal-head-row">
          <div className="cal-head-text">
            <h2>Calendar</h2>
            <p className="cal-sources">
              {data.mailbox ? (
                <>
                  Invite <span className="mono">{data.mailbox}</span>
                </>
              ) : (
                "No notetaker mailbox"
              )}
              {data.watched.length > 0 && (
                <>
                  {" · "}watching{" "}
                  <span title={data.watched.join(", ")}>
                    {data.watched.length === 1 ? data.watched[0] : `${data.watched.length} people`}
                  </span>{" "}
                  (tag <span className="mono">{data.tag}</span> or category “{data.category}”)
                </>
              )}
            </p>
            <p className="muted small">
              Joins {data.lead_minutes} min before start as “{data.bot_name}”, up to {data.late_join_minutes} min late ·
              next {data.horizon_hours} h · checked{" "}
              {data.last_poll_at ? ago(Date.parse(data.last_poll_at), t) : "not yet"}, every {data.poll_minutes} min
            </p>
          </div>
          <button className="btn" disabled={busy === "refresh"} onClick={() => void act("refresh", calendarApi.refresh)}>
            {busy === "refresh" ? "Refreshing…" : "Refresh"}
          </button>
        </div>
        {data.last_poll_error && <p className="cal-warn">Last check incomplete: {data.last_poll_error}</p>}
        {error && <p className="err">{error}</p>}
      </section>

      {days.length === 0 ? (
        <section className="tile">
          <p className="muted">
            Nothing in the next {data.horizon_hours} hours. Invite the notetaker mailbox to a Teams, Zoom or Google Meet
            meeting{data.watched.length ? `, or tag one with ${data.tag}` : ""}, then Refresh.
          </p>
        </section>
      ) : (
        days.map(([day, items]) => (
          <section className="tile cal-day" key={day}>
            <h2>
              {dayLabel(day, t)} <span className="count">{items.length}</span>
            </h2>
            <ul className="cal-list">
              {items.map((o) => (
                <OccurrenceRow key={o.id} o={o} now={t} busy={busy} act={act} />
              ))}
            </ul>
          </section>
        ))
      )}
    </>
  );
}

function OccurrenceRow({
  o,
  now,
  busy,
  act,
}: {
  o: CalendarOccurrence;
  now: number;
  busy: string | null;
  act: (key: string, fn: () => Promise<unknown>) => Promise<void>;
}) {
  const st = STATE[o.state];
  const start = Date.parse(o.start);
  const end = Date.parse(o.end);
  const joinAt = Date.parse(o.join_at);
  const past = end < now;
  const working = busy?.endsWith(o.id) ?? false;
  const sendAgain = o.state === "sent";

  return (
    <li className={"cal-row " + o.state + (past ? " past" : "")}>
      <div className="cal-when mono">
        <span>{hm(start)}</span>
        <span className="muted">{hm(end)}</span>
      </div>
      <div className="cal-main">
        <span className="cal-subject" title={o.subject}>
          {o.subject}
        </span>
        <span className="cal-sub">
          {o.organiser ? o.organiser.name : "Unknown organiser"}
          {o.attendees ? ` · ${o.attendees} invited` : ""}
          {o.sources.includes("mailbox") ? "" : ` · tagged by ${o.sources.map((s) => s.replace(/^watch:/, "")).join(", ")}`}
          {o.series_master_id ? " · recurring" : ""}
        </span>
        {o.state === "failed" && o.error && (
          <span className="cal-error" title={o.error}>
            {o.error}
            {o.will_retry ? " · retrying" : ""}
          </span>
        )}
        {o.state === "skipped" && o.skipped_by && <span className="cal-sub">Skipped by {o.skipped_by.name}</span>}
        {o.state === "sent" && o.joined_existing && <span className="cal-sub">{o.note ?? "joined the bot already in the meeting"}</span>}
      </div>
      <div className="cal-chips">
        <span className="chip">{PLATFORM_LABEL[o.platform] ?? o.platform}</span>
        <span className={"chip " + st.chip} title={o.error ?? undefined}>
          {st.label}
        </span>
      </div>
      <div className="cal-count mono">{countdown(o, now, joinAt, start)}</div>
      <div className="cal-actions">
        {(o.state === "planned" || o.state === "failed") && !past && (
          <button className="btn" disabled={working} onClick={() => void act("skip" + o.id, () => calendarApi.skip(o.id))}>
            Skip
          </button>
        )}
        {o.state === "skipped" && !past && (
          <button className="btn" disabled={working} onClick={() => void act("unskip" + o.id, () => calendarApi.unskip(o.id))}>
            Unskip
          </button>
        )}
        {o.state !== "sending" && !past && (
          <button
            className={"btn" + (sendAgain ? "" : " primary")}
            disabled={working}
            onClick={() => {
              if (sendAgain && !window.confirm("The bot was already sent to this meeting. Send another one?")) return;
              void act("send" + o.id, () => calendarApi.sendNow(o.id));
            }}
          >
            {busy === "send" + o.id ? "Sending…" : sendAgain ? "Send again" : "Send now"}
          </button>
        )}
      </div>
    </li>
  );
}

function CalendarSetup({ off }: { off: CalendarOff }) {
  return (
    <section className="tile cal-setup">
      <h2>Calendar</h2>
      <p>
        Calendar-driven joins are off. When on, the server reads Microsoft 365 calendars and sends the bot a couple of
        minutes before each meeting: people invite the notetaker mailbox like a colleague, or tag their own meeting.
      </p>
      <p>To switch it on, set in <span className="mono">server/.env</span> and restart:</p>
      <ul className="plain">
        {off.missing.map((m) => (
          <li key={m}>{m}</li>
        ))}
      </ul>
      <p className="muted small">
        The app registration needs the Microsoft Graph application permission Calendars.Read with admin consent. See
        “Calendar-driven joins” in web/README.md.
      </p>
    </section>
  );
}

// ---- formatting ------------------------------------------------------------------------------

function hm(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function groupByDay(list: CalendarOccurrence[]): [string, CalendarOccurrence[]][] {
  const map = new Map<string, CalendarOccurrence[]>();
  for (const o of [...list].sort((a, b) => a.start.localeCompare(b.start))) {
    const k = dayKey(Date.parse(o.start));
    map.set(k, [...(map.get(k) ?? []), o]);
  }
  return [...map.entries()];
}

function dayLabel(key: string, now: number): string {
  const today = dayKey(now);
  const tomorrow = dayKey(now + 86_400_000);
  if (key === today) return "Today";
  if (key === tomorrow) return "Tomorrow";
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
}

function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

function ago(ms: number, now: number): string {
  const s = Math.round((now - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}

function countdown(o: CalendarOccurrence, now: number, joinAt: number, start: number): string {
  switch (o.state) {
    case "planned":
      if (now < joinAt) return `joins in ${span(joinAt - now)}`;
      return now < start ? "joining now" : "joining late";
    case "sending":
      return "sending…";
    case "sent":
      return o.sent_at ? `sent ${hm(Date.parse(o.sent_at))}` : "sent";
    case "skipped":
      return now < start ? `starts in ${span(start - now)}` : "";
    case "failed":
      return o.will_retry ? "retrying" : "";
  }
}
