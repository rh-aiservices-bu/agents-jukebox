-- 005: agent sandbox name (#80, ADR-010 amendment). A stored, generated,
-- UNIQUE column: `agent-` + the first 13 hex digits of the uuid (no
-- hyphens) = 19 chars, matching the gateway's DNS-1123 sandbox-name cap
-- (openshell-server grpc/mod.rs:149, v0.1.5). Generated (not app-written) so
-- existing rows backfill automatically and the old image (which does not
-- know this column) keeps inserting without it — a `helm rollback` stays
-- safe. `id::text` is IMMUTABLE for a uuid column (no locale/timezone
-- dependence), which GENERATED ALWAYS AS requires.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS sandbox_name text
  GENERATED ALWAYS AS ('agent-' || substr(replace(id::text, '-', ''), 1, 13)) STORED;

CREATE UNIQUE INDEX IF NOT EXISTS agents_sandbox_name_unique ON agents (sandbox_name);
