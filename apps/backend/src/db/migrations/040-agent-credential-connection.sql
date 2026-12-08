-- 040: link a relayed credential to the offering connection it satisfies
-- (#455, M35). Additive and re-runnable.
--
-- M25 shipped a naming convention: a required user connection was considered
-- configured when a relayed credential whose NAME equaled the connection id
-- existed. The link was therefore implicit, and a renamed credential (or one
-- created for another purpose) could not be attached to a connection.
-- `connection_id` records the offering's connection id explicitly; the SETUP
-- computation prefers it and keeps the name convention as the fallback, so a
-- pre-040 row (NULL) behaves exactly as before.
--
-- No backfill by design: the console never guesses which credential a
-- pre-existing row was meant to satisfy. A credential serves at most one
-- connection, enforced by the partial unique index (rows with NULL keep the
-- old, unlinked behaviour). The column stores an id only — never a value,
-- env var or provider name (invariant 3, ADR-012).
ALTER TABLE agent_credentials
  ADD COLUMN IF NOT EXISTS connection_id text;

CREATE UNIQUE INDEX IF NOT EXISTS agent_credentials_agent_connection_unique
  ON agent_credentials (agent_id, connection_id)
  WHERE connection_id IS NOT NULL;
