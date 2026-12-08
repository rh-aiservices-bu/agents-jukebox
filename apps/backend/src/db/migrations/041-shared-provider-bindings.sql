-- 041: a registration carries the offering's logical binding names (#454,
-- M35). Additive and re-runnable.
--
-- M25 resolved an offering's `bindingRef` by comparing it to
-- `shared_providers.provider_name`, so the logical binding had to equal the
-- gateway provider instance name; a rename could not be matched and two
-- logical names could not point at one instance. The registry is one row per
-- gateway instance (`provider_name` is its PK and the attachment key), so the
-- mapping is a relationship: `shared_provider_bindings` holds the logical
-- names, each pointing at one registry row. One instance may carry several
-- logical names; a name is globally unique.
--
-- Resolution order (documented in api.md/ADR-017): exact binding name first,
-- then `provider_name` as the fallback for rows registered before this
-- migration. No backfill: the console never invents a logical name.
--
-- Names only — a binding ref is a label, never a host, value or profile
-- detail (invariant 3, ADR-012). ON DELETE CASCADE: deleting a registration
-- removes its logical names with it.
CREATE TABLE IF NOT EXISTS shared_provider_bindings (
  binding_ref   text NOT NULL,
  provider_name text NOT NULL,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shared_provider_bindings_pkey PRIMARY KEY (binding_ref),
  CONSTRAINT shared_provider_bindings_provider_fk FOREIGN KEY (provider_name)
    REFERENCES shared_providers (provider_name) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS shared_provider_bindings_provider_idx
  ON shared_provider_bindings (provider_name);
