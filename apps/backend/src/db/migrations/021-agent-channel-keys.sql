-- 021: per-agent session-channel keys (#353, M23; ADR-016 § 3). One row per
-- agent holding ONLY the SHA-256 of the credential the console minted for the
-- session host's dial-out channel — never the value (invariant 3). The
-- `generation` ties the row to the sandbox generation: a start reuses the
-- credential (0 gateway calls), a recreate rotates it.
--
-- The credential itself lives in the OpenShell provider; the sandbox holds
-- only the `openshell:resolve:env:` placeholder. Deleting the agent cascades
-- the row, so the agent DELETE's provider teardown is the only release step.
--
-- Additive and re-runnable: a rollback leaves an inert table.
CREATE TABLE IF NOT EXISTS agent_channel_keys (
  agent_id    uuid PRIMARY KEY REFERENCES agents (id) ON DELETE CASCADE,
  key_sha256  text NOT NULL,
  generation  integer NOT NULL CHECK (generation >= 1),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
