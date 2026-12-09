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
 * refused rule names the server reports. The idempotency key is minted in
 * the browser for one exact submission and reused only by an identical
 * resubmission, so a retry after a network failure never creates a second
 * agent, while editing the document, the name or the first task rotates the
 * key instead of answering 409 `idempotency_conflict`.
 *
 * The modal never shows or stores a credential value: an offering names
 * bindings, and the setup page (#369) is where the user provides what is
 * missing. On success the caller navigates to the agent.
 */

import { createAgentFromOffering } from '@agents-jukebox/client-logic/agentApi';
import { validateAgentName } from '@agents-jukebox/client-logic/agentValidation';
import { ApiError } from '@agents-jukebox/client-logic/api';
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
import { useRef, useState } from 'react';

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
  // A file read is asynchronous; until the LATEST selection's read resolves,
  // nothing of the previous file may be submitted. Submit is disabled while
  // `isReading`, and every read carries a monotonically increasing token so a
  // late completion of a superseded read is discarded (round 2).
  const [isReading, setIsReading] = useState(false);
  const readSequence = useRef(0);
  // The idempotency key belongs to ONE exact submission: the server's
  // idempotency hash covers the offering document, the name and the first
  // task (taskInputs is always `{}` here). An identical resubmission — the
  // retry after an ambiguous failure — reuses the key; editing any of those
  // three fields rotates it, because the old key would answer 409
  // `idempotency_conflict` for the changed body. The first task is compared
  // as it is sent (whitespace-only is absent).
  const pendingKey = useRef<
    | {
        key: string;
        submission: { document: string; name: string; firstTask: string | undefined };
      }
    | undefined
  >(undefined);

  const onFileSelected = async (file: File | undefined): Promise<void> => {
    const readId = readSequence.current + 1;
    readSequence.current = readId;
    // A new selection invalidates everything the previous file showed: its
    // bytes, its summary, its refusal and its in-flight state. The document
    // goes undefined first, so a submit can never post the previous file's
    // bytes while the replacement is still reading.
    setDocument(undefined);
    setSummary(undefined);
    setFileError(undefined);
    setFormError(undefined);
    setRules(undefined);
    setIsReading(false);
    if (file === undefined) {
      setFileName(undefined);
      setFileSize(undefined);
      return;
    }
    setFileName(file.name);
    setFileSize(file.size);
    if (file.size > OFFERING_DOCUMENT_MAX_BYTES) {
      setFileError(
        `The offering document is ${formatSize(file.size)}; the limit is ${formatSize(OFFERING_DOCUMENT_MAX_BYTES)}.`,
      );
      return;
    }
    setIsReading(true);
    let text: string;
    try {
      text = await file.text();
    } catch {
      // Only the latest read owns the state; a superseded failure must not
      // overwrite the newer selection's progress or errors.
      if (readSequence.current !== readId) {
        return;
      }
      setIsReading(false);
      setFileError('The file could not be read.');
      return;
    }
    if (readSequence.current !== readId) {
      // A newer selection superseded this read: its bytes must never become
      // the document the modal would post.
      return;
    }
    setDocument(text);
    setSummary(summarizeOffering(text));
    setIsReading(false);
  };

  const submit = async (): Promise<void> => {
    if (isReading) {
      return;
    }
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
    const firstTaskValue = firstTask.trim() === '' ? undefined : firstTask;
    const current = pendingKey.current;
    const key =
      current !== undefined &&
      current.submission.document === document &&
      current.submission.name === name &&
      current.submission.firstTask === firstTaskValue
        ? current.key
        : crypto.randomUUID();
    pendingKey.current = {
      key,
      submission: { document, name, firstTask: firstTaskValue },
    };
    try {
      const result = await createAgentFromOffering({
        offering: { document },
        name,
        // The modal offers no input fields: an offering with required inputs
        // answers `invalid_task_input` naming the input, shown as the form
        // error. The route defaults a missing `taskInputs` to `{}`; the wire
        // type requires the key, so it is sent empty.
        taskInputs: {},
        ...(firstTaskValue === undefined ? {} : { firstTask: firstTaskValue }),
        idempotencyKey: key,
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
                    (isReading
                      ? 'Reading the file…'
                      : `YAML or JSON, at most ${formatSize(OFFERING_DOCUMENT_MAX_BYTES)}. The console validates the document.`)}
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
          isDisabled={isSubmitting || isReading}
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
