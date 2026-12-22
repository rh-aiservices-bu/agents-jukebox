// #638 (M43) — the bound `github_agent_provider` store (migration 050): one
// row per agent ties generation to the sentinel's sha256, so a start reuses
// the slot and a recreate rotates it. The VALUE is never stored or logged.
import { createHash } from 'node:crypto';

import type { Queryable } from '../db/connection.js';
import type { GithubProviderStore } from './channel-credential.js';
import { AGENT_ID_PATTERN } from '@agents-jukebox/shared';

export function bindGithubProviderStore(db: Queryable): GithubProviderStore {
  return {
    async get(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const result = await db.query<{ generation: number }>(
        'SELECT generation FROM github_agent_provider WHERE agent_id = $1',
        [agentId],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : { generation: Number(row.generation) };
    },
    async upsert(input) {
      if (!AGENT_ID_PATTERN.test(input.agentId)) {
        throw new Error('invalid agent id');
      }
      if (!/^[0-9a-f]{64}$/.test(input.sentinelSha256)) {
        throw new Error('invalid sentinel hash');
      }
      await db.query(
        `INSERT INTO github_agent_provider (agent_id, sentinel_sha256, generation)
         VALUES ($1, $2, $3)
         ON CONFLICT (agent_id) DO UPDATE
           SET sentinel_sha256 = EXCLUDED.sentinel_sha256,
               generation = EXCLUDED.generation,
               updated_at = now()`,
        [input.agentId, input.sentinelSha256, input.generation],
      );
    },
  };
}
