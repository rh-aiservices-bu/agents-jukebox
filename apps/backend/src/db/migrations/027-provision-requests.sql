-- 027: idempotent provisioning from an offering (#367, M25 item 25.4; 025
-- carries the offering release, 026 lane A). Additive and re-runnable.
--
-- `provision_requests` gates one creation request per (owner, idempotency
-- key): the UNIQUE primary key is the cross-request critical section, and
-- the request hash (the key itself excluded) distinguishes a replay from a
-- conflicting reuse. `agent_id` is nullable on purpose: a crash after the
-- insert and before the agent row leaves NULL, and the same key resumes.
-- The FK is ON DELETE SET NULL so a deleted agent's row stays for the
-- ledger: `state = 'created'` plus a NULL agent_id answers "use a new key".
-- A row whose work stopped before an agent existed is `state = 'failed'`
-- and may be taken over by the same key.
--
-- `agents.offering_connections` (#367) records the offering's connection
-- declarations (id, kind, source, bindingRef, required — never a value) so
-- `GET /api/agents/:id/setup` can name what is missing after the request
-- body that carried the document is gone. Nullable: an agent created the
-- old way has no offering at all, and migration 025's completion CHECK is
-- unchanged (the seven release columns stay all-null or all-set).
--
-- Round 4: `holder` is the fencing token of the attempt currently allowed to
-- heartbeat, publish or roll back this row. A takeover replaces it atomically;
-- the previous attempt's CAS updates then no-op, so a stalled original can
-- never delete or publish over the takeover.
--
-- Round 1: `state` distinguishes a resumed pending row from a created one
-- after the agent FK nulls `agent_id` (ON DELETE SET NULL): created + NULL
-- means the agent was deleted and the key must not provision a new one.
-- `offering_pending_openings` records the offering hosts the ceiling
-- refused (never composed) and `offering_start_error` the last auto-start
-- failure code, so both surfaces are visible from `GET setup`.
CREATE TABLE IF NOT EXISTS provision_requests (
  owner_sub text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  holder text,
  intended_agent_id uuid,
  agent_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provision_requests_pkey PRIMARY KEY (owner_sub, idempotency_key),
  CONSTRAINT provision_requests_agent_fk FOREIGN KEY (agent_id)
    REFERENCES agents (id) ON DELETE SET NULL,
  CONSTRAINT provision_requests_hash_ck CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT provision_requests_state_ck CHECK (state IN ('pending', 'created', 'failed'))
);

ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS offering_connections jsonb,
  ADD COLUMN IF NOT EXISTS offering_pending_openings jsonb,
  ADD COLUMN IF NOT EXISTS offering_start_error text,
  ADD COLUMN IF NOT EXISTS offering_attach_failure jsonb,
  ADD COLUMN IF NOT EXISTS offering_allowed_hosts jsonb,
  ADD COLUMN IF NOT EXISTS offering_hosts_error text;
