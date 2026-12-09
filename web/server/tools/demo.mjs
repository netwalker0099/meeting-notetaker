// Demo mode: the web app against a fake Vexa gateway with fictional meetings, no bot, no STT, no
// Claude. For screenshots, UI work and a first look. From web/server (after `npm run build` in
// web/client, so the server can serve the UI):
//
//     npm run demo            # then open http://localhost:8790
//
// What it does: seeds web/server/data-demo/ (notes, titles, costs for three invented meetings),
// starts a stub of Vexa's gateway on 127.0.0.1:18099 that serves those meetings (one of them
// "live", with transcript lines arriving every few seconds), and starts the server pointed at it
// with NOTES_DIR=data-demo/notes. Nothing real is contacted. `node tools/demo.mjs --stub` runs the
// stub alone. Every name, company and line of dialogue here is invented.
import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = resolve(here, "..");
const PORT = Number(process.env.DEMO_VEXA_PORT ?? 18099);
const DATA = resolve(serverDir, "data-demo");

// ---------------------------------------------------------------------------------------------
// Three fictional meetings of a fictional food co-op. Meeting 3 is live and its lines arrive over
// time; 1 and 2 are finished, with final notes.
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const minutes = (n) => n * 60_000;

const liveStart = now - minutes(1);
const meetings = [
  {
    id: 1, platform: "zoom", native_meeting_id: "98765432109", status: "completed",
    start_time: iso(now - minutes(3 * 24 * 60 + 90)), end_time: iso(now - minutes(3 * 24 * 60 + 61)),
    completion_reason: "left_alone", constructed_meeting_url: "https://zoom.us/j/98765432109",
  },
  {
    id: 2, platform: "google_meet", native_meeting_id: "abc-defg-hij", status: "completed",
    start_time: iso(now - minutes(24 * 60 + 30)), end_time: iso(now - minutes(24 * 60 - 12)),
    completion_reason: "left_alone", constructed_meeting_url: "https://meet.google.com/abc-defg-hij",
  },
  {
    id: 3, platform: "teams", native_meeting_id: "1234567890123", status: "active",
    start_time: iso(liveStart), end_time: null, completion_reason: null,
    constructed_meeting_url: "https://teams.microsoft.com/meet/1234567890123",
  },
];

const titles = {
  "zoom/98765432109/1": "Packaging supplier call",
  "google_meet/abc-defg-hij/2": "Spring roadmap review",
  "teams/1234567890123/3": "Website relaunch: weekly sync",
};

// [speaker, text, seconds]
const liveScript = [
  ["Priya Raman", "Morning everyone. Quick one today: launch is three weeks out, so I want to go round the blockers and then look at the checkout numbers from the test group.", 9],
  ["Tom Okafor", "Sounds good. On my side the member sign-up form is done, including the address lookup. The only thing left is the confirmation email, which is waiting on the new template from Lena.", 8],
  ["Lena Fischer", "The template went into the shared drive last night. I still need to do the plain-text version, I can have that by Thursday.", 6],
  ["Priya Raman", "Thursday works. Marcus, where are we with the delivery slot picker?", 4],
  ["Marcus Hale", "It works on desktop. On phones the calendar overflows the screen when a month has six rows. I have a fix but it changes the date library, so I want Tom to look at it before I merge.", 9],
  ["Tom Okafor", "Send me the branch and I'll review it this afternoon.", 3],
  ["Marcus Hale", "Will do.", 1],
  ["Priya Raman", "Okay. Checkout numbers. Of the forty test members, thirty-one completed an order, six abandoned at the delivery step and three never got past the basket.", 9],
  ["Lena Fischer", "Six at the delivery step is the slot picker again, I'd guess. Two of them emailed me saying they couldn't see Saturday.", 6],
  ["Marcus Hale", "That matches the overflow bug. Saturday is the last column.", 3],
  ["Priya Raman", "Then let's treat the picker fix as the top priority this week. Tom, can the review happen today rather than this afternoon?", 6],
  ["Tom Okafor", "Yes, I'll do it right after this call.", 2],
  ["Priya Raman", "Great. The three who stopped at the basket, do we know why?", 4],
  ["Lena Fischer", "One was a test account with no payment method. The other two I haven't heard back from. I'll follow up by Friday.", 6],
  ["Priya Raman", "Thanks. Last thing: the old site. We said we'd keep it read-only for a month after launch. Any objections to making that two weeks instead? Hosting it costs us about eighty a month.", 9],
  ["Tom Okafor", "Two weeks is fine as long as the redirect map is complete. I'll run the link checker against it on Monday.", 5],
  ["Marcus Hale", "No objection.", 1],
  ["Lena Fischer", "Fine by me. I'll put a banner on the old site so members know the date.", 4],
  ["Priya Raman", "Decided then: two weeks read-only, banner on the old site, redirects checked Monday. Let's finish there, same time next week.", 7],
];

const roadmapScript = [
  ["Priya Raman", "Let's start with what shipped last quarter and then go through the three candidates for spring.", 6],
  ["Dev Mehta", "Shipped: the new member directory, bulk ordering for the two restaurant accounts, and the inventory sync with the till.", 7],
  ["Lena Fischer", "The directory has had the most feedback. Mostly positive, a few people want to hide their phone number.", 5],
  ["Priya Raman", "Let's make that a setting. Dev, is that small?", 3],
  ["Dev Mehta", "Half a day, including the migration for existing members.", 3],
  ["Priya Raman", "Then the three candidates: the mobile app, the recipe pages, and the volunteer shift roster.", 6],
  ["Ana Souza", "The roster is the one the board keeps asking about. The spreadsheet breaks every time someone edits it on their phone.", 6],
  ["Dev Mehta", "The roster is also the smallest of the three. Four to six weeks with one person.", 4],
  ["Lena Fischer", "I'd put the recipe pages second. They bring new visitors, and we already have the photos.", 5],
  ["Priya Raman", "And the app?", 1],
  ["Dev Mehta", "The app is a quarter on its own and the website already works well on phones. I'd defer it.", 5],
  ["Ana Souza", "Agreed. Roster first, recipes second, app parked until autumn.", 4],
  ["Priya Raman", "Decided. Dev, can you have a roster plan with milestones by the twentieth? Ana, you'll be the board's contact for it.", 6],
  ["Dev Mehta", "Yes, by the twentieth.", 2],
  ["Ana Souza", "Happy to.", 1],
  ["Priya Raman", "Last point, the hosting bill went up again. Lena, please get two alternative quotes before the next finance meeting.", 6],
  ["Lena Fischer", "Will do, I'll have them by the end of the month.", 3],
];

const supplierScript = [
  ["Marcus Hale", "Thanks for joining. We're looking at compostable tubs for the deli counter, three sizes, around four thousand units a month.", 7],
  ["Sam Whitfield", "We can do all three in the plant-based lining. At that volume you'd be on the second price tier.", 5],
  ["Marcus Hale", "What's the lead time once we approve artwork?", 3],
  ["Sam Whitfield", "Three weeks for the first run, two after that. Artwork approval is usually the slow part.", 5],
  ["Ana Souza", "Can you send the tier pricing in writing, and a sample of each size?", 4],
  ["Sam Whitfield", "Samples go out tomorrow. The quote you'll have by Wednesday.", 3],
  ["Marcus Hale", "Perfect. We'll compare it with the other two quotes and come back within two weeks.", 4],
];

function segments(script, startMs, platform) {
  let t = 0;
  return script.map(([speaker, text, dur], i) => {
    const s = { segment_id: `${platform}-${i + 1}`, start: t, end: t + dur, text, speaker, completed: true, language: "en",
      absolute_start_time: iso(startMs + t * 1000), absolute_end_time: iso(startMs + (t + dur) * 1000), source: "demo" };
    t += dur + 1.5;
    return s;
  });
}
const transcripts = {
  1: segments(supplierScript, Date.parse(meetings[0].start_time) + minutes(2), "zoom"),
  2: segments(roadmapScript, Date.parse(meetings[1].start_time) + minutes(1), "meet"),
  3: segments(liveScript, liveStart, "teams"),
};

/** The live meeting's transcript so far: one line every REVEAL_MS, the newest still a draft. */
const REVEAL_MS = Number(process.env.DEMO_REVEAL_MS ?? 5000);
function liveSoFar() {
  const n = Math.min(transcripts[3].length, Math.floor((Date.now() - liveStart) / REVEAL_MS) + 1);
  return transcripts[3].slice(0, n).map((s, i) => (i === n - 1 && n < transcripts[3].length ? { ...s, completed: false } : s));
}

const notes = {
  "google_meet__abc-defg-hij__2": {
    kind: "final", generated_at: iso(now - minutes(24 * 60 - 13)), model: "claude-opus-5-5",
    summary: "The team reviewed last quarter's releases (member directory, bulk ordering for restaurant accounts, till inventory sync) and chose the spring roadmap. The volunteer shift roster goes first because the board has asked for it and it is the smallest piece of work; recipe pages follow; the mobile app is deferred to autumn since the site already works well on phones. A privacy setting for the directory was approved as a small fix, and rising hosting costs will be checked against two alternative quotes.",
    decisions: [
      "Spring roadmap order: volunteer shift roster, then recipe pages; the mobile app is parked until autumn.",
      "Members get a setting to hide their phone number in the directory.",
      "Ana Souza is the board's contact for the roster project.",
    ],
    action_items: [
      { text: "Write the roster project plan with milestones", owner: "Dev Mehta", due: "2026-12-20", client_hint: null, confidence: "high" },
      { text: "Add the hide-phone-number setting to the member directory, with a migration for existing members", owner: "Dev Mehta", due: null, client_hint: null, confidence: "high" },
      { text: "Get two alternative hosting quotes before the next finance meeting", owner: "Lena Fischer", due: "2026-12-31", client_hint: null, confidence: "high" },
      { text: "Brief the board on the roster plan once it exists", owner: "Ana Souza", due: null, client_hint: null, confidence: "medium" },
    ],
    usage: { input_tokens: 6120, output_tokens: 980, cache_read_input_tokens: 4096 },
  },
  "zoom__98765432109__1": {
    kind: "final", generated_at: iso(now - minutes(3 * 24 * 60 + 60)), model: "claude-opus-5-5",
    summary: "A short call with a packaging supplier about compostable deli tubs in three sizes at about four thousand units a month. The supplier can make all three with a plant-based lining at its second price tier; the first run takes three weeks after artwork approval, later runs two. Samples and a written quote are on the way, and the co-op will compare it with two other quotes within two weeks.",
    decisions: ["Compare this quote with the other two suppliers before deciding; answer within two weeks."],
    action_items: [
      { text: "Send tier pricing in writing and one sample of each tub size", owner: "Sam Whitfield", due: "2026-12-10", client_hint: null, confidence: "high" },
      { text: "Compare the three packaging quotes and reply to the supplier", owner: "Marcus Hale", due: "2026-12-21", client_hint: null, confidence: "high" },
    ],
    usage: { input_tokens: 2210, output_tokens: 410, cache_read_input_tokens: 2048 },
  },
  "teams__1234567890123__3": {
    kind: "rolling", generated_at: iso(now), model: "claude-haiku-5-5", summary: null, decisions: [],
    action_items: [
      { text: "Finish the plain-text version of the confirmation email template", owner: "Lena Fischer", due: "2026-12-11", client_hint: null, confidence: "high" },
      { text: "Review the delivery slot picker fix (date library change) today", owner: "Tom Okafor", due: "2026-12-09", client_hint: null, confidence: "high" },
      { text: "Send Tom the slot picker branch", owner: "Marcus Hale", due: null, client_hint: null, confidence: "medium" },
    ],
  },
};

const costs = {
  "google_meet/abc-defg-hij/2": { calls: [
    { at: iso(now - minutes(24 * 60 - 13)), kind: "final", model: "claude-opus-5-5", input_tokens: 6120, output_tokens: 980, cache_read_tokens: 4096, cache_write_tokens: 0, usd: 0.0448 },
    { at: iso(now - minutes(24 * 60 + 20)), kind: "rolling", model: "claude-haiku-5-5", input_tokens: 3800, output_tokens: 300, cache_read_tokens: 2000, cache_write_tokens: 1800, usd: 0.0008 },
  ], input_tokens: 9920, output_tokens: 1280, cache_read_tokens: 6096, cache_write_tokens: 1800, usd: 0.0456 },
  "zoom/98765432109/1": { calls: [
    { at: iso(now - minutes(3 * 24 * 60 + 60)), kind: "final", model: "claude-opus-5-5", input_tokens: 2210, output_tokens: 410, cache_read_tokens: 2048, cache_write_tokens: 0, usd: 0.0175 },
  ], input_tokens: 2210, output_tokens: 410, cache_read_tokens: 2048, cache_write_tokens: 0, usd: 0.0175 },
};

function seed() {
  rmSync(DATA, { recursive: true, force: true }); // demo data only; rebuilt on every start
  mkdirSync(resolve(DATA, "notes"), { recursive: true });
  mkdirSync(resolve(DATA, "resources"), { recursive: true });
  for (const [k, v] of Object.entries(notes)) writeFileSync(resolve(DATA, "notes", `${k}.json`), JSON.stringify(v, null, 1));
  const meta = Object.fromEntries(Object.entries(titles).map(([k, title]) => [k, { title, sent_by: { name: "Priya Raman", email: "priya@harborlights.example" } }]));
  writeFileSync(resolve(DATA, "meta.json"), JSON.stringify(meta, null, 1));
  writeFileSync(resolve(DATA, "costs.json"), JSON.stringify(costs, null, 1));
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  writeFileSync(resolve(DATA, "spend.json"), JSON.stringify({ date: today, usd: 0.0631, calls: 3, by_model: { "claude-opus-5-5": { usd: 0.0623, calls: 2 }, "claude-haiku-5-5": { usd: 0.0008, calls: 1 } } }, null, 1));
}

// ---------------------------------------------------------------------------------------------
// The gateway stub: the four URL shapes web/server/src/vexa.ts uses.
let nextId = 4;
function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
function doc(m) {
  return { ...m, segments: m.id === 3 && m.status === "active" ? liveSoFar() : transcripts[m.id] ?? [], recordings: [] };
}
function stub() {
  return createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    if (req.method === "GET" && p === "/meetings") return json(res, 200, meetings);
    let m;
    if (req.method === "GET" && (m = p.match(/^\/transcripts\/by-id\/(\d+)$/))) {
      const mt = meetings.find((x) => x.id === Number(m[1]));
      return mt ? json(res, 200, doc(mt)) : json(res, 404, { detail: "not found" });
    }
    if (req.method === "GET" && (m = p.match(/^\/transcripts\/([^/]+)\/([^/]+)$/))) {
      const mt = meetings.filter((x) => x.platform === m[1] && x.native_meeting_id === decodeURIComponent(m[2])).sort((a, b) => b.id - a.id)[0];
      return mt ? json(res, 200, doc(mt)) : json(res, 404, { detail: "not found" });
    }
    if (req.method === "POST" && p === "/bots") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const b = body ? JSON.parse(body) : {};
        const mt = { id: nextId++, platform: b.platform ?? "teams", native_meeting_id: b.native_meeting_id ?? String(Date.now()),
          status: "awaiting_admission", start_time: iso(Date.now()), end_time: null, completion_reason: null, constructed_meeting_url: b.meeting_url ?? null };
        meetings.push(mt);
        transcripts[mt.id] = [];
        setTimeout(() => { if (mt.status === "awaiting_admission") { mt.status = "failed"; mt.completion_reason = "demo: nobody admitted the bot"; mt.end_time = iso(Date.now()); } }, 60_000);
        json(res, 201, mt);
      });
      return;
    }
    if (req.method === "DELETE" && (m = p.match(/^\/bots\/([^/]+)\/([^/]+)$/))) {
      const mt = meetings.filter((x) => x.platform === m[1] && x.native_meeting_id === decodeURIComponent(m[2]) && !["completed", "failed"].includes(x.status)).pop();
      if (!mt) return json(res, 404, { detail: "no active bot" });
      mt.status = "completed"; mt.completion_reason = "stopped"; mt.end_time = iso(Date.now());
      return json(res, 200, mt);
    }
    json(res, 404, { detail: `demo stub: no route for ${req.method} ${p}` });
  });
}

// ---------------------------------------------------------------------------------------------
seed();
stub().listen(PORT, "127.0.0.1", () => console.log(`demo: fake Vexa gateway on http://127.0.0.1:${PORT}, data in ${DATA}`));
if (!process.argv.includes("--stub")) {
  const env = {
    ...process.env,
    VEXA_API_BASE: `http://127.0.0.1:${PORT}`, VEXA_API_KEY: "demo",
    NOTES_DIR: "data-demo/notes", RESOURCE_DIR: "data-demo/resources",
    // a key-shaped placeholder keeps the notes panel on; the SDK is pointed at the stub so no call leaves the machine
    ANTHROPIC_API_KEY: "demo-no-key", ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}`, NOTES_ROLLING_MINUTES: "100000",
    DATABASE_URL: "", AUTH_CLIENT_ID: "", RESOURCE_SAMPLE_MS: "0",
    HOOK_MAIL_ENABLED: "false", HOOK_TEAMS_WEBHOOK_URL: "", HOOK_WEBHOOK_URL: "", CAL_MAILBOX: "", CAL_WATCH_USERS: "",
    PORT: process.env.PORT ?? "8790",
  };
  const child = spawn(process.execPath, [resolve(serverDir, "node_modules/tsx/dist/cli.mjs"), "src/index.ts"], { cwd: serverDir, env, stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
  console.log(`demo: open http://localhost:${env.PORT}`);
}
