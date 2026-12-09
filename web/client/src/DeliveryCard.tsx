import { useCallback, useEffect, useState } from "react";
import { hooksApi, type Deliveries, type DeliveryEntry, type HookStep, type MeetingRef } from "./api";
import "./hooks.css";

const LABEL: Record<HookStep, string> = {
  final_notes: "Final notes",
  email: "Email",
  teams: "Teams",
  webhook: "Webhook",
};

/** Poll while the end-of-call run or a queued retry is in progress. */
const BUSY_REFRESH_MS = 10_000;

/**
 * What happened at the end of the call (server src/hooks.ts): one line per channel with its state,
 * when it last ran, and a Retry/Resend button. Finished meetings only.
 */
export function DeliveryCard({ meeting, refreshKey }: { meeting: MeetingRef; refreshKey?: string | null }) {
  const [data, setData] = useState<Deliveries | null>(null);
  const [busy, setBusy] = useState<HookStep | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      hooksApi
        .deliveries(meeting)
        .then(setData)
        .catch(() => setData(null)),
    [meeting.platform, meeting.native_meeting_id, meeting.id],
  );

  useEffect(() => {
    setError(null);
    void load();
  }, [load, refreshKey]);

  const pending = Boolean(data && (data.running || data.channels.some((c) => c.retry)));
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => void load(), BUSY_REFRESH_MS);
    return () => clearInterval(t);
  }, [pending, load]);

  async function retry(step: HookStep) {
    setBusy(step);
    setError(null);
    try {
      setData(await hooksApi.retry(meeting, step));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  if (!data) return null;

  return (
    <section className="notes-card delivery">
      <div className="card-head">
        <h4>After the call</h4>
        {data.running && <span className="muted small">running…</span>}
      </div>
      <ul className="delivery-list">
        {data.channels.map((c) => {
          const state = stateOf(c.step, c.enabled, c.last);
          const canRun = c.step === "final_notes" || c.enabled;
          return (
            <li key={c.step} className="delivery-row">
              <div className="delivery-main">
                <span className="delivery-name">{LABEL[c.step]}</span>
                <span className="delivery-state">
                  <span className={`chip ${state.tone}`} title={c.last?.detail || undefined}>
                    {state.label}
                  </span>
                  {c.last && (
                    <time className="delivery-time muted" dateTime={c.last.at} title={new Date(c.last.at).toLocaleString()}>
                      {fmtTime(c.last.at)}
                    </time>
                  )}
                </span>
                {(c.retry || (c.last && c.last.attempt > 1)) && (
                  <span className="delivery-sub muted">
                    {c.retry
                      ? `Retry ${c.retry.attempt - 1} of 3 at ${fmtTime(c.retry.due_at)}`
                      : c.last!.status === "failed" && !c.last!.manual && c.step !== "final_notes"
                        ? `Gave up after ${c.last!.attempt} attempts`
                        : `Attempt ${c.last!.attempt}${c.last!.manual ? " (by hand)" : ""}`}
                  </span>
                )}
              </div>
              {canRun && (
                <button
                  className="secondary delivery-btn"
                  disabled={busy !== null || data.running}
                  onClick={() => void retry(c.step)}
                >
                  {busy === c.step ? "…" : buttonLabel(c.step, c.last)}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {error && <p className="err">{error}</p>}
    </section>
  );
}

function stateOf(step: HookStep, enabled: boolean, last: DeliveryEntry | null): { label: string; tone: string } {
  if (!last) return enabled ? { label: "Not run", tone: "info" } : { label: "Off", tone: "" };
  if (last.status === "ok") return { label: step === "final_notes" ? "Done" : "Sent", tone: "good" };
  if (last.status === "skipped") return last.detail === "off" ? { label: "Off", tone: "" } : { label: `Skipped: ${short(last.detail)}`, tone: "amber" };
  return { label: `Failed: ${short(last.detail)}`, tone: "red" };
}

function buttonLabel(step: HookStep, last: DeliveryEntry | null): string {
  if (!last) return "Run";
  if (last.status === "failed") return "Retry";
  if (step === "final_notes") return "Check";
  return last.status === "ok" ? "Resend" : "Run";
}

function short(s: string, max = 28): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString([], { timeStyle: "short" }) : d.toLocaleDateString([], { day: "numeric", month: "short" });
}
