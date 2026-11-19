-- 013: agent presence (#201, M12 12.2). One row per agent: the OSC 7501
-- "reported" tier (written by the presence collector, agents/presence/) and
-- the screen-manifest tier (written by #202; this migration ships only the
-- columns). Derived fields only — never tap bytes, never raw pane content
-- (invariant 3). Precedence is read-time (agents/presence/resolve.ts); no
-- source column. Volatile/terminal lifetimes are the resolver's job; the
-- store writes only what a tier's writer hands it.
--
-- Additive only: a helm rollback to the pre-M12 image leaves an inert extra
-- table (the 006-agent-config.sql argument, cited by 008-012's headers).
CREATE TABLE IF NOT EXISTS agent_status (
  agent_id          uuid NOT NULL,
  reported_state    text CHECK (reported_state IN ('idle','working','done','blocked','error')),
  reported_kind     text CHECK (reported_kind IS NULL OR reported_kind IN ('permission','question','auth')),
  reported_msg      text CHECK (reported_msg IS NULL OR char_length(reported_msg) <= 2048),
  reported_progress smallint CHECK (reported_progress IS NULL OR reported_progress BETWEEN 0 AND 100),
  reported_app      text CHECK (reported_app IS NULL OR char_length(reported_app) <= 32),
  reported_at       timestamptz,
  manifest_state    text CHECK (manifest_state IN ('idle','working','done','blocked','error','unknown')), -- wider than the #202 writer (idle|working|blocked): a future writer may produce the rest; the resolver ages every state the same way
  manifest_at       timestamptz,
  last_activity_at  timestamptz,
  seen_at           timestamptz,
  CONSTRAINT agent_status_pkey PRIMARY KEY (agent_id),
  CONSTRAINT agent_status_agent_fk FOREIGN KEY (agent_id)
    REFERENCES agents (id) ON DELETE CASCADE
);
