-- 031: the user's first task, delivered once after the agent's skills are
-- installed (#369, M33 item 25.6; 030 carries the skill confirmations).
-- Additive and re-runnable.
--
-- One row per agent, written at provisioning. The task is conversation
-- content: it is delivered into a session (a user `message` event plus the
-- prompt command) by the channel's confirmation gate, and the row carries
-- no copy anywhere else — never in the agents row, a log or an audit line
-- (invariant 9).
--
-- `delivered_at` is the exactly-once marker: the delivery transaction takes
-- this row's lock, writes the session, event and outbox rows and flips the
-- marker in one transaction, so a reconnect or a concurrent confirmation
-- can never deliver it twice. Deleting the agent removes its first task.
CREATE TABLE IF NOT EXISTS first_tasks (
  agent_id     uuid PRIMARY KEY REFERENCES agents (id) ON DELETE CASCADE,
  text         text NOT NULL CHECK (length(text) BETWEEN 1 AND 4096),
  created_by   text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 256),
  created_at   timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz NULL
);
