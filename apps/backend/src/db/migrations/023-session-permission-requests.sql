-- 023: pending session permission requests (#356, M23; ADR-016, D-F).
-- One row per approval ask the session host forwards: the mutable lock that
-- a decision or the timeout sweep consumes with ONE conditional UPDATE
-- (`… WHERE state = 'requested'`), the `term_tickets` consume pattern.
-- `session_events` (019) stays append-only; the event is the durable record
-- and this row is the state machine over it (requested → decided | expired).
--
-- Invariant 9: no description, tool name or options-as-content column —
-- the request's description lives only in the `requested` event payload.
-- `options` is the offered set exactly as the host reported it (post
-- adapter mapping); `option` is the chosen decision and stays NULL on
-- expiry (no decision was made); `decided_by` is the deciding user's `sub`
-- (NULL on expiry — the sweep has no actor).
--
-- The two foreign keys are intentional: `agents` is reachable via
-- `sessions`, but keeping it explicit scopes the sweeper and gives defence
-- in depth; both cascade, so an agent delete leaves no pending row.
--
-- Deleting a session (retention or agent delete) removes its requests.
-- Additive and re-runnable: a rollback to the pre-#356 image leaves an
-- inert table (nothing reads it) and IF NOT EXISTS makes a hand re-run a
-- no-op. The partial index is the sweeper's candidate scan.
CREATE TABLE IF NOT EXISTS session_permission_requests (
  session_id   uuid        NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  request_id   text        NOT NULL,
  agent_id     uuid        NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  state        text        NOT NULL DEFAULT 'requested'
                           CHECK (state IN ('requested', 'decided', 'expired')),
  options      text[]      NOT NULL,
  option       text        CHECK (option IN ('allow_once', 'allow_session', 'deny')),
  decided_by   text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  decided_at   timestamptz,
  PRIMARY KEY (session_id, request_id)
);

CREATE INDEX IF NOT EXISTS session_permission_requests_pending
  ON session_permission_requests (expires_at) WHERE state = 'requested';
