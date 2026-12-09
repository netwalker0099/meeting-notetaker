import { useEffect, useRef, useState } from "react";
import { transcriptSocket, UNAUTHORIZED_EVENT, type Meeting, type MeetingCost, type MeetingRef, type Notes, type Segment, type WsMessage } from "./api";

export interface TranscriptState {
  meeting: Meeting | null;
  segments: Segment[];
  notes: Notes | null;
  cost: MeetingCost | null;
  connected: boolean;
  error: string | null;
}

const EMPTY: TranscriptState = { meeting: null, segments: [], notes: null, cost: null, connected: false, error: null };

/** Subscribes to the server's feed: transcript segments upserted by id, plus notes and cost as they are produced. */
export function useTranscript(
  ref: MeetingRef | null,
): TranscriptState & { setNotes: (n: Notes) => void; setCost: (c: MeetingCost | null) => void } {
  const [state, setState] = useState<TranscriptState>(EMPTY);
  const byId = useRef(new Map<string, Segment>());

  useEffect(() => {
    byId.current = new Map();
    setState(EMPTY);
    if (!ref) return;

    let ws: WebSocket | null = null;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | null = null;

    const sorted = () =>
      [...byId.current.values()].sort((a, b) => (a.absolute_start_time ?? "").localeCompare(b.absolute_start_time ?? "") || a.start - b.start);

    const connect = () => {
      ws = transcriptSocket(ref);
      ws.onopen = () => setState((s) => ({ ...s, connected: true, error: null }));
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data) as WsMessage;
        if (msg.type === "error") return setState((s) => ({ ...s, error: msg.message }));
        if (msg.type === "notes") return setState((s) => ({ ...s, notes: msg.notes, cost: msg.cost ?? s.cost }));
        if (msg.type === "snapshot") byId.current = new Map();
        const incoming = msg.type === "snapshot" ? msg.segments : msg.upserts;
        for (const seg of incoming) {
          const arrived = msg.type === "snapshot" ? "snapshot" : (byId.current.get(seg.segment_id)?.arrived ?? "live");
          byId.current.set(seg.segment_id, { ...seg, arrived });
        }
        setState((s) => ({
          meeting: msg.meeting,
          segments: sorted(),
          notes: msg.type === "snapshot" ? msg.notes : s.notes,
          cost: msg.type === "snapshot" ? msg.cost : s.cost,
          connected: true,
          error: null,
        }));
      };
      ws.onclose = () => {
        setState((s) => ({ ...s, connected: false }));
        // A refused upgrade (expired session) only shows as a close; let the sign-in gate check.
        if (!closed) window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT, { detail: "ws" }));
        if (!closed) retry = setTimeout(connect, 2000);
      };
    };
    connect();

    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      ws?.close();
    };
  }, [ref?.platform, ref?.native_meeting_id, ref?.id]);

  return {
    ...state,
    setNotes: (notes) => setState((s) => ({ ...s, notes })),
    setCost: (cost) => setState((s) => ({ ...s, cost })),
  };
}
