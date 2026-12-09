import { useEffect, useRef, useState } from "react";
import { PLATFORM_LABEL, type MeetingRef } from "./api";

/** Search across meetings (server: GET /api/search, Postgres full text). */

type Kind = "all" | "transcript" | "notes";
const KINDS: { id: Kind; label: string }[] = [
  { id: "all", label: "All" },
  { id: "transcript", label: "Transcripts" },
  { id: "notes", label: "Notes" },
];

interface SnippetPart {
  text: string;
  hit: boolean;
}

export interface SearchHit {
  meeting: MeetingRef;
  title: string | null;
  start_time: string | null;
  end_time: string | null;
  status: string | null;
  score: number;
  transcript_hits: number;
  transcript: { seg_index: number; speaker: string | null; offset_s: number | null; at: string | null; snippet: SnippetPart[] }[];
  notes: { section: "summary" | "decisions" | "action_items"; snippet: SnippetPart[] }[];
}

interface SearchResponse {
  query: string;
  results: SearchHit[];
  took_ms: number;
}

const SECTION_LABEL: Record<SearchHit["notes"][number]["section"], string> = {
  summary: "Summary",
  decisions: "Decisions",
  action_items: "Action items",
};

async function runSearch(p: { q: string; from: string; to: string; kind: Kind }, signal: AbortSignal): Promise<SearchResponse> {
  const qs = new URLSearchParams({ q: p.q, kind: p.kind, limit: "30" });
  if (p.from) qs.set("from", p.from);
  if (p.to) qs.set("to", p.to);
  const res = await fetch(`/api/search?${qs}`, { signal });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return res.json() as Promise<SearchResponse>;
}

/** Highlighted terms arrive as separate parts from the server; React escapes every one of them. */
function Snippet({ parts }: { parts: SnippetPart[] }) {
  return (
    <>
      {parts.map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
    </>
  );
}

function clock(sec: number | null): string {
  if (sec === null) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

export function SearchView({ onOpen }: { onOpen: (hit: SearchHit) => void }) {
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [data, setData] = useState<SearchResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => input.current?.focus(), []);

  useEffect(() => {
    if (!q.trim()) {
      setData(null);
      setError(null);
      setBusy(false);
      return;
    }
    const ctl = new AbortController();
    setBusy(true);
    const t = setTimeout(() => {
      runSearch({ q: q.trim(), from, to, kind }, ctl.signal)
        .then((d) => {
          setData(d);
          setError(null);
        })
        .catch((e: Error) => {
          if (e.name !== "AbortError") setError(e.message);
        })
        .finally(() => !ctl.signal.aborted && setBusy(false));
    }, 300);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q, from, to, kind]);

  const results = data?.results ?? [];

  return (
    <>
      <section className="tile search-form">
        <h2>Search meetings</h2>
        <form className="search-fields" role="search" onSubmit={(e) => e.preventDefault()}>
          <input
            ref={input}
            className="input search-q"
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder='Words, "an exact phrase", or -exclude'
            aria-label="Search text"
            spellCheck={false}
            autoComplete="off"
          />
          <label>
            <span>From</span>
            <input className="input" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            <span>To</span>
            <input className="input" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
          </label>
          <div className="seg" role="group" aria-label="Search in">
            {KINDS.map((k) => (
              <button type="button" key={k.id} className={kind === k.id ? "on" : ""} onClick={() => setKind(k.id)} aria-pressed={kind === k.id}>
                {k.label}
              </button>
            ))}
          </div>
        </form>
        <p className="muted small" aria-live="polite">
          {error
            ? ""
            : busy
              ? "Searching…"
              : data && q.trim()
                ? `${results.length} meeting${results.length === 1 ? "" : "s"} · ${data.took_ms} ms`
                : "Searches every finished transcript and the notes of every meeting."}
        </p>
      </section>

      {error ? (
        <section className="tile">
          <p className="err">{error}</p>
        </section>
      ) : !q.trim() ? (
        <div className="empty">
          <p>Type to search what was said and what the notes recorded.</p>
        </div>
      ) : data && !busy && results.length === 0 ? (
        <div className="empty">
          <p>No meeting matches “{q.trim()}”{from || to ? " with these filters" : ""}.</p>
        </div>
      ) : (
        <section className="tile search-results">
          <ul>
            {results.map((r) => (
              <li key={`${r.meeting.platform}/${r.meeting.native_meeting_id}/${r.meeting.id}`}>
                <button className="row search-hit" onClick={() => onOpen(r)}>
                  <span className="row-main">
                    <span className="row-title">
                      {r.title || `${PLATFORM_LABEL[r.meeting.platform] ?? r.meeting.platform} · ${r.meeting.native_meeting_id}`}
                    </span>
                    <span className="row-sub">
                      {r.start_time
                        ? new Date(r.start_time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })
                        : "Date unknown"}
                      {r.transcript_hits ? ` · ${r.transcript_hits} transcript match${r.transcript_hits === 1 ? "" : "es"}` : ""}
                    </span>
                    {r.notes.map((n) => (
                      <span className="snip" key={n.section}>
                        <span className="chip acc">{SECTION_LABEL[n.section]}</span>
                        <span className="snip-text">
                          <Snippet parts={n.snippet} />
                        </span>
                      </span>
                    ))}
                    {r.transcript.map((t) => (
                      <span className="snip" key={t.seg_index}>
                        <span className="snip-meta mono">{clock(t.offset_s)}</span>
                        <span className="snip-text">
                          <b>{t.speaker || "Unknown"}</b> <Snippet parts={t.snippet} />
                        </span>
                      </span>
                    ))}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
