// Glossary (glossary.ts, glossary-routes.ts): correct(), prompt(), the JSON store and the routes.
// Synthetic terms and text only; every store uses its own temporary file (never data/).
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { GlossaryConflict, GlossaryInvalid, GlossaryStore, validateInput } from "./glossary.js";
import { registerGlossaryRoutes } from "./glossary-routes.js";
import { VexaClient } from "./vexa.js";

const dir = mkdtempSync(join(tmpdir(), "glossary-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const freshStore = () => new GlossaryStore(join(dir, `g${++n}.json`));

async function seeded() {
  const g = freshStore();
  await g.upsert({ canonical: "Hudu", variants: ["Hoodoo", "Hoo Doo"], kind: "product", note: "the documentation platform" }, "alice@example.com");
  await g.upsert({ canonical: "Womble", variants: ["Wumble"], kind: "client" }, "bob@example.com");
  return g;
}

describe("correct()", () => {
  test("replaces whole words, any case", async () => {
    const g = await seeded();
    assert.equal(g.correct("We keep it in Hoodoo now"), "We keep it in Hudu now");
    assert.equal(g.correct("hoodoo and wumble"), "Hudu and Womble");
  });

  test("keeps possessives and punctuation", async () => {
    const g = await seeded();
    assert.equal(g.correct("Hoodoo's API"), "Hudu's API");
    assert.equal(g.correct("Hoodoo’s API"), "Hudu’s API");
    assert.equal(g.correct("For Wumble, then (Hoodoo)."), "For Womble, then (Hudu).");
    assert.equal(g.correct("Wumble? Hoodoo!"), "Womble? Hudu!");
  });

  test("does not match inside another word", async () => {
    const g = await seeded();
    assert.equal(g.correct("Hoodoos and Wumbles"), "Hoodoos and Wumbles");
    assert.equal(g.correct("voodoohoodoo xWumble"), "voodoohoodoo xWumble");
    assert.equal(g.correct("Hoodoo_x"), "Hoodoo_x");
  });

  test("multi-word variants, any spacing or hyphen", async () => {
    const g = await seeded();
    assert.equal(g.correct("open Hoo Doo please"), "open Hudu please");
    assert.equal(g.correct("open hoo-doo please"), "open Hudu please");
    assert.equal(g.correct("open Hoo   Doo"), "open Hudu");
  });

  test("longest variant wins", async () => {
    const g = freshStore();
    await g.upsert({ canonical: "IT Glue", variants: ["I tea"], kind: "product" });
    await g.upsert({ canonical: "IT Glue Docs", variants: ["I tea glue docs"], kind: "product" });
    assert.equal(g.correct("check I tea glue docs and I tea"), "check IT Glue Docs and IT Glue");
  });

  test("all-caps match stays all caps; Unicode letters are word characters", async () => {
    const g = await seeded();
    assert.equal(g.correct("WUMBLE called"), "WOMBLE called");
    await g.upsert({ canonical: "Zoë", variants: ["Zowie"], kind: "person" });
    assert.equal(g.correct("ask Zowie"), "ask Zoë");
    assert.equal(g.correct("ask éZowie"), "ask éZowie");
  });

  test("empty glossary returns the same string", () => {
    const g = freshStore();
    const s = "Hoodoo stays";
    assert.equal(g.correct(s), s);
    assert.equal(g.correct(""), "");
  });

  test("cache follows changes", async () => {
    const g = await seeded();
    assert.equal(g.correct("Wumble"), "Womble");
    const w = g.list().find((e) => e.canonical === "Womble")!;
    await g.upsert({ id: w.id, canonical: "Womble", variants: ["Wombel"], kind: "client" });
    assert.equal(g.correct("Wumble Wombel"), "Wumble Womble");
    await g.remove(w.id);
    assert.equal(g.correct("Wombel"), "Wombel");
  });

  test("Vexa transcripts come back corrected", async () => {
    const g = await seeded();
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 1, segments: [{ segment_id: "a", text: "Hoodoo for Wumble" }, { segment_id: "b", text: "nothing" }] }))) as typeof fetch;
    try {
      const doc = await new VexaClient("http://vexa.invalid", "k", (t) => g.correct(t)).getTranscriptById(1);
      assert.deepEqual(doc.segments.map((s) => s.text), ["Hudu for Womble", "nothing"]);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("prompt()", () => {
  test("empty glossary: empty string", () => {
    assert.equal(freshStore().prompt(), "");
  });
  test("lists canonical, kind, note and variants", async () => {
    const g = await seeded();
    const p = g.prompt();
    assert.match(p, /^Known names \(spell exactly like this/);
    assert.ok(p.includes("Hudu (product; the documentation platform; often heard as Hoodoo, Hoo Doo)"), p);
    assert.ok(p.includes("Womble (client; often heard as Wumble)"), p);
  });
});

describe("validation and store", () => {
  test("rejects bad input", () => {
    assert.throws(() => validateInput({ canonical: " ", variants: ["x"] }), GlossaryInvalid);
    assert.throws(() => validateInput({ canonical: "Hudu", variants: [] }), GlossaryInvalid);
    assert.throws(() => validateInput({ canonical: "Hudu", variants: ["hudu"] }), GlossaryInvalid);
    assert.throws(() => validateInput({ canonical: "Hudu", variants: ["Hoodoo", "hoodoo"] }), GlossaryInvalid);
    assert.throws(() => validateInput({ canonical: "Hudu", variants: ["Hoodoo"], kind: "planet" }), GlossaryInvalid);
    assert.deepEqual(validateInput({ canonical: "Hudu", variants: "Hoodoo, Hoo Doo" }).variants, ["Hoodoo", "Hoo Doo"]);
  });

  test("a word belongs to one entry only", async () => {
    const g = await seeded();
    await assert.rejects(g.upsert({ canonical: "Hudoo", variants: ["Hoodoo"] }), GlossaryConflict);
    await assert.rejects(g.upsert({ canonical: "Wumble", variants: ["Wmbl"] }), GlossaryConflict);
    await assert.rejects(g.upsert({ canonical: "Other", variants: ["Womble"] }), GlossaryConflict);
  });

  test("same canonical updates in place and keeps the creator", async () => {
    const g = await seeded();
    const before = g.list().find((e) => e.canonical === "Hudu")!;
    const after = await g.upsert({ canonical: "hudu", variants: ["Hoodoo"], kind: "product" }, "someone@example.com");
    assert.equal(after.id, before.id);
    assert.equal(after.created_by, "alice@example.com");
    assert.equal(g.list().length, 2);
  });

  test("JSON round trip", async () => {
    const file = join(dir, "round.json");
    const a = new GlossaryStore(file);
    const e = await a.upsert({ canonical: "Hudu", variants: ["Hoodoo"], kind: "product", note: "docs" }, "alice@example.com");
    assert.ok(JSON.parse(readFileSync(file, "utf8")).entries.length === 1);
    const b = new GlossaryStore(file);
    assert.deepEqual(b.list(), [e]);
    assert.equal(b.correct("Hoodoo"), "Hudu");
    const e2 = await b.upsert({ canonical: "Womble", variants: ["Wumble"] });
    assert.notEqual(e2.id, e.id);
    assert.equal(await b.remove(e.id), true);
    assert.equal(await b.remove(e.id), false);
    assert.deepEqual(new GlossaryStore(file).list().map((x) => x.canonical), ["Womble"]);
  });
});

describe("routes", () => {
  async function appWith(store: GlossaryStore, admins: string[] = []) {
    const app = Fastify();
    app.decorateRequest("user", null);
    app.addHook("onRequest", async (req) => {
      const e = req.headers["x-test-user"];
      req.user = typeof e === "string" ? { sub: e, name: e, email: e, roles: [] } : null;
    });
    await registerGlossaryRoutes(app, { store, isAdmin: (req) => admins.includes(req.user?.email ?? "") });
    return app;
  }

  test("create, validate, list, preview", async () => {
    const app = await appWith(freshStore());
    const post = (body: unknown, who = "alice@example.com") => app.inject({ method: "POST", url: "/api/glossary", headers: { "x-test-user": who }, payload: body as object });
    assert.equal((await post({ canonical: "", variants: ["x"] })).statusCode, 400);
    assert.equal((await post({ canonical: "Hudu", variants: [] })).statusCode, 400);
    assert.equal((await post({ canonical: "Hudu", variants: ["Hudu"] })).statusCode, 400);
    assert.equal((await post({ canonical: "Hudu", variants: ["A", "a"] })).statusCode, 400);
    assert.equal((await post({ canonical: "Hudu", variants: ["Hoodoo"], kind: "planet" })).statusCode, 400);
    const ok = await post({ canonical: "Hudu", variants: ["Hoodoo"], kind: "product" });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().created_by, "alice@example.com");
    assert.equal((await post({ canonical: "Hoodoo", variants: ["Hudoo"] })).statusCode, 409);
    const list = (await app.inject({ method: "GET", url: "/api/glossary" })).json();
    assert.equal(list.entries.length, 1);
    assert.ok(list.kinds.includes("client"));
    const prev = await app.inject({ method: "POST", url: "/api/glossary/preview", payload: { text: "Hoodoo's wiki" } });
    assert.deepEqual(prev.json(), { text: "Hudu's wiki" });
    await app.close();
  });

  test("delete: admins or the creator", async () => {
    const store = freshStore();
    const app = await appWith(store, ["root@example.com"]);
    const a = await store.upsert({ canonical: "Hudu", variants: ["Hoodoo"] }, "alice@example.com");
    const b = await store.upsert({ canonical: "Womble", variants: ["Wumble"] }, "alice@example.com");
    const del = (id: number, who: string) => app.inject({ method: "DELETE", url: `/api/glossary/${id}`, headers: { "x-test-user": who } });
    assert.equal((await del(a.id, "eve@example.com")).statusCode, 403);
    assert.equal((await del(a.id, "ALICE@example.com")).statusCode, 200);
    assert.equal((await del(b.id, "root@example.com")).statusCode, 200);
    assert.equal((await del(b.id, "root@example.com")).statusCode, 404);
    await app.close();
  });

  test("sign-in off: anyone may delete (default isAdmin), creator from X-Notetaker-User", async () => {
    const store = freshStore();
    const app = Fastify();
    app.decorateRequest("user", null);
    await registerGlossaryRoutes(app, { store });
    const res = await app.inject({ method: "POST", url: "/api/glossary", headers: { "x-notetaker-user": "Carol" }, payload: { canonical: "Hudu", variants: ["Hoodoo"] } });
    assert.equal(res.json().created_by, "Carol");
    assert.equal((await app.inject({ method: "DELETE", url: `/api/glossary/${res.json().id}` })).statusCode, 200);
    await app.close();
  });
});
