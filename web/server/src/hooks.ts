/**
 * Meeting-end hooks. When a call this server watched ends (Vexa status terminal and the feed's
 * final-notes pass settled), run in order, each step independent and logged in the delivery log
 * (hooks-store.ts):
 *
 *   1. final_notes  make sure final notes exist (through the notes engine, under the daily cap)
 *   2. email        mail the HTML export to whoever sent the bot (Graph sendMail, app-only)
 *   3. teams        post an Adaptive Card to a channel (Power Automate workflow webhook)
 *   4. webhook      POST a signed JSON summary to any URL (automation, a ticketing system)
 *
 * Guards: one run in flight per call; a step that already has a log entry for a call is never
 * redone by the automatic run (so a restart does not mail twice). Failed email/Teams/webhook steps
 * retry up to three times (1, 5, 15 minutes) from an in-process queue that is rebuilt from the
 * log at startup for calls that ended in the last 24 hours. People can retry or resend any step
 * from the notes panel (DeliveryCard).
 */
import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { graphConfigured as realGraphConfigured, graphFetch as realGraphFetch } from "./graph.js";
import { HOOK_STEPS, HooksStore, type DeliveryEntry, type DeliveryStatus, type HookStep } from "./hooks-store.js";
import type { MeetingMeta } from "./meta.js";
import { attachmentName, buildMailPayload, mailRecipients, mailSubject, mailSummaryHtml, sendMail, type GraphFetch } from "./notify-mail.js";
import { buildTeamsPayload, fmtDate, fmtLength, postTeams } from "./notify-teams.js";
import { refKey, type MeetingRef } from "./ref.js";
import { BudgetExceeded } from "./spend.js";
import type { MeetingCost, Notes, TranscriptDoc } from "./types.js";

export { HOOK_STEPS, type HookStep } from "./hooks-store.js";

const DEFAULT_PUBLIC_URL = "http://localhost:8790";
export const DEFAULT_RETRY_DELAYS_MIN = [1, 5, 15];
const REBUILD_WINDOW_MS = 24 * 60 * 60_000;

export interface HookConfig {
  autoFinalNotes: boolean;
  mail: { enabled: boolean; from: string; alwaysTo: string };
  teams: { url: string; minMinutes: number };
  webhook: { url: string; secret: string };
  /** Base URL of the web UI, no trailing slash. */
  publicUrl: string;
  /** Delay before retry n+1 after attempt n failed, in ms; its length is the retry count. */
  retryDelaysMs: number[];
  /** IANA zone for dates in the subject and card (default: the server's). */
  timeZone?: string;
}

function flag(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v.trim() === "") return dflt;
  return !/^(0|false|no|off)$/i.test(v.trim());
}

export function hookConfig(env: NodeJS.ProcessEnv = process.env): HookConfig {
  const delays = (env.HOOK_RETRY_DELAYS_MIN ?? "")
    .split(",")
    .filter((s) => s.trim() !== "")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return {
    autoFinalNotes: flag(env.HOOK_AUTO_FINAL_NOTES, true),
    mail: { enabled: flag(env.HOOK_MAIL_ENABLED, false), from: (env.HOOK_MAIL_FROM ?? "").trim(), alwaysTo: env.HOOK_MAIL_ALWAYS_TO ?? "" },
    teams: { url: (env.HOOK_TEAMS_WEBHOOK_URL ?? "").trim(), minMinutes: Number(env.HOOK_TEAMS_MIN_MINUTES ?? 3) || 0 },
    webhook: { url: (env.HOOK_WEBHOOK_URL ?? "").trim(), secret: env.HOOK_WEBHOOK_SECRET ?? "" },
    publicUrl: ((env.PUBLIC_URL ?? "").trim() || DEFAULT_PUBLIC_URL).replace(/\/+$/, ""),
    retryDelaysMs: (delays.length ? delays : DEFAULT_RETRY_DELAYS_MIN).map((m) => Math.round(m * 60_000)),
    timeZone: env.HOOK_TIME_ZONE || undefined,
  };
}

/** Delay before the next try after attempt `failedAttempt` failed, or null when retries are used up. */
export function retryDelayMs(failedAttempt: number, delaysMs: number[] = DEFAULT_RETRY_DELAYS_MIN.map((m) => m * 60_000)): number | null {
  if (!Number.isInteger(failedAttempt) || failedAttempt < 1 || failedAttempt > delaysMs.length) return null;
  return delaysMs[failedAttempt - 1];
}

/** `sha256=<hex>` HMAC of the exact request body, sent as X-Notetaker-Signature. */
export function signBody(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

/** Steps that talk to the outside world and so retry on failure (final notes cost money; it does not). */
const RETRYABLE: ReadonlySet<HookStep> = new Set(["email", "teams", "webhook"]);

type Doc = TranscriptDoc & MeetingMeta;

export interface HookDeps {
  config: HookConfig;
  store: HooksStore;
  log: { info: (obj: unknown, msg?: string) => void; warn: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void };
  /** Transcript with stored metadata (title, sent_by) attached. */
  transcript: (ref: MeetingRef) => Promise<Doc>;
  notes: (ref: MeetingRef) => Notes | null;
  notesEnabled: boolean;
  /** Final notes pass; may throw BudgetExceeded. */
  finalNotes: (ref: MeetingRef, doc: Doc) => Promise<Notes | null>;
  cost: (ref: MeetingRef) => MeetingCost | null;
  exportHtml: (doc: Doc, title: string, notes: Notes | null, cost: MeetingCost | null) => string;
  graph: GraphFetch;
  graphConfigured: () => boolean;
  fetch: typeof fetch;
  now?: () => number;
}

interface Ctx {
  doc: Doc;
  title: string;
  notes: Notes | null;
  cost: MeetingCost | null;
  minutes: number | null;
  url: string;
  exportUrl: string;
}

interface StepResult {
  status: DeliveryStatus;
  detail: string;
  notes?: Notes;
}

interface Pending {
  ref: MeetingRef;
  step: HookStep;
  /** The attempt this timer will make. */
  attempt: number;
  dueAt: number;
  timer: NodeJS.Timeout;
}

export class Hooks {
  private running = new Map<string, Promise<DeliveryEntry[]>>();
  private busySteps = new Set<string>();
  private queue = new Map<string, Pending>();

  constructor(private readonly deps: HookDeps) {}

  private get cfg() {
    return this.deps.config;
  }
  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  /** Whether a channel is switched on (it may still skip, e.g. no recipient). */
  enabled(step: HookStep): boolean {
    switch (step) {
      case "final_notes":
        return this.cfg.autoFinalNotes;
      case "email":
        return this.cfg.mail.enabled;
      case "teams":
        return Boolean(this.cfg.teams.url);
      case "webhook":
        return Boolean(this.cfg.webhook.url);
    }
  }

  /**
   * The call ended. Runs every step that has no log entry yet for this call; a second call while a
   * run is in flight joins it. Never throws.
   */
  meetingEnded(ref: MeetingRef): Promise<DeliveryEntry[]> {
    const k = refKey(ref);
    const cur = this.running.get(k);
    if (cur) return cur;
    const p = this.runAll({ platform: ref.platform, native_meeting_id: ref.native_meeting_id, id: ref.id }).finally(() => this.running.delete(k));
    this.running.set(k, p);
    return p;
  }

  isRunning(ref: MeetingRef): boolean {
    return this.running.has(refKey(ref));
  }

  private async runAll(ref: MeetingRef): Promise<DeliveryEntry[]> {
    const out: DeliveryEntry[] = [];
    const run = this.ctxLoader(ref);
    for (const step of HOOK_STEPS) {
      if (this.deps.store.last(ref, step)) continue; // done (or failed and queued) before, e.g. before a restart
      out.push(await this.runStep(ref, step, 1, false, run));
    }
    if (out.length) this.deps.log.info({ meeting: refKey(ref), steps: out.map((e) => `${e.step}:${e.status}`) }, "meeting-end hooks ran");
    return out;
  }

  /** Lazily built, shared by the steps of one run; final notes written in step 1 replace the loaded ones. */
  private ctxLoader(ref: MeetingRef) {
    let doc: Promise<Doc> | null = null;
    let fresh: Notes | null = null;
    return {
      doc: () => (doc ??= this.deps.transcript(ref)),
      setNotes: (n: Notes) => (fresh = n),
      ctx: async (): Promise<Ctx> => {
        const d = await (doc ??= this.deps.transcript(ref));
        const title = d.title ?? `${ref.platform.replace("_", " ")} meeting ${ref.native_meeting_id}`;
        const t0 = d.start_time ? Date.parse(d.start_time) : NaN;
        const t1 = d.end_time ? Date.parse(d.end_time) : NaN;
        const base = this.cfg.publicUrl;
        return {
          doc: d,
          title,
          notes: fresh ?? this.deps.notes(ref),
          cost: this.deps.cost(ref),
          minutes: Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0 ? (t1 - t0) / 60_000 : null,
          url: `${base}/?meeting=${ref.id}`,
          exportUrl: `${base}/api/export/${encodeURIComponent(ref.platform)}/${encodeURIComponent(ref.native_meeting_id)}?m=${ref.id}`,
        };
      },
    };
  }

  private async runStep(ref: MeetingRef, step: HookStep, attempt: number, manual: boolean, run = this.ctxLoader(ref)): Promise<DeliveryEntry> {
    const busyKey = `${refKey(ref)}|${step}`;
    this.busySteps.add(busyKey);
    let result: StepResult;
    let endedAt: string | null = null;
    try {
      result = await this.exec(ref, step, manual, run);
      if (result.notes) run.setNotes(result.notes);
    } catch (err) {
      result = { status: "failed", detail: (err as Error)?.message?.slice(0, 300) || String(err) };
    } finally {
      this.busySteps.delete(busyKey);
    }
    try {
      endedAt = (await run.doc()).end_time ?? null;
    } catch {
      /* Vexa unreachable: the entry still records the attempt */
    }
    const entry = this.deps.store.append({ at: new Date(this.now()).toISOString(), meeting: ref, step, status: result.status, detail: result.detail, attempt, ended_at: endedAt, ...(manual ? { manual: true } : {}) });
    const logData = { meeting: refKey(ref), step, status: entry.status, detail: entry.detail, attempt };
    if (entry.status === "failed") this.deps.log.warn(logData, "meeting-end hook step failed");
    else this.deps.log.info(logData, "meeting-end hook step");
    if (entry.status === "failed" && RETRYABLE.has(step)) this.scheduleRetry(ref, step, attempt, Date.parse(entry.at));
    return entry;
  }

  private async exec(ref: MeetingRef, step: HookStep, manual: boolean, run: ReturnType<Hooks["ctxLoader"]>): Promise<StepResult> {
    switch (step) {
      case "final_notes":
        return this.stepFinalNotes(ref, manual, run);
      case "email":
        return this.stepEmail(await run.ctx());
      case "teams":
        return this.stepTeams(await run.ctx());
      case "webhook":
        return this.stepWebhook(ref, await run.ctx());
    }
  }

  private async stepFinalNotes(ref: MeetingRef, manual: boolean, run: ReturnType<Hooks["ctxLoader"]>): Promise<StepResult> {
    if (!this.cfg.autoFinalNotes && !manual) return { status: "skipped", detail: "off" };
    const existing = this.deps.notes(ref);
    if (existing?.kind === "final") return { status: "ok", detail: "final notes present" };
    if (!this.deps.notesEnabled) return { status: "skipped", detail: "notes engine off" };
    try {
      const notes = await this.deps.finalNotes(ref, await run.doc());
      if (!notes) return { status: "skipped", detail: "no notes produced (empty transcript, refusal, or a pass already running)" };
      return { status: "ok", detail: `written by ${notes.model}`, notes };
    } catch (err) {
      if (err instanceof BudgetExceeded || (err as Error)?.name === "BudgetExceeded") return { status: "skipped", detail: "cap" };
      throw err;
    }
  }

  private async stepEmail(c: Ctx): Promise<StepResult> {
    const m = this.cfg.mail;
    if (!m.enabled) return { status: "skipped", detail: "off" };
    if (!m.from) return { status: "skipped", detail: "HOOK_MAIL_FROM not set" };
    if (!this.deps.graphConfigured()) return { status: "skipped", detail: "Graph not configured (AUTH_TENANT_ID, AUTH_CLIENT_ID, AUTH_CLIENT_SECRET)" };
    const to = mailRecipients(c.doc.sent_by?.email, m.alwaysTo);
    if (to.length === 0) return { status: "skipped", detail: "no recipient" };
    const date = (c.doc.start_time ?? c.doc.end_time ?? new Date(this.now()).toISOString()).slice(0, 10);
    const exportHtml = this.deps.exportHtml(c.doc, c.title, c.notes, c.cost);
    const payload = buildMailPayload({
      to,
      subject: mailSubject(c.title, date),
      html: mailSummaryHtml({ title: c.title, dateLabel: fmtDate(c.doc.start_time ?? null, this.cfg.timeZone), lengthLabel: fmtLength(c.minutes), notes: c.notes, cost: c.cost, url: c.url }),
      attachment: { name: attachmentName(c.title), html: exportHtml },
    });
    const res = await sendMail(this.deps.graph, m.from, payload);
    return res.ok ? { status: "ok", detail: `sent to ${to.join(", ")}` } : { status: "failed", detail: res.detail };
  }

  private async stepTeams(c: Ctx): Promise<StepResult> {
    const t = this.cfg.teams;
    if (!t.url) return { status: "skipped", detail: "off" };
    if (c.minutes !== null && c.minutes < t.minMinutes) return { status: "skipped", detail: `shorter than ${t.minMinutes} min` };
    const payload = buildTeamsPayload(
      {
        title: c.title,
        start_time: c.doc.start_time ?? null,
        minutes: c.minutes,
        sent_by: c.doc.sent_by ?? null,
        summary: c.notes?.summary ?? null,
        action_items: c.notes?.action_items ?? [],
        decisions_count: c.notes?.decisions.length ?? 0,
        url: c.url,
        notes_kind: c.notes?.kind ?? null,
      },
      this.cfg.timeZone,
    );
    const res = await postTeams(t.url, payload, this.deps.fetch);
    return res.ok ? { status: "ok", detail: res.detail } : { status: "failed", detail: res.detail };
  }

  private async stepWebhook(ref: MeetingRef, c: Ctx): Promise<StepResult> {
    const w = this.cfg.webhook;
    if (!w.url) return { status: "skipped", detail: "off" };
    const body = JSON.stringify(webhookPayload(ref, c, this.now()));
    const headers: Record<string, string> = { "Content-Type": "application/json", "X-Notetaker-Event": "meeting.ended" };
    if (w.secret) headers["X-Notetaker-Signature"] = signBody(w.secret, body);
    const res = await this.deps.fetch(w.url, { method: "POST", headers, body, signal: AbortSignal.timeout(20_000) });
    if (res.ok) return { status: "ok", detail: `delivered (HTTP ${res.status})` };
    const text = (await res.text().catch(() => "")).slice(0, 200);
    return { status: "failed", detail: `HTTP ${res.status}${text ? `: ${text}` : ""}` };
  }

  // ---- retries ----------------------------------------------------------------------------

  private scheduleRetry(ref: MeetingRef, step: HookStep, failedAttempt: number, failedAt: number) {
    const delay = retryDelayMs(failedAttempt, this.cfg.retryDelaysMs);
    const key = `${refKey(ref)}|${step}`;
    this.cancel(key);
    if (delay === null) {
      this.deps.log.warn({ meeting: refKey(ref), step, attempts: failedAttempt }, "meeting-end hook step gave up");
      return;
    }
    const dueAt = failedAt + delay;
    const timer = setTimeout(() => void this.fireRetry(key), Math.max(0, dueAt - this.now()));
    timer.unref?.();
    this.queue.set(key, { ref, step, attempt: failedAttempt + 1, dueAt, timer });
  }

  private async fireRetry(key: string) {
    const p = this.queue.get(key);
    if (!p) return;
    this.queue.delete(key);
    const last = this.deps.store.last(p.ref, p.step);
    // A manual retry (or anything else) got there first.
    if (!last || last.status !== "failed" || last.attempt !== p.attempt - 1) return;
    await this.runStep(p.ref, p.step, p.attempt, false);
  }

  private cancel(key: string) {
    const p = this.queue.get(key);
    if (p) clearTimeout(p.timer);
    this.queue.delete(key);
  }

  /** Rebuild the retry queue from the log: failed channel steps of calls that ended in the last 24 h. */
  start(): number {
    const latest = new Map<string, DeliveryEntry>();
    for (const e of this.deps.store.list()) latest.set(`${refKey(e.meeting)}|${e.step}`, e);
    const now = this.now();
    let n = 0;
    for (const e of latest.values()) {
      if (e.status !== "failed" || !RETRYABLE.has(e.step)) continue;
      const ended = Date.parse(e.ended_at ?? e.at);
      if (!Number.isFinite(ended) || now - ended > REBUILD_WINDOW_MS) continue;
      if (retryDelayMs(e.attempt, this.cfg.retryDelaysMs) === null) continue;
      this.scheduleRetry(e.meeting, e.step, e.attempt, Date.parse(e.at));
      n++;
    }
    return n;
  }

  stop() {
    for (const k of [...this.queue.keys()]) this.cancel(k);
  }

  /**
   * Retry or resend one step now (a person pressed the button). Cancels a queued retry for it.
   * Throws HookConflict when the channel is off or the step is already running.
   */
  async retry(ref: MeetingRef, step: HookStep): Promise<DeliveryEntry> {
    if (step !== "final_notes" && !this.enabled(step)) throw new HookConflict(`${step} is off on this server`);
    const key = `${refKey(ref)}|${step}`;
    if (this.busySteps.has(key) || this.running.has(refKey(ref))) throw new HookConflict(`${step} is running for this meeting`);
    this.cancel(key);
    const attempt = (this.deps.store.last(ref, step)?.attempt ?? 0) + 1;
    return this.runStep(ref, step, attempt, true);
  }

  /** Per-channel view for one meeting: latest entry, queued retry, whether the channel is on. */
  deliveries(ref: MeetingRef) {
    const entries = this.deps.store.list(ref);
    return {
      running: this.isRunning(ref),
      channels: HOOK_STEPS.map((step) => {
        const p = this.queue.get(`${refKey(ref)}|${step}`);
        return {
          step,
          enabled: this.enabled(step),
          last: this.deps.store.last(ref, step),
          retry: p ? { attempt: p.attempt, due_at: new Date(p.dueAt).toISOString() } : null,
        };
      }),
      entries,
    };
  }

  health() {
    return {
      final_notes: this.cfg.autoFinalNotes,
      email: this.cfg.mail.enabled,
      teams: Boolean(this.cfg.teams.url),
      webhook: Boolean(this.cfg.webhook.url),
      queue: this.queue.size,
    };
  }

  status() {
    return {
      enabled: { final_notes: this.cfg.autoFinalNotes, email: this.cfg.mail.enabled, teams: Boolean(this.cfg.teams.url), webhook: Boolean(this.cfg.webhook.url) },
      email: { from_set: Boolean(this.cfg.mail.from), always_to: mailRecipients(null, this.cfg.mail.alwaysTo).length, graph_configured: this.deps.graphConfigured() },
      teams: { min_minutes: this.cfg.teams.minMinutes },
      webhook: { signed: Boolean(this.cfg.webhook.secret) },
      retry_delays_min: this.cfg.retryDelaysMs.map((ms) => ms / 60_000),
      queue: [...this.queue.values()].map((p) => ({ meeting: refKey(p.ref), step: p.step, attempt: p.attempt, due_at: new Date(p.dueAt).toISOString() })),
      running: [...this.running.keys()],
    };
  }
}

export class HookConflict extends Error {}

/** JSON body of the generic webhook (documented in web/README.md). */
export function webhookPayload(ref: MeetingRef, c: Ctx, now = Date.now()) {
  return {
    event: "meeting.ended",
    sent_at: new Date(now).toISOString(),
    meeting: { platform: ref.platform, native_meeting_id: ref.native_meeting_id, id: ref.id },
    title: c.title,
    start_time: c.doc.start_time ?? null,
    end_time: c.doc.end_time ?? null,
    duration_minutes: c.minutes === null ? null : Math.round(c.minutes * 10) / 10,
    status: c.doc.status,
    sent_by: c.doc.sent_by ?? null,
    notes_kind: c.notes?.kind ?? null,
    summary: c.notes?.summary ?? null,
    decisions: c.notes?.decisions ?? [],
    action_items: (c.notes?.action_items ?? []).map((a) => ({ text: a.text, owner: a.owner, due: a.due, client_hint: a.client_hint, confidence: a.confidence })),
    cost_usd: c.cost?.usd ?? 0,
    url: c.url,
    export_url: c.exportUrl,
  };
}

// ---- routes -------------------------------------------------------------------------------

export interface HookRouteDeps {
  refOf: (req: { params: { platform: string; id: string }; query: unknown }) => Promise<MeetingRef>;
  transcript: HookDeps["transcript"];
  notes: HookDeps["notes"];
  notesEnabled: boolean;
  finalNotes: HookDeps["finalNotes"];
  cost: HookDeps["cost"];
  exportHtml: HookDeps["exportHtml"];
  store?: HooksStore;
}

/** Synthetic notes for the end-to-end test (NODE_ENV=test, HOOK_TEST_FAKE_NOTES=1): no Claude call, nothing saved. */
function fakeNotes(): Notes {
  return {
    kind: "final",
    generated_at: new Date().toISOString(),
    model: "fake-notes-engine",
    summary: "Synthetic summary from the fake notes engine. <b>Not HTML</b> [link](http://example.invalid)",
    decisions: ["Synthetic decision one"],
    action_items: [{ text: "Synthetic action item", owner: "Test Owner", due: null, client_hint: null, confidence: "high" }],
  };
}

/**
 * Builds the hooks with the real Graph/fetch, rebuilds the retry queue, registers the routes and
 * returns the instance; index.ts calls `meetingEnded(ref)` on it when a watched call ends.
 */
export function registerHookRoutes(app: FastifyInstance, d: HookRouteDeps): Hooks {
  const testMode = process.env.NODE_ENV === "test";
  const testGraph = testMode ? (process.env.HOOK_TEST_GRAPH_URL ?? "").replace(/\/+$/, "") : "";
  const testNotes = testMode && process.env.HOOK_TEST_FAKE_NOTES === "1";
  if (testGraph || testNotes) app.log.warn({ testGraph: Boolean(testGraph), testNotes }, "meeting-end hooks: TEST overrides active (NODE_ENV=test)");

  const hooks = new Hooks({
    config: hookConfig(),
    store: d.store ?? new HooksStore(),
    log: app.log,
    transcript: d.transcript,
    notes: d.notes,
    notesEnabled: testNotes || d.notesEnabled,
    finalNotes: testNotes ? async () => fakeNotes() : d.finalNotes,
    cost: d.cost,
    exportHtml: d.exportHtml,
    graph: testGraph ? (path, init) => fetch(`${testGraph}${path}`, init) : realGraphFetch,
    graphConfigured: testGraph ? () => true : realGraphConfigured,
    fetch: (input, init) => fetch(input, init),
  });
  const queued = hooks.start();
  if (queued) app.log.info({ queued }, "meeting-end hooks: retries rebuilt from the delivery log");

  type P = { Params: { platform: string; id: string } };
  app.get("/api/hooks/status", async () => hooks.status());
  app.get<P>("/api/meetings/:platform/:id/deliveries", async (req) => hooks.deliveries(await d.refOf(req)));
  app.post<{ Params: { platform: string; id: string; step: string } }>("/api/meetings/:platform/:id/deliveries/:step/retry", async (req, reply) => {
    const step = req.params.step as HookStep;
    if (!HOOK_STEPS.includes(step)) return reply.status(400).send({ error: `step must be one of ${HOOK_STEPS.join(", ")}` });
    const ref = await d.refOf(req);
    try {
      const entry = await hooks.retry(ref, step);
      return { entry, ...hooks.deliveries(ref) };
    } catch (err) {
      if (err instanceof HookConflict) return reply.status(409).send({ error: err.message });
      throw err;
    }
  });
  if (testMode) {
    // Test only: simulate the end of a call without waiting for Vexa.
    app.post<P>("/api/test/hooks/:platform/:id/end", async (req) => {
      const ref = await d.refOf(req);
      const ran = await hooks.meetingEnded(ref);
      return { ran, ...hooks.deliveries(ref) };
    });
  }
  return hooks;
}
