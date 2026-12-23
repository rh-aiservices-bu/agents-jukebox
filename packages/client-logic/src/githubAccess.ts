/**
 * GitHub access on demand from a running agent (#640, M43). The card's data
 * path: the open pending requests (joined to the installation state), the
 * one-click grant and the installations read. The hook holds no credential
 * (invariant 3), parses no chat text (the #640 rule) and decides no
 * authorization (invariant 8 — the backend refuses every write). It polls
 * on a 5 s timer while anything is open; the resolution arrives on the
 * session stream as a `github` event, which the caller passes in as
 * `githubEvents` so a decision can refetch instead of waiting out the
 * window. The outcome of a request that disappears with a terminal `github`
 * state is kept as `lastOutcome` for the card to show.
 */
import type {
  GithubAccessResolution,
  GithubInstallationsResponse,
  SessionGithubEvent,
} from '@agents-jukebox/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createAgentGithubGrant,
  listAgentGithubAccessRequests,
  listGithubInstallations,
  mapGithubGrantError,
} from './agentApi';
import { ApiError } from './api';

export const GITHUB_ACCESS_POLL_MS = 5_000;

export type GithubCardState = 'pending' | GithubAccessResolution;

/** One row of the card: the request, and the newest `github` event state
 *  seen for it (joined from the session stream). */
export interface GithubCardRequest {
  id: string;
  requestId: string;
  /** Absent for administrators listing for supervision (invariant 9). */
  repositoryFullName?: string;
  createdAt: string;
  expiresAt: string;
  /** The newest `github` event state for this request, or undefined when
   *  the stream has carried none. */
  lastEventState?: GithubCardState;
}

/** What became of a request that closed: `completed` (a grant landed and
 *  the waiting command may proceed), `timed out` (the bounded wait expired
 *  while the request was open) or `refused` (any other terminal answer). */

export type GithubOutcome = 'completed' | 'timed_out' | 'refused';

export interface GithubAccessState {
  installations: GithubInstallationsResponse | undefined;
  installError: string | undefined;
  requests: GithubCardRequest[] | undefined;
  listError: string | undefined;
  /** Fixed-code copy from the last failed grant attempt. */
  actionError: string | undefined;
  actionErrorCode: string | undefined;
  busyRequestId: string | undefined;
  lastOutcome: { repository: string | undefined; outcome: GithubOutcome } | undefined;
  grant: (requestId: string, repositoryFullName: string) => Promise<boolean>;
  dismissOutcome: () => void;
  refresh: () => void;
}

function newestEventStates(
  events: readonly SessionGithubEvent[] | undefined,
): Map<string, GithubCardState> {
  const byRequest = new Map<string, GithubCardState>();
  if (events === undefined) return byRequest;
  for (const event of events) {
    byRequest.set(event.payload.requestId, event.payload.state);
  }
  return byRequest;
}

export function useGithubAccess(
  agentId: string,
  options?: {
    /** The `github` events the session stream carried (chat). Absent on a
     *  surface without a stream (the terminal); the poll still runs. */
    githubEvents?: readonly SessionGithubEvent[];
    pollMs?: number;
  },
): GithubAccessState {
  const [installations, setInstallations] = useState<GithubInstallationsResponse | undefined>(
    undefined,
  );
  const [installError, setInstallError] = useState<string | undefined>(undefined);
  const [requests, setRequests] = useState<GithubCardRequest[] | undefined>(undefined);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [actionErrorCode, setActionErrorCode] = useState<string | undefined>(undefined);
  const [busyRequestId, setBusyRequestId] = useState<string | undefined>(undefined);
  const [lastOutcome, setLastOutcome] = useState<GithubAccessState['lastOutcome']>(undefined);
  const [reloadKey, setReloadKey] = useState(0);
  const inFlight = useRef(false);
  const loadSeq = useRef(0);
  const decisionEpoch = useRef(0);
  // The open set from the previous poll, to derive an outcome when a row
  // disappears with a known terminal state.
  const prevOpen = useRef<Map<string, GithubCardRequest>>(new Map());
  const pollMs = options?.pollMs ?? GITHUB_ACCESS_POLL_MS;

  const load = useCallback(async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    const seq = ++loadSeq.current;
    const eventsForJoin = options?.githubEvents;
    try {
      const [installAnswer, requestRows] = await Promise.allSettled([
        listGithubInstallations(),
        listAgentGithubAccessRequests(agentId),
      ]);
      if (seq <= decisionEpoch.current) {
        return; // a decision landed in flight; the decision path owns the screen
      }
      if (installAnswer.status === 'fulfilled') {
        setInstallations(installAnswer.value);
        setInstallError(undefined);
      } else {
        setInstallError(
          installAnswer.reason instanceof ApiError
            ? installAnswer.reason.message
            : 'Failed to load the GitHub installations.',
        );
      }
      if (requestRows.status === 'fulfilled') {
        const states = newestEventStates(eventsForJoin);
        const merged = requestRows.value.map((row) => {
          const state = states.get(row.requestId);
          const next: GithubCardRequest = { ...row };
          if (state !== undefined) {
            next.lastEventState = state;
          }
          return next;
        });
        // Outcomes for rows that closed since the last poll.
        const openIds = new Set(merged.map((row) => row.requestId));
        for (const [requestId, previous] of prevOpen.current) {
          if (openIds.has(requestId)) continue;
          const terminal = states.get(requestId) ?? previous.lastEventState;
          if (terminal === undefined) continue;
          if (terminal === 'allowed') {
            setLastOutcome({ repository: previous.repositoryFullName, outcome: 'completed' });
          } else if (terminal === 'not_possible') {
            const timedOut = Date.parse(previous.expiresAt) <= Date.now();
            setLastOutcome({
              repository: previous.repositoryFullName,
              outcome: timedOut ? 'timed_out' : 'refused',
            });
          } else {
            setLastOutcome({ repository: previous.repositoryFullName, outcome: 'refused' });
          }
        }
        prevOpen.current = new Map(merged.map((row) => [row.requestId, row]));
        setRequests(merged);
        setListError(undefined);
      } else {
        setListError(
          requestRows.reason instanceof ApiError
            ? requestRows.reason.message
            : 'Failed to load the pending requests.',
        );
      }
    } finally {
      inFlight.current = false;
    }
  }, [agentId, options?.githubEvents]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    void load();
    if (pollMs <= 0) return undefined;
    const timer = window.setInterval(() => {
      void load();
    }, pollMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [agentId, reloadKey, pollMs]);

  const lastEventSeq = options?.githubEvents?.at(-1)?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the sequence is the re-fetch trigger.
  useEffect(() => {
    if (lastEventSeq === undefined) return;
    void load();
  }, [lastEventSeq]);

  const refresh = useCallback(() => {
    setReloadKey((k) => k + 1);
  }, []);

  const dismissOutcome = useCallback(() => setLastOutcome(undefined), []);

  const grant = async (requestId: string, repositoryFullName: string): Promise<boolean> => {
    setBusyRequestId(requestId);
    setActionError(undefined);
    setActionErrorCode(undefined);
    decisionEpoch.current = ++loadSeq.current;
    try {
      await createAgentGithubGrant(agentId, { repositoryFullName });
      decisionEpoch.current = ++loadSeq.current;
      // The backend resolves the pending row on the token service's next
      // delivery; adopt the grant locally so the card flips now.
      setRequests((rows) =>
        rows?.map((row) =>
          row.requestId === requestId ? { ...row, lastEventState: 'allowed' } : row,
        ),
      );
      setLastOutcome(undefined);
      refresh();
      return true;
    } catch (err) {
      setActionError(mapGithubGrantError(err));
      setActionErrorCode(err instanceof ApiError ? err.code : undefined);
      decisionEpoch.current = ++loadSeq.current;
      return false;
    } finally {
      setBusyRequestId(undefined);
    }
  };

  return {
    installations,
    installError,
    requests,
    listError,
    actionError,
    actionErrorCode,
    busyRequestId,
    lastOutcome,
    grant,
    dismissOutcome,
    refresh,
  };
}
