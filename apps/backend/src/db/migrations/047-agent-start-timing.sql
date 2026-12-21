-- 047: start-latency instrumentation (#585). One durable record of the
-- CURRENT start intent and the sandbox accept, so the completion line can
-- carry intent -> accept -> running -> channel deltas even when the phases
-- run on different console pods (the reconciler lease and the session
-- channel may be held by any replica, ADR-018).
--
-- `start_intent_at`/`start_intent_trigger` are written by the intent paths
-- (Start = 'manual', a message wake = 'wake', a reconciler-only start =
-- 'reconcile'); `start_accepted_at` is the gateway create accept, or the
-- StartSandbox accept for an existing sandbox. `running_since` (migration
-- 031) is the observed -> running stamp; the channel-open line reads it.
--
-- Additive and inert on rollback: nullable columns, no old-image reads. The
-- trigger vocabulary is closed; a future word must ship with a migration.
ALTER TABLE agent_runtime
  ADD COLUMN IF NOT EXISTS start_intent_at timestamptz,
  ADD COLUMN IF NOT EXISTS start_intent_trigger text,
  ADD COLUMN IF NOT EXISTS start_accepted_at timestamptz;

DO $$
BEGIN
  ALTER TABLE agent_runtime
    ADD CONSTRAINT agent_runtime_start_intent_trigger_check
    CHECK (start_intent_trigger IN ('manual', 'wake', 'reconcile'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
