/**
 * The agent's setup status (#522): whether every required connection is
 * satisfied and, when not, which items remain — names and kinds only, never a
 * value. Credential entry stays in the classic console.
 */
import { getAgentSetup } from '@agents-jukebox/client-logic/agentApi';
import { mapSessionError } from '@agents-jukebox/client-logic/sessionApi';
import type { AgentSetupMissingItem } from '@agents-jukebox/shared';
import { type ReactElement, useEffect, useState } from 'react';

const KIND_COPY: Record<AgentSetupMissingItem['kind'], string> = {
  connection: 'A connection still needs to be configured',
  binding: 'A binding still needs to be resolved',
  provider: 'A provider could not be attached',
  'shared-provider': 'A shared provider still needs to be attached',
  'network-opening': 'A network opening still needs approval',
  hosts: 'Additional hosts still need approval',
  start: 'The agent has not started yet',
};

function itemLabel(item: AgentSetupMissingItem): string {
  const base = KIND_COPY[item.kind];
  if (item.kind === 'hosts' || item.kind === 'network-opening') {
    return item.host === undefined ? base : `${base}: ${item.host}`;
  }
  const name = item.sharedProvider ?? item.bindingRef ?? item.name;
  return name === undefined || name === '' ? `${base}.` : `${base}: ${name}`;
}

export interface SetupPanelProps {
  agentId: string;
}

export function SetupPanel({ agentId }: SetupPanelProps): ReactElement {
  const [state, setState] = useState<
    | { phase: 'loading' }
    | { phase: 'error'; message: string }
    | { phase: 'ready' }
    | { phase: 'missing'; items: AgentSetupMissingItem[] }
  >({ phase: 'loading' });
  const [nonce, setNonce] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: nonce is a deliberate refetch trigger the body never reads.
  useEffect(() => {
    let cancelled = false;
    setState({ phase: 'loading' });
    void getAgentSetup(agentId)
      .then((response) => {
        if (cancelled) return;
        setState(
          response.ready ? { phase: 'ready' } : { phase: 'missing', items: response.missing },
        );
      })
      .catch((err: unknown) => {
        if (!cancelled) setState({ phase: 'error', message: mapSessionError(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, nonce]);

  return (
    <div>
      {state.phase === 'loading' ? <p className="muted">Checking the setup…</p> : null}
      {state.phase === 'error' ? (
        <div className="error-banner" role="alert">
          {state.message}
        </div>
      ) : null}
      {state.phase === 'ready' ? (
        <p className="setup-ok">Every required connection is satisfied.</p>
      ) : null}
      {state.phase === 'missing' ? (
        <ul className="setup-list">
          {state.items.map((item) => (
            <li key={`${item.kind}:${item.name}`}>{itemLabel(item)}</li>
          ))}
        </ul>
      ) : null}
      <p>
        <button
          type="button"
          className="btn btn-quiet btn-small"
          onClick={() => setNonce((value) => value + 1)}
        >
          Refresh
        </button>{' '}
        <a className="btn btn-quiet btn-small" href={`/agents/${encodeURIComponent(agentId)}`}>
          Continue in the classic console
        </a>
      </p>
    </div>
  );
}
