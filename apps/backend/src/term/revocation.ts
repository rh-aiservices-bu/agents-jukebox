// #150 — live terminal revocation. The bridge registers every upgraded
// agent socket under (agentId, sub) with the principal snapshot its ticket
// bound; the agent routes call `redecide` after a share replacement returns
// or an agent is deleted, and every socket the fresh row no longer
// authorizes is closed with TERM_CLOSE_REVOKED. The decision table is
// `decideAgentAccess`, unchanged: the caller is the ticket's principal
// snapshot, so DB-derived entitlements (agent row, shares, owner) are live
// while session-derived ones (`groups` content, `admin`) stay at mint — the
// ADR-011 precedent (overview.md § Terminal frame protocol).
//
// Registration re-checks the socket once against a fresh row. That is what
// makes the documented bound true: `redecide` runs after the revoking write
// commits, and a registration's own read runs after the socket exists, so
// for any interleaving either the re-decide iteration sees this entry or
// this read executes after the commit — a socket can never register
// "behind" a revocation that already ran.
//
// Registry state is in memory per pod: `/term` tickets are shared (#101,
// `term_tickets`) and a revocation reaches every pod (#271,
// `access:<agentId>`), while the per-agent/per-user socket caps stay per pod
// (deployment.md § Console topology). On one replica the two checkpoints
// cover every access-relevant event; with more than one, app.ts polls
// `attached()` agents so a lost notice cannot leave a revoked socket open.
import { TERM_CLOSE_REVOKED } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import { decideAgentAccess } from '../agents/access.js';
import type { AgentStore } from '../agents/store.js';
import type { TermPrincipal } from '../auth/tickets.js';
import type { AgentWithShares } from '../db/index.js';

export type RevocationSurface = 'term' | 'app' | 'stream';

/** Anything the registry can close on revocation. `/term` and `/apps` wrap
 *  their WebSocket (close code 4403); #355's SSE streams end the response
 *  with a final `event: revoked` frame. `onClosed` is the connection's own
 *  end callback, so every death path deregisters exactly once. */
export interface RevocableConnection {
  /** Ends the connection; idempotent. */
  close(): void;
  /** Registers the connection's own end callback (deregistration). */
  onClosed(listener: () => void): void;
}

export interface TermRevocation {
  /** Registers an upgraded socket under its agent and principal snapshot,
   *  then re-checks that one entry against a fresh row (closing 4403 if the
   *  grant is already gone). The socket deregisters itself on 'close'.
   *  `surface` labels the close log (default 'term'; #113's proxied app
   *  sockets pass 'app' — the registry is shared, the log must not read as
   *  a terminal bug). */
  register(
    agentId: string,
    principal: TermPrincipal,
    ws: WebSocket,
    surface?: 'term' | 'app',
  ): void;
  /** #355 — registers a non-WebSocket watched connection (the SSE stream).
   *  Same registration guarantee as `register`: re-checked once against a
   *  fresh row so a revocation that raced the route's lookup still closes. */
  registerStream(agentId: string, principal: TermPrincipal, connection: RevocableConnection): void;
  /** Re-decides every registered socket of `agentId` against a fresh row
   *  and closes (4403) the ones that no longer pass. Resolves with the
   *  number closed; never throws (fail-open, one warn record). */
  redecide(agentId: string): Promise<number>;
  /** #271 — the agents with at least one connection registered ON THIS POD.
   *  The multi-replica safety net re-decides them periodically, so a lost
   *  `access:<agentId>` notice still closes a revoked socket within the
   *  poll bound (a single replica needs no timer: the two checkpoints see
   *  every access-relevant event). Empty in a DB-free app. */
  attached(): string[];
}

interface WatchedEntry {
  principal: TermPrincipal;
  surface: RevocationSurface;
  connection: RevocableConnection;
}

const REVOKED_LOG: Record<RevocationSurface, string> = {
  term: 'term socket closed: authorization revoked',
  app: 'app socket closed: authorization revoked',
  stream: 'session stream closed: authorization revoked',
};
const RECHECK_FAILED_LOG = 'term revocation re-check failed; live sockets left open';

export function createTermRevocation(deps: {
  store: Pick<AgentStore, 'getAgentWithShares'>;
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
}): TermRevocation {
  const { store, log } = deps;
  const sockets = new Map<string, Set<WatchedEntry>>();

  function remove(agentId: string, entry: WatchedEntry): void {
    const set = sockets.get(agentId);
    if (set === undefined) return;
    set.delete(entry);
    if (set.size === 0) sockets.delete(agentId);
  }

  function closeRevoked(agentId: string, entry: WatchedEntry): void {
    // Removal first: a second check can never close the same socket again,
    // and the connection's own end listener finds nothing to remove.
    remove(agentId, entry);
    // Content hazards: agentId, the principal's sub (a UUID) and — for the
    // WebSocket surfaces — the close code only; never terminal bytes, env,
    // credentials, tickets or an event payload. The text is a per-surface
    // lookup, not a ternary chain.
    if (entry.surface === 'stream') {
      log.info({ agentId, sub: entry.principal.sub }, REVOKED_LOG.stream);
    } else {
      log.info(
        { agentId, sub: entry.principal.sub, closeCode: TERM_CLOSE_REVOKED },
        REVOKED_LOG[entry.surface],
      );
    }
    // The close reaches runSession as a ws 'close' event, so onTerminated
    // does the usual `closing` bookkeeping and the #122 classifier logs the
    // bridge's cancel at debug — nothing at error level. A stream's close
    // writes its final `revoked` frame and ends the response.
    entry.connection.close();
  }

  function addEntry(
    agentId: string,
    principal: TermPrincipal,
    surface: RevocationSurface,
    connection: RevocableConnection,
  ): void {
    let set = sockets.get(agentId);
    if (set === undefined) {
      set = new Set<WatchedEntry>();
      sockets.set(agentId, set);
    }
    const entry: WatchedEntry = { principal, surface, connection };
    set.add(entry);
    // Every death path (bootstrap failure, 4409, client detach, a revocation
    // close, a stream end) deregisters here — no other cleanup call site.
    connection.onClosed(() => remove(agentId, entry));
    // Fire-and-forget: checkOne's own read failure is absorbed inside; the
    // catch only keeps a surprise throw from becoming an unhandled
    // rejection (Node would take the process down).
    void checkOne(agentId, entry).catch((err: unknown) => {
      log.warn({ agentId, err }, RECHECK_FAILED_LOG);
    });
  }

  async function checkOne(agentId: string, entry: WatchedEntry): Promise<void> {
    const set = sockets.get(agentId);
    if (set === undefined || !set.has(entry)) return;
    let found: AgentWithShares | undefined;
    try {
      found = await store.getAgentWithShares(agentId);
    } catch (err) {
      // Fail-open: a re-check that errors proves nothing. The next
      // shares-changing request (or the next registration) re-decides.
      log.warn({ agentId, err }, RECHECK_FAILED_LOG);
      return;
    }
    // The socket may have closed while the read was in flight.
    if (!set.has(entry)) return;
    if (!decideAgentAccess(found, entry.principal, { requireOwner: false }).ok) {
      closeRevoked(agentId, entry);
    }
  }

  return {
    register(agentId, principal, ws, surface = 'term') {
      addEntry(agentId, principal, surface, {
        close: () => ws.close(TERM_CLOSE_REVOKED),
        onClosed: (listener) => ws.once('close', listener),
      });
    },

    registerStream(agentId, principal, connection) {
      addEntry(agentId, principal, 'stream', connection);
    },

    attached() {
      return [...sockets.keys()];
    },
    async redecide(agentId) {
      const set = sockets.get(agentId);
      if (set === undefined || set.size === 0) return 0;
      let found: AgentWithShares | undefined;
      try {
        found = await store.getAgentWithShares(agentId);
      } catch (err) {
        log.warn({ agentId, err }, RECHECK_FAILED_LOG);
        return 0;
      }
      let closed = 0;
      for (const entry of [...set]) {
        // A concurrent re-decide (or the socket dying) may have removed it.
        if (!set.has(entry)) continue;
        try {
          if (!decideAgentAccess(found, entry.principal, { requireOwner: false }).ok) {
            closeRevoked(agentId, entry);
            closed += 1;
          }
        } catch (err) {
          // Never let one entry abort the pass (or turn a committed write's
          // route into a 500): the loop continues, the entry keeps its
          // socket, and the next shares-changing request retries.
          log.warn({ agentId, err }, RECHECK_FAILED_LOG);
        }
      }
      return closed;
    },
  };
}
