import { useEffect, useState } from "react";
import { api, type ResourceOverview } from "./api";

/** The running tab: every tracked meeting with its settings tag and the per-minute figures that make runs comparable. */
export function ResourceTab({ limit = 8 }: { limit?: number } = {}) {
  const [data, setData] = useState<ResourceOverview | null>(null);

  useEffect(() => {
    const load = () =>
      api
        .resourcesAll()
        .then(setData)
        .catch(() => undefined);
    load();
    const t = setInterval(load, 60000);
    return () => clearInterval(t);
  }, []);

  if (!data || data.meetings.length === 0) {
    return (
      <section className="tile">
        <h2>Resources per meeting</h2>
        {data && <p className="muted small">Now: {data.config.tag}</p>}
        <p className="muted">
          {data
            ? "No tracked meeting yet. The tracker samples the GPU, the bot container and the STT worker from the moment a bot's container is up until the call ends, and records the settings in force so runs can be compared."
            : "Loading…"}
        </p>
      </section>
    );
  }

  return (
    <section className="tile">
      <h2>Resources per meeting</h2>
      <p className="muted small">Now: {data.config.tag}</p>
      <table className="outlook res-table">
        <thead>
          <tr>
            <th>Meeting</th>
            <th>Settings</th>
            <th className="num">GPU log/util</th>
            <th className="num">STT/min</th>
            <th className="num">Mbps</th>
          </tr>
        </thead>
        <tbody>
          {data.meetings.slice(0, limit).map((m) => {
            const s = m.summary;
            const when = new Date(m.started_at).toLocaleDateString([], {
              month: "short",
              day: "numeric",
            });
            return (
              <tr
                key={`${m.meeting.platform}/${m.meeting.native_meeting_id}/${m.meeting.id ?? 0}`}
                title={m.config.tag}
              >
                <td>
                  {when}{" "}
                  <span className="muted">
                    {s ? `${Math.round(s.minutes)} min` : "live"}
                  </span>
                </td>
                <td className="muted res-cfg">{shortTag(m.config.tag)}</td>
                <td className="num">
                  {s
                    ? `${s.gpu_share_pct}%/${s.gpu_util_stack_avg_pct ?? "–"}%`
                    : "…"}
                </td>
                <td className="num muted">
                  {s ? s.stt_requests_per_min : "…"}
                </td>
                <td className="num muted">{s?.net_in_mbps ?? "–"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted small">
        GPU: share of one card from the worker log / card utilisation above the
        desktop baseline. Settings: decode, Teams window, language, bot image.
      </p>
    </section>
  );
}

function shortTag(tag: string): string {
  // "beam5/best5 · win 4s/3s · en · mac1" → "b5 · 4/3s · en · mac1"
  return tag
    .replace(/beam(\d+)\/best\d+/, "b$1")
    .replace(/win (\d+)s\/(\d+)s/, "$1/$2s")
    .replace("win stock", "stock")
    .replace(/v[\d.]+-rc\.\d+-?/, "");
}
