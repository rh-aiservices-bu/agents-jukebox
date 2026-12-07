-- 032: skills delivered to an agent before its harness starts (#368, M33
-- item 25.5). One row per (agent, sandbox generation, skill): the console
-- records a confirmed `skill_installed` result, so a reconnect at the same
-- generation never reinstalls and a recreate (generation bump, #80 D6)
-- installs again. Additive and re-runnable.
--
-- The row carries ids and a revision only — never skill content (invariant 9).
-- Deleting the agent removes its confirmations.
CREATE TABLE IF NOT EXISTS agent_skill_installs (
  agent_id     uuid NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  generation   integer NOT NULL CHECK (generation >= 1),
  skill_id     text NOT NULL CHECK (length(skill_id) BETWEEN 1 AND 128),
  revision     text NOT NULL CHECK (revision ~ '^[0-9a-f]{40}$'),
  installed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, generation, skill_id)
);
