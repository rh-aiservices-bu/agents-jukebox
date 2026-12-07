// #135 — the agent routes' users-table seam, DB-free: exact username
// matches (0/1/2 rows) and the one-batch display-name read. The recorded
// call arrays are the assertions for exact-match semantics and for "only
// principals already in the response are expanded".
import type { UserDirectory, UserNameMatch } from '../../db/index.js';

export interface FakeUserDirectory extends UserDirectory {
  readonly byUsernameCalls: string[];
  readonly namesCalls: string[][];
  readonly failNames: { value: boolean };
}

export function createFakeUserDirectory(
  seed: readonly { sub: string; username: string }[] = [],
): FakeUserDirectory {
  const byUsernameCalls: string[] = [];
  const namesCalls: string[][] = [];
  const failNames = { value: false };
  return {
    byUsernameCalls,
    namesCalls,
    failNames,
    async findByUsername(username: string): Promise<UserNameMatch[]> {
      byUsernameCalls.push(username);
      // Exact, case-sensitive: the fake mirrors the SQL `=` predicate.
      return seed.filter((u) => u.username === username).slice(0, 2);
    },
    async namesForSubs(subs: readonly string[]): Promise<Map<string, string>> {
      namesCalls.push([...subs]);
      if (failNames.value) throw new Error('users read failed');
      const names = new Map<string, string>();
      for (const sub of subs) {
        const row = seed.find((u) => u.sub === sub);
        if (row !== undefined) names.set(row.sub, row.username);
      }
      return names;
    },
  };
}
