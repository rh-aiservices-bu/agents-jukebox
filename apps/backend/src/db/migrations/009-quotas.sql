-- 009: DB-backed quotas singleton (#94, 10.5; ADR-010 amendment 2026-11-04).
-- One row (id = 1) holding the per-user agent limits that POST /api/agents
-- (max_agents_per_user), POST /api/agents/:id/start AND
-- POST /api/agents/:id/recreate (max_running_agents_per_user — recreate
-- deletes and re-creates the sandbox, so it is charged like a start; review
-- round 1 ruling) enforce. The deploy-time AGENT_MAX_PER_USER
-- (chart agentLimits.maxPerUser) survives as the SEED/fallback only: the boot
-- path (seedQuotasFromEnv) assigns it while `updated_by IS NULL` — the
-- sentinel that means "never admin-edited" — so an admin edit survives every
-- restart and a later env change never clobbers it. `0 = no cap` for both
-- columns (the AgentLimits.maxAgentsPerUser semantics). No credential or
-- secret material lives here (invariant 3): two counters and the editing
-- admin's subject. The running column has no env counterpart; it starts at 0
-- (no cap) until an administrator sets it.
--
-- Additive only: a helm rollback to the pre-#94 image leaves an inert extra
-- table (the 006-agent-config.sql argument). The INSERT is idempotent so the
-- file can run twice (the migration-test rule, as 006/008).
-- `DEFAULT 5` pins the compiled `DEFAULT_MAX_AGENTS_PER_USER`
-- (agents/limits.ts; SQL cannot read the TS constant — the 008 seed
-- argument); the integration test asserts they stay equal, so drift is
-- caught, not silent.
CREATE TABLE IF NOT EXISTS quotas (
  id smallint PRIMARY KEY CHECK (id = 1),
  max_agents_per_user integer NOT NULL DEFAULT 5 CHECK (max_agents_per_user >= 0),
  max_running_agents_per_user integer NOT NULL DEFAULT 0 CHECK (max_running_agents_per_user >= 0),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO quotas (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
