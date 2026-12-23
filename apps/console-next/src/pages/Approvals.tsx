/**
 * Approvals (#659) — the pending network requests across every agent the
 * user can see, in one place. The sidebar badge and the Home count link
 * here: one poll per agent (`useNetworkRequests`), the shared endpoint text
 * and refusal copy from client-logic, decisions through the same path as the
 * in-settings list. Nothing here decides authorization (invariant 8 —
 * presentation only; the backend refuses). M43 (#640 GitHub access requests)
 * plugs into this surface.
 */
import { agentsWithPending, totalPendingApprovals } from '@agents-jukebox/client-logic/approvals';
import { useNetworkRequests } from '@agents-jukebox/client-logic/useNetworkRequests';
import {
  approveGate,
  endpointText,
  unsupportedText,
} from '@agents-jukebox/client-logic/networkRequestView';
import type { AgentSummary, NetworkRequest } from '@agents-jukebox/shared';
import type { ReactElement } from 'react';
import { useSession } from '../auth/AuthGate';
import { useAgentsContext } from '../data/agents';
import { formatWhen } from '../lib/format';

function PendingRequestRow({
  request,
  admin,
  busy,
  onApprove,
  onReject,
}: {
  request: NetworkRequest;
  admin: boolean;
  busy: boolean;
  onApprove: () => void;
  onReject: () => void;
}): ReactElement {
  const gate = approveGate(
    {
      blockedByPolicy: request.blockedByPolicy,
      unsupported: request.unsupportedHosts.length > 0,
      unapprovableFields: request.unapprovableFields,
    },
    admin,
  );
  return (
    <div className="file-section">
      <h4>
        {request.ruleName} <span className="tag">{request.origin}</span>
      </h4>
      <p>
        {request.binary} · {endpointText(request)}
      </p>
      <p className="muted">
        Rule name {request.ruleName} · {request.hitCount} hit{request.hitCount === 1 ? '' : 's'}
        {request.lastSeen === null ? '' : ` · last seen ${formatWhen(request.lastSeen)}`}
      </p>
      {request.rationale === '' ? null : <p className="muted">Why: {request.rationale}</p>}
      {request.blockedByPolicy ? (
        <p className="preview-notice" role="note">
          Blocked by the administrator's network policy: {request.blockedHosts.join(', ')}. Only an
          administrator can approve this request.
        </p>
      ) : null}
      {request.unsupportedHosts.length > 0 ? (
        <p className="preview-notice" role="note">
          The console cannot put {unsupportedText(request)} in a network policy (for example an IP
          address), so the request cannot be approved.
        </p>
      ) : null}
      {request.unapprovableFields.length > 0 ? (
        <p className="preview-notice" role="note">
          The proposal carries {request.unapprovableFields.join(', ')} — the console cannot
          represent them in a network policy, so the request cannot be approved.
        </p>
      ) : null}
      <div className="preview-toolbar">
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={gate.disabled || busy}
          title={gate.reason}
          onClick={onApprove}
        >
          Approve
        </button>
        <button
          type="button"
          className="btn btn-danger btn-small"
          disabled={busy}
          onClick={onReject}
        >
          Deny
        </button>
      </div>
    </div>
  );
}

/** One per agent with pending rows. Hooks cannot be conditional, so each
 *  agent mounts its own copy of the poll. */
function AgentRequests({ agent, admin }: { agent: AgentSummary; admin: boolean }): ReactElement {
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
  } = useNetworkRequests(agent.id);
  const requests = data?.requests ?? [];

  return (
    <section className="approval-group" aria-label={`Requests for ${agent.name}`}>
      <h2 className="approval-group-title">
        {agent.name}
        {data !== undefined ? (
          <span className="muted"> · {data.pendingCount} pending</span>
        ) : null}
      </h2>
      {loadError === undefined ? null : (
        <div className="error-banner" role="alert">
          {loadError}{' '}
          <button type="button" className="btn btn-quiet btn-small" onClick={refresh}>
            Retry
          </button>
        </div>
      )}
      {decisionError === undefined ? null : (
        <div className="error-banner" role="alert">
          {decisionError}
        </div>
      )}
      {policyNote === undefined ? null : (
        <p className="preview-notice" role="status">
          {policyNote.origin === 'advisor'
            ? 'The proposal was recorded, but it came from the in-sandbox policy advisor and does not open the host yet.'
            : `The rule is live now; the administrator's policy still blocks ${policyNote.blockedHosts.join(', ') || 'the host'}, so the next configuration change closes it again.`}
        </p>
      )}
      {data !== undefined && !data.sandboxPresent ? (
        <p className="muted">Start the agent to see its pending requests.</p>
      ) : null}
      {data !== undefined && data.sandboxPresent && requests.length === 0 ? (
        <p className="muted">No pending requests.</p>
      ) : null}
      {requests.map((request) => (
        <PendingRequestRow
          key={request.chunkId}
          request={request}
          admin={admin}
          busy={busyChunkId === request.chunkId || isDeciding}
          onApprove={() => void approve(request.chunkId)}
          onReject={() => void reject(request.chunkId)}
        />
      ))}
    </section>
  );
}

export function Approvals(): ReactElement {
  const { user } = useSession();
  const { agents, loading } = useAgentsContext();
  const isAdministrator = user.roles.includes('admin');
  // The projected counts decide which polls mount. An agent with a stale 0 is
  // omitted; the projection catches up on the next agents refresh.
  const pending = agentsWithPending(agents);
  const total = totalPendingApprovals(agents);

  return (
    <div className="home approvals-page">
      <h2>Pending approvals</h2>
      <p className="muted">
        Approvals for network access requested by your agents. They appear here when a connection
        is denied.{' '}
        {isAdministrator
          ? 'As an administrator you can approve hosts blocked by the network policy.'
          : 'Hosts blocked by the network policy need an administrator to approve them.'}
      </p>
      <p className="muted">
        The policy advisor is on: agents may ask for network access; every proposal needs manual
        approval, and approving it is what opens a host. A proposal sent through the in-sandbox API
        is recorded but does not take effect yet.
      </p>
      {loading && agents.length === 0 ? <p className="muted">Loading agents…</p> : null}
      {!loading && pending.length === 0 ? (
        <p className="muted">Nothing pending right now.</p>
      ) : null}
      {pending.length > 0 ? (
        <p className="muted">{total} request{total === 1 ? '' : 's'} waiting for an answer.</p>
      ) : null}
      {pending.map((agent) => (
        <AgentRequests key={agent.id} agent={agent} admin={isAdministrator} />
      ))}
    </div>
  );
}
