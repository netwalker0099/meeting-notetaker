export type Platform = "teams" | "zoom" | "google_meet";

export interface Segment {
  segment_id: string;
  start: number;
  end: number;
  text: string;
  language?: string | null;
  speaker?: string | null;
  completed: boolean;
  source?: string | null;
  absolute_start_time?: string | null;
  absolute_end_time?: string | null;
}

export interface Meeting {
  id: number;
  platform: Platform | string;
  native_meeting_id: string;
  constructed_meeting_url?: string | null;
  status: string;
  start_time?: string | null;
  end_time?: string | null;
  completion_reason?: string | null;
  failure_stage?: string | null;
  bot_container_id?: string | null;
  /** User-given title, stored server-side (meta.ts). */
  title?: string;
}

export interface TranscriptDoc extends Meeting {
  segments: Segment[];
  recordings?: unknown[];
}

export interface SendBotRequest {
  meeting_url?: string;
  platform?: Platform;
  native_meeting_id?: string;
  passcode?: string;
  bot_name?: string;
  /** Transcription language (ISO 639-1). Fixed per deployment via BOT_LANGUAGE so the STT skips
   *  per-request language detection; "auto" lets Vexa detect. */
  language?: string;
}

export interface ActionItem {
  text: string;
  owner: string | null;
  due: string | null;
  client_hint: string | null;
  confidence: "high" | "medium" | "low";
}

export interface Notes {
  kind: "rolling" | "final";
  generated_at: string;
  model: string;
  summary: string | null;
  decisions: string[];
  action_items: ActionItem[];
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };
}

/** One Claude call charged to a meeting. */
export interface CostEntry {
  at: string;
  kind: "rolling" | "final";
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usd: number;
}

export interface MeetingCost {
  calls: CostEntry[];
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usd: number;
}

/** Messages pushed to the browser over /ws/transcripts/:platform/:id */
export type WsMessage =
  | { type: "snapshot"; meeting: Meeting; segments: Segment[]; notes: Notes | null; cost: MeetingCost | null }
  | { type: "update"; meeting: Meeting; upserts: Segment[] }
  | { type: "notes"; notes: Notes; cost: MeetingCost | null }
  | { type: "error"; message: string };

/** Statuses after which a meeting's transcript no longer changes. */
export const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped"]);
