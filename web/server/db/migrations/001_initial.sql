-- Meeting Notetaker storage, first schema.
-- A meeting is one call: platform + native meeting id + Vexa row id (src/ref.ts MeetingRef).
-- Meeting-level documents stay JSONB so fields added by other modules (sent_by, owner, ...)
-- survive without a schema change; only what search and filters need is pulled into columns.

CREATE TABLE meetings (
  platform          text        NOT NULL,
  native_meeting_id text        NOT NULL,
  vexa_id           integer     NOT NULL,
  title             text,
  sent_by           jsonb,
  meta              jsonb       NOT NULL DEFAULT '{}'::jsonb,  -- the whole meta.ts document
  start_time        timestamptz,
  end_time          timestamptz,
  status            text,
  transcript_archived_at timestamptz,                         -- set once the Vexa transcript is copied in
  transcript_segments    integer,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, native_meeting_id, vexa_id)
);
CREATE INDEX meetings_start_time_idx ON meetings (start_time);

-- Finished transcripts copied from Vexa, one row per segment, so search and history do not depend
-- on Vexa's retention.
CREATE TABLE transcripts (
  platform          text        NOT NULL,
  native_meeting_id text        NOT NULL,
  vexa_id           integer     NOT NULL,
  seg_index         integer     NOT NULL,
  segment_id        text,
  speaker           text,
  start_s           double precision,     -- seconds as Vexa reports them
  end_s             double precision,
  abs_start         timestamptz,
  abs_end           timestamptz,
  text              text        NOT NULL,
  tsv               tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(speaker, '') || ' ' || text)) STORED,
  PRIMARY KEY (platform, native_meeting_id, vexa_id, seg_index),
  FOREIGN KEY (platform, native_meeting_id, vexa_id) REFERENCES meetings ON DELETE CASCADE
);
CREATE INDEX transcripts_tsv_idx ON transcripts USING gin (tsv);
CREATE INDEX transcripts_abs_start_idx ON transcripts (abs_start);

-- Meeting-level full text, in segment order.
CREATE VIEW transcript_documents AS
SELECT platform, native_meeting_id, vexa_id,
       count(*)::integer AS segments,
       min(abs_start) AS first_at,
       max(abs_end) AS last_at,
       string_agg(coalesce(speaker, 'Unknown') || ': ' || text, E'\n' ORDER BY seg_index) AS full_text
  FROM transcripts
 GROUP BY platform, native_meeting_id, vexa_id;

-- Current notes per meeting (a final pass replaces the rolling list, as in the JSON store).
CREATE TABLE notes (
  platform          text        NOT NULL,
  native_meeting_id text        NOT NULL,
  vexa_id           integer     NOT NULL,
  kind              text        NOT NULL CHECK (kind IN ('rolling', 'final')),
  body              jsonb       NOT NULL,
  text              text        NOT NULL DEFAULT '',   -- summary, decisions and action items, for search
  tsv               tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  generated_at      timestamptz,
  model             text,
  cost_usd          numeric(14, 8),                    -- the Claude call that produced this version
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, native_meeting_id, vexa_id),
  FOREIGN KEY (platform, native_meeting_id, vexa_id) REFERENCES meetings ON DELETE CASCADE
);
CREATE INDEX notes_tsv_idx ON notes USING gin (tsv);
CREATE INDEX notes_generated_at_idx ON notes (generated_at);

-- Every Claude call, attributed to the call (MeetingRef) it was made for. Replaces spend.json (the
-- daily cap sums this table by local day) and costs.json (per-meeting totals are sums too).
CREATE TABLE claude_calls (
  id                 bigserial   PRIMARY KEY,
  at                 timestamptz NOT NULL,
  platform           text,
  native_meeting_id  text,
  vexa_id            integer,
  purpose            text        NOT NULL,             -- rolling | final | ...
  model              text        NOT NULL,
  input_tokens       integer     NOT NULL DEFAULT 0,
  output_tokens      integer     NOT NULL DEFAULT 0,
  cache_read_tokens  integer     NOT NULL DEFAULT 0,
  cache_write_tokens integer     NOT NULL DEFAULT 0,
  cost_usd           numeric(14, 8) NOT NULL,           -- unrounded, from the usage block and price table
  dedupe_key         text        NOT NULL UNIQUE,       -- makes the JSON import idempotent
  note               text,                              -- provenance, e.g. a re-attribution on import
  CHECK ((platform IS NULL) = (vexa_id IS NULL) AND (platform IS NULL) = (native_meeting_id IS NULL))
);
CREATE INDEX claude_calls_at_idx ON claude_calls (at);
CREATE INDEX claude_calls_meeting_idx ON claude_calls (platform, native_meeting_id, vexa_id);

-- Resource records (resources.ts ResourceStore), samples included.
CREATE TABLE resources (
  platform          text        NOT NULL,
  native_meeting_id text        NOT NULL,
  vexa_id           integer     NOT NULL,
  body              jsonb       NOT NULL,
  started_at        timestamptz,
  ended_at          timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, native_meeting_id, vexa_id),
  FOREIGN KEY (platform, native_meeting_id, vexa_id) REFERENCES meetings ON DELETE CASCADE
);
CREATE INDEX resources_started_at_idx ON resources (started_at);

-- Small key/value state for the storage layer itself (e.g. when the JSON import ran).
CREATE TABLE storage_state (
  key        text        PRIMARY KEY,
  value      jsonb       NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
