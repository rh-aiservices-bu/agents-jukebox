import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { describe } from 'vitest';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;
/** Integration suites: run against a real PostgreSQL when TEST_DATABASE_URL is set, skip (not fail) otherwise. */
export const describeWithDatabase: ReturnType<typeof describe.skipIf> = describe.skipIf(
  TEST_DATABASE_URL === undefined,
);

export interface TestSchema {
  schema: string;
  createPool(max?: number): Pool;
  drop(): Promise<void>;
}

export async function createTestSchema(): Promise<TestSchema> {
  if (TEST_DATABASE_URL === undefined) {
    throw new Error('createTestSchema requires TEST_DATABASE_URL to be set');
  }

  const admin = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  const schema = `t_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE SCHEMA "${schema}"`);

  const pools: Pool[] = [];

  return {
    schema,
    createPool(max = 4): Pool {
      const pool = new Pool({
        connectionString: TEST_DATABASE_URL,
        max,
        options: `-c search_path=${schema}`,
      });
      pools.push(pool);
      return pool;
    },
    async drop(): Promise<void> {
      try {
        await Promise.all(pools.map((pool) => pool.end()));
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        // The admin pool owns the CREATE/DROP connection; it must be closed
        // even when a workload pool or the DROP throws.
        await admin.end();
      }
    },
  };
}
