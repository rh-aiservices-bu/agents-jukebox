-- 024: the session presence tier (#361, M24 24.3; ADR-016 § 10). A third
-- `agent_status` tier written from the session host's `status` events while
-- its channel is connected; it outranks the OSC "reported" tier and the
-- screen-manifest tier (read-time precedence in agents/presence/resolve.ts).
--
-- Two columns only: the state word and the one derived kind. Never a message,
-- a tool detail or a session id (invariant 9). The tier's lifetime is the
-- channel's: the channel writer clears it on close and the console clears all
-- rows before `listen`, so no age guard is needed here.
--
-- Additive and re-runnable: a rollback to the pre-#361 image leaves two inert
-- columns (nothing reads them), and IF NOT EXISTS makes a hand re-run a no-op.
ALTER TABLE agent_status
  ADD COLUMN IF NOT EXISTS session_state text
    CHECK (session_state IN ('idle', 'working', 'blocked', 'error')),
  ADD COLUMN IF NOT EXISTS session_kind text
    CHECK (session_kind IS NULL OR session_kind = 'permission');
