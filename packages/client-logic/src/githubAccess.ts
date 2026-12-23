/**
 * GitHub access on demand from a running agent (#640, M43). The card's data
 * path: the one-click grant, the installations read, the `github` session
 * events the stream carried (the backend resolves every non-`allowed`
 * outcome at frame time, so the stream — not the pending-requests list —
 * is where those requests become visible) and the open pending requests
 * the list still holds (the `allowed` wait, and unattended opens). The
 * hook holds no credential (invariant 3), parses no chat text (the #640
 * rule) and decides no authorization (invariant 8 — the backend refuses
 * every write).
 *
 * Rows are joined by requestId: `allowed` is absorbing (a witnessed grant,
 * locally or on the stream, is never un-flipped by a stale backlog event);
 * any terminal event retires the row from the open set but keeps it visible
 * as the remembered outcome until it expires or is dismissed.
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
  requestId: string;
  /** The list row id when the request is open; absent for rows synthesised
   *  from the stream (a terminal event for a request the list never shows,
   *  because the backend resolves it at frame time). */
  id?: string;
  /** Absent for administrators listing for supervision (invariant 9). */
  repositoryFullName?: string;
  createdAt: string;
  expiresAt: string;
  /** The newest witnessed `github` state for this request. */
  lastEventState: GithubCardState;
}

/** What became of a request that closed: `completed` (a grant landed and
 *  the waiting command may proceed), `timed out` (the bounded wait expired
 *  while the request was open) or `refused` (any other terminal answer). */

export type GithubOutcome = 'completed' | 'timed_out' | 'refused';

export interface GithubAccessState {
  installations: GithubInstallationsResponse | undefined;
  installError: string | undefined;
  /** Rows still open, plus stream-witnessed rows retained until expiry or
   *  a grant adopts them. Undefined until the first read settles. */
  requests: GithubCardRequest[] | undefined;
  listError: string | undefined;
  /** Fixed-code copy from the last failed grant attempt. */
  actionError: string | undefined;
  actionErrorCode: string | undefined;
  busyRequestId: string | undefined;
  lastOutcome: { repository: string | undefined; outcome: GithubOutcome } | undefined;
  grant: (requestId: string, repositoryFullName: string) => Promise<boolean>;
  dismissOutcome: () => void;
  /** Retire stream-witnessed rows whose request stays closed (escape
   *  hatch; Dismiss does the same for the outcome). */
  dismissRow: (requestId: string) => void;
  refresh: () => void;
}

interface StreamGithubRow {
  repository: string;
  state: GithubCardState;
  at: string;
}

/** The stream's dedup by request id across the backlog + live tail: the
 *  newest event wins for `state`; the repository comes along (it is the
 *  only content the stream carries, and it is the request's). */
function newestEventRows(
  events: readonly SessionGithubEvent[] | undefined,
): Map<string, StreamGithubRow> {
  const byRequest = new Map<string, StreamGithubRow>();
  if (events === undefined) return byRequest;
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  for (const event of sorted) {
    byRequest.set(event.payload.requestId, {
      repository: event.payload.repository,
      state: event.payload.state,
      at: event.at,
    });
  }
  return byRequest;
}

const TERMINAL_STATES: ReadonlySet<GithubCardState> = new Set([
  'allowed',
  'needs_grant',
  'not_in_installation',
  'app_not_installed',
  'waiting_for_org_owner',
  'not_possible',
]);

/** Stream-row retention when no list row ever existed: a terminal event
 *  synthesises a visible row retained for the length of the bounded wait. */
const STREAM_ROW_RETAIN_MS = 120_000;

/** Merge the pending-request list with the stream-witnessed rows and the
 *  previously adopted set. Stream events are AUTHORITATIVE on the state;
 *  the list's `expiresAt`/`id` are authoritative on identity where the row
 *  is open. A stream row stays visible until it is dismissed or expires -
 *  closing on `allowed` happens here by adopting and keeping it; the
 *  outcome logic reads the transition from prevOpen -> merged. */
function mergeGithubRows(
  openRows: readonly {
    id: string;
    requestId: string;
    repositoryFullName?: string;
    createdAt: string;
    expiresAt: string;
  }[],
  stream: ReadonlyMap<string, StreamGithubRow>,
  previous: ReadonlyMap<string, GithubCardRequest>,
  dismissed: ReadonlySet<string>,
): GithubCardRequest[] {
  const merged: GithubCardRequest[] = [];
  const seen = new Set<string>();
  const adoptAllowed = (r: GithubCardRequest | undefined): boolean =>
    r?.lastEventState === 'allowed';

  for (const row of openRows) {
    if (dismissed.has(row.requestId)) continue;
    const fromStream = stream.get(row.requestId);
    const prevState = previous.get(row.requestId)?.lastEventState;
    const state: GithubCardState =
      fromStream?.state === 'allowed' || adoptAllowed(previous.get(row.requestId))
        ? 'allowed'
        : (fromStream?.state ?? prevState ?? 'pending');
    const next: GithubCardRequest = {
      requestId: row.requestId,
      id: row.id,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      lastEventState: state,
    };
    if (row.repositoryFullName !== undefined) {
      next.repositoryFullName = row.repositoryFullName;
    } else if (fromStream !== undefined) {
      next.repositoryFullName = fromStream.repository;
    }
    merged.push(next);
    seen.add(row.requestId);
  }

  for (const [requestId, fromStream] of stream) {
    if (seen.has(requestId) || dismissed.has(requestId)) continue;
    const prev = previous.get(requestId);
    const isTerminal = TERMINAL_STATES.has(fromStream.state);
    if (isTerminal && prev === undefined) {
      // Replay history: an out-of-band terminal event with no open row and
      // no prior witnessed row — the request was resolved before we ever
      // saw it. Surface as an outcome, not a phantom row.
      continue;
    }
    const expiresAt =
      prev?.expiresAt ?? (new Date(fromStream.at).getTime() + STREAM_ROW_RETAIN_MS) | 0;
    const createdAt = prev?.createdAt ?? fromStream.at;
    const repositoryFullName = fromStream.repository;
    const state: GithubCardState =
      fromStream.state === 'allowed' || adoptAllowed(prev) ? 'allowed' : fromStream.state;
    merged.push({
      requestId,
      createdAt,
      expiresAt: new Date(expiresAt).toISOString(),
      repositoryFullName,
      lastEventState: state,
    });
    seen.add(requestId);
  }
  return merged;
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
  const [dismissedRowIds, setDismissedRowIds] = useState<ReadonlySet<string>>(new Set());
  const inFlight = useRef(false);
  const loadSeq = useRef(0);
  const decisionEpoch = useRef(0);
  // The visible set from the previous merge, to derive outcomes when a row
  // disappears. Stream rows and list rows share the requestId, so one map
  // suffices.
  const prevOpen = useRef<Map<string, GithubCardRequest>>(new Map());
  const pollMs = options?.pollMs ?? GITHUB_ACCESS_POLL_MS;
  // Alias so the effect deps stay literal (biome cannot see through
  // `options?.githubEvents`).
  const eventsForJoin = options?.githubEvents;

  const load = useCallback(async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    const seq = ++loadSeq.current;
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
      const stream = newestEventRows(eventsForJoin);
      const merged = mergeGithubRows(
        requestRows.status === 'fulfilled' ? requestRows.value : [],
        stream,
        prevOpen.current,
        dismissedRowIds,
      );
      // Outcomes for rows that closed since the last merge. A local grant
      // (the grant path stamps prevOpen with `allowed`) or the stream's
      // `allowed` is authoritative; otherwise the sweeper resolving at the
      // expiry means a timeout; otherwise refused.
      const openIds = new Set(merged.map((row) => row.requestId));
      for (const [requestId, previous] of prevOpen.current) {
        if (openIds.has(requestId)) continue;
        if (dismissedRowIds.has(requestId)) continue;
        const terminal =
          previous.lastEventState === 'allowed'
            ? ('allowed' as const)
            : (stream.get(requestId)?.state ?? previous.lastEventState);
        if (terminal === 'allowed') {
          setLastOutcome({ repository: previous.repositoryFullName, outcome: 'completed' });
        } else if (terminal === 'not_possible' && Date.parse(previous.expiresAt) > Date.now()) {
          setLastOutcome({ repository: previous.repositoryFullName, outcome: 'refused' });
        } else if (terminal === undefined && Date.parse(previous.expiresAt) > Date.now()) {
          setLastOutcome({ repository: previous.repositoryFullName, outcome: 'completed' });
        } else {
          setLastOutcome({ repository: previous.repositoryFullName, outcome: 'timed_out' });
        }
      }
      prevOpen.current = new Map(merged.map((row) => [row.requestId, row]));
      setRequests(merged);
      if (requestRows.status === 'fulfilled') {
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
  }, [agentId, eventsForJoin, dismissedRowIds]);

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
  const dismissRow = useCallback((requestId: string) => {
    setDismissedRowIds((current) => new Set(current).add(requestId));
  }, []);

  const grant = async (requestId: string, repositoryFullName: string): Promise<boolean> => {
    setBusyRequestId(requestId);
    setActionError(undefined);
    setActionErrorCode(undefined);
    decisionEpoch.current = ++loadSeq.current;
    try {
      await createAgentGithubGrant(agentId, { repositoryFullName });
      decisionEpoch.current = ++loadSeq.current;
      // The backend resolves the pending row on the token service's next
      // delivery; adopt the grant locally so the card flips now. prevOpen
      // adopts it too, so when the delivery-done poll retires the row the
      // outcome reads `completed`.
      setRequests((rows) => {
        const next = (rows ?? []).map((row) =>
          row.requestId === requestId ? { ...row, lastEventState: 'allowed' as const } : row,
        );
        prevOpen.current = new Map(next.map((row) => [row.requestId, row]));
        return next;
      });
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
    dismissRow,
    refresh,
  };
}
