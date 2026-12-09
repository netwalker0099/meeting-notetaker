import { costOf } from "./spend.js";
import { refKey } from "./ref.js";
import type { Meeting, MeetingCost } from "./types.js";

/**
 * Expected Claude cost per meeting length, derived from the engine's actual call pattern and
 * the price table, and calibrated against the first measured final passes:
 *  - the fixed prompt (system text plus the structured-output schema) was 1,436 cached tokens
 *    plus about 650 uncached tokens of instructions and framing;
 *  - a five-minute conversation produced about 500 transcript tokens and 785 output tokens.
 */

const ROLLING_MODEL = process.env.NOTES_ROLLING_MODEL ?? "claude-haiku-5-5";
const FINAL_MODEL = process.env.NOTES_FINAL_MODEL ?? "claude-opus-5-5";
const ROLLING_EVERY_MIN = Number(process.env.NOTES_ROLLING_MINUTES ?? 3);

export const ASSUMPTIONS = {
  transcript_tokens_per_minute: 170, // about 130 spoken words a minute including pauses, 1.3 tokens a word
  fixed_prompt_cached_tokens: 1436, // system prompt + output schema, served from cache after the first call
  fixed_prompt_uncached_tokens: 650, // per-call framing and instructions
  final_output_tokens: (minutes: number) => Math.min(2500, Math.round(600 + 25 * minutes)),
  rolling_output_tokens: 300,
  rolling_items_tokens: 200, // the previous action-item list echoed back in
};

export interface CostEstimate {
  minutes: number;
  rolling_calls: number;
  rolling_usd: number;
  final_usd: number;
  total_usd: number;
  tokens_in: number;
  tokens_out: number;
}

export function estimateMeeting(minutes: number): CostEstimate {
  const a = ASSUMPTIONS;
  const transcript = a.transcript_tokens_per_minute * minutes;

  // Final pass: whole transcript uncached, fixed prompt from cache.
  const finalUsage = {
    input_tokens: a.fixed_prompt_uncached_tokens + transcript,
    output_tokens: a.final_output_tokens(minutes),
    cache_read_input_tokens: a.fixed_prompt_cached_tokens,
    cache_creation_input_tokens: 0,
  };
  const final_usd = costOf(FINAL_MODEL, finalUsage);

  // Rolling passes: one every ROLLING_EVERY_MIN while active. Call k sees the new window
  // uncached (and writes it to cache), every earlier window plus the fixed prompt from cache.
  const windowTokens = a.transcript_tokens_per_minute * ROLLING_EVERY_MIN;
  const calls = Math.max(0, Math.floor(minutes / ROLLING_EVERY_MIN));
  let rolling_usd = 0;
  let rollingIn = 0;
  let rollingOut = 0;
  for (let k = 1; k <= calls; k++) {
    const usage = {
      input_tokens: a.fixed_prompt_uncached_tokens + a.rolling_items_tokens,
      output_tokens: a.rolling_output_tokens,
      cache_read_input_tokens: a.fixed_prompt_cached_tokens + windowTokens * (k - 1),
      cache_creation_input_tokens: windowTokens,
    };
    rolling_usd += costOf(ROLLING_MODEL, usage);
    rollingIn += usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
    rollingOut += usage.output_tokens;
  }

  return {
    minutes,
    rolling_calls: calls,
    rolling_usd: round(rolling_usd),
    final_usd: round(final_usd),
    total_usd: round(rolling_usd + final_usd),
    tokens_in: rollingIn + finalUsage.input_tokens + finalUsage.cache_read_input_tokens,
    tokens_out: rollingOut + finalUsage.output_tokens,
  };
}

/** Dollars per minute actually observed, from meetings that have both a duration and charged calls. */
export function measuredPerMinute(meetings: Meeting[], costs: Record<string, MeetingCost>): { usd_per_minute: number; meetings: number; minutes: number } | null {
  let usd = 0;
  let minutes = 0;
  let n = 0;
  for (const m of meetings) {
    const c = costs[refKey(m)];
    if (!c || !m.start_time || !m.end_time) continue;
    const mins = (Date.parse(m.end_time) - Date.parse(m.start_time)) / 60000;
    if (mins < 1) continue;
    usd += c.usd;
    minutes += mins;
    n++;
  }
  if (!n) return null;
  return { usd_per_minute: round(usd / minutes), meetings: n, minutes: Math.round(minutes) };
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export const ESTIMATE_MODELS = { rolling: ROLLING_MODEL, final: FINAL_MODEL, rolling_every_minutes: ROLLING_EVERY_MIN };
