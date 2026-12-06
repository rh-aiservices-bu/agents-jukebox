// In-process session event bus (#355, M23; ADR-016 § Decision D7). The
// console runs one replica, so a Map of per-session listeners is the whole
// implementation; #271 (28.2) replaces the instance behind this interface
// when the console scales out. The channel stores an event and then publishes
// it, and the message route publishes before it answers 202, so `publish` is
// synchronous and fire-and-forget: a listener failure must never throw into
// #353's frame handler (each listener runs inside its own try/catch).
//
// Invariant 9: events travel through here unlogged. Nothing in this module
// may log an event, its payload or its text.
import type { SessionEvent } from '@agents-jukebox/shared';

export interface SessionBus {
  publish(sessionId: string, event: SessionEvent): void;
  subscribe(sessionId: string, listener: (event: SessionEvent) => void): () => void;
}

export function createSessionBus(): SessionBus {
  const listeners = new Map<string, Set<(event: SessionEvent) => void>>();
  return {
    publish(sessionId, event) {
      const set = listeners.get(sessionId);
      if (set === undefined) return;
      // Snapshot: a listener may unsubscribe itself while this loop runs.
      for (const listener of [...set]) {
        try {
          listener(event);
        } catch {
          // A stream listener owns its own teardown; a bug there must not
          // become the channel's (or the message route's) failure.
        }
      }
    },
    subscribe(sessionId, listener) {
      let set = listeners.get(sessionId);
      if (set === undefined) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const current = listeners.get(sessionId);
        if (current === undefined) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(sessionId);
      };
    },
  };
}
