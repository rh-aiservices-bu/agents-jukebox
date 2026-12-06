/**
 * Harness edit modal (#90; create mode #199) — one catalog row, or a
 * missing key re-created through the same form. The parent mounts it
 * conditionally (`{target && <HarnessEditModal …/>}`), so state resets on
 * every open. In edit mode `key` is immutable (the row identity); in create
 * mode it is a Select over the keys with no row and every other field starts
 * blank. The #113 pair (`exposedPort`/`serviceName`) declares a harness's
 * web UI: the console proxies it at `/apps/<agentId>/` and the agent page
 * offers "Open app".
 */
import {
  type CreateHarnessRequest,
  HARNESS_DISPLAY_NAME_MAX_LENGTH,
  HARNESS_INTERFACES,
  HARNESS_NAMES,
  type Harness,
  type HarnessCatalogEntry,
  type HarnessInterface,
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
import {
  createHarness,
  type HarnessFormErrors,
  mapHarnessFormError,
  updateHarness,
} from '../lib/adminApi';
import {
  HARNESS_CPU_INVALID,
  HARNESS_EXPOSED_PORT_INVALID,
  HARNESS_IMAGE_INVALID,
  HARNESS_MEMORY_INVALID,
  HARNESS_SERVICE_NAME_INVALID,
  HARNESS_VOLUME_SIZE_INVALID,
  parseHarnessDefaultCommand,
  parseHarnessProfileTemplateText,
  parseHarnessSessionCommand,
  validateHarnessCpu,
  validateHarnessDigest,
  validateHarnessDisplayName,
  validateHarnessExposedPort,
  validateHarnessImage,
  validateHarnessMemory,
  validateHarnessPinMatch,
  validateHarnessPinMetadata,
  validateHarnessServiceName,
  validateHarnessVolumeSize,
} from '../lib/adminValidation';

export type HarnessEditModalTarget =
  | { kind: 'edit'; entry: HarnessCatalogEntry }
  | { kind: 'create'; keys: readonly Harness[] }; // the missing keys, never empty

// #354 — the three interface values, in the shared order.
const INTERFACE_LABELS: Record<HarnessInterface, string> = {
  chat: 'Chat',
  terminal: 'Terminal',
  web: 'Web',
};

export interface HarnessEditModalProps {
  target: HarnessEditModalTarget;
  onClose: () => void;
  /** The section closes the modal and reloads the list. */
  onSaved: (entry: HarnessCatalogEntry) => void;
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
  // #354 — the session-layer declaration; create defaults mirror the SQL
  // defaults (`['terminal']`, `[]`, false).
  const [interfaces, setInterfaces] = useState<HarnessInterface[]>(
    entry?.interfaces ?? ['terminal'],
  );
  const [sessionCommand, setSessionCommand] = useState(entry?.sessionCommand.join(', ') ?? '');
  const [sessionResume, setSessionResume] = useState(entry?.sessionResume ?? false);
  const [cpu, setCpu] = useState(entry?.cpu ?? '');
  const [memory, setMemory] = useState(entry?.memory ?? '');
  const [volumeSize, setVolumeSize] = useState(entry?.volumeSize ?? '');
  // #113 — the exposed-service pair (empty strings = null on the wire).
  const [exposedPort, setExposedPort] = useState(
    entry?.exposedPort != null ? String(entry.exposedPort) : '',
  );
  const [serviceName, setServiceName] = useState(entry?.serviceName ?? '');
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

  const toggleInterface = (iface: HarnessInterface, checked: boolean): void => {
    setInterfaces((prev) =>
      checked ? (prev.includes(iface) ? prev : [...prev, iface]) : prev.filter((i) => i !== iface),
    );
    clearError('interfaces');
    // A chat toggle changes whether the command is required.
    clearError('sessionCommand');
  };

  const submit = async (): Promise<void> => {
    const command = parseHarnessDefaultCommand(defaultCommand);
    const session = parseHarnessSessionCommand(sessionCommand, interfaces);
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
      exposedPort: validateHarnessExposedPort(exposedPort),
      serviceName: validateHarnessServiceName(serviceName, exposedPort),
      defaultCommand: command.error,
      sessionCommand: session.error,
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
      interfaces,
      sessionCommand: session.entries,
      sessionResume,
      cpu,
      memory,
      volumeSize: volumeSize === '' ? null : volumeSize,
      exposedPort: exposedPort.trim() === '' ? null : Number(exposedPort),
      serviceName: serviceName.trim() === '' ? null : serviceName.trim(),
      enabled,
      profileTemplate: template.value,
    };
    setIsSubmitting(true);
    try {
      if (target.kind === 'create') {
        // Create mode is a re-create: the boot seed owns the first insert, so
        // a raced (or stale-list) POST is a 409 the admin resolves by editing
        // the row that now exists.
        const body: CreateHarnessRequest = { key, ...fields };
        onSaved(await createHarness(body));
      } else {
        onSaved(await updateHarness(target.entry.key, fields));
      }
    } catch (err) {
      // #189 — one mapper for both modes: a 400 lands under the field its
      // code names, a 409 keeps the modal's form alert.
      setErrors(mapHarnessFormError(err));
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
                    "Comma-separated bare lowercase CLI words; empty runs the harness CLI with its own default. Applies to the agent's next fresh terminal session (Stop/Start or a new sandbox); an open terminal keeps the command it is running."}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Interfaces" fieldId="harness-edit-interfaces-chat">
            {HARNESS_INTERFACES.map((iface) => (
              <Checkbox
                key={iface}
                id={`harness-edit-interfaces-${iface}`}
                label={INTERFACE_LABELS[iface]}
                isChecked={interfaces.includes(iface)}
                onChange={(_e, checked) => toggleInterface(iface, checked)}
              />
            ))}
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-interfaces-helper"
                  variant={errors.interfaces ? 'error' : undefined}
                >
                  {errors.interfaces ??
                    'How the harness can be used. Chat needs a session command below; Web is accepted and unused in this release.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Session command" fieldId="harness-edit-session-command">
            <TextInput
              id="harness-edit-session-command"
              value={sessionCommand}
              aria-describedby="harness-edit-session-command-helper"
              validated={errors.sessionCommand ? 'error' : 'default'}
              onChange={(_e, v) => {
                setSessionCommand(v);
                clearError('sessionCommand');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-session-command-helper"
                  variant={errors.sessionCommand ? 'error' : undefined}
                >
                  {errors.sessionCommand ??
                    'Comma-separated argv tokens the session host runs (a word or a flag such as --model / --flag=value). Required for Chat; at most 8 tokens of 64 bytes each. Applies to the next recreate.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Session resume" fieldId="harness-edit-session-resume">
            <Checkbox
              id="harness-edit-session-resume"
              label="The session host can resume a harness session"
              isChecked={sessionResume}
              onChange={(_e, checked) => {
                setSessionResume(checked);
                clearError('sessionResume');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem id="harness-edit-session-resume-helper">
                  Records that the harness supports reloading a session (session/load). Applies to
                  the next recreate.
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
                    `${HARNESS_VOLUME_SIZE_INVALID} Empty uses the platform default. Applies to newly created agents; existing volumes keep their size.`}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Exposed port" fieldId="harness-edit-exposed-port">
            <TextInput
              id="harness-edit-exposed-port"
              type="number"
              value={exposedPort}
              aria-describedby="harness-edit-exposed-port-helper"
              validated={errors.exposedPort ? 'error' : 'default'}
              onChange={(_e, v) => {
                setExposedPort(v);
                clearError('exposedPort');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-exposed-port-helper"
                  variant={errors.exposedPort ? 'error' : undefined}
                >
                  {errors.exposedPort ??
                    `${HARNESS_EXPOSED_PORT_INVALID} The loopback port the harness serves its web UI on; the console proxies it at the agent page's "Open app". Empty = no app.`}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Service name" fieldId="harness-edit-service-name">
            <TextInput
              id="harness-edit-service-name"
              value={serviceName}
              aria-describedby="harness-edit-service-name-helper"
              validated={errors.serviceName ? 'error' : 'default'}
              onChange={(_e, v) => {
                setServiceName(v);
                clearError('serviceName');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="harness-edit-service-name-helper"
                  variant={errors.serviceName ? 'error' : undefined}
                >
                  {errors.serviceName ??
                    `${HARNESS_SERVICE_NAME_INVALID} Required when an exposed port is set. Applies to newly created agents and the next recreate.`}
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
