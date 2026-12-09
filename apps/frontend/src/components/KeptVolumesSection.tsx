/**
 * Kept volumes (#143) — the PVCs kept by `DELETE /api/agents/:id?deleteData=false`,
 * as the owner sees them on the Agents page (`mode="owner"`) and as an
 * administrator sees every owner's on the Administration page
 * (`mode="admin"`). Owns its own data; a DataList body inside a PF Card
 * (the `SharedVolumesSection.tsx` shape). Purge deletes exactly one PVC by
 * name through the backend's `assertAgentVolumeName` guard — the console
 * never lists the namespace's PVCs (its Role has no `list`), so only
 * ledger rows appear here and volumes kept before this version are not
 * listed. PatternFly 6 only (ADR-013); the backend authorization is the
 * gate, this panel is the surface.
 */

import {
  deleteKeptVolume,
  getAdminKeptVolumes,
  getKeptVolumes,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { KeptVolume } from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  Card,
  CardBody,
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
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';

const EMPTY_COPY =
  'No kept volumes. A kept volume appears here when an agent is deleted with its data kept. Volumes kept before this version are not listed; one whose PVC was deleted out of band stays listed until its row is purged.';

export function KeptVolumesSection({ mode }: { mode: 'owner' | 'admin' }) {
  const { addNotification } = useNotifications();
  const [volumes, setVolumes] = useState<KeptVolume[] | undefined>(undefined);
  const [truncated, setTruncated] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [confirm, setConfirm] = useState<KeptVolume | undefined>(undefined);
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [isDeleting, setIsDeleting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setLoadError(undefined);
    const load = async (): Promise<void> => {
      try {
        const res = mode === 'admin' ? await getAdminKeptVolumes() : await getKeptVolumes();
        if (!cancelled) {
          setVolumes(res.volumes);
          setTruncated(res.truncated);
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err instanceof ApiError ? err.message : 'The kept volumes could not be loaded.',
          );
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [reloadKey, mode]);

  const openConfirm = (volume: KeptVolume): void => {
    setConfirmError(undefined);
    setConfirm(volume);
  };

  const closeConfirm = (): void => {
    setConfirm(undefined);
    setConfirmError(undefined);
  };

  const purge = async (): Promise<void> => {
    if (confirm === undefined) {
      return;
    }
    const volume = confirm;
    setIsDeleting(true);
    try {
      await deleteKeptVolume(volume.pvcName);
      setVolumes((prev) => (prev ?? []).filter((v) => v.pvcName !== volume.pvcName));
      closeConfirm();
      addNotification({ variant: 'success', title: 'Kept volume purged' });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'kept_volume_not_found') {
        // The row (or its PVC) is already gone: drop it locally, no error.
        setVolumes((prev) => (prev ?? []).filter((v) => v.pvcName !== volume.pvcName));
        closeConfirm();
        addNotification({ variant: 'info', title: 'Kept volume already purged' });
      } else {
        setConfirmError(
          err instanceof ApiError ? err.message : 'The kept volume could not be purged.',
        );
      }
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <Card aria-label="Kept volumes">
      <CardHeader>
        <CardTitle>Kept volumes</CardTitle>
      </CardHeader>
      <CardBody>
        {loadError !== undefined ? (
          <Alert
            variant="danger"
            isInline
            isLiveRegion
            title="Could not load the kept volumes"
            actionLinks={
              <Button variant="link" onClick={() => setReloadKey((k) => k + 1)}>
                Retry
              </Button>
            }
          >
            {loadError}
          </Alert>
        ) : volumes === undefined ? (
          <Bullseye>
            <Spinner aria-label="Loading kept volumes" />
          </Bullseye>
        ) : volumes.length === 0 ? (
          <Content component={ContentVariants.small}>
            {mode === 'admin'
              ? `${EMPTY_COPY} An administrator can purge one to free its owner's slot.`
              : EMPTY_COPY}
          </Content>
        ) : (
          <>
            {truncated && (
              <Alert variant="info" isInline title="Kept-volume list truncated">
                Showing the first kept volumes; more exist than fit in one list.
              </Alert>
            )}
            <DataList aria-label="Kept volumes">
              {volumes.map((kept, index) => {
                const nameId = `kept-volume-${index}-name`;
                return (
                  <DataListItem key={kept.pvcName} aria-labelledby={nameId}>
                    <DataListItemRow>
                      <DataListItemCells
                        dataListCells={[
                          <DataListCell key="name" id={nameId}>
                            {kept.agentName}{' '}
                            <Content component={ContentVariants.small}>
                              <code>{kept.pvcName}</code>
                            </Content>
                          </DataListCell>,
                          <DataListCell key="kept">
                            {new Date(kept.keptAt).toLocaleString()}
                          </DataListCell>,
                          ...(mode === 'admin'
                            ? [
                                <DataListCell key="owner">
                                  <Label isCompact variant="outline">
                                    {kept.ownerSub}
                                  </Label>
                                </DataListCell>,
                              ]
                            : []),
                        ]}
                      />
                      <DataListAction
                        id={`kept-volume-${index}-actions`}
                        aria-labelledby={nameId}
                        aria-label={`${kept.agentName} kept volume actions`}
                      >
                        <Button variant="link" isDanger onClick={() => openConfirm(kept)}>
                          Purge
                        </Button>
                      </DataListAction>
                    </DataListItemRow>
                  </DataListItem>
                );
              })}
            </DataList>
          </>
        )}
      </CardBody>
      {confirm !== undefined && (
        <Modal
          variant="small"
          isOpen
          onClose={closeConfirm}
          aria-labelledby="purge-kept-volume-title"
        >
          <ModalHeader
            title="Purge kept volume?"
            labelId="purge-kept-volume-title"
            titleIconVariant="warning"
          />
          <ModalBody>
            Purging {confirm.pvcName} deletes the PersistentVolumeClaim and its data permanently. It
            cannot be undone.
            {confirmError && <Alert variant="danger" isInline isLiveRegion title={confirmError} />}
          </ModalBody>
          <ModalFooter>
            <Button
              variant="danger"
              isLoading={isDeleting}
              isDisabled={isDeleting}
              onClick={() => void purge()}
            >
              Purge
            </Button>
            <Button variant="link" onClick={closeConfirm}>
              Cancel
            </Button>
          </ModalFooter>
        </Modal>
      )}
    </Card>
  );
}
