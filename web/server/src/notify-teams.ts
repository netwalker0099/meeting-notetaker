/**
 * Teams channel post at the end of a call, through a Power Automate workflow ("When a Teams
 * webhook request is received" → "Post card in a chat or channel"), the replacement for the retired
 * Office 365 connectors. The workflow expects the same envelope the old incoming webhooks took: a
 * `message` with one Adaptive Card attachment.
 *
 * Everything that comes from notes or titles is plain text by the time it reaches the card: HTML
 * tags are stripped, angle brackets replaced, and Markdown links/images neutralised (TextBlock
 * renders a Markdown subset), so a transcript cannot put markup or links into the channel.
 */
import type { ActionItem } from "./types.js";

export interface TeamsCardInput {
  title: string;
  /** ISO start time of the call. */
  start_time: string | null;
  /** Length in minutes, or null when unknown. */
  minutes: number | null;
  sent_by: { name: string; email: string } | null;
  summary: string | null;
  action_items: ActionItem[];
  decisions_count: number;
  /** Link to the meeting in the web UI. */
  url: string;
  notes_kind: "rolling" | "final" | null;
}

export const SUMMARY_MAX = 600;
export const ITEMS_MAX = 8;

/** Plain text for an Adaptive Card TextBlock: no HTML, no Markdown links or images, trimmed to `max`. */
export function cardText(s: string | null | undefined, max = 300): string {
  let t = String(s ?? "")
    .replace(/<[^>]*>/g, "") // tags
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/!\[/g, "[") // images
    .replace(/\]\s*\(/g, "] (") // [text](url) links
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length > max) t = t.slice(0, Math.max(0, max - 1)).replace(/\s+\S*$/, "") + "…";
  return t;
}

export function fmtLength(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes)) return "length unknown";
  const m = Math.round(minutes);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

export function fmtDate(iso: string | null, timeZone?: string): string {
  if (!iso) return "date unknown";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "date unknown";
  return d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone });
}

/** The webhook body: `{ type: "message", attachments: [ { contentType, content: AdaptiveCard 1.4 } ] }`. */
export function buildTeamsPayload(input: TeamsCardInput, timeZone?: string): Record<string, unknown> {
  const facts: { title: string; value: string }[] = [
    { title: "When", value: fmtDate(input.start_time, timeZone) },
    { title: "Length", value: fmtLength(input.minutes) },
  ];
  if (input.sent_by) facts.push({ title: "Sent by", value: cardText(input.sent_by.name || input.sent_by.email, 80) });
  if (input.decisions_count) facts.push({ title: "Decisions", value: String(input.decisions_count) });

  const body: Record<string, unknown>[] = [
    { type: "TextBlock", text: cardText(input.title, 120) || "Meeting", weight: "Bolder", size: "Medium", wrap: true },
    { type: "FactSet", facts },
  ];
  if (input.summary) {
    body.push({ type: "TextBlock", text: "Summary", weight: "Bolder", spacing: "Medium", wrap: true });
    body.push({ type: "TextBlock", text: cardText(input.summary, SUMMARY_MAX), wrap: true });
  } else if (input.notes_kind !== "final") {
    body.push({ type: "TextBlock", text: "Final notes are not available for this call.", isSubtle: true, wrap: true });
  }
  const items = input.action_items.slice(0, ITEMS_MAX);
  if (items.length) {
    body.push({ type: "TextBlock", text: `Action items (${input.action_items.length})`, weight: "Bolder", spacing: "Medium", wrap: true });
    for (const it of items) {
      body.push({
        type: "ColumnSet",
        spacing: "Small",
        columns: [
          { type: "Column", width: "stretch", items: [{ type: "TextBlock", text: `• ${cardText(it.text, 200)}`, wrap: true }] },
          { type: "Column", width: "auto", items: [{ type: "TextBlock", text: cardText(it.owner ?? "Unassigned", 40), isSubtle: true, wrap: true }] },
        ],
      });
    }
    if (input.action_items.length > ITEMS_MAX) body.push({ type: "TextBlock", text: `and ${input.action_items.length - ITEMS_MAX} more in Meeting Notetaker`, isSubtle: true, wrap: true });
  }

  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          msteams: { width: "Full" },
          body,
          actions: [{ type: "Action.OpenUrl", title: "Open in Meeting Notetaker", url: input.url }],
        },
      },
    ],
  };
}

/** POST the card to the workflow URL. Power Automate answers 202 Accepted. */
export async function postTeams(url: string, payload: unknown, fetcher: typeof fetch = fetch): Promise<{ ok: boolean; status: number; detail: string }> {
  const res = await fetcher(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(20_000) });
  const text = res.ok ? "" : (await res.text().catch(() => "")).slice(0, 200);
  return { ok: res.ok, status: res.status, detail: res.ok ? `posted (HTTP ${res.status})` : `HTTP ${res.status}${text ? `: ${text}` : ""}` };
}
