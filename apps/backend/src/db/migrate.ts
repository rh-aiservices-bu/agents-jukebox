import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { describeError } from './connection.js';

/** src/db/migrations under tsx/vitest, dist/db/migrations in the image (copied by the build script). */
export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
/** Session advisory-lock key serialising runners across replicas ('ajdb' as int4). */
export const MIGRATION_LOCK_KEY = 1634362466;
export const MIGRATION_FILE_PATTERN = /^(\d{3})-([a-z0-9][a-z0-9-]*)\.sql$/;

export interface MigrationFile {
  version: number;
  name: string;
  filename: string;
  path: string;
}

export interface RunMigrationsOptions {
  dir?: string;
  log?: (line: string) => void;
}

export interface MigrationResult {
  applied: string[]; // filenames applied by THIS runner, in order
}

export function listMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`migrations directory not found: ${dir}`);
    }
    throw err;
  }

  const files: MigrationFile[] = [];
  const seenVersions = new Map<number, string>();

  for (const filename of entries) {
    if (!filename.endsWith('.sql')) {
      continue;
    }
    const match = MIGRATION_FILE_PATTERN.exec(filename);
    if (!match) {
      throw new Error(`invalid migration filename: ${filename} (expected NNN-name.sql)`);
    }
    const version = Number(match[1]);
    const name = match[2] as string;
    const existing = seenVersions.get(version);
    if (existing !== undefined) {
      throw new Error(`duplicate migration version ${match[1]}: ${existing}, ${filename}`);
    }
    seenVersions.set(version, filename);
    files.push({ version, name, filename, path: join(dir, filename) });
  }

  files.sort((a, b) => a.version - b.version);
  return files;
}

export async function runMigrations(
  pool: Pick<Pool, 'connect'>,
  options?: RunMigrationsOptions,
): Promise<MigrationResult> {
  const dir = options?.dir ?? MIGRATIONS_DIR;
  const log = options?.log ?? console.log;

  const files = listMigrations(dir);

  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      const applied: string[] = [];

      const presentResult = await client.query(
        "SELECT to_regclass('schema_migrations') IS NOT NULL AS present",
      );
      const present = Boolean(presentResult.rows[0]?.present);

      const appliedVersions = new Set<number>();
      if (present) {
        const versionsResult = await client.query('SELECT version FROM schema_migrations');
        for (const row of versionsResult.rows as Array<{ version: number }>) {
          appliedVersions.add(row.version);
        }
      }

      for (const file of files) {
        if (appliedVersions.has(file.version)) {
          continue;
        }
        log(`[db] applying ${file.filename}`);
        try {
          await client.query('BEGIN');
          const sql = readFileSync(file.path, 'utf8');
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
            file.version,
            file.name,
          ]);
          await client.query('COMMIT');
          applied.push(file.filename);
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw new Error(`migration ${file.filename} failed: ${describeError(err)}`);
        }
      }

      log(`[db] migrations up to date (${applied.length} applied, ${files.length} known)`);
      return { applied };
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      } catch {
        destroy = true;
      }
    }
  } finally {
    client.release(destroy);
  }
}
