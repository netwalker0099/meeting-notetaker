/**
 * Postgres connection and schema migrations.
 *
 * Postgres is opt-in: when DATABASE_URL is unset the server keeps every store on the JSON files
 * under data/ exactly as before, and nothing in this module is touched beyond `PG_ENABLED`.
 *
 * Migrations are plain SQL files in web/server/db/migrations named NNN_description.sql. Each file
 * runs once, inside a transaction, in name order; applied versions are recorded in
 * schema_migrations. A file is never edited after it has shipped: add the next number instead.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const PG_ENABLED = Boolean(process.env.DATABASE_URL?.trim());

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

// timestamptz and numeric come back as strings by default; numeric sums of money are small enough
// for a double, and keeping timestamps as ISO strings matches the JSON stores.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number(v));
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (v) => new Date(v).toISOString());

let pool: pg.Pool | null = null;

export function db(): pg.Pool {
  if (!PG_ENABLED) throw new Error("DATABASE_URL is not set");
  if (!pool) {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: Number(process.env.DATABASE_POOL_MAX ?? 5) });
    // An idle client losing its connection (database restart) must not crash the server.
    pool.on("error", (err) => console.error("[db] idle client error:", err.message));
  }
  return pool;
}

export async function closeDb(): Promise<void> {
  const p = pool;
  pool = null;
  if (p) await p.end();
}

/** Run `fn` in a transaction on one client. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db().connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

/** Apply pending migrations. Returns the versions applied by this call. */
export async function migrate(): Promise<string[]> {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{3}_.+\.sql$/.test(f))
    .sort();
  const applied: string[] = [];
  const c = await db().connect();
  try {
    // One server at a time: a second process starting against the same database waits here.
    await c.query("SELECT pg_advisory_lock(hashtext('notetaker_migrations'))");
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      name text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const done = new Set((await c.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version));
    for (const f of files) {
      const version = f.slice(0, 3);
      if (done.has(version)) continue;
      const sql = readFileSync(resolve(MIGRATIONS_DIR, f), "utf8");
      await c.query("BEGIN");
      try {
        await c.query(sql);
        await c.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)", [version, f]);
        await c.query("COMMIT");
      } catch (err) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw new Error(`migration ${f} failed: ${(err as Error).message}`);
      }
      applied.push(f);
    }
  } finally {
    await c.query("SELECT pg_advisory_unlock(hashtext('notetaker_migrations'))").catch(() => undefined);
    c.release();
  }
  return applied;
}
