/**
 * Shared providers section (#92) — the Administration page's registry of
 * gateway providers users may attach by name (ADR-012: metadata only, no
 * credential value anywhere). Owns its own data so a registration does not
 * reload the page; a DataList body (the `AgentCredentialsSection` shape —
 * rows that grow, per-row actions) inside a PF Card (ADR-013: no
 * `@patternfly/react-table`).
 */

import { ApiError } from '@agents-jukebox/client-logic/api';
import type { SharedProvider } from '@agents-jukebox/shared';
import {
  Alert,
  AlertActionCloseButton,
  Bullseye,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  CardTitle,
  Content,
  ContentVariants,
  DataList,
  DataListAction,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  Flex,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';
import { deleteSharedProvider, listSharedProviders } from '../lib/adminApi';
import { SharedProviderModal } from './SharedProviderModal';

type ModalState =
  | { kind: 'none' }
  | { kind: 'register' }
  | { kind: 'confirm'; provider: SharedProvider };

export function SharedProvidersSection() {
  const [providers, setProviders] = useState<SharedProvider[] | undefined>(undefined);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [inUseWarning, setInUseWarning] = useState<string | undefined>(undefined);
  const [isDeleting, setIsDeleting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setListError(undefined);
    const load = async (): Promise<void> => {
      try {
        const rows = await listSharedProviders();
        if (!cancelled) {
          setProviders(rows);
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
  }, [reloadKey]);

  const refresh = (): void => {
    setReloadKey((k) => k + 1);
  };

  const confirmRemove = async (): Promise<void> => {
    if (modal.kind !== 'confirm') {
      return;
    }
    const provider = modal.provider;
    setIsDeleting(true);
    try {
      await deleteSharedProvider(provider.providerName);
      // A successful delete invalidates any earlier in-use refusal.
      setInUseWarning(undefined);
      setConfirmError(undefined);
      setModal({ kind: 'none' });
      refresh();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'shared_provider_in_use') {
        // The registry refuses a delete while agents attach the provider —
        // surface the count as a warning on the section (the modal closes).
        setInUseWarning(err.message);
        setConfirmError(undefined);
        setModal({ kind: 'none' });
      } else {
        setConfirmError(
          err instanceof ApiError ? err.message : 'The shared provider could not be deleted.',
        );
      }
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <Card aria-label="Shared providers">
      <CardHeader>
        <CardTitle>Shared providers</CardTitle>
      </CardHeader>
      <CardBody>
        {inUseWarning !== undefined && (
          <Alert
            variant="warning"
            isInline
            isLiveRegion
            title="Shared provider in use"
            actionClose={
              <AlertActionCloseButton
                aria-label="Dismiss in-use warning"
                onClose={() => setInUseWarning(undefined)}
              />
            }
          >
            {inUseWarning}
          </Alert>
        )}
        {listError !== undefined ? (
          <Alert
            variant="danger"
            isInline
            isLiveRegion
            title="Could not load the shared providers"
            actionLinks={
              <Button variant="link" onClick={refresh}>
                Retry
              </Button>
            }
          >
            {listError}
          </Alert>
        ) : providers === undefined ? (
          <Bullseye>
            <Spinner aria-label="Loading shared providers" />
          </Bullseye>
        ) : providers.length === 0 ? (
          <Content component={ContentVariants.small}>
            No shared providers are registered. Users attach a registered provider to an agent by
            its display name; registration validates the hosts and env var against a live gateway
            platform profile — the console never sees a credential value.
          </Content>
        ) : (
          <DataList aria-label="Shared providers">
            {providers.map((provider, index) => {
              const nameId = `shared-provider-${index}-name`;
              return (
                <DataListItem key={provider.providerName} aria-labelledby={nameId}>
                  <DataListItemRow>
                    <DataListItemCells
                      dataListCells={[
                        <DataListCell key="name" id={nameId}>
                          {provider.displayName}
                        </DataListCell>,
                        <DataListCell key="meta">
                          <Flex gap={{ default: 'gapXs' }} flexWrap={{ default: 'wrap' }}>
                            <Label isCompact variant="outline">
                              {provider.providerName}
                            </Label>
                            <Label isCompact color="grey">
                              {provider.harness ?? 'any harness'}
                            </Label>
                            <Label isCompact variant="outline">
                              {provider.hosts.length} host{provider.hosts.length === 1 ? '' : 's'}
                            </Label>
                            <Label isCompact variant="outline">
                              {provider.envVar}
                            </Label>
                            {provider.platformEnvConflicts.length > 0 && (
                              <Label isCompact color="orange">
                                platform var: {provider.platformEnvConflicts.join(', ')}
                              </Label>
                            )}
                          </Flex>
                          {provider.platformEnvConflicts.length > 0 && (
                            <Content component={ContentVariants.small}>
                              An agent of {provider.platformEnvConflicts.join(', ')} cannot attach
                              this provider: its platform provider already supplies{' '}
                              {provider.envVar}.
                            </Content>
                          )}
                        </DataListCell>,
                      ]}
                    />
                    <DataListAction
                      id={`shared-provider-${index}-actions`}
                      aria-labelledby={nameId}
                      aria-label={`${provider.displayName} actions`}
                    >
                      <Button
                        variant="link"
                        isDanger
                        onClick={() => {
                          setConfirmError(undefined);
                          setModal({ kind: 'confirm', provider });
                        }}
                      >
                        Remove
                      </Button>
                    </DataListAction>
                  </DataListItemRow>
                </DataListItem>
              );
            })}
          </DataList>
        )}
      </CardBody>
      <CardFooter>
        <Button variant="primary" onClick={() => setModal({ kind: 'register' })}>
          Register provider
        </Button>
      </CardFooter>
      {modal.kind === 'register' && (
        <SharedProviderModal
          onClose={() => {
            setModal({ kind: 'none' });
            refresh();
          }}
          onSaved={() => {
            setModal({ kind: 'none' });
            refresh();
          }}
        />
      )}
      {modal.kind === 'confirm' && (
        <Modal
          variant="small"
          isOpen
          onClose={() => setModal({ kind: 'none' })}
          aria-labelledby="remove-shared-provider-title"
        >
          <ModalHeader
            title="Remove shared provider?"
            labelId="remove-shared-provider-title"
            titleIconVariant="warning"
          />
          <ModalBody>
            Removing {modal.provider.displayName} cannot be undone. Remove is refused while any
            agent still attaches it — detach it from the agents first.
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
    </Card>
  );
}
