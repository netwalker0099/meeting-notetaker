/**
 * One-time import of the JSON stores into Postgres (storage.ts runs it on the first start with
 * DATABASE_URL set; tools/json-import.ts runs it again on demand).
 *
 * Idempotent: every insert is ON CONFLICT DO NOTHING (documents by meeting key, Claude calls by a
 * dedupe key built from time, model, kind and token counts), so a second run inserts nothing and
 * never overwrites what the server has written to Postgres since.
 *
 * Cost history: costs.json could not tell the calls of a recurring meeting apart before calls were
 * keyed by Vexa id, so the legacy key migration put every earlier call of a series onto its newest
 * call. Here a Claude call made before the call it is charged to had started (so it cannot belong to
 * it) is checked against the meeting windows Vexa reports for that series (start to end, plus a
 * grace period for the final pass that runs after the end): if it falls inside exactly one other
 * call's window it is re-attributed to that call, and the row's `note` says so. Calls that cannot be placed stay where
 * they were and are reported in the log.
 */
import type { FastifyBaseLogger } from "fastify";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { db } from "./db.js";
import { refKey, type MeetingRef } from "./ref.js";
import { callDedupeKey, localDay, notesText } from "./storage.js";
import { costOf } from "./spend.js";
import type { CostEntry, Meeting, MeetingCost, Notes } from "./types.js";

type Log = Pick<FastifyBaseLogger, "info" | "warn" | "error">;

const cwd = process.cwd();
const NOTES_DIR = resolve(cwd, process.env.NOTES_DIR ?? "data/notes");
const META_FILE = resolve(NOTES_DIR, "../meta.json");
const COSTS_FILE = resolve(NOTES_DIR, "../costs.json");
const SPEND_FILE = resolve(NOTES_DIR, "../spend.json");
const RESOURCE_DIR = resolve(cwd, process.env.RESOURCE_DIR ?? "data/resources");

/** Grace after a call's end during which a Claude call still belongs to it (the final pass runs after the end). */
const FINAL_GRACE_MS = 3 * 60 * 60_000;

const SLUG = /^([a-z_]+?)__(.+)__(\d+)(\.decisions)?\.json$/;

function readJson<T>(path: string): T | null {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
  } catch {
    return null;
  }
}

function parseKey(key: string): MeetingRef | null {
  const p = key.split("/");
  if (p.length !== 3 || !/^\d+$/.test(p[2])) return null;
  return { platform: p[0], native_meeting_id: p[1], id: Number(p[2]) };
}

function slugFiles(dir: string): { ref: MeetingRef; decisions: boolean; path: string }[] {
  if (!existsSync(dir)) return [];
  const out: { ref: MeetingRef; decisions: boolean; path: string }[] = [];
  for (const f of readdirSync(dir)) {
    const m = SLUG.exec(f);
    if (!m) continue;
    out.push({ ref: { platform: m[1], native_meeting_id: m[2], id: Number(m[3]) }, decisions: Boolean(m[4]), path: resolve(dir, f) });
  }
  return out;
}

export interface ImportReport {
  meetings: number;
  notes: number;
  claude_calls: number;
  resources: number;
  /** Rows found in the files, whether or not they were new. */
  found: Record<string, number>;
  reattributed: { at: string; from: string; to: string }[];
  unsplit: { at: string; meeting: string; reason: string }[];
  spend_check: { date: string; spend_json_usd: number; ledger_usd: number; spend_json_calls: number; ledger_calls: number } | null;
}

/**
 * Decide which call of a series a Claude call belongs to. Returns the target ref, or a reason why
 * it could not be decided (the call then stays on `ref`).
 */
function attribute(ref: MeetingRef, at: string, series: Meeting[]): { to: MeetingRef } | { reason: string } | null {
  if (series.length < 2) return null; // not a recurring meeting: nothing to split
  const t = Date.parse(at);
  const own = series.find((m) => m.id === ref.id);
  if (!own?.start_time) return { reason: "Vexa has no start time for the call it is charged to" };
  // A call made after its meeting started is trusted (a later manual regenerate included). Only a
  // call made before the meeting it is charged to began can have been lumped onto it.
  if (t >= Date.parse(own.start_time) - 5 * 60_000) return null;
  const windowOf = (m: Meeting) => {
    if (!m.start_time) return null;
    const start = Date.parse(m.start_time);
    const end = m.end_time ? Date.parse(m.end_time) : start + 4 * 60 * 60_000;
    return { start: start - 5 * 60_000, end: end + FINAL_GRACE_MS };
  };
  const hits = series.filter((m) => m.id !== ref.id).filter((m) => {
    const w = windowOf(m);
    return w && t >= w.start && t <= w.end;
  });
  if (hits.length === 1) return { to: { platform: ref.platform, native_meeting_id: ref.native_meeting_id, id: hits[0].id } };
  if (hits.length > 1) return { reason: `inside the windows of several calls (${hits.map((h) => h.id).join(", ")})` };
  if (series.some((m) => m.id !== ref.id && !m.start_time)) return { reason: "made before this call started, and an earlier call of the series has no start time in Vexa" };
  return { reason: "made before this call started, but outside every other call window of the series" };
}

export async function importJsonData(opts: { meetings: Meeting[]; log: Log }): Promise<ImportReport> {
  const { log } = opts;
  const q = db();
  const report: ImportReport = { meetings: 0, notes: 0, claude_calls: 0, resources: 0, found: {}, reattributed: [], unsplit: [], spend_check: null };
  const vexaById = new Map(opts.meetings.map((m) => [`${m.platform}/${m.native_meeting_id}/${m.id}`, m]));
  const seriesOf = (r: MeetingRef) => opts.meetings.filter((m) => m.platform === r.platform && m.native_meeting_id === r.native_meeting_id);

  const ensured = new Set<string>();
  async function ensureMeeting(r: MeetingRef) {
    const key = refKey(r);
    if (ensured.has(key)) return;
    ensured.add(key);
    const v = vexaById.get(key);
    const res = await q.query(
      `INSERT INTO meetings (platform, native_meeting_id, vexa_id, status, start_time, end_time) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING`,
      [r.platform, r.native_meeting_id, r.id, v?.status ?? null, v?.start_time ?? null, v?.end_time ?? null],
    );
    report.meetings += res.rowCount ?? 0;
  }

  // Every call Vexa knows gets a meetings row (status and times), even without local data.
  for (const m of opts.meetings) await ensureMeeting(m);

  // meta.json -> meetings.meta (+ title / sent_by columns)
  const meta = readJson<Record<string, Record<string, unknown>>>(META_FILE) ?? {};
  report.found.meta = Object.keys(meta).length;
  for (const [key, doc] of Object.entries(meta)) {
    const r = parseKey(key);
    if (!r) {
      log.warn({ key }, "import: meta entry without a Vexa id skipped");
      continue;
    }
    await ensureMeeting(r);
    const asJson = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
    await q.query(
      `UPDATE meetings SET meta = $4, title = $5, sent_by = $6::jsonb, updated_at = now()
        WHERE platform = $1 AND native_meeting_id = $2 AND vexa_id = $3 AND meta = '{}'::jsonb`,
      [r.platform, r.native_meeting_id, r.id, JSON.stringify(doc), typeof doc.title === "string" ? doc.title : null, asJson(doc.sent_by)],
    );
  }

  // notes/<slug>.json -> notes
  const noteFiles = slugFiles(NOTES_DIR).filter((f) => !f.decisions);
  report.found.notes = noteFiles.length;
  const notesByKey = new Map<string, Notes>();
  for (const f of noteFiles) {
    const n = readJson<Notes>(f.path);
    if (n) notesByKey.set(refKey(f.ref), n);
  }

  // costs.json -> claude_calls (exact cost recomputed from the token counts; costs.json rounds to 4 places)
  const costs = readJson<Record<string, MeetingCost>>(COSTS_FILE) ?? {};
  const allCalls: { ref: MeetingRef; e: CostEntry; note: string | null; usd: number }[] = [];
  for (const [key, mc] of Object.entries(costs)) {
    const r = parseKey(key);
    if (!r) {
      log.warn({ key, calls: mc.calls?.length ?? 0 }, "import: cost entry without a Vexa id skipped");
      continue;
    }
    for (const e of mc.calls ?? []) {
      let target = r;
      let note: string | null = null;
      const a = attribute(r, e.at, seriesOf(r));
      if (a && "to" in a) {
        target = a.to;
        note = `re-attributed on import from vexa id ${r.id} to ${a.to.id}: call time is inside that call's window`;
        report.reattributed.push({ at: e.at, from: refKey(r), to: refKey(a.to) });
      } else if (a && "reason" in a) {
        report.unsplit.push({ at: e.at, meeting: refKey(r), reason: a.reason });
      }
      const usd = costOf(e.model, {
        input_tokens: e.input_tokens,
        output_tokens: e.output_tokens,
        cache_read_input_tokens: e.cache_read_tokens,
        cache_creation_input_tokens: e.cache_write_tokens,
      });
      allCalls.push({ ref: target, e, note, usd });
    }
  }
  report.found.claude_calls = allCalls.length;
  for (const c of allCalls) {
    await ensureMeeting(c.ref);
    const row = { at: c.e.at, model: c.e.model, purpose: c.e.kind, input_tokens: c.e.input_tokens, output_tokens: c.e.output_tokens, cache_read_tokens: c.e.cache_read_tokens, cache_write_tokens: c.e.cache_write_tokens };
    const res = await q.query(
      `INSERT INTO claude_calls (at, platform, native_meeting_id, vexa_id, purpose, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, cost_usd, dedupe_key, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (dedupe_key) DO NOTHING`,
      [c.e.at, c.ref.platform, c.ref.native_meeting_id, c.ref.id, c.e.kind, c.e.model, c.e.input_tokens, c.e.output_tokens,
        c.e.cache_read_tokens, c.e.cache_write_tokens, c.usd, callDedupeKey(row), c.note],
    );
    report.claude_calls += res.rowCount ?? 0;
  }

  // spend.json holds one day's total. Every call it counted should be in costs.json; if it counted
  // more (a call charged to the day but to no meeting), keep the difference as one unattributed row
  // so that day's total, and so the cap, stay what they were.
  const spend = readJson<{ date: string; usd: number; calls: number }>(SPEND_FILE);
  if (spend) {
    const day = allCalls.filter((c) => localDay(c.e.at) === spend.date);
    const ledgerUsd = day.reduce((n, c) => n + c.usd, 0);
    const missingUsd = spend.usd - ledgerUsd;
    const missingCalls = spend.calls - day.length;
    if (missingCalls > 0 && missingUsd > 0.000001) {
      const res = await q.query(
        `INSERT INTO claude_calls (at, purpose, model, cost_usd, dedupe_key, note)
         VALUES ($1, 'unattributed', 'unknown', $2, $3, $4) ON CONFLICT (dedupe_key) DO NOTHING`,
        [`${spend.date}T12:00:00`, missingUsd, `spend.json|${spend.date}`, `${missingCalls} call(s) in spend.json for ${spend.date} with no meeting in costs.json`],
      );
      report.claude_calls += res.rowCount ?? 0;
      log.warn({ date: spend.date, calls: missingCalls, usd: missingUsd }, "import: spend.json counted calls that costs.json does not attribute; kept as one unattributed ledger row");
    }
    report.spend_check = { date: spend.date, spend_json_usd: spend.usd, ledger_usd: ledgerUsd, spend_json_calls: spend.calls, ledger_calls: day.length };
  }

  // Notes after the calls, so cost_usd can name the call that produced each version.
  for (const [key, n] of notesByKey) {
    const r = parseKey(key)!;
    await ensureMeeting(r);
    const call = allCalls
      .filter((c) => refKey(c.ref) === key && c.e.kind === n.kind && c.e.model === n.model && Date.parse(c.e.at) <= Date.parse(n.generated_at) + 1000)
      .sort((a, b) => b.e.at.localeCompare(a.e.at))[0];
    const res = await q.query(
      `INSERT INTO notes (platform, native_meeting_id, vexa_id, kind, body, text, generated_at, model, cost_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
      [r.platform, r.native_meeting_id, r.id, n.kind, JSON.stringify(n), notesText(n), n.generated_at ?? null, n.model ?? null, call?.usd ?? null],
    );
    report.notes += res.rowCount ?? 0;
  }

  // resources/<slug>.json
  const resFiles = slugFiles(RESOURCE_DIR);
  report.found.resources = resFiles.length;
  for (const f of resFiles) {
    const body = readJson<{ started_at?: string; ended_at?: string | null }>(f.path);
    if (body === null) continue;
    await ensureMeeting(f.ref);
    const res = await q.query(
      `INSERT INTO resources (platform, native_meeting_id, vexa_id, body, started_at, ended_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
      [f.ref.platform, f.ref.native_meeting_id, f.ref.id, JSON.stringify(body), body.started_at ?? null, body.ended_at ?? null],
    );
    report.resources += res.rowCount ?? 0;
  }

  const inserted = { meetings: report.meetings, notes: report.notes, claude_calls: report.claude_calls, resources: report.resources };
  log.info({ inserted, found: report.found }, "import: JSON files imported into postgres");
  if (report.reattributed.length) {
    const moved: Record<string, number> = {};
    for (const r of report.reattributed) moved[`${r.from} -> ${r.to}`] = (moved[`${r.from} -> ${r.to}`] ?? 0) + 1;
    log.info({ moved }, "import: cost history split by meeting window");
  }
  if (report.unsplit.length) log.warn({ unsplit: report.unsplit }, "import: some calls of a recurring meeting could not be placed by time and stay where they were");
  if (!opts.meetings.length) log.warn("import: Vexa's meeting list was not available, so the cost history could not be split by meeting window; calls stay on the meeting costs.json charged them to");
  if (report.spend_check) log.info({ spend_check: report.spend_check }, "import: spend.json day total vs imported ledger");
  return report;
}

export interface LateImportReport {
  inserted: { calendar_occurrences: number; hook_deliveries: number };
  found: { calendar_occurrences: number; hook_deliveries: number };
  skipped: string[];
}

/**
 * Import the stores added after the first schema: calendar occurrences and hook deliveries. Runs
 * on every start (storage.ts), so a server that imported the original stores before these existed
 * still picks them up: calendar.json and hooks.json are imported only while their table is empty
 * (once the table has rows, Postgres is the store and the file is history). Re-running inserts nothing.
 */
export async function importLateStores(opts: { log: Log }): Promise<LateImportReport> {
  const { log } = opts;
  const q = db();
  const { DEFAULT_CALENDAR_FILE } = await import("./calendar-store.js");
  const { insertHookDelivery, upsertOccurrence } = await import("./storage.js");
  const hooksFile = resolve(NOTES_DIR, "../hooks.json");
  const report: LateImportReport = { inserted: { calendar_occurrences: 0, hook_deliveries: 0 }, found: { calendar_occurrences: 0, hook_deliveries: 0 }, skipped: [] };
  const empty = async (table: string) => (await q.query(`SELECT 1 FROM ${table} LIMIT 1`)).rowCount === 0;

  const cal = readJson<Record<string, import("./calendar-store.js").Occurrence>>(DEFAULT_CALENDAR_FILE);
  if (cal) {
    const list = Object.values(cal).filter((o) => o && typeof o.id === "string");
    report.found.calendar_occurrences = list.length;
    if (await empty("calendar_occurrences")) {
      for (const o of list) report.inserted.calendar_occurrences += await upsertOccurrence(q, o);
    } else if (list.length) report.skipped.push("calendar.json (table already has rows)");
  }

  const hooks = readJson<{ entries?: import("./hooks-store.js").DeliveryEntry[] }>(hooksFile);
  if (hooks?.entries) {
    const list = hooks.entries.filter((e) => e?.meeting && typeof e.step === "string");
    report.found.hook_deliveries = list.length;
    if (await empty("hook_deliveries")) {
      for (const e of list) report.inserted.hook_deliveries += await insertHookDelivery(q, e);
    } else if (list.length) report.skipped.push("hooks.json (table already has rows)");
  }

  log.info({ inserted: report.inserted, found: report.found, skipped: report.skipped }, "import: calendar and hooks files");
  return report;
}
