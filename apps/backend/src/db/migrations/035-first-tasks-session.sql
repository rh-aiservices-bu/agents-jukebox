-- 035: the first task's originating session (#369 r5). 034 already carries
-- the `content_deleted` flag; this migration links the delivered task to the
-- session it was delivered into, so a retention scrub or the owner's delete
-- clears the archived text only for THAT session — deleting another session
-- of the same agent never touches it. A plain uuid column (no FK): the
-- session row may be deleted before the agent, and the link must survive for
-- the scrub. Additive and re-runnable.
ALTER TABLE first_tasks ADD COLUMN IF NOT EXISTS session_id uuid;
