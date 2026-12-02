-- 017: harness-catalog provenance (#194, M17). `updated_by` is the Keycloak
-- `sub` of the administrator who last created or edited the row — the
-- provenance `quotas` (009-quotas.sql:27) and `global_network_policy`
-- (010-global-network-policy.sql:16) already carry; the catalog was the last
-- admin singleton without one. Stamped from the session on
-- POST /api/admin/harnesses and PUT /api/admin/harnesses/:key; the admin
-- list exposes it as `updatedBy`, the any-session read omits it.
--
-- Deliberately NULL for boot-seeded rows (seedHarnessCatalog is a direct
-- INSERT, untouched): NULL reads as "never edited in the console", the
-- 009/010 sentinel shape. No DEFAULT, no NOT NULL, no backfill. A deleted
-- row has no column at all — its audit line (`harness.delete`) is the record.
--
-- Additive only: a rollback to the pre-#194 image leaves an inert nullable
-- column (the 006/009 argument). IF NOT EXISTS makes a hand re-run a no-op.
ALTER TABLE harnesses
  ADD COLUMN IF NOT EXISTS updated_by text;
