-- 001: migration bookkeeping. Every later migration is recorded here by the
-- runner (src/db/migrate.ts) inside the same transaction as its own SQL.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version integer PRIMARY KEY,
  name text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
