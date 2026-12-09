import { actionItemKey } from "./action-items.js";
import type { MeetingCost, Notes, Segment, TranscriptDoc } from "./types.js";
import { speakerReport, type SpeakerReport } from "./speakers.js";

/**
 * Self-contained HTML export of a meeting, laid out as a document in the Chronograph palette
 * (web/client/src/styles.css): a wide main column with the notes (summary, decisions, action
 * items), the speaker analytics and the transcript merged into turns, beside a sticky sidebar
 * with the at-a-glance numbers, the participants with their share of the talk time and a table of
 * contents (no model or cost lines: the document is for the people in the meeting).
 * Below ~1000px the sidebar folds above the notes; print is
 * one column. No scripts, no external assets, so the file reads the same from a mail attachment.
 */

const PALETTE = ["#3b82f6", "#f59e0b", "#10b981", "#ec4899", "#8b5cf6", "#14b8a6", "#ef4444", "#eab308"];

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function fmtRel(sec: number): string {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

interface Turn {
  speaker: string;
  text: string;
  rel: number;
  endMs: number;
}

function mergeTurns(segments: Segment[], startMs: number, gapMs = 8000): Turn[] {
  const out: Turn[] = [];
  const sorted = [...segments].filter((s) => s.text.trim()).sort((a, b) => (a.absolute_start_time ?? "").localeCompare(b.absolute_start_time ?? "") || a.start - b.start);
  for (const s of sorted) {
    const spk = s.speaker || "Unknown";
    const t0 = s.absolute_start_time ? Date.parse(s.absolute_start_time) : s.start * 1000;
    const t1 = s.absolute_end_time ? Date.parse(s.absolute_end_time) : t0;
    const last = out[out.length - 1];
    if (last && last.speaker === spk && t0 - last.endMs <= gapMs) {
      last.text += " " + s.text.trim();
      last.endMs = t1;
    } else {
      out.push({ speaker: spk, text: s.text.trim(), rel: (t0 - startMs) / 1000, endMs: t1 });
    }
  }
  return out;
}

/** Transcript as merged turns with a relative timestamp, for plain-text consumers (webhooks, other tools). */
export function transcriptTurns(doc: TranscriptDoc): { speaker: string; text: string; stamp: string }[] {
  const segs = doc.segments ?? [];
  const startMs = doc.start_time ? Date.parse(doc.start_time) : segs[0]?.absolute_start_time ? Date.parse(segs[0].absolute_start_time) : 0;
  return mergeTurns(segs, startMs).map((t) => ({ speaker: t.speaker, text: t.text, stamp: fmtRel(t.rel) }));
}

const CONFIDENCE_MARK: Record<string, string> = { medium: "◐ medium confidence", low: "○ low confidence" };

/** `_cost` is accepted for call-site compatibility; the export no longer shows cost or model lines. */
export function renderExportHtml(doc: TranscriptDoc, title: string, notes: Notes | null, _cost: MeetingCost | null = null): string {
  const segs = doc.segments ?? [];
  const startMs = doc.start_time ? Date.parse(doc.start_time) : segs[0]?.absolute_start_time ? Date.parse(segs[0].absolute_start_time) : 0;
  const endMs = doc.end_time ? Date.parse(doc.end_time) : null;
  const turns = mergeTurns(segs, startMs);
  const speakers = [...new Set(turns.map((t) => t.speaker))];
  const color = (s: string) => PALETTE[speakers.indexOf(s) % PALETTE.length];
  const dateStr = startMs ? new Date(startMs).toLocaleString([], { dateStyle: "full", timeStyle: "short" }) : "";
  const duration = startMs && endMs ? fmtRel((endMs - startMs) / 1000) : "n/a";
  const words = turns.reduce((n, t) => n + t.text.split(/\s+/).length, 0);
  const report = speakerReport(doc, notes, actionItemKey);
  const swatch = (s: string, unknown = false) => (unknown ? "var(--mute)" : color(s));

  // ---- sidebar ----------------------------------------------------------------------------
  const tiles = [
    ["Duration", duration],
    ["Speakers", String(report.speakers.length || speakers.length)],
    ["Turns", turns.length.toLocaleString()],
    ["Words", words.toLocaleString()],
  ]
    .map(([k, v]) => `<div class="tile"><span class="k">${k}</span><span class="v">${v}</span></div>`)
    .join("");

  const participants = report.speakers.length
    ? report.speakers
        .map(
          (s) =>
            `<li><span class="who"><i style="background:${swatch(s.name, s.unknown)}"></i>${esc(s.name)}</span><span class="share"><span class="bar"><i style="width:${(s.share * 100).toFixed(1)}%;background:${swatch(s.name, s.unknown)}"></i></span><span class="pct">${Math.round(s.share * 100)}%</span></span></li>`,
        )
        .join("")
    : speakers.map((s) => `<li><span class="who"><i style="background:${color(s)}"></i>${esc(s)}</span></li>`).join("");

  const contents: [string, string, number | null][] = [];
  if (notes?.summary) contents.push(["summary", "Summary", null]);
  if (notes?.decisions.length) contents.push(["decisions", "Decisions", notes.decisions.length]);
  if (notes) contents.push(["action-items", "Action items", notes.action_items.length]);
  if (report.speakers.length) contents.push(["speakers", "Speakers", report.speakers.length]);
  contents.push(["transcript", "Transcript", turns.length]);
  const toc = contents.map(([id, label, n]) => `<li><a href="#${id}">${label}${n === null ? "" : `<span class="count">${n}</span>`}</a></li>`).join("");

  const aside = `<aside>
  <div class="tiles">${tiles}</div>
  <section class="side">
    <h3>Participants</h3>
    <ul class="people">${participants}</ul>
  </section>
  <nav class="side toc">
    <h3>Contents</h3>
    <ul>${toc}</ul>
  </nav>
</aside>`;

  // ---- notes ------------------------------------------------------------------------------
  const items = notes?.action_items ?? [];
  const notesHtml = notes
    ? `<section class="card notes" id="notes">
  <h2>${notes.kind === "final" ? "Notes" : "Notes (in progress)"}</h2>
  <div class="cols">
  ${notes.summary ? `<div><h3 id="summary">Summary</h3><p class="summary">${esc(notes.summary)}</p></div>` : ""}
  ${notes.decisions.length ? `<div><h3 id="decisions">Decisions<span class="count">${notes.decisions.length}</span></h3><ol class="decisions">${notes.decisions.map((d) => `<li>${esc(d)}</li>`).join("")}</ol></div>` : ""}
  </div>
  <h3 id="action-items">Action items${items.length ? `<span class="count">${items.length}</span>` : ""}</h3>
  ${
    items.length
      ? `<ul class="items">${items
          .map((a) => {
            const tags = [
              `<b>${esc(a.owner ?? "Unassigned")}</b>`,
              a.due ? `due ${esc(a.due)}` : "",
              a.client_hint ? esc(a.client_hint) : "",
              CONFIDENCE_MARK[a.confidence] ?? "",
            ].filter(Boolean);
            return `<li class="${a.confidence}"><span>${esc(a.text)}</span><small>${tags.join(" · ")}</small></li>`;
          })
          .join("")}</ul>`
      : `<p class="mute">None captured.</p>`
  }
</section>`
    : "";

  // ---- transcript -------------------------------------------------------------------------
  const body = turns
    .map(
      (t) =>
        `<div class="turn"><div class="meta"><span class="t">${fmtRel(t.rel)}</span><span class="name" style="color:${color(t.speaker)}">${esc(t.speaker)}</span></div><p>${esc(t.text)}</p></div>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: dark;
    --font:"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", "Segoe UI", system-ui, sans-serif;
    --mono:"IBM Plex Mono", ui-monospace, Consolas, monospace;
    --page:#1b1a19; --surface:#242321; --surface-2:#2b2a28; --ink:#f5f3ef; --ink-2:#cfc9c1; --mute:#9a948c;
    --line:#3a3836; --line-2:#4a4744; --chip:rgba(255,255,255,.07); --amber:#f2b134; --shadow:0 2px 12px rgba(0,0,0,.25) }
  @media (prefers-color-scheme: light) { :root { color-scheme: light;
    --page:#f5f5f7; --surface:#fff; --surface-2:#f5f5f7; --ink:#0b1d3a; --ink-2:#3b4a5e; --mute:#6e7681;
    --line:#e6e9ee; --line-2:#cfd6de; --chip:#eef1f5; --shadow:0 2px 14px rgba(11,29,58,.06) } }
  * { box-sizing:border-box }
  body { margin:0; background:var(--page); color:var(--ink); font:15px/1.55 var(--font); -webkit-font-smoothing:antialiased }
  a { color:inherit; text-decoration:none }
  .page { max-width:1400px; margin:0 auto; padding:40px 32px 96px }
  header.top { padding-bottom:20px; margin-bottom:28px; border-bottom:1px solid var(--line) }
  h1 { font-size:30px; line-height:1.15; font-weight:600; letter-spacing:-0.02em; margin:0 0 6px }
  .sub { color:var(--mute); font-size:14px; margin:0 }
  .grid { display:grid; grid-template-columns:minmax(0,1fr) 300px; gap:28px; align-items:start }
  main { min-width:0 }
  aside { position:sticky; top:24px; max-height:calc(100vh - 48px); overflow:auto; display:flex; flex-direction:column; gap:16px; scrollbar-width:thin }
  h2 { font-size:17px; font-weight:600; letter-spacing:-0.01em; margin:0 0 14px }
  h3 { font-size:11.5px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--mute); margin:20px 0 8px; display:flex; align-items:center; gap:8px }
  h2 + h3, .cols h3 { margin-top:0 }
  .count { font:500 11px/1 var(--mono); color:var(--ink-2); background:var(--chip); border-radius:999px; padding:3px 7px; letter-spacing:0; text-transform:none }
  .card { background:var(--surface); border:1px solid var(--line); border-radius:16px; padding:22px 24px; margin-bottom:24px; box-shadow:var(--shadow) }
  .mute { color:var(--mute) } .small { font-size:12px }
  /* sidebar */
  .tiles { display:grid; grid-template-columns:1fr 1fr; gap:10px }
  .tile { background:var(--surface); border:1px solid var(--line); border-radius:14px; padding:12px 14px; display:flex; flex-direction:column; gap:4px }
  .tile .k { font-size:11px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--mute) }
  .tile .v { font:500 20px/1.1 var(--mono); font-variant-numeric:tabular-nums; letter-spacing:-0.02em }
  .side { background:var(--surface); border:1px solid var(--line); border-radius:14px; padding:14px 16px }
  .side h3 { margin:0 0 10px }
  .side ul { list-style:none; margin:0; padding:0 }
  .people li { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:5px 0; font-size:13px }
  .who { display:inline-flex; align-items:center; gap:8px; min-width:0 }
  .who i { width:9px; height:9px; border-radius:50%; flex:none; display:inline-block }
  .share { display:flex; align-items:center; gap:8px; flex:none }
  .bar { width:84px; height:5px; border-radius:3px; background:var(--line); overflow:hidden; display:inline-block }
  .bar i { display:block; height:100% }
  .pct { font:12px var(--mono); font-variant-numeric:tabular-nums; color:var(--ink-2); width:32px; text-align:right }
  .toc li a { display:flex; justify-content:space-between; align-items:center; padding:6px 0; font-size:13px; border-top:1px solid var(--line) }
  .toc li:first-child a { border-top:0 }
  .toc li a:hover { color:var(--ink-2) }
  /* notes */
  .cols { display:grid; grid-template-columns:repeat(auto-fit, minmax(380px, 1fr)); gap:20px 32px }
  .cols h3 { margin-top:0 }
  .summary { max-width:78ch; margin:0; font-size:15.5px; line-height:1.6 }
  .decisions { margin:0; padding-left:22px; max-width:78ch } .decisions li { margin:0 0 6px; padding-left:4px }
  .items { list-style:none; padding:0; margin:0; display:grid; grid-template-columns:repeat(auto-fill, minmax(340px, 1fr)); gap:10px }
  .items li { padding:10px 14px; border:1px solid var(--line); border-radius:12px; background:var(--surface-2); display:flex; flex-direction:column; gap:4px; font-size:14px }
  .items li small { color:var(--mute); font-size:12px } .items li small b { color:var(--ink-2); font-weight:600 }
  .items li.medium small { color:var(--amber) } .items li.medium small b { color:var(--amber) }
  /* speakers */
  .spk table { width:100%; border-collapse:collapse; font-size:13px }
  .spk th { font-size:11px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--mute); text-align:left; padding:0 10px 8px 0 }
  .spk td { padding:7px 10px 7px 0; border-top:1px solid var(--line); vertical-align:middle }
  .spk .num { text-align:right; font-family:var(--mono); font-variant-numeric:tabular-nums; white-space:nowrap; font-size:12.5px }
  .spk td .bar { width:100%; min-width:80px; height:6px }
  .commit { display:grid; grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); gap:10px 24px }
  .commit h4 { font-size:14px; font-weight:600; margin:0 0 6px; display:flex; align-items:center; gap:8px }
  .commit ul { margin:0; padding-left:18px; font-size:13.5px } .commit li { margin:0 0 4px } .commit small { color:var(--mute); font-size:12px }
  /* transcript */
  .transcript h2 { display:flex; align-items:center; gap:10px }
  .turn { display:grid; grid-template-columns:160px minmax(0,1fr); gap:0 20px; padding:10px 0; border-bottom:1px solid var(--line) }
  .turn:last-child { border-bottom:0 }
  .meta { font-size:13px; line-height:1.5; padding-top:2px }
  .meta .t { color:var(--mute); font-family:var(--mono); font-variant-numeric:tabular-nums; display:block; font-size:12px }
  .meta .name { font-weight:600 }
  .turn p { margin:0; max-width:90ch; color:var(--ink-2) }
  @media (max-width:1000px) {
    .grid { display:flex; flex-direction:column; align-items:stretch }
    aside { order:-1; position:static; max-height:none; display:grid; grid-template-columns:1fr 1fr; gap:12px }
    .tiles { grid-column:1 / -1; grid-template-columns:repeat(4, 1fr) }
    .toc { display:none }
  }
  @media (max-width:640px) {
    .page { padding:24px 16px 64px } aside { grid-template-columns:1fr } .tiles { grid-template-columns:1fr 1fr }
    .turn { grid-template-columns:1fr; gap:2px } .meta .t { display:inline; margin-right:10px } .items { grid-template-columns:1fr }
  }
  @media print {
    :root { color-scheme:light; --page:#fff; --surface:#fff; --surface-2:#fff; --ink:#000; --ink-2:#222; --mute:#555; --line:#ccc; --chip:#eee; --shadow:none }
    .page { padding:0; max-width:none } .grid { display:block } aside { position:static; max-height:none; display:block } .toc { display:none }
    .card, .side, .tile { border-color:#ccc; box-shadow:none; page-break-inside:avoid } .turn, .items li { break-inside:avoid }
  }
</style></head>
<body><div class="page">
<header class="top">
  <h1>${esc(title)}</h1>
  <p class="sub">${esc(dateStr)}</p>
</header>
<div class="grid">
<main>
${notesHtml}
${speakersHtml(report, color)}
<section class="card transcript" id="transcript">
<h2>Transcript<span class="count">${turns.length}</span></h2>
${body}
</section>
</main>
${aside}
</div>
</div></body></html>
`;
}

function fmtMin(sec: number): string {
  if (sec < 60) return `${Math.round(sec)} s`;
  const m = sec / 60;
  return `${m < 10 ? m.toFixed(1) : Math.round(m)} min`;
}

/** "Speakers" table and "Commitments by person" (speakers.ts), placed after the notes. */
function speakersHtml(r: SpeakerReport, color: (s: string) => string): string {
  if (r.speakers.length === 0) return "";
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const rows = r.speakers
    .map(
      (s) =>
        `<tr><td><span class="who"><i style="background:${s.unknown ? "var(--mute)" : color(s.name)}"></i>${esc(s.name)}</span></td><td><span class="bar"><i style="width:${(s.share * 100).toFixed(1)}%;background:${s.unknown ? "var(--mute)" : color(s.name)}"></i></span></td><td class="num">${pct(s.share)}</td><td class="num">${fmtMin(s.talk_sec)}</td><td class="num">${s.turns}</td><td class="num">${fmtMin(s.longest_turn_sec)}</td><td class="num">${s.interrupted_others}</td><td class="num">${s.interrupted}</td></tr>`,
    )
    .join("");
  const t = r.totals;
  const commitments = r.commitments.length
    ? `<h3>Commitments by person<span class="count">${r.commitments.reduce((n, g) => n + g.items.length, 0)}</span></h3><div class="commit">${r.commitments
        .map(
          (g) =>
            `<div><h4>${esc(g.person)} <span class="count">${g.items.length}</span></h4><ul>${g.items
              .map((i) => `<li>${esc(i.text)}${i.due ? ` <small>· due ${esc(i.due)}</small>` : ""}${g.speaker === null && i.owner ? ` <small>· owner: ${esc(i.owner)}</small>` : ""}</li>`)
              .join("")}</ul></div>`,
        )
        .join("")}</div>${r.notes_kind === "rolling" ? `<p class="mute small">From in-progress notes.</p>` : ""}`
    : "";
  return `<section class="card spk" id="speakers">
  <h2>Speakers</h2>
  <table><thead><tr><th>Speaker</th><th>Share</th><th></th><th class="num">Talk</th><th class="num">Turns</th><th class="num">Longest</th><th class="num">Interrupts</th><th class="num">Interrupted</th></tr></thead><tbody>${rows}</tbody></table>
  <p class="mute small" style="margin:10px 0 0">${t.speakers} speaker${t.speakers === 1 ? "" : "s"} · ${fmtMin(t.talk_sec)} of talk over ${fmtMin(t.span_sec)} · ${pct(t.silence_share)} silence · ${t.interruptions} interruption${t.interruptions === 1 ? "" : "s"}. ${esc(t.balance.note)} From captions, so indicative.</p>
  ${commitments}
</section>`;
}
