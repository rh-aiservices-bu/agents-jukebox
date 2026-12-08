-- 038: the per-harness memory directory (#381, M27 item 27.4). Additive and
-- re-runnable: the column is IF NOT EXISTS and the CHECK is guarded by the
-- 015 do-block pattern, so a hand re-run is a no-op and a rollback to a
-- pre-#381 image leaves one inert nullable column (nothing on the old image
-- reads it).
--
-- The value is a home-relative directory name (`[A-Za-z0-9._-]` segments); it
-- never carries a path outside the agent home and is not a secret. NULL = the
-- harness has no versioned memory repository (the five non-Hermes rows keep
-- NULL; only hmbox ships one today, decision 2026-12-03).
ALTER TABLE harnesses ADD COLUMN IF NOT EXISTS memory_dir text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'harnesses_memory_dir_ck'
       AND conrelid = 'harnesses'::regclass
  ) THEN
    ALTER TABLE harnesses
      ADD CONSTRAINT harnesses_memory_dir_ck
      CHECK (
        memory_dir IS NULL
        OR memory_dir ~ '^[a-zA-Z0-9._-]+(/[a-zA-Z0-9._-]+)*$'
      );
  END IF;
END
$$;

-- The compiled default (config.ts DEFAULT_HARNESS_CATALOG.hmbox.memoryDir) is
-- the seed for a fresh install; this line converges a pre-038 row. The boot
-- seed is insert-only, so an existing hmbox row would otherwise stay NULL.
UPDATE harnesses SET memory_dir = '.hermes' WHERE key = 'hmbox' AND memory_dir IS NULL;
