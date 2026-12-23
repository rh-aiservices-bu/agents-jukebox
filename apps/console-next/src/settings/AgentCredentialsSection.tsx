/**
 * Credentials section (#89, console-next #654): one agent's relayed credential
 * references. Owns its own data — a credential action must not re-fetch the
 * config document. No value control anywhere: `AgentCredential` carries no
 * value; the add/replace value lives only in `CredentialModal` (invariant 3).
 * M43 (#640 the GitHub grants list, #641 the token removal) adds its rows
 * here — the container is built for it.
 */
import {
  deleteAgentCredential,
  listAgentCredentials,
  mapCredentialError,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AgentCredential } from '@agents-jukebox/shared';
import { type ReactElement, useEffect, useState } from 'react';
import { CredentialModal, type CredentialModalMode } from './CredentialModal';

export interface AgentCredentialsSectionProps {
  agentId: string;
  canManage: boolean;
  /** Fired after a successful add/replace/remove: the writes bump
   *  `configVersion` server-side, so the tab's restart banner can go stale. */
  onChanged?: () => void;
}

type ModalState =
  | { kind: 'none' }
  | { kind: 'credential'; mode: CredentialModalMode }
  | { kind: 'confirm'; credential: AgentCredential };

export const PROFILE_OUT_OF_DATE_LABEL = 'Profile out of date';
export const PROFILE_OUT_OF_DATE_TOOLTIP =
  "The agent's harness profile changed and could not be refreshed. Replace the credential to re-enter its value.";

function ProfileOutOfDateMarker(): ReactElement {
  // The visible label stays the primary affordance; the sr-only text carries
  // the remedy for screen readers, so no interactive wrapper is needed.
  return (
    <span className="tag tag-warn" title={PROFILE_OUT_OF_DATE_TOOLTIP}>
      {PROFILE_OUT_OF_DATE_LABEL}
      <span className="sr-only">. {PROFILE_OUT_OF_DATE_TOOLTIP}</span>
    </span>
  );
}

export function AgentCredentialsSection({
  agentId,
  canManage,
  onChanged,
}: AgentCredentialsSectionProps): ReactElement {
  const [credentials, setCredentials] = useState<AgentCredential[] | undefined>(undefined);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [isDeleting, setIsDeleting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setListError(undefined);
    const load = async (): Promise<void> => {
      try {
        const rows = await listAgentCredentials(agentId);
        if (!cancelled) {
          setCredentials(rows);
        }
      } catch (err) {
        if (!cancelled) {
          setListError(err instanceof ApiError ? err.message : 'Failed to load the credentials.');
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

  const confirmRemove = async (): Promise<void> => {
    if (modal.kind !== 'confirm') {
      return;
    }
    const cred = modal.credential;
    setIsDeleting(true);
    try {
      await deleteAgentCredential(agentId, cred.id);
      setConfirmError(undefined);
      setModal({ kind: 'none' });
      refresh();
      onChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'credential_not_found') {
        // Already gone (another admin removed it) — refresh, no error.
        setConfirmError(undefined);
        setModal({ kind: 'none' });
        refresh();
        onChanged?.();
        return;
      }
      setConfirmError(mapCredentialError(err).form ?? 'Failed to remove the credential.');
    } finally {
      setIsDeleting(false);
    }
  };

  if (listError !== undefined) {
    return (
      <div className="error-banner" role="alert">
        Could not load the credentials: {listError}{' '}
        <button type="button" className="btn btn-quiet btn-small" onClick={refresh}>
          Retry
        </button>
      </div>
    );
  }

  if (credentials === undefined) {
    return <p className="muted">Loading credentials…</p>;
  }

  return (
    <div className="cred-section">
      {credentials.length === 0 ? (
        <p className="muted">
          No credentials yet. Credentials you add are relayed to the agent's sandbox by name and
          never stored here.
        </p>
      ) : (
        <ul className="cred-list" aria-label="Credentials">
          {credentials.map((cred) => (
            <li key={cred.id} className="cred-row">
              <span className="cred-name">
                <span className="cred-label">{cred.name}</span>
                {cred.needsReEntry === true ? <ProfileOutOfDateMarker /> : null}
                {cred.connectionId !== undefined ? (
                  <span className="tag">{cred.connectionId}</span>
                ) : null}
              </span>
              <code className="cred-env">{cred.envVar}</code>
              <span className="cred-hosts">
                {cred.hosts.map((host) => (
                  <span key={host} className="tag">
                    {host}
                  </span>
                ))}
              </span>
              <span className="cred-created muted">
                {new Date(cred.createdAt).toLocaleDateString()}
              </span>
              {canManage ? (
                <span className="cred-actions">
                  <button
                    type="button"
                    className="btn btn-quiet btn-small"
                    onClick={() =>
                      setModal({
                        kind: 'credential',
                        mode: { kind: 'replace', credential: cred },
                      })
                    }
                  >
                    Replace
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-small"
                    onClick={() => {
                      setConfirmError(undefined);
                      setModal({ kind: 'confirm', credential: cred });
                    }}
                  >
                    Remove
                  </button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {canManage ? (
        <div className="preview-toolbar">
          <button
            type="button"
            className="btn btn-primary btn-small"
            onClick={() => setModal({ kind: 'credential', mode: { kind: 'add' } })}
          >
            Add credential
          </button>
        </div>
      ) : (
        <p className="muted">Only the agent owner can add or remove credentials.</p>
      )}

      {modal.kind === 'credential' ? (
        <CredentialModal
          agentId={agentId}
          mode={modal.mode}
          onClose={() => {
            setModal({ kind: 'none' });
            // Closing may follow a partial replace (or a 409) — reload.
            onChanged?.();
            refresh();
          }}
          onSaved={() => {
            setModal({ kind: 'none' });
            refresh();
            onChanged?.();
          }}
        />
      ) : null}
      {modal.kind === 'confirm' ? (
        <div className="dialog-backdrop">
          <div
            className="dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="remove-credential-title"
          >
            <h2 id="remove-credential-title">Remove credential?</h2>
            <p>
              {modal.credential.name} will stop being relayed to this agent's sandbox. It cannot be
              undone.
            </p>
            {confirmError ? (
              <div className="error-banner" role="alert">
                {confirmError}
              </div>
            ) : null}
            <div className="dialog-actions">
              <button
                type="button"
                className="btn btn-quiet btn-small"
                onClick={() => setModal({ kind: 'none' })}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger btn-small"
                disabled={isDeleting}
                onClick={() => void confirmRemove()}
              >
                {isDeleting ? 'Removing…' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
