/**
 * Create an agent from an offering file (#370, M33 item 25.7).
 *
 * The user brings a file; the console does not read a catalog (the owner's
 * 2026-12-03 decision): pick a YAML or JSON offering document, see what it
 * declares, name the agent, optionally give a first task, create it.
 *
 * Validation is the server's: the modal only enforces the document size cap
 * before upload, the existing name rules and the first-task bound. A JSON
 * document gets a client-side summary (the Q3 decision: JSON only, no new
 * frontend dependency; YAML shows the file name and size). A 422 renders the
 * refused rule names the server reports. The idempotency key is generated in
 * the browser once per open and reused on a retry, so a network failure never
 * creates a second agent.
 *
 * The modal never shows or stores a credential value: an offering names
 * bindings, and the setup page (#369) is where the user provides what is
 * missing. On success the caller navigates to the agent.
 */
import type { ProvisionAgentResponse } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Content,
  ContentVariants,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  List,
  ListItem,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  TextArea,
  TextInput,
} from '@patternfly/react-core';
import { useState } from 'react';
import { createAgentFromOffering } from '../lib/agentApi';
import { validateAgentName } from '../lib/agentValidation';
import { ApiError } from '../lib/api';

// Mirrors the backend's `DEFAULT_OFFERING_MAX_DOCUMENT_BYTES` (256 KiB);
// the deployment may raise its own cap, the modal fails fast before upload.
const OFFERING_DOCUMENT_MAX_BYTES = 256 * 1024;
const FIRST_TASK_MAX_LENGTH = 4096;
const SIZE_UNKNOWN = 'size unknown';

export interface CreateFromOfferingModalProps {
  onClose: () => void;
  /** The created (or replayed) agent — the caller navigates to it. */
  onCreated: (agent: ProvisionAgentResponse['agent']) => void;
}

interface OfferingSummary {
  id?: string;
  name?: string;
  version?: string;
  harness?: string;
  registry?: string;
  interfaces?: string;
  requiredConnections: string[];
  allowedHosts: string[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/** The fields the modal may show before the server validates: JSON only
 *  (Q3). A YAML file — or JSON that does not parse to an object — returns
 *  `undefined` and the modal keeps the name and size. */
function summarizeOffering(text: string): OfferingSummary | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const document = asRecord(parsed);
  if (document === undefined) {
    return undefined;
  }
  const metadata = asRecord(document.metadata);
  const release = asRecord(document.release);
  const runtime = asRecord(document.runtime);
  const iface = asRecord(runtime?.interface);
  const image = asString(runtime?.image);
  const imageRegistry = image?.split('/')[0];
  const configuration = asRecord(document.configuration);
  const defaults = asRecord(configuration?.defaults);
  const requiredConnections = Array.isArray(configuration?.connections)
    ? configuration.connections
        .map(asRecord)
        .filter((connection): connection is Record<string, unknown> => connection !== undefined)
        .filter((connection) => connection.required === true)
        .map((connection) => {
          const id = asString(connection.id) ?? 'unknown';
          const kind = asString(connection.kind) ?? 'unknown';
          const source = asString(connection.source) ?? 'unknown';
          return `${id} (${kind}, ${source})`;
        })
    : [];
  const primary = asString(iface?.primary);
  const supported = asStringArray(iface?.supported);
  return {
    id: asString(metadata?.id),
    name: asString(metadata?.name),
    version: asString(release?.version),
    harness: asString(runtime?.harness),
    registry: imageRegistry,
    interfaces:
      primary === undefined
        ? supported.length === 0
          ? undefined
          : supported.join(', ')
        : `${primary}${supported.length > 0 ? ` (${supported.join(', ')})` : ''}`,
    requiredConnections,
    allowedHosts: asStringArray(defaults?.allowedHosts),
  };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} bytes`;
  }
  if (bytes < 1024 * 1024) {
    const kib = bytes / 1024;
    return `${Number.isInteger(kib) ? kib : kib.toFixed(1)} KiB`;
  }
  const mib = bytes / (1024 * 1024);
  return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
}

function SummaryRow({ term, children }: { term: string; children: string }) {
  return (
    <DescriptionListGroup>
      <DescriptionListTerm>{term}</DescriptionListTerm>
      <DescriptionListDescription>{children}</DescriptionListDescription>
    </DescriptionListGroup>
  );
}

export function CreateFromOfferingModal({ onClose, onCreated }: CreateFromOfferingModalProps) {
  const [document, setDocument] = useState<string | undefined>(undefined);
  const [fileName, setFileName] = useState<string | undefined>(undefined);
  const [fileSize, setFileSize] = useState<number | undefined>(undefined);
  const [summary, setSummary] = useState<OfferingSummary | undefined>(undefined);
  const [name, setName] = useState('');
  const [firstTask, setFirstTask] = useState('');
  const [fileError, setFileError] = useState<string | undefined>(undefined);
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [firstTaskError, setFirstTaskError] = useState<string | undefined>(undefined);
  const [formError, setFormError] = useState<string | undefined>(undefined);
  // The 422 refusal's rule names (`ApiError.requirements`).
  const [rules, setRules] = useState<string[] | undefined>(undefined);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // One key per open (= one confirmed creation). A retry after a failure —
  // a network error, a 502, a 409 provisioning_in_progress — reuses it, so the
  // console records one agent. A new creation opens the modal again and gets
  // a new key.
  const [idempotencyKey] = useState(() => crypto.randomUUID());

  const onFileSelected = async (file: File | undefined): Promise<void> => {
    setFileError(undefined);
    setFormError(undefined);
    setRules(undefined);
    if (file === undefined) {
      setDocument(undefined);
      setFileName(undefined);
      setFileSize(undefined);
      setSummary(undefined);
      return;
    }
    setFileName(file.name);
    setFileSize(file.size);
    setSummary(undefined);
    if (file.size > OFFERING_DOCUMENT_MAX_BYTES) {
      setDocument(undefined);
      setFileError(
        `The offering document is ${formatSize(file.size)}; the limit is ${formatSize(OFFERING_DOCUMENT_MAX_BYTES)}.`,
      );
      return;
    }
    try {
      const text = await file.text();
      setDocument(text);
      setSummary(summarizeOffering(text));
    } catch {
      setDocument(undefined);
      setFileError('The file could not be read.');
    }
  };

  const submit = async (): Promise<void> => {
    const nextNameError = validateAgentName(name);
    const nextFirstTaskError =
      firstTask.length > FIRST_TASK_MAX_LENGTH
        ? `Use at most ${FIRST_TASK_MAX_LENGTH} characters.`
        : undefined;
    if (document === undefined) {
      setFileError(fileError ?? 'Choose an offering file.');
      setNameError(nextNameError);
      setFirstTaskError(nextFirstTaskError);
      return;
    }
    if (nextNameError !== undefined || nextFirstTaskError !== undefined) {
      setNameError(nextNameError);
      setFirstTaskError(nextFirstTaskError);
      return;
    }
    setIsSubmitting(true);
    setFormError(undefined);
    setRules(undefined);
    try {
      const result = await createAgentFromOffering({
        offering: { document },
        name,
        // The modal offers no input fields: an offering with required inputs
        // answers `invalid_task_input` naming the input, shown as the form
        // error. The route defaults a missing `taskInputs` to `{}`; the wire
        // type requires the key, so it is sent empty.
        taskInputs: {},
        ...(firstTask.trim() === '' ? {} : { firstTask }),
        idempotencyKey,
      });
      onCreated(result.agent);
    } catch (err) {
      if (err instanceof ApiError) {
        setFormError(err.message);
        if (err.requirements.length > 0) {
          setRules([...err.requirements]);
        }
      } else {
        setFormError('The agent could not be created.');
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
      aria-labelledby="create-from-offering-title"
      elementToFocus="#create-from-offering-file"
    >
      <ModalHeader
        title="Create agent from an offering file"
        labelId="create-from-offering-title"
      />
      <ModalBody>
        <Content component={ContentVariants.small}>
          Pick an AgentOffering file you already have. The console validates it and creates the
          agent; anything the agent still needs is shown on the agent&apos;s page.
        </Content>
        {formError !== undefined && (
          <Alert variant="danger" isInline isLiveRegion title={formError}>
            {rules !== undefined && (
              <List isPlain>
                {rules.map((rule) => (
                  <ListItem key={rule}>{rule}</ListItem>
                ))}
              </List>
            )}
          </Alert>
        )}
        <Form
          id="create-from-offering-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <FormGroup label="Offering file" isRequired fieldId="create-from-offering-file">
            {/* A native file input: PatternFly 6 has no plain file control
                (its FileUpload reads and previews the text itself), and the
                modal only needs the File handle. */}
            <input
              id="create-from-offering-file"
              type="file"
              accept=".json,.yaml,.yml,application/json"
              aria-describedby="create-from-offering-file-helper"
              onChange={(event) => {
                void onFileSelected(event.currentTarget.files?.[0]);
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="create-from-offering-file-helper"
                  variant={fileError === undefined ? 'default' : 'error'}
                >
                  {fileError ??
                    `YAML or JSON, at most ${formatSize(OFFERING_DOCUMENT_MAX_BYTES)}. The console validates the document.`}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
            {fileName !== undefined && (
              <Content component={ContentVariants.small}>
                {fileName} · {fileSize === undefined ? SIZE_UNKNOWN : formatSize(fileSize)}
              </Content>
            )}
            {summary !== undefined && (
              <DescriptionList isHorizontal aria-label="Offering summary">
                {summary.id !== undefined && <SummaryRow term="ID">{summary.id}</SummaryRow>}
                {summary.name !== undefined && <SummaryRow term="Name">{summary.name}</SummaryRow>}
                {summary.version !== undefined && (
                  <SummaryRow term="Version">{summary.version}</SummaryRow>
                )}
                {summary.harness !== undefined && (
                  <SummaryRow term="Harness">{summary.harness}</SummaryRow>
                )}
                {summary.registry !== undefined && (
                  <SummaryRow term="Image registry">{summary.registry}</SummaryRow>
                )}
                {summary.interfaces !== undefined && (
                  <SummaryRow term="Interfaces">{summary.interfaces}</SummaryRow>
                )}
                <SummaryRow term="Required connections">
                  {summary.requiredConnections.length === 0
                    ? 'None'
                    : summary.requiredConnections.join(', ')}
                </SummaryRow>
                <SummaryRow term="Network openings">
                  {summary.allowedHosts.length === 0 ? 'None' : summary.allowedHosts.join(', ')}
                </SummaryRow>
              </DescriptionList>
            )}
          </FormGroup>
          <FormGroup label="Name" isRequired fieldId="create-from-offering-name">
            <TextInput
              id="create-from-offering-name"
              value={name}
              validated={nameError === undefined ? 'default' : 'error'}
              aria-describedby="create-from-offering-name-helper"
              onChange={(_event, value) => {
                setName(value);
                setNameError(undefined);
                setFormError(undefined);
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="create-from-offering-name-helper"
                  variant={nameError === undefined ? 'default' : 'error'}
                >
                  {nameError ??
                    'A new agent name: 1–63 lowercase letters, digits, ".", "_" or "-". Three identical agents are three names.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="First task" fieldId="create-from-offering-first-task">
            <TextArea
              id="create-from-offering-first-task"
              value={firstTask}
              validated={firstTaskError === undefined ? 'default' : 'error'}
              aria-describedby="create-from-offering-first-task-helper"
              resizeOrientation="vertical"
              onChange={(_event, value) => {
                setFirstTask(value);
                setFirstTaskError(undefined);
                setFormError(undefined);
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="create-from-offering-first-task-helper"
                  variant={firstTaskError === undefined ? 'default' : 'error'}
                >
                  {firstTaskError ??
                    'Optional. Delivered once the setup is complete; it is never logged.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
        </Form>
      </ModalBody>
      <ModalFooter>
        <Button
          type="submit"
          form="create-from-offering-form"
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
