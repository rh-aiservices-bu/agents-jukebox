-- 026: declarative agent lifecycle (#372, M26 26.1; ADR-018). The user's
-- intent moves to `agents.desired_state`; the reconciler keeps one
-- `agent_runtime` row per started/intended agent: the observed sandbox
-- phase, the generation the sandbox was applied at, the PostgreSQL lease
-- that serializes lifecycle across replicas, the failure budget and the
-- next due time.
--
-- Additive only: a rollback to the pre-#372 image leaves inert columns and
-- inert tables (nothing reads them). IF NOT EXISTS makes a hand re-run a
-- no-op. Numbering: 025 is reserved for the parallel M25 lane — the
-- version-sorted runner tolerates the gap (discovery is the NNN-name
-- pattern). No backfill here: a sandbox phase is not in the database — the
-- reconciler sweeps the gateway on every tick until it can record completion
-- in `reconciler_state` (ADR-018 § Upgrade), inserting a runtime row for each
-- agent that still lacks one. `channel_state`/`stop_reason` are reserved for
-- #373/#374 and deliberately unconstrained: their vocabulary ships with their
-- code.
ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS desired_state text NOT NULL DEFAULT 'stopped'
    CHECK (desired_state IN ('running', 'stopped'));

CREATE TABLE IF NOT EXISTS agent_runtime (
  agent_id           uuid PRIMARY KEY
                       REFERENCES agents (id) ON DELETE CASCADE,
  observed_state     text NOT NULL DEFAULT 'off'
                       CHECK (observed_state IN ('off','starting','running','stopping','error')),
  applied_generation integer,
  -- Reserved for #373 (channel connectivity) and #374 (stop_reason).
  channel_state      text,
  stop_reason        text,
  lease_holder       text,
  lease_expires_at   timestamptz,
  attempts           integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at    timestamptz,
  last_error         text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- The claim orders by next_attempt_at; the index keeps the scan bounded once
-- the table grows.
CREATE INDEX IF NOT EXISTS agent_runtime_due_idx ON agent_runtime (next_attempt_at);

-- The upgrade seed's durable completion marker (ADR-018 § Upgrade). A
-- singleton row: `seed_completed_at` stays NULL until one whole gateway
-- sweep finished and every legacy agent without a runtime row got one.
-- The reconciler re-runs the sweep on every tick until this is set, so a
-- failed first sweep followed by an unrelated intent write (which inserts
-- one runtime row) cannot strand the remaining legacy agents.
CREATE TABLE IF NOT EXISTS reconciler_state (
  singleton         boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  seed_completed_at timestamptz
);
