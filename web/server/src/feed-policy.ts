/**
 * Scheduling decisions for a TranscriptFeed (index.ts), kept pure so they can be tested without a
 * server. The feed polls Vexa for the whole transcript of a meeting; how often depends on who is
 * looking and where the meeting is in its life:
 *
 *   - a browser tab is watching a live call: every `pollMs` (words appear as they are spoken);
 *   - nobody is watching but the watcher pinned the feed: every `idlePollMs`, which is all rolling
 *     notes (minutes apart) and terminal detection need, and a 2-hour transcript is ~500 KB a fetch;
 *   - the call is over but the final notes pass is still running: every `terminalPollMs`;
 *   - the call is over and its final notes and end hooks are done: not at all. The transcript no
 *     longer changes; title changes and regenerated notes are pushed by the feed itself, and a tab
 *     that connects later gets its snapshot from memory.
 */

export interface FeedPolicy {
  pollMs: number;
  idlePollMs: number;
  terminalPollMs: number;
  /** Consecutive failures after which a feed drops to the idle cadence. */
  maxFailures: number;
  /** Continuous failure for this long stops and releases the feed. */
  failStopMs: number;
}

export function policyFromEnv(env: NodeJS.ProcessEnv = process.env): FeedPolicy {
  const pollMs = Number(env.TRANSCRIPT_POLL_MS ?? 2000);
  return {
    pollMs,
    idlePollMs: Number(env.TRANSCRIPT_IDLE_POLL_MS ?? 10_000),
    terminalPollMs: pollMs * 10,
    maxFailures: Number(env.TRANSCRIPT_MAX_FAILURES ?? 30),
    failStopMs: Number(env.TRANSCRIPT_FAIL_STOP_MS ?? 600_000),
  };
}

export interface FeedState {
  clients: number;
  pinned: boolean;
  /** The meeting's last known status is terminal. */
  terminal: boolean;
  /** Notes need nothing more: notes are off, or the final pass is done and none is in flight. */
  settled: boolean;
  /** Vexa answered 404: the meeting is gone (purged), nothing more will come. */
  gone: boolean;
  /** Consecutive failed polls (other than 404) and when the run of failures began. */
  failures: number;
  failingSince: number | null;
  now: number;
}

/** Where a feed stands on errors. Broadcast to tabs only when this changes, not on every poll. */
export type FailPhase = "ok" | "failing" | "backoff" | "stopped";

export function failPhase(s: FeedState, p: FeedPolicy): FailPhase {
  if (s.failures === 0) return "ok";
  if (s.failingSince !== null && s.now - s.failingSince >= p.failStopMs) return "stopped";
  if (s.failures >= p.maxFailures) return "backoff";
  return "failing";
}

/** The interval to poll at, or null to stop polling. */
export function nextPollMs(s: FeedState, p: FeedPolicy): number | null {
  if (s.gone) return null;
  const phase = failPhase(s, p);
  if (phase === "stopped") return null;
  if (s.terminal) return s.settled ? null : p.terminalPollMs;
  if (phase === "backoff") return p.idlePollMs;
  return s.clients > 0 ? p.pollMs : p.idlePollMs;
}

/**
 * Whether the feed can be dropped from the feeds map. A gone or failed-out feed is released even
 * with tabs attached: they have had the error, and a tab that reconnects starts a fresh feed (which
 * retries). Otherwise: no tab, not held by the watcher (or the call is over), notes settled.
 */
export function canRelease(s: FeedState, p: FeedPolicy): boolean {
  if (s.gone || failPhase(s, p) === "stopped") return true;
  return s.clients === 0 && (!s.pinned || s.terminal) && (!s.terminal || s.settled);
}
