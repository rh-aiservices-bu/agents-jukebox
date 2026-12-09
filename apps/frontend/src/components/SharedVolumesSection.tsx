/**
 * Shared volumes section (#92) — the Administration page's registry of
 * PVCs users may attach as shared storage at create (ADR-010: the mount
 * name is the registry key). Owns its own data; a DataList body (the
 * credentials-section shape) inside a PF Card. Registration validates the
 * PVC live (D3): it must carry the attachable + workspace labels, allow
 * ReadWriteMany and not be agent-owned; binding is the admin's promise.
 */

import { ApiError } from '@agents-jukebox/client-logic/api';
import type { SharedVolumeWithUsage } from '@agents-jukebox/shared';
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
import { deleteSharedVolume, listSharedVolumesAdmin } from '../lib/adminApi';
import { SharedVolumeModal } from './SharedVolumeModal';

type ModalState =
  | { kind: 'none' }
  | { kind: 'register' }
  | { kind: 'confirm'; volume: SharedVolumeWithUsage };

export function SharedVolumesSection() {
  const [volumes, setVolumes] = useState<SharedVolumeWithUsage[] | undefined>(undefined);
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
        const rows = await listSharedVolumesAdmin();
        if (!cancelled) {
          setVolumes(rows);
        }
      } catch (err) {
        if (!cancelled) {
          setListError(
            err instanceof ApiError ? err.message : 'Failed to load the shared volumes.',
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
    const volume = modal.volume;
    setIsDeleting(true);
    try {
      await deleteSharedVolume(volume.pvcName);
      // A successful delete invalidates any earlier in-use refusal.
      setInUseWarning(undefined);
      setConfirmError(undefined);
      setModal({ kind: 'none' });
      refresh();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'shared_volume_in_use') {
        setInUseWarning(err.message);
        setConfirmError(undefined);
        setModal({ kind: 'none' });
      } else {
        setConfirmError(
          err instanceof ApiError ? err.message : 'The shared volume could not be deleted.',
        );
      }
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <Card aria-label="Shared volumes">
      <CardHeader>
        <CardTitle>Shared volumes</CardTitle>
      </CardHeader>
      <CardBody>
        {inUseWarning !== undefined && (
          <Alert
            variant="warning"
            isInline
            isLiveRegion
            title="Shared volume in use"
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
            title="Could not load the shared volumes"
            actionLinks={
              <Button variant="link" onClick={refresh}>
                Retry
              </Button>
            }
          >
            {listError}
          </Alert>
        ) : volumes === undefined ? (
          <Bullseye>
            <Spinner aria-label="Loading shared volumes" />
          </Bullseye>
        ) : volumes.length === 0 ? (
          <Content component={ContentVariants.small}>
            No shared volumes are registered. A shared volume is an existing PVC labeled
            openshell.ai/sandbox-attachable: users pick one at agent creation and it mounts at
            /sandbox/shared/&lt;pvc-name&gt;.
          </Content>
        ) : (
          <DataList aria-label="Shared volumes">
            {volumes.map((volume, index) => {
              const nameId = `shared-volume-${index}-name`;
              return (
                <DataListItem key={volume.pvcName} aria-labelledby={nameId}>
                  <DataListItemRow>
                    <DataListItemCells
                      dataListCells={[
                        <DataListCell key="name" id={nameId}>
                          {volume.displayName}
                        </DataListCell>,
                        <DataListCell key="meta">
                          <Flex gap={{ default: 'gapXs' }} flexWrap={{ default: 'wrap' }}>
                            <Label isCompact variant="outline">
                              {volume.pvcName}
                            </Label>
                            <Label isCompact color={volume.attachedAgents > 0 ? 'blue' : 'grey'}>
                              {volume.attachedAgents} agent
                              {volume.attachedAgents === 1 ? '' : 's'} attached
                            </Label>
                          </Flex>
                          {volume.description !== '' && (
                            <Content component={ContentVariants.small}>
                              {volume.description}
                            </Content>
                          )}
                        </DataListCell>,
                      ]}
                    />
                    <DataListAction
                      id={`shared-volume-${index}-actions`}
                      aria-labelledby={nameId}
                      aria-label={`${volume.displayName} actions`}
                    >
                      <Button
                        variant="link"
                        isDanger
                        onClick={() => {
                          setConfirmError(undefined);
                          setModal({ kind: 'confirm', volume });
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
          Register volume
        </Button>
      </CardFooter>
      {modal.kind === 'register' && (
        <SharedVolumeModal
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
          aria-labelledby="remove-shared-volume-title"
        >
          <ModalHeader
            title="Remove shared volume?"
            labelId="remove-shared-volume-title"
            titleIconVariant="warning"
          />
          <ModalBody>
            Removing {modal.volume.displayName} cannot be undone. Remove is refused while any agent
            still uses it — switch those agents back to a private volume first.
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
