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
 * event (a 409 shows the already-answered copy).
 *
 * Network approvals reuse the Configuration tab's path — one poller per
 * mounted conversation through `useNetworkRequests`, the shared endpoint
 * text and Approve gating from `components/networkRequestView.tsx`. A
 * proposal that came through the in-sandbox policy-advisor API is advisory
 * (upstream ai-openshell/openshell#6212): it is shown with the
 * Administration screen's wording and never presented as an effective
 * approval.
 */
import {
  type NetworkRequest,
  PERMISSION_OPTIONS,
  type PermissionOption,
} from '@agents-jukebox/shared';
import { Alert, Button, Content, ContentVariants, Flex, Label } from '@patternfly/react-core';
import { type ReactElement, useContext, useEffect, useState } from 'react';
import {
  ApproveAction,
  endpointText,
  PolicyCeilingNote,
  unsupportedText,
} from '../components/networkRequestView';
import { AuthContext } from '../contexts/AuthContext';
import { ApiError } from '../lib/api';
import { decidePermission, mapSessionError } from '../lib/sessionApi';
import { useNetworkRequests } from '../lib/useNetworkRequests';
import type { ChatPermissionItem } from './viewModel';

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

// The Administration screen's advisory sentence (#393): a proposal sent
// through the in-sandbox API is recorded but does not take effect yet.
const ADVISOR_ADVISORY =
  'A proposal sent through the in-sandbox API is recorded but does not take effect yet (upstream ai-openshell/openshell#6212). Approving a denial draft is what opens a host.';

interface PermissionPromptProps {
  kind: 'permission';
  item: ChatPermissionItem;
  agentId: string;
  sessionId: string;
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

function PermissionPrompt({
  item,
  agentId,
  sessionId,
}: Omit<PermissionPromptProps, 'kind'>): ReactElement {
  // The option whose POST is in flight; kept set after a success so the
  // buttons stay disabled until the stream's `decided` event replaces this
  // prompt. A terminal failure (already decided / gone) also stays locked.
  const [sending, setSending] = useState<PermissionOption | undefined>(undefined);
  const [failure, setFailure] = useState<{ message: string; terminal: boolean } | undefined>(
    undefined,
  );

  if (item.state === 'decided') {
    const decision = item.decision;
    return (
      <Flex
        spaceItems={{ default: 'spaceItemsSm' }}
        alignItems={{ default: 'alignItemsCenter' }}
        aria-label="Approval outcome"
      >
        <Label color={decision === 'deny' ? 'red' : decision === undefined ? 'grey' : 'green'}>
          {decision === undefined ? 'Decided' : DECISION_TEXT[decision]}
        </Label>
        {item.decidedBy !== undefined ? (
          <Content component={ContentVariants.small}>Decided by {item.decidedBy}</Content>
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
    }
  };

  return (
    <>
      <Alert variant="warning" isInline title="The agent is waiting for approval">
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
    <PermissionPrompt item={props.item} agentId={props.agentId} sessionId={props.sessionId} />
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
      {policyNote !== undefined ? <PolicyCeilingNote note={policyNote} /> : null}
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
