import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ResourceMonitor,
  SharedSampler,
  SttLogTail,
  captureConfig,
  clearConfigCache,
  findBotStats,
  memoise,
  parseIoregGpu,
  parseSize,
  parseSttEnv,
  parseWorkerLine,
  sttFromText,
  type ResourceRecord,
  type SamplerSources,
  type Stats,
  type WorkerLine,
} from "./resources.js";

// Synthetic log lines in the two formats the tracker reads: Vexa's CUDA worker (UTC, no trailing
// fields) and the Mac shim (host-local time, "Audio:" and "Engine:" at the end).
const VEXA = "2026-11-25 16:50:01,250 - transcription.main - INFO - Worker 1 completed in 0.72s - Duration: 3.44s, Segments: 2, Language: en";
const SHIM = "2026-11-30 10:58:12,345 - transcription.main - INFO - Worker 2 completed in 0.08s - Duration: 7.84s, Segments: 3, Language: en, Audio: 8.00s, Engine: parakeet-mlx";

test("parseWorkerLine: Vexa line is UTC, audio falls back to Duration, no engine", () => {
  const w = parseWorkerLine(VEXA);
  assert.ok(w);
  assert.equal(w.at, "2026-11-25T16:50:01.250Z");
  assert.equal(w.elapsed_s, 0.72);
  assert.equal(w.duration_s, 3.44);
  assert.equal(w.audio_s, 3.44);
  assert.equal(w.engine, null);
});

test("parseWorkerLine: shim line gives Audio as the submitted seconds and the engine", () => {
  const w = parseWorkerLine(SHIM, "utc");
  assert.ok(w);
  assert.equal(w.audio_s, 8);
  assert.equal(w.duration_s, 7.84);
  assert.equal(w.elapsed_s, 0.08);
  assert.equal(w.engine, "parakeet-mlx");
});

test("parseWorkerLine: local clock converts through the process time zone", () => {
  const w = parseWorkerLine(SHIM, "local");
  assert.ok(w);
  assert.equal(w.at, new Date(2026, 10, 30, 10, 58, 12, 345).toISOString());
});

test("parseWorkerLine: other lines are ignored", () => {
  assert.equal(parseWorkerLine("2026-11-30 10:40:49,615 - transcription.main - INFO - Worker 2 starting up - engine=parakeet-mlx, model=x"), null);
  assert.equal(parseWorkerLine("INFO:     Started server process [17845]"), null);
  assert.equal(parseWorkerLine(""), null);
});

test("sttFromText: since is exclusive, until inclusive, sums and last follow the counted lines", () => {
  const lines = [
    "2026-11-25 16:50:00,000 - transcription.main - INFO - Worker 1 completed in 1.00s - Duration: 2.00s, Segments: 1, Language: en",
    "2026-11-25 16:50:01,000 - transcription.main - INFO - Worker 1 completed in 0.50s - Duration: 4.00s, Segments: 1, Language: en, Audio: 5.00s, Engine: parakeet-mlx",
    "2026-11-25 16:50:02,000 - transcription.main - INFO - Worker 1 completed in 0.25s - Duration: 3.00s, Segments: 1, Language: en",
    "2026-11-25 16:50:03,000 - transcription.main - INFO - Worker 1 completed in 9.00s - Duration: 9.00s, Segments: 1, Language: en",
    "noise",
  ].join("\n");
  const w = sttFromText(lines, "2026-11-25T16:50:00.000Z", "2026-11-25T16:50:02.000Z");
  assert.equal(w.requests, 2);
  assert.equal(w.gpu_s, 0.75);
  assert.equal(w.audio_s, 8); // 5 (Audio field) + 3 (Duration fallback)
  assert.equal(w.last, "2026-11-25T16:50:02.000Z");
  assert.equal(w.engine, "parakeet-mlx");
});

test("sttFromText: nothing in range keeps last = since", () => {
  const w = sttFromText(VEXA, "2026-11-25T17:00:00.000Z");
  assert.deepEqual(w, { requests: 0, gpu_s: 0, audio_s: 0, last: "2026-11-25T17:00:00.000Z", engine: null });
});

test("sttFromText: a local-time log is cut by UTC bounds correctly", () => {
  const at = new Date(2026, 10, 30, 10, 58, 12, 345); // the SHIM line's instant on this machine
  const before = new Date(at.getTime() - 1000).toISOString();
  const after = new Date(at.getTime() + 1000).toISOString();
  assert.equal(sttFromText(SHIM, before, after, "local").requests, 1);
  assert.equal(sttFromText(SHIM, after, undefined, "local").requests, 0);
  assert.equal(sttFromText(SHIM, before, before, "local").requests, 0);
});

const row = (id: string) => ({ id, cpu_pct: 1, mem_bytes: 1, rx: 1, tx: 1 });
const stats = new Map([
  ["vexa-v012-runtime-1", row("aaaa000000000000")],
  ["vexa-mtg-19-ee44ce5e", row("bbbb000000000000")],
  ["vexa-mtg-9-ee44ce5e", row("97f13407bc55ecf1a34922850b8a790f09ca8ee4b7915f2a30741788391b2175")],
  ["transcription-transcription-worker-1-1", row("cccc000000000000")],
]);

test("findBotStats: exact name", () => {
  assert.equal(findBotStats(stats, "vexa-mtg-9-ee44ce5e", 9)?.name, "vexa-mtg-9-ee44ce5e");
});

test("findBotStats: Vexa's short form resolves to the prefixed container name", () => {
  assert.equal(findBotStats(stats, "mtg-9-ee44ce5e", null)?.name, "vexa-mtg-9-ee44ce5e");
  assert.equal(findBotStats(stats, "mtg-19-ee44ce5e", null)?.name, "vexa-mtg-19-ee44ce5e");
});

test("findBotStats: a container id matches on the stats row id", () => {
  assert.equal(findBotStats(stats, "97f13407bc55", null)?.name, "vexa-mtg-9-ee44ce5e");
});

test("findBotStats: missing or unknown id falls back to the vexa-mtg-<id>-* pattern", () => {
  assert.equal(findBotStats(stats, null, 9)?.name, "vexa-mtg-9-ee44ce5e");
  assert.equal(findBotStats(stats, "", 19)?.name, "vexa-mtg-19-ee44ce5e");
  assert.equal(findBotStats(stats, "mtg-9-deadbeef", 9)?.name, "vexa-mtg-9-ee44ce5e");
  assert.equal(findBotStats(stats, null, 1), null);
  assert.equal(findBotStats(stats, null, null), null);
});

const IOREG = `+-o AGXAcceleratorG15X  <class AGXAcceleratorG15X, id 0x1000005c6, registered, matched, active, busy 0 (175 ms), retain 48>
    {
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=3922690048,"Tiler Utilization %"=0,"recoveryCount"=0,"lastRecoveryTime"=0,"Renderer Utilization %"=37,"TiledSceneBytes"=524288,"Device Utilization %"=42,"SplitSceneCount"=0,"Allocated PB Size"=79560704,"In use system memory"=496828416}
      "model" = "Apple M3 Ultra"
      "IOClass" = "AGXAcceleratorG15X"
    }`;

test("parseIoregGpu: Device Utilization %, in-use memory and the chip name", () => {
  assert.deepEqual(parseIoregGpu(IOREG), { util: 42, mem_mb: 474, power_w: null, name: "Apple M3 Ultra" });
});

test("parseIoregGpu: no accelerator gives nulls", () => {
  assert.deepEqual(parseIoregGpu(""), { util: null, mem_mb: null, power_w: null, name: null });
});

test("parseSttEnv: shim default lines, plain and exported assignments, comments", () => {
  const env = parseSttEnv(`# settings
STT_HOST="\${STT_HOST:-0.0.0.0}"; HOST="$STT_HOST"
: "\${STT_ENGINE:=parakeet-mlx}"
: "\${STT_MODEL:=parakeet-tdt-0.6b-v2}"
: "\${MAX_ACTIVE_REQUESTS:=4}"
PARAKEET_DTYPE=bfloat16 # trailing comment
export MODEL="quoted model"
`);
  assert.equal(env.STT_ENGINE, "parakeet-mlx");
  assert.equal(env.STT_MODEL, "parakeet-tdt-0.6b-v2");
  assert.equal(env.MAX_ACTIVE_REQUESTS, "4");
  assert.equal(env.PARAKEET_DTYPE, "bfloat16");
  assert.equal(env.MODEL, "quoted model");
});

test("parseSize still reads docker's units", () => {
  assert.equal(parseSize("1.5GiB"), 1.5 * 1024 ** 3);
  assert.equal(parseSize("59.8MB"), 59.8e6);
  assert.equal(parseSize("nope"), null);
});

// ---------------------------------------------------------------------------------------------
// Incremental STT log reading

const at = (hms: string, elapsed = "0.10", audio = "2.00") => `2026-11-25 ${hms},000 - transcription.main - INFO - Worker 1 completed in ${elapsed}s - Duration: ${audio}s, Segments: 1, Language: en`;
const NOW_1700 = () => Date.parse("2026-11-25T17:00:00.000Z");

function tempLog(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "notetaker-stt-"));
  return { dir, path: join(dir, "shim.log") };
}

test("SttLogTail: reads only appended lines, waits for a partial line, resets on truncation", () => {
  const { dir, path } = tempLog();
  try {
    writeFileSync(path, `${at("16:00:00")}\n2026-11-25 16:00:00,500 - transcription.main - INFO - Worker 1 starting up - engine=parakeet-mlx, model=parakeet-tdt-0.6b-v2, max_active=4\n${at("16:00:01")}\n`);
    const tail = new SttLogTail(path, "utc", 6 * 3600_000, NOW_1700);
    assert.equal(tail.refresh().length, 2);
    assert.equal(tail.startup?.[1], "parakeet-mlx");
    assert.equal(tail.startup?.[3], "4");
    const afterFirst = tail.position;

    assert.equal(tail.refresh().length, 0, "nothing new");
    appendFileSync(path, `${at("16:00:02")}\n${at("16:00:03").slice(0, 30)}`);
    const second = tail.refresh();
    assert.deepEqual(second.map((w) => w.at), ["2026-11-25T16:00:02.000Z"], "only the new complete line");
    appendFileSync(path, `${at("16:00:03").slice(30)}\n`);
    assert.deepEqual(tail.refresh().map((w) => w.at), ["2026-11-25T16:00:03.000Z"], "the partial line once finished");
    assert.ok(tail.position > afterFirst);

    // Windows come from memory: (since, until] over everything read so far.
    assert.equal(tail.window("2026-11-25T16:00:00.000Z").length, 3);
    assert.equal(tail.window("2026-11-25T16:00:00.000Z", "2026-11-25T16:00:02.000Z").length, 2);

    // Truncated (smaller than the offset): read again from the start.
    writeFileSync(path, `${at("16:30:00")}\n`);
    const fresh = tail.refresh();
    assert.deepEqual(fresh.map((w) => w.at), ["2026-11-25T16:30:00.000Z"]);
    assert.equal(tail.position, at("16:30:00").length + 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SttLogTail: a window older than the horizon falls back to the file", () => {
  const { dir, path } = tempLog();
  try {
    writeFileSync(path, `${at("15:00:00")}\n${at("16:30:00")}\n`);
    const tail = new SttLogTail(path, "utc", 3600_000, NOW_1700); // keeps 16:00 onwards
    assert.equal(tail.refresh().length, 2);
    assert.equal(tail.window("2026-11-25T16:00:00.000Z").length, 1, "from memory");
    assert.equal(tail.window("2026-11-25T14:00:00.000Z").length, 2, "from the file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SttLogTail: a missing file reads as no work", () => {
  const tail = new SttLogTail(join(tmpdir(), "notetaker-no-such-dir", "nope.log"), "utc", 3600_000, NOW_1700);
  assert.deepEqual(tail.refresh(), []);
  assert.deepEqual(tail.window("2026-11-25T16:30:00.000Z"), []);
});

// ---------------------------------------------------------------------------------------------
// Shared sampler and monitors

const flushAsync = () => new Promise((r) => setImmediate(r));

function openRecord(id: number): ResourceRecord {
  return {
    meeting: { platform: "test", native_meeting_id: `m${id}`, id },
    config: { bot: { container: null } } as unknown as ResourceRecord["config"],
    started_at: "2026-11-25T16:00:00.000Z",
    ended_at: null,
    samples: [],
    summary: null,
  };
}

/** A store that already holds an open record per meeting (the resume path: no captureConfig, no docker). */
function memStore() {
  const saved: ResourceRecord[] = [];
  return {
    saved,
    load: (m: { id?: number }) => openRecord(m.id ?? 0),
    save: (rec: ResourceRecord) => void saved.push(structuredClone(rec)),
  };
}

function countingSources(lines: WorkerLine[] = []) {
  const calls = { gpu: 0, stats: 0, stt: 0 };
  const stats = new Map<string, Stats>([
    ["vexa-mtg-1-aaaa", { cpu_pct: 10, mem_bytes: 2 ** 20, rx: 1, tx: 1 }],
    ["vexa-mtg-2-bbbb", { cpu_pct: 20, mem_bytes: 2 ** 21, rx: 1, tx: 1 }],
    ["vexa-mtg-3-cccc", { cpu_pct: 30, mem_bytes: 2 ** 22, rx: 1, tx: 1 }],
  ]);
  const sources: SamplerSources = {
    gpu: async () => (calls.gpu++, { util: 50, mem_mb: 100, power_w: null }),
    stats: async () => (calls.stats++, stats),
    stt: async () => (calls.stt++, lines),
  };
  return { calls, sources };
}

test("SharedSampler: one box reading per tick for N monitors, timer only while registered", async () => {
  const future = new Date(Date.now() + 60_000).toISOString().replace("T", " ").replace("Z", "").replace(".", ",");
  const line = parseWorkerLine(`${future} - transcription.main - INFO - Worker 1 completed in 0.50s - Duration: 3.00s, Segments: 1, Language: en`)!;
  const { calls, sources } = countingSources([line]);
  const sampler = new SharedSampler(sources, 3_600_000);
  const store = memStore();
  const mons = [1, 2, 3].map((id) => new ResourceMonitor({ platform: "test", native_meeting_id: `m${id}`, id }, null, () => 3, () => undefined, { sampler, store, saveMs: 60_000 }));
  assert.equal(sampler.running, false);
  for (const m of mons) await m.start();
  await flushAsync();
  assert.equal(sampler.size, 3);
  assert.equal(sampler.running, true);
  const before = { ...calls };
  const samplesBefore = mons.map((m) => m.record!.samples.length);

  await sampler.tick();
  assert.deepEqual(calls, { gpu: before.gpu + 1, stats: before.stats + 1, stt: before.stt + 1 }, "each source read once for three monitors");
  mons.forEach((m, i) => assert.equal(m.record!.samples.length, samplesBefore[i] + 1));
  // Each monitor found its own bot row by the mtg-<id>-* pattern.
  assert.deepEqual(mons.map((m) => m.record!.samples.at(-1)!.bot_cpu_pct), [10, 20, 30]);
  // The STT line falls in every monitor's window once, then never again.
  assert.equal(mons.map((m) => m.record!.samples.reduce((n, s) => n + s.stt_requests, 0)).join(","), "1,1,1");
  await sampler.tick();
  assert.equal(mons.map((m) => m.record!.samples.reduce((n, s) => n + s.stt_requests, 0)).join(","), "1,1,1");

  for (const m of mons) await m.stop([]);
  assert.equal(sampler.size, 0);
  assert.equal(sampler.running, false, "timer cleared with the last monitor");
  assert.ok(mons.every((m) => m.record!.ended_at && m.record!.summary));
});

test("ResourceMonitor: a live record is saved at most every saveMs, and always on stop", async () => {
  let t = 1_000_000;
  const { sources } = countingSources();
  const sampler = new SharedSampler(sources, 3_600_000);
  const store = memStore();
  const mon = new ResourceMonitor({ platform: "test", native_meeting_id: "m1", id: 1 }, null, () => 1, () => undefined, { sampler, store, saveMs: 60_000, now: () => t });
  await mon.start();
  await flushAsync(); // the start sample: first sample after a resume saves at once
  assert.equal(store.saved.length, 1);
  for (let i = 1; i <= 3; i++) {
    t += 15_000;
    await sampler.tick();
  }
  assert.equal(store.saved.length, 1, "three more samples within 60 s: no save");
  assert.equal(mon.record!.samples.length, 4);
  t += 15_000;
  await sampler.tick();
  assert.equal(store.saved.length, 2, "60 s after the last save");
  assert.equal(store.saved[1].samples.length, 5);
  t += 1_000;
  await sampler.tick();
  assert.equal(store.saved.length, 2);
  mon.flush();
  assert.equal(store.saved.length, 3, "flush saves a dirty record");
  mon.flush();
  assert.equal(store.saved.length, 3, "and not a clean one");
  t += 1_000;
  const rec = await mon.stop([]);
  assert.equal(store.saved.length, 4, "stop saves at once");
  assert.ok(store.saved[3].ended_at && store.saved[3].summary);
  assert.equal(rec, mon.record);
});

// ---------------------------------------------------------------------------------------------
// captureConfig memoisation

test("memoise: single-flight per key, reuse within the TTL, rejected calls forgotten", async () => {
  let t = 0;
  let calls = 0;
  let fail = false;
  const f = memoise(async (k: string | null) => {
    calls++;
    await flushAsync();
    if (fail) throw new Error("boom");
    return `${k}:${calls}`;
  }, 60_000, () => t);
  const [a, b] = await Promise.all([f("x"), f("x")]);
  assert.equal(calls, 1);
  assert.equal(a, b);
  t += 59_999;
  assert.equal(await f("x"), a);
  assert.equal(await f(null), "null:2", "keys are separate");
  t += 1;
  assert.equal(await f("x"), "x:3", "expired after the TTL");
  fail = true;
  t += 60_000;
  await assert.rejects(f("y"));
  fail = false;
  assert.equal(await f("y"), "y:5", "a failure is not cached");
  f.clear();
  assert.equal(await f("x"), "x:6");
});

test("captureConfig: repeat calls within the TTL reuse one capture, each caller gets its own copy", async () => {
  clearConfigCache();
  const [a, b] = await Promise.all([captureConfig(null), captureConfig(null)]);
  const c = await captureConfig(null);
  assert.equal(a.captured_at, c.captured_at);
  assert.deepEqual(a, b);
  assert.notEqual(a, c);
  a.bot.container = "mutated";
  assert.equal((await captureConfig(null)).bot.container, null);
  clearConfigCache();
});
