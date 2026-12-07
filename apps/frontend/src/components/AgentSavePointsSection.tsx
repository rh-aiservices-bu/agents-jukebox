/**
 * Save points and the memory remote (#381, M27 27.4). One card on the agent's
 * Configuration tab: the memory repository's commits (newest first), revert,
 * tag, a tar export/import of the memory directory and the optional plain git
 * remote. Owner writes; a shared principal sees the list and may export;
 * administrators see metadata only on the API and this card renders nothing.
 *
 * Presentation only (ADR-011, invariant 8): the backend enforces every write.
 * PF6 components/tokens only — both themes come from PatternFly, no custom
 * colour anywhere.
 */
import type { AgentRole, MemoryRemote, SavePoint, SavePointList } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Card,
  CardBody,
  CardTitle,
  DataList,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  Flex,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  TextInput,
} from '@patternfly/react-core';
import { type ChangeEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';
import {
  downloadArchive,
  getMemoryRemote,
  listSavePoints,
  pushMemoryRemote,
  putMemoryRemote,
  revertSavePoint,
  tagSavePoint,
  uploadArchive,
} from '../lib/agentApi';
import { ApiError } from '../lib/api';

/** hmbox's catalog memory directory. The section only appears for an agent
 *  whose host advertises the `memory` feature, so a fixed name is the one the
 *  host is serving today (the catalog carries exactly `.hermes`). */
const MEMORY_ARCHIVE_DIR = '.hermes';
const TAG_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export interface AgentSavePointsSectionProps {
  agentId: string;
  role: AgentRole;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

export function AgentSavePointsSection({ agentId, role }: AgentSavePointsSectionProps) {
  const { addNotification } = useNotifications();
  const [list, setList] = useState<SavePointList | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [remote, setRemote] = useState<MemoryRemote | undefined>(undefined);
  const [remoteUrl, setRemoteUrl] = useState('');
  const [credentialName, setCredentialName] = useState('');
  const [revertTarget, setRevertTarget] = useState<SavePoint | undefined>(undefined);
  const [tagTarget, setTagTarget] = useState<SavePoint | undefined>(undefined);
  const [tagName, setTagName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const canWrite = role === 'owner';

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(undefined);
    listSavePoints(agentId)
      .then(async (reply) => {
        if (cancelled) return;
        setList(reply);
        try {
          const saved = await getMemoryRemote(agentId);
          if (cancelled) return;
          setRemote(saved);
          setRemoteUrl(saved.url ?? '');
          setCredentialName(saved.credentialName ?? '');
        } catch {
          // The remote form is optional; a missing row is not an error.
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(errorText(err, 'The save points could not be loaded.'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agentId]);

  async function reload(): Promise<void> {
    try {
      setList(await listSavePoints(agentId));
    } catch (err) {
      addNotification({
        variant: 'danger',
        title: errorText(err, 'The save points could not be reloaded.'),
      });
    }
  }

  async function doRevert(savePoint: SavePoint): Promise<void> {
    setBusy(true);
    setRevertTarget(undefined);
    try {
      await revertSavePoint(agentId, savePoint.id);
      addNotification({ variant: 'success', title: 'The memory was reverted to that save point.' });
      await reload();
    } catch (err) {
      addNotification({
        variant: 'danger',
        title: errorText(err, 'The memory could not be reverted.'),
      });
    } finally {
      setBusy(false);
    }
  }

  async function doTag(): Promise<void> {
    if (tagTarget === undefined || !TAG_PATTERN.test(tagName)) {
      return;
    }
    setBusy(true);
    try {
      await tagSavePoint(agentId, tagTarget.id, tagName);
      setTagTarget(undefined);
      setTagName('');
      addNotification({ variant: 'success', title: `Tagged as ${tagName}.` });
      await reload();
    } catch (err) {
      addNotification({
        variant: 'danger',
        title: errorText(err, 'The save point could not be tagged.'),
      });
    } finally {
      setBusy(false);
    }
  }

  async function saveRemote(url: string | null): Promise<void> {
    setBusy(true);
    try {
      const saved = await putMemoryRemote(agentId, {
        url,
        credentialName: url === null || credentialName.trim() === '' ? null : credentialName.trim(),
      });
      setRemote(saved);
      setRemoteUrl(saved.url ?? '');
      setCredentialName(saved.credentialName ?? '');
      addNotification({
        variant: 'success',
        title: url === null ? 'The memory remote was cleared.' : 'The memory remote was saved.',
      });
    } catch (err) {
      addNotification({
        variant: 'danger',
        title: errorText(err, 'The memory remote could not be saved.'),
      });
    } finally {
      setBusy(false);
    }
  }

  async function doPush(): Promise<void> {
    setBusy(true);
    try {
      await pushMemoryRemote(agentId);
      addNotification({ variant: 'success', title: 'The save points were pushed.' });
      try {
        const saved = await getMemoryRemote(agentId);
        setRemote(saved);
      } catch {
        // The push result is authoritative enough; a refresh is best effort.
      }
    } catch (err) {
      addNotification({
        variant: 'danger',
        title: errorText(err, 'The push failed. Check the remote and the saved credential.'),
      });
    } finally {
      setBusy(false);
    }
  }

  async function doExport(): Promise<void> {
    try {
      const blob = await downloadArchive(agentId, MEMORY_ARCHIVE_DIR);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'memory.tar';
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      addNotification({
        variant: 'danger',
        title: errorText(err, 'The archive could not be exported.'),
      });
    }
  }

  async function doImport(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined) {
      return;
    }
    setBusy(true);
    try {
      const reply = await uploadArchive(agentId, MEMORY_ARCHIVE_DIR, file);
      addNotification({
        variant: 'success',
        title: `Imported ${reply.entries} entries (${reply.bytes} bytes).`,
      });
      await reload();
    } catch (err) {
      addNotification({
        variant: 'danger',
        title: errorText(err, 'The archive was refused; nothing was imported.'),
      });
    } finally {
      setBusy(false);
    }
  }

  if (role === 'admin') {
    return null;
  }

  let content: ReactNode;
  if (loading) {
    content = <Spinner aria-label="Loading the save points" size="md" />;
  } else if (loadError !== undefined) {
    content = (
      <Alert variant="danger" isInline isLiveRegion title="Could not load the save points">
        {loadError}
      </Alert>
    );
  } else if (list === undefined || list.savePoints.length === 0) {
    content = (
      <HelperText>
        <HelperTextItem>
          No save points yet. The agent commits its memory after each turn that changes it.
        </HelperTextItem>
      </HelperText>
    );
  } else {
    content = (
      <DataList aria-label="Save points" isCompact>
        {list.savePoints.map((savePoint) => (
          <DataListItem key={savePoint.id} aria-labelledby={`save-point-${savePoint.id}`}>
            <DataListItemRow>
              <DataListItemCells
                dataListCells={[
                  <DataListCell key="time" width={2}>
                    <span id={`save-point-${savePoint.id}`}>{formatTime(savePoint.time)}</span>
                  </DataListCell>,
                  <DataListCell key="turn">
                    {savePoint.turn === null ? '—' : `Turn ${savePoint.turn}`}
                  </DataListCell>,
                  <DataListCell key="files">
                    {savePoint.filesChanged === 1 ? '1 file' : `${savePoint.filesChanged} files`}
                  </DataListCell>,
                  <DataListCell key="tags">
                    <Flex gap={{ default: 'gapXs' }}>
                      {savePoint.tags.length === 0
                        ? '—'
                        : savePoint.tags.map((tag) => (
                            <Label key={tag} isCompact>
                              {tag}
                            </Label>
                          ))}
                    </Flex>
                  </DataListCell>,
                  ...(canWrite
                    ? [
                        <DataListCell key="actions" alignRight>
                          <Flex gap={{ default: 'gapSm' }}>
                            <Button
                              variant="secondary"
                              size="sm"
                              isDisabled={busy}
                              onClick={() => setRevertTarget(savePoint)}
                            >
                              Revert
                            </Button>
                            <Button
                              variant="link"
                              size="sm"
                              isDisabled={busy}
                              onClick={() => {
                                setTagTarget(savePoint);
                                setTagName('');
                              }}
                            >
                              Tag
                            </Button>
                          </Flex>
                        </DataListCell>,
                      ]
                    : []),
                ]}
              />
            </DataListItemRow>
          </DataListItem>
        ))}
      </DataList>
    );
  }

  return (
    <Card>
      <CardTitle component="h3">Save points</CardTitle>
      <CardBody>
        {content}
        <Flex gap={{ default: 'gapSm' }} className="pf-v6-u-mt-md">
          <Button variant="secondary" onClick={() => void doExport()}>
            Export memory archive
          </Button>
          {canWrite && (
            <>
              <Button
                variant="secondary"
                isDisabled={busy}
                onClick={() => inputRef.current?.click()}
              >
                Import memory archive
              </Button>
              <input
                ref={inputRef}
                type="file"
                accept=".tar,application/x-tar"
                hidden
                aria-label="Import memory archive"
                onChange={(event) => void doImport(event)}
              />
            </>
          )}
        </Flex>
        {canWrite && (
          <Form className="pf-v6-u-mt-md">
            <FormGroup label="Git remote URL" fieldId="memory-remote-url">
              <TextInput
                id="memory-remote-url"
                value={remoteUrl}
                placeholder="https://github.com/owner/repo.git"
                onChange={(_event, value) => setRemoteUrl(value)}
              />
              <FormHelperText>
                <HelperText>
                  <HelperTextItem>
                    Plain https, http or ssh URL. The URL is stored as owner content and never
                    audited.
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </FormGroup>
            <FormGroup label="Credential name" fieldId="memory-remote-credential">
              <TextInput
                id="memory-remote-credential"
                value={credentialName}
                placeholder="github-token (optional)"
                onChange={(_event, value) => setCredentialName(value)}
              />
              <FormHelperText>
                <HelperText>
                  <HelperTextItem>
                    Name of a saved agent credential used for the push. The value is relayed once
                    and never stored by the console.
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </FormGroup>
            <Flex gap={{ default: 'gapSm' }}>
              <Button
                variant="primary"
                isDisabled={busy || remoteUrl.trim() === ''}
                onClick={() => void saveRemote(remoteUrl.trim())}
              >
                Save remote
              </Button>
              <Button variant="secondary" isDisabled={busy} onClick={() => void saveRemote(null)}>
                Clear
              </Button>
              <Button
                variant="secondary"
                isDisabled={busy || remote === undefined || remote.url === null}
                onClick={() => void doPush()}
              >
                Push now
              </Button>
            </Flex>
          </Form>
        )}
        {remote?.lastErrorCode !== null && remote?.lastErrorCode !== undefined && (
          <Alert
            variant="warning"
            isInline
            isLiveRegion
            title="The last push failed"
            className="pf-v6-u-mt-md"
          >
            {remote.lastErrorCode}
          </Alert>
        )}
      </CardBody>
      <Modal
        variant="small"
        isOpen={revertTarget !== undefined}
        onClose={() => setRevertTarget(undefined)}
        aria-labelledby="save-point-revert-title"
      >
        <ModalHeader title="Revert the memory?" labelId="save-point-revert-title" />
        <ModalBody>
          The memory files return to that save point and a new commit records the revert. History is
          kept: nothing is rewritten.
        </ModalBody>
        <ModalFooter>
          <Button
            variant="danger"
            isDisabled={busy}
            onClick={() => revertTarget !== undefined && void doRevert(revertTarget)}
          >
            Revert
          </Button>
          <Button variant="link" onClick={() => setRevertTarget(undefined)}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>
      <Modal
        variant="small"
        isOpen={tagTarget !== undefined}
        onClose={() => setTagTarget(undefined)}
        aria-labelledby="save-point-tag-title"
      >
        <ModalHeader title="Tag this save point" labelId="save-point-tag-title" />
        <ModalBody>
          <FormGroup label="Tag name" fieldId="save-point-tag-name">
            <TextInput
              id="save-point-tag-name"
              value={tagName}
              onChange={(_event, value) => setTagName(value)}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem>
                  Letters, digits, dot, dash and underscore; up to 64 characters.
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="primary"
            isDisabled={busy || !TAG_PATTERN.test(tagName)}
            onClick={() => void doTag()}
          >
            Tag
          </Button>
          <Button variant="link" onClick={() => setTagTarget(undefined)}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>
    </Card>
  );
}
