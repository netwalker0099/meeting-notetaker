/**
 * Persistence for calendar-driven joins: one record per meeting occurrence the calendar poller has
 * seen, with what the scheduler (or a person) decided about it.
 *
 * Stored as one JSON file, `data/calendar.json` (next to meta.json). TODO(postgres): this class is
 * the whole storage surface (load / save / list / get / upsert / remove); when storage moves to
 * Postgres it becomes a table keyed by occurrence id with the record as JSONB, same method names.
 * Done: the default store (no file argument) uses the calendar_occurrences table once storage.ts is
 * ready; a store given its own file (tests, tools) always uses that file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { MeetingRef } from "./ref.js";
import { occurrences, pgActive } from "./storage.js";

export type OccurrenceState = "planned" | "sending" | "skipped" | "sent" | "failed";

export interface Person {
  name: string;
  email: string;
}

export interface Occurrence {
  /** Stable per occurrence: hash of the event's iCalUId (+ original start for series instances). */
  id: string;
  /** Where it was found: "mailbox" (the notetaker was invited) and/or "watch:<upn>" (opted in). */
  sources: string[];
  /** Graph event id per calendar it was found in (ids differ between mailboxes). */
  event_ids: Record<string, string>;
  ical_uid: string | null;
  series_master_id: string | null;
  subject: string;
  organiser: Person | null;
  start: string; // ISO, UTC
  end: string; // ISO, UTC
  attendees: number;
  platform: string;
  join_url: string;
  state: OccurrenceState;
  state_at: string;
  /** Sends attempted (automatic and manual). */
  attempts: number;
  sent_at?: string;
  meeting?: MeetingRef;
  /**
   * Set with state "sent" when a bot was already in the meeting (someone sent one by hand): no
   * second bot went, the occurrence points at that meeting, and the organiser became a viewer.
   */
  joined_existing?: boolean;
  /** A short human note on the state, e.g. "joined the bot already in the meeting". */
  note?: string;
  error?: string;
  skipped_by?: Person | null;
  last_attempt_at?: string;
  first_seen_at: string;
  last_seen_at: string;
}

export const DEFAULT_CALENDAR_FILE = resolve(process.cwd(), process.env.NOTES_DIR ?? "data/notes", "../calendar.json");

export class CalendarStore {
  private data: Record<string, Occurrence> = {};

  constructor(private readonly file: string = DEFAULT_CALENDAR_FILE) {
    this.load();
  }

  /** Postgres-backed: the default file and storage ready (checked per call, so construction order does not matter). */
  private get pg(): boolean {
    return this.file === DEFAULT_CALENDAR_FILE && pgActive();
  }

  load(): void {
    if (this.pg) return; // memory is the mirror storage.ts loaded
    try {
      this.data = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as Record<string, Occurrence>) : {};
    } catch {
      this.data = {};
    }
  }

  save(): void {
    if (this.pg) return occurrences.saveChanged();
    mkdirSync(dirname(this.file), { recursive: true });
    const text = JSON.stringify(this.data, null, 1);
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, text);
    // Write-then-rename keeps the file whole if the process dies mid-write. On Windows a scanner
    // briefly holding the target makes rename fail with EPERM/EBUSY: retry, then write in place.
    for (let i = 0; i < 3; i++) {
      try {
        renameSync(tmp, this.file);
        return;
      } catch {
        /* retry */
      }
    }
    writeFileSync(this.file, text);
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* leave it */
    }
  }

  list(): Occurrence[] {
    return (this.pg ? occurrences.all() : Object.values(this.data)).sort((a, b) => a.start.localeCompare(b.start));
  }

  get(id: string): Occurrence | undefined {
    if (this.pg) return occurrences.get(id);
    return this.data[id];
  }

  upsert(o: Occurrence): Occurrence {
    if (this.pg) {
      occurrences.set(o);
      return o;
    }
    this.data[o.id] = o;
    this.save();
    return o;
  }

  remove(ids: string[]): void {
    if (!ids.length) return;
    if (this.pg) return occurrences.remove(ids);
    for (const id of ids) delete this.data[id];
    this.save();
  }
}
