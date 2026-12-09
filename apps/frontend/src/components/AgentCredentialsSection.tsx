/**
 * Credentials section (#89): one agent's relayed credential references
 * (#87). Owns its own data — a credential action must not re-fetch the
 * config document. No value control anywhere: `AgentCredential` carries
 * no value; the add/replace value lives only in `CredentialModal` (invariant 3).
 */

import {
  deleteAgentCredential,
  listAgentCredentials,
  mapCredentialError,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AgentCredential } from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  DataList,
  DataListAction,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateVariant,
  Flex,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  Timestamp,
  Tooltip,
} from '@patternfly/react-core';
import { useEffect, useRef, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';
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

/** #191 — a sibling-ref Tooltip on a focusable wrapper, NEVER a child-cloning
 *  Tooltip (a child-cloning Tooltip remounts its trigger and breaks focus —
 *  AgentLifecycleActions.tsx:88-105, AgentAllowedHostsSection.tsx:77-79). */
function ProfileOutOfDateMarker() {
  const triggerRef = useRef<HTMLSpanElement>(null);
  return (
    <>
      <span
        ref={triggerRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the focusable wrapper is the only way keyboard users reach the tooltip text (the sibling-ref Tooltip sets aria-describedby on it); the visible label text stays the primary affordance.
        tabIndex={0}
      >
        <Label color="orange" isCompact>
          {PROFILE_OUT_OF_DATE_LABEL}
        </Label>
      </span>
      <Tooltip triggerRef={triggerRef} content={PROFILE_OUT_OF_DATE_TOOLTIP} />
    </>
  );
}

export function AgentCredentialsSection({
  agentId,
  canManage,
  onChanged,
}: AgentCredentialsSectionProps) {
  const [credentials, setCredentials] = useState<AgentCredential[] | undefined>(undefined);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [isDeleting, setIsDeleting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const { addNotification } = useNotifications();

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

  if (listError !== undefined) {
    return (
      <Alert
        variant="danger"
        isInline
        isLiveRegion
        title="Could not load the credentials"
        actionLinks={
          <Button variant="link" onClick={refresh}>
            Retry
          </Button>
        }
      >
        {listError}
      </Alert>
    );
  }

  if (credentials === undefined) {
    return (
      <Bullseye>
        <Spinner aria-label="Loading credentials" />
      </Bullseye>
    );
  }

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
        addNotification({ variant: 'info', title: `${cred.name} was already deleted` });
        setConfirmError(undefined);
        setModal({ kind: 'none' });
        refresh();
        onChanged?.();
        return;
      }
      setConfirmError(mapCredentialError(err).form);
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <>
      {credentials.length === 0 ? (
        <EmptyState variant={EmptyStateVariant.sm} titleText="No credentials yet" headingLevel="h4">
          <EmptyStateBody>
            Credentials you add are relayed to the agent's sandbox by name and never stored here.
          </EmptyStateBody>
          {canManage && (
            <EmptyStateActions>
              <Button
                variant="primary"
                onClick={() => setModal({ kind: 'credential', mode: { kind: 'add' } })}
              >
                Add credential
              </Button>
            </EmptyStateActions>
          )}
        </EmptyState>
      ) : (
        <DataList aria-label="Credentials">
          {credentials.map((cred, index) => {
            const nameId = `credential-${index}-name`;
            return (
              <DataListItem key={cred.id} aria-labelledby={nameId}>
                <DataListItemRow>
                  <DataListItemCells
                    dataListCells={[
                      <DataListCell key="name" id={nameId}>
                        {cred.name} {cred.needsReEntry === true && <ProfileOutOfDateMarker />}{' '}
                        {cred.connectionId !== undefined && (
                          <Label isCompact color="blue">
                            {cred.connectionId}
                          </Label>
                        )}
                      </DataListCell>,
                      <DataListCell key="envVar">{cred.envVar}</DataListCell>,
                      <DataListCell key="hosts">
                        <Flex gap={{ default: 'gapXs' }} flexWrap={{ default: 'wrap' }}>
                          {cred.hosts.map((host) => (
                            <Label key={host} isCompact>
                              {host}
                            </Label>
                          ))}
                        </Flex>
                      </DataListCell>,
                      <DataListCell key="created" width={2}>
                        <Timestamp date={new Date(cred.createdAt)} />
                      </DataListCell>,
                    ]}
                  />
                  {canManage && (
                    <DataListAction
                      id={`credential-${index}-actions`}
                      aria-labelledby={nameId}
                      aria-label={`${cred.name} actions`}
                    >
                      <Button
                        variant="secondary"
                        onClick={() =>
                          setModal({
                            kind: 'credential',
                            mode: { kind: 'replace', credential: cred },
                          })
                        }
                      >
                        Replace
                      </Button>
                      <Button
                        variant="link"
                        isDanger
                        onClick={() => {
                          setConfirmError(undefined);
                          setModal({ kind: 'confirm', credential: cred });
                        }}
                      >
                        Remove
                      </Button>
                    </DataListAction>
                  )}
                </DataListItemRow>
              </DataListItem>
            );
          })}
        </DataList>
      )}
      {canManage && credentials.length > 0 && (
        <div>
          <Button
            variant="primary"
            onClick={() => setModal({ kind: 'credential', mode: { kind: 'add' } })}
          >
            Add credential
          </Button>
        </div>
      )}
      {modal.kind === 'credential' && (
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
      )}
      {modal.kind === 'confirm' && (
        <Modal
          variant="small"
          isOpen
          onClose={() => setModal({ kind: 'none' })}
          aria-labelledby="remove-credential-title"
        >
          <ModalHeader
            title="Remove credential?"
            labelId="remove-credential-title"
            titleIconVariant="warning"
          />
          <ModalBody>
            {modal.credential.name} will stop being relayed to this agent's sandbox. It cannot be
            undone.
            {confirmError && <Alert variant="danger" isInline isLiveRegion title={confirmError} />}
          </ModalBody>
          <ModalFooter>
            <Button
              variant="danger"
              isLoading={isDeleting}
              isDisabled={isDeleting}
              onClick={() => void confirmRemove()}
            >
              Remove
            </Button>
            <Button variant="link" onClick={() => setModal({ kind: 'none' })}>
              Cancel
            </Button>
          </ModalFooter>
        </Modal>
      )}
    </>
  );
}
