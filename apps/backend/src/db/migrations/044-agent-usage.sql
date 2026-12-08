-- 044: usage metering (#388, M28 item 28.3). One rollup row per UTC day,
-- source, agent key and model. A session row snapshots the agent's owner and
-- harness at write time and keeps them after the agent is deleted (agent_id
-- goes NULL); a MaaS-proxy row is by construction unattributed (agent_key '',
-- no agent/owner/harness). Counts only: no prompt, answer, request body, tool
-- content or file name ever lands here (invariant 9).
--
-- Additive and re-runnable: IF NOT EXISTS makes a hand re-run a no-op, and
-- the UNIQUE key below is the upsert's ON CONFLICT target.
CREATE TABLE IF NOT EXISTS agent_usage_daily (
  day date NOT NULL,
  source text NOT NULL CHECK (source IN ('session', 'maas-proxy')),
  agent_key text NOT NULL,
  agent_id uuid REFERENCES agents (id) ON DELETE SET NULL,
  owner_sub text,
  harness text,
  model text NOT NULL,
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  total_tokens bigint NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  turns integer NOT NULL DEFAULT 0 CHECK (turns >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (day, source, agent_key, model)
);

-- The own read: owner_sub = $1 AND day BETWEEN $2 AND $3. The unique index
-- above already serves the admin day-range scans (its leading column is day).
CREATE INDEX IF NOT EXISTS agent_usage_daily_owner_day
  ON agent_usage_daily (owner_sub, day) WHERE owner_sub IS NOT NULL;

-- The proxy's retry idempotency: one row per delivered batch id. The batch
-- insert and every counter update commit in one transaction, so a duplicate
-- id commits nothing. The ingest transaction prunes ids older than 7 days
-- (the proxy's retry window is its in-memory pending batch, minutes at most);
-- this index makes that prune cheap.
CREATE TABLE IF NOT EXISTS usage_ingest_batches (
  batch_id uuid PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS usage_ingest_batches_received
  ON usage_ingest_batches (received_at);
