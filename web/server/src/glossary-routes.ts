/**
 * Glossary routes (glossary.ts):
 *  - GET    /api/glossary          every entry, plus the kinds; anyone who may use the app.
 *  - POST   /api/glossary          create or update ({ id? , canonical, variants, kind, note }).
 *  - DELETE /api/glossary/:id      admins, or the person who added the entry.
 *  - POST   /api/glossary/preview  { text } -> { text } corrected, for the form's live preview.
 *
 * Sign-in (auth.ts) and the role gate (users-routes.ts) already guard /api; with sign-in off
 * everyone is the single user, who counts as an admin here.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { GLOSSARY_KINDS, GlossaryConflict, GlossaryInvalid, GlossaryNotFound, glossary as defaultStore, type GlossaryStore } from "./glossary.js";

export interface GlossaryRouteDeps {
  /** access.isAdmin; default: only the single user when sign-in is off. */
  isAdmin?: (req: FastifyRequest) => boolean;
  store?: GlossaryStore;
  log?: { info: (o: unknown, m?: string) => void };
}

const MAX_PREVIEW = 5000;

/** Who is acting: the signed-in person when sign-in is on; otherwise the optional X-Notetaker-User header, else "anonymous". */
export function actorOf(req: FastifyRequest): string {
  if (req.user) return req.user.email || req.user.name;
  const h = req.headers["x-notetaker-user"];
  const v = (Array.isArray(h) ? h[0] : h ?? "").replace(/[^ -~]/g, "").trim().slice(0, 120);
  return v || "anonymous";
}

function glossaryError(reply: FastifyReply, err: unknown) {
  if (err instanceof GlossaryInvalid) return reply.status(400).send({ error: err.message });
  if (err instanceof GlossaryConflict) return reply.status(409).send({ error: err.message });
  if (err instanceof GlossaryNotFound) return reply.status(404).send({ error: err.message });
  throw err;
}

export async function registerGlossaryRoutes(app: FastifyInstance, deps: GlossaryRouteDeps = {}): Promise<GlossaryStore> {
  const store = deps.store ?? defaultStore;
  const isAdmin = deps.isAdmin ?? ((req: FastifyRequest) => !req.user);
  // Postgres: import glossary.json once and load the table (storageReady has run by now).
  await store.ready(deps.log ?? app.log);

  app.get("/api/glossary", async () => ({ kinds: GLOSSARY_KINDS, entries: store.list() }));

  app.post<{ Body: unknown }>("/api/glossary", async (req, reply) => {
    try {
      const entry = await store.upsert(req.body, actorOf(req));
      req.log.info({ id: entry.id, canonical: entry.canonical, variants: entry.variants.length, actor: actorOf(req) }, "glossary entry saved");
      return entry;
    } catch (err) {
      return glossaryError(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/glossary/:id", async (req, reply) => {
    const id = Number(req.params.id);
    const entry = Number.isInteger(id) ? store.get(id) : undefined;
    if (!entry) return reply.status(404).send({ error: `no glossary entry ${req.params.id}` });
    const actor = actorOf(req).toLowerCase();
    const creator = (entry.created_by ?? "").toLowerCase();
    if (!isAdmin(req) && !(creator && creator !== "anonymous" && creator === actor)) {
      return reply.status(403).send({ error: "only an admin or the person who added this term can delete it" });
    }
    await store.remove(id);
    req.log.info({ id, canonical: entry.canonical, actor }, "glossary entry deleted");
    return { ok: true };
  });

  app.post<{ Body: { text?: unknown } }>("/api/glossary/preview", async (req, reply) => {
    const text = req.body?.text;
    if (typeof text !== "string") return reply.status(400).send({ error: "text is required" });
    return { text: store.correct(text.slice(0, MAX_PREVIEW)) };
  });

  return store;
}
