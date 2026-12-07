-- 034: first-task content retention (#369 r3, LOW from the security review).
-- The delivered first task's text is archived in `first_tasks` when the
-- delivery transaction commits, and the session content retention (#362)
-- otherwise cleans only the session rows. This migration lets the content
-- deletion also wipe the archived text while keeping the row and its
-- delivered marker: `033`'s non-empty CHECK becomes conditional on the
-- `content_deleted` flag. Additive and re-runnable (the constraint is
-- dropped if present and re-added).
ALTER TABLE first_tasks
  ADD COLUMN IF NOT EXISTS content_deleted boolean NOT NULL DEFAULT false;

ALTER TABLE first_tasks DROP CONSTRAINT IF EXISTS first_tasks_text_check;

ALTER TABLE first_tasks
  ADD CONSTRAINT first_tasks_text_check CHECK (
    content_deleted OR length(text) BETWEEN 1 AND 4096
  );
