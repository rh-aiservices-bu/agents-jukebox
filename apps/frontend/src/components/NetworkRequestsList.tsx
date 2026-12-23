/**
 * Pending network requests (#111) — the review list inside #89's
 * Configuration tab. The gateway's pending draft chunks render as a
 * compact `DataList` (the `AgentSharingTab` row pattern, index-based
 * element ids — chunk ids may not be valid HTML id tokens); every prover
 * text field renders verbatim, never collapsed, so a flagged chunk is
 * impossible to miss.
 *
 * Owns only its markup: the fetch cycle and the decisions live in
 * `lib/useNetworkRequests.ts` (shared with the chat's inline approvals,
 * #360); the endpoint text and the Approve gating are shared through
 * `networkRequestView.tsx`. The hook keeps a 15 s poll with an in-flight
 * guard, adopts the backend's computed decision response without a refetch,
 * and guards a GET that resolves after a decision from overwriting it with
 * the pre-decision list.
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

import { useNetworkRequests } from '@agents-jukebox/client-logic/useNetworkRequests';
import {
  NETWORK_REQUEST_REASON_MAX_LENGTH,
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
} from '@patternfly/react-core';
import { useState } from 'react';
import { endpointText, unsupportedText } from '@agents-jukebox/client-logic/networkRequestView';
import { ApproveAction, NetworkDecisionNote } from './networkRequestView';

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

// One decision modal state (the DeleteAgentModal shape — the parent mounts
// it conditionally, so `isOpen` is always true).
interface RejectState {
  chunkId: string;
  ruleName: string;
}

export function NetworkRequestsList({ agentId, admin }: NetworkRequestsListProps) {
  const {
    data,
    loadError,
    decisionError,
    busyChunkId,
    isDeciding,
    policyNote,
    approve: decideApprove,
    reject,
    refresh,
  } = useNetworkRequests(agentId);
  const [rejectTarget, setRejectTarget] = useState<RejectState | undefined>(undefined);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState<string | undefined>(undefined);

  const approve = async (chunkId: string): Promise<void> => {
    await decideApprove(chunkId);
  };

  const confirmReject = async (): Promise<void> => {
    if (rejectTarget === undefined) {
      return;
    }
    const { chunkId } = rejectTarget;
    const result = await reject(
      chunkId,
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
          <Button variant="link" onClick={refresh}>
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
      {policyNote !== undefined && <NetworkDecisionNote note={policyNote} />}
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
