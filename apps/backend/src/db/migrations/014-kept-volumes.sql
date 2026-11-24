-- 014: kept-volume ledger + the per-user kept-volume bound (#143, M15;
-- ADR-010 amendment 2026-11-24). One row per PVC kept by
-- `DELETE /api/agents/:id?deleteData=false`; written AFTER the orphan
-- PATCH and BEFORE the agent-row delete. `pvc_name` (globally unique,
-- `agent-<uuid>`) is the primary key, so the insert is idempotent per
-- volume (ON CONFLICT DO NOTHING) and a retried delete converges.
-- Deliberately NO foreign key on owner_sub or agent_id: the row is a
-- historical record that outlives the agent row written in the same
-- request and must not cascade with a departed user's account. The
-- console cannot enumerate pre-existing orphans (the Role has no PVC
-- `list`), so those are neither listed nor counted — a stale row is
-- conservative and purgeable.
--
-- The bound is the third column on the `009` quotas singleton, seeded
-- from AGENT_MAX_KEPT_VOLUMES_PER_USER while `updated_by IS NULL`
-- (the #94 sentinel), admin-writable through PUT /api/admin/quotas.
-- `DEFAULT 5` pins the compiled DEFAULT_MAX_KEPT_VOLUMES_PER_USER
-- (agents/limits.ts; SQL cannot read the TS constant — the 008/009
-- argument); the DB-gated test asserts they stay equal.
--
-- Additive only: a rollback to the pre-#143 image leaves an inert table
-- and an extra quotas column (the 006/009 argument). Re-runnable.
CREATE TABLE IF NOT EXISTS agent_kept_volumes (
  pvc_name   text PRIMARY KEY,
  owner_sub  text NOT NULL,
  agent_id   uuid NOT NULL,
  agent_name text NOT NULL,
  kept_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_kept_volumes_owner_idx
  ON agent_kept_volumes (owner_sub);

ALTER TABLE quotas
  ADD COLUMN IF NOT EXISTS max_kept_volumes_per_user integer NOT NULL DEFAULT 5
    CHECK (max_kept_volumes_per_user >= 0);

INSERT INTO quotas (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
