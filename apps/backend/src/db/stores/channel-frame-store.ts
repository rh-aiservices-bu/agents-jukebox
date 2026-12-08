// Cross-pod channel frame relay (#271, M28 28.2; migration `042`). A frame
// addressed to an agent whose session channel is on another pod is written
// here in order and announced on `jukebox_channel`; the holding pod drains
// it. Frames are conversation-adjacent content: never logged (invariant 9).
import type { SessionFrame } from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

export interface ChannelFrameRow {
  id: string;
  agentId: string;
  /** The frame body; the caller sends it verbatim. */
  frame: SessionFrame;
}

const FRAME_PAGE_MAX = 100;

/** Appends one frame and returns its id (the delivery order). */
export async function enqueueChannelFrame(
  db: Queryable,
  input: { agentId: string; frame: SessionFrame },
): Promise<string> {
  const result = await db.query<{ id: string }>(
    'INSERT INTO channel_frames (agent_id, frame) VALUES ($1, $2) RETURNING id::text AS id',
    [input.agentId, JSON.stringify(input.frame)],
  );
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error('channel frame insert returned no row');
  return id;
}

/** The agent's pending frames in delivery order. */
export async function listChannelFrames(
  db: Queryable,
  agentId: string,
  limit = FRAME_PAGE_MAX,
): Promise<ChannelFrameRow[]> {
  const result = await db.query<{ id: string; agent_id: string; frame: SessionFrame }>(
    `SELECT id::text AS id, agent_id, frame FROM channel_frames
      WHERE agent_id = $1
      ORDER BY id
      LIMIT $2`,
    [agentId, limit],
  );
  return result.rows.map((row) => ({ id: row.id, agentId: row.agent_id, frame: row.frame }));
}

/** Deletes exactly the ids sent (a frame queued while the batch was in
 *  flight keeps its own row and is drained by the next pass). */
export async function deleteChannelFrames(db: Queryable, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('DELETE FROM channel_frames WHERE id = ANY($1::bigint[])', [ids]);
}

/** Agent ids with a pending frame — the polling safety net's work list. */
export async function listChannelFrameAgents(db: Queryable): Promise<string[]> {
  const result = await db.query<{ agent_id: string }>(
    'SELECT DISTINCT agent_id FROM channel_frames',
  );
  return result.rows.map((row) => row.agent_id);
}

/** Deletes frames older than the TTL — a frame addressed to an agent that
 *  has no channel (a permission answer for a request the sweeper already
 *  expired, say) must not sit forever. The poll runs it; a frame younger
 *  than the TTL is still deliverable on the next hello. */
export async function purgeChannelFrames(db: Queryable, olderThanMs: number): Promise<number> {
  const result = await db.query(
    `DELETE FROM channel_frames WHERE created_at < now() - ($1::bigint * interval '1 millisecond')`,
    [olderThanMs],
  );
  return result.rowCount ?? 0;
}
