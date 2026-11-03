/**
 * Pending network requests (#111) — the review list inside #89's
 * Configuration tab. The gateway's pending draft chunks render as a
 * compact `DataList` (the `AgentSharingTab` row pattern, index-based
 * element ids — chunk ids may not be valid HTML id tokens); every prover
 * text field renders verbatim, never collapsed, so a flagged chunk is
 * impossible to miss. Owns its own fetch cycle: on mount, after each
 * decision and on a 15 s interval cleared on unmount (the
 * `agentStore.ts` interval pattern with an in-flight guard).
 *
 * Authorization: the tab is visible to all roles (ADR-012 — shared users
 * decide too); only the admin ceiling blocks a non-admin's Approve, and
 * the backend still refuses (invariant 8 — the UI is never the only gate).
 */
import {
  NETWORK_REQUEST_REASON_MAX_LENGTH,
  type NetworkRequest,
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
  TextInput,
  Timestamp,
  Tooltip,
} from '@patternfly/react-core';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  approveNetworkRequest,
  listNetworkRequests,
  mapNetworkRequestError,
  NETWORK_REQUEST_STALE_MESSAGE,
  rejectNetworkRequest,
} from '../lib/agentApi';
import { ApiError } from '../lib/api';

// `admin` is the only role-derived input: the backend resolves the caller's
// role on every call (invariant 8), and shared-with users decide too
// (ADR-012), so no other role can change what the list renders.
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

function endpointText(req: NetworkRequest): string {
  return req.endpoints.map((e) => `${e.host}:${e.port}`).join(', ');
}

// One decision modal state (the DeleteAgentModal shape — the parent mounts
// it conditionally, so `isOpen` is always true).
interface RejectState {
  chunkId: string;
  ruleName: string;
}

export function NetworkRequestsList({ agentId, admin }: NetworkRequestsListProps) {
  const [data, setData] = useState<NetworkRequestsResponse | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busyChunkId, setBusyChunkId] = useState<string | undefined>(undefined);
  const [rejectTarget, setRejectTarget] = useState<RejectState | undefined>(undefined);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState<string | undefined>(undefined);
  const [isDeciding, setIsDeciding] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const inFlight = useRef(false);

  const load = useCallback(async (): Promise<void> => {
    // In-flight guard: the 15 s interval must not stack requests behind a
    // slow response (the `agentStore.ts` pattern).
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    try {
      const next = await listNetworkRequests(agentId);
      setData(next);
      setError(undefined);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load the pending requests.');
    } finally {
      inFlight.current = false;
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

  const decide = async (chunkId: string, decision: 'approve' | 'reject', reason?: string) => {
    setBusyChunkId(chunkId);
    setIsDeciding(true);
    try {
      const next =
        decision === 'approve'
          ? await approveNetworkRequest(agentId, chunkId)
          : await rejectNetworkRequest(agentId, chunkId, reason);
      // The decision response is computed locally by the backend from the
      // fetched set minus the decided chunk — adopt it without a refetch.
      setData(next);
      setError(undefined);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'network_request_stale') {
        // The chunk changed since it was loaded — refetch so the list shows
        // the live inputs; the fixed copy explains the remedy.
        setError(NETWORK_REQUEST_STALE_MESSAGE);
        setReloadKey((k) => k + 1);
        return false;
      }
      setError(mapNetworkRequestError(err));
      return false;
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
    const ok = await decide(
      chunkId,
      'reject',
      rejectReason.trim() === '' ? undefined : rejectReason.trim(),
    );
    if (ok) {
      setRejectTarget(undefined);
      setRejectReason('');
      setRejectError(undefined);
    } else {
      setRejectError(error);
    }
  };

  if (error !== undefined && data === undefined) {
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
        {error}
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
      {error !== undefined && <Alert variant="danger" isInline isLiveRegion title={error} />}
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
                      </DataListCell>,
                      <DataListCell key="evidence" width={2}>
                        <Content component={ContentVariants.small}>
                          {req.hitCount} hits ·{' '}
                          <Timestamp date={new Date(req.lastSeen ?? req.firstSeen ?? Date.now())} />
                        </Content>
                        {/* The prover text renders verbatim, never collapsed —
                            a flagged chunk is impossible to miss (ADR-012). */}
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
                      admin={admin}
                      busy={busyChunkId === req.chunkId}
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
            <TextInput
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

// The Approve button plus its blocked-host gating: a non-admin approving a
// blocked host is refused by the backend (invariant 8); the disabled button
// explains why through a sibling-ref Tooltip (never child-cloning — the
// `AgentAllowedHostsSection` pattern).
function ApproveAction({
  chunkId,
  blocked,
  admin,
  busy,
  onApprove,
}: {
  chunkId: string;
  blocked: boolean;
  admin: boolean;
  busy: boolean;
  onApprove: (chunkId: string) => Promise<void>;
}) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const disabled = blocked && !admin;
  const button = (
    <Button
      variant="primary"
      isDisabled={disabled || busy}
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
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the focusable wrapper is the only way keyboard users can reach the reason — PF renders a disabled inner button for a blocked host, which has no focus path (the AgentAllowedHostsSection pattern).
        tabIndex={0}
      >
        {button}
      </span>
      <Tooltip
        triggerRef={triggerRef}
        content="Only an administrator can approve a host blocked by the network policy."
      />
    </>
  );
}
