-- 028: the reconciler's intent marker and the durable sandbox composition
-- (#373 fix, M26). `finishClaim` already compares
-- desired_state/generation/attempts before writing a step outcome,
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

-- #373 fix — the durable sandbox COMPOSITION, independent of the resettable
-- supervision phase: `true` = the create/recreate composed the chat channel
-- env/provider, `false` = terminal-only or composition unknown. The
-- create/recreate step writes it from the request it ACTUALLY composed
-- (`setComposition`); a legacy agent with no runtime row gets it from the
-- upgrade seed, which derives the declaration from the harness catalog at
-- upgrade time (missing/disabled = false, fail-closed). The lifecycle intents
-- reset `channel_state` only and never this column, so a
-- Start on an existing chat sandbox keeps its composition and supervision
-- resumes (a NULL phase on a composed sandbox spends the grace, then
-- ensures). Supervision reads this column, never the live catalog row, so an
-- admin enabling Chat applies to the next create/recreate only. Both the
-- column and the backfill are new in this unreleased migration (#373).
ALTER TABLE agent_runtime
  ADD COLUMN IF NOT EXISTS chat_composed boolean NOT NULL DEFAULT false;

-- Forward-fill a schema whose 026 ran with a phase-recording build before
-- this column existed (the migration is amended in place, never re-run).
-- A recorded chat phase proves the create composed the channel; a NULL or
-- `'none'` phase stays `false` (fail-closed).
UPDATE agent_runtime
   SET chat_composed = true
 WHERE channel_state IN ('connecting', 'connected', 'disconnected', 'unavailable');
