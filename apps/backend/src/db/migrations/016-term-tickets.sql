-- 016: `/term` upgrade tickets move from the per-pod in-memory map to this
-- table (#101, M16 W2; ADR-013 — PostgreSQL is the console's only shared
-- state). Only sha256(ticket) is stored, never the ticket (invariant 4), and
-- the upgrade consumes a row with ONE atomic `DELETE … RETURNING`, so a
-- ticket minted on any replica is consumable on any other and stays
-- single-use under concurrency.
--
-- NO foreign key on agent_id: an agent deleted inside the ≤30 s mint→upgrade
-- window must still answer 404 agent_not_found at the upgrade's fresh-row
-- re-check (overview.md § Console authentication). ON DELETE CASCADE would
-- turn that 404 into a 401; the row lives at most the TTL anyway.
--
-- Additive and re-runnable: a rollback to the pre-#101 image leaves an inert
-- table (nothing reads it), and IF NOT EXISTS makes a hand re-run a no-op.
-- The table is bounded by the purge of expired rows on every mint (plus the
-- fire-and-forget login sweep), not by an entry cap: the 30 s TTL alone
-- bounds nothing, an 8 h session minting 30/min would grow it without a login.
CREATE TABLE IF NOT EXISTS term_tickets (
  ticket_hash text PRIMARY KEY,
  agent_id    text NOT NULL,
  principal   jsonb NOT NULL,
  expires_at  timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS term_tickets_expires_at_idx
  ON term_tickets (expires_at);
