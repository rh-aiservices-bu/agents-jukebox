import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { DATABASE_POOL_MAX_DEFAULT, positiveIntEnv } from '../config.js';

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
  // #372 — these values are authoritative: `loadDatabaseConfig` drops a
  // URL's `statement_timeout`/`query_timeout` parameters so pg cannot
  // override them (the reconciler lease is priced from this config).
  statementTimeoutMs: number; // DATABASE_STATEMENT_TIMEOUT_MS, default 10000
  idleInTxTimeoutMs: number; // DATABASE_IDLE_TX_TIMEOUT_MS, default 5000
  queryTimeoutMs: number; // DATABASE_QUERY_TIMEOUT_MS, default 30000
}

/** Shared secret-file reader: the content is trimmed and returned; the PATH
 * may appear in error messages, the CONTENT never does. Extracted so the
 * env-named `readSecretFile` and the gateway's PATH-only client-secret
 * supplier share one implementation. */
export function readSecretFileAt(path: string, name: string): string {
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

export function readSecretFile(env: Record<string, string | undefined>, name: string): string {
  // Callers only invoke this once they have confirmed the env var is set
  // (non-empty after trim), so the value here is always a path.
  return readSecretFileAt(env[name] as string, name);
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

  // #372 — pg parses URI query parameters OVER the explicit Pool options
  // (pg-connection-string index.js:39-42 → pg connection-parameters.js:57-61),
  // so a URL could silently replace the statement/query deadlines the
  // reconciler's lease is priced from. The env settings are authoritative:
  // drop these two parameters before the URL reaches pg. Everything else
  // (sslmode, host, …) is preserved; a URL `options=-c …` cannot override
  // the explicit startup GUCs, which Postgres applies after the command-line
  // options (postinit.c process_startup_options).
  url.searchParams.delete('statement_timeout');
  url.searchParams.delete('query_timeout');

  const poolMax = positiveIntEnv(env, 'DATABASE_POOL_MAX', DATABASE_POOL_MAX_DEFAULT);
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

/** #182 — the ready-check timeout marker, so the race's loser (a slow
 * query) and the timer are distinguishable without string matching. */
export class DbReadyTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`SELECT 1 timed out after ${timeoutMs}ms`);
    this.name = 'DbReadyTimeoutError';
  }
}

// The project's ES2022 lib has no es2024.promise typings for
// Promise.withResolvers (see kube/request.ts; this copy is a deliberate
// DB-boundary exception — a readiness race, not a Kubernetes request) — a
// typed local equivalent keeps the race's two participants (the SELECT and its
// self-bound timer) linear.
function withResolvers<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** #182 — the /api/ready DB leg: race one SELECT 1 against a self-bound
 * timer. Unlike verifyConnection (boot-only, connectionTimeoutMillis-
 * bounded, boot-specific message) this runs every probe tick and must
 * always settle within timeoutMs. Rejections carry the describeError
 * detail (secret-free, never the connection string) for the SERVER log:
 * the route answers the unauthenticated caller with a constant body and
 * logs this message (app.ts; r1 boundary finding — driver text like an
 * ECONNREFUSED address or a 28P01 role name never reaches the wire). */
export async function checkDbReady(pool: Queryable, timeoutMs: number): Promise<void> {
  try {
    // Inside the try: a synchronous throw (a Queryable whose query throws —
    // e.g. a pool ended by the #180 shutdown path) must exit through the
    // same wrapper as a rejection, never as raw driver text.
    const query = pool.query('SELECT 1');
    query.catch(() => {}); // mark handled — if the timer wins, the late query rejection must not surface as an unhandledRejection
    const { promise: timedOut, reject } = withResolvers<never>();
    const timer = setTimeout(() => reject(new DbReadyTimeoutError(timeoutMs)), timeoutMs);
    try {
      await Promise.race([query, timedOut]);
    } finally {
      clearTimeout(timer); // never hold the event loop past the verdict
    }
  } catch (err) {
    if (err instanceof DbReadyTimeoutError) {
      throw new Error(`database not ready: ${err.message}`);
    }
    // describeError's built-in String() fallback keeps the message defined
    // even for a non-Error throw (and reads code/message off plain objects)
    // — the route's log line needs a string; the 503 body is constant.
    throw new Error(`database not ready: ${describeError(err)}`);
  }
}
