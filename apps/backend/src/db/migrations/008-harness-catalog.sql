-- 008: admin-curated harness catalog (#90, 10.1; ADR-010 amendment 2026-11-04). One
-- row per harness key — the fixed five (`HARNESS_NAMES`, packages/shared) — the key set
-- is enforced at the API, not by a CHECK: admin CRUD curates the five, it never
-- introduces a sixth. `image` carries the full invariant-5 pin
-- (`name:tag@sha256:<digest>`); `tag`/`digest` are metadata parsed from that pin at seed
-- time. Nullable columns with no live per-harness source AT SEED TIME: `display_name`,
-- `default_command` (empty = the shared `HARNESS_CLI` fallback), `volume_size` (#94
-- consumes it: the admin-set size overrides the global `AGENT_VOLUME_SIZE` per
-- harness), `profile_template` (a partial provider-profile base, never
-- a credential value — invariant 3; the write path rejects value-bearing templates) and
-- the #113 pair `exposed_port`/`service_name`, which ship nullable and unconsumed so #113
-- needs no migration. Seeded at boot from `DEFAULT_HARNESS_CATALOG` by
-- `seedHarnessCatalog` (`INSERT … ON CONFLICT (key) DO NOTHING` — an admin edit is never
-- clobbered, concurrent replicas are safe).
--
-- Additive only: a helm rollback to the pre-M10 image leaves an inert extra table
-- (the `006-agent-config.sql` argument). No FK from agents.harness — the reference story
-- is the `harness_in_use` delete guard in the admin route.
CREATE TABLE IF NOT EXISTS harnesses (
  key text PRIMARY KEY,
  display_name text,
  image text NOT NULL,
  tag text,
  digest text,
  default_command text[] NOT NULL DEFAULT '{}',
  cpu text NOT NULL,
  memory text NOT NULL,
  volume_size text,
  enabled boolean NOT NULL DEFAULT true,
  profile_template jsonb CHECK (jsonb_typeof(profile_template) = 'object'),
  exposed_port integer CHECK (exposed_port > 0 AND exposed_port <= 65535),
  service_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
