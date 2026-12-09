export interface Segment {
  segment_id: string;
  start: number;
  end: number;
  text: string;
  speaker?: string | null;
  completed: boolean;
  source?: string | null;
  absolute_start_time?: string | null;
  absolute_end_time?: string | null;
  /** Client-only: came with the first snapshot (history) or arrived live afterwards. */
  arrived?: "snapshot" | "live";
}

export interface Meeting {
  id: number;
  platform: string;
  native_meeting_id: string;
  constructed_meeting_url?: string | null;
  status: string;
  start_time?: string | null;
  end_time?: string | null;
  completion_reason?: string | null;
  failure_stage?: string | null;
  title?: string;
  /** Claude spend charged to this meeting so far (server-computed). */
  cost_usd?: number;
  /** Who sent the bot, when sign-in is on. */
  sent_by?: { name: string; email: string };
  /** Set when the calendar scheduler sent the bot: the event it came from. */
  calendar?: { event_id: string; organiser: { name: string; email: string } | null; subject: string };
  /** Whose meeting this is (who may see it); null: nobody's, admins only. */
  owner?: Person | null;
  /** People who asked for a bot after this one was already in the meeting: they can read it too. */
  viewers?: Person[];
}

/**
 * POST /api/bots: the meeting, plus `existing: true` (HTTP 200) when a bot was already in it and
 * none was sent; `first_sender` is who sent that one (the calendar mailbox for calendar sends).
 */
export type SendBotResult = Meeting & { existing?: boolean; first_sender?: Person | null };

export interface Person {
  name: string;
  email: string;
}

export type Role = "Notetaker.User" | "Notetaker.Manager" | "Notetaker.Admin";

/** GET /api/me. With sign-in off the server answers a synthetic admin ("Single-user mode"). */
export interface Me {
  name: string;
  email: string;
  roles: Role[];
  highest_role?: Role | null;
  token_roles: string[];
  is_admin: boolean;
  is_manager: boolean;
  manages: string[];
  auth_enabled: boolean;
}

/** Why someone holds the Manager role (server access.ts managerReasons). */
export type ManagerReason = "app_role" | "override" | "admin_email" | "org_chart";

export interface AdminUser {
  email: string;
  name: string;
  job_title: string | null;
  department: string | null;
  /** False once the Entra sync no longer finds the person (removed or disabled). */
  active: boolean;
  roles: Role[];
  manager_reasons: ManagerReason[];
  roles_override: Role[];
  token_roles: string[];
  admin_email: boolean;
  source: "signin" | "entra" | "admin";
  first_seen: string;
  last_seen: string | null;
  manager_email: string | null;
  managers: string[];
  manages: { email: string; source: "admin" | "entra" }[];
}

export interface AdminUsers {
  users: AdminUser[];
  config: {
    auth_enabled: boolean;
    default_role: "user" | "none";
    manager_scope: "direct" | "tree";
    admin_emails: string[];
    manager_from_org_chart: boolean;
    sync_from_entra: boolean;
  };
  sync: {
    configured: boolean;
    running: boolean;
    last_run_at: string | null;
    last_ok_at: string | null;
    last_error: string | null;
    entra_rows: number;
    people: number;
    changed: number;
    deactivation_skipped: number;
  };
}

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

export interface CostEstimate {
  minutes: number;
  rolling_calls: number;
  rolling_usd: number;
  final_usd: number;
  total_usd: number;
  tokens_in: number;
  tokens_out: number;
}

export interface CostOutlook {
  models: { rolling: string; final: string; rolling_every_minutes: number };
  estimates: CostEstimate[];
  measured: {
    usd_per_minute: number;
    meetings: number;
    minutes: number;
  } | null;
  assumptions: {
    transcript_tokens_per_minute: number;
    fixed_prompt_tokens: number;
  };
}

export interface Spend {
  date: string;
  today_usd: number;
  cap_usd: number;
  calls: number;
  exhausted: boolean;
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
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
  };
}

export interface ResourceConfig {
  captured_at: string;
  tag: string;
  host: { hostname: string; cpus: number; mem_gb: number };
  gpu: {
    name: string | null;
    driver: string | null;
    /** "nvidia-smi", "ioreg" (Apple GPU) or null: no GPU sampler on the host, card columns empty. */
    source?: string | null;
    desktop_baseline_pct: number;
    desktop_baseline_w: number;
  };
  stt: {
    containers: string[];
    image: string | null;
    model_size: string | null;
    compute_type: string | null;
    device: string | null;
    /** "parakeet-mlx" on the Mac shim; absent or null for the CUDA worker. */
    engine?: string | null;
    /** Log file the STT counters came from (RESOURCE_STT_LOG), when not docker logs. */
    log?: string | null;
    beam_size: number;
    best_of: number;
    vad_min_silence_ms: number | null;
    max_active_requests: number | null;
  };
  bot: {
    container: string | null;
    image: string | null;
    submit_interval_sec: number | null;
    min_audio_sec: number | null;
    max_buffer_sec: number | null;
    reconfirm_sec: number | null;
    latency_mode: string | null;
    language: string;
  };
  notes: {
    rolling_model: string;
    final_model: string;
    rolling_minutes: number;
  };
}

export interface ResourceSample {
  at: string;
  live_meetings: number;
  gpu_util_pct: number | null;
  gpu_mem_mb: number | null;
  gpu_power_w: number | null;
  gpu_util_stack_pct: number | null;
  gpu_power_stack_w: number | null;
  bot_cpu_pct: number | null;
  bot_mem_mb: number | null;
  bot_rx_bytes: number | null;
  bot_tx_bytes: number | null;
  worker_cpu_pct: number | null;
  worker_mem_mb: number | null;
  stack_cpu_pct: number | null;
  stack_mem_mb: number | null;
  stack_containers: number | null;
  stt_requests: number;
  stt_gpu_s: number;
  stt_audio_s: number;
}

export interface ResourceSummary {
  minutes: number;
  samples: number;
  live_meetings_avg: number;
  gpu_util_avg_pct: number | null;
  gpu_util_max_pct: number | null;
  gpu_power_avg_w: number | null;
  gpu_util_stack_avg_pct: number | null;
  gpu_util_stack_max_pct: number | null;
  gpu_power_stack_avg_w: number | null;
  bot_cpu_avg_pct: number | null;
  bot_cpu_max_pct: number | null;
  bot_mem_max_mb: number | null;
  worker_cpu_avg_pct: number | null;
  stack_cpu_avg_pct: number | null;
  stack_mem_max_mb: number | null;
  net_in_mb: number | null;
  net_out_mb: number | null;
  net_in_mbps: number | null;
  net_out_mbps: number | null;
  stt_requests: number;
  stt_requests_per_min: number;
  stt_gpu_s: number;
  stt_gpu_s_per_min: number;
  gpu_share_pct: number;
  stt_audio_s: number;
  speech_s: number;
  reprocess_factor: number | null;
}

export interface ResourceRecord {
  meeting: { platform: string; native_meeting_id: string; id?: number };
  config: ResourceConfig;
  started_at: string;
  ended_at: string | null;
  samples: ResourceSample[];
  summary: ResourceSummary | null;
  reconstructed?: string;
}

export interface ResourceOverview {
  config: ResourceConfig;
  meetings: Omit<ResourceRecord, "samples">[];
}

/** GET /api/meetings/:platform/:id/speakers (server speakers.ts). */
export interface SpeakerStats {
  name: string;
  unknown: boolean;
  talk_sec: number;
  share: number;
  turns: number;
  words: number;
  avg_turn_sec: number;
  longest_turn_sec: number;
  longest_turn_at_sec: number;
  interrupted: number;
  interrupted_others: number;
  first_heard_sec: number;
  last_heard_sec: number;
}

export interface SpeakerReport {
  speakers: SpeakerStats[];
  totals: {
    talk_sec: number;
    speaker_sec: number;
    span_sec: number;
    silence_share: number;
    overlap_sec: number;
    speakers: number;
    turns: number;
    words: number;
    interruptions: number;
    balance: {
      index: number | null;
      label: "even" | "uneven" | "dominated" | "single" | "none";
      most: { name: string; share: number } | null;
      least: { name: string; share: number } | null;
      note: string;
    };
  };
  commitments: {
    person: string;
    speaker: string | null;
    matched_by: "exact" | "name" | "initials" | null;
    items: {
      key: string;
      text: string;
      owner: string | null;
      due: string | null;
      confidence: "high" | "medium" | "low";
    }[];
  }[];
  notes_kind: "rolling" | "final" | null;
  status: string;
  live: boolean;
  computed_at: string;
}

export type WsMessage =
  | {
      type: "snapshot";
      meeting: Meeting;
      segments: Segment[];
      notes: Notes | null;
      cost: MeetingCost | null;
    }
  | { type: "update"; meeting: Meeting; upserts: Segment[] }
  | { type: "notes"; notes: Notes; cost: MeetingCost | null }
  | { type: "error"; message: string };

/** Dispatched on window for any 401 from the API, so the sign-in gate (Auth.tsx) takes over. */
export const UNAUTHORIZED_EVENT = "notetaker:unauthorized";

export async function json<T>(res: Response): Promise<T> {
  if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

/**
 * Which call an API route is about. Platform and native id name a series (a recurring Teams
 * meeting keeps the same id every week); the Vexa row id in `?m=` picks the one call.
 */
export type MeetingRef = Pick<Meeting, "platform" | "native_meeting_id" | "id">;

function mpath(r: MeetingRef, suffix = ""): string {
  return `/${r.platform}/${encodeURIComponent(r.native_meeting_id)}${suffix}?m=${r.id}`;
}

export const api = {
  meetings: () => fetch("/api/meetings").then(json<Meeting[]>),
  sendBot: (meeting_url: string, bot_name: string) =>
    fetch("/api/bots", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ meeting_url, bot_name }),
    }).then(json<SendBotResult>),
  stopBot: (r: MeetingRef) =>
    fetch(`/api/bots${mpath(r)}`, { method: "DELETE" }).then(json<unknown>),
  health: () =>
    fetch("/api/health").then(
      json<{
        ok: boolean;
        notes: boolean;
        spend: Spend;
        auth?: { enabled: boolean };
      }>,
    ),
  rename: (r: MeetingRef, title: string) =>
    fetch(`/api/meetings${mpath(r)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    }).then(json<{ title?: string }>),
  exportUrl: (r: MeetingRef) => `/api/export${mpath(r)}`,
  cost: (r: MeetingRef) =>
    fetch(`/api/costs${mpath(r)}`).then(json<MeetingCost>),
  costOutlook: () => fetch("/api/costs/estimate").then(json<CostOutlook>),
  resources: (r: MeetingRef) =>
    fetch(`/api/resources${mpath(r)}`).then(json<ResourceRecord>),
  resourcesAll: () => fetch("/api/resources").then(json<ResourceOverview>),
  speakers: (r: MeetingRef) =>
    fetch(`/api/meetings${mpath(r, "/speakers")}`).then(json<SpeakerReport>),
  setOwner: (r: MeetingRef, owner: Person | null) =>
    fetch(`/api/meetings${mpath(r, "/owner")}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(owner ? { email: owner.email, name: owner.name } : { owner: null }),
    }).then(json<Meeting>),
  adminUsers: () => fetch("/api/admin/users").then(json<AdminUsers>),
  adminAddUser: (email: string, name: string) =>
    fetch("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, name }),
    }).then(json<AdminUsers>),
  adminSetRole: (email: string, role: Role, on: boolean) =>
    fetch(`/api/admin/users/${encodeURIComponent(email)}/roles`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, on }),
    }).then(json<AdminUsers>),
  adminSetReports: (email: string, reports: string[]) =>
    fetch(`/api/admin/users/${encodeURIComponent(email)}/reports`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reports }),
    }).then(json<AdminUsers>),
  adminSync: () => fetch("/api/admin/users/sync", { method: "POST" }).then(json<AdminUsers>),
  adminUnowned: () => fetch("/api/admin/meetings/unowned").then(json<Meeting[]>),
  generateFinalNotes: (r: MeetingRef) =>
    fetch(`/api/notes${mpath(r, "/final")}`, {
      method: "POST",
    }).then(json<Notes>),
};

export function transcriptSocket(r: MeetingRef): WebSocket {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return new WebSocket(
    `${proto}://${location.host}/ws/transcripts${mpath(r)}`,
  );
}

export const PLATFORM_LABEL: Record<string, string> = {
  teams: "Teams",
  zoom: "Zoom",
  google_meet: "Google Meet",
};

export const LIVE_STATUSES = new Set([
  "requested",
  "joining",
  "awaiting_admission",
  "active",
  "stopping",
]);

// Meeting-end hooks (server src/hooks.ts): delivery log per meeting, manual retry/resend.
export type HookStep = "final_notes" | "email" | "teams" | "webhook";

export interface DeliveryEntry {
  at: string;
  meeting: MeetingRef;
  step: HookStep;
  status: "ok" | "skipped" | "failed";
  detail: string;
  attempt: number;
  ended_at?: string | null;
  manual?: boolean;
}

export interface Deliveries {
  running: boolean;
  channels: {
    step: HookStep;
    enabled: boolean;
    last: DeliveryEntry | null;
    retry: { attempt: number; due_at: string } | null;
  }[];
  entries: DeliveryEntry[];
}

export const hooksApi = {
  deliveries: (r: MeetingRef) =>
    fetch(`/api/meetings${mpath(r, "/deliveries")}`).then(json<Deliveries>),
  retry: (r: MeetingRef, step: HookStep) =>
    fetch(`/api/meetings${mpath(r, `/deliveries/${step}/retry`)}`, {
      method: "POST",
    }).then(json<Deliveries & { entry: DeliveryEntry }>),
};
