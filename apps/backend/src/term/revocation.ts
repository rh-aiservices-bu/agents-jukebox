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
// Registry state is in memory per pod: `/term` tickets are shared now (#101,
// `term_tickets`), but this registry and the per-agent/per-user socket caps
// are still per pod — the console runs one replica (overview.md § Console
// authentication). There is no timer — the two checkpoints cover every
// access-relevant event a single replica can observe.
import { TERM_CLOSE_REVOKED } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import { decideAgentAccess } from '../agents/access.js';
import type { AgentStore } from '../agents/store.js';
import type { TermPrincipal } from '../auth/tickets.js';
import type { AgentWithShares } from '../db/index.js';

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
  /** Re-decides every registered socket of `agentId` against a fresh row
   *  and closes (4403) the ones that no longer pass. Resolves with the
   *  number closed; never throws (fail-open, one warn record). */
  redecide(agentId: string): Promise<number>;
}

interface WatchedSocket {
  principal: TermPrincipal;
  ws: WebSocket;
  surface: 'term' | 'app';
}

const REVOKED_LOG: Record<'term' | 'app', string> = {
  term: 'term socket closed: authorization revoked',
  app: 'app socket closed: authorization revoked',
};
const RECHECK_FAILED_LOG = 'term revocation re-check failed; live sockets left open';

export function createTermRevocation(deps: {
  store: Pick<AgentStore, 'getAgentWithShares'>;
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
}): TermRevocation {
  const { store, log } = deps;
  const sockets = new Map<string, Set<WatchedSocket>>();

  function remove(agentId: string, entry: WatchedSocket): void {
    const set = sockets.get(agentId);
    if (set === undefined) return;
    set.delete(entry);
    if (set.size === 0) sockets.delete(agentId);
  }

  function closeRevoked(agentId: string, entry: WatchedSocket): void {
    // Removal first: a second check can never close the same socket again,
    // and the socket's own 'close' listener finds nothing to remove.
    remove(agentId, entry);
    // Content hazards: agentId, the principal's sub (a UUID) and the close
    // code only — never terminal bytes, env, credentials or tickets.
    log.info(
      { agentId, sub: entry.principal.sub, closeCode: TERM_CLOSE_REVOKED },
      REVOKED_LOG[entry.surface],
    );
    // The close reaches runSession as a ws 'close' event, so onTerminated
    // does the usual `closing` bookkeeping and the #122 classifier logs the
    // bridge's cancel at debug — nothing at error level.
    entry.ws.close(TERM_CLOSE_REVOKED);
  }

  async function checkOne(agentId: string, entry: WatchedSocket): Promise<void> {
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
      let set = sockets.get(agentId);
      if (set === undefined) {
        set = new Set<WatchedSocket>();
        sockets.set(agentId, set);
      }
      const entry: WatchedSocket = { principal, ws, surface };
      set.add(entry);
      // Every socket-death path (bootstrap failure, 4409, client detach,
      // a revocation close) deregisters here — no other cleanup call site.
      ws.once('close', () => remove(agentId, entry));
      // Fire-and-forget: checkOne's own read failure is absorbed inside;
      // the catch only keeps a surprise throw from becoming an unhandled
      // rejection (Node would take the process down).
      void checkOne(agentId, entry).catch((err: unknown) => {
        log.warn({ agentId, err }, RECHECK_FAILED_LOG);
      });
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
