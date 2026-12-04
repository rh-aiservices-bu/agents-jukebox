-- 019: session events (#351, M23 W1; ADR-016). Every event the session host
-- sends, stored before any client sees it. `payload` is the ONLY place
-- conversation content is stored (invariant 9); no store function logs it and
-- no error message echoes it.
--
-- `seq` is per session and gap-free: `appendSessionEvent` bumps
-- `sessions.next_seq` and inserts under the same transaction, so the primary
-- key is both the order and the uniqueness of a resume cursor.
-- `(session_id, host_event_id)` is unique because the writer's id is what
-- makes an append idempotent after a reconnect replay; a duplicate returns the
-- first `seq` and consumes no number.
--
-- Deleting a session (retention or agent delete) removes its events. Additive
-- and re-runnable; the table is inert after a rollback.
CREATE TABLE IF NOT EXISTS session_events (
  session_id    uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  seq           bigint NOT NULL CHECK (seq >= 1),
  host_event_id text NOT NULL,
  type          text NOT NULL,
  payload       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq),
  UNIQUE (session_id, host_event_id)
);
