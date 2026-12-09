/**
 * Harness catalog section (#90; create/delete #199) — the Administration
 * page's content: one card per catalog row (a PF `Gallery`, not a table:
 * ADR-013 keeps `@patternfly/react-table` out of the dependency set, and the
 * catalog is a handful of rows — the `AgentCard`/`pages/Agents.tsx` pattern).
 * Owns its own data so an edit does not reload the page. A titled section
 * card wraps the body (#199); the create mode re-creates one of the fixed
 * keys that a delete removed.
 */

import { ApiError } from '@agents-jukebox/client-logic/api';
import {
  HARNESS_NAMES,
  type HarnessCatalogEntry,
  isChatCatalogDeclared,
} from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  CardTitle,
  Content,
  ContentVariants,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Flex,
  Gallery,
  GalleryItem,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';
import { deleteHarness, listAllHarnesses } from '../lib/adminApi';
import { HarnessEditModal } from './HarnessEditModal';

function provenanceLine(entry: HarnessCatalogEntry): string {
  if (entry.updatedBy === undefined || entry.updatedBy === null) {
    return 'Platform default — no administrator has edited this row.';
  }
  return `Last edited by ${entry.updatedBy} at ${new Date(entry.updatedAt).toLocaleString()}`;
}

type ModalState =
  | { kind: 'none' }
  | { kind: 'edit'; entry: HarnessCatalogEntry }
  | { kind: 'create' }
  | { kind: 'confirmDelete'; entry: HarnessCatalogEntry };

export function HarnessCatalogSection() {
  const [entries, setEntries] = useState<HarnessCatalogEntry[] | undefined>(undefined);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [isDeleting, setIsDeleting] = useState(false);
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setListError(undefined);
    const load = async (): Promise<void> => {
      try {
        const rows = await listAllHarnesses();
        if (!cancelled) {
          setEntries(rows);
        }
      } catch (err) {
        if (!cancelled) {
          setListError(
            err instanceof ApiError ? err.message : 'Failed to load the harness catalog.',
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

  // The key set is fixed (`HARNESS_NAMES`): only a key with no row is offered for
  // re-creation, never a free-text or unknown key.
  const missingKeys =
    entries === undefined
      ? []
      : HARNESS_NAMES.filter((key) => !entries.some((entry) => entry.key === key));

  const confirmDelete = async (): Promise<void> => {
    if (modal.kind !== 'confirmDelete') {
      return;
    }
    const entry = modal.entry;
    setIsDeleting(true);
    try {
      await deleteHarness(entry.key);
      setConfirmError(undefined);
      setModal({ kind: 'none' });
      refresh();
    } catch (err) {
      // `harness_in_use` (409) carries the referencing-agent count and is
      // safe verbatim; the dialog stays open so the admin can cancel.
      setConfirmError(err instanceof ApiError ? err.message : 'The harness could not be deleted.');
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle component="h3">Harness catalog</CardTitle>
      </CardHeader>
      <CardBody>
        {listError !== undefined ? (
          <Alert
            variant="danger"
            isInline
            isLiveRegion
            title="Could not load the harness catalog"
            actionLinks={
              <Button variant="link" onClick={refresh}>
                Retry
              </Button>
            }
          >
            {listError}
          </Alert>
        ) : entries === undefined ? (
          <Bullseye>
            <Spinner aria-label="Loading the harness catalog" />
          </Bullseye>
        ) : entries.length === 0 ? (
          <EmptyState titleText="No harnesses in the catalog" headingLevel="h4">
            <EmptyStateBody>
              No harness rows are in the catalog. The six rows are seeded from the compiled defaults
              when the console starts, so a missing row means it was deleted after startup (or the
              boot seed did not run) — never a migration failure. A console restart re-creates
              missing keys from the compiled defaults; Add harness re-creates one now.
            </EmptyStateBody>
            <EmptyStateFooter>
              <EmptyStateActions>
                <Button variant="primary" onClick={() => setModal({ kind: 'create' })}>
                  Add harness
                </Button>
                <Button variant="link" onClick={refresh}>
                  Reload
                </Button>
              </EmptyStateActions>
            </EmptyStateFooter>
          </EmptyState>
        ) : (
          <Gallery hasGutter aria-label="Harness catalog">
            {entries.map((entry) => (
              <GalleryItem key={entry.key}>
                <Card isCompact>
                  <CardHeader>
                    <CardTitle>{entry.displayName ?? entry.key}</CardTitle>
                  </CardHeader>
                  <CardBody>
                    <Flex gap={{ default: 'gapSm' }} flexWrap={{ default: 'wrap' }}>
                      <Label isCompact color={entry.enabled ? 'green' : 'grey'}>
                        {entry.enabled ? 'Enabled' : 'Disabled'}
                      </Label>
                      {entry.displayName !== null && (
                        <Label isCompact variant="outline">
                          {entry.key}
                        </Label>
                      )}
                      <Label isCompact variant="outline">
                        {`${entry.cpu} CPU · ${entry.memory}`}
                      </Label>
                      {isChatCatalogDeclared(entry) && (
                        <Label isCompact color="blue">
                          Chat
                        </Label>
                      )}
                    </Flex>
                    <Content component={ContentVariants.small}>{entry.image}</Content>
                    <Content component={ContentVariants.small}>
                      Volume size: {entry.volumeSize ?? 'platform default'}
                    </Content>
                    <Content component={ContentVariants.small}>
                      Interfaces: {entry.interfaces.join(', ') || 'none'}
                    </Content>
                    <Content component={ContentVariants.small}>
                      Session command:{' '}
                      {entry.sessionCommand.length > 0 ? entry.sessionCommand.join(' ') : 'none'}
                    </Content>
                    <Content component={ContentVariants.small}>
                      Session resume: {entry.sessionResume ? 'yes' : 'no'}
                    </Content>
                    <Content component={ContentVariants.small}>{provenanceLine(entry)}</Content>
                  </CardBody>
                  <CardFooter>
                    <Flex gap={{ default: 'gapSm' }} flexWrap={{ default: 'wrap' }}>
                      <Button
                        variant="secondary"
                        size="sm"
                        aria-label={`Edit ${entry.key}`}
                        onClick={() => setModal({ kind: 'edit', entry })}
                      >
                        Edit
                      </Button>
                      <Button
                        variant="link"
                        size="sm"
                        isDanger
                        aria-label={`Delete ${entry.key}`}
                        onClick={() => {
                          setConfirmError(undefined);
                          setModal({ kind: 'confirmDelete', entry });
                        }}
                      >
                        Delete
                      </Button>
                    </Flex>
                  </CardFooter>
                </Card>
              </GalleryItem>
            ))}
          </Gallery>
        )}
      </CardBody>
      {entries !== undefined && entries.length > 0 && missingKeys.length > 0 && (
        <CardFooter>
          <Button variant="primary" onClick={() => setModal({ kind: 'create' })}>
            Add harness
          </Button>
        </CardFooter>
      )}
      {modal.kind === 'edit' && (
        <HarnessEditModal
          target={{ kind: 'edit', entry: modal.entry }}
          onClose={() => setModal({ kind: 'none' })}
          onSaved={() => {
            setModal({ kind: 'none' });
            refresh();
          }}
        />
      )}
      {modal.kind === 'create' && (
        <HarnessEditModal
          target={{ kind: 'create', keys: missingKeys }}
          onClose={() => {
            // A 409 `harness_exists` race means the key now has a row: the
            // reload makes it visible instead of leaving a stale picker.
            setModal({ kind: 'none' });
            refresh();
          }}
          onSaved={() => {
            setModal({ kind: 'none' });
            refresh();
          }}
        />
      )}
      {modal.kind === 'confirmDelete' && (
        <Modal
          variant="small"
          isOpen
          onClose={() => setModal({ kind: 'none' })}
          aria-labelledby="harness-delete-title"
        >
          <ModalHeader
            title={`Delete harness ${modal.entry.key}?`}
            labelId="harness-delete-title"
            titleIconVariant="warning"
          />
          <ModalBody>
            <Content component={ContentVariants.p}>
              This removes the catalog row. It is refused while any agent uses this harness —
              disable it instead. The row stays gone only until the next console restart, when the
              boot seed re-creates it from the compiled defaults; a custom image pin, limits or
              command are lost. Until it is re-created, new agents cannot use this harness.
            </Content>
            {confirmError && <Alert variant="danger" isInline isLiveRegion title={confirmError} />}
          </ModalBody>
          <ModalFooter>
            <Button
              variant="danger"
              isLoading={isDeleting}
              isDisabled={isDeleting}
              onClick={() => void confirmDelete()}
            >
              Delete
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
