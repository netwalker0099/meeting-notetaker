import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { migrateLegacyKeys, refKey, type LegacyResolver, type MeetingRef } from "./ref.js";
import type { CostEntry, Meeting, MeetingCost } from "./types.js";
import { PG, calls } from "./storage.js";

/**
 * Daily spend ledger for the notes engine. Costs are computed locally from each response's
 * usage block and the published per-model prices, so the cap is enforced before a call is
 * made and never depends on a billing API. Resets at local midnight.
 *
 * This is a soft cap inside this server. Set a hard usage limit on the API key in the
 * Anthropic Console as well; that one cannot be bypassed by a bug here.
 */

const LEDGER = resolve(process.cwd(), process.env.NOTES_DIR ?? "data/notes", "../spend.json");
const COSTS = resolve(process.cwd(), process.env.NOTES_DIR ?? "data/notes", "../costs.json");
export const DAILY_CAP_USD = Number(process.env.NOTES_DAILY_BUDGET_USD ?? 5);

/** USD per million tokens. cache_write is the 5-minute ephemeral write price (1.25x input). */
const PRICES: Record<string, { input: number; output: number; cache_read: number; cache_write: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
};
const FALLBACK_PRICE = PRICES["claude-opus-5-5"]; // unknown model: assume the dear one

interface Ledger {
  date: string;
  usd: number;
  calls: number;
  by_model: Record<string, { usd: number; calls: number }>;
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function priceFor(model: string) {
  const key = Object.keys(PRICES).find((k) => model.startsWith(k));
  return key ? PRICES[key] : FALLBACK_PRICE;
}

export function costOf(model: string, u: Pick<Anthropic.Usage, "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens">): number {
  const p = priceFor(model);
  return (
    (u.input_tokens * p.input +
      u.output_tokens * p.output +
      (u.cache_read_input_tokens ?? 0) * p.cache_read +
      (u.cache_creation_input_tokens ?? 0) * p.cache_write) /
    1_000_000
  );
}

/** Rough pre-call estimate from prompt size, used only for the "would this exceed the cap" check. */
export function estimateCost(model: string, promptChars: number, expectedOutputTokens: number): number {
  const p = priceFor(model);
  return ((promptChars / 4) * p.input + expectedOutputTokens * p.output) / 1_000_000;
}

export class BudgetExceeded extends Error {
  constructor(public readonly spent: number, public readonly cap: number) {
    super(`Daily notes budget reached: $${spent.toFixed(2)} of $${cap.toFixed(2)} spent today`);
  }
}

class Spend {
  private ledger: Ledger;

  constructor() {
    this.ledger = this.read();
  }

  private read(): Ledger {
    try {
      if (existsSync(LEDGER)) {
        const l = JSON.parse(readFileSync(LEDGER, "utf8")) as Ledger;
        if (l.date === today()) return l;
      }
    } catch {
      /* start fresh */
    }
    return { date: today(), usd: 0, calls: 0, by_model: {} };
  }

  private rollover() {
    if (this.ledger.date !== today()) this.ledger = { date: today(), usd: 0, calls: 0, by_model: {} };
  }

  status() {
    if (PG) {
      // Postgres: the day is the sum of today's rows in the claude_calls ledger.
      const d = calls.day(today());
      return { date: today(), today_usd: round(d.usd), cap_usd: DAILY_CAP_USD, calls: d.calls, exhausted: d.usd >= DAILY_CAP_USD, by_model: d.by_model };
    }
    this.ledger = this.read(); // the file is the source of truth; pick up edits made outside this process
    this.rollover();
    return { date: this.ledger.date, today_usd: round(this.ledger.usd), cap_usd: DAILY_CAP_USD, calls: this.ledger.calls, exhausted: this.ledger.usd >= DAILY_CAP_USD, by_model: this.ledger.by_model };
  }

  /** Throws BudgetExceeded when today's spend plus the estimate would pass the cap. */
  assertAllowed(estimateUsd: number) {
    if (PG) {
      const spent = calls.day(today()).usd;
      if (spent + estimateUsd > DAILY_CAP_USD) throw new BudgetExceeded(spent, DAILY_CAP_USD);
      return;
    }
    this.rollover();
    if (this.ledger.usd + estimateUsd > DAILY_CAP_USD) throw new BudgetExceeded(this.ledger.usd, DAILY_CAP_USD);
  }

  /** Charge a call to the day ledger and to its meeting. */
  record(model: string, usage: Anthropic.Usage, meeting: MeetingRef, kind: CostEntry["kind"]): CostEntry {
    const usd = costOf(model, usage);
    if (PG) {
      // One ledger row per call, always attributed to the exact call (MeetingRef) it was made for.
      const at = new Date().toISOString();
      const row = {
        at,
        ref: { platform: meeting.platform, native_meeting_id: meeting.native_meeting_id, id: meeting.id },
        purpose: kind,
        model,
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_tokens: usage.cache_read_input_tokens ?? 0,
        cache_write_tokens: usage.cache_creation_input_tokens ?? 0,
        cost_usd: usd,
      };
      calls.add(row);
      const { ref: _r, purpose: _p, cost_usd: _c, ...rest } = row;
      return { ...rest, kind, usd: round(usd) };
    }
    this.rollover();
    this.ledger.usd += usd;
    this.ledger.calls += 1;
    const m = (this.ledger.by_model[model] ??= { usd: 0, calls: 0 });
    m.usd = round(m.usd + usd);
    m.calls += 1;
    mkdirSync(dirname(LEDGER), { recursive: true });
    writeFileSync(LEDGER, JSON.stringify(this.ledger, null, 1));
    const entry: CostEntry = {
      at: new Date().toISOString(),
      kind,
      model,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cache_read_tokens: usage.cache_read_input_tokens ?? 0,
      cache_write_tokens: usage.cache_creation_input_tokens ?? 0,
      usd: round(usd),
    };
    meetingCosts.add(meeting, entry);
    return entry;
  }
}

/** Per-meeting cost history, keyed like notes files. */
class MeetingCosts {
  private data: Record<string, MeetingCost>;

  constructor() {
    this.data = this.read();
  }

  private read(): Record<string, MeetingCost> {
    try {
      return existsSync(COSTS) ? (JSON.parse(readFileSync(COSTS, "utf8")) as Record<string, MeetingCost>) : {};
    } catch {
      return {};
    }
  }

  static key(m: MeetingRef): string {
    return refKey(m);
  }

  /** Move series-keyed entries (pre instance keys) onto the newest call of each series. */
  migrateLegacy(resolveId: LegacyResolver): string[] {
    // With Postgres this still tidies costs.json before the one-time import; the ledger itself is keyed by call.
    this.data = this.read();
    const moved = migrateLegacyKeys(this.data, resolveId);
    if (moved.length) {
      mkdirSync(dirname(COSTS), { recursive: true });
      writeFileSync(COSTS, JSON.stringify(this.data, null, 1));
    }
    return moved;
  }

  get(m: MeetingRef): MeetingCost | null {
    if (PG) return calls.get(m);
    this.data = this.read();
    return this.data[MeetingCosts.key(m)] ?? null;
  }

  /** Totals for every meeting, for list decoration and a future costs page. */
  all(): Record<string, MeetingCost> {
    if (PG) return calls.all();
    this.data = this.read();
    return this.data;
  }

  add(m: MeetingRef, e: CostEntry): MeetingCost {
    if (PG) {
      const { kind, usd, ...rest } = e;
      calls.add({ ...rest, ref: { platform: m.platform, native_meeting_id: m.native_meeting_id, id: m.id }, purpose: kind, cost_usd: usd });
      return calls.get(m)!;
    }
    this.data = this.read();
    const key = MeetingCosts.key(m);
    const c = (this.data[key] ??= { calls: [], input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, usd: 0 });
    c.calls.push(e);
    c.input_tokens += e.input_tokens;
    c.output_tokens += e.output_tokens;
    c.cache_read_tokens += e.cache_read_tokens;
    c.cache_write_tokens += e.cache_write_tokens;
    c.usd = round(c.usd + e.usd);
    mkdirSync(dirname(COSTS), { recursive: true });
    writeFileSync(COSTS, JSON.stringify(this.data, null, 1));
    return c;
  }
}

export const meetingCosts = new MeetingCosts();

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export const spend = new Spend();
