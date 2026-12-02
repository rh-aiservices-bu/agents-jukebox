-- 015: group shares carry the full Keycloak group path (#196, M16; ADR-011
-- amendment 2026-11-25). Under the old mapper (full.path=false) a stored
-- 'devs' could have meant any …/devs; the rewrite picks '/devs' — the
-- least-privilege reading. A share that really meant a nested group is not
-- recoverable from the old row and must be re-shared (documented in
-- docs/architecture/deployment.md § Full-path group claims cutover and
-- the ADR-011 amendment).
--
-- The CHECK is the Decision (2026-11-25) addition: an old console pod
-- (pre-#196 image, still in the RollingUpdate window) that writes a
-- short-name share now gets a 23514 -> 500 on that request (fail closed)
-- instead of storing a row that can never match. The new API validates the
-- shape before the write.
--
-- Forward-only. There is no down-migration, and the documented leaf-name
-- rollback UPDATE (substring(principal from 2)) FAILS against the CHECK
-- once this file ran: a full rollback drops the constraint first
-- (deployment.md § full-path cutover). Re-runnable: the deletes/update are
-- no-ops once every group row starts with '/', and the constraint is
-- guarded by pg_constraint.
--
-- users.groups is NOT rewritten: a display snapshot refreshed at the next
-- login, never an authorization input.

-- A stored '/' is not a Keycloak group path and can never match: drop it.
DELETE FROM agent_shares WHERE principal_type = 'group' AND principal = '/';

-- PK (agent_id, principal_type, principal) collision (004:30): both 'devs'
-- and '/devs' can exist for one agent, and the UPDATE below would then fail
-- on the duplicate key and CrashLoop the console (index.ts:80). Keep the
-- full-path row (same or narrower grant), drop the ambiguous short row.
DELETE FROM agent_shares s
 WHERE s.principal_type = 'group'
   AND s.principal NOT LIKE '/%'
   AND EXISTS (
     SELECT 1 FROM agent_shares f
      WHERE f.agent_id = s.agent_id
        AND f.principal_type = 'group'
        AND f.principal = '/' || s.principal
   );

UPDATE agent_shares
   SET principal = '/' || principal
 WHERE principal_type = 'group'
   AND principal NOT LIKE '/%';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'agent_shares_group_full_path_ck'
       AND conrelid = 'agent_shares'::regclass
  ) THEN
    ALTER TABLE agent_shares
      ADD CONSTRAINT agent_shares_group_full_path_ck
      CHECK (principal_type <> 'group' OR principal LIKE '/%');
  END IF;
END
$$;
