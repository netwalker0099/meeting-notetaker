import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  LIVE_STATUSES,
  PLATFORM_LABEL,
  type Meeting,
  type Segment,
} from "./api";
import { OwnerControl } from "./AdminView";
import { statusLabel } from "./App";
import { useTranscript } from "./useTranscript";
import { splitWords, useReveal } from "./useReveal";
import { NotesPanel } from "./NotesPanel";
import { SpeakersCard } from "./SpeakersCard";

const PALETTE = [
  "#4f8cff",
  "#f5a524",
  "#2fbf8f",
  "#ef6fa7",
  "#9b7cff",
  "#22b8c8",
  "#ff6b6b",
  "#d6b400",
];

interface Turn {
  key: string;
  speaker: string;
  startMs: number;
  segments: Segment[];
}

/** Collapse consecutive same-speaker segments (within a short gap) into one turn, like a chat log. */
function toTurns(segments: Segment[], gapMs = 8000): Turn[] {
  const turns: Turn[] = [];
  for (const s of segments) {
    const spk = s.speaker || "Unknown";
    const t = s.absolute_start_time
      ? Date.parse(s.absolute_start_time)
      : s.start * 1000;
    const last = turns[turns.length - 1];
    const lastEnd = last
      ? Date.parse(
          last.segments[last.segments.length - 1].absolute_end_time ?? "",
        ) || t
      : 0;
    if (last && last.speaker === spk && t - lastEnd <= gapMs)
      last.segments.push(s);
    else
      turns.push({
        key: s.segment_id,
        speaker: spk,
        startMs: t,
        segments: [s],
      });
  }
  return turns;
}

function rel(ms: number, startMs: number): string {
  const s = Math.max(0, Math.round((ms - startMs) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return (
    (h ? `${h}:` : "") +
    `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
  );
}

export function LiveTranscript({
  meeting: initial,
  onStopped,
  onRenamed,
}: {
  meeting: Meeting;
  onStopped: () => void;
  onRenamed: (title: string) => void;
}) {
  const {
    meeting: liveMeeting,
    segments,
    notes,
    cost,
    connected,
    error,
    setNotes,
    setCost,
  } = useTranscript(initial);
  const meeting = liveMeeting ?? initial;
  const [follow, setFollow] = useState(true);
  // Live meetings read newest-first: the current turn stays at the top and earlier talk is pushed
  // down, so there is nothing to chase. Finished transcripts read top to bottom.
  const [newestFirst, setNewestFirst] = useState(
    LIVE_STATUSES.has(initial.status),
  );
  const [stopping, setStopping] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const defaultTitle = `${PLATFORM_LABEL[meeting.platform] ?? meeting.platform} · ${meeting.native_meeting_id}`;

  async function saveTitle() {
    setEditing(false);
    const next = draftTitle.trim();
    if (next === (meeting.title ?? "")) return;
    const saved = await api.rename(
      meeting,
      next,
    );
    onRenamed(saved.title ?? "");
  }

  const turns = useMemo(() => toTurns(segments), [segments]);
  const speakers = useMemo(() => {
    const names: string[] = [];
    for (const t of turns)
      if (!names.includes(t.speaker)) names.push(t.speaker);
    return names;
  }, [turns]);
  const color = (name: string) =>
    PALETTE[Math.max(0, speakers.indexOf(name)) % PALETTE.length];
  const startMs = meeting.start_time
    ? Date.parse(meeting.start_time)
    : (turns[0]?.startMs ?? 0);
  const isLive = LIVE_STATUSES.has(meeting.status);
  const reveal = useReveal(segments, isLive);
  const lastTop = useRef(0);

  useEffect(() => {
    const el = scroller.current;
    if (!follow || !el) return;
    // Newest-first needs no chasing: new text appears at the top, where the reader already is.
    if (newestFirst) {
      if (el.scrollTop > 0) el.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [segments, follow, reveal.tick, newestFirst]);

  function onScroll() {
    const el = scroller.current;
    if (!el) return;
    const top = el.scrollTop;
    if (newestFirst) {
      // Reading older text further down: the browser's scroll anchoring keeps that text still while
      // new words push in above. Only a scroll back to the top resumes following.
      if (top < 40) setFollow(true);
      else if (top > lastTop.current) setFollow(false);
    } else {
      const atBottom = el.scrollHeight - top - el.clientHeight < 40;
      // Only a scroll upwards (the user's) breaks auto-follow: the smooth follow scroll itself passes
      // through "not at bottom" positions and must not cancel itself.
      if (atBottom) setFollow(true);
      else if (top < lastTop.current) setFollow(false);
    }
    lastTop.current = top;
  }

  function toggleOrder() {
    setNewestFirst((v) => !v);
    setFollow(true);
    lastTop.current = 0;
  }

  async function stop() {
    setStopping(true);
    try {
      await api.stopBot(meeting);
      onStopped();
    } finally {
      setStopping(false);
    }
  }

  const words = segments.reduce(
    (n, s) => n + s.text.trim().split(/\s+/).filter(Boolean).length,
    0,
  );

  return (
    <div className="live">
      <header className="live-head">
        <div className="live-title">
          {editing ? (
            <input
              className="title-input"
              autoFocus
              value={draftTitle}
              placeholder={defaultTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onBlur={() => void saveTitle()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveTitle();
                if (e.key === "Escape") setEditing(false);
              }}
            />
          ) : (
            <h2
              className="editable"
              title="Click to rename"
              onClick={() => {
                setDraftTitle(meeting.title ?? "");
                setEditing(true);
              }}
            >
              {meeting.title || defaultTitle}
              <span className="pencil" aria-hidden>
                ✎
              </span>
            </h2>
          )}
          {meeting.title && <p className="muted small">{defaultTitle}</p>}
          <p className="live-sub">
            <span className={"pill " + meeting.status}>
              {statusLabel(meeting)}
            </span>
            {meeting.start_time && (
              <Elapsed start={meeting.start_time} end={meeting.end_time} />
            )}
            <span className="muted">
              {turns.length} turns · {words} words
            </span>
            <OwnerControl meeting={meeting} />
            <span
              className={"conn " + (connected ? "ok" : "off")}
              title={connected ? "Connected" : "Reconnecting"}
            />
          </p>
        </div>
        <div className="live-actions">
          <button
            className="secondary"
            onClick={toggleOrder}
            title={
              newestFirst
                ? "Latest at the top; earlier talk pushes down"
                : "In order of speaking"
            }
          >
            {newestFirst ? "Newest first" : "Oldest first"}
          </button>
          <a
            className="button secondary"
            href={api.exportUrl(meeting)}
            download
          >
            Export
          </a>
          {isLive && (
            <button
              className="danger"
              onClick={() => void stop()}
              disabled={stopping}
            >
              {stopping ? "Leaving…" : "Leave meeting"}
            </button>
          )}
        </div>
        {speakers.length > 0 && (
          <div className="speakers">
            {speakers.map((s) => (
              <span key={s} className="who">
                <i style={{ background: color(s) }} /> {s}
              </span>
            ))}
          </div>
        )}
        {isLive && speakers.length > 0 && (
          <SpeakersCard meeting={meeting} isLive compact colorOf={color} />
        )}
      </header>

      {error && <p className="err">{error}</p>}

      <div
        className={"scroll" + (newestFirst ? " newest" : "")}
        ref={scroller}
        onScroll={onScroll}
      >
        {turns.length === 0 && (
          <p className="muted center">
            {isLive
              ? "Listening… the first words appear here a few seconds after they are spoken."
              : "No transcript for this meeting."}
          </p>
        )}
        {(newestFirst ? [...turns].reverse() : turns).map((t) => {
          // A turn whose words are still queued behind earlier text waits; its header lands with its first word.
          if (
            !t.segments.some((s) => (reveal.shown.get(s.segment_id) ?? 1) > 0)
          )
            return null;
          return (
            <article
              className={
                "turn" + (t.segments[0].arrived === "live" ? " fresh" : "")
              }
              key={t.key}
            >
              <div className="meta">
                <span className="t">{rel(t.startMs, startMs)}</span>
                <span className="name" style={{ color: color(t.speaker) }}>
                  {t.speaker}
                </span>
              </div>
              <p>
                {t.segments.map((s) => {
                  const n = reveal.shown.get(s.segment_id);
                  if (n === undefined)
                    return (
                      <span
                        key={s.segment_id}
                        className={s.completed ? "" : "draft"}
                      >
                        {s.text.trim()}{" "}
                      </span>
                    );
                  // Paced segment: words mount one by one and fade in (see .w in styles.css).
                  return (
                    <span
                      key={s.segment_id}
                      className={s.completed ? "" : "draft"}
                    >
                      {splitWords(s.text)
                        .slice(0, n)
                        .map((w, i) => (
                          <span key={i} className="w">
                            {w}{" "}
                          </span>
                        ))}
                    </span>
                  );
                })}
              </p>
            </article>
          );
        })}
      </div>

      {!follow && isLive && (
        <button
          className="jump"
          onClick={() => {
            setFollow(true);
            scroller.current?.scrollTo({
              top: newestFirst ? 0 : scroller.current.scrollHeight,
              behavior: "smooth",
            });
          }}
        >
          {newestFirst ? "Back to the top" : "Jump to live"}
        </button>
      )}

      <NotesPanel
        meeting={meeting}
        notes={notes}
        cost={cost}
        isLive={isLive}
        speakerColor={color}
        onNotes={(n) => {
          setNotes(n);
          void api
            .cost(meeting)
            .then(setCost)
            .catch(() => undefined);
        }}
      />
    </div>
  );
}

function Elapsed({ start, end }: { start: string; end?: string | null }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (end) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [end]);
  const ms = (end ? Date.parse(end) : now) - Date.parse(start);
  return <span className="muted mono">{rel(ms, 0)}</span>;
}
