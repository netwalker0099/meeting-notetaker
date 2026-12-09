/**
 * Mail the meeting export at the end of a call, through Microsoft Graph as the app itself:
 * POST /v1.0/users/{from}/sendMail (application permission Mail.Send, admin consent). Graph
 * answers 202 Accepted with no body. A sendMail request carrying attachments must stay under
 * 4 MB in total; larger exports fail here with a clear detail instead of a silent truncation.
 */
import type { MeetingCost, Notes } from "./types.js";

export const MAX_REQUEST_BYTES = 4 * 1024 * 1024 - 64 * 1024; // keep a margin under Graph's 4 MB

const EMAIL = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Valid, de-duplicated (case-insensitive) recipients from the sender and the always-to list. */
export function mailRecipients(sentByEmail: string | null | undefined, alwaysTo: string | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [sentByEmail ?? "", ...(alwaysTo ?? "").split(/[,;]/)]) {
    const a = raw.trim();
    if (!a || !EMAIL.test(a) || seen.has(a.toLowerCase())) continue;
    seen.add(a.toLowerCase());
    out.push(a);
  }
  return out;
}

/** "Weekly sync" -> "Weekly sync.html"; characters Windows or mail clients dislike are dropped. */
export function attachmentName(title: string): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100) || "meeting";
  return `${base}.html`;
}

export function mailSubject(title: string, date: string): string {
  return `Meeting notes: ${title.replace(/[\r\n]+/g, " ").trim()} (${date})`;
}

/** The short block above the attachment: summary, counts, cost. Everything escaped. */
export function mailSummaryHtml(args: { title: string; dateLabel: string; lengthLabel: string; notes: Notes | null; cost: MeetingCost | null; url: string }): string {
  const { title, dateLabel, lengthLabel, notes, cost, url } = args;
  const row = (k: string, v: string) => `<tr><td style="padding:2px 16px 2px 0;color:#6b6862">${esc(k)}</td><td style="padding:2px 0">${esc(v)}</td></tr>`;
  const rows = [
    row("When", dateLabel),
    row("Length", lengthLabel),
    row("Decisions", String(notes?.decisions.length ?? 0)),
    row("Action items", String(notes?.action_items.length ?? 0)),
    row("Claude cost", cost ? `$${cost.usd.toFixed(4)}` : "$0.0000"),
  ].join("");
  const summary = notes?.summary
    ? `<p style="margin:12px 0">${esc(notes.summary)}</p>`
    : `<p style="margin:12px 0;color:#6b6862">${notes ? "Final notes were not written for this call; the attachment has the action items captured while it ran." : "No notes were written for this call; the attachment has the transcript."}</p>`;
  return `<div style="font-family:Segoe UI,system-ui,sans-serif;font-size:14px;line-height:1.5;color:#1c1b19">
<p style="margin:0 0 4px;font-size:16px;font-weight:600">${esc(title)}</p>
<table style="border-collapse:collapse;font-size:13px">${rows}</table>
${summary}
<p style="margin:12px 0 0;font-size:13px">The full notes and transcript are attached (open the .html file in a browser). <a href="${esc(url)}">Open in Meeting Notetaker</a></p>
<p style="margin:12px 0 0;font-size:12px;color:#6b6862">Sent automatically by Meeting Notetaker at the end of the call.</p>
</div>`;
}

export interface MailPayloadInput {
  to: string[];
  subject: string;
  html: string;
  attachment: { name: string; html: string };
}

/** Graph sendMail body (https://learn.microsoft.com/graph/api/user-sendmail). */
export function buildMailPayload(input: MailPayloadInput): Record<string, unknown> {
  return {
    message: {
      subject: input.subject,
      body: { contentType: "HTML", content: input.html },
      toRecipients: input.to.map((address) => ({ emailAddress: { address } })),
      attachments: [
        {
          "@odata.type": "#microsoft.graph.fileAttachment",
          name: input.attachment.name,
          contentType: "text/html",
          contentBytes: Buffer.from(input.attachment.html, "utf8").toString("base64"),
        },
      ],
    },
    saveToSentItems: true,
  };
}

export type GraphFetch = (path: string, init?: RequestInit) => Promise<Response>;

/** Send through Graph as `from` (a mailbox UPN or object id). */
export async function sendMail(graph: GraphFetch, from: string, payload: Record<string, unknown>): Promise<{ ok: boolean; status: number; detail: string }> {
  const body = JSON.stringify(payload);
  const bytes = Buffer.byteLength(body);
  if (bytes > MAX_REQUEST_BYTES) return { ok: false, status: 413, detail: `export too large to attach (${(bytes / 1048576).toFixed(1)} MB, Graph limit 4 MB)` };
  const res = await graph(`/v1.0/users/${encodeURIComponent(from)}/sendMail`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (res.ok) return { ok: true, status: res.status, detail: "" };
  let msg = "";
  try {
    const j = (await res.json()) as { error?: { code?: string; message?: string } };
    msg = [j.error?.code, j.error?.message].filter(Boolean).join(": ");
  } catch {
    /* no JSON body */
  }
  return { ok: false, status: res.status, detail: `HTTP ${res.status}${msg ? `: ${msg.slice(0, 200)}` : ""}` };
}
