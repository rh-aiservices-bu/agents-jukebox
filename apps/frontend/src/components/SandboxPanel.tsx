/**
 * Sandbox lifecycle panel (#28) — the list surface for every sandbox in the
 * workspace. Rows come from the shared `useSandboxes()` store (5 s poll);
 * the colored phase chip is a `Label` (PF6 `Badge` has no color prop —
 * dist-verified, D7a); the Status/Logs/Terminal drill-down is
 * `SandboxDetail` (no router library — the open detail is component state).
 *
 * Every Stop/Delete action is gated by a confirmation `Modal` (open → NO
 * request; confirm → request). D6: clone-labeled sandboxes are rendered
 * with their label visible — NO filter (the sweeper is backend-side, #31;
 * the panel still renders clone rows unfiltered). D7a: `stopped` is
 * terminal — the delete modal offers "no
 * resume — delete to clear" and NO start/resume control exists anywhere.
 */
import {
  Alert,
  Button,
  DataList,
  DataListAction,
  DataListCell,
  DataListItem,
  DataListItemCells,
  EmptyState,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  Tooltip,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';

import {
  phaseBadge,
  remove,
  type SandboxSummary,
  start,
  stop,
  TERMINAL_UI_PHASES,
  useSandboxes,
} from '../lib/sandboxStore';
import { SandboxDetail } from './SandboxDetail';

export interface SandboxPanelProps {
  /** The launched sandbox's name — its row is highlighted until the next row interaction. */
  highlightName?: string;
}

// Stop is disabled for terminal UI phases and the transitional `deleting`
// phase. Delete is disabled ONLY for `deleting` — a stopped/completed/error
// row keeps a working Delete (D7a "no resume — delete to clear" is the
// recovery path).
function isStopDisabled(summary: SandboxSummary): boolean {
  return summary.phase === 'deleting' || summary.phase in TERMINAL_UI_PHASES;
}

export function SandboxPanel({ highlightName }: SandboxPanelProps) {
  const { sandboxes, error, loading, stopUnavailable } = useSandboxes();
  const [detailName, setDetailName] = useState<string | null>(null);
  const [pendingStart, setPendingStart] = useState<string | null>(null);
  const [pendingStop, setPendingStop] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [highlightedName, setHighlightedName] = useState<string | undefined>(undefined);

  // A fresh launch re-highlights: a new (or re-set) `highlightName` re-arms
  // the state; the highlight clears on the next row interaction (the row
  // click / action click below clear it).
  useEffect(() => {
    if (highlightName !== undefined) {
      setHighlightedName(highlightName);
    }
  }, [highlightName]);

  if (loading && sandboxes.length === 0) {
    return (
      <div style={{ padding: '1rem' }}>
        <Spinner size="lg" aria-label="Loading sandboxes" />
      </div>
    );
  }

  return (
    <section aria-label="Sandbox lifecycle">
      <h2>
        Sandboxes <span>({sandboxes.length})</span>
      </h2>
      {error !== undefined && (
        <Alert variant="danger" isInline title="Failed to load sandboxes">
          {error}
        </Alert>
      )}
      {sandboxes.length === 0 ? (
        <EmptyState titleText="No sandboxes" headingLevel="h3">
          <p>Launch a harness to see it here.</p>
        </EmptyState>
      ) : (
        <DataList aria-label="Sandboxes">
          {sandboxes.map((s) => {
            const badge = phaseBadge(s.phase);
            const stopDisabled = isStopDisabled(s) || stopUnavailable;
            const deleteDisabled = s.phase === 'deleting';
            const stopTooltip = stopUnavailable
              ? 'stop unavailable'
              : 'sandbox is terminal or leaving';
            const rowLabelId = `sandbox-${s.name}-name`;
            return (
              <DataListItem
                key={s.id}
                aria-labelledby={rowLabelId}
                data-testid="sandbox-row"
                className={s.name === highlightedName ? 'sandbox-row--highlighted' : undefined}
              >
                <DataListItemCells
                  dataListCells={[
                    <DataListCell
                      key="name"
                      id={rowLabelId}
                      onClick={() => {
                        setHighlightedName(undefined);
                        setDetailName(s.name);
                      }}
                      style={{ cursor: 'pointer' }}
                    >
                      <strong>{s.name}</strong>
                      {Object.entries(s.labels).map(([key, value]) => (
                        <Label key={key} color="grey" isCompact style={{ marginLeft: '0.5rem' }}>
                          {key}={value}
                        </Label>
                      ))}
                    </DataListCell>,
                    <DataListCell key="template">
                      {s.createdFromWorkloadTemplate !== undefined
                        ? s.createdFromWorkloadTemplate.name
                        : '—'}
                    </DataListCell>,
                    <DataListCell key="status">
                      <Label color={badge.color} isCompact>
                        {s.phase}
                      </Label>
                      {s.exitCode !== undefined && s.phase === 'error' ? (
                        <span style={{ marginLeft: '0.5rem' }}>exit {s.exitCode}</span>
                      ) : null}
                      {s.restartCount > 0 ? (
                        <span style={{ marginLeft: '0.5rem' }}>restarts {s.restartCount}</span>
                      ) : null}
                    </DataListCell>,
                    <DataListCell key="actions">
                      <DataListAction
                        id={`sandbox-${s.name}-actions`}
                        aria-labelledby={`sandbox-${s.name}-actions-label`}
                        aria-label={`${s.name} actions`}
                      >
                        <Button
                          variant="link"
                          isInline
                          onClick={() => {
                            setHighlightedName(undefined);
                            setDetailName(s.name);
                          }}
                          isDisabled={detailName === s.name}
                        >
                          Details
                        </Button>
                        {s.phase === 'stopped' ? (
                          <Button
                            variant="link"
                            isInline
                            onClick={() => setPendingStart(s.name)}
                            data-testid={`start-${s.name}`}
                          >
                            Start
                          </Button>
                        ) : null}
                        {stopDisabled ? (
                          <Tooltip content={stopTooltip}>
                            <Button
                              variant="link"
                              isInline
                              isDisabled
                              data-testid={`stop-${s.name}`}
                            >
                              Stop
                            </Button>
                          </Tooltip>
                        ) : (
                          <Button
                            variant="link"
                            isInline
                            onClick={() => setPendingStop(s.name)}
                            data-testid={`stop-${s.name}`}
                          >
                            Stop
                          </Button>
                        )}
                        {deleteDisabled ? (
                          <Tooltip content="sandbox is deleting">
                            <Button
                              variant="link"
                              isInline
                              isDisabled
                              data-testid={`delete-${s.name}`}
                            >
                              Delete
                            </Button>
                          </Tooltip>
                        ) : (
                          <Button
                            variant="link"
                            isInline
                            onClick={() => setPendingDelete(s.name)}
                            data-testid={`delete-${s.name}`}
                          >
                            Delete
                          </Button>
                        )}
                      </DataListAction>
                    </DataListCell>,
                  ]}
                />
              </DataListItem>
            );
          })}
        </DataList>
      )}
      {detailName !== null && (
        <SandboxDetail name={detailName} onClose={() => setDetailName(null)} />
      )}
      <StartModal
        name={pendingStart}
        onConfirm={async () => {
          const name = pendingStart;
          setPendingStart(null);
          if (name !== null) {
            await start(name);
          }
        }}
        onClose={() => setPendingStart(null)}
      />
      <StopModal
        name={pendingStop}
        onConfirm={async () => {
          const name = pendingStop;
          setPendingStop(null);
          if (name !== null) {
            await stop(name);
          }
        }}
        onClose={() => setPendingStop(null)}
      />
      <DeleteModal
        summary={
          pendingDelete !== null ? sandboxes.find((s) => s.name === pendingDelete) : undefined
        }
        onConfirm={async () => {
          const name = pendingDelete;
          setPendingDelete(null);
          if (name !== null) {
            await remove(name);
          }
        }}
        onClose={() => setPendingDelete(null)}
      />
    </section>
  );
}

function StartModal({
  name,
  onConfirm,
  onClose,
}: {
  name: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal variant="small" isOpen={name !== null} onClose={onClose} aria-label="Start sandbox">
      <ModalHeader
        title="Start sandbox?"
        labelId="start-modal-title"
        description={
          name !== null
            ? `Start ${name}? This resumes the suspended sandbox without a re-launch.`
            : undefined
        }
      />
      <ModalBody />
      <ModalFooter>
        <Button variant="primary" onClick={onConfirm} data-testid="start-confirm">
          Start
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}

function StopModal({
  name,
  onConfirm,
  onClose,
}: {
  name: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal variant="small" isOpen={name !== null} onClose={onClose} aria-label="Stop sandbox">
      <ModalHeader
        title="Stop sandbox?"
        labelId="stop-modal-title"
        description={
          name !== null ? `Stop ${name}? This stops the sandbox's main process.` : undefined
        }
      />
      <ModalBody />
      <ModalFooter>
        <Button variant="primary" onClick={onConfirm} data-testid="stop-confirm">
          Stop
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}

function DeleteModal({
  summary,
  onConfirm,
  onClose,
}: {
  summary: SandboxSummary | undefined;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const name = summary !== undefined ? summary.name : null;
  const isStopped = summary !== undefined && summary.phase === 'stopped';
  return (
    <Modal variant="small" isOpen={name !== null} onClose={onClose} aria-label="Delete sandbox">
      <ModalHeader
        title="Delete sandbox?"
        labelId="delete-modal-title"
        description={name !== null ? `Delete ${name}?` : undefined}
      />
      <ModalBody>
        <p>
          {isStopped
            ? 'no resume — delete to clear'
            : 'This stops and removes the sandbox. A re-launch re-creates it.'}
        </p>
      </ModalBody>
      <ModalFooter>
        <Button variant="danger" onClick={onConfirm} data-testid="delete-confirm">
          Delete
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}
