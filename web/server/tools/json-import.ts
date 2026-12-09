// Re-run the JSON-to-Postgres import (the server runs it once by itself on its first start with
// DATABASE_URL set). Idempotent: rows already in Postgres are left alone, so a second run inserts
// nothing; it prints what it inserted and what it found. Run from web/server:
//   npx tsx tools/json-import.ts
import "dotenv/config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { VexaClient } from "../src/vexa.js";
import { closeDb, migrate, PG_ENABLED } from "../src/db.js";
import { importJsonData } from "../src/storage-import.js";
import type { Meeting } from "../src/types.js";

if (!PG_ENABLED) {
  console.error("DATABASE_URL is not set");
  process.exit(2);
}

async function vexaMeetings(): Promise<Meeting[]> {
  try {
    const key = process.env.VEXA_API_KEY || readFileSync(resolve(process.cwd(), "../../.vexa-api-key"), "utf8").trim();
    return await new VexaClient(process.env.VEXA_API_BASE ?? "http://localhost:18056", key).listMeetings();
  } catch (err) {
    console.warn(`Vexa meeting list unavailable (${(err as Error).message.slice(0, 80)}); costs are not split by meeting window`);
    return [];
  }
}

await migrate();
const log = {
  info: (o: unknown, m?: string) => console.log(m ?? "", JSON.stringify(o)),
  warn: (o: unknown, m?: string) => console.warn(m ?? "", JSON.stringify(o)),
  error: (o: unknown, m?: string) => console.error(m ?? "", JSON.stringify(o)),
};
const report = await importJsonData({ meetings: await vexaMeetings(), log: log as never });
console.log(JSON.stringify({
  inserted: { meetings: report.meetings, notes: report.notes, claude_calls: report.claude_calls, resources: report.resources },
  found: report.found,
  reattributed: report.reattributed.length,
  unsplit: report.unsplit.length,
  spend_check: report.spend_check,
}, null, 1));
await closeDb();
process.exit(0);
