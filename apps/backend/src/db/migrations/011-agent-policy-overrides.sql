-- 011: per-agent policy overrides (#93, 10.4) + approved-rule origins. One row
-- per agent: the admin's raw policy YAML (proto camelCase, fs/landlock/process
-- only — the PUT refuses a network_policies section, so the ceiling-governed
-- network surface stays single-source) applied at the agent's NEXT recreate
-- (filesystem policy is startup-only, S2 §6). Additive only; migration 007 is
-- never edited. Hosts and paths are non-secret policy data; never a credential
-- value here (invariant 3).
CREATE TABLE IF NOT EXISTS agent_policy_overrides (
  agent_id uuid NOT NULL,
  raw_yaml text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_policy_overrides_pkey PRIMARY KEY (agent_id),
  CONSTRAINT agent_policy_overrides_agent_fk FOREIGN KEY (agent_id) REFERENCES agents (id) ON DELETE CASCADE
);

-- #93/#112 (c): where an approved rule came from — 'denial' for a chunk the
-- egress policy denied (every M9-approved chunk: the #111 live run had no
-- advisor surface on 0.1.5), 'advisor' for a chunk the gateway's policy
-- advisor proposed. The approve route records the chunk's gateway origin;
-- the composer maps it to the EffectiveNetworkHost source.
ALTER TABLE agent_approved_rules ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'denial';
