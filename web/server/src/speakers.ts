import type { FastifyInstance } from "fastify";
import { refKey, type MeetingRef } from "./ref.js";
import type { ActionItem, Notes, Segment, TranscriptDoc } from "./types.js";

/**
 * Speaker analytics over a transcript (pure functions, plus registerSpeakerRoutes at the end).
 *
 * Everything here is computed from caption segments, so speaker attribution is whatever the
 * meeting platform's captions said: numbers are indicative, not a stopwatch. The heuristics:
 *
 *  - Cleaning. Empty segments are dropped; a missing, blank or "unknown" speaker becomes "Unknown".
 *    Times come from absolute_start/end_time when every segment has them, else from start/end
 *    (seconds). end < start is clamped to start. Duplicates (same segment_id, or same speaker and
 *    same text starting within 1 s) are kept once. Segments are sorted by start, so out-of-order
 *    delivery does not matter.
 *  - Talk time is the union of a speaker's segment intervals (overlapping or duplicated captions of
 *    one speaker are not counted twice). Share = talk time / sum of everyone's talk time, so shares
 *    add up to 100%. Total talk time is the union across all speakers (time anyone was talking);
 *    silence share = 1 - that / transcript span (first segment start to last segment end).
 *  - A turn is a run of consecutive segments (in start order) by one speaker with gaps of at most
 *    `turnGapSec` (8 s, as in the export). Turn length = last end - first start. The longest
 *    monologue is the longest turn.
 *  - Interruption: a turn by speaker B counts as B interrupting A when the previous turn was A's, A's
 *    turn had lasted at least `interruptMinPrevSec` (5 s) by the time B started, B started before
 *    A's turn ended or within `interruptGraceSec` (0.5 s) after it, B's turn has at least
 *    `interruptMinWords` (3) words (so "yeah", "mm-hmm" do not count) and A speaks again within
 *    `interruptResumeSec` (30 s) of B starting (A had not finished). "Unknown" never counts on
 *    either side. Captions lag and overlap, so this undercounts quick back-and-forth and can
 *    count an eager hand-over as an interruption.
 */

export const UNKNOWN = "Unknown";

export interface SpeakerOptions {
  /** Meeting start (ms since epoch); times are reported relative to it. Defaults to the first segment. */
  startMs?: number | null;
  turnGapSec?: number;
  interruptGraceSec?: number;
  interruptMinPrevSec?: number;
  interruptMinWords?: number;
  interruptResumeSec?: number;
}

export interface SpeakerStats {
  name: string;
  /** True for the catch-all row of segments without a usable speaker. */
  unknown: boolean;
  talk_sec: number;
  /** 0..1 of the summed talk time of all rows. */
  share: number;
  turns: number;
  words: number;
  avg_turn_sec: number;
  longest_turn_sec: number;
  /** Seconds from meeting start at which the longest turn began. */
  longest_turn_at_sec: number;
  /** Times this speaker was interrupted. */
  interrupted: number;
  /** Times this speaker interrupted someone else. */
  interrupted_others: number;
  first_heard_sec: number;
  last_heard_sec: number;
}

export interface SpeakerTotals {
  /** Union of all talk: seconds in which at least one person was talking. */
  talk_sec: number;
  /** Sum of per-speaker talk time; above talk_sec by the amount of crosstalk. */
  speaker_sec: number;
  /** First segment start to last segment end. */
  span_sec: number;
  silence_share: number;
  overlap_sec: number;
  /** Named speakers (the Unknown row is not counted). */
  speakers: number;
  turns: number;
  words: number;
  interruptions: number;
  balance: Balance;
}

export interface Balance {
  /** Normalised entropy of named speakers' shares: 1 = perfectly even, 0 = one voice. Null below two speakers. */
  index: number | null;
  label: "even" | "uneven" | "dominated" | "single" | "none";
  most: { name: string; share: number } | null;
  least: { name: string; share: number } | null;
  note: string;
}

interface Clean {
  speaker: string;
  t0: number; // seconds from origin
  t1: number;
  words: number;
}

interface Turn {
  speaker: string;
  t0: number;
  t1: number;
  words: number;
}

export function normSpeaker(s: string | null | undefined): string {
  const t = (s ?? "").trim().replace(/\s+/g, " ");
  if (!t || /^(unknown|unknown speaker|speaker unknown|null|undefined|\?+)$/i.test(t)) return UNKNOWN;
  return t;
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Clean, de-duplicate and order segments; times in seconds from the origin. */
export function cleanSegments(segments: Segment[], startMs?: number | null): Clean[] {
  const live = segments.filter((s) => s && typeof s.text === "string" && s.text.trim());
  const useAbs = live.length > 0 && live.every((s) => s.absolute_start_time && Number.isFinite(Date.parse(s.absolute_start_time)));
  const rawStart = (s: Segment) => (useAbs ? Date.parse(s.absolute_start_time!) / 1000 : Number(s.start));
  const rawEnd = (s: Segment) => {
    const e = useAbs ? (s.absolute_end_time ? Date.parse(s.absolute_end_time) / 1000 : NaN) : Number(s.end);
    return Number.isFinite(e) ? e : rawStart(s);
  };
  const usable = live.filter((s) => Number.isFinite(rawStart(s)));
  // Same segment_id twice: keep the last one delivered (Vexa upserts by id).
  const byId = new Map<string, Segment>();
  usable.forEach((s, i) => byId.set(s.segment_id ?? `#${i}`, s));
  const rows = [...byId.values()]
    .map((s) => {
      const a = rawStart(s);
      return { speaker: normSpeaker(s.speaker), a, b: Math.max(a, rawEnd(s)), text: s.text.trim().toLowerCase().replace(/\s+/g, " "), words: countWords(s.text) };
    })
    .sort((x, y) => x.a - y.a || x.b - y.b);
  if (rows.length === 0) return [];
  const origin = startMs != null && Number.isFinite(startMs) && useAbs ? startMs / 1000 : rows[0].a;
  const out: Clean[] = [];
  const recent: typeof rows = [];
  for (const r of rows) {
    // Duplicate caption: same speaker, same text, starting within 1 s of an earlier copy.
    while (recent.length && r.a - recent[0].a > 1) recent.shift();
    if (recent.some((p) => p.speaker === r.speaker && p.text === r.text)) continue;
    recent.push(r);
    out.push({ speaker: r.speaker, t0: Math.max(0, r.a - origin), t1: Math.max(0, r.b - origin), words: r.words });
  }
  return out;
}

/** Length of the union of [t0, t1] intervals. */
export function unionSeconds(iv: { t0: number; t1: number }[]): number {
  const sorted = [...iv].sort((a, b) => a.t0 - b.t0);
  let total = 0;
  let curA = -Infinity;
  let curB = -Infinity;
  for (const { t0, t1 } of sorted) {
    if (t0 > curB) {
      if (curB > curA) total += curB - curA;
      curA = t0;
      curB = t1;
    } else if (t1 > curB) curB = t1;
  }
  if (curB > curA) total += curB - curA;
  return total;
}

export function toTurns(clean: Clean[], gapSec = 8): Turn[] {
  const turns: Turn[] = [];
  for (const c of clean) {
    const last = turns[turns.length - 1];
    if (last && last.speaker === c.speaker && c.t0 - last.t1 <= gapSec) {
      last.t1 = Math.max(last.t1, c.t1);
      last.words += c.words;
    } else turns.push({ speaker: c.speaker, t0: c.t0, t1: c.t1, words: c.words });
  }
  return turns;
}

export interface Interruption {
  by: string;
  of: string;
  at_sec: number;
}

export function findInterruptions(turns: Turn[], opts: SpeakerOptions = {}): Interruption[] {
  const grace = opts.interruptGraceSec ?? 0.5;
  const minPrev = opts.interruptMinPrevSec ?? 5;
  const minWords = opts.interruptMinWords ?? 3;
  const resume = opts.interruptResumeSec ?? 30;
  const out: Interruption[] = [];
  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1];
    const cur = turns[i];
    if (prev.speaker === cur.speaker || prev.speaker === UNKNOWN || cur.speaker === UNKNOWN) continue;
    if (cur.t0 > prev.t1 + grace) continue; // a pause first: a normal hand-over
    if (cur.t0 - prev.t0 < minPrev) continue; // A had barely started
    if (cur.words < minWords) continue; // backchannel
    const resumed = turns.slice(i + 1).some((t) => t.speaker === prev.speaker && t.t0 - cur.t0 <= resume);
    if (!resumed) continue;
    out.push({ by: cur.speaker, of: prev.speaker, at_sec: cur.t0 });
  }
  return out;
}

const round = (n: number, d = 1) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : 0);

export function speakerStats(segments: Segment[], opts: SpeakerOptions = {}): { speakers: SpeakerStats[]; totals: SpeakerTotals } {
  const clean = cleanSegments(segments, opts.startMs);
  const turns = toTurns(clean, opts.turnGapSec ?? 8);
  const ints = findInterruptions(turns, opts);
  const names = [...new Set(clean.map((c) => c.speaker))];

  const rows = names.map((name) => {
    const mine = clean.filter((c) => c.speaker === name);
    const myTurns = turns.filter((t) => t.speaker === name);
    const longest = myTurns.reduce((best, t) => (t.t1 - t.t0 > best.t1 - best.t0 ? t : best), myTurns[0]);
    return {
      name,
      unknown: name === UNKNOWN,
      talk_sec: unionSeconds(mine),
      turns: myTurns.length,
      words: mine.reduce((n, c) => n + c.words, 0),
      avg_turn_sec: myTurns.reduce((n, t) => n + (t.t1 - t.t0), 0) / Math.max(1, myTurns.length),
      longest_turn_sec: longest.t1 - longest.t0,
      longest_turn_at_sec: longest.t0,
      interrupted: ints.filter((x) => x.of === name).length,
      interrupted_others: ints.filter((x) => x.by === name).length,
      first_heard_sec: Math.min(...mine.map((c) => c.t0)),
      last_heard_sec: Math.max(...mine.map((c) => c.t1)),
    };
  });
  const speakerSec = rows.reduce((n, r) => n + r.talk_sec, 0);
  const talk = unionSeconds(clean);
  const span = clean.length ? Math.max(...clean.map((c) => c.t1)) - clean[0].t0 : 0;

  const speakers: SpeakerStats[] = rows
    .map((r) => ({
      ...r,
      share: speakerSec > 0 ? r.talk_sec / speakerSec : 0,
    }))
    // Biggest talker first; the Unknown row always last.
    .sort((a, b) => Number(a.unknown) - Number(b.unknown) || b.talk_sec - a.talk_sec || a.name.localeCompare(b.name))
    .map((r) => ({
      ...r,
      talk_sec: round(r.talk_sec),
      share: round(r.share, 4),
      avg_turn_sec: round(r.avg_turn_sec),
      longest_turn_sec: round(r.longest_turn_sec),
      longest_turn_at_sec: round(r.longest_turn_at_sec),
      first_heard_sec: round(r.first_heard_sec),
      last_heard_sec: round(r.last_heard_sec),
    }));

  return {
    speakers,
    totals: {
      talk_sec: round(talk),
      speaker_sec: round(speakerSec),
      span_sec: round(span),
      silence_share: span > 0 ? round(Math.max(0, 1 - talk / span), 4) : 0,
      overlap_sec: round(Math.max(0, speakerSec - talk)),
      speakers: speakers.filter((s) => !s.unknown).length,
      turns: turns.length,
      words: clean.reduce((n, c) => n + c.words, 0),
      interruptions: ints.length,
      balance: balanceOf(speakers),
    },
  };
}

/** How evenly named speakers shared the floor. Shares are renormalised over named speakers only. */
export function balanceOf(speakers: Pick<SpeakerStats, "name" | "unknown" | "talk_sec">[]): Balance {
  const named = speakers.filter((s) => !s.unknown && s.talk_sec > 0);
  const sum = named.reduce((n, s) => n + s.talk_sec, 0);
  if (named.length === 0 || sum <= 0) return { index: null, label: "none", most: null, least: null, note: "No named speakers heard yet." };
  const shares = named.map((s) => ({ name: s.name, share: s.talk_sec / sum })).sort((a, b) => b.share - a.share);
  const most = { name: shares[0].name, share: round(shares[0].share, 4) };
  if (named.length === 1) return { index: null, label: "single", most, least: null, note: `Only ${most.name} was heard.` };
  const least = { name: shares[shares.length - 1].name, share: round(shares[shares.length - 1].share, 4) };
  const entropy = -shares.reduce((n, s) => n + (s.share > 0 ? s.share * Math.log(s.share) : 0), 0);
  const index = round(entropy / Math.log(shares.length), 3);
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const label: Balance["label"] = shares[0].share >= 0.6 ? "dominated" : index >= 0.85 ? "even" : "uneven";
  const note =
    label === "dominated"
      ? `Dominated by ${most.name} (${pct(most.share)} of talk time); ${least.name} spoke least (${pct(least.share)}).`
      : label === "even"
        ? `Evenly shared: most ${most.name} (${pct(most.share)}), least ${least.name} (${pct(least.share)}).`
        : `Uneven: ${most.name} spoke most (${pct(most.share)}), ${least.name} least (${pct(least.share)}).`;
  return { index, label, most, least, note };
}

// ---- who committed to what ------------------------------------------------

export const UNASSIGNED = "Unassigned / not a speaker";

export interface CommitmentItem {
  key: string;
  text: string;
  owner: string | null;
  due: string | null;
  client: string | null;
  confidence: ActionItem["confidence"];
}

export interface CommitmentGroup {
  /** Speaker name, or UNASSIGNED. */
  person: string;
  speaker: string | null;
  /** How the owner text matched the speaker (strongest match among the group's items). */
  matched_by: "exact" | "name" | "initials" | null;
  items: CommitmentItem[];
}

function fold(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

/** "Smith, John (Example Corp)" -> ["john", "smith"]; "J. Smith" -> ["j", "smith"]. */
export function nameTokens(name: string): string[] {
  let s = fold(name).replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const comma = s.split(",");
  if (comma.length === 2 && comma[0].trim() && comma[1].trim() && !/\s/.test(comma[1].trim())) s = `${comma[1]} ${comma[0]}`;
  return s
    .replace(/[^a-z0-9'\s.-]/g, " ")
    .split(/[\s.]+/)
    .map((t) => t.replace(/^['-]+|['-]+$/g, ""))
    .filter(Boolean);
}

function initials(tokens: string[]): string {
  return tokens.map((t) => t[0]).join("");
}

type MatchKind = "exact" | "name" | "initials";

/**
 * Match an action-item owner to one speaker. Tolerant, in order: exact (case and accents ignored),
 * name (every owner token matches a distinct speaker token, a one-letter token matching an initial:
 * "John", "john smith", "J. Smith", "Smith"), initials ("JS" against John Smith). A match must be
 * unique among speakers; an ambiguous owner ("John" with two Johns) stays unmatched.
 */
export function matchOwner(owner: string, speakers: string[]): { speaker: string; by: MatchKind } | null {
  const o = nameTokens(owner);
  if (o.length === 0) return null;
  const cands = speakers.map((s) => ({ s, t: nameTokens(s) })).filter((c) => c.t.length > 0);
  const exact = cands.filter((c) => c.t.join(" ") === o.join(" "));
  if (exact.length === 1) return { speaker: exact[0].s, by: "exact" };
  if (exact.length > 1) return null;
  const byName = cands.filter((c) => tokensMatch(o, c.t));
  if (byName.length === 1) return { speaker: byName[0].s, by: "name" };
  if (byName.length > 1) {
    // "John" against "John Smith" and "Johnny Ray": prefer a first-name hit if exactly one.
    const first = byName.filter((c) => o.length === 1 && c.t[0] === o[0]);
    return first.length === 1 ? { speaker: first[0].s, by: "name" } : null;
  }
  if (o.length === 1 && o[0].length >= 2 && o[0].length <= 4) {
    const byInit = cands.filter((c) => c.t.length >= 2 && initials(c.t) === o[0]);
    if (byInit.length === 1) return { speaker: byInit[0].s, by: "initials" };
  }
  return null;
}

/** Every owner token pairs with a distinct speaker token, in order; one letter = an initial. */
function tokensMatch(owner: string[], speaker: string[]): boolean {
  let j = 0;
  for (const tok of owner) {
    let hit = false;
    while (j < speaker.length) {
      const st = speaker[j++];
      if (tok.length === 1 ? st[0] === tok : st === tok) {
        hit = true;
        break;
      }
    }
    if (!hit) return false;
  }
  return true;
}

const SPLIT = /\s*(?:\band\b|&|\/|\+|;)\s*/i;

/**
 * Group action items by owner, owners matched to speaker names. An owner naming several people
 * ("A and B") puts the item under each matched person. Items with no owner, or an owner who is not
 * a speaker, form the UNASSIGNED group (last). Speaker groups follow the order of `speakers`.
 */
export function commitmentsByPerson(items: ActionItem[], speakers: string[], keyOf: (it: ActionItem) => string): CommitmentGroup[] {
  const named = speakers.filter((s) => normSpeaker(s) !== UNKNOWN);
  const groups = new Map<string, CommitmentGroup>();
  const rank: Record<MatchKind, number> = { exact: 3, name: 2, initials: 1 };
  const add = (person: string, speaker: string | null, by: MatchKind | null, it: ActionItem) => {
    let g = groups.get(person);
    if (!g) groups.set(person, (g = { person, speaker, matched_by: by, items: [] }));
    if (by && (!g.matched_by || rank[by] > rank[g.matched_by])) g.matched_by = by;
    g.items.push({ key: keyOf(it), text: it.text, owner: it.owner, due: it.due, client: it.client_hint, confidence: it.confidence });
  };
  for (const it of items) {
    const owner = it.owner?.trim();
    if (!owner) {
      add(UNASSIGNED, null, null, it);
      continue;
    }
    const whole = matchOwner(owner, named);
    if (whole) {
      add(whole.speaker, whole.speaker, whole.by, it);
      continue;
    }
    const parts = owner.split(SPLIT).filter(Boolean);
    const hits = parts.length > 1 ? parts.map((p) => matchOwner(p, named)).filter((m): m is NonNullable<typeof m> => m !== null) : [];
    const seen = new Set<string>();
    for (const h of hits) {
      if (seen.has(h.speaker)) continue;
      seen.add(h.speaker);
      add(h.speaker, h.speaker, h.by, it);
    }
    if (seen.size === 0) add(UNASSIGNED, null, null, it);
  }
  const order = (p: string) => (p === UNASSIGNED ? Infinity : named.indexOf(p));
  return [...groups.values()].sort((a, b) => order(a.person) - order(b.person));
}

// ---- report -----------------------------------------------------------------

export interface SpeakerReport {
  speakers: SpeakerStats[];
  totals: SpeakerTotals;
  commitments: CommitmentGroup[];
  /** Which notes the commitments came from; null when there are none yet. */
  notes_kind: Notes["kind"] | null;
}

export function speakerReport(
  doc: { segments?: Segment[] | null; start_time?: string | null },
  notes: Notes | null,
  keyOf: (it: ActionItem) => string,
  opts: Omit<SpeakerOptions, "startMs"> = {},
): SpeakerReport {
  const startMs = doc.start_time ? Date.parse(doc.start_time) : null;
  const { speakers, totals } = speakerStats(doc.segments ?? [], { ...opts, startMs });
  return {
    speakers,
    totals,
    commitments: notes ? commitmentsByPerson(notes.action_items, speakers.map((s) => s.name), keyOf) : [],
    notes_kind: notes?.kind ?? null,
  };
}

// ---- route ----------------------------------------------------------------------

export interface SpeakerRouteDeps {
  /** Resolve `/:platform/:id?m=` to one call (index.ts refOf). */
  refOf: (req: { params: { platform: string; id: string }; query: unknown }) => Promise<MeetingRef>;
  /** Transcript of one call by Vexa row id. */
  transcript: (id: number) => Promise<TranscriptDoc>;
  notes: (ref: MeetingRef) => Notes | null;
  keyOf: (it: ActionItem) => string;
  /** Statuses after which the transcript no longer changes (cached for good). */
  terminal: Set<string>;
}

/** Live calls are recomputed at most this often; any number of open tabs share one Vexa fetch. */
const LIVE_TTL_MS = 10_000;
const CACHE_MAX = 50;

/**
 * GET /api/meetings/:platform/:id/speakers?m=<vexa id>
 * -> { speakers, totals, commitments, notes_kind, status, live, computed_at }; 404 without a transcript.
 */
export function registerSpeakerRoutes(app: FastifyInstance, deps: SpeakerRouteDeps): void {
  const cache = new Map<string, { at: number; final: boolean; notesAt: string | null; body: SpeakerReport & { status: string; live: boolean; computed_at: string } }>();
  app.get<{ Params: { platform: string; id: string } }>("/api/meetings/:platform/:id/speakers", async (req, reply) => {
    const ref = await deps.refOf(req);
    const k = refKey(ref);
    const notes = deps.notes(ref);
    const notesAt = notes?.generated_at ?? null;
    const hit = cache.get(k);
    if (hit && hit.notesAt === notesAt && (hit.final || Date.now() - hit.at < LIVE_TTL_MS)) return hit.body;
    const doc = await deps.transcript(ref.id);
    if (!doc?.segments?.some((s) => s.text?.trim())) return reply.status(404).send({ error: "no transcript for this meeting" });
    const final = deps.terminal.has(doc.status);
    const body = { ...speakerReport(doc, notes, deps.keyOf), status: doc.status, live: !final, computed_at: new Date().toISOString() };
    cache.delete(k);
    cache.set(k, { at: Date.now(), final, notesAt, body });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    return body;
  });
}
