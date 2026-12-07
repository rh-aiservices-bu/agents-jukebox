import type { Queryable } from '../connection.js';

interface UserRow {
  sub: string;
  username: string;
  email: string | null;
  groups: string[];
  last_login_at: Date;
  created_at: Date;
}

export interface User {
  sub: string;
  username: string;
  email?: string;
  groups: string[];
  lastLoginAt: Date;
  createdAt: Date;
}

function toUser(row: UserRow): User {
  const user: User = {
    sub: row.sub,
    username: row.username,
    groups: row.groups,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
  };
  if (row.email !== null) {
    user.email = row.email;
  }
  return user;
}

export async function upsertUser(
  db: Queryable,
  u: { sub: string; username: string; email?: string; groups: string[] },
): Promise<User> {
  const result = await db.query<UserRow>(
    `INSERT INTO users (sub, username, email, groups)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (sub) DO UPDATE SET
       username = EXCLUDED.username,
       email = EXCLUDED.email,
       groups = EXCLUDED.groups,
       last_login_at = now()
     RETURNING *`,
    [u.sub, u.username, u.email ?? null, JSON.stringify(u.groups)],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('upsertUser: no row returned');
  }
  return toUser(row);
}

export async function getUser(db: Queryable, sub: string): Promise<User | undefined> {
  const result = await db.query<UserRow>('SELECT * FROM users WHERE sub = $1', [sub]);
  const row = result.rows[0];
  return row === undefined ? undefined : toUser(row);
}

export interface UserNameMatch {
  sub: string;
  username: string;
}

/** #135 — exact-match username lookup, at most TWO rows: 0 = no account,
 *  1 = a unique account, 2 = ambiguous (the route answers the same 404 for
 *  0 and 2). Case-sensitive `=` under the database collation; no prefix,
 *  no wildcard, no listing. Parameterized. */
export async function findUsersByUsername(
  db: Queryable,
  username: string,
): Promise<UserNameMatch[]> {
  const result = await db.query<UserNameMatch>(
    'SELECT sub, username FROM users WHERE username = $1 LIMIT 2',
    [username],
  );
  return result.rows;
}

/** #135 — one batch read of display names for subs the caller already sees
 *  (an owner field or a user share principal). Empty input short-circuits
 *  without a query. ONE round trip, never per sub. */
export async function usernamesForSubs(
  db: Queryable,
  subs: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(subs)];
  if (unique.length === 0) return new Map();
  const result = await db.query<UserNameMatch>(
    'SELECT sub, username FROM users WHERE sub = ANY($1::text[])',
    [unique],
  );
  return new Map(result.rows.map((row) => [row.sub, row.username]));
}

/** #135 — the agent routes' view of the users table (bound once in
 *  index.ts; absent in DB-free test apps = the pre-#135 degraded mode). */
export interface UserDirectory {
  findByUsername(username: string): Promise<UserNameMatch[]>;
  namesForSubs(subs: readonly string[]): Promise<Map<string, string>>;
}

export function bindUserDirectory(db: Queryable): UserDirectory {
  return {
    findByUsername: (username) => findUsersByUsername(db, username),
    namesForSubs: (subs) => usernamesForSubs(db, subs),
  };
}
