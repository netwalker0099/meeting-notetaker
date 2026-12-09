import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hooks, hookConfig, retryDelayMs, signBody, type HookDeps } from "./hooks.js";
import { HooksStore } from "./hooks-store.js";
import { attachmentName, buildMailPayload, mailRecipients, mailSubject, mailSummaryHtml, sendMail } from "./notify-mail.js";
import { buildTeamsPayload, cardText, ITEMS_MAX, SUMMARY_MAX, type TeamsCardInput } from "./notify-teams.js";
import { BudgetExceeded } from "./spend.js";
import type { ActionItem, Notes, TranscriptDoc } from "./types.js";

// Synthetic fixtures only: invented names, addresses and filler text.

const item = (text: string, owner: string | null = "Alex Example"): ActionItem => ({ text, owner, due: null, client_hint: null, confidence: "high" });

function cardInput(over: Partial<TeamsCardInput> = {}): TeamsCardInput {
  return {
    title: "Weekly sync",
    start_time: "2026-11-20T15:00:00Z",
    minutes: 42,
    sent_by: { name: "Alex Example", email: "alex@example.com" },
    summary: "We talked about things.",
    action_items: [item("Send the report")],
    decisions_count: 2,
    url: "http://notetaker.test/?meeting=7",
    notes_kind: "final",
    ...over,
  };
}

/** Every string anywhere in a JSON value. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out));
  return out;
}

function textBlocks(payload: Record<string, unknown>): string[] {
  const card = (payload.attachments as { content: unknown }[])[0].content;
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (o.type === "TextBlock") out.push(o.text as string);
      if (Array.isArray(o.facts)) for (const f of o.facts as { value: string }[]) out.push(f.value);
      Object.values(o).forEach(walk);
    }
  };
  walk(card);
  return out;
}

test("adaptive card: envelope, schema 1.4, valid JSON, link to the meeting", () => {
  const p = buildTeamsPayload(cardInput({ decisions_count: 3 }));
  const round = JSON.parse(JSON.stringify(p));
  assert.equal(round.type, "message");
  assert.equal(round.attachments.length, 1);
  assert.equal(round.attachments[0].contentType, "application/vnd.microsoft.card.adaptive");
  const card = round.attachments[0].content;
  assert.equal(card.type, "AdaptiveCard");
  assert.equal(card.version, "1.4");
  assert.equal(card.actions[0].type, "Action.OpenUrl");
  assert.equal(card.actions[0].url, "http://notetaker.test/?meeting=7");
  const texts = textBlocks(p);
  assert.ok(texts.includes("Weekly sync"));
  assert.ok(texts.includes("42 min"));
  assert.ok(texts.includes("Alex Example"));
  assert.ok(texts.some((t) => t === "3"));
});

test("adaptive card: summary trimmed, at most 8 action items with owners", () => {
  const long = "word ".repeat(400);
  const items = Array.from({ length: 12 }, (_, i) => item(`Task number ${i}`, i % 2 ? null : `Owner ${i}`));
  const p = buildTeamsPayload(cardInput({ summary: long, action_items: items }));
  const texts = textBlocks(p);
  const summary = texts.find((t) => t.startsWith("word"))!;
  assert.ok(summary.length <= SUMMARY_MAX, `summary is ${summary.length} chars`);
  assert.ok(summary.endsWith("…"));
  assert.equal(texts.filter((t) => t.startsWith("• Task number")).length, ITEMS_MAX);
  assert.ok(texts.includes("Owner 0"));
  assert.ok(texts.includes("Unassigned"));
  assert.ok(texts.some((t) => t === "and 4 more in Meeting Notetaker"));
  assert.ok(texts.includes("Action items (12)"));
});

test("adaptive card: no HTML or markdown links from notes reach the card", () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(2)> Click [here](http://evil.example) ![i](http://evil.example/p.png) a > b';
  const p = buildTeamsPayload(cardInput({ title: `<b>${evil}</b>`, summary: evil, action_items: [item(evil, "<i>Mallory</i>")] }));
  for (const s of strings(p)) {
    assert.ok(!/[<>]/.test(s), `angle bracket survived: ${s}`);
    assert.ok(!/\]\(/.test(s), `markdown link survived: ${s}`);
  }
  assert.equal(cardText("a\u0000b  <br/> c"), "ab c");
  assert.equal(cardText(null), "");
});

test("mail: recipients from sender and always-to, de-duplicated and validated", () => {
  assert.deepEqual(mailRecipients("alex@example.com", "Ops@Example.com; alex@EXAMPLE.com, not-an-address, ,boss@example.com"), ["alex@example.com", "Ops@Example.com", "boss@example.com"]);
  assert.deepEqual(mailRecipients(undefined, ""), []);
  assert.deepEqual(mailRecipients("bad<x>@example.com", undefined), []);
});

test("mail: Graph sendMail payload carries the export as a fileAttachment", () => {
  const html = "<!doctype html><title>x</title><p>ünïcode export</p>";
  const p = buildMailPayload({ to: ["a@example.com", "b@example.com"], subject: mailSubject("Weekly sync", "2026-11-20"), html: "<p>hi</p>", attachment: { name: attachmentName('Weekly: "sync"/2026'), html } });
  const round = JSON.parse(JSON.stringify(p));
  const msg = round.message;
  assert.equal(msg.subject, "Meeting notes: Weekly sync (2026-11-20)");
  assert.equal(msg.body.contentType, "HTML");
  assert.deepEqual(msg.toRecipients, [{ emailAddress: { address: "a@example.com" } }, { emailAddress: { address: "b@example.com" } }]);
  assert.equal(msg.attachments.length, 1);
  const a = msg.attachments[0];
  assert.equal(a["@odata.type"], "#microsoft.graph.fileAttachment");
  assert.equal(a.name, "Weekly sync 2026.html");
  assert.equal(a.contentType, "text/html");
  assert.equal(Buffer.from(a.contentBytes, "base64").toString("utf8"), html);
  assert.equal(round.saveToSentItems, true);
});

test("mail: summary block escapes notes and shows counts and cost", () => {
  const notes: Notes = { kind: "final", generated_at: "", model: "m", summary: "<script>x</script>", decisions: ["a", "b"], action_items: [item("t")] };
  const html = mailSummaryHtml({ title: "<b>T</b>", dateLabel: "d", lengthLabel: "5 min", notes, cost: { usd: 0.1234 } as never, url: "http://x.test/?meeting=1" });
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes(">2<") && html.includes(">1<") && html.includes("$0.1234"));
});

test("mail: sendMail posts to /v1.0/users/{from}/sendMail and reports Graph errors", async () => {
  const calls: { path: string; init?: RequestInit }[] = [];
  const ok = await sendMail(async (path, init) => (calls.push({ path, init }), new Response(null, { status: 202 })), "notes@example.com", { message: {} });
  assert.equal(ok.ok, true);
  assert.equal(calls[0].path, "/v1.0/users/notes%40example.com/sendMail");
  assert.equal(calls[0].init?.method, "POST");
  const bad = await sendMail(async () => Response.json({ error: { code: "ErrorAccessDenied", message: "Access is denied." } }, { status: 403 }), "n@example.com", { message: {} });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /HTTP 403: ErrorAccessDenied/);
  const big = await sendMail(async () => new Response(null, { status: 202 }), "n@example.com", { blob: "x".repeat(5 * 1024 * 1024) });
  assert.equal(big.ok, false);
  assert.match(big.detail, /too large/);
});

test("webhook signature: HMAC-SHA256 of the body, sha256=<hex>", () => {
  assert.equal(signBody("key", "The quick brown fox jumps over the lazy dog"), "sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  assert.notEqual(signBody("key", "{}"), signBody("key2", "{}"));
});

test("retry schedule: 1, 5, 15 minutes, then give up", () => {
  assert.equal(retryDelayMs(1), 60_000);
  assert.equal(retryDelayMs(2), 5 * 60_000);
  assert.equal(retryDelayMs(3), 15 * 60_000);
  assert.equal(retryDelayMs(4), null);
  assert.equal(retryDelayMs(0), null);
  assert.deepEqual(hookConfig({}).retryDelaysMs, [60_000, 300_000, 900_000]);
  assert.deepEqual(hookConfig({ HOOK_RETRY_DELAYS_MIN: "0.5, 1" }).retryDelaysMs, [30_000, 60_000]);
});

test("config defaults: final notes on, mail off, Teams/webhook off until a URL is set", () => {
  const c = hookConfig({});
  assert.equal(c.autoFinalNotes, true);
  assert.equal(c.mail.enabled, false);
  assert.equal(c.teams.url, "");
  assert.equal(c.teams.minMinutes, 3);
  assert.equal(c.publicUrl, "http://localhost:8790");
  assert.equal(hookConfig({ HOOK_AUTO_FINAL_NOTES: "false", PUBLIC_URL: "https://n.example.com/" }).autoFinalNotes, false);
  assert.equal(hookConfig({ PUBLIC_URL: "https://n.example.com/" }).publicUrl, "https://n.example.com");
});

// ---- orchestration with fakes ----------------------------------------------------------------

const REF = { platform: "teams", native_meeting_id: "999000111", id: 42 };

function doc(over: Partial<TranscriptDoc> = {}) {
  return {
    id: 42,
    platform: "teams",
    native_meeting_id: "999000111",
    status: "completed",
    start_time: "2026-11-20T15:00:00Z",
    end_time: new Date().toISOString(),
    segments: [],
    title: "Synthetic call",
    sent_by: { name: "Alex Example", email: "alex@example.com" },
    ...over,
  };
}

function harness(over: Partial<HookDeps> = {}, env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "notetaker-hooks-"));
  const store = new HooksStore(join(dir, "hooks.json"));
  const posts: { url: string; body: string; headers: Headers }[] = [];
  const graphCalls: string[] = [];
  let transcriptCalls = 0;
  let finalCalls = 0;
  const deps: HookDeps = {
    config: hookConfig({ HOOK_MAIL_ENABLED: "true", HOOK_MAIL_FROM: "notes@example.com", HOOK_TEAMS_WEBHOOK_URL: "http://teams.test/hook", HOOK_WEBHOOK_URL: "http://hook.test/in", HOOK_WEBHOOK_SECRET: "s3cret", HOOK_TEAMS_MIN_MINUTES: "0", ...env }),
    store,
    log: { info() {}, warn() {}, error() {} },
    transcript: async () => {
      transcriptCalls++;
      await new Promise((r) => setTimeout(r, 20));
      return doc();
    },
    notes: () => null,
    notesEnabled: true,
    finalNotes: async () => {
      finalCalls++;
      return { kind: "final", generated_at: "", model: "fake", summary: "S", decisions: [], action_items: [item("Do it")] };
    },
    cost: () => null,
    exportHtml: () => "<html>export</html>",
    graph: async (path) => (graphCalls.push(path), new Response(null, { status: 202 })),
    graphConfigured: () => true,
    fetch: (async (url: string, init: RequestInit) => {
      posts.push({ url, body: String(init.body), headers: new Headers(init.headers) });
      return new Response(null, { status: 202 });
    }) as typeof fetch,
    ...over,
  };
  return {
    deps,
    store,
    posts,
    graphCalls,
    counts: () => ({ transcriptCalls, finalCalls }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("meeting end: one entry per step, payloads well formed and signed", async () => {
  const h = harness();
  try {
    const hooks = new Hooks(h.deps);
    const entries = await hooks.meetingEnded(REF);
    assert.deepEqual(entries.map((e) => `${e.step}:${e.status}`), ["final_notes:ok", "email:ok", "teams:ok", "webhook:ok"]);
    assert.equal(h.store.list(REF).length, 4);
    assert.deepEqual(h.graphCalls, ["/v1.0/users/notes%40example.com/sendMail"]);
    const hook = h.posts.find((p) => p.url === "http://hook.test/in")!;
    assert.equal(hook.headers.get("X-Notetaker-Signature"), signBody("s3cret", hook.body));
    const payload = JSON.parse(hook.body);
    assert.equal(payload.event, "meeting.ended");
    assert.deepEqual(payload.meeting, REF);
    assert.equal(payload.summary, "S"); // notes written in step 1 flow into later steps
    assert.equal(payload.export_url, "http://localhost:8790/api/export/teams/999000111?m=42");
    assert.equal(h.counts().transcriptCalls, 1); // one transcript fetch shared by the steps
  } finally {
    h.cleanup();
  }
});

test("double-run guard: concurrent calls join, later calls and a restart do not redo steps", async () => {
  const h = harness();
  try {
    const hooks = new Hooks(h.deps);
    const [a, b] = await Promise.all([hooks.meetingEnded(REF), hooks.meetingEnded(REF)]);
    assert.equal(a, b);
    assert.equal(h.store.list(REF).length, 4);
    await hooks.meetingEnded(REF);
    const restarted = new Hooks({ ...h.deps, store: new HooksStore((h.store as unknown as { file: string }).file) });
    assert.deepEqual(await restarted.meetingEnded(REF), []);
    assert.equal(h.store.list(REF).length, 4);
    assert.equal(h.counts().finalCalls, 1);
    assert.equal(h.posts.length, 2); // teams + webhook, once each
  } finally {
    h.cleanup();
  }
});

test("final notes: cap exhausted is logged as skipped: cap and the other steps still run", async () => {
  const h = harness({
    finalNotes: async () => {
      throw new BudgetExceeded(5, 5);
    },
  });
  try {
    const entries = await new Hooks(h.deps).meetingEnded(REF);
    assert.equal(entries[0].status, "skipped");
    assert.equal(entries[0].detail, "cap");
    assert.deepEqual(entries.slice(1).map((e) => e.status), ["ok", "ok", "ok"]);
  } finally {
    h.cleanup();
  }
});

test("email without a recipient is skipped; channels off are recorded as off", async () => {
  const h = harness({ transcript: async () => ({ ...doc(), sent_by: undefined }) }, { HOOK_TEAMS_WEBHOOK_URL: "", HOOK_WEBHOOK_URL: "", HOOK_AUTO_FINAL_NOTES: "false" });
  try {
    const entries = await new Hooks(h.deps).meetingEnded(REF);
    assert.deepEqual(entries.map((e) => `${e.step}:${e.status}:${e.detail}`), ["final_notes:skipped:off", "email:skipped:no recipient", "teams:skipped:off", "webhook:skipped:off"]);
  } finally {
    h.cleanup();
  }
});

test("teams skips calls shorter than HOOK_TEAMS_MIN_MINUTES", async () => {
  const h = harness({ transcript: async () => doc({ start_time: "2026-11-20T15:00:00Z", end_time: "2026-11-20T15:02:00Z" }) }, { HOOK_TEAMS_MIN_MINUTES: "3" });
  try {
    const entries = await new Hooks(h.deps).meetingEnded(REF);
    assert.equal(entries.find((e) => e.step === "teams")!.detail, "shorter than 3 min");
  } finally {
    h.cleanup();
  }
});

test("a failed webhook retries on schedule and succeeds; manual retry resends", async () => {
  let fail = 2;
  const h = harness({}, { HOOK_RETRY_DELAYS_MIN: "0.0005,0.0005,0.0005" }); // 30 ms
  const posts: string[] = [];
  h.deps.fetch = (async (url: string) => {
    posts.push(url);
    if (url === "http://hook.test/in" && fail-- > 0) return new Response("boom", { status: 500 });
    return new Response(null, { status: 202 });
  }) as typeof fetch;
  try {
    const hooks = new Hooks(h.deps);
    const first = await hooks.meetingEnded(REF);
    assert.equal(first.find((e) => e.step === "webhook")!.status, "failed");
    assert.equal(hooks.status().queue.length, 1);
    await new Promise((r) => setTimeout(r, 300));
    const hookEntries = h.store.list(REF).filter((e) => e.step === "webhook");
    assert.deepEqual(hookEntries.map((e) => `${e.attempt}:${e.status}`), ["1:failed", "2:failed", "3:ok"]);
    assert.equal(hooks.status().queue.length, 0);
    const again = await hooks.retry(REF, "webhook");
    assert.equal(again.attempt, 4);
    assert.equal(again.manual, true);
    assert.equal(again.status, "ok");
  } finally {
    h.cleanup();
  }
});

test("retries give up after three; restart rebuilds the queue only for recent calls", async () => {
  const h = harness({}, { HOOK_RETRY_DELAYS_MIN: "0.0005,0.0005,0.0005" });
  h.deps.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
  try {
    const hooks = new Hooks(h.deps);
    await hooks.meetingEnded(REF);
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(
      h.store.list(REF).filter((e) => e.step === "teams").map((e) => e.attempt),
      [1, 2, 3, 4],
    );
    assert.equal(hooks.status().queue.length, 0);

    const s = h.store;
    const old = new Date(Date.now() - 30 * 3600_000).toISOString();
    s.append({ at: new Date().toISOString(), meeting: { ...REF, id: 43 }, step: "email", status: "failed", detail: "x", attempt: 1, ended_at: new Date().toISOString() });
    s.append({ at: old, meeting: { ...REF, id: 44 }, step: "email", status: "failed", detail: "x", attempt: 1, ended_at: old });
    s.append({ at: new Date().toISOString(), meeting: { ...REF, id: 45 }, step: "final_notes", status: "failed", detail: "x", attempt: 1 });
    const restarted = new Hooks({ ...h.deps, config: hookConfig({ ...process.env, HOOK_RETRY_DELAYS_MIN: "60" }) });
    assert.equal(restarted.start(), 1);
    assert.deepEqual(restarted.status().queue.map((q) => `${q.meeting}:${q.step}:${q.attempt}`), ["teams/999000111/43:email:2"]);
    restarted.stop();
  } finally {
    h.cleanup();
  }
});

test("manual retry refuses channels that are off", async () => {
  const h = harness({}, { HOOK_WEBHOOK_URL: "" });
  try {
    await assert.rejects(new Hooks(h.deps).retry(REF, "webhook"), /off/);
  } finally {
    h.cleanup();
  }
});
