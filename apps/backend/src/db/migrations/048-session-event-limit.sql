-- 048: per-agent session event byte cap (#607). No DDL is required: the
-- limit is enforced in the application transaction (advisory lock + sum
-- query in `session-event-store.ts`). This migration exists so the claimed
-- number 048 is not reused and `runMigrations` can record it as applied.
-- Inert on rollback and re-runnable (no DDL to undo).
SELECT 1;
