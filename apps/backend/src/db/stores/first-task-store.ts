// The user's first task (#369, M33 item 25.6; migration
// `031-first-tasks.sql`). Written at provisioning; delivered by the channel
// once the agent's skills are confirmed, exactly once: the delivery
// transaction locks the undelivered row, creates the session, appends the
// user `message` event, enqueues the `session_new` + `prompt` commands and
// flips `delivered_at` together. The text is conversation content: it is
// never logged, audited or copied into the agents row (invariant 9).
import { randomUUID } from 'node:crypto';

import type { SessionCommand, SessionEvent } from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../connection.js';
import { appendSessionEventTo } from './session-event-store.js';
import { enqueueOutbox } from './session-outbox-store.js';
import { createSession } from './session-store.js';

/** Store the task for a new agent. A resume of the same provisioning request
 *  carries the same text (the request hash covers it), so the second write is
 *  a no-op rather than a duplicate. */
export async function recordFirstTask(
  db: Queryable,
  agentId: string,
  text: string,
  createdBy: string,
): Promise<void> {
  await db.query(
    `INSERT INTO first_tasks (agent_id, text, created_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (agent_id) DO NOTHING`,
    [agentId, text, createdBy],
  );
}

export interface DeliverFirstTaskInput {
  /** Stored as the session title — the agent's name, never the task text. */
  title: string;
}

/** The committed delivery: the user event plus the two commands (replay
 *  order) a live executable channel must receive (#369 r7). */
export interface CommittedFirstTask {
  event: SessionEvent;
  commands: readonly { id: string; payload: SessionCommand }[];
}

/** Deliver the agent's undelivered first task, or undefined when there is
 *  none (no task, or already delivered). The caller publishes the returned
 *  event and lets the normal outbox flush send the two commands. */
export async function deliverFirstTask(
  db: TransactionalDb,
  agentId: string,
  input: DeliverFirstTaskInput,
): Promise<CommittedFirstTask | undefined> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      // The row lock serialises a reconnect racing the first confirmation:
      // the second transaction sees `delivered_at` set and writes nothing.
      const task = await client.query<{ text: string; created_by: string }>(
        `SELECT text, created_by FROM first_tasks
          WHERE agent_id = $1 AND delivered_at IS NULL
          FOR UPDATE`,
        [agentId],
      );
      const row = task.rows[0];
      if (row === undefined) {
        await client.query('COMMIT');
        return undefined;
      }
      const sessionId = randomUUID();
      const now = new Date();
      const draft = {
        sessionId,
        hostEventId: `console:${randomUUID()}`,
        type: 'message' as const,
        at: now.toISOString(),
        payload: {
          role: 'user' as const,
          text: row.text,
          final: true,
          author: { sub: row.created_by, name: row.created_by },
        },
      };
      await createSession(client, {
        id: sessionId,
        agentId,
        title: input.title,
        createdBy: row.created_by,
      });
      const appended = await appendSessionEventTo(client, draft, { requireActive: true });
      const sessionNew = await enqueueOutbox(client, {
        agentId,
        sessionId,
        kind: 'session_new',
        payload: { kind: 'session_new', sessionId },
        createdBy: row.created_by,
        createdAt: now,
      });
      const prompt = await enqueueOutbox(client, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: row.text },
        createdBy: row.created_by,
        // 1 ms later: the replay orders by created_at, and the host must see
        // `session_new` before the prompt that needs the loaded session.
        createdAt: new Date(now.getTime() + 1),
      });
      await client.query(
        `UPDATE first_tasks
            SET delivered_at = now(), session_id = $2
          WHERE agent_id = $1 AND delivered_at IS NULL`,
        [agentId, sessionId],
      );
      await client.query('COMMIT');
      return {
        event: { ...draft, seq: appended.seq } as SessionEvent,
        commands: [
          { id: sessionNew.id, payload: sessionNew.payload },
          { id: prompt.id, payload: prompt.payload },
        ],
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroy = true;
      }
      throw err;
    }
  } finally {
    client.release(destroy ? true : undefined);
  }
}
