import { glossary } from "./glossary.js";
import type { Meeting, Platform, SendBotRequest, TranscriptDoc } from "./types.js";

/**
 * Thin client for the self-hosted Vexa gateway. This is the only place that knows Vexa's
 * URL shapes; the rest of the app talks in Meeting / Segment terms so the capture provider
 * can be swapped.
 */
export class VexaClient {
  /**
   * `correct` rewrites each segment's text on the way in (glossary.ts: "Hoodoo" -> "Hudu"). This is
   * the one place transcripts enter the server, so everything downstream sees corrected text.
   */
  constructor(
    private readonly base: string,
    private readonly apiKey: string,
    private readonly correct: (text: string) => string = (t) => glossary.correct(t),
  ) {}

  /** The glossary applied to every segment (copies; segments without a change are reused). */
  private corrected(doc: TranscriptDoc): TranscriptDoc {
    if (!doc || !Array.isArray(doc.segments)) return doc;
    let changed = false;
    const segments = doc.segments.map((s) => {
      if (typeof s?.text !== "string") return s;
      const text = this.correct(s.text);
      if (text === s.text) return s;
      changed = true;
      return { ...s, text };
    });
    return changed ? { ...doc, segments } : doc;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { "X-API-Key": this.apiKey, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new VexaError(res.status, text.slice(0, 500));
    return (text ? JSON.parse(text) : null) as T;
  }

  async listMeetings(): Promise<Meeting[]> {
    const d = await this.call<Meeting[] | { meetings?: Meeting[]; items?: Meeting[] }>("GET", "/meetings");
    const list = Array.isArray(d) ? d : d.meetings ?? d.items ?? [];
    return list.sort((a, b) => b.id - a.id);
  }

  async sendBot(req: SendBotRequest): Promise<Meeting> {
    const body: Record<string, unknown> = { bot_name: req.bot_name ?? "Meeting Notetaker" };
    const language = req.language ?? process.env.BOT_LANGUAGE ?? "en";
    if (language && language !== "auto") body.language = language;
    // How long the bot stays once the room has gone silent before it hangs up on its own. Vexa's bot
    // decides "everyone left" from remote audio (not the roster) and defaults to 10 minutes; this is
    // a silence window, so a room that stays muted this long loses its bot. 0 keeps Vexa's default.
    const leftAloneSec = Number(process.env.BOT_LEFT_ALONE_SEC ?? 180);
    if (Number.isFinite(leftAloneSec) && leftAloneSec > 0) {
      body.automatic_leave = { max_time_left_alone: Math.round(leftAloneSec * 1000) };
    }
    const parsed = req.meeting_url ? parseMeetingLink(req.meeting_url) : null;
    if (parsed?.platform === "teams" && parsed.native_meeting_id) {
      // Teams numeric ID + passcode is the documented shape; it keeps the passcode out of stored URLs.
      Object.assign(body, { platform: "teams", native_meeting_id: parsed.native_meeting_id, passcode: parsed.passcode });
    } else if (req.meeting_url) {
      body.meeting_url = req.meeting_url;
      if (parsed?.platform) body.platform = parsed.platform;
    } else {
      Object.assign(body, { platform: req.platform, native_meeting_id: req.native_meeting_id, passcode: req.passcode });
    }
    return this.call<Meeting>("POST", "/bots", body);
  }

  async stopBot(platform: string, nativeId: string): Promise<unknown> {
    return this.call("DELETE", `/bots/${platform}/${encodeURIComponent(nativeId)}`);
  }

  /** Transcript of the newest call in a series (platform + native id). */
  async getTranscript(platform: string, nativeId: string): Promise<TranscriptDoc> {
    return this.corrected(await this.call<TranscriptDoc>("GET", `/transcripts/${platform}/${encodeURIComponent(nativeId)}`));
  }

  /** Transcript of one specific call by Vexa's row id; recurring meetings share a native id. */
  async getTranscriptById(id: number): Promise<TranscriptDoc> {
    return this.corrected(await this.call<TranscriptDoc>("GET", `/transcripts/by-id/${id}`));
  }
}

export class VexaError extends Error {
  constructor(public readonly status: number, body: string) {
    super(`Vexa ${status}: ${body}`);
  }
}

export interface ParsedLink {
  platform: Platform;
  native_meeting_id?: string;
  passcode?: string;
}

/** Recognise the join links people paste. Returns null when the host is not one we handle. */
export function parseMeetingLink(raw: string): ParsedLink | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host === "meet.google.com") {
    const m = url.pathname.match(/^\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i);
    return { platform: "google_meet", native_meeting_id: m?.[1] };
  }
  if (host.endsWith("teams.microsoft.com") || host.endsWith("teams.live.com") || host.endsWith("teams.cloud.microsoft")) {
    const m = url.pathname.match(/^\/meet\/(\d{10,17})/);
    if (m) return { platform: "teams", native_meeting_id: m[1], passcode: url.searchParams.get("p") ?? undefined };
    return { platform: "teams" }; // meetup-join links go to Vexa as meeting_url
  }
  if (host.endsWith("zoom.us") || host.endsWith("zoom.com") || host.endsWith("zoomgov.com")) {
    // The meeting number (/j/<n>, /wc/join/<n>, /wc/<n>/join) identifies the meeting for the
    // duplicate-bot guard (duplicate.ts). sendBot still hands Zoom links to Vexa as meeting_url.
    const m = url.pathname.match(/^\/(?:j|s|w|wc\/join|wc)\/(\d{9,11})(?:\/|$)/);
    return m ? { platform: "zoom", native_meeting_id: m[1] } : { platform: "zoom" };
  }
  return null;
}
