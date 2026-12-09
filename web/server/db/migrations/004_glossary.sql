-- Glossary: proper nouns speech recognition gets wrong ("Hoodoo" for Hudu). See src/glossary.ts:
-- every transcript segment is corrected on the way in from Vexa, and the list is added to the
-- notes system prompt.
CREATE TABLE glossary_terms (
  id         serial      PRIMARY KEY,
  canonical  text        NOT NULL,                      -- the right spelling, "Hudu"
  variants   text[]      NOT NULL,                      -- what ASR writes instead, {"Hoodoo","Hoo Doo"}
  kind       text        NOT NULL DEFAULT 'other' CHECK (kind IN ('client', 'product', 'person', 'place', 'other')),
  note       text,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (cardinality(variants) > 0)
);
CREATE UNIQUE INDEX glossary_terms_canonical_idx ON glossary_terms (lower(canonical));
