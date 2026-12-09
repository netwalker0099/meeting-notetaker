/**
 * Search across meetings: GET /api/search?q=&from=&to=&kind=transcript|notes|all&limit=
 *
 * Full text over the archived transcripts (one row per segment) and the current notes, with
 * websearch_to_tsquery('english') (quotes, OR, -exclusions), ranked by ts_rank_cd, grouped per
 * meeting. Snippets come from ts_headline and are returned already split into plain-text parts
 * with a `hit` flag, so the browser renders highlights without ever parsing HTML.
 *
 * Needs Postgres; without DATABASE_URL the route answers 503 and says so.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { db } from "./db.js";
import { PG } from "./storage.js";

export type SearchKind = "transcript" | "notes" | "all";

export interface SnippetPart {
  text: string;
  hit: boolean;
}

export interface SearchResult {
  meeting: { platform: string; native_meeting_id: string; id: number };
  title: string | null;
  start_time: string | null;
  end_time: string | null;
  status: string | null;
  score: number;
  transcript_hits: number;
  transcript: { seg_index: number; speaker: string | null; offset_s: number | null; at: string | null; snippet: SnippetPart[] }[];
  notes: { section: "summary" | "decisions" | "action_items"; snippet: SnippetPart[] }[];
}

// Private-use code points as highlight markers: they cannot collide with markup and are split out
// on the server, so nothing in a snippet is ever interpreted as HTML.
const START = "";
const STOP = "";
const HEADLINE = `StartSel=${START}, StopSel=${STOP}, MaxWords=28, MinWords=10, ShortWord=2, MaxFragments=2, FragmentDelimiter=" … "`;
const SEGMENTS_PER_MEETING = 3;

function parts(s: string): SnippetPart[] {
  const out: SnippetPart[] = [];
  let hit = false;
  let buf = "";
  for (const ch of s) {
    if (ch === START || ch === STOP) {
      if (buf) out.push({ text: buf, hit });
      buf = "";
      hit = ch === START;
    } else buf += ch;
  }
  if (buf) out.push({ text: buf, hit });
  return out;
}

function dateParam(v: unknown, endOfDay: boolean): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const s = v.trim();
  // Plain dates are whole local days on the server's clock; `to` includes the day it names.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T00:00:00`);
    if (endOfDay) d.setDate(d.getDate() + 1);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export async function search(params: {
  q: string;
  from: string | null;
  to: string | null;
  kind: SearchKind;
  limit: number;
  /** Owner addresses the caller may see (access.ts), or null for everything (admins, sign-in off). Unowned meetings match only null. */
  owners?: string[] | null;
}) {
  const t0 = performance.now();
  const q = db();
  const wantT = params.kind !== "notes";
  const wantN = params.kind !== "transcript";
  // Shared filter: date range on the meeting's start (falling back to when the row was created)
  // and the owners the caller may see.
  const filter = `
    m.platform = x.platform AND m.native_meeting_id = x.native_meeting_id AND m.vexa_id = x.vexa_id
    AND ($2::timestamptz IS NULL OR coalesce(m.start_time, m.created_at) >= $2)
    AND ($3::timestamptz IS NULL OR coalesce(m.start_time, m.created_at) < $3)
    AND ($7::text[] IS NULL OR m.owner_email = ANY($7::text[]))`;
  const args = [params.q, params.from, params.to];
  const owners = params.owners === undefined ? null : params.owners;

  // 1. Rank meetings: transcript hits (best segment plus a little for each further hit) and notes.
  const ranked = await q.query<{
    platform: string; native_meeting_id: string; vexa_id: number; title: string | null; start_time: string | null; end_time: string | null;
    status: string | null; t_hits: number; t_rank: number; n_rank: number;
  }>(
    `WITH query AS (SELECT websearch_to_tsquery('english', $1) AS tq),
     th AS (
       SELECT x.platform, x.native_meeting_id, x.vexa_id, count(*)::int AS hits, max(ts_rank_cd(x.tsv, query.tq)) AS best, sum(ts_rank_cd(x.tsv, query.tq)) AS total
         FROM transcripts x, query, meetings m
        WHERE $4 AND x.tsv @@ query.tq AND ${filter}
        GROUP BY 1, 2, 3
     ),
     nh AS (
       SELECT x.platform, x.native_meeting_id, x.vexa_id, ts_rank_cd(x.tsv, query.tq) AS rank
         FROM notes x, query, meetings m
        WHERE $5 AND x.tsv @@ query.tq AND ${filter}
     )
     SELECT m.platform, m.native_meeting_id, m.vexa_id, m.title, m.start_time, m.end_time, m.status,
            coalesce(th.hits, 0) AS t_hits, coalesce(th.best + 0.1 * least(th.total - th.best, 5), 0) AS t_rank, coalesce(nh.rank, 0) AS n_rank
       FROM meetings m
       LEFT JOIN th USING (platform, native_meeting_id, vexa_id)
       LEFT JOIN nh USING (platform, native_meeting_id, vexa_id)
      WHERE th.hits IS NOT NULL OR nh.rank IS NOT NULL
      ORDER BY coalesce(th.best + 0.1 * least(th.total - th.best, 5), 0) + coalesce(nh.rank, 0) * 2 DESC, m.start_time DESC NULLS LAST
      LIMIT $6`,
    [...args, wantT, wantN, params.limit, owners],
  );
  const results: SearchResult[] = ranked.rows.map((r) => ({
    meeting: { platform: r.platform, native_meeting_id: r.native_meeting_id, id: r.vexa_id },
    title: r.title,
    start_time: r.start_time,
    end_time: r.end_time,
    status: r.status,
    score: Number((r.t_rank + r.n_rank * 2).toFixed(4)),
    transcript_hits: r.t_hits,
    transcript: [],
    notes: [],
  }));
  if (!results.length) return { results, took_ms: Math.round(performance.now() - t0) };

  const keyOf = (p: string, n: string, id: number) => `${p}/${n}/${id}`;
  const byKey = new Map(results.map((r) => [keyOf(r.meeting.platform, r.meeting.native_meeting_id, r.meeting.id), r]));
  const refs = {
    p: results.map((r) => r.meeting.platform),
    n: results.map((r) => r.meeting.native_meeting_id),
    i: results.map((r) => r.meeting.id),
  };

  // 2. Best segments per meeting, with speaker, offset from the first segment and wall-clock time.
  if (wantT) {
    const segs = await q.query<{ platform: string; native_meeting_id: string; vexa_id: number; seg_index: number; speaker: string | null; offset_s: number | null; abs_start: string | null; snippet: string }>(
      `WITH query AS (SELECT websearch_to_tsquery('english', $1) AS tq),
       sel AS (SELECT * FROM unnest($2::text[], $3::text[], $4::int[]) AS s(platform, native_meeting_id, vexa_id)),
       hits AS (
         SELECT t.*, ts_rank_cd(t.tsv, query.tq) AS rank,
                row_number() OVER (PARTITION BY t.platform, t.native_meeting_id, t.vexa_id ORDER BY ts_rank_cd(t.tsv, query.tq) DESC, t.seg_index) AS rn
           FROM transcripts t JOIN sel USING (platform, native_meeting_id, vexa_id), query
          WHERE t.tsv @@ query.tq
       )
       SELECT h.platform, h.native_meeting_id, h.vexa_id, h.seg_index, h.speaker, h.abs_start,
              h.start_s - (SELECT min(start_s) FROM transcripts f WHERE f.platform = h.platform AND f.native_meeting_id = h.native_meeting_id AND f.vexa_id = h.vexa_id) AS offset_s,
              ts_headline('english', h.text, query.tq, '${HEADLINE}') AS snippet
         FROM hits h, query
        WHERE h.rn <= ${SEGMENTS_PER_MEETING}
        ORDER BY h.platform, h.native_meeting_id, h.vexa_id, h.rank DESC, h.seg_index`,
      [params.q, refs.p, refs.n, refs.i],
    );
    for (const s of segs.rows) {
      byKey.get(keyOf(s.platform, s.native_meeting_id, s.vexa_id))?.transcript.push({
        seg_index: s.seg_index,
        speaker: s.speaker,
        offset_s: s.offset_s === null ? null : Math.max(0, Math.round(s.offset_s)),
        at: s.abs_start,
        snippet: parts(s.snippet),
      });
    }
  }

  // 3. Which notes sections match, each with its own snippet.
  if (wantN) {
    const secs = await q.query<{ platform: string; native_meeting_id: string; vexa_id: number; section: "summary" | "decisions" | "action_items"; snippet: string }>(
      `WITH query AS (SELECT websearch_to_tsquery('english', $1) AS tq),
       sel AS (SELECT * FROM unnest($2::text[], $3::text[], $4::int[]) AS s(platform, native_meeting_id, vexa_id)),
       sections AS (
         SELECT n.platform, n.native_meeting_id, n.vexa_id, s.ord, s.section, s.body
           FROM notes n JOIN sel USING (platform, native_meeting_id, vexa_id)
           CROSS JOIN LATERAL (VALUES
             (1, 'summary', coalesce(n.body->>'summary', '')),
             (2, 'decisions', coalesce((SELECT string_agg(d, E'\\n') FROM jsonb_array_elements_text(coalesce(n.body->'decisions', '[]'::jsonb)) d), '')),
             (3, 'action_items', coalesce((SELECT string_agg(concat_ws(' ', a->>'text', a->>'owner', a->>'client_hint'), E'\\n') FROM jsonb_array_elements(coalesce(n.body->'action_items', '[]'::jsonb)) a), ''))
           ) AS s(ord, section, body)
       )
       SELECT s.platform, s.native_meeting_id, s.vexa_id, s.section, ts_headline('english', s.body, query.tq, '${HEADLINE}') AS snippet
         FROM sections s, query
        WHERE to_tsvector('english', s.body) @@ query.tq
        ORDER BY s.platform, s.native_meeting_id, s.vexa_id, s.ord`,
      [params.q, refs.p, refs.n, refs.i],
    );
    for (const s of secs.rows) {
      byKey.get(keyOf(s.platform, s.native_meeting_id, s.vexa_id))?.notes.push({ section: s.section, snippet: parts(s.snippet) });
    }
  }
  return { results, took_ms: Math.round(performance.now() - t0) };
}

export function registerSearchRoutes(app: FastifyInstance, deps: { owners?: (req: FastifyRequest) => Set<string> | "all" } = {}) {
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/search", async (req, reply) => {
    if (!PG) return reply.status(503).send({ error: "Search needs the Postgres store: set DATABASE_URL on the server (see README, Storage)." });
    const qs = req.query ?? {};
    const text = (qs.q ?? "").trim().slice(0, 300);
    const kind: SearchKind = qs.kind === "transcript" || qs.kind === "notes" ? qs.kind : "all";
    const limit = Math.min(100, Math.max(1, Number.parseInt(qs.limit ?? "", 10) || 25));
    const from = dateParam(qs.from, false);
    const to = dateParam(qs.to, true);
    if (qs.from && !from) return reply.status(400).send({ error: "from must be a date (YYYY-MM-DD) or an ISO timestamp" });
    if (qs.to && !to) return reply.status(400).send({ error: "to must be a date (YYYY-MM-DD) or an ISO timestamp" });
    if (!text) return { query: "", results: [], took_ms: 0 };
    const visible = deps.owners ? deps.owners(req) : "all";
    const owners = visible === "all" ? null : [...visible];
    const out = await search({ q: text, from, to, kind, limit, owners });
    return { query: text, kind, ...out };
  });
}
