/**
 * The offering form (#522): the pure parts of the gallery's confirm step — a
 * JSON-only summary (the Q3 rule: no YAML parser dependency), the client-side
 * bounds the server also enforces, and the idempotency-key rotation rule.
 * Pure, tested.
 */
import { validateAgentName } from '@agents-jukebox/client-logic/agentValidation';

/** Mirrors the backend's DEFAULT_OFFERING_MAX_DOCUMENT_BYTES (256 KiB). */
export const OFFERING_DOCUMENT_MAX_BYTES = 256 * 1024;
export const FIRST_TASK_MAX_LENGTH = 4096;
export const DOCUMENT_REQUIRED = 'Choose an offering file.';
export const DOCUMENT_TOO_LARGE = 'The offering document is larger than 256 KiB.';
export const FIRST_TASK_TOO_LONG = `Use at most ${FIRST_TASK_MAX_LENGTH} characters.`;

export interface OfferingSummary {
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
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    : [];
}

/** JSON only: a YAML document (or non-object JSON) returns `undefined`. */
export function summarizeOffering(text: string): OfferingSummary | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const document = asRecord(parsed);
  if (document === undefined) return undefined;
  const metadata = asRecord(document.metadata);
  const release = asRecord(document.release);
  const runtime = asRecord(document.runtime);
  const iface = asRecord(runtime?.interface);
  const image = asString(runtime?.image);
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
    registry: image?.split('/')[0],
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

export interface OfferingFormInput {
  document: string | undefined;
  name: string;
  firstTask: string;
}

export interface OfferingFormErrors {
  document?: string;
  name?: string;
  firstTask?: string;
}

export function validateOfferingForm(input: OfferingFormInput): OfferingFormErrors {
  const errors: OfferingFormErrors = {};
  if (input.document === undefined) {
    errors.document = DOCUMENT_REQUIRED;
  } else if (new TextEncoder().encode(input.document).byteLength > OFFERING_DOCUMENT_MAX_BYTES) {
    errors.document = DOCUMENT_TOO_LARGE;
  }
  const nameError = validateAgentName(input.name);
  if (nameError !== undefined) errors.name = nameError;
  if (input.firstTask.length > FIRST_TASK_MAX_LENGTH) {
    errors.firstTask = FIRST_TASK_TOO_LONG;
  }
  return errors;
}

export interface PendingSubmission {
  key: string;
  submission: { document: string; name: string; firstTask: string | undefined };
}

/** Reuse the key for an identical resubmission (the retry); rotate it on any
 *  edit — the server's idempotency hash covers the document, the name and the
 *  first task, so an old key would answer 409 `idempotency_conflict`. */
export function nextIdempotencyKey(
  pending: PendingSubmission | undefined,
  submission: PendingSubmission['submission'],
  mint: () => string = () => crypto.randomUUID(),
): PendingSubmission {
  if (
    pending !== undefined &&
    pending.submission.document === submission.document &&
    pending.submission.name === submission.name &&
    pending.submission.firstTask === submission.firstTask
  ) {
    return pending;
  }
  return { key: mint(), submission };
}
