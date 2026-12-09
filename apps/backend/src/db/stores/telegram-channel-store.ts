// The Telegram notifications channel's SQL (#390, M28 28.5; ADR-019;
// migration `046-agent-telegram-channel.sql`). Every statement over the four
// channel tables lives here.
//
// Invariant 3: a link code is stored as sha256(code) only — the plaintext
// never reaches a column, a log line or an audit line; no bot token, service
// token or user credential has a column. Invariant 9: a notification row and
// every read on this path carry ids and a fixed kind only (an agent name and
// a session id for display); no message text, thinking, tool input/output, a
// file path, a session title or a permission description is ever selected.
//
// Lock order for the three multi-statement writers (mint, claim, confirm):
// FIRST the agent row (`SELECT 1 FROM agents … FOR NO KEY UPDATE`), THEN the
// code / claim / link rows. One order means mint and claim can never
// deadlock on the code table. Purges of expired rows run as plain statements
// OUTSIDE the transaction (the term-ticket purge-then-insert pattern): a lost
// race against another purge is harmless because both remove only expired
// rows.
//
// The notification projection's bound is two-fold: every feed read purges
// past-retention rows inside its transaction, and the console's hourly
// retention sweep calls `purgeExpiredChannelNotifications` without any bot
// request — the guarantee with the channel switched off or the bot gone, when
// the feed read never runs and links can no longer be unlinked.
//
// Concurrency authority: `channel_links_agent_telegram_unique` and
// `channel_link_claims_one_pending` (a 23505 maps to `already_linked`);
// `code_hash`'s UNIQUE is a guard only — a 50-bit collision fails loudly
// instead of overwriting a live code.

import { randomUUID } from 'node:crypto';

import type { TelegramLinkStatus, TelegramNotificationKind } from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../connection.js';

export interface TelegramLinkCodeRow {
  id: string;
  agentId: string;
  userSub: string;
  codeHash: string;
  createdAt: string;
  expiresAt: string;
}

export interface TelegramClaimRow {
  id: string;
  agentId: string;
  userSub: string;
  telegramUserId: string;
  telegramUsername: string | null;
  state: 'pending' | 'confirmed' | 'denied';
  createdAt: string;
  expiresAt: string;
}

export interface TelegramLinkRow {
  id: string;
  agentId: string;
  userSub: string;
  telegramUserId: string;
  telegramUsername: string | null;
  feedCursor: string; // bigint as a decimal string (pg)
  createdAt: string;
}

export interface TelegramFeedNotification {
  notificationId: string;
  kind: TelegramNotificationKind;
  sessionId: string;
  requestId: string | null;
  /** false = a permission whose request is no longer 'requested'. */
  deliver: boolean;
}

export interface TelegramFeedRow {
  linkId: string;
  telegramUserId: string;
  agentId: string;
  agentName: string;
  cursor: string; // the link's cursor AFTER this read
  notifications: TelegramFeedNotification[];
}

/** A plain read (no lock, no consume): the code's agent and minting user,
 *  so the service route can run the shared owner decision BEFORE it spends
 *  the code. `undefined` = unknown/expired (the claim will answer the same). */
export async function peekTelegramLinkCode(
  db: Queryable,
  codeHash: string,
): Promise<{ agentId: string; userSub: string } | undefined> {
  const result = await db.query<{ agent_id: string; user_sub: string }>(
    `SELECT agent_id, user_sub
       FROM channel_link_codes
      WHERE code_hash = $1 AND expires_at > now()`,
    [codeHash],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : { agentId: row.agent_id, userSub: row.user_sub };
}

/** The table's bound: expired codes are deleted on every mint (the
 *  term-ticket purge-then-insert pattern). */
async function purgeExpiredLinkCodes(db: Queryable): Promise<void> {
  await db.query('DELETE FROM channel_link_codes WHERE expires_at <= now()');
}

/** Expired pending claims and terminal claims older than 7 days: the claim
 *  history is one bounded record, not a growing log (the audit line is the
 *  durable trail). Runs OUTSIDE the claim transaction, never under the agent
 *  lock. */
async function purgeStaleLinkClaims(db: Queryable): Promise<void> {
  await db.query(
    `DELETE FROM channel_link_claims
      WHERE (state = 'pending' AND expires_at <= now())
         OR (state <> 'pending' AND created_at <= now() - interval '7 days')`,
  );
}

/** Purge expired codes (plain statement), then one transaction: agent lock →
 *  replace this agent's code → insert. Returns the new row (expiresAt is the
 *  DB clock). */
export async function mintTelegramLinkCode(
  db: TransactionalDb,
  input: { agentId: string; userSub: string; codeHash: string; ttlSeconds: number },
): Promise<{ id: string; expiresAt: string }> {
  await purgeExpiredLinkCodes(db);
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      await client.query('SELECT 1 FROM agents WHERE id = $1 FOR NO KEY UPDATE', [input.agentId]);
      // A second mint replaces the first: one live code per agent.
      await client.query('DELETE FROM channel_link_codes WHERE agent_id = $1', [input.agentId]);
      const id = randomUUID();
      const inserted = await client.query<{ expires_at: Date }>(
        `INSERT INTO channel_link_codes (id, agent_id, user_sub, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
         RETURNING expires_at`,
        [id, input.agentId, input.userSub, input.codeHash, input.ttlSeconds],
      );
      const row = inserted.rows[0];
      if (row === undefined) {
        throw new Error('mintTelegramLinkCode: no row returned');
      }
      await client.query('COMMIT');
      return { id, expiresAt: row.expires_at.toISOString() };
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

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === '23505';
}

/** Purge expired/terminal claims (plain statement), then one transaction:
 *  learn the agent from the code, take the agent lock, consume the code with
 *  one DELETE … RETURNING, refuse an account that already follows the agent
 *  or holds a pending claim, enforce the per-agent pending cap and insert the
 *  pending claim. The account's own state is decided before the cap, so it
 *  never reads `claim_limit`.
 *  `not_found` is uniform for unknown / expired / already-consumed codes. */
export async function claimTelegramLinkCode(
  db: TransactionalDb,
  input: {
    codeHash: string;
    telegramUserId: string;
    telegramUsername: string | null;
    claimTtlSeconds: number;
    maxPendingPerAgent: number;
  },
): Promise<
  | { outcome: 'claimed'; claimId: string; agentId: string; userSub: string }
  | { outcome: 'not_found' | 'already_linked' | 'claim_limit' }
> {
  await purgeStaleLinkClaims(db);
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const found = await client.query<{ agent_id: string }>(
        `SELECT agent_id
           FROM channel_link_codes
          WHERE code_hash = $1 AND expires_at > now()`,
        [input.codeHash],
      );
      const foundRow = found.rows[0];
      if (foundRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'not_found' };
      }
      const agentId = foundRow.agent_id;
      await client.query('SELECT 1 FROM agents WHERE id = $1 FOR NO KEY UPDATE', [agentId]);
      const consumed = await client.query<{ id: string; user_sub: string }>(
        `DELETE FROM channel_link_codes
          WHERE code_hash = $1 AND agent_id = $2 AND expires_at > now()
         RETURNING id, user_sub`,
        [input.codeHash, agentId],
      );
      const consumedRow = consumed.rows[0];
      if (consumedRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'not_found' };
      }
      // This account's own state is decided before the agent-wide cap: an
      // account that already follows the agent or already holds an unexpired
      // pending claim always reads `already_linked`, whatever other accounts'
      // claims do to the cap.
      const existing = await client.query<{ already: boolean }>(
        `SELECT (EXISTS (
                   SELECT 1 FROM channel_links
                    WHERE agent_id = $1 AND telegram_user_id = $2
                 ) OR EXISTS (
                   SELECT 1 FROM channel_link_claims
                    WHERE agent_id = $1 AND telegram_user_id = $2
                      AND state = 'pending' AND expires_at > now()
                 )) AS already`,
        [agentId, input.telegramUserId],
      );
      if (existing.rows[0]?.already === true) {
        // The rollback restores the code: a DIFFERENT account may still claim it.
        await client.query('ROLLBACK');
        return { outcome: 'already_linked' };
      }
      const pending = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count
           FROM channel_link_claims
          WHERE agent_id = $1 AND state = 'pending' AND expires_at > now()`,
        [agentId],
      );
      if ((pending.rows[0]?.count ?? 0) >= input.maxPendingPerAgent) {
        await client.query('ROLLBACK');
        return { outcome: 'claim_limit' };
      }
      const claimId = randomUUID();
      try {
        await client.query(
          `INSERT INTO channel_link_claims
             (id, agent_id, user_sub, telegram_user_id, telegram_username, state, expires_at)
           VALUES ($1, $2, $3, $4, $5, 'pending', now() + make_interval(secs => $6))`,
          [
            claimId,
            agentId,
            consumedRow.user_sub,
            input.telegramUserId,
            input.telegramUsername,
            input.claimTtlSeconds,
          ],
        );
      } catch (err) {
        if (isUniqueViolation(err)) {
          // The partial unique index: the account's pending claim appeared
          // after the account check above (a lost race), so answer the same.
          await client.query('ROLLBACK');
          return { outcome: 'already_linked' };
        }
        throw err;
      }
      await client.query('COMMIT');
      return { outcome: 'claimed', claimId, agentId, userSub: consumedRow.user_sub };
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

function mapLinkRow(row: {
  id: string;
  agent_id: string;
  user_sub: string;
  telegram_user_id: string;
  telegram_username: string | null;
  feed_cursor: string;
  created_at: Date;
}): TelegramLinkRow {
  return {
    id: row.id,
    agentId: row.agent_id,
    userSub: row.user_sub,
    telegramUserId: row.telegram_user_id,
    telegramUsername: row.telegram_username,
    feedCursor: String(row.feed_cursor),
    createdAt: row.created_at.toISOString(),
  };
}

function mapClaimRow(row: {
  id: string;
  agent_id: string;
  user_sub: string;
  telegram_user_id: string;
  telegram_username: string | null;
  state: 'pending' | 'confirmed' | 'denied';
  created_at: Date;
  expires_at: Date;
}): TelegramClaimRow {
  return {
    id: row.id,
    agentId: row.agent_id,
    userSub: row.user_sub,
    telegramUserId: row.telegram_user_id,
    telegramUsername: row.telegram_username,
    state: row.state,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
  };
}

/** Reads only (no purge): the active links (newest first) and unexpired
 *  pending claims. */
export async function getTelegramChannelState(
  db: Queryable,
  agentId: string,
): Promise<{ links: TelegramLinkRow[]; pendingClaims: TelegramClaimRow[] }> {
  const links = await db.query<Parameters<typeof mapLinkRow>[0]>(
    `SELECT id, agent_id, user_sub, telegram_user_id, telegram_username,
            feed_cursor, created_at
       FROM channel_links
      WHERE agent_id = $1
      ORDER BY created_at DESC`,
    [agentId],
  );
  const claims = await db.query<Parameters<typeof mapClaimRow>[0]>(
    `SELECT id, agent_id, user_sub, telegram_user_id, telegram_username,
            state, created_at, expires_at
       FROM channel_link_claims
      WHERE agent_id = $1 AND state = 'pending' AND expires_at > now()
      ORDER BY created_at DESC
      LIMIT 3`,
    [agentId],
  );
  return {
    links: links.rows.map(mapLinkRow),
    pendingClaims: claims.rows.map(mapClaimRow),
  };
}

/** The bot's status read, aggregated across the account's agents. The same
 *  owner re-assertion as the feed (`agents.owner_sub = …user_sub`): after an
 *  ownership transfer a stale link answers `linked: false`, so the two
 *  booleans never advertise a binding the feed would not serve. */
export async function getTelegramLinkStatus(
  db: Queryable,
  telegramUserId: string,
): Promise<TelegramLinkStatus> {
  const result = await db.query<{ linked: boolean; pending: boolean }>(
    `SELECT EXISTS(SELECT 1
                     FROM channel_links l
                     JOIN agents a ON a.id = l.agent_id AND a.owner_sub = l.user_sub
                    WHERE l.telegram_user_id = $1) AS linked,
            EXISTS(SELECT 1
                     FROM channel_link_claims c
                     JOIN agents a ON a.id = c.agent_id AND a.owner_sub = c.user_sub
                    WHERE c.telegram_user_id = $1
                      AND c.state = 'pending' AND c.expires_at > now()) AS pending`,
    [telegramUserId],
  );
  return {
    pending: result.rows[0]?.pending ?? false,
    linked: result.rows[0]?.linked ?? false,
  };
}

/** One transaction: agent lock → consume the pending claim → confirm it →
 *  insert the link for that account (other accounts' pending claims stay
 *  pending; each is confirmed or denied on its own). A 23505 on the link's
 *  composite unique rolls the confirmation back, so the claim stays
 *  pending. */
export async function confirmTelegramClaim(
  db: TransactionalDb,
  input: { agentId: string; claimId: string; userSub: string },
): Promise<
  { outcome: 'confirmed'; link: TelegramLinkRow } | { outcome: 'not_found' | 'already_linked' }
> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      await client.query('SELECT 1 FROM agents WHERE id = $1 FOR NO KEY UPDATE', [input.agentId]);
      const found = await client.query<{
        id: string;
        agent_id: string;
        user_sub: string;
        telegram_user_id: string;
        telegram_username: string | null;
        state: 'pending' | 'confirmed' | 'denied';
        created_at: Date;
        expires_at: Date;
      }>(
        `SELECT id, agent_id, user_sub, telegram_user_id, telegram_username,
                state, created_at, expires_at
           FROM channel_link_claims
          WHERE id = $1 AND agent_id = $2 AND user_sub = $3
            AND state = 'pending' AND expires_at > now()
          FOR UPDATE`,
        [input.claimId, input.agentId, input.userSub],
      );
      const claim = found.rows[0];
      if (claim === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'not_found' };
      }
      await client.query("UPDATE channel_link_claims SET state = 'confirmed' WHERE id = $1", [
        input.claimId,
      ]);
      const linkId = randomUUID();
      let inserted: { created_at: Date };
      try {
        const result = await client.query<{ created_at: Date }>(
          `INSERT INTO channel_links
             (id, agent_id, user_sub, telegram_user_id, telegram_username)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING created_at`,
          [linkId, input.agentId, claim.user_sub, claim.telegram_user_id, claim.telegram_username],
        );
        const row = result.rows[0];
        if (row === undefined) {
          throw new Error('confirmTelegramClaim: no row returned');
        }
        inserted = row;
      } catch (err) {
        if (isUniqueViolation(err)) {
          await client.query('ROLLBACK');
          return { outcome: 'already_linked' };
        }
        throw err;
      }
      await client.query('COMMIT');
      return {
        outcome: 'confirmed',
        link: {
          id: linkId,
          agentId: input.agentId,
          userSub: claim.user_sub,
          telegramUserId: claim.telegram_user_id,
          telegramUsername: claim.telegram_username,
          feedCursor: '0',
          createdAt: inserted.created_at.toISOString(),
        },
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

/** One conditional UPDATE; 'not_found' covers expired/already-decided/other
 *  agent. */
export async function denyTelegramClaim(
  db: Queryable,
  input: { agentId: string; claimId: string },
): Promise<'denied' | 'not_found'> {
  const result = await db.query(
    `UPDATE channel_link_claims
        SET state = 'denied'
      WHERE id = $1 AND agent_id = $2
        AND state = 'pending' AND expires_at > now()
      RETURNING id`,
    [input.claimId, input.agentId],
  );
  return (result.rowCount ?? 0) > 0 ? 'denied' : 'not_found';
}

/** DELETE, immediate. Returns whether the row was removed (the audit gate). */
export async function unlinkTelegramChannel(
  db: Queryable,
  input: { agentId: string; linkId: string },
): Promise<boolean> {
  const result = await db.query('DELETE FROM channel_links WHERE id = $1 AND agent_id = $2', [
    input.linkId,
    input.agentId,
  ]);
  return (result.rowCount ?? 0) > 0;
}

interface FeedLinkRow {
  id: string;
  telegram_user_id: string;
  agent_id: string;
  feed_cursor: string;
  agent_name: string;
}

/** The table's bound outside the bot: the console's retention sweep calls
 *  this on every hourly tick, with the channel enabled or not, so leftover
 *  rows never accumulate when the feed read no longer runs (the channel was
 *  switched off while links remain and can no longer be removed). A plain
 *  idempotent DELETE outside any transaction; several replicas may run it.
 *  Returns the number of rows removed (the sweep logs the count only). */
export async function purgeExpiredChannelNotifications(
  db: Queryable,
  retentionDays: number,
): Promise<number> {
  const result = await db.query(
    'DELETE FROM channel_notifications WHERE created_at <= now() - make_interval(days => $1)',
    [retentionDays],
  );
  return result.rowCount ?? 0;
}

interface FeedNotificationRow {
  id: string;
  kind: TelegramNotificationKind;
  session_id: string;
  request_id: string | null;
  request_state: 'requested' | 'decided' | 'expired' | null;
}

/** One transaction: purge notifications past retention → lock every link →
 *  per link read the next page, advance its cursor past everything it
 *  considered (including filtered rows) → COMMIT. At-most-once: the cursor
 *  advances in the same transaction that reads, so a crash after the commit
 *  loses at most the items the bot had not sent yet (the console is truth). */
export async function listTelegramFeed(
  db: TransactionalDb,
  input: { limit: number; retentionDays: number },
): Promise<TelegramFeedRow[]> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      await purgeExpiredChannelNotifications(client, input.retentionDays);
      const links = await client.query<FeedLinkRow>(
        `SELECT l.id, l.telegram_user_id, l.agent_id, l.feed_cursor,
                a.name AS agent_name
           FROM channel_links l
           JOIN agents a ON a.id = l.agent_id AND a.owner_sub = l.user_sub
          ORDER BY l.telegram_user_id, l.agent_id
          FOR UPDATE OF l`,
      );
      const out: TelegramFeedRow[] = [];
      for (const link of links.rows) {
        const cursor = String(link.feed_cursor);
        const notifications = await client.query<FeedNotificationRow>(
          `SELECT n.id, n.kind, n.session_id, n.request_id, spr.state AS request_state
             FROM channel_notifications n
             LEFT JOIN session_permission_requests spr
               ON spr.session_id = n.session_id AND spr.request_id = n.request_id
            WHERE n.agent_id = $1 AND n.id > $2
            ORDER BY n.id
            LIMIT $3`,
          [link.agent_id, cursor, input.limit],
        );
        const rows = notifications.rows;
        const nextCursor = rows.length > 0 ? String(rows[rows.length - 1]?.id ?? cursor) : cursor;
        if (nextCursor !== cursor) {
          await client.query(
            'UPDATE channel_links SET feed_cursor = $2 WHERE id = $1 AND feed_cursor < $2',
            [link.id, nextCursor],
          );
        }
        out.push({
          linkId: link.id,
          telegramUserId: link.telegram_user_id,
          agentId: link.agent_id,
          agentName: link.agent_name,
          cursor: nextCursor,
          notifications: rows.map((row) => ({
            notificationId: String(row.id),
            kind: row.kind,
            sessionId: row.session_id,
            requestId: row.request_id,
            deliver:
              row.kind === 'turn_finished' ||
              (row.kind === 'permission_requested' && row.request_state === 'requested'),
          })),
        });
      }
      await client.query('COMMIT');
      return out;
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

/** Runs INSIDE a session-event transaction (`Queryable` client): one row for
 *  a linked agent only; no-op when no active link exists. `$3` is
 *  `requestId ?? null`; the ON CONFLICT targets the permission-notification
 *  partial unique index, so a replayed request cannot duplicate the message.
 *  This function inserts on every call — the new-row-branch property (a
 *  duplicate `host_event_id` rolls the append back and writes nothing) comes
 *  from its callers, the `appendSessionEventWithEffect` effects bound in
 *  `sessions/index.ts`, which run it only inside that guarded transaction. */
export async function insertChannelNotification(
  client: Queryable,
  input: { sessionId: string; kind: TelegramNotificationKind; requestId?: string },
): Promise<void> {
  await client.query(
    `INSERT INTO channel_notifications (agent_id, session_id, kind, request_id)
     SELECT s.agent_id, s.id, $2, $3
       FROM sessions s
      WHERE s.id = $1
        AND EXISTS (SELECT 1 FROM channel_links l WHERE l.agent_id = s.agent_id)
     ON CONFLICT (session_id, request_id) WHERE kind = 'permission_requested'
     DO NOTHING`,
    [input.sessionId, input.kind, input.requestId ?? null],
  );
}
