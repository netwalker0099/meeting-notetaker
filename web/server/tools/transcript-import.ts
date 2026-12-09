// Copy one call's transcript from Vexa into Postgres (replacing what is archived for it), for a call
// the meetings poll missed or one whose transcript changed after it was archived. Needs DATABASE_URL.
// Run from web/server:
//   npx tsx tools/transcript-import.ts <vexa id>
import "dotenv/config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { VexaClient } from "../src/vexa.js";
import { closeDb, PG_ENABLED } from "../src/db.js";
import { archiveTranscript, storageReady } from "../src/storage.js";

const id = Number(process.argv[2]);
if (!Number.isInteger(id) || id <= 0) {
  console.error("usage: npx tsx tools/transcript-import.ts <vexa id>");
  process.exit(2);
}
if (!PG_ENABLED) {
  console.error("DATABASE_URL is not set: transcripts are only archived in the Postgres store");
  process.exit(2);
}

function apiKey(): string {
  if (process.env.VEXA_API_KEY) return process.env.VEXA_API_KEY;
  return readFileSync(resolve(process.cwd(), "../../.vexa-api-key"), "utf8").trim();
}

await storageReady(); // migrations (and the first-start import) if the server has never run
const vexa = new VexaClient(process.env.VEXA_API_BASE ?? "http://localhost:18056", apiKey());
const doc = await vexa.getTranscriptById(id);
const n = await archiveTranscript(doc);
console.log(JSON.stringify({ meeting: `${doc.platform}/${doc.native_meeting_id}/${doc.id}`, status: doc.status, segments: n }));
await closeDb();
process.exit(0);
