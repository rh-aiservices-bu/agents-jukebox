-- 043: one relayed credential per environment variable per agent (#444, the
-- M28 28.2 cross-replica backstop). The route's pre-insert guard (#343) is
-- process-local; with more than one console replica a RollingUpdate window
-- can accept two rows with the same env var. This constraint makes the
-- database the authority: the second insert fails 23505 and the route maps
-- it to the same typed 400 `credential_env_var_conflict`.
--
-- Additive; a pre-existing duplicate would make the index creation fail
-- loudly (there is none: the guard has always refused duplicates on the
-- single replica the project ran).
CREATE UNIQUE INDEX IF NOT EXISTS agent_credentials_agent_env_var_unique
  ON agent_credentials (agent_id, env_var);
