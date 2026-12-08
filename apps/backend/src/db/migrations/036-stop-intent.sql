-- 036: a durable stop-intent marker (#462, M26 #374 r11; ADR-018 amendment).
--
-- The reconciler's stop dispatch is the one lifecycle step that destroys the
-- live session host with its sandbox. After the pre-dispatch re-check and
-- BEFORE `gateway.stopSandbox`, the claim writes an opaque token here under
-- the agents row lock. The message accept's locked projection reads a non-NULL
-- marker as `stopping`, so a prompt is never flushed into the socket being
-- retired; it stays in the outbox for the replacement host's hello (or the
-- aborted stop's ordered drain). `finishClaim` clears its own marker and
-- `claimDueAgents` clears a stale one left by a crashed holder, so the marker
-- is never read past the claim that wrote it.
--
-- Additive and re-runnable: nullable, and a pre-#462 image ignores it. A row
-- inserted without it reads NULL (no stop in flight, the safe direction).
ALTER TABLE agent_runtime
  ADD COLUMN IF NOT EXISTS stop_intent text;
