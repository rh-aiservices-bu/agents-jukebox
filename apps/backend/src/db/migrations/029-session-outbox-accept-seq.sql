-- 029: acceptance order for the session outbox (#375; ADR-016 § 3-4).
--
-- `created_at` is the transaction START (`DEFAULT now()`), so a prompt whose
-- transaction began early can commit after one that began later. The channel
-- drains the outbox with a keyset cursor; a row that became visible behind
-- the cursor was delivered only on a later restart, after a prompt the API
-- had accepted later. The invariant is acceptance order — the accepting
-- transaction's commit order; the API answers `202` only after that commit.
--
-- `accept_seq` is that key, ordered PER SESSION:
--   * every accepting transaction already holds the session's row lock — the
--     event append bumps `sessions.next_seq` with an `UPDATE`, the cancel path
--     takes `SELECT … FOR UPDATE`, the create path owns the new row — so the
--     outbox write re-locks the same row and adds no second lock;
--   * `sessions.outbox_seq` is the per-session acceptance counter. The write
--     bumps it in the same statement as the row insert and numbers the row
--     `GREATEST(outbox_seq + 1, <the accepting event's seq>)`: an event-backed
--     command (prompt, permission_decision) carries the `seq` its event got
--     under that same lock, while a command without an event (`session_new`,
--     `cancel`) takes the next number. Both are assigned under the session
--     row lock, so a later acceptance cannot take its number before the
--     earlier transaction ends: a committed row's number is a complete prefix
--     within its session and the drain's keyset walk cannot skip a row that
--     commits late.
--
-- The earlier per-agent counter (`session_outbox_acceptance`, never released)
-- is dropped: it was a SECOND lock taken after the session lock, so the
-- permission sweep — which holds one session while it appends to another —
-- and a message could wait on each other's locks. Nothing of it remains.
--
-- Backfill: existing rows keep their historical drain order within each
-- session, `(created_at, id)`, numbered 1..n, and the session's counter
-- starts at that n so later acceptances are numbered above every historical
-- row even when a session has more commands than events. `created_at` is all
-- a committed row still carries (PostgreSQL keeps no commit id; `xmin` is the
-- inserting transaction, not the commit), so the order already delivered is
-- preserved best-effort; the guarantee starts with rows accepted after this
-- migration. Additive and re-runnable: a re-run leaves assigned sequences and
-- counters untouched and only fills gaps.
DROP TABLE IF EXISTS session_outbox_acceptance;

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS outbox_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE session_outbox ADD COLUMN IF NOT EXISTS accept_seq bigint;

WITH numbered AS (
  SELECT id, row_number() OVER (PARTITION BY session_id ORDER BY created_at, id) AS seq
    FROM session_outbox
)
UPDATE session_outbox AS o
   SET accept_seq = n.seq
  FROM numbered AS n
 WHERE o.id = n.id
   AND o.accept_seq IS NULL;

ALTER TABLE session_outbox ALTER COLUMN accept_seq SET NOT NULL;

-- Continue each session's counter above its backfilled rows. A re-run is a
-- no-op: the numbers already exist and the counter is already at least their
-- maximum.
UPDATE sessions AS s
   SET outbox_seq = GREATEST(
         s.outbox_seq,
         (SELECT max(o.accept_seq) FROM session_outbox AS o WHERE o.session_id = s.id)
       )
 WHERE EXISTS (SELECT 1 FROM session_outbox AS o WHERE o.session_id = s.id);

CREATE UNIQUE INDEX IF NOT EXISTS session_outbox_session_accept_seq_key
  ON session_outbox (session_id, accept_seq);

DROP INDEX IF EXISTS session_outbox_pending_idx;

-- The drain first lists the sessions that still have commands pending, then
-- walks each session's undelivered keyset in acceptance order.
CREATE INDEX IF NOT EXISTS session_outbox_pending_agent_idx
  ON session_outbox (agent_id, session_id) WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS session_outbox_pending_session_accept_seq_idx
  ON session_outbox (session_id, accept_seq) WHERE delivered_at IS NULL;
