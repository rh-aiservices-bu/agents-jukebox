/**
 * Agent polling store (#82) — a plain `useSyncExternalStore` module, no
 * state/routing library (`apps/frontend/AGENTS.md`). Polls `GET /api/agents`
 * every 500 ms while at least one component is subscribed (the interval is
 * the UI half of #361's "presence follows a session event within a second";
 * the route's 3 s `statusMap` cache keeps the cluster reads bounded); stops
 * on the last unsubscribe and resets so a later login never shows a
 * previous session's agents from memory.
 */
import type { AgentPresenceState, AgentStatus, AgentSummary } from '@agents-jukebox/shared';
import { useSyncExternalStore } from 'react';
import { listAgents } from './agentApi';
import { ApiError } from './api';

// #361 (24.3) — a status change must be visible within a second; a poll at
// half that interval leaves the other half for the request and rendering. Single-flight keeps it
// at one request in flight, and the backend's statusMap TTL keeps the K8s
// fan-out off this cadence.
export const POLL_INTERVAL_MS = 500;

export interface AgentStoreState {
  agents: AgentSummary[];
  loading: boolean;
  truncated: boolean;
  error?: string;
}

export interface AgentStatusTransition {
  agent: AgentSummary;
  from: AgentStatus;
  to: AgentStatus;
}

// #203 — presence transitions, a sibling of `AgentStatusTransition` (not a
// reuse of its detector, review L4). `from` is `undefined` when the agent
// had no live presence before (absent/null → present); presence state
// words come from `AGENT_PRESENCE_STATES`.
export interface AgentPresenceTransition {
  agent: AgentSummary;
  from?: AgentPresenceState;
  to: AgentPresenceState;
}

const subscribers = new Set<() => void>();
const transitionListeners = new Set<(transitions: AgentStatusTransition[]) => void>();
const presenceTransitionListeners = new Set<(transitions: AgentPresenceTransition[]) => void>();

const INITIAL_STATE: AgentStoreState = { agents: [], loading: true, truncated: false };

let state: AgentStoreState = INITIAL_STATE;
let timer: number | null = null;
let inFlight: Promise<void> | null = null;
let baseline: readonly AgentSummary[] | null = null;
let epoch = 0;
// #195 — the admin owner filter: a module-level query parameter so the page
// and the agent page's presence banner keep reading one list source.
let ownerFilter: string | null = null;

function emitChange(): void {
  for (const listener of subscribers) {
    listener();
  }
}

function setState(next: AgentStoreState): void {
  state = next;
  emitChange();
}

// #195 — the admin owner filter. A response for the old filter must never
// become the state: `load()` captures `epoch` and drops a response whose
// epoch moved, and clearing `inFlight` stops the dedupe from handing the
// previous filter's promise back.
export function setOwnerFilter(owner: string | null): void {
  if (ownerFilter === owner) {
    return;
  }
  ownerFilter = owner;
  epoch += 1;
  inFlight = null;
  if (subscribers.size > 0) {
    void load();
  }
}

export function detectStatusTransitions(
  prev: readonly AgentSummary[],
  next: readonly AgentSummary[],
): AgentStatusTransition[] {
  const prevById = new Map(prev.map((a) => [a.id, a]));
  const transitions: AgentStatusTransition[] = [];
  for (const agent of next) {
    const before = prevById.get(agent.id);
    if (before !== undefined && before.status !== agent.status) {
      transitions.push({ agent, from: before.status, to: agent.status });
    }
  }
  return transitions;
}
// #203 — the presence sibling of `detectStatusTransitions`: same pure
// shape, same first-poll rule (an agent absent from `prev` emits nothing,
// so the first load after login never floods). `presence` normalizes to
// `undefined`: the field being absent (layer unwired/read failed), an
// explicit `null` (polled, nothing fresh) and no presence at all are all
// "no live presence" — only a real state-word change emits.
export function detectPresenceTransitions(
  prev: readonly AgentSummary[],
  next: readonly AgentSummary[],
): AgentPresenceTransition[] {
  const prevById = new Map(prev.map((a) => [a.id, a]));
  const transitions: AgentPresenceTransition[] = [];
  for (const agent of next) {
    const before = prevById.get(agent.id);
    if (before === undefined) {
      continue;
    }
    const from = before.presence?.state;
    const to = agent.presence?.state;
    if (from !== to && to !== undefined) {
      transitions.push({ agent, from, to });
    }
  }
  return transitions;
}

function load(): Promise<void> {
  if (inFlight !== null) {
    return inFlight;
  }
  const myEpoch = epoch;
  const run = async (): Promise<void> => {
    try {
      const res = await listAgents(ownerFilter ?? undefined);
      const agents = res.agents;
      if (myEpoch !== epoch) {
        return;
      }
      const transitions = baseline === null ? [] : detectStatusTransitions(baseline, agents);
      const presenceTransitions =
        baseline === null ? [] : detectPresenceTransitions(baseline, agents);
      baseline = agents;
      setState({ agents, loading: false, error: undefined, truncated: res.truncated });
      if (transitions.length > 0) {
        for (const listener of transitionListeners) {
          listener(transitions);
        }
      }
      if (presenceTransitions.length > 0) {
        for (const listener of presenceTransitionListeners) {
          listener(presenceTransitions);
        }
      }
    } catch (err) {
      if (myEpoch !== epoch) {
        return;
      }
      setState({
        ...state,
        loading: false,
        error: err instanceof ApiError ? err.message : 'Failed to load agents.',
      });
    } finally {
      if (myEpoch === epoch) {
        inFlight = null;
      }
    }
  };
  inFlight = run();
  return inFlight;
}

function startPolling(): void {
  if (timer !== null) {
    return;
  }
  void load();
  // `load()` dedupes on `inFlight` itself (see above), so the interval can
  // call it unconditionally without overlapping requests (quality review L7).
  timer = window.setInterval(() => {
    void load();
  }, POLL_INTERVAL_MS);
}

function stopPolling(): void {
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  if (subscribers.size === 1) {
    startPolling();
  }
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0) {
      stopPolling();
      epoch += 1;
      inFlight = null;
      baseline = null;
      ownerFilter = null;
      state = INITIAL_STATE;
    }
  };
}

function getSnapshot(): AgentStoreState {
  return state;
}

export function useAgents(): AgentStoreState {
  return useSyncExternalStore(subscribe, getSnapshot);
}

// Manual / post-action refresh: wait for any in-flight request, then issue
// exactly one more (never overlapping).
export async function refresh(): Promise<void> {
  // `run()` (inside `load()`) catches everything itself, so `inFlight` never
  // rejects — nothing to `.catch` here (quality review L7).
  if (inFlight) {
    await inFlight;
  }
  await load();
}

export function subscribeTransitions(
  listener: (transitions: AgentStatusTransition[]) => void,
): () => void {
  transitionListeners.add(listener);
  return () => {
    transitionListeners.delete(listener);
  };
}

// #203 — presence transitions ride the same poll and dispatch to their own
// listener set (mirrors `subscribeTransitions`).
export function subscribePresenceTransitions(
  listener: (transitions: AgentPresenceTransition[]) => void,
): () => void {
  presenceTransitionListeners.add(listener);
  return () => {
    presenceTransitionListeners.delete(listener);
  };
}
