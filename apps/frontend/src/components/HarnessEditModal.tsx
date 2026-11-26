/**
 * Harness edit modal (#90; create mode #199) — one catalog row, or a
 * missing key re-created through the same form. The parent mounts it
 * conditionally (`{target && <HarnessEditModal …/>}`), so state resets on
 * every open. In edit mode `key` is immutable (the row identity); in create
 * mode it is a Select over the keys with no row and every other field starts
 * blank. The #113 pair (`exposedPort`/`serviceName`) has columns but no UI.
 */
import {
  type CreateHarnessRequest,
  HARNESS_DISPLAY_NAME_MAX_LENGTH,
  HARNESS_NAMES,
  type Harness,
  type HarnessCatalogEntry,
} from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Checkbox,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  MenuToggle,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Select,
  SelectList,
  SelectOption,
  TextArea,
  TextInput,
} from '@patternfly/react-core';
import { useState } from 'react';
import { createHarness, updateHarness } from '../lib/adminApi';
import {
  HARNESS_CPU_INVALID,
  HARNESS_IMAGE_INVALID,
  HARNESS_MEMORY_INVALID,
  HARNESS_VOLUME_SIZE_INVALID,
  parseHarnessDefaultCommand,
  parseHarnessProfileTemplateText,
  validateHarnessCpu,
  validateHarnessDigest,
  validateHarnessDisplayName,
  validateHarnessImage,
  validateHarnessMemory,
  validateHarnessPinMatch,
  validateHarnessPinMetadata,
  validateHarnessVolumeSize,
} from '../lib/adminValidation';
import { ApiError } from '../lib/api';

export type HarnessEditModalTarget =
  | { kind: 'edit'; entry: HarnessCatalogEntry }
  | { kind: 'create'; keys: readonly Harness[] }; // the missing keys, never empty

export interface HarnessEditModalProps {
  target: HarnessEditModalTarget;
  onClose: () => void;
  /** The section closes the modal and reloads the list. */
  onSaved: (entry: HarnessCatalogEntry) => void;
}

/** Create mode is a re-create: the boot seed owns the first insert, so a
 *  raced (or stale-list) POST is a 409 the admin resolves by editing the
 *  row that now exists. #189 will absorb this into the shared mapper. */
const HARNESS_EXISTS_MESSAGE =
  'A catalog row for this harness already exists. Close this dialog to see and edit it.';

interface HarnessFormErrors {
  displayName?: string;
  image?: string;
  tag?: string;
  digest?: string;
  cpu?: string;
  memory?: string;
  volumeSize?: string;
  defaultCommand?: string;
  profileTemplate?: string;
  form?: string;
}

export function HarnessEditModal({ target, onClose, onSaved }: HarnessEditModalProps) {
  const entry = target.kind === 'edit' ? target.entry : undefined;
  // The pin owns its metadata: an image edit clears the prefilled tag/digest
  // pair (the backend derives it from the new pin; it refuses a stale one).
  const initialImage = entry?.image ?? '';
  const keyOptions: readonly Harness[] =
    target.kind === 'create' ? HARNESS_NAMES.filter((key) => target.keys.includes(key)) : [];
  const [selectedKey, setSelectedKey] = useState<Harness | undefined>(() =>
    target.kind === 'edit' ? target.entry.key : keyOptions[0],
  );
  const [isKeyOpen, setIsKeyOpen] = useState(false);
  const [displayName, setDisplayName] = useState(entry?.displayName ?? '');
  const [enabled, setEnabled] = useState(entry?.enabled ?? true);
  const [image, setImage] = useState(entry?.image ?? '');
  const [tag, setTag] = useState(entry?.tag ?? '');
  const [digest, setDigest] = useState(entry?.digest ?? '');
  const [defaultCommand, setDefaultCommand] = useState(entry?.defaultCommand.join(', ') ?? '');
  const [cpu, setCpu] = useState(entry?.cpu ?? '');
  const [memory, setMemory] = useState(entry?.memory ?? '');
  const [volumeSize, setVolumeSize] = useState(entry?.volumeSize ?? '');
  const [profileTemplate, setProfileTemplate] = useState(
    entry?.profileTemplate === null || entry?.profileTemplate === undefined
      ? ''
      : JSON.stringify(entry.profileTemplate, null, 2),
  );
  const [errors, setErrors] = useState<HarnessFormErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const clearError = (key: keyof HarnessFormErrors): void => {
    setErrors((prev) => ({ ...prev, [key]: undefined, form: undefined }));
  };

  const submit = async (): Promise<void> => {
    const command = parseHarnessDefaultCommand(defaultCommand);
    const template = parseHarnessProfileTemplateText(profileTemplate);
    const pinMatch = validateHarnessPinMatch(image, tag, digest);
    const next: HarnessFormErrors = {
      displayName: validateHarnessDisplayName(displayName),
      image: validateHarnessImage(image),
      tag: validateHarnessPinMetadata(tag) ?? pinMatch.tag,
      digest: validateHarnessDigest(digest) ?? pinMatch.digest,
      cpu: validateHarnessCpu(cpu),
      memory: validateHarnessMemory(memory),
      volumeSize: validateHarnessVolumeSize(volumeSize),
      defaultCommand: command.error,
      profileTemplate: template.ok ? undefined : template.error,
    };
    if (Object.values(next).some((value) => value !== undefined)) {
      setErrors(next);
      return;
    }
    if (!template.ok) {
      return;
    }
    // One binding per mode so the guard below narrows the create key
    // (`create && selectedKey === undefined` does not narrow a state value).
    const key = target.kind === 'create' ? selectedKey : target.entry.key;
    if (key === undefined) {
      return;
    }
    const fields = {
      displayName: displayName === '' ? null : displayName,
      image,
      // Empty tag/digest re-derive from the image pin server-side.
      tag: tag.trim() === '' ? null : tag,
      digest: digest.trim() === '' ? null : digest,
      defaultCommand: command.entries,
      cpu,
      memory,
      volumeSize: volumeSize === '' ? null : volumeSize,
      enabled,
      profileTemplate: template.value,
    };
    setIsSubmitting(true);
    try {
      if (target.kind === 'create') {
        const body: CreateHarnessRequest = { key, ...fields };
        onSaved(await createHarness(body));
      } else {
        onSaved(await updateHarness(target.entry.key, fields));
      }
    } catch (err) {
      if (target.kind === 'create' && err instanceof ApiError && err.code === 'harness_exists') {
        setErrors({ form: HARNESS_EXISTS_MESSAGE });
      } else {
        setErrors({
          form: err instanceof ApiError ? err.message : 'The harness could not be saved.',
        });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      variant="medium"
      isOpen
      onClose={onClose}
      aria-labelledby="harness-edit-title"
      elementToFocus={
        target.kind === 'create' ? '#harness-create-key' : '#harness-edit-display-name'
      }
      onEscapePress={() => {
        if (isKeyOpen) {
          setIsKeyOpen(false);
        } else {
          onClose();
        }
      }}
    >
      <ModalHeader
        title={target.kind === 'create' ? 'Add harness' : `Edit harness ${target.entry.key}`}
        labelId="harness-edit-title"
      />
      <ModalBody>
        {errors.form && <Alert variant="danger" isInline isLiveRegion title={errors.form} />}
        <Form
          id="harness-edit-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {target.kind === 'create' && (
            <FormGroup label="Key" isRequired fieldId="harness-create-key">
              <Select
                isOpen={isKeyOpen}
                selected={selectedKey}
                onSelect={(_e, value) => {
                  setSelectedKey(value as Harness);
                  setIsKeyOpen(false);
                  clearError('form');
                }}
                onOpenChange={setIsKeyOpen}
                shouldFocusToggleOnSelect
                // The modal's FocusTrap only traps its own subtree; keep the
                // listbox inside it and guard Escape on the list.
                popperProps={{ appendTo: 'inline' }}
                toggle={(ref) => (
                  <MenuToggle
                    ref={ref}
                    id="harness-create-key"
                    isFullWidth
                    isExpanded={isKeyOpen}
                    aria-describedby="harness-create-key-helper"
                    onClick={() => setIsKeyOpen((open) => !open)}
                  >
                    {selectedKey ?? 'Select a key'}
                  </MenuToggle>
                )}
              >
                <SelectList aria-label="Missing harness keys">
                  {keyOptions.map((key) => (
                    <SelectOption key={key} value={key}>
                      {key}
                    </SelectOption>
                  ))}
                </SelectList>
              </Select>
              <FormHelperText>
                <HelperText>
                  <HelperTextItem id="harness-create-key-helper">
                    Only keys missing from the catalog are offered. Re-creating a row starts from
                    the defaults you enter here; the boot seed owns the first insert.
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </FormGroup>
          )}
          <FormGroup label="Display name" fieldId="harness-edit-display-name">
            <TextInput
              id="harness-edit-display-name"
              value={displayName}
              aria-describedby="harness-edit-display-name-helper"
              validated={errors.displayName ? 'error' : 'default'}
              onChange={(_e, v) => {
                setDisplayName(v);
                clearError('displayName');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-display-name-helper"
                  variant={errors.displayName ? 'error' : undefined}
                >
                  {errors.displayName ??
                    `Shown in the agent create list; empty uses the key. At most ${HARNESS_DISPLAY_NAME_MAX_LENGTH} characters.`}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Enabled" fieldId="harness-edit-enabled">
            <Checkbox
              id="harness-edit-enabled"
              label="Listed in the agent create form"
              description="A disabled harness disappears from the create form; existing agents on it keep starting."
              isChecked={enabled}
              onChange={(_e, checked) => {
                setEnabled(checked);
                clearError('form');
              }}
            />
          </FormGroup>
          <FormGroup label="Image" isRequired fieldId="harness-edit-image">
            <TextInput
              id="harness-edit-image"
              isRequired
              value={image}
              aria-describedby="harness-edit-image-helper"
              validated={errors.image ? 'error' : 'default'}
              onChange={(_e, v) => {
                setImage(v);
                if (v !== initialImage) {
                  // The pin owns its metadata: an image edit clears the
                  // prefilled pair (the backend derives it from the new pin;
                  // it refuses a stale one).
                  setTag('');
                  setDigest('');
                  clearError('tag');
                  clearError('digest');
                }
                clearError('image');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-image-helper"
                  variant={errors.image ? 'error' : undefined}
                >
                  {errors.image ?? HARNESS_IMAGE_INVALID}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Tag" fieldId="harness-edit-tag">
            <TextInput
              id="harness-edit-tag"
              value={tag}
              aria-describedby="harness-edit-pin-helper"
              validated={errors.tag ? 'error' : 'default'}
              onChange={(_e, v) => {
                setTag(v);
                clearError('tag');
              }}
            />
          </FormGroup>
          <FormGroup label="Digest" fieldId="harness-edit-digest">
            <TextInput
              id="harness-edit-digest"
              value={digest}
              aria-describedby="harness-edit-pin-helper"
              validated={errors.digest ? 'error' : 'default'}
              onChange={(_e, v) => {
                setDigest(v);
                clearError('digest');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-pin-helper"
                  variant={errors.tag || errors.digest ? 'error' : undefined}
                >
                  {errors.tag ??
                    errors.digest ??
                    'Metadata parsed from the image pin. Cleared automatically when the image changes; leave empty to derive from the image.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Default command" fieldId="harness-edit-default-command">
            <TextInput
              id="harness-edit-default-command"
              value={defaultCommand}
              aria-describedby="harness-edit-default-command-helper"
              validated={errors.defaultCommand ? 'error' : 'default'}
              onChange={(_e, v) => {
                setDefaultCommand(v);
                clearError('defaultCommand');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-default-command-helper"
                  variant={errors.defaultCommand ? 'error' : undefined}
                >
                  {errors.defaultCommand ??
                    'Comma-separated bare CLI words; empty uses the shared CLI default.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="CPU limit" isRequired fieldId="harness-edit-cpu">
            <TextInput
              id="harness-edit-cpu"
              isRequired
              value={cpu}
              aria-describedby="harness-edit-cpu-helper"
              validated={errors.cpu ? 'error' : 'default'}
              onChange={(_e, v) => {
                setCpu(v);
                clearError('cpu');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-cpu-helper"
                  variant={errors.cpu ? 'error' : undefined}
                >
                  {errors.cpu ?? HARNESS_CPU_INVALID}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Memory limit" isRequired fieldId="harness-edit-memory">
            <TextInput
              id="harness-edit-memory"
              isRequired
              value={memory}
              aria-describedby="harness-edit-memory-helper"
              validated={errors.memory ? 'error' : 'default'}
              onChange={(_e, v) => {
                setMemory(v);
                clearError('memory');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-memory-helper"
                  variant={errors.memory ? 'error' : undefined}
                >
                  {errors.memory ?? HARNESS_MEMORY_INVALID}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Volume size" fieldId="harness-edit-volume-size">
            <TextInput
              id="harness-edit-volume-size"
              value={volumeSize}
              aria-describedby="harness-edit-volume-size-helper"
              validated={errors.volumeSize ? 'error' : 'default'}
              onChange={(_e, v) => {
                setVolumeSize(v);
                clearError('volumeSize');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-volume-size-helper"
                  variant={errors.volumeSize ? 'error' : undefined}
                >
                  {errors.volumeSize ??
                    `${HARNESS_VOLUME_SIZE_INVALID} Empty uses the platform default.`}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Profile template" fieldId="harness-edit-profile-template">
            <TextArea
              id="harness-edit-profile-template"
              value={profileTemplate}
              rows={8}
              aria-describedby="harness-edit-profile-template-helper"
              validated={errors.profileTemplate ? 'error' : 'default'}
              onChange={(_e, v) => {
                setProfileTemplate(v);
                clearError('profileTemplate');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-profile-template-helper"
                  variant={errors.profileTemplate ? 'error' : undefined}
                >
                  {errors.profileTemplate ??
                    "Optional JSON object: the relayed credential profile's base (displayName, description, category, credentials, endpoints, binaries, inferenceCapable, discovery). The credential's env var and hosts always drive the entry and endpoints."}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
        </Form>
      </ModalBody>
      <ModalFooter>
        <Button
          type="submit"
          form="harness-edit-form"
          variant="primary"
          isLoading={isSubmitting}
          isDisabled={isSubmitting}
        >
          Save
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}
