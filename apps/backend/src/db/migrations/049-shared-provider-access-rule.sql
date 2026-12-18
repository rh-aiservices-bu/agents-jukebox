-- 049: shared-provider ACL (#608). Additive and re-runnable.
--
-- `access_rule` is a JSONB discriminated union:
--   {"kind":"everyone"}  — default, open to every portal user.
--   {"kind":"restricted","users":[...],"groups":[...]} — named subs + full
--     Keycloak group paths (exact full-path compare, same as agent_shares).
-- Existing rows migrate to `everyone` via the DEFAULT; a GitHub App
-- registration's default-restricted is applied in the route when the live
-- profile is `github-https`, not here — no backfill beyond the default.
--
-- Rollback-safe (inert extra column) and idempotent (`IF NOT EXISTS` +
-- duplicate_object guard for the CHECK).

ALTER TABLE shared_providers
  ADD COLUMN IF NOT EXISTS access_rule jsonb NOT NULL DEFAULT '{"kind":"everyone"}'::jsonb;

DO $$
BEGIN
  ALTER TABLE shared_providers
    ADD CONSTRAINT shared_providers_access_rule_check
    CHECK (
      (access_rule->>'kind') IN ('everyone', 'restricted')
      AND (
        (access_rule->>'kind') = 'everyone'
        OR (
          (access_rule->>'kind') = 'restricted'
          AND jsonb_typeof(access_rule->'users') = 'array'
          AND jsonb_typeof(access_rule->'groups') = 'array'
          AND (
            jsonb_array_length(access_rule->'users') > 0
            OR jsonb_array_length(access_rule->'groups') > 0
          )
        )
      )
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
