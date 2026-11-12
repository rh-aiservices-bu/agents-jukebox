/**
 * Pending network requests (#111) — the review list inside #89's
 * Configuration tab. The gateway's pending draft chunks render as a
 * compact `DataList` (the `AgentSharingTab` row pattern, index-based
 * element ids — chunk ids may not be valid HTML id tokens); every prover
 * text field renders verbatim, never collapsed, so a flagged chunk is
 * impossible to miss. Owns its own fetch cycle: on mount and on a 15 s
 * interval cleared on unmount (the `agentStore.ts` interval pattern with
 * an in-flight guard); a decision adopts the backend's computed response
 * without a refetch, and a request-sequence guard keeps a GET that
 * resolves after the decision from overwriting it with the pre-decision
 * list.
 *
 * Authorization: the tab is visible to all roles (ADR-012 — shared users
 * decide too); `admin` rides the session (`AuthContext.isAdmin`), never
 * `agent.role` — the backend projects an admin who owns the agent as
 * `owner`. The backend still refuses on every call (invariant 8 — the UI
 * is never the only gate); Approve is disabled for everyone, admins
 * included, on a row whose host the console cannot compose into a policy
 * OR whose proposal carries fields outside the composer's emitted shape
 * (#178 — `unapprovableFields`, the allowlist verdict, naming the
 * offending fields), while a merely ceiling-blocked row stays approvable
 * by an admin.
 */
import {
  NETWORK_REQUEST_REASON_MAX_LENGTH,
  type NetworkRequest,
  type NetworkRequestDecided,
  type NetworkRequestsResponse,
} from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  Content,
  ContentVariants,
  DataList,
  DataListAction,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  EmptyState,
  EmptyStateBody,
  EmptyStateVariant,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  TextArea,
  Timestamp,
  Tooltip,
} from '@patternfly/react-core';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  approveNetworkRequest,
  listNetworkRequests,
  mapNetworkRequestError,
  rejectNetworkRequest,
} from '../lib/agentApi';
import { ApiError } from '../lib/api';

// `admin` is the session's admin flag (`AuthContext.isAdmin`, forwarded by
// `AgentPage` → `AgentConfigTab`) — never the projected `agent.role`, which
// reports `owner` for an admin who created the agent. The backend resolves
// the caller's role on every call (invariant 8), and shared-with users
// decide too (ADR-012), so no other role can change what the list renders.
export interface NetworkRequestsListProps {
  agentId: string;
  admin: boolean;
}

// The blueprint's fixed applyNote copy — shown only for the non-`live`
// values (`live` needs no note on 0.1.5).
const APPLY_NOTE_COPY: Record<Exclude<NetworkRequestsResponse['applyNote'], 'live'>, string> = {
  'new-connections-only':
    'New connections pick this up; restart the agent if the harness keeps using its existing connection.',
  'restart-required': 'Restart the agent to apply.',
};

// An endpoint with no host name is proto-legal (an IP-scoped rule) and
// arrives as '' — name it rather than rendering an empty string.
const UNNAMED_ENDPOINT = 'an unnamed (IP-scoped) endpoint';

// One source for the refused-host list: the row's fallback endpoint text,
// the danger label and its accessible name all read it.
function unsupportedText(req: NetworkRequest): string {
  return req.unsupportedHosts.map((host) => (host === '' ? UNNAMED_ENDPOINT : host)).join(', ');
}

function endpointText(req: NetworkRequest): string {
  // `endpoints` on the wire carries the representable subset only: a chunk
  // refused wholesale would otherwise render an empty label and the
  // reviewer could not see what was actually requested.
  if (req.endpoints.length === 0 && req.unsupportedHosts.length > 0) {
    return unsupportedText(req);
  }
  return req.endpoints.map((e) => `${e.host}:${e.port}`).join(', ');
}

// One decision modal state (the DeleteAgentModal shape — the parent mounts
// it conditionally, so `isOpen` is always true).
interface RejectState {
  chunkId: string;
  ruleName: string;
}

// The decision outcome: `message` is the mapped error copy a modal can render
// directly (never read back from the list-level error state — that value
// belongs to the render that created the handler, not to the failure that
// just happened).
interface DecisionResult {
  ok: boolean;
  message?: string;
}

export function NetworkRequestsList({ agentId, admin }: NetworkRequestsListProps) {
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
  const [rejectTarget, setRejectTarget] = useState<RejectState | undefined>(undefined);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState<string | undefined>(undefined);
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
    // In-flight guard: the 15 s interval must not stack requests behind a
    // slow response (the `agentStore.ts` pattern). A decision-driven
    // reload is queued instead (`requestReload`), never dropped.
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
    }, 15_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [agentId, reloadKey]);

  // A decision-driven refetch: honored immediately, or queued behind the
  // in-flight poll (which would otherwise swallow it for up to 15 s while
  // the reload copy tells the user to review again).
  const requestReload = useCallback((): void => {
    if (inFlight.current) {
      pendingReload.current = true;
      return;
    }
    setReloadKey((k) => k + 1);
  }, []);

  // The decision outcome carries the mapped error copy (see `DecisionResult`).
  const decide = async (
    chunkId: string,
    decision: 'approve' | 'reject',
    reason?: string,
  ): Promise<DecisionResult> => {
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
      // An admin's approval of a ceiling-blocked host succeeds and merges
      // the rule live (S11 Q4) — say so once, above the list. Set on EVERY
      // successful decision (undefined when the decided chunk was not
      // blocked): the note describes exactly one decision, so it must not
      // outlive it.
      setPolicyNote(
        decision === 'approve' && next.decided.blockedByPolicy ? next.decided : undefined,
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
        // queued, not best-effort (`requestReload`).
        const message = mapNetworkRequestError(err);
        setDecisionError(message);
        requestReload();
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

  const approve = async (chunkId: string): Promise<void> => {
    await decide(chunkId, 'approve');
  };

  const confirmReject = async (): Promise<void> => {
    if (rejectTarget === undefined) {
      return;
    }
    const { chunkId } = rejectTarget;
    const result = await decide(
      chunkId,
      'reject',
      rejectReason.trim() === '' ? undefined : rejectReason.trim(),
    );
    if (result.ok) {
      setRejectTarget(undefined);
      setRejectReason('');
      setRejectError(undefined);
    } else {
      setRejectError(result.message);
    }
  };

  if (loadError !== undefined && data === undefined) {
    return (
      <Alert
        variant="danger"
        isInline
        isLiveRegion
        title="Could not load the pending network requests"
        actionLinks={
          <Button variant="link" onClick={() => setReloadKey((k) => k + 1)}>
            Retry
          </Button>
        }
      >
        {loadError}
      </Alert>
    );
  }

  if (data === undefined) {
    return (
      <Bullseye>
        <Spinner aria-label="Loading pending network requests" />
      </Bullseye>
    );
  }

  const { requests, sandboxPresent, applyNote } = data;

  return (
    <>
      {applyNote !== 'live' && (
        <Alert variant="info" isInline title="Network policy note">
          {APPLY_NOTE_COPY[applyNote]}
        </Alert>
      )}
      {policyNote !== undefined && (
        <Alert variant="info" isInline isLiveRegion title="Network policy note">
          {`The request was approved and the rule is live now; the administrator\u2019s policy does not admit ${policyNote.blockedHosts.join(
            ', ',
          )}, so the next configuration change or recreate will close them again until the ceiling admits them.`}
        </Alert>
      )}
      {loadError !== undefined && (
        <Alert variant="danger" isInline isLiveRegion title={loadError} />
      )}
      {decisionError !== undefined && (
        <Alert variant="danger" isInline isLiveRegion title={decisionError} />
      )}
      {!sandboxPresent ? (
        <EmptyState
          variant={EmptyStateVariant.sm}
          titleText="No pending requests"
          headingLevel="h4"
        >
          <EmptyStateBody>Start the agent to see its pending requests.</EmptyStateBody>
        </EmptyState>
      ) : requests.length === 0 ? (
        <EmptyState
          variant={EmptyStateVariant.sm}
          titleText="No pending requests"
          headingLevel="h4"
        >
          <EmptyStateBody>Requests appear here when a connection is denied.</EmptyStateBody>
        </EmptyState>
      ) : (
        <DataList aria-label="Pending network requests" isCompact>
          {requests.map((req, index) => {
            // Index-based, not derived from `chunkId`: chunk ids are gateway
            // free text (`allow_github_com_80`) that may not be a valid HTML
            // id token (the `share-${index}-principal` rule).
            const cellId = `network-request-${index}-endpoint`;
            const actionsId = `network-request-${index}-actions`;
            return (
              <DataListItem key={req.chunkId} aria-labelledby={cellId}>
                <DataListItemRow>
                  <DataListItemCells
                    dataListCells={[
                      <DataListCell key="endpoint" id={cellId}>
                        <Label isCompact>
                          {req.origin === 'denial' ? 'Denied' : 'Policy advisor'}
                        </Label>{' '}
                        <Label isCompact variant="outline">
                          {endpointText(req)}
                        </Label>{' '}
                        {req.binary !== '' && (
                          <Content component={ContentVariants.small}>binary: {req.binary}</Content>
                        )}
                        {req.blockedByPolicy && (
                          <Label
                            color="red"
                            aria-label={`${req.blockedHosts.join(', ')} blocked by administrator policy`}
                          >
                            Blocked by administrator policy: {req.blockedHosts.join(', ')}
                          </Label>
                        )}
                        {req.unsupportedHosts.length > 0 && (
                          <Label
                            color="red"
                            aria-label={`${unsupportedText(req)} cannot be approved`}
                          >
                            {`The console cannot put ${unsupportedText(
                              req,
                            )} in a network policy (for example an IP address), so the request cannot be approved.`}
                          </Label>
                        )}
                        {req.unapprovableFields.length > 0 && (
                          <Label
                            color="orange"
                            aria-label={`the proposal carries ${req.unapprovableFields.join(', ')}, which cannot be approved`}
                          >
                            {`Cannot be approved: the proposal carries ${req.unapprovableFields.join(', ')}`}
                          </Label>
                        )}
                      </DataListCell>,
                      <DataListCell key="evidence" width={2}>
                        <Content component={ContentVariants.small}>
                          {req.hitCount} hits
                          {req.lastSeen !== null || req.firstSeen !== null ? (
                            <>
                              {' · '}
                              <Timestamp
                                date={new Date(req.lastSeen ?? req.firstSeen ?? Date.now())}
                              />
                            </>
                          ) : (
                            ' · —'
                          )}
                        </Content>
                        {/* #112 (a) — the chunk's justification renders with the
                            other prover evidence, verbatim (never collapsed). */}
                        {req.rationale !== '' && (
                          <Content component={ContentVariants.small}>
                            Justification: {req.rationale}
                          </Content>
                        )}
                        {req.securityNotes !== '' && (
                          <Content component={ContentVariants.small}>
                            Security notes: {req.securityNotes}
                          </Content>
                        )}
                        {req.validationResult !== '' && (
                          <Content component={ContentVariants.small}>
                            Validation: {req.validationResult}
                          </Content>
                        )}
                        {req.applicationError !== '' && (
                          <Content component={ContentVariants.small}>
                            Application error: {req.applicationError}
                          </Content>
                        )}
                      </DataListCell>,
                    ]}
                  />
                  <DataListAction
                    id={actionsId}
                    aria-labelledby={cellId}
                    aria-label={`Pending network request ${req.ruleName} actions`}
                  >
                    <ApproveAction
                      chunkId={req.chunkId}
                      blocked={req.blockedByPolicy}
                      unsupported={req.unsupportedHosts.length > 0}
                      unapprovableFields={req.unapprovableFields}
                      admin={admin}
                      busy={busyChunkId === req.chunkId}
                      locked={isDeciding}
                      onApprove={approve}
                    />
                    <Button
                      variant="secondary"
                      isDanger
                      onClick={() => {
                        setRejectTarget({ chunkId: req.chunkId, ruleName: req.ruleName });
                        setRejectReason('');
                        setRejectError(undefined);
                      }}
                      isDisabled={isDeciding}
                    >
                      Reject
                    </Button>
                  </DataListAction>
                </DataListItemRow>
              </DataListItem>
            );
          })}
        </DataList>
      )}
      {rejectTarget !== undefined && (
        <Modal
          variant="small"
          isOpen
          onClose={() => setRejectTarget(undefined)}
          aria-labelledby="reject-request-title"
        >
          <ModalHeader
            title={`Reject ${rejectTarget.ruleName}?`}
            labelId="reject-request-title"
            titleIconVariant="warning"
          />
          <ModalBody>
            <Content component={ContentVariants.p}>
              This denies the pending request and tells the gateway to drop it. An optional reason
              is sent with the decision.
            </Content>
            <TextArea
              id="reject-reason"
              aria-label="Reason (optional)"
              maxLength={NETWORK_REQUEST_REASON_MAX_LENGTH}
              value={rejectReason}
              onChange={(_e, v) => setRejectReason(v)}
            />
            {rejectError && <Alert variant="danger" isInline isLiveRegion title={rejectError} />}
          </ModalBody>
          <ModalFooter>
            <Button
              variant="danger"
              isLoading={isDeciding}
              isDisabled={isDeciding}
              onClick={() => void confirmReject()}
            >
              Reject
            </Button>
            <Button variant="link" onClick={() => setRejectTarget(undefined)}>
              Cancel
            </Button>
          </ModalFooter>
        </Modal>
      )}
    </>
  );
}

// The Approve button plus its gating: a non-admin approving an
// administrator-blocked host is refused by the backend (invariant 8), an
// unsupported host (an IP literal the console cannot compose into a policy)
// is refused for every caller — the route answers
// `network_request_unsupported_host` before any RPC — and a proposal
// carrying composer-unrepresentable review fields (#178) is refused for
// every caller too (`network_request_unapproved_field`). Every disabled
// state explains itself through a sibling-ref Tooltip (never
// child-cloning — the `AgentAllowedHostsSection` pattern).
function ApproveAction({
  chunkId,
  blocked,
  unsupported,
  unapprovableFields,
  admin,
  busy,
  locked,
  onApprove,
}: {
  chunkId: string;
  blocked: boolean;
  unsupported: boolean;
  unapprovableFields: string[];
  admin: boolean;
  busy: boolean;
  locked: boolean;
  onApprove: (chunkId: string) => Promise<void>;
}) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const disabled = unsupported || unapprovableFields.length > 0 || (blocked && !admin);
  const reason = unsupported
    ? 'The console cannot put this host in a network policy (for example an IP address), so the request cannot be approved.'
    : unapprovableFields.length > 0
      ? `The proposal carries ${unapprovableFields.join(', ')} — the console cannot represent them in a network policy, so the request cannot be approved.`
      : 'Only an administrator can approve a host blocked by the network policy.';
  const button = (
    <Button
      variant="primary"
      isDisabled={disabled || busy || locked}
      isLoading={busy}
      onClick={() => void onApprove(chunkId)}
    >
      Approve
    </Button>
  );
  if (!disabled) {
    return button;
  }
  return (
    <>
      {/* The trigger is a focusable wrapper (tabIndex={0}), not the disabled
          button: PF renders a disabled inner button with no focus path, which
          left the tooltip unreachable (the AgentAllowedHostsSection rule).
          The sibling-ref Tooltip is never child-cloning. */}
      <span
        ref={triggerRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the focusable wrapper is the only way keyboard users can reach the reason — PF renders a disabled inner button for a blocked or unsupported host, which has no focus path (the AgentAllowedHostsSection pattern).
        tabIndex={0}
      >
        {button}
      </span>
      <Tooltip triggerRef={triggerRef} content={reason} />
    </>
  );
}
