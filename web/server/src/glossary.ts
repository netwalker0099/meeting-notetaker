/**
 * Glossary: proper nouns the speech recogniser gets wrong, and their right spelling.
 *
 * Each entry maps one canonical form ("Hudu") to the variants ASR produces instead ("Hoodoo",
 * "Hoo Doo"). Two uses:
 *  - `correct(text)` rewrites every variant to the canonical form. vexa.ts runs it on every
 *    transcript segment it returns, so the live feed, notes, export, search, hooks, speakers and
 *    export text all see corrected text. It runs thousands of times a minute: one regex,
 *    compiled once per change, and an empty glossary returns the text untouched.
 *  - `prompt()` is a block for the notes system prompt (notes.ts), so Claude spells the names
 *    right even where the transcript was not corrected (a variant nobody has added yet).
 *
 * Memory first, like the other stores. Without Postgres (DATABASE_URL unset) the store is
 * data/glossary.json (next to meta.json), rewritten on each change. With Postgres the table
 * `glossary_terms` (migration 004) is the store: `ready()` imports glossary.json once (table empty)
 * and loads the table; changes are written to the table before memory changes (ids come from it).
 * A store given its own file (tests) always uses that file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { db } from "./db.js";
import { pgActive } from "./storage.js";

export const GLOSSARY_KINDS = ["client", "product", "person", "place", "other"] as const;
export type GlossaryKind = (typeof GLOSSARY_KINDS)[number];

export interface GlossaryEntry {
  id: number;
  /** The right spelling, exactly as it should appear: "Hudu". */
  canonical: string;
  /** What ASR writes instead (misheard forms, never the canonical itself): ["Hoodoo", "Hoo Doo"]. */
  variants: string[];
  kind: GlossaryKind;
  note: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** What a create or update carries; `id` updates that entry, otherwise the canonical decides. */
export interface GlossaryInput {
  id?: number;
  canonical: string;
  variants: string[];
  kind?: GlossaryKind;
  note?: string | null;
}

/** Bad input (400). */
export class GlossaryInvalid extends Error {}
/** Clashes with another entry (409). */
export class GlossaryConflict extends Error {}
/** No such entry (404). */
export class GlossaryNotFound extends Error {}

interface FileShape {
  next_id: number;
  entries: GlossaryEntry[];
}

export const DEFAULT_GLOSSARY_FILE = resolve(process.cwd(), process.env.NOTES_DIR ?? "data/notes", "../glossary.json");

const MAX_TERM = 80;
const MAX_VARIANTS = 30;
const MAX_NOTE = 300;

/** Comparison key: case, Unicode form and space/hyphen runs do not matter. */
export const termKey = (s: string) => s.normalize("NFC").toLowerCase().replace(/[\s\-]+/gu, " ").trim();
const clean = (s: unknown) => (typeof s === "string" ? s.normalize("NFC").replace(/\s+/gu, " ").trim() : "");
const hasWordChar = (s: string) => /[\p{L}\p{N}]/u.test(s);

/** Validate and tidy a create/update body. Throws GlossaryInvalid with a message for the person. */
export function validateInput(body: unknown): GlossaryInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const canonical = clean(b.canonical);
  if (!canonical) throw new GlossaryInvalid("canonical spelling is required");
  if (canonical.length > MAX_TERM) throw new GlossaryInvalid(`canonical spelling is longer than ${MAX_TERM} characters`);
  if (!hasWordChar(canonical)) throw new GlossaryInvalid("canonical spelling needs at least one letter or digit");
  const raw = Array.isArray(b.variants) ? b.variants : typeof b.variants === "string" ? b.variants.split(",") : [];
  const variants = raw.map(clean).filter(Boolean);
  if (variants.length === 0) throw new GlossaryInvalid("add at least one misheard form (heard as)");
  if (variants.length > MAX_VARIANTS) throw new GlossaryInvalid(`at most ${MAX_VARIANTS} misheard forms per term`);
  const seen = new Set<string>();
  const ck = termKey(canonical);
  for (const v of variants) {
    if (v.length > MAX_TERM) throw new GlossaryInvalid(`"${v.slice(0, 20)}..." is longer than ${MAX_TERM} characters`);
    if (!hasWordChar(v)) throw new GlossaryInvalid(`"${v}" needs at least one letter or digit`);
    const k = termKey(v);
    if (k === ck) throw new GlossaryInvalid(`"${v}" is the canonical spelling itself`);
    if (seen.has(k)) throw new GlossaryInvalid(`"${v}" is listed twice`);
    seen.add(k);
  }
  const kind = b.kind === undefined || b.kind === null || b.kind === "" ? "other" : b.kind;
  if (!GLOSSARY_KINDS.includes(kind as GlossaryKind)) throw new GlossaryInvalid(`kind must be one of ${GLOSSARY_KINDS.join(", ")}`);
  const note = clean(b.note) || null;
  if (note && note.length > MAX_NOTE) throw new GlossaryInvalid(`note is longer than ${MAX_NOTE} characters`);
  let id: number | undefined;
  if (b.id !== undefined && b.id !== null && b.id !== "") {
    id = Number(b.id);
    if (!Number.isInteger(id) || id <= 0) throw new GlossaryInvalid("id must be a positive integer");
  }
  return { id, canonical, variants, kind: kind as GlossaryKind, note };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A variant as a pattern: spaces and hyphens between its words match any run of either. */
const variantPattern = (v: string) =>
  v
    .split(/[\s\-]+/u)
    .filter(Boolean)
    .map(escapeRe)
    .join("[\\s\\-]+");

interface Compiled {
  re: RegExp;
  /** Canonical form for capture group i + 1. */
  canonical: string[];
}

export class GlossaryStore {
  private entries = new Map<number, GlossaryEntry>();
  private nextId = 1;
  /** undefined: not compiled since the last change; null: empty glossary. */
  private compiled: Compiled | null | undefined;
  private promptCache: string | undefined;

  constructor(private readonly file: string = DEFAULT_GLOSSARY_FILE) {
    this.loadFile();
  }

  private get pg(): boolean {
    return this.file === DEFAULT_GLOSSARY_FILE && pgActive();
  }

  // ---- reads ---------------------------------------------------------------------------------------

  list(): GlossaryEntry[] {
    return [...this.entries.values()].sort((a, b) => a.canonical.localeCompare(b.canonical, undefined, { sensitivity: "base" }) || a.id - b.id);
  }

  get(id: number): GlossaryEntry | undefined {
    return this.entries.get(id);
  }

  /** Every variant replaced with its canonical form (whole words, any case, possessives kept). */
  correct(text: string): string {
    if (!text) return text;
    let c = this.compiled;
    if (c === undefined) c = this.compiled = this.compile();
    if (c === null) return text;
    const { re, canonical } = c;
    return text.replace(re, (match: string, ...groups: unknown[]) => {
      let i = 0;
      while (i < canonical.length && groups[i] === undefined) i++;
      const canon = canonical[i] ?? match;
      // An all-caps variant ("WUMBLE") keeps its shouting; anything else gets the canonical spelling.
      const letters = match.replace(/[^\p{L}]/gu, "");
      if (letters.length > 1 && match === match.toUpperCase() && match !== match.toLowerCase()) return canon.toUpperCase();
      return canon;
    });
  }

  /** The block for the notes system prompt; "" when the glossary is empty. */
  prompt(): string {
    if (this.promptCache !== undefined) return this.promptCache;
    const list = this.list();
    this.promptCache = list.length
      ? "Known names (spell exactly like this; the transcript may still contain the misheard forms): " +
        list
          .map((e) => {
            const parts: string[] = [e.kind];
            if (e.note) parts.push(e.note);
            parts.push(`often heard as ${e.variants.join(", ")}`);
            return `${e.canonical} (${parts.join("; ")})`;
          })
          .join("; ") +
        "."
      : "";
    return this.promptCache;
  }

  private compile(): Compiled | null {
    const pairs: { pattern: string; len: number; canonical: string }[] = [];
    for (const e of this.entries.values()) {
      for (const v of e.variants) {
        const pattern = variantPattern(v);
        if (pattern) pairs.push({ pattern, len: termKey(v).length, canonical: e.canonical });
      }
    }
    if (pairs.length === 0) return null;
    // Longest first: alternation takes the first alternative that matches at a position.
    pairs.sort((a, b) => b.len - a.len);
    const body = pairs.map((p) => `(${p.pattern})`).join("|");
    const re = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])(?:${body})(?![\\p{L}\\p{M}\\p{N}_])`, "giu");
    return { re, canonical: pairs.map((p) => p.canonical) };
  }

  private changed() {
    this.compiled = undefined;
    this.promptCache = undefined;
  }

  // ---- writes --------------------------------------------------------------------------------------

  /**
   * Create or update. With `id`: that entry. Without: the entry with the same canonical spelling
   * (any case) is replaced, or a new one is made. `actor` is recorded as created_by on creation.
   */
  async upsert(raw: GlossaryInput | unknown, actor: string | null = null, now = new Date()): Promise<GlossaryEntry> {
    const input = validateInput(raw);
    const ck = termKey(input.canonical);
    let prev = input.id !== undefined ? this.entries.get(input.id) : undefined;
    if (input.id !== undefined && !prev) throw new GlossaryNotFound(`no glossary entry ${input.id}`);
    if (!prev) prev = [...this.entries.values()].find((e) => termKey(e.canonical) === ck);
    // A word may belong to one entry only, either as its canonical or as a variant.
    for (const e of this.entries.values()) {
      if (prev && e.id === prev.id) continue;
      if (termKey(e.canonical) === ck) throw new GlossaryConflict(`"${e.canonical}" already has an entry`);
      const owned = new Set([termKey(e.canonical), ...e.variants.map(termKey)]);
      const v = input.variants.find((x) => owned.has(termKey(x)));
      if (v) throw new GlossaryConflict(`"${v}" is already part of the entry for "${e.canonical}"`);
      if (e.variants.some((x) => termKey(x) === ck)) throw new GlossaryConflict(`"${input.canonical}" is listed as a misheard form of "${e.canonical}"`);
    }
    const at = now.toISOString();
    let entry: GlossaryEntry = {
      id: prev?.id ?? 0,
      canonical: input.canonical,
      variants: input.variants,
      kind: input.kind ?? "other",
      note: input.note ?? null,
      created_by: prev ? prev.created_by : actor,
      created_at: prev?.created_at ?? at,
      updated_at: at,
    };
    if (this.pg) {
      const q = db();
      const cols = "id, canonical, variants, kind, note, created_by, created_at, updated_at";
      const res = prev
        ? await q.query<GlossaryEntry>(
            `UPDATE glossary_terms SET canonical = $2, variants = $3, kind = $4, note = $5, updated_at = $6 WHERE id = $1 RETURNING ${cols}`,
            [prev.id, entry.canonical, entry.variants, entry.kind, entry.note, entry.updated_at],
          )
        : await q.query<GlossaryEntry>(
            `INSERT INTO glossary_terms (canonical, variants, kind, note, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING ${cols}`,
            [entry.canonical, entry.variants, entry.kind, entry.note, entry.created_by, entry.created_at],
          );
      if (!res.rows[0]) throw new GlossaryNotFound(`no glossary entry ${prev?.id}`);
      entry = res.rows[0];
    } else if (!prev) {
      entry.id = this.nextId++;
    }
    this.entries.set(entry.id, entry);
    this.changed();
    if (!this.pg) this.saveFile();
    return entry;
  }

  /** Delete one entry; false when there was none. */
  async remove(id: number): Promise<boolean> {
    if (!this.entries.has(id)) return false;
    if (this.pg) await db().query(`DELETE FROM glossary_terms WHERE id = $1`, [id]);
    this.entries.delete(id);
    this.changed();
    if (!this.pg) this.saveFile();
    return true;
  }

  // ---- JSON file -----------------------------------------------------------------------------------

  private loadFile() {
    try {
      if (!existsSync(this.file)) return;
      const d = JSON.parse(readFileSync(this.file, "utf8")) as Partial<FileShape>;
      this.fill(d.entries ?? []);
      this.nextId = Math.max(this.nextId, Number(d.next_id) || 0);
    } catch {
      /* unreadable: start empty; the next change rewrites it */
    }
  }

  private fill(rows: GlossaryEntry[]) {
    this.entries.clear();
    for (const r of rows) {
      if (!r || !Number.isInteger(r.id) || !r.canonical || !Array.isArray(r.variants) || r.variants.length === 0) continue;
      this.entries.set(r.id, {
        id: r.id,
        canonical: r.canonical,
        variants: r.variants.map(String),
        kind: GLOSSARY_KINDS.includes(r.kind) ? r.kind : "other",
        note: r.note ?? null,
        created_by: r.created_by ?? null,
        created_at: r.created_at ?? new Date().toISOString(),
        updated_at: r.updated_at ?? r.created_at ?? new Date().toISOString(),
      });
    }
    this.nextId = Math.max(1, ...[...this.entries.keys()].map((k) => k + 1));
    this.changed();
  }

  private saveFile() {
    mkdirSync(dirname(this.file), { recursive: true });
    const body: FileShape = { next_id: this.nextId, entries: this.list() };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(body, null, 1));
    renameSync(tmp, this.file);
  }

  // ---- Postgres ------------------------------------------------------------------------------------

  /**
   * After storageReady(): with Postgres, import glossary.json once (table empty) and load the table.
   * Without Postgres: nothing (the file was read at construction).
   */
  async ready(log?: { info: (o: unknown, m?: string) => void }): Promise<void> {
    if (!this.pg) return;
    const q = db();
    const empty = (await q.query(`SELECT count(*) AS n FROM glossary_terms`)).rows[0].n === 0;
    if (empty && this.entries.size) {
      for (const e of this.entries.values()) {
        await q.query(
          `INSERT INTO glossary_terms (canonical, variants, kind, note, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
          [e.canonical, e.variants, e.kind, e.note, e.created_by, e.created_at, e.updated_at],
        );
      }
      log?.info({ terms: this.entries.size }, "import: glossary.json into postgres");
    }
    await this.reload();
  }

  /** Load the table into memory (startup; tests use it to simulate a restart). */
  async reload(): Promise<void> {
    const rows = (await db().query<GlossaryEntry>(`SELECT id, canonical, variants, kind, note, created_by, created_at, updated_at FROM glossary_terms`)).rows;
    this.fill(rows);
  }
}

export const glossary = new GlossaryStore();
