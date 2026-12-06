-- 025: the offering release an agent was created from (#366, M25 item 25.3;
-- ADR-017 records the amendment). Additive and re-runnable: every column is
-- IF NOT EXISTS and the one CHECK is guarded by the 015 do-block pattern, so a
-- hand re-run is a no-op and a rollback to a pre-#366 image leaves seven inert
-- nullable columns (nothing on the old image reads them).
--
-- All seven are null for an agent created the old way: its image and resources
-- still come from the harness catalog exactly as before. A row created from an
-- offering records the identity, the verified/unverified source, the exact
-- image pin, the resources and interface, the declared policy baseline and the
-- skill revisions (never a credential, token or provider value — invariant 3).
--
-- The spec's "all null or the first five set" CHECK is tightened to all seven:
-- a recorded release without its checked baseline or its skill revisions is
-- exactly the half-filled row the guard exists for, and the writer always sets
-- both. A half-filled row is refused at INSERT, never silently composed.
--
-- Round 5 (#366): the three object columns must be JSON OBJECTS (and the skill
-- revisions a JSON ARRAY). `jsonb 'null'` is not SQL NULL, so the presence
-- half alone let a hand-edited `'null'::jsonb`/`'[]'::jsonb` value through;
-- the read then had to represent it. A JSON null/non-object in any offering
-- column is now refused by the database, and the store read passes a
-- constraint-bypassed value through without an untyped throw (the creation
-- composer's validators refuse it with the typed offering_unsupported).
ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS offering_id text,
  ADD COLUMN IF NOT EXISTS offering_version text,
  ADD COLUMN IF NOT EXISTS offering_source jsonb,
  ADD COLUMN IF NOT EXISTS image_pin text,
  ADD COLUMN IF NOT EXISTS runtime_resources jsonb,
  ADD COLUMN IF NOT EXISTS policy_baseline jsonb,
  ADD COLUMN IF NOT EXISTS skill_revisions jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'agents_offering_complete_ck'
       AND conrelid = 'agents'::regclass
  ) THEN
    ALTER TABLE agents
      ADD CONSTRAINT agents_offering_complete_ck
      CHECK (
        (
          offering_id IS NULL
          AND offering_version IS NULL
          AND offering_source IS NULL
          AND image_pin IS NULL
          AND runtime_resources IS NULL
          AND policy_baseline IS NULL
          AND skill_revisions IS NULL
        )
        OR (
          offering_id IS NOT NULL
          AND offering_version IS NOT NULL
          AND offering_source IS NOT NULL
          AND image_pin IS NOT NULL
          AND runtime_resources IS NOT NULL
          AND policy_baseline IS NOT NULL
          AND skill_revisions IS NOT NULL
          AND jsonb_typeof(offering_source) = 'object'
          AND jsonb_typeof(runtime_resources) = 'object'
          AND jsonb_typeof(policy_baseline) = 'object'
          AND jsonb_typeof(skill_revisions) = 'array'
        )
      );
  END IF;
END
$$;
