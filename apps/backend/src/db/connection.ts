import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { positiveIntEnv } from '../config.js';

/** What a store or the runner needs to issue a query — a Pool or a checked-out PoolClient. */
export type Queryable = Pick<Pool, 'query'>;

/** What a store function needs to run its own transaction (#139): a real
 * `Pool` so it can `connect()` a dedicated client for BEGIN/COMMIT/ROLLBACK,
 * never a single already-checked-out `PoolClient` (which has no `connect`). */
export type TransactionalDb = Queryable & Pick<Pool, 'connect'>;

export interface DatabaseConfig {
  connectionString: string; // full URL incl. password — NEVER logged
  target: string; // `host:port/database`, credential-free, safe to log
  poolMax: number; // DATABASE_POOL_MAX, default 10
  connectTimeoutMs: number; // DATABASE_CONNECT_TIMEOUT_MS, default 10000
  // #181 — statement_timeout/idle_in_transaction_session_timeout ride the
  // startup packet as server GUCs; query_timeout is a client-side read
  // timer. All three env-tunable, fail-loud on a non-positive integer.
  statementTimeoutMs: number; // DATABASE_STATEMENT_TIMEOUT_MS, default 10000
  idleInTxTimeoutMs: number; // DATABASE_IDLE_TX_TIMEOUT_MS, default 5000
  queryTimeoutMs: number; // DATABASE_QUERY_TIMEOUT_MS, default 30000
}

/** Copy of the config.ts `readPemFile` shape, generalized to any secret file:
 * the content is trimmed and returned; the PATH may appear in error
 * messages, the CONTENT never does. Callers check presence before calling. */
export function readSecretFile(env: Record<string, string | undefined>, name: string): string {
  // Callers only invoke this once they have confirmed the env var is set
  // (non-empty after trim), so `path` here is always defined.
  const path = env[name] as string;
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`${name} file ${path} is not readable: ${(err as Error).message}`);
  }
  if (content.trim().length === 0) {
    throw new Error(`${name} file ${path} is empty`);
  }
  return content.trim();
}

export function describeTarget(url: URL): string {
  const port = url.port || '5432';
  return `${url.hostname}:${port}${url.pathname}`;
}

export function describeError(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown };
  const code = typeof e?.code === 'string' ? e.code : '';
  const message = typeof e?.message === 'string' ? e.message : '';
  const parts = [code, message].filter((p) => p.length > 0);
  if (parts.length === 0) {
    return String(err);
  }
  return parts.join(': ');
}

export function loadDatabaseConfig(env: Record<string, string | undefined>): DatabaseConfig {
  const urlEnv = env.DATABASE_URL?.trim();
  const urlPathEnv = env.DATABASE_URL_PATH?.trim();
  const hasUrl = urlEnv !== undefined && urlEnv.length > 0;
  const hasUrlPath = urlPathEnv !== undefined && urlPathEnv.length > 0;

  if (hasUrl && hasUrlPath) {
    throw new Error('set DATABASE_URL or DATABASE_URL_PATH, not both');
  }
  if (!hasUrl && !hasUrlPath) {
    throw new Error(
      'required environment variable DATABASE_URL (or DATABASE_URL_PATH) is missing or empty',
    );
  }

  let raw: string;
  let source: string;
  if (hasUrl) {
    raw = urlEnv as string;
    source = 'DATABASE_URL';
  } else {
    raw = readSecretFile(env, 'DATABASE_URL_PATH');
    source = 'DATABASE_URL_PATH content';
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${source} is not a valid URL`);
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${source} must use the postgres:// or postgresql:// scheme`);
  }

  if (env.DATABASE_PASSWORD_PATH?.trim()) {
    const password = readSecretFile(env, 'DATABASE_PASSWORD_PATH');
    url.password = encodeURIComponent(password);
  }

  const poolMax = positiveIntEnv(env, 'DATABASE_POOL_MAX', 10);
  const connectTimeoutMs = positiveIntEnv(env, 'DATABASE_CONNECT_TIMEOUT_MS', 10_000);
  // #181 — the three pool timeouts (the same positive-integer fail-loud
  // loader as poolMax/connectTimeoutMs above).
  const statementTimeoutMs = positiveIntEnv(env, 'DATABASE_STATEMENT_TIMEOUT_MS', 10_000);
  const idleInTxTimeoutMs = positiveIntEnv(env, 'DATABASE_IDLE_TX_TIMEOUT_MS', 5_000);
  const queryTimeoutMs = positiveIntEnv(env, 'DATABASE_QUERY_TIMEOUT_MS', 30_000);

  return {
    connectionString: url.toString(),
    target: describeTarget(url),
    poolMax,
    connectTimeoutMs,
    statementTimeoutMs,
    idleInTxTimeoutMs,
    queryTimeoutMs,
  };
}

export function createPool(config: DatabaseConfig): Pool {
  const pool = new Pool({
    connectionString: config.connectionString,
    max: config.poolMax,
    connectionTimeoutMillis: config.connectTimeoutMs,
    // #181 — statement_timeout/idle_in_transaction_session_timeout ride the
    // startup packet as server GUCs (connection-parameters.js:121-124 via
    // client.js:557-566; pg-pool forwards the options to each Client,
    // pg-pool index.js:240-242). statement_timeout runs from statement start
    // INCLUDING lock acquisition, so it also bounds the per-user create
    // lock's FOR NO KEY UPDATE wait (db/stores/agent-store.ts:209-213).
    // query_timeout is a client-side read timer (client.js:702-731) — the
    // backend never pipelines queries, so the pipelined-destroy branch
    // (:719-726) is unreachable.
    statement_timeout: config.statementTimeoutMs,
    idle_in_transaction_session_timeout: config.idleInTxTimeoutMs,
    query_timeout: config.queryTimeoutMs,
  });
  // An unhandled idle-client 'error' event would otherwise crash the process.
  pool.on('error', (err) => {
    console.error(`ERR: database pool error: ${describeError(err)}`);
  });
  return pool;
}

/** Pool for `runMigrations` only (#181 round-1 review): the workload pool's
 * startup `statement_timeout` would also bound the migration runner —
 * `SELECT pg_advisory_lock` (migrate.ts:77) is a blocking statement whose
 * wait must survive a >10 s holder (concurrent replicas), and a migration
 * body (migrate.ts:102) may legitimately exceed the workload knob (a table
 * rewrite / CREATE INDEX on a grown DB). It exempts the session via the
 * startup `options` GUC (pg 8.23.1 forwards it on the startup packet,
 * client.js:567-568) and omits the client-side `query_timeout` read timer,
 * which would otherwise abort a long migration body too.
 * `idle_in_transaction_session_timeout` stays: inert in the tight
 * BEGIN/…/COMMIT apply loop. Callers own the pool's lifetime (runMigrations
 * releases only its client; index.ts keeps the pool for the process). */
export function createMigrationPool(config: DatabaseConfig): Pool {
  const pool = new Pool({
    connectionString: config.connectionString,
    max: config.poolMax,
    connectionTimeoutMillis: config.connectTimeoutMs,
    options: '-c statement_timeout=0',
    idle_in_transaction_session_timeout: config.idleInTxTimeoutMs,
  });
  pool.on('error', (err) => {
    console.error(`ERR: database migration pool error: ${describeError(err)}`);
  });
  return pool;
}

export async function verifyConnection(pool: Queryable, target: string): Promise<void> {
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    throw new Error(`database unreachable at ${target}: ${describeError(err)}`);
  }
}
