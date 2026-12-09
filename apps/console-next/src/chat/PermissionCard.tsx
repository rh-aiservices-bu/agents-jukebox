/** One harness approval (#522). The offered options are rendered exactly as
 *  the event carries them (default: allow once / allow for this session /
 *  deny — never a permanent allow). No optimistic decision: the outcome
 *  arrives as the stream's `decided` event; a 409 already-answered maps and
 *  reconnects the stream so the winner's event is replayed. */

import { ApiError } from '@agents-jukebox/client-logic/api';
import { decidePermission, mapSessionError } from '@agents-jukebox/client-logic/sessionApi';
import type { ChatPermissionItem } from '@agents-jukebox/client-logic/viewModel';
import type { PermissionOption } from '@agents-jukebox/shared';
import { type ReactElement, useEffect, useRef, useState } from 'react';

export const PERMISSION_OPTION_TEXT: Record<PermissionOption, string> = {
  allow_once: 'Allow once',
  allow_session: 'Allow for this session',
  deny: 'Deny',
};

const DECISION_TEXT: Record<PermissionOption, string> = {
  allow_once: 'Allowed once',
  allow_session: 'Allowed for this session',
  deny: 'Denied',
};

export interface PermissionCardProps {
  item: ChatPermissionItem;
  agentId: string;
  sessionId: string;
  onConflict: () => void;
}

function deciderName(item: ChatPermissionItem): string | undefined {
  if (item.decidedByName !== undefined && item.decidedByName !== '') return item.decidedByName;
  if (item.decidedBy !== undefined && item.decidedBy !== '') return item.decidedBy;
  return undefined;
}

export function PermissionCard({
  item,
  agentId,
  sessionId,
  onConflict,
}: PermissionCardProps): ReactElement {
  const [sending, setSending] = useState<PermissionOption | undefined>(undefined);
  const [failure, setFailure] = useState<{ message: string; terminal: boolean } | undefined>(
    undefined,
  );
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  if (item.state === 'decided') {
    const decider = deciderName(item);
    return (
      <div className="row-folded">
        <span className="ok" aria-hidden="true">
          ✓
        </span>
        {item.decision === undefined ? 'Decided' : DECISION_TEXT[item.decision]}
        {decider === undefined ? null : <span className="muted">by {decider}</span>}
      </div>
    );
  }
  if (item.state === 'expired') {
    return <div className="row-folded">This approval request expired.</div>;
  }

  const offered =
    item.options !== undefined && item.options.length > 0
      ? item.options
      : (['allow_once', 'allow_session', 'deny'] as const);
  const locked = sending !== undefined || failure?.terminal === true;

  const answer = async (option: PermissionOption): Promise<void> => {
    setSending(option);
    setFailure(undefined);
    try {
      await decidePermission(agentId, sessionId, item.requestId, option);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      setSending(undefined);
      setFailure({
        message: mapSessionError(err),
        terminal: code === 'permission_already_decided' || code === 'permission_request_not_found',
      });
      if (code === 'permission_already_decided' && mounted.current) {
        onConflict();
      }
    }
  };

  return (
    <div className="approval">
      <h4>The agent is waiting for approval</h4>
      {item.description !== undefined ? <p>{item.description}</p> : null}
      <div className="approval-actions">
        {offered.map((option) => (
          <button
            key={option}
            type="button"
            className={option === 'deny' ? 'btn btn-danger btn-small' : 'btn btn-primary btn-small'}
            disabled={locked}
            onClick={() => void answer(option)}
          >
            {PERMISSION_OPTION_TEXT[option]}
          </button>
        ))}
      </div>
      {failure === undefined ? null : (
        <p className="warn-line" role="alert">
          {failure.message}
        </p>
      )}
    </div>
  );
}
