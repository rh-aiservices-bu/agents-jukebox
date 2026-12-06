-- 029: acceptance order for the session outbox (#375; ADR-016 § 3-4).
--
-- `created_at` is the transaction START (`DEFAULT now()`), so a prompt whose
-- transaction began early can commit after one that began later. The channel
-- drains the outbox with a keyset cursor; a late-committing row whose
-- `created_at` sits behind the cursor then became visible only on a later
-- restart and could be delivered after a prompt the API accepted after it.
-- The invariant is acceptance order — the accepting transaction's commit
-- order; the API answers `202` only after that commit — so the ordering key
-- must be assigned at the acceptance point and serialise with the commit.
--
-- `accept_seq` is that key. It is taken from a per-agent counter row
-- (`session_outbox_acceptance`) with one statement inside the accepting
-- transaction (`enqueueOutbox`); the counter row's lock is held until that
-- transaction commits or rolls back. A later acceptance therefore cannot
-- take its number before the earlier one ends, so a committed row's number is
-- a complete prefix: every lower number is already committed or was rolled
-- back and will never appear. The drain's keyset walk cannot skip a row that
-- is still on its way — no per-page rescan is needed.
--
-- Backfill: existing rows get their historical drain order per agent,
-- `(created_at, id)`, and each agent's counter starts at its row count.
-- `created_at` is all a committed row still carries (PostgreSQL keeps no
-- commit id; `xmin` is the inserting transaction, not the commit), so the
-- order already delivered is preserved best-effort; the guarantee starts with
-- rows accepted after this migration. Additive and re-runnable: a re-run
-- leaves assigned sequences and counters untouched and only fills gaps.
CREATE TABLE IF NOT EXISTS session_outbox_acceptance (
  agent_id uuid PRIMARY KEY,
  next_seq bigint NOT NULL CHECK (next_seq >= 1),
  CONSTRAINT session_outbox_acceptance_agent_fk
    FOREIGN KEY (agent_id) REFERENCES agents (id) ON DELETE CASCADE
);

ALTER TABLE session_outbox ADD COLUMN IF NOT EXISTS accept_seq bigint;

INSERT INTO session_outbox_acceptance (agent_id, next_seq)
SELECT agent_id, count(*)
  FROM session_outbox
 GROUP BY agent_id
ON CONFLICT (agent_id) DO NOTHING;

WITH numbered AS (
  SELECT id, row_number() OVER (PARTITION BY agent_id ORDER BY created_at, id) AS seq
    FROM session_outbox
)
UPDATE session_outbox AS o
   SET accept_seq = n.seq
  FROM numbered AS n
 WHERE o.id = n.id
   AND o.accept_seq IS NULL;

ALTER TABLE session_outbox ALTER COLUMN accept_seq SET NOT NULL;

-- One acceptance number per agent; the unacked walk reads by it.
CREATE UNIQUE INDEX IF NOT EXISTS session_outbox_agent_accept_seq_key
  ON session_outbox (agent_id, accept_seq);
DROP INDEX IF EXISTS session_outbox_pending_idx;
CREATE INDEX IF NOT EXISTS session_outbox_pending_accept_seq_idx
  ON session_outbox (agent_id, accept_seq) WHERE delivered_at IS NULL;
