-- 044: the durable canonical-main-process composition (#505, M37, ADR-016
-- §7). The create spec's `command` either carries the image wrapper that
-- starts the session host with the sandbox (`'image'`) or stays empty
-- (`'exec'`, the pre-#505 composition where the reconciler's post-grace exec
-- starts it). Supervision reads the fact at claim time: an `'image'` sandbox
-- whose channel is absent (a fresh composition or an intent reset) spends a
-- short settle instead of the 20 s grace; every other absence — including a
-- DROPPED channel — keeps the grace for both values, and an `'exec'` row is
-- byte-identical to pre-#505 supervision.
--
-- Writers: only the create step's two composition markers —
-- `setComposition` (the accepted create/recreate record, in the same
-- statement as `chat_composed`/`channel_state`) and `markCompositionUnknown`
-- (the fail-closed pre-create marker, which writes `'exec'`). Never by the
-- upgrade seed, an intent (`setDesiredState`/`ensureRunning`/
-- `requestRecreate`), a claim, a renewal, `finishClaim`, `discard` or
-- `restore`: a restored row and a hand-inserted row keep the default, and a
-- pre-#505 sandbox keeps `'exec'` until an owner recreate composes the
-- replacement (the stored spec is immutable).
--
-- Additive only: a rollback to the pre-#505 image leaves an inert column
-- (nothing reads it there). IF NOT EXISTS makes a hand re-run a no-op.
ALTER TABLE agent_runtime
  ADD COLUMN IF NOT EXISTS host_start text NOT NULL DEFAULT 'exec'
    CHECK (host_start IN ('image', 'exec'));
