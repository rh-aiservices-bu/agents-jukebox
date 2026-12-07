-- 039: the optional per-agent memory remote (#381, M27 item 27.4). Additive
-- and re-runnable (CREATE TABLE IF NOT EXISTS). One row per agent, cascading
-- with the agent's deletion.
--
-- `url` is owner content (a plain git URL, possibly carrying a username but
-- never a password — the shared validator refuses that). It is never audited
-- and never logged. `credential_name` references the owner's saved credential
-- by NAME only: NO value column exists (invariant 3; the push relays the value
-- through memory at runtime).
CREATE TABLE IF NOT EXISTS agent_memory_remote (
  agent_id uuid PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  url text NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
  credential_name text CHECK (credential_name IS NULL OR length(credential_name) <= 128),
  last_push_at timestamptz,
  last_error_code text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
