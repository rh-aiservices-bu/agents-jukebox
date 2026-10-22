import type { Queryable } from '../connection.js';

export async function saveOAuthState(
  db: Queryable,
  params: { state: string; codeVerifier: string; nonce: string; ttlSeconds: number },
): Promise<void> {
  await db.query(
    `INSERT INTO oauth_states (state, code_verifier, nonce, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
    [params.state, params.codeVerifier, params.nonce, params.ttlSeconds],
  );
}

export async function consumeOAuthState(
  db: Queryable,
  state: string,
): Promise<{ codeVerifier: string; nonce: string; live: boolean } | undefined> {
  const result = await db.query<{ code_verifier: string; nonce: string; live: boolean }>(
    'DELETE FROM oauth_states WHERE state = $1 RETURNING code_verifier, nonce, expires_at > now() AS live',
    [state],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return undefined;
  }
  return { codeVerifier: row.code_verifier, nonce: row.nonce, live: row.live };
}

export async function deleteExpiredOAuthStates(db: Queryable): Promise<number> {
  const result = await db.query('DELETE FROM oauth_states WHERE expires_at <= now()');
  return result.rowCount ?? 0;
}
