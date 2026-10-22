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
