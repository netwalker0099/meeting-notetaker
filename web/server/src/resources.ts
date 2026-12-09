/**
 * Per-meeting resource tracking: what the box spent on each call, recorded against the exact
 * settings in force, so runs with different beam sizes, window cadences or languages compare on
 * equal terms.
 *
 * A ResourceMonitor runs while a meeting is live. The box-wide readings are taken once per box, not
 * once per meeting: one SharedSampler (boxSampler) ticks every RESOURCE_SAMPLE_MS while at least one
 * monitor is registered (the timer starts with the first, stops with the last, and is unref'd) and
 * reads the GPU (nvidia-smi, or ioreg on Apple Silicon), the containers (one `docker stats` pass) and
 * the STT work once, then hands that reading to every registered monitor. Each monitor does only its
 * own part: find its bot's row, sum the STT lines in its own window (lastLog, now], push a sample.
 * At the end it writes a summary next to the samples under data/resources/. The configuration
 * snapshot is taken once at start from the running containers, not from files, so it reflects what
 * actually ran.
 *
 * STT work comes from `docker logs` of the CUDA worker, or from the file RESOURCE_STT_LOG names (the
 * native Parakeet shim on the Mac), which is appended one line per request and never rotated. That
 * file is tailed (SttLogTail): the first read takes the whole file, every later one only the bytes
 * appended since (a byte offset; a smaller size or a new inode means truncated or rotated, and the
 * offset resets). Parsed lines stay in memory for STT_CACHE_MS (6 h) and windows are cut from there;
 * a window older than that falls back to reading the file, so sttSince() keeps its old answers.
 *
 * Writes are throttled: a sample marks the record dirty and it is saved at most every
 * RESOURCE_SAVE_MS (60 s), plus once at start and on stop(); SIGINT/SIGTERM flush dirty records
 * before storage drains its queue. captureConfig() is memoised per bot container for
 * RESOURCE_CONFIG_TTL_MS (60 s, single-flight), since GET /api/resources calls it on every poll, and
 * nvidia-smi is not tried again once it was found missing.
 *
 * The bot container: Vexa's meetings list reports `bot_container_id` as the compose service name
 * (`mtg-9-ee44ce5e`) while the runtime creates the container under its project prefix
 * (`vexa-mtg-9-ee44ce5e`), so the name is resolved against the docker stats rows (findBotStats):
 * the id as given, then with a prefix, then the `mtg-<vexa id>-<hash>` pattern when the id is
 * missing altogether.
 *
 * Worker-log counters are box-wide: with several live meetings each record also carries how many
 * were live per sample, and the summary's per-meeting figures divide by that average.
 *
 * Attribution. Everything from docker stats is container-scoped (the bot, the STT worker, and the
 * total over every running container), so a person working on the same machine does not leak into
 * it. The GPU has no per-process accounting on this host (WDDM, WSL2), so `gpu_util_pct` and
 * `gpu_power_w` are the whole card, desktop included, and are kept as context only; the
 * attributable GPU figure is the worker's own log: STT seconds per wall second (`gpu_share_pct`).
 */
import { execFile } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, writeFileSync } from "node:fs";
import { cpus, hostname, totalmem } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { migrateLegacyFiles, refSlug, type LegacyResolver, type MeetingRef } from "./ref.js";
import type { Meeting, Segment } from "./types.js";
import { PG, resourceDocs } from "./storage.js";
import { sttEnvFile } from "./notetaker-home.js";

const exec = promisify(execFile);
const DATA_DIR = resolve(process.cwd(), process.env.RESOURCE_DIR ?? "data/resources");
export const SAMPLE_MS = Number(process.env.RESOURCE_SAMPLE_MS ?? 15000);
/** A live record is saved at most this often (plus at start and stop); samples in between stay in memory. */
const SAVE_MS = Number(process.env.RESOURCE_SAVE_MS ?? 60000);
/** captureConfig() results are reused per bot container for this long. */
const CONFIG_TTL_MS = Number(process.env.RESOURCE_CONFIG_TTL_MS ?? 60000);
/** How far back the in-memory STT log lines reach. */
const STT_CACHE_MS = 6 * 3600 * 1000;
const STT_CONTAINERS = (process.env.RESOURCE_STT_CONTAINERS ?? "transcription-transcription-worker-1-1").split(",").map((s) => s.trim()).filter(Boolean);
const RUNTIME_CONTAINER = process.env.RESOURCE_RUNTIME_CONTAINER ?? "vexa-v012-runtime-1";
/** Only containers whose names start with one of these count towards "Docker total": the Vexa stack
 *  (control plane, transcription unit, bots), not other containers a person runs on the same box. */
/** Whole-card GPU readings minus this much are attributed to the stack: the owner's desktop is
 *  assumed to hold a steady share while a meeting runs (RESOURCE_GPU_DESKTOP_BASELINE_PCT, default
 *  10) and a steady draw (RESOURCE_GPU_DESKTOP_BASELINE_W, default 25, the measured idle). */
const GPU_BASELINE_PCT = Number(process.env.RESOURCE_GPU_DESKTOP_BASELINE_PCT ?? 10);
const GPU_BASELINE_W = Number(process.env.RESOURCE_GPU_DESKTOP_BASELINE_W ?? 25);
const STACK_PREFIXES = (process.env.RESOURCE_STACK_PREFIXES ?? "vexa-,transcription-,mtg-").split(",").map((s) => s.trim()).filter(Boolean);
/** STT work from a log file instead of `docker logs` of the worker container: the native Parakeet shim
 *  on the Mac (tools/mac-stt/shim) writes the same "Worker N completed in Xs - Duration: Ys" lines
 *  plus "Audio: Ys, Engine: X". */
const STT_LOG = (process.env.RESOURCE_STT_LOG ?? "").trim() || null;
export type LogTz = "utc" | "local";
/** Timestamps in RESOURCE_STT_LOG. A native service logs in the host's local time (Python logging's
 *  default; the shim does), a container's `docker logs` in UTC. */
const STT_LOG_TZ: LogTz = (process.env.RESOURCE_STT_LOG_TZ ?? "local").trim().toLowerCase() === "utc" ? "utc" : "local";
/** The shim's settings file (engine, model, dtype, admission limit) when RESOURCE_STT_LOG is set:
 *  RESOURCE_STT_ENV, else $NOTETAKER_ETC (or $NOTETAKER_HOME/etc)/mac-stt.env, else ~/notetaker/etc/mac-stt.env
 *  (notetaker-home.ts). */
const STT_ENV_FILE = (process.env.RESOURCE_STT_ENV ?? "").trim() || sttEnvFile();

export interface ResourceConfig {
  captured_at: string;
  /** One line that names the run's settings, for tables: "beam5/best5 · win 4s/3s · en · notetaker1". */
  tag: string;
  host: { hostname: string; cpus: number; mem_gb: number };
  gpu: {
    name: string | null;
    driver: string | null;
    /** What the card columns come from: "nvidia-smi", "ioreg" (Apple GPU: Device Utilization % and
     *  in-use memory, no power), or null when the host has neither and the columns stay empty. */
    source: string | null;
    desktop_baseline_pct: number;
    desktop_baseline_w: number;
  };
  stt: {
    containers: string[];
    image: string | null;
    model_size: string | null;
    compute_type: string | null;
    device: string | null;
    /** "parakeet-mlx" for the Mac shim; null for the CUDA worker (model_size and compute_type name it). */
    engine: string | null;
    /** The log file the STT counters were read from (RESOURCE_STT_LOG), or null for `docker logs`. */
    log: string | null;
    beam_size: number;
    best_of: number;
    vad_min_silence_ms: number | null;
    max_active_requests: number | null;
  };
  bot: {
    container: string | null;
    image: string | null;
    submit_interval_sec: number | null;
    min_audio_sec: number | null;
    max_buffer_sec: number | null;
    reconfirm_sec: number | null;
    latency_mode: string | null;
    language: string;
  };
  notes: { rolling_model: string; final_model: string; rolling_minutes: number };
}

export interface ResourceSample {
  at: string;
  live_meetings: number;
  gpu_util_pct: number | null;
  gpu_mem_mb: number | null;
  gpu_power_w: number | null;
  /** Whole-card readings minus the desktop baseline, floored at zero: the stack's assumed share. */
  gpu_util_stack_pct: number | null;
  gpu_power_stack_w: number | null;
  bot_cpu_pct: number | null;
  bot_mem_mb: number | null;
  bot_rx_bytes: number | null;
  bot_tx_bytes: number | null;
  worker_cpu_pct: number | null;
  worker_mem_mb: number | null;
  /** The Vexa stack's containers summed (RESOURCE_STACK_PREFIXES): nothing from the host or other containers. */
  stack_cpu_pct: number | null;
  stack_mem_mb: number | null;
  stack_containers: number | null;
  /** Transcription requests completed on the workers since the previous sample (box-wide). */
  stt_requests: number;
  stt_gpu_s: number;
  stt_audio_s: number;
}

export interface ResourceSummary {
  minutes: number;
  samples: number;
  live_meetings_avg: number;
  gpu_util_avg_pct: number | null;
  gpu_util_max_pct: number | null;
  gpu_power_avg_w: number | null;
  /** Attributed to the stack by the desktop-baseline assumption (config.gpu.desktop_baseline_*). */
  gpu_util_stack_avg_pct: number | null;
  gpu_util_stack_max_pct: number | null;
  gpu_power_stack_avg_w: number | null;
  bot_cpu_avg_pct: number | null;
  bot_cpu_max_pct: number | null;
  bot_mem_max_mb: number | null;
  worker_cpu_avg_pct: number | null;
  stack_cpu_avg_pct: number | null;
  stack_mem_max_mb: number | null;
  net_in_mb: number | null;
  net_out_mb: number | null;
  net_in_mbps: number | null;
  net_out_mbps: number | null;
  /** Box-wide STT work over the meeting, then the per-meeting share (divided by live_meetings_avg). */
  stt_requests: number;
  stt_requests_per_min: number;
  stt_gpu_s: number;
  stt_gpu_s_per_min: number;
  /** Share of one GPU this meeting kept busy: stt_gpu_s per meeting / wall seconds. */
  gpu_share_pct: number;
  stt_audio_s: number;
  speech_s: number;
  /** Audio sent to the STT per second of speech in the transcript (1 = each second once). */
  reprocess_factor: number | null;
}

export interface ResourceRecord {
  meeting: { platform: string; native_meeting_id: string; id: number };
  config: ResourceConfig;
  started_at: string;
  ended_at: string | null;
  samples: ResourceSample[];
  summary: ResourceSummary | null;
  /** Set when the record was rebuilt after the fact from the STT worker log (tools/resource-backfill.ts). */
  reconstructed?: string;
}

const num = (v: string | undefined | null): number | null => {
  if (v === undefined || v === null || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

async function run(cmd: string, args: string[], timeoutMs = 8000): Promise<string> {
  const { stdout } = await exec(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return stdout;
}

async function containerEnv(name: string): Promise<Record<string, string>> {
  try {
    const out = await run("docker", ["inspect", "--format", "{{json .Config.Env}}", name]);
    const env: Record<string, string> = {};
    for (const kv of JSON.parse(out) as string[]) {
      const i = kv.indexOf("=");
      if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return env;
  } catch {
    return {};
  }
}

async function containerImage(name: string): Promise<string | null> {
  try {
    return (await run("docker", ["inspect", "--format", "{{.Config.Image}}", name])).trim() || null;
  } catch {
    return null;
  }
}

/** `KEY=value`, `export KEY=value` and the shim's `: "${KEY:=value}"` default lines of a shell env file. */
export function parseSttEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const dflt = /^:\s*"?\$\{([A-Z0-9_]+):-?=([^}]*)\}"?/.exec(line);
    if (dflt) {
      out[dflt[1]] = dflt[2].replace(/^"|"$/g, "");
      continue;
    }
    const kv = /^(?:export\s+)?([A-Z0-9_]+)=("([^"]*)"|'([^']*)'|[^\s#]*)/.exec(line);
    if (kv) out[kv[1]] = kv[3] ?? kv[4] ?? kv[2];
  }
  return out;
}

const STARTUP_LINE = /Worker \d+ starting up - engine=([^,\s]+), model=([^,\s]+)(?:, max_active=(\d+))?/;

/** Engine, model and limits of the file-logged STT (the Mac shim): RESOURCE_STT_ENGINE/MODEL, else
 *  the shim's env file, else its latest "starting up" line in the log (SttLogTail.startup). */
function sttFileConfig(startup: RegExpExecArray | null): { engine: string | null; model: string | null; dtype: string | null; max_active: number | null } {
  let env: Record<string, string> = {};
  try {
    env = parseSttEnv(readFileSync(STT_ENV_FILE, "utf8"));
  } catch {
    /* no env file: fall through to the log */
  }
  const pick = (...vals: (string | undefined)[]) => vals.map((v) => v?.trim()).find((v) => v) ?? null;
  return {
    engine: pick(process.env.RESOURCE_STT_ENGINE, env.STT_ENGINE, env.ENGINE, startup?.[1]),
    model: pick(process.env.RESOURCE_STT_MODEL, env.STT_MODEL, env.MODEL, startup?.[2]),
    dtype: pick(env.PARAKEET_DTYPE, env.COMPUTE_TYPE),
    max_active: num(env.MAX_ACTIVE_REQUESTS) ?? num(startup?.[3]),
  };
}

export interface GpuReading { util: number | null; mem_mb: number | null; power_w: number | null }

/** Apple GPU counters from `ioreg -r -c IOAccelerator -d 1` (no root needed): "Device Utilization %"
 *  and "In use system memory" of PerformanceStatistics; the accelerator's "model" names the chip. */
export function parseIoregGpu(text: string): GpuReading & { name: string | null } {
  const stats = /"PerformanceStatistics"\s*=\s*\{([^}]*)\}/.exec(text)?.[1] ?? "";
  const util = /"Device Utilization %"\s*=\s*(\d+)/.exec(stats);
  const mem = /"In use system memory"\s*=\s*(\d+)/.exec(stats);
  const name = /"model"\s*=\s*"([^"]+)"/.exec(text);
  return { util: util ? Number(util[1]) : null, mem_mb: mem ? Math.round(Number(mem[1]) / 2 ** 20) : null, power_w: null, name: name?.[1] ?? null };
}

let nvidiaPresent: boolean | null = null; // null = not tried yet; false once nvidia-smi is not on PATH

/** One GPU reading: nvidia-smi where it exists, ioreg on a Mac, otherwise all null. */
export async function sampleGpu(): Promise<GpuReading> {
  if (nvidiaPresent !== false) {
    try {
      const out = await run("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,power.draw", "--format=csv,noheader,nounits"]);
      nvidiaPresent = true;
      const [util, mem, power] = out.trim().split(",").map((v) => num(v));
      return { util: util ?? null, mem_mb: mem ?? null, power_w: power ?? null };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") nvidiaPresent = false;
      else return { util: null, mem_mb: null, power_w: null };
    }
  }
  if (process.platform === "darwin") {
    try {
      const { name: _n, ...reading } = parseIoregGpu(await run("ioreg", ["-r", "-c", "IOAccelerator", "-d", "1"]));
      return reading;
    } catch {
      /* no accelerator service */
    }
  }
  return { util: null, mem_mb: null, power_w: null };
}

async function gpuInfo(): Promise<{ name: string | null; driver: string | null; source: string | null }> {
  // Once nvidia-smi was found missing (ENOENT, here or in sampleGpu) it is not spawned again.
  const nv =
    nvidiaPresent === false
      ? ""
      : await run("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"]).then(
          (out) => ((nvidiaPresent = true), out),
          (e: NodeJS.ErrnoException) => {
            if (e.code === "ENOENT") nvidiaPresent = false;
            return "";
          },
        );
  if (nv.trim()) {
    const [name, driver] = nv.trim().split(",").map((s) => s.trim());
    return { name: name || null, driver: driver || null, source: "nvidia-smi" };
  }
  if (process.platform === "darwin") {
    const [chip, io] = await Promise.all([
      run("sysctl", ["-n", "machdep.cpu.brand_string"]).catch(() => ""),
      run("ioreg", ["-r", "-c", "IOAccelerator", "-d", "1"]).catch(() => ""),
    ]);
    const g = parseIoregGpu(io);
    return { name: chip.trim() || g.name, driver: null, source: g.util === null ? null : "ioreg" };
  }
  return { name: null, driver: null, source: null };
}

/** Wrap `fn` so a result is reused per key for `ttlMs`, and concurrent callers for one key share a
 *  single call (a rejected call is forgotten at once). Expired entries are dropped as calls come in. */
export function memoise<K, V>(fn: (k: K) => Promise<V>, ttlMs: number, now: () => number = Date.now): ((k: K) => Promise<V>) & { clear(): void } {
  const cache = new Map<K, { at: number; value: Promise<V> }>();
  const call = (k: K): Promise<V> => {
    const t = now();
    for (const [key, e] of cache) if (t - e.at >= ttlMs) cache.delete(key);
    const hit = cache.get(k);
    if (hit) return hit.value;
    const value = fn(k);
    cache.set(k, { at: t, value });
    value.catch(() => {
      if (cache.get(k)?.value === value) cache.delete(k);
    });
    return value;
  };
  return Object.assign(call, { clear: () => cache.clear() });
}

const configMemo = memoise(captureConfigNow, CONFIG_TTL_MS);

/** Snapshot the settings in force, read from the running containers and the GPU: memoised per bot
 *  container for RESOURCE_CONFIG_TTL_MS. Each caller gets its own copy (monitors edit theirs). */
export async function captureConfig(botContainer: string | null): Promise<ResourceConfig> {
  return structuredClone(await configMemo(botContainer));
}

/** Drop memoised captureConfig() results (tests). */
export function clearConfigCache(): void {
  configMemo.clear();
}

async function captureConfigNow(botContainer: string | null): Promise<ResourceConfig> {
  const [wEnv, wImage, rEnv, gpu] = await Promise.all([
    STT_LOG ? Promise.resolve({} as Record<string, string>) : containerEnv(STT_CONTAINERS[0]),
    STT_LOG ? Promise.resolve(null) : containerImage(STT_CONTAINERS[0]),
    containerEnv(RUNTIME_CONTAINER),
    gpuInfo(),
  ]);
  const file = sttTail ? (sttTail.refresh(), sttFileConfig(sttTail.startup)) : null;
  const beam = num(wEnv.BEAM_SIZE) ?? 5;
  const best = num(wEnv.BEST_OF) ?? 5;
  const language = (process.env.BOT_LANGUAGE ?? "en").trim() || "en";
  const bot = {
    container: botContainer,
    image: rEnv.BROWSER_IMAGE ?? null,
    submit_interval_sec: num(rEnv.BOT_SPEAKER_SUBMIT_INTERVAL_SEC),
    min_audio_sec: num(rEnv.BOT_SPEAKER_MIN_AUDIO_SEC),
    max_buffer_sec: num(rEnv.BOT_SPEAKER_MAX_BUFFER_SEC),
    reconfirm_sec: num(rEnv.BOT_TRANSCRIPT_RECONFIRM_SEC),
    latency_mode: (rEnv.BOT_TRANSCRIPTION_LATENCY ?? "").trim() || null,
    language,
  };
  const imageTag = bot.image?.split(":").pop() ?? "?";
  const win = bot.submit_interval_sec !== null || bot.min_audio_sec !== null ? `win ${bot.submit_interval_sec ?? 2}s/${bot.min_audio_sec ?? 2}s` : "win stock";
  // The decode half of the tag: beam/best-of for the CUDA worker, engine/model for the shim.
  const decode = file ? `${file.engine ?? "stt"}${file.model ? "/" + file.model.split("/").pop() : ""}` : `beam${beam}/best${best}`;
  return {
    captured_at: new Date().toISOString(),
    tag: `${decode} · ${win} · ${language} · ${imageTag}`,
    host: { hostname: hostname(), cpus: cpus().length, mem_gb: Math.round(totalmem() / 2 ** 30) },
    gpu: { ...gpu, desktop_baseline_pct: GPU_BASELINE_PCT, desktop_baseline_w: GPU_BASELINE_W },
    stt: {
      containers: STT_LOG ? [] : STT_CONTAINERS,
      image: wImage,
      model_size: file?.model ?? wEnv.MODEL_SIZE ?? null,
      compute_type: file?.dtype ?? wEnv.COMPUTE_TYPE ?? null,
      device: file ? "mlx" : wEnv.DEVICE ?? null,
      engine: file?.engine ?? null,
      log: STT_LOG,
      beam_size: beam,
      best_of: best,
      vad_min_silence_ms: num(wEnv.VAD_MIN_SILENCE_DURATION_MS),
      max_active_requests: file?.max_active ?? num(wEnv.MAX_ACTIVE_REQUESTS) ?? num(wEnv.MAX_CONCURRENT_TRANSCRIPTIONS),
    },
    bot,
    notes: {
      rolling_model: process.env.NOTES_ROLLING_MODEL ?? "claude-haiku-5-5",
      final_model: process.env.NOTES_FINAL_MODEL ?? "claude-opus-5-5",
      rolling_minutes: Number(process.env.NOTES_ROLLING_MINUTES ?? 3),
    },
  };
}

/** "1.511GiB", "59.8MB", "4.1kB" → bytes. Docker prints decimal units for network, binary for memory. */
export function parseSize(s: string): number | null {
  const m = /^\s*([\d.]+)\s*([kKMGT]?i?B)\s*$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  const u = m[2];
  const table: Record<string, number> = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KiB: 1024, kiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };
  return table[u] === undefined ? null : n * table[u];
}

export interface Stats { id?: string; cpu_pct: number | null; mem_bytes: number | null; rx: number | null; tx: number | null }

/** One docker stats pass over every running container (no names: a bot that just exited is simply absent). */
async function dockerStats(): Promise<Map<string, Stats>> {
  const out = new Map<string, Stats>();
  let text = "";
  try {
    text = await run("docker", ["stats", "--no-stream", "--format", "{{json .}}"], 15000);
  } catch (e) {
    text = (e as { stdout?: string }).stdout ?? "";
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as { Name: string; ID?: string; Container?: string; CPUPerc: string; MemUsage: string; NetIO: string };
      const [used] = j.MemUsage.split("/");
      const [rx, tx] = j.NetIO.split("/");
      const whole = (v: number | null) => (v === null ? null : Math.round(v));
      out.set(j.Name, { id: j.Container ?? j.ID, cpu_pct: num(j.CPUPerc.replace("%", "")), mem_bytes: whole(parseSize(used)), rx: whole(parseSize(rx)), tx: whole(parseSize(tx)) });
    } catch {
      /* skip */
    }
  }
  return out;
}

/** The bot's row in a docker stats pass, by the id Vexa gave, a prefixed form of it (the runtime
 *  creates `vexa-mtg-9-ee44ce5e` for `mtg-9-ee44ce5e`), a container id, or, with no usable id, the
 *  `mtg-<vexa id>-<hash>` name pattern. */
export function findBotStats<T extends { id?: string }>(stats: Map<string, T>, botContainer: string | null | undefined, vexaId: number | null | undefined): { name: string; stats: T } | null {
  const id = botContainer?.trim() || null;
  if (id) {
    const exact = stats.get(id);
    if (exact) return { name: id, stats: exact };
    for (const [name, v] of stats) {
      if (name.endsWith(`-${id}`) || name.endsWith(`_${id}`) || name.endsWith(`/${id}`)) return { name, stats: v };
      if (/^[0-9a-f]{12,64}$/.test(id) && v.id?.startsWith(id)) return { name, stats: v };
    }
  }
  if (vexaId !== null && vexaId !== undefined && Number.isInteger(vexaId)) {
    const re = new RegExp(`(^|[-_/])mtg-${vexaId}-[0-9a-f]+$`);
    for (const [name, v] of stats) if (re.test(name)) return { name, stats: v };
  }
  return null;
}

const LOG_LINE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}),(\d{3}) - transcription\.main - INFO - Worker \d+ completed in ([\d.]+)s - Duration: ([\d.]+)s(.*)$/;

export interface WorkerLine {
  /** Completion time as UTC ISO. */
  at: string;
  /** Seconds the model spent on the request (the GPU-seconds counter). */
  elapsed_s: number;
  /** Duration the worker reported (speech it found, for the CUDA worker). */
  duration_s: number;
  /** Audio submitted: the shim's "Audio:" field when present, else the Duration. */
  audio_s: number;
  engine: string | null;
}

/** One "Worker N completed in Xs - Duration: Ys" line (Vexa's CUDA worker or the Mac shim, whose lines
 *  add ", Audio: Ys, Engine: X"). `tz` says what clock the timestamp is on. */
export function parseWorkerLine(line: string, tz: LogTz = "utc"): WorkerLine | null {
  const m = LOG_LINE.exec(line);
  if (!m) return null;
  const [y, mo, d, h, mi, s, ms] = m.slice(1, 8).map(Number);
  const at = tz === "utc" ? new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms)) : new Date(y, mo - 1, d, h, mi, s, ms);
  const tail = m[10];
  const audio = /Audio: ([\d.]+)s/.exec(tail);
  const engine = /Engine: ([^,\s]+)/.exec(tail);
  const duration = Number(m[9]);
  return { at: at.toISOString(), elapsed_s: Number(m[8]), duration_s: duration, audio_s: audio ? Number(audio[1]) : duration, engine: engine?.[1] ?? null };
}

export interface SttWork {
  requests: number;
  gpu_s: number;
  audio_s: number;
  /** Completion time of the latest request counted, or `since` when none was. */
  last: string;
  /** Engine named on the counted lines (the shim's field); null for the CUDA worker. */
  engine: string | null;
}

/** Every worker line of `text`, in file order. */
export function parseWorkerLines(text: string, tz: LogTz = "utc"): WorkerLine[] {
  const out: WorkerLine[] = [];
  for (const line of text.split(/\r?\n/)) {
    const w = parseWorkerLine(line, tz);
    if (w) out.push(w);
  }
  return out;
}

/** Sum the worker lines completed after `sinceIso` (exclusive) and up to `untilIso` (inclusive). */
export function sumWork(lines: Iterable<WorkerLine>, sinceIso: string, untilIso?: string): SttWork {
  const since = Date.parse(sinceIso);
  const until = untilIso ? Date.parse(untilIso) : Infinity;
  const work: SttWork = { requests: 0, gpu_s: 0, audio_s: 0, last: sinceIso, engine: null };
  let lastMs = -Infinity;
  for (const w of lines) {
    const t = Date.parse(w.at);
    if (t <= since || t > until) continue;
    work.requests++;
    work.gpu_s += w.elapsed_s;
    work.audio_s += w.audio_s;
    if (w.engine) work.engine = w.engine;
    if (t > lastMs) {
      lastMs = t;
      work.last = w.at;
    }
  }
  return work;
}

/** Sum the worker lines of `text` completed after `sinceIso` (exclusive) and up to `untilIso` (inclusive). */
export function sttFromText(text: string, sinceIso: string, untilIso?: string, tz: LogTz = "utc"): SttWork {
  return sumWork(parseWorkerLines(text, tz), sinceIso, untilIso);
}

const TAIL_CHUNK = 8 * 1024 * 1024;

/**
 * An append-only STT log read incrementally: refresh() reads only the bytes appended since the last
 * call (whole lines; a trailing partial line waits for its newline), parses them, and keeps the
 * worker lines of the last `horizonMs` in memory. The first refresh reads the whole file. A file
 * smaller than the offset (truncated) or with a new inode (rotated) is read again from the start;
 * lines already held are kept, they are still past work.
 */
export class SttLogTail {
  private entries: { t: number; w: WorkerLine }[] = [];
  private offset = 0;
  private ino: number | null = null;
  /** Lines completed after this instant (ms) are all in memory; Infinity until the first refresh. */
  private coversFrom = Infinity;
  /** The latest "Worker N starting up - engine=…, model=…" line seen, for sttFileConfig. */
  startup: RegExpExecArray | null = null;

  constructor(
    readonly path: string,
    readonly tz: LogTz = "utc",
    readonly horizonMs = STT_CACHE_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Byte offset of the next unread line (tests). */
  get position(): number {
    return this.offset;
  }

  /** Read what was appended since the last call; returns the worker lines it added. */
  refresh(): WorkerLine[] {
    const fresh: WorkerLine[] = [];
    let fd: number | null = null;
    try {
      fd = openSync(this.path, "r");
      const st = fstatSync(fd);
      if (st.size < this.offset || (this.ino !== null && st.ino !== this.ino)) this.offset = 0;
      this.ino = st.ino;
      const buf = Buffer.allocUnsafe(Math.min(TAIL_CHUNK, Math.max(1, st.size - this.offset)));
      while (this.offset < st.size) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, st.size - this.offset), this.offset);
        if (n <= 0) break;
        const nl = buf.lastIndexOf(10, n - 1);
        // A line longer than a whole chunk is not a worker line: skip the chunk rather than stall.
        const end = nl >= 0 ? nl + 1 : n === TAIL_CHUNK ? n : 0;
        if (end === 0) break; // partial last line: wait for the rest
        this.offset += end;
        for (const line of buf.toString("utf8", 0, end).split(/\r?\n/)) {
          const s = STARTUP_LINE.exec(line);
          if (s) this.startup = s;
          const w = parseWorkerLine(line, this.tz);
          if (!w) continue;
          fresh.push(w);
          this.entries.push({ t: Date.parse(w.at), w });
        }
      }
    } catch {
      /* not there yet, or unreadable: nothing new */
    } finally {
      if (fd !== null) closeSync(fd);
    }
    const cutoff = this.now() - this.horizonMs;
    if (this.entries.length && this.entries[0].t <= cutoff) this.entries = this.entries.filter((e) => e.t > cutoff);
    this.coversFrom = cutoff;
    return fresh;
  }

  /** Worker lines completed in (since, until], in file order: refreshed first, served from memory
   *  when the window is inside the horizon, else from a full read of the file. */
  window(sinceIso: string, untilIso?: string): WorkerLine[] {
    this.refresh();
    const since = Date.parse(sinceIso);
    const until = untilIso ? Date.parse(untilIso) : Infinity;
    if (!(since >= this.coversFrom)) {
      let text = "";
      try {
        text = readFileSync(this.path, "utf8");
      } catch {
        /* no work seen */
      }
      return parseWorkerLines(text, this.tz).filter((w) => {
        const t = Date.parse(w.at);
        return t > since && t <= until;
      });
    }
    const out: WorkerLine[] = [];
    for (const e of this.entries) if (e.t > since && e.t <= until) out.push(e.w);
    return out;
  }
}

const sttTail = STT_LOG ? new SttLogTail(STT_LOG, STT_LOG_TZ) : null;

/** Worker lines completed in (since, until], box-wide: from RESOURCE_STT_LOG (tailed) when set, else
 *  from `docker logs` of each RESOURCE_STT_CONTAINERS worker. */
async function sttLines(sinceIso: string, untilIso?: string): Promise<WorkerLine[]> {
  if (sttTail) return sttTail.window(sinceIso, untilIso);
  let text = "";
  for (const c of STT_CONTAINERS) {
    try {
      // docker logs writes the app's lines to stderr; collect both. --since is inclusive at second
      // granularity, so the parser's exclusive bound does the exact cut.
      const r = await exec("docker", ["logs", "--since", sinceIso, ...(untilIso ? ["--until", untilIso] : []), c], { timeout: 10000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
      text += r.stdout + "\n" + r.stderr + "\n";
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string };
      text += (err.stdout ?? "") + "\n" + (err.stderr ?? "") + "\n";
    }
  }
  return parseWorkerLines(text, "utc");
}

/** Transcription requests completed since `sinceIso` (exclusive), box-wide: from RESOURCE_STT_LOG when
 *  set, else from `docker logs` of each RESOURCE_STT_CONTAINERS worker. */
export async function sttSince(sinceIso: string, untilIso?: string): Promise<SttWork> {
  return sumWork(await sttLines(sinceIso, untilIso), sinceIso, untilIso);
}

export class ResourceStore {
  constructor() {
    mkdirSync(DATA_DIR, { recursive: true });
  }
  private path(m: MeetingRef) {
    return resolve(DATA_DIR, `${refSlug(m)}.json`);
  }
  /** Move series-keyed files (pre instance keys) onto the newest call of each series. */
  migrateLegacy(resolveId: LegacyResolver): string[] {
    return migrateLegacyFiles(DATA_DIR, resolveId);
  }
  load(m: MeetingRef): ResourceRecord | null {
    if (PG) return resourceDocs.get(m) as ResourceRecord | null;
    const p = this.path(m);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, "utf8")) as ResourceRecord;
    } catch {
      return null;
    }
  }
  save(rec: ResourceRecord) {
    if (PG) return resourceDocs.set(rec.meeting, rec);
    writeFileSync(this.path(rec.meeting), JSON.stringify(rec, null, 1));
  }
  /** Every record's header and summary, newest first, without the sample arrays. */
  all(): Omit<ResourceRecord, "samples">[] {
    const out: Omit<ResourceRecord, "samples">[] = [];
    if (PG) {
      for (const { doc } of resourceDocs.all()) {
        const { samples: _s, ...rest } = doc as ResourceRecord;
        out.push(rest);
      }
      return out.sort((a, b) => b.started_at.localeCompare(a.started_at));
    }
    for (const f of readdirSync(DATA_DIR)) {
      if (!f.endsWith(".json")) continue;
      try {
        const { samples: _s, ...rest } = JSON.parse(readFileSync(resolve(DATA_DIR, f), "utf8")) as ResourceRecord;
        out.push(rest);
      } catch {
        /* skip */
      }
    }
    return out.sort((a, b) => b.started_at.localeCompare(a.started_at));
  }
}

export const resourceStore = new ResourceStore();

/** Summarise a record; `speechSec` is the transcript's spoken seconds (sum of segment durations). */
export function summarise(rec: ResourceRecord, speechSec: number, endedAt: string): ResourceSummary {
  const s = rec.samples;
  const wallSec = Math.max(1, (Date.parse(endedAt) - Date.parse(rec.started_at)) / 1000);
  const minutes = wallSec / 60;
  const vals = (f: (x: ResourceSample) => number | null) => s.map(f).filter((v): v is number => v !== null);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const max = (xs: number[]) => (xs.length ? Math.max(...xs) : null);
  const liveAvg = avg(vals((x) => x.live_meetings)) ?? 1;
  const share = Math.max(1, liveAvg);
  const rx = vals((x) => x.bot_rx_bytes);
  const tx = vals((x) => x.bot_tx_bytes);
  const netIn = rx.length ? Math.max(...rx) - Math.min(...rx) : null;
  const netOut = tx.length ? Math.max(...tx) - Math.min(...tx) : null;
  const sttReq = s.reduce((n, x) => n + x.stt_requests, 0);
  const sttGpu = s.reduce((n, x) => n + x.stt_gpu_s, 0);
  const sttAudio = s.reduce((n, x) => n + x.stt_audio_s, 0);
  const r = (v: number | null, d = 2) => (v === null ? null : Number(v.toFixed(d)));
  return {
    minutes: r(minutes, 1)!,
    samples: s.length,
    live_meetings_avg: r(liveAvg, 2)!,
    gpu_util_avg_pct: r(avg(vals((x) => x.gpu_util_pct)), 0),
    gpu_util_max_pct: r(max(vals((x) => x.gpu_util_pct)), 0),
    gpu_power_avg_w: r(avg(vals((x) => x.gpu_power_w)), 0),
    gpu_util_stack_avg_pct: r(avg(vals((x) => x.gpu_util_stack_pct)), 0),
    gpu_util_stack_max_pct: r(max(vals((x) => x.gpu_util_stack_pct)), 0),
    gpu_power_stack_avg_w: r(avg(vals((x) => x.gpu_power_stack_w)), 0),
    bot_cpu_avg_pct: r(avg(vals((x) => x.bot_cpu_pct)), 0),
    bot_cpu_max_pct: r(max(vals((x) => x.bot_cpu_pct)), 0),
    bot_mem_max_mb: r(max(vals((x) => x.bot_mem_mb)), 0),
    worker_cpu_avg_pct: r(avg(vals((x) => x.worker_cpu_pct)), 0),
    stack_cpu_avg_pct: r(avg(vals((x) => x.stack_cpu_pct)), 0),
    stack_mem_max_mb: r(max(vals((x) => x.stack_mem_mb)), 0),
    net_in_mb: r(netIn === null ? null : netIn / 1e6, 1),
    net_out_mb: r(netOut === null ? null : netOut / 1e6, 1),
    net_in_mbps: r(netIn === null ? null : (netIn * 8) / wallSec / 1e6, 2),
    net_out_mbps: r(netOut === null ? null : (netOut * 8) / wallSec / 1e6, 2),
    stt_requests: sttReq,
    stt_requests_per_min: r(sttReq / share / minutes, 1)!,
    stt_gpu_s: r(sttGpu, 1)!,
    stt_gpu_s_per_min: r(sttGpu / share / minutes, 1)!,
    gpu_share_pct: r((sttGpu / share / wallSec) * 100, 0)!,
    stt_audio_s: r(sttAudio, 0)!,
    speech_s: r(speechSec, 0)!,
    reprocess_factor: speechSec > 0 ? r(sttAudio / share / speechSec, 2) : null,
  };
}

export function speechSeconds(segments: Iterable<Segment>): number {
  let t = 0;
  for (const s of segments) t += Math.max(0, s.end - s.start);
  return t;
}

/** One box-wide reading, shared by every live monitor for one tick. */
export interface BoxReading {
  at: string;
  gpu: GpuReading;
  stats: Map<string, Stats>;
  /** Worker lines completed after `stt_from` (exclusive), in log order. */
  stt: WorkerLine[];
  stt_from: string;
}

/** Where a SharedSampler gets its readings: docker, the GPU and the STT log in production, stubs in tests. */
export interface SamplerSources {
  gpu: () => Promise<GpuReading>;
  stats: () => Promise<Map<string, Stats>>;
  stt: (sinceIso: string) => Promise<WorkerLine[]>;
}

/** A registered consumer of box readings (a ResourceMonitor). */
export interface SampleSink {
  /** Start of the STT window this sink still needs (its last counted line). */
  sttFrom(): string;
  take(reading: BoxReading): void;
}

/**
 * Takes the box-wide readings once per tick for every registered sink. The interval runs only while
 * a sink is registered and is unref'd, so it never holds the process open. read() is single-flight:
 * a caller that arrives while a reading is being taken gets that same reading.
 */
export class SharedSampler {
  private readonly sinks = new Set<SampleSink>();
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<BoxReading> | null = null;
  private ticking = false;

  constructor(
    private readonly sources: SamplerSources,
    private readonly intervalMs = SAMPLE_MS,
  ) {}

  get size(): number {
    return this.sinks.size;
  }

  get running(): boolean {
    return this.timer !== null;
  }

  register(sink: SampleSink): void {
    this.sinks.add(sink);
    if (!this.timer) {
      this.timer = setInterval(() => void this.tick(), this.intervalMs);
      this.timer.unref();
    }
  }

  unregister(sink: SampleSink): void {
    this.sinks.delete(sink);
    if (!this.sinks.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One reading of the box, its STT lines starting at the earliest window any sink still needs. */
  read(): Promise<BoxReading> {
    if (!this.inflight) {
      this.inflight = this.collect().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async collect(): Promise<BoxReading> {
    let from: string | null = null;
    for (const s of this.sinks) {
      const f = s.sttFrom();
      if (from === null || Date.parse(f) < Date.parse(from)) from = f;
    }
    const sttFrom = from ?? new Date().toISOString();
    const [gpu, stats, stt] = await Promise.all([this.sources.gpu(), this.sources.stats(), this.sources.stt(sttFrom)]);
    return { at: new Date().toISOString(), gpu, stats, stt, stt_from: sttFrom };
  }

  /** One interval: a reading, handed to every sink still registered. Overlapping ticks are skipped. */
  async tick(): Promise<void> {
    if (this.ticking || !this.sinks.size) return;
    this.ticking = true;
    try {
      const reading = await this.read();
      for (const s of [...this.sinks]) {
        if (!this.sinks.has(s)) continue;
        try {
          s.take(reading);
        } catch {
          /* a sink reports its own failures */
        }
      }
    } catch {
      /* sources swallow their own errors; nothing to hand out this tick */
    } finally {
      this.ticking = false;
    }
  }
}

/** The process-wide sampler every ResourceMonitor registers with by default. */
export const boxSampler = new SharedSampler({ gpu: sampleGpu, stats: dockerStats, stt: (since) => sttLines(since) });

/** Monitors with a record that may hold unsaved samples, flushed on SIGINT/SIGTERM. */
const openMonitors = new Set<ResourceMonitor>();
let flushOnSignalInstalled = false;
function installFlushOnSignal() {
  if (flushOnSignalInstalled) return;
  flushOnSignalInstalled = true;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    // Prepended so the saves are queued before storage's own handler drains the queue.
    process.prependOnceListener(sig, () => {
      for (const m of openMonitors) m.flush();
      // Nobody else handles the signal: keep its default effect, exiting.
      if (process.listenerCount(sig) === 0) process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
}

export interface MonitorOptions {
  sampler?: SharedSampler;
  store?: Pick<ResourceStore, "load" | "save">;
  /** Minimum ms between saves of a live record (RESOURCE_SAVE_MS). */
  saveMs?: number;
  now?: () => number;
}

/**
 * One monitor per live meeting. `liveCount` tells the sampler how many meetings are live right now
 * so the box-wide STT counters can be apportioned later. The readings come from the shared sampler
 * (register on start, unregister on stop); `opts` swaps in a sampler, store or clock for tests.
 */
export class ResourceMonitor implements SampleSink {
  private rec: ResourceRecord | null = null;
  private lastLog = new Date().toISOString();
  /** The reading last turned into a sample: a tick and stop() can be handed the same one. */
  private lastReading: BoxReading | null = null;
  private dirty = false;
  private lastSave = 0;
  /** The bot's docker stats name once resolved (see findBotStats). */
  private botName: string | null = null;
  private readonly sampler: SharedSampler;
  private readonly store: Pick<ResourceStore, "load" | "save">;
  private readonly saveMs: number;
  private readonly now: () => number;

  constructor(
    private readonly meeting: MeetingRef,
    private readonly botContainer: string | null,
    private readonly liveCount: () => number,
    private readonly log: (msg: string, data?: unknown) => void,
    opts: MonitorOptions = {},
  ) {
    this.sampler = opts.sampler ?? boxSampler;
    this.store = opts.store ?? resourceStore;
    this.saveMs = opts.saveMs ?? SAVE_MS;
    this.now = opts.now ?? Date.now;
  }

  get record(): ResourceRecord | null {
    return this.rec;
  }

  async start(): Promise<void> {
    const existing = this.store.load(this.meeting);
    if (existing && !existing.ended_at) {
      // Server restarted mid-meeting: keep sampling into the same record.
      this.rec = existing;
    } else {
      this.rec = { meeting: this.meeting, config: await captureConfig(this.botContainer), started_at: new Date().toISOString(), ended_at: null, samples: [], summary: null };
      this.save();
    }
    this.lastLog = new Date().toISOString();
    openMonitors.add(this);
    installFlushOnSignal();
    this.sampler.register(this);
    void this.sampleNow();
  }

  sttFrom(): string {
    return this.lastLog;
  }

  /** A reading taken now (or the one in flight) turned into a sample. */
  private async sampleNow(): Promise<void> {
    try {
      this.take(await this.sampler.read());
    } catch (err) {
      this.log("resource sample failed", err);
    }
  }

  /** Turn one box reading into this meeting's sample; saves once RESOURCE_SAVE_MS has passed. */
  take(reading: BoxReading): void {
    if (!this.rec || reading === this.lastReading) return;
    this.lastReading = reading;
    try {
      const { gpu, stats } = reading;
      const stt = sumWork(reading.stt, this.lastLog);
      let stackCpu = 0;
      let stackMem = 0;
      let stackN = 0;
      for (const [name, v] of stats) {
        if (!STACK_PREFIXES.some((p) => name.startsWith(p))) continue;
        stackN++;
        stackCpu += v.cpu_pct ?? 0;
        stackMem += v.mem_bytes ?? 0;
      }
      this.lastLog = stt.last;
      const { util, mem_mb: mem, power_w: power } = gpu;
      const found = findBotStats(stats, this.botName ?? this.botContainer, this.meeting.id);
      if (found && found.name !== this.botName) {
        this.botName = found.name;
        if (this.rec.config.bot.container !== found.name) this.rec.config.bot.container = found.name; // the name docker knows, not Vexa's short form
      }
      const bot = found?.stats;
      const worker = STT_LOG ? undefined : stats.get(STT_CONTAINERS[0]);
      this.rec.samples.push({
        at: reading.at,
        live_meetings: Math.max(1, this.liveCount()),
        gpu_util_pct: util ?? null,
        gpu_mem_mb: mem ?? null,
        gpu_power_w: power ?? null,
        gpu_util_stack_pct: util === null ? null : Math.max(0, util - GPU_BASELINE_PCT),
        gpu_power_stack_w: power === null ? null : Number(Math.max(0, power - GPU_BASELINE_W).toFixed(1)),
        bot_cpu_pct: bot?.cpu_pct ?? null,
        bot_mem_mb: bot?.mem_bytes === null || bot?.mem_bytes === undefined ? null : Math.round(bot.mem_bytes / 2 ** 20),
        bot_rx_bytes: bot?.rx ?? null,
        bot_tx_bytes: bot?.tx ?? null,
        worker_cpu_pct: worker?.cpu_pct ?? null,
        worker_mem_mb: worker?.mem_bytes === null || worker?.mem_bytes === undefined ? null : Math.round(worker.mem_bytes / 2 ** 20),
        stack_cpu_pct: stackN ? Number(stackCpu.toFixed(1)) : null,
        stack_mem_mb: stackN ? Math.round(stackMem / 2 ** 20) : null,
        stack_containers: stackN || null,
        stt_requests: stt.requests,
        stt_gpu_s: Number(stt.gpu_s.toFixed(2)),
        stt_audio_s: Number(stt.audio_s.toFixed(1)),
      });
      this.dirty = true;
      if (this.now() - this.lastSave >= this.saveMs) this.save();
    } catch (err) {
      this.log("resource sample failed", err);
    }
  }

  /** Save the record now if it holds unsaved samples. Synchronous: a file write, or a Postgres write
   *  queued (and snapshotted) at once, which storageFlush() drains on shutdown. */
  flush(): void {
    if (this.dirty) this.save();
  }

  private save(): void {
    if (!this.rec) return;
    this.store.save(this.rec);
    this.dirty = false;
    this.lastSave = this.now();
  }

  async stop(segments: Iterable<Segment>): Promise<ResourceRecord | null> {
    if (!this.rec) {
      this.sampler.unregister(this);
      return null;
    }
    await this.sampleNow(); // last window of STT work after the bot left
    this.sampler.unregister(this);
    const endedAt = new Date().toISOString();
    this.rec.ended_at = endedAt;
    this.rec.summary = summarise(this.rec, speechSeconds(segments), endedAt);
    this.save();
    openMonitors.delete(this);
    return this.rec;
  }
}
