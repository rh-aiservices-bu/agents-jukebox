-- 018: sessions (#351, M23 W1; ADR-016). One row per conversation with an
-- agent. The conversation's content lives in `session_events` (019); this row
-- carries only metadata: who created it, the harness session id once the
-- sandbox reports one, and the gap-free `next_seq` counter the event append
-- serialises on.
--
-- Retention (owner, 2026-12-03): a per-deployment setting, default 90 days
-- after the session's last activity. Expiry deletes content and keeps this
-- row, marked by `content_deleted_at`; the index below finds the candidates
-- and never matches an already-deleted row. `next_seq` is deliberately not
-- reset by that job: a stale resume cursor must not resurrect an old number.
--
-- `harness_session_id` is written by #353's channel handler from the first
-- lifecycle event; the partial unique index keeps one console session per
-- harness session within an agent. Deleting the agent deletes its
-- conversations (owner decision, 2026-12-03).
--
-- Additive and re-runnable: a rollback leaves inert tables, and IF NOT EXISTS
-- makes a hand re-run a no-op.
CREATE TABLE IF NOT EXISTS sessions (
  id                 uuid PRIMARY KEY,
  agent_id           uuid NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  harness_session_id text,
  title              text NOT NULL DEFAULT '',
  state              text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'ended')),
  next_seq           bigint NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
  created_by         text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_event_at      timestamptz,
  content_deleted_at timestamptz
);

CREATE INDEX IF NOT EXISTS sessions_agent_created_idx
  ON sessions (agent_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS sessions_agent_harness_session_uidx
  ON sessions (agent_id, harness_session_id) WHERE harness_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS sessions_retention_idx
  ON sessions (last_event_at) WHERE content_deleted_at IS NULL;
