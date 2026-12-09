import { test } from "node:test";
import assert from "node:assert/strict";
import { canRelease, failPhase, nextPollMs, policyFromEnv, type FeedState } from "./feed-policy.js";

const P = policyFromEnv({});
const NOW = 1_000_000_000;
function st(over: Partial<FeedState> = {}): FeedState {
  return { clients: 0, pinned: false, terminal: false, settled: true, gone: false, failures: 0, failingSince: null, now: NOW, ...over };
}

test("defaults and env overrides", () => {
  assert.deepEqual(P, { pollMs: 2000, idlePollMs: 10_000, terminalPollMs: 20_000, maxFailures: 30, failStopMs: 600_000 });
  const q = policyFromEnv({ TRANSCRIPT_POLL_MS: "1000", TRANSCRIPT_IDLE_POLL_MS: "5000", TRANSCRIPT_MAX_FAILURES: "3", TRANSCRIPT_FAIL_STOP_MS: "60000" });
  assert.deepEqual(q, { pollMs: 1000, idlePollMs: 5000, terminalPollMs: 10_000, maxFailures: 3, failStopMs: 60_000 });
});

test("live: fast with a tab, idle cadence when only pinned", () => {
  assert.equal(nextPollMs(st({ clients: 1 }), P), 2000);
  assert.equal(nextPollMs(st({ clients: 2, pinned: true }), P), 2000);
  assert.equal(nextPollMs(st({ pinned: true }), P), 10_000);
});

test("terminal: slow while final notes run, stop once settled even with tabs open", () => {
  assert.equal(nextPollMs(st({ clients: 1, terminal: true, settled: false }), P), 20_000);
  assert.equal(nextPollMs(st({ pinned: true, terminal: true, settled: false }), P), 20_000);
  assert.equal(nextPollMs(st({ clients: 3, terminal: true, settled: true }), P), null);
});

test("404: stop polling and release, tabs or not", () => {
  assert.equal(nextPollMs(st({ clients: 1, pinned: true, gone: true }), P), null);
  assert.equal(canRelease(st({ clients: 1, pinned: true, gone: true }), P), true);
});

test("failures: back off after maxFailures, stop after failStopMs", () => {
  assert.equal(failPhase(st(), P), "ok");
  const failing = st({ clients: 1, failures: 1, failingSince: NOW });
  assert.equal(failPhase(failing, P), "failing");
  assert.equal(nextPollMs(failing, P), 2000);
  const backoff = st({ clients: 1, failures: 30, failingSince: NOW - 60_000 });
  assert.equal(failPhase(backoff, P), "backoff");
  assert.equal(nextPollMs(backoff, P), 10_000);
  assert.equal(canRelease(backoff, P), false);
  const stopped = st({ clients: 1, pinned: true, failures: 60, failingSince: NOW - 600_000 });
  assert.equal(failPhase(stopped, P), "stopped");
  assert.equal(nextPollMs(stopped, P), null);
  assert.equal(canRelease(stopped, P), true);
  // Time decides the stop even below maxFailures (slow cadence: few ticks in 10 minutes).
  assert.equal(failPhase(st({ failures: 5, failingSince: NOW - 600_000 }), P), "stopped");
});

test("release: same rule as before for healthy feeds", () => {
  assert.equal(canRelease(st({ clients: 1 }), P), false); // a tab is watching
  assert.equal(canRelease(st({ pinned: true }), P), false); // live and pinned
  assert.equal(canRelease(st(), P), true); // nobody needs it
  assert.equal(canRelease(st({ pinned: true, terminal: true, settled: false }), P), false); // final notes in flight
  assert.equal(canRelease(st({ pinned: true, terminal: true, settled: true }), P), true);
  // A finished call that stopped polling with a tab open is released when that tab leaves.
  const done = st({ clients: 1, terminal: true, settled: true });
  assert.equal(nextPollMs(done, P), null);
  assert.equal(canRelease(done, P), false);
  assert.equal(canRelease({ ...done, clients: 0 }, P), true);
});
