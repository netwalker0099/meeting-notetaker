// Rebuild a resource record for a finished call from the STT worker log, for calls the live
// monitor missed. Only the figures the worker log can give are filled in (requests, GPU seconds,
// audio seconds, and so the GPU share and reprocess factor); container CPU, memory, network and
// card utilisation stay empty. Settings are captured from the containers as they are now, so only
// use this while the stack is still configured as it was during the call. Run from web/server:
//   npx tsx tools/resource-backfill.ts <platform> <native_meeting_id> <vexa id>
import "dotenv/config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { VexaClient } from "../src/vexa.js";
import { captureConfig, resourceStore, speechSeconds, sttSince, summarise, type ResourceRecord } from "../src/resources.js";
import { storageFlush, storageReady } from "../src/storage.js";

const [platform, native_meeting_id, idArg] = process.argv.slice(2);
const id = Number(idArg);
if (!platform || !native_meeting_id || !Number.isInteger(id)) {
  console.error("usage: npx tsx tools/resource-backfill.ts <platform> <native_meeting_id> <vexa id>");
  process.exit(2);
}

function apiKey(): string {
  if (process.env.VEXA_API_KEY) return process.env.VEXA_API_KEY;
  return readFileSync(resolve(process.cwd(), "../../.vexa-api-key"), "utf8").trim();
}

await storageReady(); // with DATABASE_URL the record goes to Postgres
const vexa = new VexaClient(process.env.VEXA_API_BASE ?? "http://localhost:18056", apiKey());
const doc = await vexa.getTranscriptById(id);
if (doc.platform !== platform || doc.native_meeting_id !== native_meeting_id) {
  console.error(`vexa meeting ${id} is ${doc.platform}/${doc.native_meeting_id}, not ${platform}/${native_meeting_id}`);
  process.exit(1);
}
if (!doc.start_time || !doc.end_time) {
  console.error("the call has no start or end time yet; backfill only works for finished calls");
  process.exit(1);
}
const meeting = { platform, native_meeting_id, id };
const existing = resourceStore.load(meeting);
if (existing && existing.samples.length && !process.argv.includes("--force")) {
  console.error(`a live record with ${existing.samples.length} samples exists; pass --force to replace it`);
  process.exit(1);
}

// Worker log over the call, with a short tail for the last window the bot submitted before leaving.
const untilIso = new Date(Date.parse(doc.end_time) + 30_000).toISOString();
const stt = await sttSince(doc.start_time, untilIso);
const rec: ResourceRecord = {
  meeting,
  config: await captureConfig(null),
  started_at: doc.start_time,
  ended_at: doc.end_time,
  reconstructed: `Rebuilt ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC from the STT worker log; container, network and card figures were not sampled during the call.`,
  samples: [
    {
      at: doc.end_time,
      live_meetings: 1,
      gpu_util_pct: null,
      gpu_mem_mb: null,
      gpu_power_w: null,
      gpu_util_stack_pct: null,
      gpu_power_stack_w: null,
      bot_cpu_pct: null,
      bot_mem_mb: null,
      bot_rx_bytes: null,
      bot_tx_bytes: null,
      worker_cpu_pct: null,
      worker_mem_mb: null,
      stack_cpu_pct: null,
      stack_mem_mb: null,
      stack_containers: null,
      stt_requests: stt.requests,
      stt_gpu_s: Number(stt.gpu_s.toFixed(2)),
      stt_audio_s: Number(stt.audio_s.toFixed(1)),
    },
  ],
  summary: null,
};
rec.summary = summarise(rec, speechSeconds(doc.segments ?? []), doc.end_time);
resourceStore.save(rec);
await storageFlush();
console.log(JSON.stringify({ meeting, config: rec.config.tag, stt, summary: rec.summary }, null, 1));
process.exit(0);
