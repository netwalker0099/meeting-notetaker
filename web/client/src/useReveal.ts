import { useEffect, useRef, useState } from "react";
import type { Segment } from "./api";

/** Vexa transcribes in ~10 s chunks; the words of one chunk are paced onto the screen over this long. */
export const CHUNK_MS = 10_000;
/** A one-word chunk should not take 10 s to show: never reveal slower than this (words per ms). */
const MIN_RATE = 1 / 800;

export function splitWords(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

interface Track {
  shown: number; // words revealed so far (fractional while animating)
  total: number;
  paced: boolean; // went through the queue at least once: keep rendering word spans
}

export interface Reveal {
  /** Words to show for a paced segment; absent means show the whole segment as plain text. */
  shown: Map<string, number>;
  /** Changes whenever a word boundary is crossed, so dependants (auto-follow scroll) can react. */
  tick: number;
}

/**
 * Paces live transcript text so a chunk's words flow in over the full chunk interval instead of
 * landing as a block. New words (from every segment of a poll, in order) join one queue; the queue
 * drains linearly at a rate recomputed on each arrival so the current backlog takes CHUNK_MS. If the
 * next batch arrives early the rate steps up and the flow continues without a cliff. Segments that
 * came with the first snapshot (history), or any segment while `animate` is off, show at once.
 *
 * Bookkeeping runs during render (idempotently) so a new segment is never painted in full before
 * its first frame; the effect only starts the frame loop.
 */
export function useReveal(segments: Segment[], animate: boolean): Reveal {
  const tracks = useRef(new Map<string, Track>());
  const order = useRef<string[]>([]);
  const rate = useRef(MIN_RATE);
  const lastTick = useRef(0);
  const raf = useRef<number | null>(null);
  const kick = useRef(false);
  const [tick, setTick] = useState(0);

  // Register new segments and text changes (safe to repeat: it converges to the same state).
  const live = new Set<string>();
  order.current = segments.map((s) => s.segment_id);
  for (const s of segments) {
    live.add(s.segment_id);
    const total = splitWords(s.text).length;
    const instant = !animate || s.arrived === "snapshot";
    const t = tracks.current.get(s.segment_id);
    if (!t) {
      tracks.current.set(s.segment_id, { shown: instant ? total : 0, total, paced: !instant });
      if (!instant && total > 0) kick.current = true;
    } else if (t.total !== total) {
      t.total = total;
      if (instant) t.shown = total;
      else if (t.shown > total) t.shown = total;
      else if (t.shown < total) kick.current = true;
    }
  }
  for (const id of [...tracks.current.keys()]) if (!live.has(id)) tracks.current.delete(id);

  useEffect(() => {
    if (!kick.current) return;
    kick.current = false;
    let backlog = 0;
    for (const t of tracks.current.values()) backlog += t.total - t.shown;
    rate.current = Math.max(MIN_RATE, backlog / CHUNK_MS);
    if (raf.current === null) {
      lastTick.current = performance.now();
      raf.current = requestAnimationFrame(step);
    }

    function step(now: number) {
      let budget = (now - lastTick.current) * rate.current;
      lastTick.current = now;
      let crossed = false;
      let pending = false;
      for (const id of order.current) {
        const t = tracks.current.get(id);
        if (!t || t.shown >= t.total) continue;
        if (budget > 0) {
          const before = Math.floor(t.shown);
          const give = Math.min(budget, t.total - t.shown);
          t.shown += give;
          budget -= give;
          if (Math.floor(t.shown) !== before || t.shown >= t.total) crossed = true;
        }
        if (t.shown < t.total) pending = true;
      }
      if (crossed) setTick((n) => n + 1);
      raf.current = pending ? requestAnimationFrame(step) : null;
    }
  });

  useEffect(
    () => () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current);
      raf.current = null;
    },
    [],
  );

  const shown = new Map<string, number>();
  for (const [id, t] of tracks.current) if (t.paced) shown.set(id, Math.floor(t.shown));
  return { shown, tick };
}
