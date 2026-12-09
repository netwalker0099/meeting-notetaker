import { useEffect, useState } from "react";
import { api, type CostOutlook as Outlook } from "./api";

/** Expected Claude cost by meeting length, from the server's price table and call pattern. */
export function CostOutlook() {
  const [data, setData] = useState<Outlook | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () => api.costOutlook().then(setData).catch((e) => setError((e as Error).message));
    load();
    const t = setInterval(load, 60000);
    return () => clearInterval(t);
  }, []);

  if (error) return null;
  if (!data) return null;

  const fmtK = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

  return (
    <section className="tile">
      <h2>Expected Claude cost</h2>
      <table className="outlook">
        <thead>
          <tr>
            <th>Length</th>
            <th className="num">Live passes</th>
            <th className="num">Tokens</th>
            <th className="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          {data.estimates.map((e) => (
            <tr key={e.minutes}>
              <td>{e.minutes} min</td>
              <td className="num muted">{e.rolling_calls}</td>
              <td className="num muted">{fmtK(e.tokens_in + e.tokens_out)}</td>
              <td className="num">${e.total_usd.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        {shortModel(data.models.rolling)} every {data.models.rolling_every_minutes} min while live, {shortModel(data.models.final)} for the final notes.
        {data.measured
          ? ` Measured so far: $${data.measured.usd_per_minute.toFixed(3)} per minute over ${data.measured.meetings} meeting${data.measured.meetings === 1 ? "" : "s"}, ${data.measured.minutes} min.`
          : ""}
      </p>
    </section>
  );
}

function shortModel(m: string): string {
  return m.replace(/^claude-/, "").replace(/-(\d)-(\d)$/, " $1.$2");
}
