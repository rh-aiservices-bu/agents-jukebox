/**
 * Pending network requests (#522): one row per draft chunk with the shared
 * hook's 15 s poll and decision path. Approve is disabled whenever the console
 * cannot compose the rule (a blocked host, an unsupported host, or a proposal
 * carrying fields outside the composer's shape) — the backend refuses those in
 * every case (invariant 8). Deny is always available.
 */
import {
  approveGate,
  endpointText as endpointsText,
  refusalReason,
} from '@agents-jukebox/client-logic/networkRequestView';
import { useNetworkRequests } from '@agents-jukebox/client-logic/useNetworkRequests';
import type { ReactElement } from 'react';
import { useSession } from '../auth/AuthGate';

export interface NetworkRequestsProps {
  agentId: string;
}

export function NetworkRequests({ agentId }: NetworkRequestsProps): ReactElement {
  const { user } = useSession();
  const isAdministrator = user.roles.includes('admin');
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

  return (
    <div>
      <div className="preview-toolbar">
        <span className="muted">
          {data === undefined ? 'Loading…' : `${data.pendingCount} pending`}
        </span>
        <span className="grow" />
        <button type="button" className="btn btn-quiet btn-small" onClick={refresh}>
          Refresh
        </button>
      </div>
      {loadError === undefined ? null : (
        <div className="error-banner" role="alert">
          {loadError}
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
      {data !== undefined && requests.length === 0 ? (
        <p className="muted">No pending requests.</p>
      ) : null}
      {requests.map((request) => {
        const reason = refusalReason(request);
        const gate = approveGate(
          {
            blockedByPolicy: request.blockedByPolicy,
            unsupported: request.unsupportedHosts.length > 0,
            unapprovableFields: request.unapprovableFields,
          },
          isAdministrator,
        );
        const busy = busyChunkId === request.chunkId || isDeciding;
        return (
          <div className="file-section" key={request.chunkId}>
            <h4>
              {request.ruleName} <span className="tag">{request.origin}</span>
            </h4>
            <p>
              {request.binary} · {endpointsText(request)}
            </p>
            <p className="muted">
              Rule name {request.ruleName} · {request.hitCount} hit
              {request.hitCount === 1 ? '' : 's'}
            </p>
            {reason === null ? null : (
              <p className="preview-notice" role="note">
                {reason}
              </p>
            )}
            <div className="preview-toolbar">
              <button
                type="button"
                className="btn btn-primary btn-small"
                disabled={gate.disabled || busy}
                title={gate.reason}
                onClick={() => void approve(request.chunkId)}
              >
                Approve
              </button>
              <button
                type="button"
                className="btn btn-danger btn-small"
                disabled={busy}
                onClick={() => void reject(request.chunkId)}
              >
                Deny
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
