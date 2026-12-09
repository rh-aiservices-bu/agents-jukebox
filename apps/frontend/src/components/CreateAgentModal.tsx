/**
 * Create-agent modal (#82). The parent mounts it conditionally
 * (`{isCreateOpen && <CreateAgentModal …/>}`), so state resets on every open.
 * Exemplars: sardeenz `LoadModelDialog.tsx` (fields, footer order), `App.tsx`
 * (MenuToggle-driven popup).
 */

import {
  type AgentFormErrors,
  createAgent,
  listSharedVolumes,
  mapAgentFormError,
} from '@agents-jukebox/client-logic/agentApi';
import {
  HARNESS_REQUIRED,
  validateAgentDescription,
  validateAgentName,
} from '@agents-jukebox/client-logic/agentValidation';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AgentDetail, HarnessCatalogEntry, SharedVolumeSummary } from '@agents-jukebox/shared';
import { HARNESS_CLI, type Harness } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Form,
  FormGroup,
  FormHelperText,
  FormSelect,
  FormSelectOption,
  HelperText,
  HelperTextItem,
  MenuToggle,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Radio,
  Select,
  SelectList,
  SelectOption,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';
import { listEnabledHarnesses } from '../lib/adminApi';
import { AgentIdentityFields } from './AgentIdentityFields';

export interface CreateAgentModalProps {
  onClose: () => void;
  onCreated: (agent: AgentDetail) => void;
}

export function CreateAgentModal({ onClose, onCreated }: CreateAgentModalProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [harness, setHarness] = useState<Harness | undefined>(undefined);
  const [isHarnessOpen, setIsHarnessOpen] = useState(false);
  const [errors, setErrors] = useState<AgentFormErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  // #90 — the enabled harness catalog (the admin's curation is the list; the
  // backend re-checks it, invariant 8).
  const [harnessCatalog, setHarnessCatalog] = useState<HarnessCatalogEntry[] | undefined>(
    undefined,
  );
  const [catalogError, setCatalogError] = useState<string | undefined>(undefined);
  const [catalogReloadKey, setCatalogReloadKey] = useState(0);
  // #92 — the shared-volume registry (the create modal's storage picker).
  const [storageMode, setStorageMode] = useState<'private' | 'shared'>('private');
  const [sharedVolumeName, setSharedVolumeName] = useState<string | undefined>(undefined);
  const [sharedVolumes, setSharedVolumes] = useState<SharedVolumeSummary[] | undefined>(undefined);
  const [volumeError, setVolumeError] = useState<string | undefined>(undefined);
  const [volumeReloadKey, setVolumeReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: catalogReloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setCatalogError(undefined);
    const load = async (): Promise<void> => {
      try {
        const rows = await listEnabledHarnesses();
        if (!cancelled) {
          setHarnessCatalog(rows);
        }
      } catch (err) {
        if (!cancelled) {
          setCatalogError(
            err instanceof ApiError ? err.message : 'Failed to load the harness catalog.',
          );
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [catalogReloadKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: volumeReloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setVolumeError(undefined);
    const load = async (): Promise<void> => {
      try {
        const rows = await listSharedVolumes();
        if (!cancelled) {
          setSharedVolumes(rows);
        }
      } catch (err) {
        if (!cancelled) {
          setVolumeError(
            err instanceof ApiError ? err.message : 'Failed to load the shared volumes.',
          );
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [volumeReloadKey]);

  const submit = async (): Promise<void> => {
    const next: AgentFormErrors = {
      name: validateAgentName(name),
      description: validateAgentDescription(description),
      harness: harness ? undefined : HARNESS_REQUIRED,
      // #92 — a shared-mode create must pick a registered volume.
      sharedVolume:
        storageMode === 'shared' && sharedVolumeName === undefined
          ? 'Pick a shared volume, or switch back to a private one.'
          : undefined,
    };
    if (next.name || next.description || next.harness || next.sharedVolume) {
      setErrors(next);
      return;
    }
    setIsSubmitting(true);
    try {
      const agent = await createAgent({
        name,
        description,
        harness: harness as Harness,
        storageMode,
        // Private sends no sharedVolumeName (today's wire shape unchanged);
        // shared sends the picked registry key (D1: the wire carries the key).
        ...(storageMode === 'shared' ? { sharedVolumeName } : {}),
      });
      onCreated(agent);
    } catch (err) {
      setErrors(mapAgentFormError(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      variant="medium"
      isOpen
      onClose={onClose}
      aria-labelledby="create-agent-title"
      elementToFocus="#create-agent-name"
      // PF6 Modal listens for Escape on the document and, when
      // `onEscapePress` is given, calls ONLY that handler (never
      // `onClose` too) — see Modal.js `handleEscKeyClick`. Without this,
      // Escape pressed to dismiss the open harness listbox also closed
      // the whole modal and discarded the typed name/description
      // (verify-82-r2 D4), because the Select's own Escape handling (it
      // closes the menu via `onOpenChangeKeys`) and the Modal's
      // document-level listener both fire on the same keydown.
      onEscapePress={() => {
        if (!isHarnessOpen) {
          onClose();
        }
      }}
    >
      <ModalHeader title="Create agent" labelId="create-agent-title" />
      <ModalBody>
        {errors.form && <Alert variant="danger" isInline isLiveRegion title={errors.form} />}
        <Form
          id="create-agent-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <AgentIdentityFields
            idPrefix="create-agent"
            name={name}
            description={description}
            nameError={errors.name}
            descriptionError={errors.description}
            onNameChange={(v) => {
              setName(v);
              setErrors((prev) => ({ ...prev, name: undefined, form: undefined }));
            }}
            onDescriptionChange={(v) => {
              setDescription(v);
              setErrors((prev) => ({ ...prev, description: undefined, form: undefined }));
            }}
          />
          <FormGroup label="Harness" isRequired fieldId="create-agent-harness">
            <Select
              isOpen={isHarnessOpen}
              selected={harness}
              onSelect={(_e, v) => {
                setHarness(v as Harness);
                setIsHarnessOpen(false);
                setErrors((prev) => ({ ...prev, harness: undefined, form: undefined }));
              }}
              onOpenChange={setIsHarnessOpen}
              shouldFocusToggleOnSelect
              // The modal's FocusTrap only traps its own subtree; the default
              // `appendTo: document.body` portal renders the listbox as a
              // sibling of the trapped box, so the trap bounces focus back to
              // the toggle on ArrowDown and the Modal's sibling-hiding marks
              // the portaled listbox `aria-hidden` (verify-82-r1 D1/D2).
              // `appendTo: 'inline'` keeps the menu inside the modal's own
              // subtree instead of portaling it to `document.body`.
              popperProps={{ appendTo: 'inline' }}
              toggle={(ref) => (
                <MenuToggle
                  ref={ref}
                  id="create-agent-harness"
                  isFullWidth
                  isExpanded={isHarnessOpen}
                  status={errors.harness ? 'danger' : undefined}
                  onClick={() => setIsHarnessOpen((o) => !o)}
                  aria-describedby="create-agent-harness-helper"
                >
                  {harness ?? 'Select a harness'}
                </MenuToggle>
              )}
            >
              <SelectList aria-label="Harnesses">
                {(harnessCatalog ?? []).map((entry) => (
                  <SelectOption
                    key={entry.key}
                    value={entry.key}
                    description={entry.displayName ?? `CLI: ${HARNESS_CLI[entry.key]}`}
                  >
                    {entry.key}
                  </SelectOption>
                ))}
              </SelectList>
            </Select>
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="create-agent-harness-helper"
                  variant={errors.harness ? 'error' : undefined}
                >
                  {errors.harness ??
                    (catalogError !== undefined
                      ? catalogError
                      : harnessCatalog === undefined
                        ? 'Loading the harness catalog…'
                        : harnessCatalog.length === 0
                          ? 'No harnesses are enabled by an administrator.'
                          : 'Every enabled harness in the catalog is available.')}
                </HelperTextItem>
                {catalogError !== undefined && (
                  <Button
                    variant="link"
                    size="sm"
                    isInline
                    onClick={() => setCatalogReloadKey((k) => k + 1)}
                  >
                    Retry
                  </Button>
                )}
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup role="radiogroup" isInline label="Storage" fieldId="create-agent-storage">
            <Radio
              id="create-agent-storage-private"
              name="create-agent-storage"
              label="Private volume"
              isChecked={storageMode === 'private'}
              onChange={() => {
                setStorageMode('private');
                setErrors((prev) => ({ ...prev, sharedVolume: undefined, form: undefined }));
              }}
              description="A volume only this agent uses."
            />
            <Radio
              id="create-agent-storage-shared"
              name="create-agent-storage"
              label="Shared volume"
              isChecked={storageMode === 'shared'}
              onChange={() => {
                setStorageMode('shared');
                setErrors((prev) => ({ ...prev, sharedVolume: undefined, form: undefined }));
              }}
              description="An administrator-registered PVC, mounted at /sandbox/shared/<name>."
            />
          </FormGroup>
          {storageMode === 'shared' && (
            <FormGroup label="Shared volume">
              {sharedVolumes !== undefined &&
              sharedVolumes.length === 0 &&
              volumeError === undefined ? (
                <>
                  {/* D7 — the empty registry shows the guidance instead of a
                    dead select (a control with no pickable option). The
                    submit-time field error still renders here — the helper
                    is the only surface the message can appear on. */}
                  <FormHelperText>
                    <HelperText>
                      <HelperTextItem
                        id="create-agent-shared-volume-helper"
                        variant={errors.sharedVolume ? 'error' : undefined}
                      >
                        {errors.sharedVolume ??
                          'No shared volumes are registered by an administrator.'}
                      </HelperTextItem>
                    </HelperText>
                  </FormHelperText>
                </>
              ) : (
                <>
                  <FormSelect
                    id="create-agent-shared-volume"
                    aria-describedby="create-agent-shared-volume-helper"
                    validated={errors.sharedVolume ? 'error' : 'default'}
                    value={sharedVolumeName ?? ''}
                    onChange={(_e, v) => {
                      setSharedVolumeName(v === '' ? undefined : v);
                      setErrors((prev) => ({ ...prev, sharedVolume: undefined, form: undefined }));
                    }}
                  >
                    <FormSelectOption key="empty" value="" label="Select a shared volume" />
                    {(sharedVolumes ?? []).map((volume) => (
                      <FormSelectOption
                        key={volume.pvcName}
                        value={volume.pvcName}
                        label={volume.displayName}
                      />
                    ))}
                  </FormSelect>
                  <FormHelperText>
                    <HelperText>
                      <HelperTextItem
                        id="create-agent-shared-volume-helper"
                        variant={errors.sharedVolume ? 'error' : undefined}
                      >
                        {errors.sharedVolume ??
                          (volumeError !== undefined
                            ? volumeError
                            : sharedVolumes === undefined
                              ? 'Loading the shared volumes…'
                              : 'The volume mounts read-write at /sandbox/shared/<name>.')}
                      </HelperTextItem>
                      {volumeError !== undefined && (
                        <Button
                          variant="link"
                          size="sm"
                          isInline
                          onClick={() => setVolumeReloadKey((k) => k + 1)}
                        >
                          Retry
                        </Button>
                      )}
                    </HelperText>
                  </FormHelperText>
                </>
              )}
            </FormGroup>
          )}
        </Form>
      </ModalBody>
      <ModalFooter>
        <Button
          type="submit"
          form="create-agent-form"
          variant="primary"
          isLoading={isSubmitting}
          isDisabled={isSubmitting}
        >
          Create
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}
