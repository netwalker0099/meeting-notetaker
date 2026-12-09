-- Whole-tenant org chart from Entra (src/users.ts syncFromEntra): job title and department from the
-- directory, and an active flag. People the sync no longer finds (removed or disabled in Entra) are
-- marked inactive instead of deleted: they lose their Entra reporting lines and every role, and
-- keep their admin-saved lines. Existing rows stay active.
ALTER TABLE users ADD COLUMN job_title text;
ALTER TABLE users ADD COLUMN department text;
ALTER TABLE users ADD COLUMN active boolean NOT NULL DEFAULT true;
