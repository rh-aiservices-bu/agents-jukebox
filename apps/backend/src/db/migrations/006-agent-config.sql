-- 006: agent configuration (#85, ADR-012) — one row per agent, created
-- lazily by the config upserts (a missing row reads as "empty config,
-- version 0"; no backfill, no eager insert in the create path) and the
-- credential reference rows (#87 writes them; this migration only creates
-- the table). `agent_credentials` stores {name, provider_name, hosts,
-- env_var} only — never a credential value (invariant 3). Deliberately
-- absent: no `approved_hosts` column (#111 adds its own shape in 007+);
-- additive only — the deployed image never touches these tables, so a
-- `helm rollback` stays safe (the 005 argument). No index beyond the two
-- uniques; the agent_id PK covers per-agent lookups.
CREATE TABLE IF NOT EXISTS agent_config (
  agent_id uuid PRIMARY KEY,
  allowed_hosts text[] NOT NULL DEFAULT '{}',
  env jsonb NOT NULL DEFAULT '{}'::jsonb,
  config_version integer NOT NULL DEFAULT 0 CHECK (config_version >= 0),
  applied_config_version integer NOT NULL DEFAULT 0 CHECK (applied_config_version >= 0),
  applied_generation integer NOT NULL DEFAULT 0 CHECK (applied_generation >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_config_agent_fk FOREIGN KEY (agent_id) REFERENCES agents (id) ON DELETE CASCADE,
  CONSTRAINT agent_config_env_object_ck CHECK (jsonb_typeof(env) = 'object')
);

CREATE TABLE IF NOT EXISTS agent_credentials (
  id uuid PRIMARY KEY,
  agent_id uuid NOT NULL,
  name text NOT NULL CHECK (name <> ''),
  provider_name text NOT NULL CHECK (provider_name <> ''),
  hosts text[] NOT NULL DEFAULT '{}',
  env_var text NOT NULL CHECK (env_var ~ '^[A-Z_][A-Z0-9_]*$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_credentials_agent_fk FOREIGN KEY (agent_id) REFERENCES agents (id) ON DELETE CASCADE,
  CONSTRAINT agent_credentials_agent_name_unique UNIQUE (agent_id, name),
  CONSTRAINT agent_credentials_provider_unique UNIQUE (provider_name)
);
