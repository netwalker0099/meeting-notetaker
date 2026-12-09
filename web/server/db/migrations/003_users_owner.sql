-- Multi-user authorization: the owner of each meeting, the people who use the app and who manages
-- whom. See src/access.ts (the visibility rules) and src/users.ts (the store).

-- The meeting's owner, extracted from meta->'owner' (the JSONB document stays the source) so
-- search can filter in SQL. NULL: nobody owns it (admins only, when sign-in is on).
ALTER TABLE meetings ADD COLUMN owner_email text;
UPDATE meetings SET owner_email = lower(meta->'owner'->>'email') WHERE meta->'owner'->>'email' IS NOT NULL;
CREATE INDEX meetings_owner_email_idx ON meetings (owner_email);

-- Everyone who signed in, was found by the Entra sync or was added by an admin.
CREATE TABLE users (
  email          text        PRIMARY KEY,               -- lower-cased
  name           text        NOT NULL,
  roles_override text[]      NOT NULL DEFAULT '{}',     -- admin-set extra roles (Notetaker.Manager, Notetaker.Admin)
  token_roles    text[]      NOT NULL DEFAULT '{}',     -- app roles in the ID token at the last sign-in
  source         text        NOT NULL CHECK (source IN ('signin', 'entra', 'admin')),
  first_seen     timestamptz NOT NULL DEFAULT now(),
  last_seen      timestamptz,                           -- last sign-in or visit; NULL: never signed in
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Reporting lines: manager_email manages report_email. Rows from the admin page ('admin') always
-- win over rows from the Entra sync ('entra'), which never overwrites or removes them.
CREATE TABLE user_reports (
  manager_email text        NOT NULL,
  report_email  text        NOT NULL,
  source        text        NOT NULL CHECK (source IN ('admin', 'entra')),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (manager_email, report_email),
  CHECK (manager_email <> report_email)
);
CREATE INDEX user_reports_report_idx ON user_reports (report_email);
