// Exercise the resource monitor without a meeting: samples the GPU, a running container standing in
// for the bot, and the STT worker log, then prints the summary. Run from web/server:
//   RESOURCE_SAMPLE_MS=4000 npx tsx tools/resource-selftest.ts [container-name]
import "dotenv/config";
import { ResourceMonitor, captureConfig, resourceStore } from "../src/resources.js";

const stand_in = process.argv[2] ?? (process.env.RESOURCE_STT_CONTAINERS ?? "transcription-transcription-worker-1-1").split(",")[0];
const meeting = { platform: "selftest", native_meeting_id: String(Date.now()) };
console.log("config:", JSON.stringify(await captureConfig(stand_in), null, 1));
const mon = new ResourceMonitor(meeting, stand_in, () => 1, (m, d) => console.warn(m, d));
await mon.start();
await new Promise((r) => setTimeout(r, Number(process.env.RESOURCE_SAMPLE_MS ?? 15000) * 2 + 500));
const rec = await mon.stop([{ segment_id: "x", start: 0, end: 30, text: "thirty seconds of speech", completed: true }]);
console.log("samples:", JSON.stringify(rec?.samples, null, 1));
console.log("summary:", JSON.stringify(rec?.summary, null, 1));
console.log("stored:", resourceStore.load(meeting) !== null);
