import { useEffect, useState } from "react";
import { api, type MeetingRef, type SpeakerReport } from "./api";

/** Fallback when the caller has no legend colours (same palette as the live legend). */
const PALETTE = ["#4f8cff", "#f5a524", "#2fbf8f", "#ef6fa7", "#9b7cff", "#22b8c8", "#ff6b6b", "#d6b400"];
const LIVE_REFRESH_MS = 30_000;

/**
 * Speaker analytics from GET /api/meetings/:platform/:id/speakers.
 *  - full (NotesPanel, finished meetings): one row per speaker with a share bar, talk minutes,
 *    turns and interruptions, a totals line, then commitments grouped by person.
 *  - compact (LiveTranscript, live meetings): share bars only, refreshed every 30 s.
 * Numbers come from captions, so they are indicative.
 */
export function SpeakersCard({
  meeting,
  isLive,
  compact = false,
  colorOf,
  refreshKey,
}: {
  meeting: MeetingRef;
  isLive: boolean;
  compact?: boolean;
  /** Speaker colour from the transcript legend, so bars match names. */
  colorOf?: (name: string) => string;
  /** Changes when the notes do (generated_at), so commitments follow regenerated notes. */
  refreshKey?: string | null;
}) {
  const [report, setReport] = useState<SpeakerReport | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .speakers(meeting)
        .then((r) => alive && setReport(r))
        .catch(() => alive && setReport(null));
    load();
    const t = isLive ? setInterval(load, LIVE_REFRESH_MS) : null;
    return () => {
      alive = false;
      if (t) clearInterval(t);
    };
  }, [meeting.platform, meeting.native_meeting_id, meeting.id, isLive, refreshKey]);

  if (!report || report.speakers.length === 0) return null;

  const named = report.speakers.filter((s) => !s.unknown).map((s) => s.name);
  const color = (name: string, unknown = false) =>
    unknown ? "var(--mute)" : (colorOf?.(name) ?? PALETTE[Math.max(0, named.indexOf(name)) % PALETTE.length]);
  const t = report.totals;

  if (compact) {
    return (
      <div className="spk-live" aria-label="Share of talk time">
        {report.speakers.map((s) => (
          <div key={s.name} className="spk-live-row" title={`${s.name}: ${fmtMin(s.talk_sec)}, ${s.turns} turns`}>
            <span className="spk-live-name">{s.name}</span>
            <span className="spk-bar">
              <i style={{ width: barWidth(s.share), background: color(s.name, s.unknown) }} />
            </span>
            <span className="spk-pct">{pct(s.share)}</span>
          </div>
        ))}
      </div>
    );
  }

  return (
    <section className="notes-card spk">
      <div className="card-head">
        <h4>
          Speakers <span className="count">{t.speakers}</span>
        </h4>
        {t.balance.label !== "none" && t.balance.label !== "single" && (
          <span className={"chip" + (t.balance.label === "even" ? " good" : t.balance.label === "dominated" ? " amber" : "")}>{t.balance.label}</span>
        )}
      </div>
      <ul className="spk-list">
        {report.speakers.map((s) => (
          <li key={s.name} className={"spk-row" + (s.unknown ? " unknown" : "")}>
            <div className="spk-head">
              <span className="who">
                <i style={{ background: color(s.name, s.unknown) }} />
                <span className="spk-name">{s.name}</span>
              </span>
              <span className="spk-pct">{pct(s.share)}</span>
            </div>
            <span className="spk-bar">
              <i style={{ width: barWidth(s.share), background: color(s.name, s.unknown) }} />
            </span>
            <div className="spk-meta">
              {fmtMin(s.talk_sec)} · {s.turns} turn{s.turns === 1 ? "" : "s"}
              {s.unknown ? "" : ` · interrupts ${s.interrupted_others}, interrupted ${s.interrupted}`}
              {s.longest_turn_sec >= 30 && ` · longest ${fmtMin(s.longest_turn_sec)} at ${fmtClock(s.longest_turn_at_sec)}`}
            </div>
          </li>
        ))}
      </ul>
      <p className="spk-totals">
        {fmtMin(t.talk_sec)} of talk over {fmtMin(t.span_sec)} · {pct(t.silence_share)} silence · {t.interruptions} interruption
        {t.interruptions === 1 ? "" : "s"}
      </p>
      <p className="muted small">{t.balance.note}</p>

      {report.commitments.length > 0 && (
        <div className="spk-commit">
          <h4 className="spk-sub">
            Commitments
            {report.notes_kind === "rolling" && <span className="muted small"> · from in-progress notes</span>}
          </h4>
          {report.commitments.map((g) => (
            <div key={g.person} className={"spk-person" + (g.speaker ? "" : " unassigned")}>
              <div className="spk-person-head">
                {g.speaker && <i style={{ background: color(g.speaker) }} />}
                <span>{g.person}</span>
                <span className="count">{g.items.length}</span>
              </div>
              <ul className="spk-items">
                {g.items.map((it) => (
                  <li key={it.key + g.person} className={it.confidence}>
                    <span className="item-text">{it.text}</span>
                    {(it.due || (!g.speaker && it.owner)) && (
                      <span className="item-meta">
                        {[it.due && `due ${it.due}`, !g.speaker && it.owner && `owner: ${it.owner}`].filter(Boolean).join(" · ")}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
      <p className="muted small">From meeting captions: speaker names and timings are indicative.</p>
    </section>
  );
}

function pct(x: number): string {
  return `${Math.round(x * 100)}%`;
}

/** A visible sliver for tiny shares, so every speaker gets a mark. */
function barWidth(share: number): string {
  return `${Math.max(1.5, Math.min(100, share * 100)).toFixed(1)}%`;
}

function fmtMin(sec: number): string {
  if (sec < 60) return `${Math.round(sec)} s`;
  const m = sec / 60;
  return `${m < 10 ? m.toFixed(1) : Math.round(m)} min`;
}

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return (h ? `${h}:` : "") + `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
