/**
 * Inline approvals (#360, M24) — every approval belongs where the user is
 * looking. One component, two sources: a harness `permission` item from the
 * session stream, and a pending network rule from the existing review API.
 * The backend decides who may approve what and answers every call itself
 * (invariant 8): this component only reflects the decidable state it is
 * given — the session admin flag and the pending row's server-computed
 * fields — and never computes permission.
 *
 * Permission descriptions and network prover text are conversation content:
 * they render as plain text here, never in a toast, a notification or
 * browser storage. The choice is not rendered optimistically: another user
 * may have decided first, so the prompt waits for the stream's `decided`
 * event (a 409 shows the already-answered copy and reconnects the stream
 * from the last seq, so the winner's `decided` event is replayed; 404/other
 * failures keep the copy and the lock).
 *
 * Network approvals reuse the Configuration tab's path — one poller per
 * mounted conversation through `useNetworkRequests`; the endpoint text and
 * refusal copy come from `@agents-jukebox/client-logic/networkRequestView`,
 * the PatternFly Approve action from `components/networkRequestView.tsx`. A
 * pending proposal that came through the in-sandbox policy-advisor API is
 * advisory (upstream ai-openshell/openshell#6212): it is shown with the
 * Administration screen's wording, and after a decision the shared
 * `NetworkDecisionNote` says that an advisor proposal was recorded but does
 * not take effect — never that the rule is live.
 */

import { ApiError } from '@agents-jukebox/client-logic/api';
import {
  ADVISOR_ADVISORY,
  endpointText,
  unsupportedText,
} from '@agents-jukebox/client-logic/networkRequestView';
import { decidePermission, mapSessionError } from '@agents-jukebox/client-logic/sessionApi';
import { useNetworkRequests } from '@agents-jukebox/client-logic/useNetworkRequests';
import type { ChatPermissionItem } from '@agents-jukebox/client-logic/viewModel';
import {
  type NetworkRequest,
  PERMISSION_OPTIONS,
  type PermissionOption,
} from '@agents-jukebox/shared';
import { Alert, Button, Content, ContentVariants, Flex, Label } from '@patternfly/react-core';
import { type ReactElement, useContext, useEffect, useRef, useState } from 'react';
import { ApproveAction, NetworkDecisionNote } from '../components/networkRequestView';
import { AuthContext } from '../contexts/AuthContext';

const PERMISSION_OPTION_TEXT: Record<PermissionOption, string> = {
  allow_once: 'Allow once',
  allow_session: 'Allow for this session',
  deny: 'Deny',
};

const DECISION_TEXT: Record<PermissionOption, string> = {
  allow_once: 'Allowed once',
  allow_session: 'Allowed for this session',
  deny: 'Denied',
};

interface PermissionPromptProps {
  kind: 'permission';
  item: ChatPermissionItem;
  agentId: string;
  sessionId: string;
  /** Recovers the winner's `decided` event after a 409 already-answered. */
  onPermissionConflict?: () => void;
}

interface NetworkPromptProps {
  kind: 'network';
  request: NetworkRequest;
  admin: boolean;
  busy: boolean;
  locked: boolean;
  onApprove: (chunkId: string) => Promise<void>;
  onReject: (chunkId: string) => void;
}

export type ApprovalPromptProps = PermissionPromptProps | NetworkPromptProps;

// The decider's display name when the event carries one; events stored
// before #360's fix (or an empty username) fall back to the subject.
function deciderName(item: ChatPermissionItem): string | undefined {
  if (item.decidedByName !== undefined && item.decidedByName !== '') {
    return item.decidedByName;
  }
  if (item.decidedBy !== undefined && item.decidedBy !== '') {
    return item.decidedBy;
  }
  return undefined;
}

function PermissionPrompt({
  item,
  agentId,
  sessionId,
  onPermissionConflict,
}: Omit<PermissionPromptProps, 'kind'>): ReactElement {
  // The option whose POST is in flight; kept set after a success so the
  // buttons stay disabled until the stream's `decided` event replaces this
  // prompt. A terminal failure (already decided / gone) also stays locked.
  const [sending, setSending] = useState<PermissionOption | undefined>(undefined);
  const [failure, setFailure] = useState<{ message: string; terminal: boolean } | undefined>(
    undefined,
  );

  // A 409 catch runs in the click's closure. When the winner's `decided`
  // event already arrived, the fold moved the request out of the pending
  // list and MessageList unmounted this prompt (the outcome renders from
  // history) — reconnecting would only repeat the backlog GET.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (item.state === 'decided') {
    const decision = item.decision;
    const decider = deciderName(item);
    return (
      <Flex
        className="aj-chat-approval-outcome"
        spaceItems={{ default: 'spaceItemsSm' }}
        alignItems={{ default: 'alignItemsCenter' }}
        aria-label="Approval outcome"
      >
        <Label color={decision === 'deny' ? 'red' : decision === undefined ? 'grey' : 'green'}>
          {decision === undefined ? 'Decided' : DECISION_TEXT[decision]}
        </Label>
        {decider !== undefined ? (
          <Content component={ContentVariants.small}>Decided by {decider}</Content>
        ) : null}
      </Flex>
    );
  }
  if (item.state === 'expired') {
    return <Label color="grey">Expired</Label>;
  }

  const offered =
    item.options !== undefined && item.options.length > 0 ? item.options : PERMISSION_OPTIONS;
  const locked = sending !== undefined || failure?.terminal === true;

  const answer = async (option: PermissionOption): Promise<void> => {
    setSending(option);
    setFailure(undefined);
    try {
      // The durable decision; the `decided` event on the stream is the
      // outcome this prompt renders.
      await decidePermission(agentId, sessionId, item.requestId, option);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      setSending(undefined);
      setFailure({
        message: mapSessionError(err),
        terminal: code === 'permission_already_decided' || code === 'permission_request_not_found',
      });
      // The winner's `decided` event may not have arrived on the live
      // stream yet; reconnecting replays the backlog from the last seq. A
      // 404 (request gone) has no event to recover, and a prompt the fold
      // already replaced has nothing left to replay.
      if (code === 'permission_already_decided' && mountedRef.current) {
        onPermissionConflict?.();
      }
    }
  };

  return (
    <>
      <Alert
        className="aj-chat-approval"
        variant="warning"
        isInline
        title="The agent is waiting for approval"
      >
        {item.description !== undefined ? (
          <Content component={ContentVariants.p}>{item.description}</Content>
        ) : null}
        <Flex spaceItems={{ default: 'spaceItemsSm' }} className="pf-v6-u-mt-sm">
          {offered.map((option) => (
            <Button
              key={option}
              variant={option === 'deny' ? 'secondary' : 'primary'}
              isDanger={option === 'deny'}
              isDisabled={locked}
              onClick={() => void answer(option)}
            >
              {PERMISSION_OPTION_TEXT[option]}
            </Button>
          ))}
        </Flex>
        {sending !== undefined ? (
          <Content component={ContentVariants.small} className="pf-v6-u-mt-sm">
            Waiting for the decision…
          </Content>
        ) : null}
      </Alert>
      {failure !== undefined ? (
        <Alert variant="danger" isInline isLiveRegion title={failure.message} />
      ) : null}
    </>
  );
}

function NetworkPrompt({
  request,
  admin,
  busy,
  locked,
  onApprove,
  onReject,
}: Omit<NetworkPromptProps, 'kind'>): ReactElement {
  return (
    <Alert
      className="aj-chat-approval"
      variant="warning"
      isInline
      title={`Network access request: ${endpointText(request)}`}
      aria-label={`Network access request ${request.ruleName}`}
    >
      <Label isCompact>{request.origin === 'denial' ? 'Denied' : 'Policy advisor'}</Label>
      {request.origin === 'advisor' ? (
        <Content component={ContentVariants.small} className="pf-v6-u-mt-sm">
          Advisory: {ADVISOR_ADVISORY}
        </Content>
      ) : null}
      {request.binary !== '' ? (
        <Content component={ContentVariants.small}>binary: {request.binary}</Content>
      ) : null}
      {request.blockedByPolicy ? (
        <Label
          color="red"
          aria-label={`${request.blockedHosts.join(', ')} blocked by administrator policy`}
        >
          Blocked by administrator policy: {request.blockedHosts.join(', ')}
        </Label>
      ) : null}
      {request.unsupportedHosts.length > 0 ? (
        <Label color="red" aria-label={`${unsupportedText(request)} cannot be approved`}>
          {`The console cannot put ${unsupportedText(request)} in a network policy (for example an IP address), so the request cannot be approved.`}
        </Label>
      ) : null}
      {request.unapprovableFields.length > 0 ? (
        <Label
          color="orange"
          aria-label={`the proposal carries ${request.unapprovableFields.join(', ')}, which cannot be approved`}
        >
          {`Cannot be approved: the proposal carries ${request.unapprovableFields.join(', ')}`}
        </Label>
      ) : null}
      {request.rationale !== '' ? (
        <Content component={ContentVariants.small}>Justification: {request.rationale}</Content>
      ) : null}
      {request.securityNotes !== '' ? (
        <Content component={ContentVariants.small}>Security notes: {request.securityNotes}</Content>
      ) : null}
      {request.validationResult !== '' ? (
        <Content component={ContentVariants.small}>Validation: {request.validationResult}</Content>
      ) : null}
      {request.applicationError !== '' ? (
        <Content component={ContentVariants.small}>
          Application error: {request.applicationError}
        </Content>
      ) : null}
      <Flex spaceItems={{ default: 'spaceItemsSm' }} className="pf-v6-u-mt-sm">
        <ApproveAction
          chunkId={request.chunkId}
          blocked={request.blockedByPolicy}
          unsupported={request.unsupportedHosts.length > 0}
          unapprovableFields={request.unapprovableFields}
          admin={admin}
          busy={busy}
          locked={locked}
          onApprove={onApprove}
        />
        <Button
          variant="secondary"
          isDanger
          isDisabled={busy || locked}
          onClick={() => onReject(request.chunkId)}
        >
          Reject
        </Button>
      </Flex>
    </Alert>
  );
}

export function ApprovalPrompt(props: ApprovalPromptProps): ReactElement {
  return props.kind === 'permission' ? (
    <PermissionPrompt
      item={props.item}
      agentId={props.agentId}
      sessionId={props.sessionId}
      onPermissionConflict={props.onPermissionConflict}
    />
  ) : (
    <NetworkPrompt
      request={props.request}
      admin={props.admin}
      busy={props.busy}
      locked={props.locked}
      onApprove={props.onApprove}
      onReject={props.onReject}
    />
  );
}

/**
 * The pending network rules for one conversation, at the end of the message
 * list. One poller per mount (`useNetworkRequests`); the admin gate is the
 * session flag (`AuthContext.isAdmin`, read directly so the chat needs no
 * prop threading) — the backend still enforces on every call.
 *
 * `onContentChange` reports whether this section renders anything (a pending
 * rule, a load failure, a decision notice or the ceiling note) so the pane can
 * keep its "No messages yet" empty state off: network rules are per-agent,
 * not per-session, so a fresh session may hold nothing but a prompt.
 */
export function NetworkApprovals({
  agentId,
  onContentChange,
}: {
  agentId: string;
  onContentChange?: (hasContent: boolean) => void;
}): ReactElement | null {
  const auth = useContext(AuthContext);
  const admin = auth?.isAdmin ?? false;
  const {
    data,
    loadError,
    decisionError,
    busyChunkId,
    isDeciding,
    policyNote,
    approve,
    reject,
    refresh,
  } = useNetworkRequests(agentId);

  const requests = data?.requests ?? [];
  // Mirrors the return-null condition below, so the reported value and the
  // rendered output cannot disagree.
  const hasContent =
    (loadError !== undefined && data === undefined) ||
    requests.length > 0 ||
    decisionError !== undefined ||
    policyNote !== undefined;
  useEffect(() => {
    onContentChange?.(hasContent);
  }, [onContentChange, hasContent]);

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

  if (!hasContent) {
    return null;
  }

  const approveRequest = async (chunkId: string): Promise<void> => {
    await approve(chunkId);
  };
  const rejectRequest = (chunkId: string): void => {
    void reject(chunkId);
  };

  return (
    <Flex direction={{ default: 'column' }} spaceItems={{ default: 'spaceItemsMd' }}>
      {policyNote !== undefined ? <NetworkDecisionNote note={policyNote} /> : null}
      {decisionError !== undefined ? (
        <Alert variant="danger" isInline isLiveRegion title={decisionError} />
      ) : null}
      {requests.map((request) => (
        <ApprovalPrompt
          key={request.chunkId}
          kind="network"
          request={request}
          admin={admin}
          busy={busyChunkId === request.chunkId}
          locked={isDeciding}
          onApprove={approveRequest}
          onReject={rejectRequest}
        />
      ))}
    </Flex>
  );
}
