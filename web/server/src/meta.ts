import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { migrateLegacyKeys, refKey, type LegacyResolver, type MeetingRef } from "./ref.js";
import type { Meeting } from "./types.js";
import { PG, metaDocs } from "./storage.js";

/** Server-owned, provider-independent metadata per meeting: a user-given title, who sent the bot, the owner. */
export interface MeetingMeta {
  title?: string;
  /** The signed-in person who sent the bot (absent when sign-in is off or for older meetings). */
  sent_by?: { name: string; email: string };
  /** Set when the calendar scheduler sent the bot (calendar.ts): the event it came from. */
  calendar?: { event_id: string; organiser: { name: string; email: string } | null; subject: string };
  /**
   * Whose meeting this is (access.ts): set at send from the signed-in person, for calendar sends
   * from the event organiser, changed by an admin. null: nobody's (admins only when sign-in is on).
   * Absent only on records written before ownership existed; backfillOwners() fills those once.
   */
  owner?: Owner | null;
  /**
   * People who asked for a bot in this meeting after one was already there (index.ts sendBot,
   * duplicate.ts): they read the meeting like its owner (access.ts canSee) but do not manage it.
   * Deduped by address; never the owner.
   */
  viewers?: Owner[];
}

export interface Owner {
  email: string;
  name: string;
}

/** Accept {email, name} from a request body or an older record; lower-cases the address. */
export function cleanOwner(v: unknown): Owner | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const email = typeof o.email === "string" ? o.email.trim().toLowerCase().slice(0, 254) : "";
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return null;
  const name = typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 120) : email;
  return { email, name };
}

/** The owner an older record gets: the calendar organiser for calendar sends, else whoever sent the bot. */
export function inferredOwner(m: MeetingMeta): Owner | null {
  if (m.calendar) return cleanOwner(m.calendar.organiser);
  return cleanOwner(m.sent_by);
}

const FILE = resolve(process.cwd(), process.env.NOTES_DIR ?? "data/notes", "../meta.json");

class MetaStore {
  private data: Record<string, MeetingMeta>;

  constructor() {
    try {
      this.data = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as Record<string, MeetingMeta>) : {};
    } catch {
      this.data = {};
    }
  }

  static key(m: MeetingRef): string {
    return refKey(m);
  }

  /** Move series-keyed titles (pre instance keys) onto the newest call of each series. */
  migrateLegacy(resolveId: LegacyResolver): string[] {
    const moved = migrateLegacyKeys(this.data, resolveId);
    if (moved.length) {
      mkdirSync(dirname(FILE), { recursive: true });
      writeFileSync(FILE, JSON.stringify(this.data, null, 1));
    }
    return moved;
  }

  get(m: MeetingRef): MeetingMeta {
    if (PG) return (metaDocs.get(m) as MeetingMeta | null) ?? {};
    return this.data[MetaStore.key(m)] ?? {};
  }

  set(m: MeetingRef, patch: MeetingMeta): MeetingMeta {
    const next = { ...this.get(m), ...patch };
    if (next.title !== undefined) next.title = next.title.trim().slice(0, 120) || undefined;
    if ("owner" in patch) next.owner = cleanOwner(patch.owner);
    if ("viewers" in patch) {
      const byEmail = new Map<string, Owner>();
      for (const v of Array.isArray(patch.viewers) ? patch.viewers : []) {
        const c = cleanOwner(v);
        if (c && c.email !== next.owner?.email && !byEmail.has(c.email)) byEmail.set(c.email, c);
      }
      if (byEmail.size) next.viewers = [...byEmail.values()];
      else delete next.viewers;
    }
    if (PG) {
      metaDocs.set(m, next as Record<string, unknown>);
      return next;
    }
    this.data[MetaStore.key(m)] = next;
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, JSON.stringify(this.data, null, 1));
    return next;
  }

  /** Every stored record (JSON file or the Postgres mirror). */
  all(): { ref: MeetingRef; meta: MeetingMeta }[] {
    if (PG) return metaDocs.all().map(({ ref, doc }) => ({ ref, meta: doc as MeetingMeta }));
    return Object.entries(this.data).flatMap(([key, m]) => {
      const [platform, native_meeting_id, id] = key.split("/");
      return Number(id) > 0 ? [{ ref: { platform, native_meeting_id, id: Number(id) }, meta: m }] : [];
    });
  }

  /**
   * One-time ownership migration: every record without an `owner` field gets one (the calendar
   * organiser for calendar sends, else sent_by, else null). Records that have the field, null
   * included, are left alone, so running it again changes nothing. Returns how many were set.
   */
  backfillOwners(): { set: number; unowned: number } {
    let set = 0;
    let unowned = 0;
    for (const { ref, meta: m } of this.all()) {
      if ("owner" in m) continue;
      const owner = inferredOwner(m);
      this.set(ref, { owner });
      if (owner) set++;
      else unowned++;
    }
    return { set, unowned };
  }

  /** Attach stored metadata to a meeting record from the provider. */
  decorate<T extends MeetingRef>(m: T): T & MeetingMeta {
    return { ...m, ...this.get(m) };
  }
}

export const meta = new MetaStore();
