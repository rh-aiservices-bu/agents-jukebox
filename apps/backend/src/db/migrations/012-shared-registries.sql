-- 012: shared provider and shared volume registries (#92, 10.3; ADR-010 +
-- ADR-012 amendments 2026-11-06). Two registries an administrator curates,
-- plus the per-agent attachment table that makes an attached shared
-- provider a launch-composition input (exactly like a relayed credential
-- reference).
--
-- Registry keys (spec D1): `shared_volumes.pvc_name` is the registry
-- primary key AND the handle everywhere — the create body's
-- `sharedVolumeName`, `agents.shared_volume_name`, and the mount-path
-- suffix `/sandbox/shared/<pvc_name>` (ADR-010's `<name>`), so the API
-- validates it against `NAME_PATTERN`/`NAME_MAX_LENGTH` (a mount-name
-- component; only characters outside [a-z0-9._-] (and leading/trailing
-- punctuation) are rejected — dots ARE legal, the route tests pin it).
-- `shared_providers.provider_name` is likewise the key (a gateway provider
-- INSTANCE name — e.g. `github`, created from the `github-https` profile;
-- the instance's `type` names the profile); `display_name` is presentation
-- only (unique per registry).
--
-- `harness` has NO FK to `harnesses`: a `DELETE /api/admin/harnesses/:key`
-- must never orphan or block registry rows — the key set (NULL = any
-- harness, or one of the five) is validated against `HARNESS_NAMES` at the
-- API, the 008 convention.
--
-- `agent_shared_providers.provider_name` is `ON DELETE RESTRICT`: that FK
-- is what makes the guarded delete's `409 shared_provider_in_use` honest
-- (no attach can slip between the count and the delete — one statement
-- decides both). The volume side has no FK (`agents.shared_volume_name`
-- predates the registry): its in-use check is an explicit EXISTS over
-- `agents.shared_volume_name` in the guarded delete.
--
-- Additive only: a helm rollback to the pre-M10 image leaves inert extra
-- tables (the `006-agent-config.sql` argument). Hosts and env-var NAMES
-- only — never a credential value (invariant 3; ADR-012: a shared provider
-- is metadata over a gateway provider that already exists).
CREATE TABLE IF NOT EXISTS shared_providers (
  provider_name text NOT NULL,
  display_name  text NOT NULL,
  harness       text,
  hosts         text[] NOT NULL CHECK (cardinality(hosts) > 0),
  env_var       text NOT NULL,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shared_providers_pkey PRIMARY KEY (provider_name),
  CONSTRAINT shared_providers_display_name_unique UNIQUE (display_name)
);

CREATE TABLE IF NOT EXISTS shared_volumes (
  pvc_name     text NOT NULL,
  display_name text NOT NULL,
  description  text NOT NULL DEFAULT '',
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shared_volumes_pkey PRIMARY KEY (pvc_name),
  CONSTRAINT shared_volumes_display_name_unique UNIQUE (display_name)
);

CREATE TABLE IF NOT EXISTS agent_shared_providers (
  agent_id      uuid NOT NULL,
  provider_name text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_shared_providers_pkey PRIMARY KEY (agent_id, provider_name),
  CONSTRAINT agent_shared_providers_agent_fk FOREIGN KEY (agent_id)
    REFERENCES agents (id) ON DELETE CASCADE,
  CONSTRAINT agent_shared_providers_provider_fk FOREIGN KEY (provider_name)
    REFERENCES shared_providers (provider_name) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS agent_shared_providers_provider_idx
  ON agent_shared_providers (provider_name);
