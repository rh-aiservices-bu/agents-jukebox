// The in-process terminal-attachment registry (#374, M26 26.3; D13). One
// instance is built by `index.ts` and shared by the `/term` routes (the #184
// per-agent cap and the attach/detach bookkeeping) and the reconciler's idle
// sweep (idle evidence: an attached socket means a human is watching).
//
// Purely in-process, by design: the console runs one replica (ADR-018, #271
// unblocked), so an attachment on another replica is invisible and the
// DB-side guard is the only cross-replica safety (the idle rule's residual).
// A console start forgets the map — the restart also drops every socket, so
// no attached terminal is missed.
export interface TermAttachments {
  attach(agentId: string): void;
  detach(agentId: string): void;
  /** OPEN sockets for this agent (the #184 cap read). */
  count(agentId: string): number;
  /** Date of the most recent detach; undefined = none since boot. */
  lastDetachedAt(agentId: string): Date | undefined;
}

interface AttachmentState {
  count: number;
  lastDetached: number | undefined;
}

export function createTermAttachments(): TermAttachments {
  const byAgent = new Map<string, AttachmentState>();
  return {
    attach(agentId) {
      const state = byAgent.get(agentId);
      if (state === undefined) {
        byAgent.set(agentId, { count: 1, lastDetached: undefined });
        return;
      }
      state.count += 1;
    },
    detach(agentId) {
      const state = byAgent.get(agentId);
      if (state === undefined) {
        return;
      }
      state.count = Math.max(0, state.count - 1);
      state.lastDetached = Date.now();
    },
    count(agentId) {
      return byAgent.get(agentId)?.count ?? 0;
    },
    lastDetachedAt(agentId) {
      const stamp = byAgent.get(agentId)?.lastDetached;
      return stamp === undefined ? undefined : new Date(stamp);
    },
  };
}
