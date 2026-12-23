/**
 * Shared providers section (#92, console-next #654) — one agent's attached
 * shared providers. Own-data effect, `canManage`-gated actions
 * (presentation-only gating — the backend enforces), the attach picker writes
 * the replace-set and the PUT bumps `configVersion`, so `onChanged` can
 * re-read the saved configuration. A chip's remove and an attach both PUT
 * the full new set. The credential value never passes through the console —
 * the sandbox references the provider by name.
 *
 * Note on the credentialed-L4 refusal: the attach itself answers 200; the
 * gateway refuses the credentialed host only at the next create leg (an
 * absent sandbox's start, or a recreate), with `credential_rule_l4_only`
 * (see `docs/architecture/deployment.md § Credentialed hosts and L4-only
 * rules`). This section never claims pre-flight admission.
 */
import {
  getAgentSharedProviders,
  putAgentSharedProviders,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import { mapSharedProviderError } from '@agents-jukebox/client-logic/sharedProviderErrors';
import type { SharedProviderSummary } from '@agents-jukebox/shared';
import { type ReactElement, useEffect, useState } from 'react';

export interface AgentSharedProvidersSectionProps {
  agentId: string;
  canManage: boolean;
  /** Fired after a successful attach/detach: the PUT bumps `configVersion`
   *  server-side, so the tab's restart banner can go stale. */
  onChanged?: () => void;
}

export function AgentSharedProvidersSection({
  agentId,
  canManage,
  onChanged,
}: AgentSharedProvidersSectionProps): ReactElement {
  const [attached, setAttached] = useState<SharedProviderSummary[] | undefined>(undefined);
  const [available, setAvailable] = useState<SharedProviderSummary[]>([]);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setListError(undefined);
    const load = async (): Promise<void> => {
      try {
        const response = await getAgentSharedProviders(agentId);
        if (!cancelled) {
          setAttached(response.attached);
          setAvailable(response.available);
        }
      } catch (err) {
        if (!cancelled) {
          setListError(
            err instanceof ApiError ? err.message : 'Failed to load the shared providers.',
          );
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [agentId, reloadKey]);

  const refresh = (): void => {
    setReloadKey((k) => k + 1);
  };

  const replaceSet = async (providerNames: string[]): Promise<void> => {
    setIsSubmitting(true);
    setActionError(undefined);
    try {
      const response = await putAgentSharedProviders(agentId, providerNames);
      setAttached(response.attached);
      setAvailable(response.available);
      onChanged?.();
    } catch (err) {
      setActionError(mapSharedProviderError(err));
      refresh();
    } finally {
      setIsSubmitting(false);
    }
  };

  if (listError !== undefined) {
    return (
      <div className="error-banner" role="alert">
        Could not load the shared providers: {listError}{' '}
        <button type="button" className="btn btn-quiet btn-small" onClick={refresh}>
          Retry
        </button>
      </div>
    );
  }

  if (attached === undefined) {
    return <p className="muted">Loading shared providers…</p>;
  }

  const attachedNames = attached.map((provider) => provider.providerName);

  return (
    <div>
      <p className="muted">
        Providers an administrator registered for this agent's harness. The credential value never
        passes through the console — the sandbox references the provider by name. Attaching answers
        200 even when the gateway would refuse the host: a credentialed host the gateway is not
        configured to inspect (an L4-only rule) is refused at the next create leg — a start of an
        absent sandbox, or a recreate — with a deployment-configuration remedy, not at this step.
      </p>
      {actionError ? (
        <div className="error-banner" role="alert">
          {actionError}
        </div>
      ) : null}

      {attached.length === 0 ? (
        <p className="muted">No shared providers are attached to this agent.</p>
      ) : (
        <ul className="cred-host-chips" aria-label="Attached shared providers">
          {attached.map((provider) => (
            <li key={provider.providerName} className="file-chip">
              {provider.displayName}
              {canManage ? (
                <button
                  type="button"
                  className="btn btn-quiet btn-small"
                  aria-label={`Detach ${provider.displayName}`}
                  disabled={isSubmitting}
                  onClick={() =>
                    void replaceSet(attachedNames.filter((name) => name !== provider.providerName))
                  }
                >
                  Detach
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {canManage ? (
        <div className="picker">
          <button
            type="button"
            className="btn btn-quiet btn-small"
            aria-expanded={isPickerOpen}
            aria-controls="shared-provider-picker"
            disabled={isSubmitting}
            onClick={() => setIsPickerOpen((open) => !open)}
          >
            Attach a shared provider
          </button>
          {isPickerOpen ? (
            <ul
              id="shared-provider-picker"
              className="picker-menu"
              aria-label="Available shared providers"
            >
              {available.length === 0 ? (
                <li className="muted">No more shared providers are available for this harness</li>
              ) : (
                available.map((provider) => (
                  <li key={provider.providerName}>
                    <button
                      type="button"
                      className="picker-item"
                      onClick={() => {
                        setIsPickerOpen(false);
                        void replaceSet([...attachedNames, provider.providerName]);
                      }}
                    >
                      {provider.displayName}
                    </button>
                  </li>
                ))
              )}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
