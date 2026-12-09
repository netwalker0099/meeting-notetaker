import { useEffect, useMemo, useRef, useState } from "react";
import { json } from "./api";
import { useAuth } from "./Auth";
import "./glossary.css";

/** Glossary tab (server: /api/glossary, glossary.ts): names the transcriber mishears, and their right spelling. */

const KINDS = ["client", "product", "person", "place", "other"] as const;
type Kind = (typeof KINDS)[number];
const KIND_LABEL: Record<Kind, string> = { client: "Client", product: "Product", person: "Person", place: "Place", other: "Other" };

interface Entry {
  id: number;
  canonical: string;
  variants: string[];
  kind: Kind;
  note: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

const glossaryApi = {
  list: () => fetch("/api/glossary").then(json<{ kinds: Kind[]; entries: Entry[] }>),
  save: (body: { id?: number; canonical: string; variants: string[]; kind: Kind; note: string | null }) =>
    fetch("/api/glossary", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(json<Entry>),
  remove: (id: number) => fetch(`/api/glossary/${id}`, { method: "DELETE" }).then(json<{ ok: true }>),
  preview: (text: string, signal: AbortSignal) =>
    fetch("/api/glossary/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }), signal }).then(json<{ text: string }>),
};

interface Draft {
  id?: number;
  canonical: string;
  variants: string;
  kind: Kind;
  note: string;
}
const EMPTY: Draft = { canonical: "", variants: "", kind: "client", note: "" };

const splitVariants = (s: string) =>
  s
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

export function GlossaryView() {
  const { user } = useAuth();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [sample, setSample] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const canonicalInput = useRef<HTMLInputElement>(null);

  const load = () =>
    glossaryApi
      .list()
      .then((d) => {
        setEntries(d.entries);
        setLoadErr(null);
      })
      .catch((e: Error) => setLoadErr(e.message));

  useEffect(() => {
    void load();
  }, []);

  // Live preview of a sample sentence against the saved glossary.
  useEffect(() => {
    if (!sample.trim()) {
      setPreview(null);
      return;
    }
    const ctl = new AbortController();
    const t = setTimeout(() => {
      glossaryApi
        .preview(sample, ctl.signal)
        .then((r) => setPreview(r.text))
        .catch((e: Error) => e.name !== "AbortError" && setPreview(null));
    }, 250);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [sample, entries]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!entries || !q) return entries ?? [];
    return entries.filter((e) => [e.canonical, e.note ?? "", e.kind, ...e.variants].some((s) => s.toLowerCase().includes(q)));
  }, [entries, filter]);

  const variants = splitVariants(draft.variants);
  const clientErr = !draft.canonical.trim()
    ? "Enter the right spelling."
    : variants.length === 0
      ? "Enter at least one way it gets heard."
      : variants.some((v) => v.toLowerCase() === draft.canonical.trim().toLowerCase())
        ? "“Heard as” must differ from the right spelling."
        : new Set(variants.map((v) => v.toLowerCase())).size !== variants.length
          ? "A misheard form is listed twice."
          : null;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (clientErr) {
      setFormErr(clientErr);
      return;
    }
    setBusy(true);
    setFormErr(null);
    try {
      await glossaryApi.save({ id: draft.id, canonical: draft.canonical.trim(), variants, kind: draft.kind, note: draft.note.trim() || null });
      setDraft(EMPTY);
      await load();
      canonicalInput.current?.focus();
    } catch (err) {
      setFormErr((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(entry: Entry) {
    if (!window.confirm(`Delete “${entry.canonical}” from the glossary? New transcript text will no longer be corrected for it.`)) return;
    setListErr(null);
    try {
      await glossaryApi.remove(entry.id);
      if (draft.id === entry.id) setDraft(EMPTY);
      await load();
    } catch (err) {
      setListErr((err as Error).message);
    }
  }

  function edit(entry: Entry) {
    setDraft({ id: entry.id, canonical: entry.canonical, variants: entry.variants.join(", "), kind: entry.kind, note: entry.note ?? "" });
    setFormErr(null);
    canonicalInput.current?.focus();
    canonicalInput.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  const me = (user?.email ?? "").toLowerCase();
  const mayDelete = (e: Entry) => !user || user.is_admin || (Boolean(e.created_by) && e.created_by!.toLowerCase() === me);

  return (
    <>
      <section className="tile gloss-head">
        <h2>Glossary</h2>
        <p className="gloss-lead">
          Words the transcriber gets wrong. Corrections apply to new transcript text and to the notes prompts; regenerate a meeting’s notes to
          apply them to a past meeting.
        </p>
        <form className="gloss-form" onSubmit={(e) => void save(e)}>
          <label className="gloss-field">
            <span>Means</span>
            <input
              ref={canonicalInput}
              className="input"
              value={draft.canonical}
              onChange={(e) => setDraft({ ...draft, canonical: e.target.value })}
              placeholder="Hudu"
              maxLength={80}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="gloss-field gloss-wide">
            <span>Heard as</span>
            <input
              className="input"
              value={draft.variants}
              onChange={(e) => setDraft({ ...draft, variants: e.target.value })}
              placeholder="Hoodoo, Hoo Doo"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="gloss-field">
            <span>Kind</span>
            <select className="input" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as Kind })}>
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="gloss-field gloss-wide">
            <span>Note</span>
            <input
              className="input"
              value={draft.note}
              onChange={(e) => setDraft({ ...draft, note: e.target.value })}
              placeholder="Optional: what it is, for the notes model"
              maxLength={300}
              autoComplete="off"
            />
          </label>
          <div className="gloss-actions">
            {draft.id !== undefined && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDraft(EMPTY);
                  setFormErr(null);
                }}
              >
                Cancel
              </button>
            )}
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? "Saving…" : draft.id !== undefined ? "Save changes" : "Add term"}
            </button>
          </div>
        </form>
        {formErr && (
          <p className="err" role="alert">
            {formErr}
          </p>
        )}
      </section>

      <section className="tile">
        <div className="gloss-table-head">
          <h2>
            Terms <span className="count">{entries?.length ?? "–"}</span>
          </h2>
          {entries && entries.length > 0 && (
            <input className="input gloss-filter" placeholder="Filter terms" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter terms" />
          )}
        </div>
        {listErr && (
          <p className="err" role="alert">
            {listErr}
          </p>
        )}
        {!entries ? (
          loadErr ? <p className="err">{loadErr}</p> : <p className="muted">Loading…</p>
        ) : entries.length === 0 ? (
          <div className="gloss-empty">
            <p>No terms yet.</p>
            <p className="muted small">Add a name the transcriber keeps getting wrong, such as a client, a product or a person.</p>
          </div>
        ) : (
          <div className="gloss-scroll">
            <table className="outlook gloss-table">
              <thead>
                <tr>
                  <th>Means</th>
                  <th>Heard as</th>
                  <th>Kind</th>
                  <th>Note</th>
                  <th>Added by</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {shown.map((e) => (
                  <tr key={e.id} className={draft.id === e.id ? "gloss-editing" : ""}>
                    <td className="gloss-canon">{e.canonical}</td>
                    <td>
                      {e.variants.map((v) => (
                        <span key={v} className="chip">
                          {v}
                        </span>
                      ))}
                    </td>
                    <td>
                      <span className="chip info">{KIND_LABEL[e.kind] ?? e.kind}</span>
                    </td>
                    <td className="gloss-note">{e.note ?? <span className="muted small">–</span>}</td>
                    <td className="muted small" title={new Date(e.created_at).toLocaleString()}>
                      {e.created_by ?? "–"}
                    </td>
                    <td className="gloss-row-actions">
                      <button className="btn" onClick={() => edit(e)}>
                        Edit
                      </button>
                      {mayDelete(e) && (
                        <button className="danger" onClick={() => void remove(e)}>
                          Delete
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {shown.length === 0 && (
                  <tr>
                    <td colSpan={6} className="muted">
                      No term matches “{filter.trim()}”.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="tile">
        <h2>Try it</h2>
        <input
          className="input gloss-try"
          value={sample}
          onChange={(e) => setSample(e.target.value)}
          placeholder="Type a sentence as the transcriber might write it"
          aria-label="Sample sentence"
          spellCheck={false}
        />
        <p className="gloss-preview" aria-live="polite">
          {preview === null ? <span className="muted small">The corrected text appears here, using the saved terms.</span> : preview}
        </p>
      </section>
    </>
  );
}
