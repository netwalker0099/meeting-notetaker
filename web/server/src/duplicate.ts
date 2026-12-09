/**
 * Duplicate-bot guard helpers (index.ts sendBot). Everyone shares one Vexa API key, and Vexa
 * refuses a second bot for a meeting that already has a live one (HTTP 409). Instead of passing
 * that error on, the server finds the bot already there and adds the second person as a viewer.
 * Pure functions only; index.ts does the listing and the metadata writes.
 */
import { parseMeetingLink } from "./vexa.js";
import type { Owner } from "./meta.js";
import type { Meeting, SendBotRequest } from "./types.js";

export interface MeetingKey {
  platform: string;
  native_meeting_id: string;
}

/**
 * The meeting a send is for, as Vexa will key it: Teams numeric id, Google Meet code, Zoom meeting
 * number from a pasted link; the explicit platform + native_meeting_id fields otherwise. null when
 * the link does not name an id we can read (a Teams meetup-join link, an unknown host).
 */
export function meetingKeyOf(body: SendBotRequest): MeetingKey | null {
  if (body.meeting_url) {
    const p = parseMeetingLink(body.meeting_url);
    return p?.native_meeting_id ? { platform: p.platform, native_meeting_id: p.native_meeting_id } : null;
  }
  const id = typeof body.native_meeting_id === "string" ? body.native_meeting_id.trim() : "";
  return body.platform && id ? { platform: body.platform, native_meeting_id: id } : null;
}

/**
 * The live meeting a send would duplicate: same platform and native id (or, when the key could not
 * be read, the same join URL Vexa stored), with a status in `live`. Newest first.
 */
export function findLive(list: Meeting[], body: SendBotRequest, live: ReadonlySet<string>): Meeting | null {
  const key = meetingKeyOf(body);
  const url = body.meeting_url?.trim();
  const hits = list.filter((m) => {
    if (!live.has(m.status)) return false;
    if (key) return m.platform === key.platform && m.native_meeting_id === key.native_meeting_id;
    return Boolean(url) && m.constructed_meeting_url === url;
  });
  return hits.sort((a, b) => b.id - a.id)[0] ?? null;
}

/** The viewer list with `person` added: deduped by address, never the owner, unchanged if null. */
export function withViewer(viewers: Owner[] | undefined, owner: Owner | null | undefined, person: Owner | null): Owner[] {
  const list = [...(viewers ?? [])];
  if (!person) return list;
  const email = person.email.toLowerCase();
  if (owner && owner.email.toLowerCase() === email) return list;
  if (list.some((v) => v.email.toLowerCase() === email)) return list;
  return [...list, { email, name: person.name }];
}
