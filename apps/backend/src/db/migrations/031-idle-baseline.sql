-- 031: idle-stop baseline and per-session turn evidence (#374 fix r2, M26
-- 26.3; ADR-018 amendment). 029 shipped the periods, the owner switch, the
-- offering shortening and the visible deadline, but the chat rule required an
-- explicit session `idle` word: an agent started and never prompted never
-- started its clock. `agent_runtime.running_since` records the last durable
-- observed -> `running` transition (written by the reconciler's finish), so
-- the chat class can count from the run's start even with no session
-- activity.
--
-- The backfill uses `updated_at` as the best available lower bound for a row
-- that is already running: it may be later than the true transition, which
-- only makes the first post-upgrade stop late, never early. The write is
-- guarded by `running_since IS NULL`, so a hand re-run keeps the recorded
-- stamp.
--
-- The lifecycle index serves the sweep's `has_active_turn` predicate (the
-- last `turn_started` of any session of the agent): one backwards seek per
-- session instead of a scan of the session's status/chunk events.
--
-- Additive and re-runnable: the column is IF NOT EXISTS and nullable, so a
-- rollback to a pre-fix image leaves it inert (nothing on the old image
-- reads it), and a row inserted without it reads NULL (no baseline -> the
-- rule does not stop, the safe direction).
ALTER TABLE agent_runtime
  ADD COLUMN IF NOT EXISTS running_since timestamptz;

UPDATE agent_runtime
   SET running_since = updated_at
 WHERE observed_state = 'running'
   AND running_since IS NULL;

CREATE INDEX IF NOT EXISTS session_events_lifecycle_idx
  ON session_events (session_id, seq DESC) WHERE type = 'lifecycle';
