// API wrappers for calendar-driven joins (server/src/calendar.ts). Kept apart from api.ts so the
// feature stays in its own files.
import { json, type MeetingRef } from "./api";

export type OccurrenceState = "planned" | "sending" | "skipped" | "sent" | "failed";

export interface Person {
  name: string;
  email: string;
}

export interface CalendarOccurrence {
  id: string;
  sources: string[];
  event_ids: Record<string, string>;
  ical_uid: string | null;
  series_master_id: string | null;
  subject: string;
  organiser: Person | null;
  start: string;
  end: string;
  attendees: number;
  platform: string;
  state: OccurrenceState;
  state_at: string;
  attempts: number;
  sent_at?: string;
  /** A bot was already in the meeting: none was sent, the occurrence points at that one. */
  joined_existing?: boolean;
  note?: string;
  meeting?: MeetingRef;
  error?: string;
  skipped_by?: Person | null;
  requested_by?: Person | null;
  /** When the scheduler sends the bot (start minus the lead time). */
  join_at: string;
  /** A failed automatic send the scheduler will try again. */
  will_retry?: boolean;
}

export interface CalendarOn {
  enabled: true;
  now: string;
  mailbox: string | null;
  watched: string[];
  tag: string;
  category: string;
  lead_minutes: number;
  late_join_minutes: number;
  horizon_hours: number;
  poll_minutes: number;
  bot_name: string;
  last_poll_at: string | null;
  last_poll_error: string | null;
  occurrences: CalendarOccurrence[];
}

export interface CalendarOff {
  enabled: false;
  missing: string[];
}

export type CalendarUpcoming = CalendarOn | CalendarOff;

const post = <T,>(path: string) => fetch(path, { method: "POST" }).then(json<T>);

export const calendarApi = {
  upcoming: () => fetch("/api/calendar/upcoming").then(json<CalendarUpcoming>),
  refresh: () => post<CalendarUpcoming>("/api/calendar/refresh"),
  skip: (id: string) => post<CalendarOccurrence | CalendarOff>(`/api/calendar/${id}/skip`),
  unskip: (id: string) => post<CalendarOccurrence | CalendarOff>(`/api/calendar/${id}/unskip`),
  sendNow: (id: string) => post<CalendarOccurrence | CalendarOff>(`/api/calendar/${id}/send-now`),
};
