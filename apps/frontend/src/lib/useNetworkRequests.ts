/**
 * Pending network requests — the shared data + decision path (#111, extracted
 * for #360). One source for the Configuration tab's review list
 * (`NetworkRequestsList`) and the chat's inline approvals
 * (`chat/ApprovalPrompt.tsx`): the 15 s poll with an in-flight guard, a
 * request-sequence/decision-epoch guard so a pre-decision GET cannot
 * resurrect a decided row, a queued reload for decision-driven refetches, and
 * the approve/reject calls behind `lib/agentApi.ts`. The hook computes no
 * permission (invariant 8): the backend decides, this only adopts its answer.
 */
import type { NetworkRequestDecided, NetworkRequestsResponse } from '@agents-jukebox/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  approveNetworkRequest,
  listNetworkRequests,
  mapNetworkRequestError,
  rejectNetworkRequest,
} from './agentApi';
import { ApiError } from './api';

const NETWORK_REQUESTS_POLL_MS = 15_000;

// The decision outcome: `message` is the mapped error copy a caller can render
// directly (never read back from a list-level error state — that value belongs
// to the render that created the handler, not to the failure that just
// happened).
export interface NetworkDecisionResult {
  ok: boolean;
  message?: string;
}

export interface NetworkRequestsState {
  data: NetworkRequestsResponse | undefined;
  loadError: string | undefined;
  decisionError: string | undefined;
  busyChunkId: string | undefined;
  isDeciding: boolean;
  /** The post-decision note: a denial approval of a ceiling-blocked host
   *  (live now, the next apply closes it again) or an advisor approval that
   *  was recorded but does not take effect. */
  policyNote: NetworkRequestDecided | undefined;
  approve: (chunkId: string) => Promise<NetworkDecisionResult>;
  reject: (chunkId: string, reason?: string) => Promise<NetworkDecisionResult>;
  refresh: () => void;
}

export function useNetworkRequests(agentId: string): NetworkRequestsState {
  const [data, setData] = useState<NetworkRequestsResponse | undefined>(undefined);
  // Two error sinks: a load failure clears on the next successful fetch (the
  // list is fresh again), while a decision failure is the record of what just
  // happened to the user's click — it must outlive the auto-refetch it
  // triggers (a stale/404 answer would clear it instantly otherwise, so the
  // "reload and review again" copy would never be readable) and stays until
  // the next decision.
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [decisionError, setDecisionError] = useState<string | undefined>(undefined);
  const [busyChunkId, setBusyChunkId] = useState<string | undefined>(undefined);
  const [isDeciding, setIsDeciding] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [policyNote, setPolicyNote] = useState<NetworkRequestDecided | undefined>(undefined);
  const inFlight = useRef(false);
  // Request-sequence guard: a GET started before a decision must not
  // overwrite the adopted decision response after it lands (the decided
  // row would reappear and a second Approve would 404). Every load stamps
  // itself; a response from a stamp older than the latest decision epoch
  // is dropped (the `agentStore.ts` overlapping-load pattern, extended to
  // the decision window).
  const loadSeq = useRef(0);
  const decisionEpoch = useRef(0);
  // A refetch asked for while a poll is in flight (the stale/404 decision
  // remedy) is remembered and run from that load's `finally` — otherwise
  // the reload copy promises a refetch the in-flight guard swallows and
  // the ghost row survives until the next 15 s tick.
  const pendingReload = useRef(false);

  const load = useCallback(async (): Promise<void> => {
    // In-flight guard: the interval must not stack requests behind a slow
    // response (the `agentStore.ts` pattern). A decision-driven reload is
    // queued instead (`requestReload`), never dropped.
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    const seq = ++loadSeq.current;
    try {
      const next = await listNetworkRequests(agentId);
      // Stale response: a decision landed while this GET was in flight, so
      // the adopted decision response stays on screen.
      if (seq <= decisionEpoch.current) {
        return;
      }
      setData(next);
      setLoadError(undefined);
    } catch (err) {
      if (seq <= decisionEpoch.current) {
        return;
      }
      setLoadError(err instanceof ApiError ? err.message : 'Failed to load the pending requests.');
    } finally {
      inFlight.current = false;
      if (pendingReload.current) {
        pendingReload.current = false;
        void load();
      }
    }
  }, [agentId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      void load();
    }, NETWORK_REQUESTS_POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [agentId, reloadKey]);

  // A decision-driven refetch: honored immediately, or queued behind the
  // in-flight poll (which would otherwise swallow it for up to 15 s while
  // the reload copy tells the user to review again).
  const refresh = useCallback((): void => {
    if (inFlight.current) {
      pendingReload.current = true;
      return;
    }
    setReloadKey((k) => k + 1);
  }, []);

  // The decision outcome carries the mapped error copy (see
  // `NetworkDecisionResult`).
  const decide = async (
    chunkId: string,
    decision: 'approve' | 'reject',
    reason?: string,
  ): Promise<NetworkDecisionResult> => {
    setBusyChunkId(chunkId);
    setIsDeciding(true);
    // A new decision supersedes the previous failure's notice.
    setDecisionError(undefined);
    try {
      const next =
        decision === 'approve'
          ? await approveNetworkRequest(agentId, chunkId)
          : await rejectNetworkRequest(agentId, chunkId, reason);
      // The decision response is computed locally by the backend from the
      // fetched set minus the decided chunk — adopt it without a refetch.
      decisionEpoch.current = ++loadSeq.current;
      setData(next);
      setLoadError(undefined);
      // An advisor approval is recorded but never opens the host, and a
      // denial approval of a ceiling-blocked host merges live (S11 Q4) — say
      // which once, above the list. Set on EVERY successful decision
      // (undefined when neither applies): the note describes exactly one
      // decision, so it must not outlive it.
      setPolicyNote(
        decision === 'approve' &&
          (next.decided.origin === 'advisor' || next.decided.blockedByPolicy)
          ? next.decided
          : undefined,
      );
      return { ok: true };
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.code === 'network_request_stale' || err.code === 'network_request_not_found')
      ) {
        // The chunk changed or is no longer pending (decided elsewhere, or
        // the sandbox vanished) — refetch so the list shows the live inputs;
        // the reload copy explains the remedy on both sinks. The refetch is
        // queued, not best-effort (`refresh`).
        const message = mapNetworkRequestError(err);
        setDecisionError(message);
        refresh();
        return { ok: false, message };
      }
      const message = mapNetworkRequestError(err);
      setDecisionError(message);
      return { ok: false, message };
    } finally {
      setBusyChunkId(undefined);
      setIsDeciding(false);
    }
  };

  const approve = async (chunkId: string): Promise<NetworkDecisionResult> =>
    decide(chunkId, 'approve');

  const reject = async (chunkId: string, reason?: string): Promise<NetworkDecisionResult> =>
    decide(chunkId, 'reject', reason);

  return {
    data,
    loadError,
    decisionError,
    busyChunkId,
    isDeciding,
    policyNote,
    approve,
    reject,
    refresh,
  };
}
