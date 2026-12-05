-- 022: harness interfaces and the session host's argv (#354, M23 23.4; ADR-016).
-- `interfaces` declares how a harness can be used (chat/terminal/web; web is
-- accepted but unused in M23); `session_command` is the argv the console puts in
-- JUKEBOX_SESSION_COMMAND; `session_resume` records that the host can reload a
-- harness session (S19: session/load resumes in the same pod and after Stop/Start).
-- Existing rows get terminal-only defaults; the boot seed's ocbox row declares
-- chat on a FRESH schema (ON CONFLICT DO NOTHING never rewrites an existing row —
-- an operator applies it with PUT /api/admin/harnesses/ocbox).
-- Additive only: a rollback leaves three inert columns. IF NOT EXISTS makes a
-- hand re-run a no-op.
ALTER TABLE harnesses
  ADD COLUMN IF NOT EXISTS interfaces text[] NOT NULL DEFAULT '{terminal}',
  ADD COLUMN IF NOT EXISTS session_command text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS session_resume boolean NOT NULL DEFAULT false;
