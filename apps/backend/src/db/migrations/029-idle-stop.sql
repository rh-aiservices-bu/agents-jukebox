-- 029: idle stop (#374, M26 26.3; ADR-015/018 amendments). The three admin
-- periods/cap live with the quotas singleton (014 precedent); the per-agent
-- owner switch and the offering record are additive `agents` columns; the
-- warning deadline is additive on `agent_runtime` (#372 reserved
-- `stop_reason` for this item, so only the deadline is new here). The
-- delivered-prompt grace's partial index (fix r1) rides the outbox table.
-- On by default: chat 30 min, terminal 120 min (owner decision 2026-12-03).
-- 0 disables a class; `max_keep_running_minutes = 0` forbids the switch.
-- Additive and re-runnable: a rollback to the pre-#374 image leaves inert
-- columns (nothing reads them), and IF NOT EXISTS makes a hand re-run a no-op.
ALTER TABLE quotas
  ADD COLUMN IF NOT EXISTS idle_stop_minutes integer NOT NULL DEFAULT 30
    CHECK (idle_stop_minutes >= 0),
  ADD COLUMN IF NOT EXISTS idle_stop_terminal_minutes integer NOT NULL DEFAULT 120
    CHECK (idle_stop_terminal_minutes >= 0),
  ADD COLUMN IF NOT EXISTS max_keep_running_minutes integer NOT NULL DEFAULT 480
    CHECK (max_keep_running_minutes >= 0);

ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS keep_running_until timestamptz,
  ADD COLUMN IF NOT EXISTS offering_idle_stop_minutes integer
    CHECK (offering_idle_stop_minutes IS NULL OR offering_idle_stop_minutes > 0);

ALTER TABLE agent_runtime
  ADD COLUMN IF NOT EXISTS idle_stop_at timestamptz;

-- #374 fix r1 — the guarded stop's delivered-prompt grace reads the ACKED
-- outbox rows (delivered_at set); 020's partial index covers only undelivered
-- ones, and acked rows live until the session is deleted (retention).
CREATE INDEX IF NOT EXISTS session_outbox_delivered_idx
  ON session_outbox (agent_id, delivered_at) WHERE delivered_at IS NOT NULL;

INSERT INTO quotas (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
