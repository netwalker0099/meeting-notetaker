/**
 * Postgres storage behind the existing synchronous stores.
 *
 * The stores (notes.ts, meta.ts, spend.ts, resources.ts) keep their exported names
 * and synchronous methods. With DATABASE_URL set they read and write through the mirror in this
 * module instead of their JSON files:
 *
 *  - `storageReady()` (awaited once before the server listens) applies migrations, imports the JSON
 *    files the first time, and loads every table the stores need into memory. The data is small
 *    (tens of meetings), so reads are served from memory and never wait on the database.
 *  - Every write updates memory first, so the caller sees it immediately, and queues the database
 *    write. Writes are ordered per key (one meeting's notes, one meeting's plan, the call ledger);
 *    a document key that is written again while its previous write is still queued only writes
 *    the newest version. A failed write is retried five times over about 100 s (0.5, 2, 8, 30, 60 s)
 *    and then logged and dropped; documents are written whole, so the next write of that key repairs the row, and the
 *    in-memory copy stays authoritative until the process exits.
 *  - `storageFlush()` waits for the queue to drain; it runs on SIGINT/SIGTERM before exit.
 *
 * With DATABASE_URL unset, `PG` is false, the stores never call in here, and the hooks below are
 * no-ops: the server runs on the JSON files exactly as before.
 */
import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";
import { PG_ENABLED, closeDb, db, migrate, tx } from "./db.js";
import { refKey, type MeetingRef } from "./ref.js";
import { TERMINAL_STATUSES, type CostEntry, type Meeting, type MeetingCost, type Notes, type Segment, type TranscriptDoc } from "./types.js";
import type { Occurrence } from "./calendar-store.js";
import type { DeliveryEntry } from "./hooks-store.js";

export const PG = PG_ENABLED;

type Log = Pick<FastifyBaseLogger, "info" | "warn" | "error">;
let log: Log = {
  info: ((o: unknown, m?: string) => console.log("[storage]", m ?? o, m ? o : "")) as Log["info"],
  warn: ((o: unknown, m?: string) => console.warn("[storage]", m ?? o, m ? o : "")) as Log["warn"],
  error: ((o: unknown, m?: string) => console.error("[storage]", m ?? o, m ? o : "")) as Log["error"],
};

const REF_COLS = "platform, native_meeting_id, vexa_id";
const refParams = (r: MeetingRef) => [r.platform, r.native_meeting_id, r.id];
const plainRef = (r: MeetingRef): MeetingRef => ({ platform: r.platform, native_meeting_id: r.native_meeting_id, id: r.id });

// ---------------------------------------------------------------------------------------------
// Ordered write-through queue

interface Job {
  label: string;
  run: () => Promise<void>;
  /** Called when the retries run out. */
  onGiveUp?: () => void;
}
const chains = new Map<string, Promise<void>>();
const waiting = new Map<string, Job>(); // coalesced document writes not yet started
let failedWrites = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runWithRetry(job: Job) {
  const delays = [500, 2000, 8000, 30_000, 60_000]; // about 100 s: rides out a database restart
  for (let attempt = 0; ; attempt++) {
    try {
      await job.run();
      return;
    } catch (err) {
      if (attempt >= delays.length) {
        failedWrites++;
        log.error({ err, write: job.label }, "postgres write failed after retries; the in-memory copy stays current, the next write of this record retries it");
        try {
          job.onGiveUp?.();
        } catch (e) {
          log.error({ err: e, write: job.label }, "fallback after a failed postgres write also failed");
        }
        return;
      }
      log.warn({ err: (err as Error).message, write: job.label, attempt: attempt + 1 }, "postgres write failed, retrying");
      await sleep(delays[attempt]);
    }
  }
}

/**
 * Queue a write. Jobs with the same key run in order. With `coalesce`, a job replaces one with the
 * same key that has not started yet (whole-document upserts, where only the newest matters).
 */
function enqueue(key: string, job: Job, coalesce: boolean) {
  if (coalesce) {
    if (waiting.has(key)) {
      waiting.set(key, job);
      return;
    }
    waiting.set(key, job);
  }
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.then(async () => {
    let j = job;
    if (coalesce) {
      j = waiting.get(key) ?? job;
      waiting.delete(key);
    }
    await runWithRetry(j);
  });
  chains.set(key, next);
  void next.finally(() => {
    if (chains.get(key) === next) chains.delete(key);
  });
}

/**
 * Queue a write for a store that keeps its own memory copy (users.ts): same ordering, coalescing
 * and retries as the stores in this module.
 */
export function queueWrite(key: string, label: string, run: () => Promise<void>, coalesce = true) {
  enqueue(key, { label, run }, coalesce);
}

/** Wait until every queued write has been attempted. */
export async function storageFlush(): Promise<void> {
  if (!PG) return;
  while (chains.size) await Promise.allSettled([...chains.values()]);
}

export function storageStatus() {
  return { backend: PG ? "postgres" : "json", queued: chains.size, failed_writes: failedWrites };
}

/** Insert the meeting row a document hangs off, if it is not there yet. */
async function ensureMeeting(c: pg.PoolClient | pg.Pool, r: MeetingRef) {
  await c.query(`INSERT INTO meetings (${REF_COLS}) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, refParams(r));
}

// ---------------------------------------------------------------------------------------------
// Whole-document tables keyed by meeting

class DocTable<T> {
  readonly docs = new Map<string, { ref: MeetingRef; doc: T }>();

  constructor(
    readonly table: string,
    private readonly write: (c: pg.PoolClient, ref: MeetingRef, doc: T) => Promise<void>,
  ) {}

  get(ref: MeetingRef): T | null {
    return this.docs.get(refKey(ref))?.doc ?? null;
  }

  all(): { ref: MeetingRef; doc: T }[] {
    return [...this.docs.values()];
  }

  set(ref: MeetingRef, doc: T) {
    const r = plainRef(ref);
    // Snapshot now: callers may keep mutating their object, and the queued write must be what was saved.
    const snapshot = structuredClone(doc);
    this.docs.set(refKey(r), { ref: r, doc: snapshot });
    enqueue(`${this.table}:${refKey(r)}`, {
      label: `${this.table} ${refKey(r)}`,
      run: () =>
        tx(async (c) => {
          await ensureMeeting(c, r);
          await this.write(c, r, snapshot);
        }),
    }, true);
  }

  load(rows: { platform: string; native_meeting_id: string; vexa_id: number; body: T }[]) {
    this.docs.clear();
    for (const row of rows) {
      const ref = { platform: row.platform, native_meeting_id: row.native_meeting_id, id: row.vexa_id };
      this.docs.set(refKey(ref), { ref, doc: row.body });
    }
  }
}

/** Plain text of a notes document for full-text search. */
export function notesText(n: Notes): string {
  return [
    n.summary ?? "",
    ...(n.decisions ?? []),
    ...(n.action_items ?? []).map((a) => [a.text, a.owner, a.client_hint].filter(Boolean).join(" ")),
  ]
    .filter((s) => s && s.trim())
    .join("\n");
}

/** Pull the searchable/filterable columns out of the meta document; everything else stays in JSONB. */
function metaColumns(m: Record<string, unknown>) {
  const asJson = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
  const owner = m.owner as { email?: unknown } | null | undefined;
  const ownerEmail = owner && typeof owner.email === "string" && owner.email.trim() ? owner.email.trim().toLowerCase() : null;
  return { title: typeof m.title === "string" ? m.title : null, sent_by: asJson(m.sent_by), owner_email: ownerEmail };
}

export const metaDocs = new DocTable<Record<string, unknown>>("meta", async (c, r, doc) => {
  const cols = metaColumns(doc);
  await c.query(
    `UPDATE meetings SET meta = $4, title = $5, sent_by = $6::jsonb, owner_email = $7, updated_at = now()
      WHERE platform = $1 AND native_meeting_id = $2 AND vexa_id = $3`,
    [...refParams(r), JSON.stringify(doc), cols.title, cols.sent_by, cols.owner_email],
  );
});

export const notesDocs = new DocTable<Notes>("notes", async (c, r, doc) => {
  await c.query(
    `INSERT INTO notes (${REF_COLS}, kind, body, text, generated_at, model, cost_usd, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (${REF_COLS}) DO UPDATE SET kind = EXCLUDED.kind, body = EXCLUDED.body, text = EXCLUDED.text,
       generated_at = EXCLUDED.generated_at, model = EXCLUDED.model, cost_usd = EXCLUDED.cost_usd, updated_at = now()`,
    [...refParams(r), doc.kind, JSON.stringify(doc), notesText(doc), doc.generated_at ?? null, doc.model ?? null, calls.costOfNotes(r, doc)],
  );
});

export const resourceDocs = new DocTable<{ started_at?: string; ended_at?: string | null }>("resources", async (c, r, doc) => {
  await c.query(
    `INSERT INTO resources (${REF_COLS}, body, started_at, ended_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (${REF_COLS}) DO UPDATE SET body = EXCLUDED.body, started_at = EXCLUDED.started_at,
       ended_at = EXCLUDED.ended_at, updated_at = now()`,
    [...refParams(r), JSON.stringify(doc), doc.started_at ?? null, doc.ended_at ?? null],
  );
});

// ---------------------------------------------------------------------------------------------
// Claude call ledger (replaces spend.json and costs.json)

export interface CallRow {
  at: string;
  ref: MeetingRef | null;
  purpose: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** Unrounded dollars; CostEntry.usd is the rounded display figure. */
  cost_usd: number;
}

export function callDedupeKey(c: Pick<CallRow, "at" | "model" | "purpose" | "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens">): string {
  return [new Date(c.at).toISOString(), c.model, c.purpose, c.input_tokens, c.output_tokens, c.cache_read_tokens, c.cache_write_tokens].join("|");
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** Local calendar day (the cap resets at local midnight, as spend.ts always did). */
export function localDay(at: string | Date): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

class CallLedger {
  rows: CallRow[] = [];

  add(row: CallRow) {
    this.rows.push(row);
    enqueue("claude_calls", {
      label: `claude_calls ${row.at} ${row.ref ? refKey(row.ref) : "unattributed"}`,
      run: async () => {
        await db().query(
          `INSERT INTO claude_calls (at, platform, native_meeting_id, vexa_id, purpose, model, input_tokens, output_tokens,
             cache_read_tokens, cache_write_tokens, cost_usd, dedupe_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (dedupe_key) DO NOTHING`,
          [row.at, row.ref?.platform ?? null, row.ref?.native_meeting_id ?? null, row.ref?.id ?? null, row.purpose, row.model,
            row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens, row.cost_usd, callDedupeKey(row)],
        );
      },
    }, false);
  }

  /** The spend.ts ledger shape for one local day. */
  day(date: string) {
    let usd = 0;
    let n = 0;
    const by_model: Record<string, { usd: number; calls: number }> = {};
    for (const r of this.rows) {
      if (localDay(r.at) !== date) continue;
      usd += r.cost_usd;
      n += 1;
      const m = (by_model[r.model] ??= { usd: 0, calls: 0 });
      m.usd = round4(m.usd + r.cost_usd);
      m.calls += 1;
    }
    return { usd, calls: n, by_model };
  }

  private entry(r: CallRow): CostEntry {
    return {
      at: r.at,
      kind: r.purpose as CostEntry["kind"],
      model: r.model,
      input_tokens: r.input_tokens,
      output_tokens: r.output_tokens,
      cache_read_tokens: r.cache_read_tokens,
      cache_write_tokens: r.cache_write_tokens,
      usd: round4(r.cost_usd),
    };
  }

  /** costs.json shape, every meeting. */
  all(): Record<string, MeetingCost> {
    const out: Record<string, MeetingCost> = {};
    const exact = new Map<string, number>();
    for (const r of [...this.rows].sort((a, b) => a.at.localeCompare(b.at))) {
      if (!r.ref) continue;
      const key = refKey(r.ref);
      const c = (out[key] ??= { calls: [], input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, usd: 0 });
      c.calls.push(this.entry(r));
      c.input_tokens += r.input_tokens;
      c.output_tokens += r.output_tokens;
      c.cache_read_tokens += r.cache_read_tokens;
      c.cache_write_tokens += r.cache_write_tokens;
      exact.set(key, (exact.get(key) ?? 0) + r.cost_usd);
    }
    for (const [key, usd] of exact) out[key].usd = round4(usd);
    return out;
  }

  get(ref: MeetingRef): MeetingCost | null {
    return this.all()[refKey(ref)] ?? null;
  }

  /** The cost of the call that produced a notes version: the newest call of that kind and model at or before it. */
  costOfNotes(ref: MeetingRef, n: Notes): number | null {
    const key = refKey(ref);
    const until = n.generated_at ? Date.parse(n.generated_at) + 1000 : Infinity;
    const hit = this.rows
      .filter((r) => r.ref && refKey(r.ref) === key && r.purpose === n.kind && r.model === n.model && Date.parse(r.at) <= until)
      .sort((a, b) => b.at.localeCompare(a.at))[0];
    return hit ? hit.cost_usd : null;
  }
}

export const calls = new CallLedger();

// ---------------------------------------------------------------------------------------------
// Meetings and transcripts

/** Upsert a provider meeting's status and times (not the meta document). */
async function upsertMeetingRow(c: pg.PoolClient | pg.Pool, m: Meeting) {
  await c.query(
    `INSERT INTO meetings (${REF_COLS}, status, start_time, end_time) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (${REF_COLS}) DO UPDATE SET status = EXCLUDED.status, start_time = EXCLUDED.start_time,
       end_time = EXCLUDED.end_time, updated_at = now()
     WHERE meetings.status IS DISTINCT FROM EXCLUDED.status OR meetings.start_time IS DISTINCT FROM EXCLUDED.start_time
        OR meetings.end_time IS DISTINCT FROM EXCLUDED.end_time`,
    [m.platform, m.native_meeting_id, m.id, m.status ?? null, m.start_time ?? null, m.end_time ?? null],
  );
}

/** Replace a meeting's archived transcript with this document's segments. Returns the segment count. */
export async function archiveTranscript(doc: TranscriptDoc): Promise<number> {
  const segs = [...(doc.segments ?? [])]
    .filter((s) => s.text && s.text.trim())
    .sort((a, b) => a.start - b.start || a.segment_id.localeCompare(b.segment_id));
  const col = <T>(f: (s: Segment) => T) => segs.map(f);
  await tx(async (c) => {
    await upsertMeetingRow(c, doc);
    await c.query(`DELETE FROM transcripts WHERE platform = $1 AND native_meeting_id = $2 AND vexa_id = $3`, refParams(doc));
    if (segs.length) {
      await c.query(
        `INSERT INTO transcripts (${REF_COLS}, seg_index, segment_id, speaker, start_s, end_s, abs_start, abs_end, text)
         SELECT $1, $2, $3, u.i - 1, u.sid, u.speaker, u.st, u.en, u.abs_st, u.abs_en, u.txt
           FROM unnest($4::text[], $5::text[], $6::float8[], $7::float8[], $8::timestamptz[], $9::timestamptz[], $10::text[])
                WITH ORDINALITY AS u(sid, speaker, st, en, abs_st, abs_en, txt, i)`,
        [
          ...refParams(doc),
          col((s) => s.segment_id),
          col((s) => s.speaker ?? null),
          col((s) => s.start),
          col((s) => s.end),
          col((s) => s.absolute_start_time ?? null),
          col((s) => s.absolute_end_time ?? null),
          col((s) => s.text.trim()),
        ],
      );
    }
    await c.query(
      `UPDATE meetings SET transcript_archived_at = now(), transcript_segments = $4, updated_at = now()
        WHERE platform = $1 AND native_meeting_id = $2 AND vexa_id = $3`,
      [...refParams(doc), segs.length],
    );
  });
  return segs.length;
}

const lastSeen = new Map<string, string>(); // refKey -> status|start|end last written
const archived = new Set<string>();
const archiveRetryAt = new Map<string, number>();
const ARCHIVE_GRACE_MS = 60_000; // let Vexa settle the last segments after the call ends
const ARCHIVE_RETRY_MS = 10 * 60_000;

/**
 * Hook for the meetings poll (index.ts watchMeetings): keeps the meetings table's status and times
 * current and copies the transcript of every finished call that is not archived yet (on the first
 * poll after enabling Postgres that is every finished call Vexa still has). No-op without Postgres.
 */
export function noteMeetings(list: Meeting[], fetchTranscript: (vexaId: number) => Promise<TranscriptDoc>) {
  if (!PG || !ready) return;
  for (const m of list) {
    const key = refKey(m);
    const sig = `${m.status}|${m.start_time ?? ""}|${m.end_time ?? ""}`;
    if (lastSeen.get(key) !== sig) {
      lastSeen.set(key, sig);
      const row = { ...m };
      enqueue(`meeting:${key}`, {
        label: `meetings ${key}`,
        run: () =>
          upsertMeetingRow(db(), row).catch((err) => {
            lastSeen.delete(key); // so a later poll queues it again if the retries run out
            throw err;
          }),
      }, true);
    }
    if (!TERMINAL_STATUSES.has(m.status) || archived.has(key)) continue;
    if (m.end_time && Date.now() - Date.parse(m.end_time) < ARCHIVE_GRACE_MS) continue;
    if ((archiveRetryAt.get(key) ?? 0) > Date.now()) continue;
    archived.add(key); // claimed; released again if the copy fails
    const ref = plainRef(m);
    enqueue(`transcript:${key}`, {
      label: `transcript ${key}`,
      run: async () => {
        try {
          const doc = await fetchTranscript(ref.id);
          const n = await archiveTranscript({ ...doc, platform: ref.platform, native_meeting_id: ref.native_meeting_id, id: ref.id });
          log.info({ meeting: key, segments: n }, "transcript archived to postgres");
        } catch (err) {
          archived.delete(key);
          archiveRetryAt.set(key, Date.now() + ARCHIVE_RETRY_MS);
          log.warn({ meeting: key, err: (err as Error).message }, "transcript archive failed; will retry in 10 minutes");
        }
      },
    }, true);
  }
}

// ---------------------------------------------------------------------------------------------
// Calendar occurrences, hook deliveries (migration 002)
//
// These two stores (calendar-store.ts, hooks-store.ts) switch to Postgres only once
// storageReady() has completed in this process (`pgActive()`), not merely when DATABASE_URL is set:
// a test or tool that never calls storageReady keeps its files and can never write into the
// database by accident.

export function pgActive(): boolean {
  return PG && ready;
}

export function hookDedupeKey(e: DeliveryEntry): string {
  return [new Date(e.at).toISOString(), refKey(e.meeting), e.step, e.status, e.attempt, e.manual ? 1 : 0].join("|");
}

export async function insertHookDelivery(c: pg.PoolClient | pg.Pool, e: DeliveryEntry): Promise<number> {
  const res = await c.query(
    `INSERT INTO hook_deliveries (at, platform, native_meeting_id, vexa_id, step, status, attempt, detail, ended_at, manual, entry, dedupe_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (dedupe_key) DO NOTHING`,
    [e.at, e.meeting.platform, e.meeting.native_meeting_id, e.meeting.id, e.step, e.status, e.attempt, e.detail ?? null,
      e.ended_at ?? null, Boolean(e.manual), JSON.stringify(e), hookDedupeKey(e)],
  );
  return res.rowCount ?? 0;
}

export async function upsertOccurrence(c: pg.PoolClient | pg.Pool, o: Occurrence): Promise<number> {
  const res = await c.query(
    `INSERT INTO calendar_occurrences (id, start_time, end_time, state, body, updated_at) VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (id) DO UPDATE SET start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, state = EXCLUDED.state,
       body = EXCLUDED.body, updated_at = now()`,
    [o.id, o.start || null, o.end || null, o.state ?? null, JSON.stringify(o)],
  );
  return res.rowCount ?? 0;
}

/** Max hook deliveries kept in memory (hooks-store.ts keeps the same number in its file). */
export const HOOK_MEMORY_MAX = 20_000;

/** Hook deliveries: append-only, ordered. Memory keeps the newest HOOK_MEMORY_MAX like the file did; the table keeps all. */
class DeliveryLog {
  rows: DeliveryEntry[] = [];

  add(e: DeliveryEntry) {
    const r = structuredClone(e);
    this.rows.push(r);
    if (this.rows.length > HOOK_MEMORY_MAX) this.rows.splice(0, this.rows.length - HOOK_MEMORY_MAX);
    enqueue("hook_deliveries", { label: `hook_deliveries ${refKey(r.meeting)} ${r.step}`, run: async () => void (await insertHookDelivery(db(), r)) }, false);
  }
}
export const deliveryLog = new DeliveryLog();

/** Calendar occurrences keyed by occurrence id; whole-record upserts, coalesced per id. */
class OccurrenceTable {
  docs = new Map<string, Occurrence>();
  /** Last version queued per id, so saveChanged() can find records changed in place. */
  private written = new Map<string, string>();

  get(id: string): Occurrence | undefined {
    return this.docs.get(id);
  }

  all(): Occurrence[] {
    return [...this.docs.values()];
  }

  set(o: Occurrence) {
    this.docs.set(o.id, o);
    this.queue(o);
  }

  private queue(o: Occurrence) {
    const json = JSON.stringify(o);
    this.written.set(o.id, json);
    const snapshot = JSON.parse(json) as Occurrence;
    enqueue(`calendar:${o.id}`, { label: `calendar_occurrences ${o.id}`, run: async () => void (await upsertOccurrence(db(), snapshot)) }, true);
  }

  /** Persist every record that changed since it was last queued (for callers that mutate in place, then save()). */
  saveChanged() {
    for (const o of this.docs.values()) if (this.written.get(o.id) !== JSON.stringify(o)) this.queue(o);
  }

  remove(ids: string[]) {
    for (const id of ids) {
      this.docs.delete(id);
      this.written.delete(id);
      enqueue(`calendar:${id}`, { label: `calendar_occurrences delete ${id}`, run: async () => void (await db().query(`DELETE FROM calendar_occurrences WHERE id = $1`, [id])) }, true);
    }
  }

  load(rows: Occurrence[]) {
    this.docs.clear();
    this.written.clear();
    for (const o of rows) {
      this.docs.set(o.id, o);
      this.written.set(o.id, JSON.stringify(o));
    }
  }
}
export const occurrences = new OccurrenceTable();

// ---------------------------------------------------------------------------------------------
// Startup and shutdown

let ready = false;

export interface StorageReadyOptions {
  log?: Log;
  /** Vexa's meeting list, used by the first-start import to split costs by meeting window. */
  meetings?: () => Promise<Meeting[]>;
}

/**
 * Await once before the server listens. Without DATABASE_URL: returns at once (JSON files).
 * With it: migrate, import the JSON files on first start, load everything into memory.
 */
export async function storageReady(opts: StorageReadyOptions = {}): Promise<void> {
  if (opts.log) log = opts.log;
  if (!PG) return;
  if (ready) return;
  const applied = await migrate();
  if (applied.length) log.info({ applied }, "postgres migrations applied");
  const done = await db().query(`SELECT value FROM storage_state WHERE key = 'json_import'`);
  if (done.rowCount === 0) {
    const { importJsonData } = await import("./storage-import.js");
    const meetings = await (opts.meetings?.() ?? Promise.resolve([] as Meeting[])).catch(() => [] as Meeting[]);
    const report = await importJsonData({ meetings, log });
    await db().query(
      `INSERT INTO storage_state (key, value) VALUES ('json_import', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ at: new Date().toISOString(), ...report })],
    );
  }
  // Stores added after the first schema (calendar, hooks): imported on any start where their
  // table is still empty.
  const { importLateStores } = await import("./storage-import.js");
  await importLateStores({ log });
  await loadAll();
  ready = true;
  installShutdownFlush();
  log.info(
    { meetings_with_meta: metaDocs.docs.size, notes: notesDocs.docs.size, calls: calls.rows.length, archived_transcripts: archived.size, calendar: occurrences.docs.size, hook_deliveries: deliveryLog.rows.length },
    "storage: postgres ready",
  );
}

/** Reload every table into memory (startup; tests use it to simulate a restart). */
export async function loadAll() {
  const q = db();
  const rows = async <T extends pg.QueryResultRow>(sql: string) => (await q.query<T>(sql)).rows;
  type DocRow<T> = { platform: string; native_meeting_id: string; vexa_id: number; body: T };
  metaDocs.load(
    (await rows<DocRow<Record<string, unknown>>>(`SELECT ${REF_COLS}, meta AS body FROM meetings WHERE meta <> '{}'::jsonb`)),
  );
  notesDocs.load(await rows<DocRow<Notes>>(`SELECT ${REF_COLS}, body FROM notes`));
  resourceDocs.load(await rows<DocRow<{ started_at?: string }>>(`SELECT ${REF_COLS}, body FROM resources`));
  calls.rows = (
    await rows<{ at: string; platform: string | null; native_meeting_id: string | null; vexa_id: number | null; purpose: string; model: string; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number }>(
      `SELECT * FROM claude_calls ORDER BY at, id`,
    )
  ).map((r) => ({
    at: r.at,
    ref: r.platform !== null && r.native_meeting_id !== null && r.vexa_id !== null ? { platform: r.platform, native_meeting_id: r.native_meeting_id, id: r.vexa_id } : null,
    purpose: r.purpose,
    model: r.model,
    input_tokens: r.input_tokens,
    output_tokens: r.output_tokens,
    cache_read_tokens: r.cache_read_tokens,
    cache_write_tokens: r.cache_write_tokens,
    cost_usd: r.cost_usd,
  }));
  occurrences.load((await rows<{ body: Occurrence }>(`SELECT body FROM calendar_occurrences`)).map((r) => r.body));
  deliveryLog.rows = (
    await rows<{ entry: DeliveryEntry }>(`SELECT entry FROM (SELECT entry, at, id FROM hook_deliveries ORDER BY at DESC, id DESC LIMIT ${HOOK_MEMORY_MAX}) t ORDER BY at, id`)
  ).map((r) => r.entry);
  archived.clear();
  for (const r of await rows<{ platform: string; native_meeting_id: string; vexa_id: number }>(
    `SELECT ${REF_COLS} FROM meetings WHERE transcript_archived_at IS NOT NULL`,
  )) {
    archived.add(refKey({ platform: r.platform, native_meeting_id: r.native_meeting_id, id: r.vexa_id }));
  }
}

let shutdownInstalled = false;
function installShutdownFlush() {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      const t = setTimeout(() => process.exit(1), 15_000); // never hang shutdown on a dead database
      void storageFlush()
        .then(() => closeDb())
        .catch(() => undefined)
        .finally(() => {
          clearTimeout(t);
          process.exit(0);
        });
    });
  }
}
