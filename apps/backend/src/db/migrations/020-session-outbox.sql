-- 020: session outbox (#351, M23 W1; ADR-016). Commands for the session host,
-- delivered at least once: a row is marked delivered only when the host
-- answers `command_ack { id }`, and every unacked row is replayed after the
-- next `hello`. The row id IS the command id, so the host de-duplicates a
-- replayed command from its journal.
--
-- No credential or message text is stored here beyond the command payload the
-- caller composed (#355 stores the prompt text in the session event first).
-- `payload` is the session command body; ids, kinds and counts are the only
-- metadata that may be logged.
--
-- Deleting the agent or the session removes its pending commands. Additive and
-- re-runnable.
CREATE TABLE IF NOT EXISTS session_outbox (
  id           uuid PRIMARY KEY,
  agent_id     uuid NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  session_id   uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (
    kind IN ('session_new', 'session_load', 'prompt', 'cancel', 'permission_decision')
  ),
  payload      jsonb NOT NULL,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);

CREATE INDEX IF NOT EXISTS session_outbox_pending_idx
  ON session_outbox (agent_id, created_at) WHERE delivered_at IS NULL;
