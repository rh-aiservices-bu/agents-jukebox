-- 027: the reconciler's intent marker (#373 fix, M26). `finishClaim` already
-- compares desired_state/generation/attempts before writing a step outcome,
-- but a same-state Start (desired already running, attempts already 0) moves
-- none of them: it resets attempts/phase/next_attempt_at through the intent
-- upsert and the stale finish then overwrites that reset with an old attempt
-- and a recheck delay. Every intent write (setDesiredState, ensureRunning,
-- requestRecreate) therefore bumps this monotonic counter, and the finish
-- keeps the row's attempts/phase/due time whenever it moved. It is an
-- INTENT marker only: the claim, the lease renewals and #373's
-- composition write never touch it (they use `updated_at`).
--
-- Additive only: a rollback to the pre-fix image leaves an inert column
-- (nothing reads it there). IF NOT EXISTS makes a hand re-run a no-op.
ALTER TABLE agent_runtime
  ADD COLUMN IF NOT EXISTS intent_version bigint NOT NULL DEFAULT 0;
