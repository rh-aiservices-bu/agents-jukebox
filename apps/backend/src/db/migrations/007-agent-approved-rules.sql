-- 007: approved pending network rules (#111, ADR-012 § Amendment 2026-10-22). One row per
-- (agent, chunk, endpoint): the console's copy of what the gateway approved, recomposed on
-- recreate/live-apply by 9.3. Deliberately NOT a column on agent_config (#85) — own shape,
-- additive only. Never a credential value (invariant 3).
CREATE TABLE IF NOT EXISTS agent_approved_rules (
  agent_id uuid NOT NULL,
  chunk_id text NOT NULL,
  host text NOT NULL,
  port integer NOT NULL CHECK (port > 0 AND port <= 65535),
  binaries text[] NOT NULL DEFAULT '{}',
  rule_name text NOT NULL,
  approved_by text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_approved_rules_pkey PRIMARY KEY (agent_id, chunk_id, host, port),
  CONSTRAINT agent_approved_rules_agent_fk FOREIGN KEY (agent_id) REFERENCES agents (id) ON DELETE CASCADE
);
