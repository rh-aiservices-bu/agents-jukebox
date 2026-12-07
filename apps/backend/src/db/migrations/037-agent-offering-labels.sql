-- 037: the offering's display name and role recorded on the agent (#380, M27
-- item 27.3). Additive and re-runnable: both columns are IF NOT EXISTS and the
-- one CHECK is guarded by the 015 do-block pattern, so a hand re-run is a
-- no-op and a rollback to a pre-#380 image leaves two inert nullable columns
-- (nothing on the old image reads them).
--
-- The labels are display metadata only, never a credential, token or provider
-- value (invariant 3). They let the Agents home card say what an agent is for
-- without a live Record Store call: the values were recorded from the offering
-- document at provisioning.
--
-- Existing offering rows legitimately carry neither label (no backfill):
-- migration 025's seven-column CHECK is deliberately untouched — extending it
-- would reject every pre-037 offering row. This separate pair check rejects
-- half-filled labels and labels on a manual agent, while a full 025-shaped
-- pre-037 row (labels NULL) still passes. It deliberately does not require
-- labels on every offering row; `releaseFor` always writes them and the
-- provisioning test covers it.
ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS offering_name text,
  ADD COLUMN IF NOT EXISTS offering_role text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'agents_offering_labels_ck'
       AND conrelid = 'agents'::regclass
  ) THEN
    ALTER TABLE agents
      ADD CONSTRAINT agents_offering_labels_ck
      CHECK (
        (offering_name IS NULL AND offering_role IS NULL)
        OR (
          offering_id IS NOT NULL
          AND offering_name IS NOT NULL
          AND offering_role IS NOT NULL
        )
      );
  END IF;
END
$$;
