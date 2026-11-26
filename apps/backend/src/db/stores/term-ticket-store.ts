import type { TermPrincipal } from '../../auth/tickets.js';
import type { Queryable } from '../connection.js';

export async function insertTermTicket(
  db: Queryable,
  params: { ticketHash: string; agentId: string; principal: TermPrincipal; ttlSeconds: number },
): Promise<Date> {
  const result = await db.query<{ expires_at: Date }>(
    `INSERT INTO term_tickets (ticket_hash, agent_id, principal, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))
     RETURNING expires_at`,
    [params.ticketHash, params.agentId, JSON.stringify(params.principal), params.ttlSeconds],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('insertTermTicket: no row returned');
  }
  return row.expires_at;
}

export async function consumeTermTicket(
  db: Queryable,
  ticketHash: string,
): Promise<{ agentId: string; principal: TermPrincipal; expiresAt: Date } | undefined> {
  const result = await db.query<{
    agent_id: string;
    principal: TermPrincipal;
    expires_at: Date;
  }>(
    `DELETE FROM term_tickets
      WHERE ticket_hash = $1 AND expires_at > now()
     RETURNING agent_id, principal, expires_at`,
    [ticketHash],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return undefined;
  }
  return { agentId: row.agent_id, principal: row.principal, expiresAt: row.expires_at };
}

export async function deleteExpiredTermTickets(db: Queryable): Promise<number> {
  const result = await db.query('DELETE FROM term_tickets WHERE expires_at <= now()');
  return result.rowCount ?? 0;
}
