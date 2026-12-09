-- The two file stores added alongside the first schema: calendar occurrences (calendar-store.ts)
-- and meeting-end hook deliveries (hooks-store.ts).
-- No foreign keys to meetings: these rows are logs and must never be refused or cascaded away.

-- One row per calendar occurrence the poller has seen, the record as JSONB.
CREATE TABLE calendar_occurrences (
  id          text        PRIMARY KEY,
  start_time  timestamptz,
  end_time    timestamptz,
  state       text,
  body        jsonb       NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX calendar_occurrences_start_idx ON calendar_occurrences (start_time);

-- One row per attempt of each meeting-end hook step.
CREATE TABLE hook_deliveries (
  id                bigserial   PRIMARY KEY,
  at                timestamptz NOT NULL,
  platform          text        NOT NULL,
  native_meeting_id text        NOT NULL,
  vexa_id           integer     NOT NULL,
  step              text        NOT NULL,
  status            text        NOT NULL,
  attempt           integer     NOT NULL,
  detail            text,
  ended_at          timestamptz,
  manual            boolean     NOT NULL DEFAULT false,
  entry             jsonb       NOT NULL,     -- the entry exactly as hooks-store.ts wrote it
  dedupe_key        text        NOT NULL UNIQUE
);
CREATE INDEX hook_deliveries_meeting_idx ON hook_deliveries (platform, native_meeting_id, vexa_id, step, id);
CREATE INDEX hook_deliveries_at_idx ON hook_deliveries (at);
