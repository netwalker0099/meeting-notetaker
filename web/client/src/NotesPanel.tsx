import { useEffect, useState } from "react";
import {
  api,
  type Meeting,
  type MeetingCost,
  type Notes,
  type Spend,
} from "./api";
import { ActionItemCard } from "./ActionItemCard";
import { ResourcePanel } from "./ResourcePanel";
import { SpeakersCard } from "./SpeakersCard";
import { DeliveryCard } from "./DeliveryCard";

export function NotesPanel({
  meeting,
  notes,
  cost,
  isLive,
  onNotes,
  speakerColor,
}: {
  meeting: Meeting;
  notes: Notes | null;
  cost: MeetingCost | null;
  isLive: boolean;
  onNotes: (n: Notes) => void;
  /** Transcript legend colours, for the speakers card. */
  speakerColor?: (name: string) => string;
}) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [spend, setSpend] = useState<Spend | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () =>
      api
        .health()
        .then((h) => {
          setEnabled(h.notes);
          setSpend(h.spend);
        })
        .catch(() => setEnabled(false));
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [notes?.generated_at]);

  async function generate() {
    setBusy(true);
    setError(null);
    try {
      onNotes(
        await api.generateFinalNotes(meeting),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const items = notes?.action_items ?? [];

  return (
    <aside className="panel">
      <div className="panel-head">
        <h3>{notes?.kind === "final" ? "Notes" : "Action items"}</h3>
        {notes && (
          <span className="muted small">
            {notes.kind === "final" ? "Final" : "Rolling"} ·{" "}
            {new Date(notes.generated_at).toLocaleTimeString([], {
              timeStyle: "short",
            })}
          </span>
        )}
      </div>

      {enabled === false && (
        <p className="muted">
          Notes engine is off on the server. Set an Anthropic API key in the
          server .env to turn it on.
        </p>
      )}

      {enabled && !notes && isLive && (
        <p className="muted">
          Listening. The first action items appear after a few minutes of
          conversation.
        </p>
      )}
      {enabled && !notes && !isLive && (
        <p className="muted">No notes for this meeting yet.</p>
      )}

      {notes?.kind === "final" && notes.summary && (
        <section className="notes-card">
          <h4>Summary</h4>
          <p>{notes.summary}</p>
        </section>
      )}

      {notes && notes.decisions.length > 0 && (
        <section className="notes-card">
          <h4>Decisions</h4>
          <ul className="plain">
            {notes.decisions.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
        </section>
      )}

      {notes && (
        <section className="notes-card">
          <div className="card-head">
            <h4>
              Action items{" "}
              {items.length > 0 && (
                <span className="count">{items.length}</span>
              )}
            </h4>
          </div>
          {items.length === 0 && <p className="muted">None captured.</p>}
          <ul className="items">
            {items.map((it, i) => (
              <ActionItemCard key={i} item={it} />
            ))}
          </ul>
        </section>
      )}

      {!isLive && (
        <SpeakersCard
          meeting={meeting}
          isLive={false}
          colorOf={speakerColor}
          refreshKey={notes?.generated_at}
        />
      )}

      {!isLive && <DeliveryCard meeting={meeting} refreshKey={notes?.generated_at} />}

      {enabled && !isLive && (
        <button
          className="secondary"
          onClick={() => void generate()}
          disabled={busy}
        >
          {busy
            ? "Writing notes…"
            : notes?.kind === "final"
              ? "Regenerate notes"
              : "Generate notes"}
        </button>
      )}
      {error && <p className="err">{error}</p>}

      <ResourcePanel meeting={meeting} isLive={isLive} />

      <section className="notes-card cost">
        <h4>Claude cost</h4>
        {cost ? (
          <>
            <div className="cost-total">
              <span className="cost-usd">${cost.usd.toFixed(4)}</span>
              <span className="muted small">
                {cost.calls.length} call{cost.calls.length === 1 ? "" : "s"} ·{" "}
                {fmtTokens(
                  cost.input_tokens +
                    cost.cache_read_tokens +
                    cost.cache_write_tokens,
                )}{" "}
                in · {fmtTokens(cost.output_tokens)} out
                {cost.cache_read_tokens > 0
                  ? ` · ${fmtTokens(cost.cache_read_tokens)} cached`
                  : ""}
              </span>
            </div>
            <table className="cost-table">
              <tbody>
                {cost.calls.map((c, i) => (
                  <tr key={i}>
                    <td className="muted">
                      {new Date(c.at).toLocaleTimeString([], {
                        timeStyle: "short",
                      })}
                    </td>
                    <td>{c.kind}</td>
                    <td className="muted">{shortModel(c.model)}</td>
                    <td className="num muted">
                      {fmtTokens(
                        c.input_tokens +
                          c.cache_read_tokens +
                          c.cache_write_tokens,
                      )}
                      /{fmtTokens(c.output_tokens)}
                    </td>
                    <td className="num">${c.usd.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <p className="muted small">
            No Claude calls charged to this meeting yet.
          </p>
        )}
        {spend && (
          <p className={"muted small" + (spend.exhausted ? " err" : "")}>
            All meetings today ${spend.today_usd.toFixed(2)} of $
            {spend.cap_usd.toFixed(2)}
            {spend.exhausted
              ? " · cap reached, notes paused until midnight"
              : ""}
          </p>
        )}
      </section>
    </aside>
  );
}

function fmtTokens(n: number): string {
  return n >= 10000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString();
}

function shortModel(m: string): string {
  return m.replace(/^claude-/, "").replace(/-(\d)-(\d)$/, " $1.$2");
}
