import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { sameRef, type MeetingRef } from "./ref.js";
import { deliveryLog, pgActive } from "./storage.js";

/**
 * Delivery log for the meeting-end hooks (hooks.ts): one entry per attempt of each step.
 *
 * Stored as one JSON file (data/hooks.json, next to meta.json). TODO(postgres): port to a
 * `hook_deliveries` table (one row per entry, indexed on platform/native_meeting_id/id + step) when
 * the storage move lands; keep the exported names (HooksStore, hooksStore, DeliveryEntry) so
 * hooks.ts does not change. Done: the default store (no file argument) uses that table once
 * storage.ts is ready; a store given its own file (tests) always uses that file.
 */

export const HOOK_STEPS = ["final_notes", "email", "teams", "webhook"] as const;
export type HookStep = (typeof HOOK_STEPS)[number];
export type DeliveryStatus = "ok" | "skipped" | "failed";

export interface DeliveryEntry {
  at: string;
  meeting: MeetingRef;
  step: HookStep;
  status: DeliveryStatus;
  /** Short human text: "sent to 2 recipients", "skipped: no recipient", "failed: HTTP 500". */
  detail: string;
  /** 1 for the run at the end of the call, +1 per retry (automatic or manual). */
  attempt: number;
  /** When the call ended (Vexa end_time), so retries can be rebuilt for recent meetings after a restart. */
  ended_at?: string | null;
  /** True when a person pressed Retry/Resend. */
  manual?: boolean;
}

interface FileShape {
  entries: DeliveryEntry[];
}

const DEFAULT_FILE = resolve(process.cwd(), process.env.NOTES_DIR ?? "data/notes", "../hooks.json");
/** Entries kept per file; older ones are dropped first (a meeting produces ~4-8 entries). */
const MAX_ENTRIES = 20_000;

export class HooksStore {
  private entries: DeliveryEntry[] = [];

  constructor(private readonly file: string = DEFAULT_FILE) {
    this.load();
  }

  /** Postgres-backed: the default file and storage ready (checked per call, so construction order does not matter). */
  private get pg(): boolean {
    return this.file === DEFAULT_FILE && pgActive();
  }

  private get all(): DeliveryEntry[] {
    return this.pg ? deliveryLog.rows : this.entries;
  }

  load(): void {
    if (this.pg) return; // memory is the mirror storage.ts loaded
    try {
      this.entries = existsSync(this.file) ? ((JSON.parse(readFileSync(this.file, "utf8")) as FileShape).entries ?? []) : [];
    } catch {
      this.entries = [];
    }
  }

  save(): void {
    if (this.pg) return; // every entry is written by append()
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ entries: this.entries } satisfies FileShape, null, 1));
    renameSync(tmp, this.file);
  }

  /** All entries, or one meeting's, oldest first. */
  list(ref?: MeetingRef): DeliveryEntry[] {
    return ref ? this.all.filter((e) => sameRef(e.meeting, ref)) : [...this.all];
  }

  append(entry: DeliveryEntry): DeliveryEntry {
    const clean: DeliveryEntry = { ...entry, meeting: { platform: entry.meeting.platform, native_meeting_id: entry.meeting.native_meeting_id, id: entry.meeting.id } };
    if (this.pg) {
      deliveryLog.add(clean);
      return clean;
    }
    this.entries.push(clean);
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    this.save();
    return clean;
  }

  /** Newest entry for one step of one meeting, or null when the step never ran. */
  last(ref: MeetingRef, step: HookStep): DeliveryEntry | null {
    const entries = this.all;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.step === step && sameRef(e.meeting, ref)) return e;
    }
    return null;
  }
}
