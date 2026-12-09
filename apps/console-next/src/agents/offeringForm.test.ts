import { describe, expect, it } from 'vitest';
import {
  DOCUMENT_TOO_LARGE,
  FIRST_TASK_MAX_LENGTH,
  FIRST_TASK_TOO_LONG,
  nextIdempotencyKey,
  OFFERING_DOCUMENT_MAX_BYTES,
  summarizeOffering,
  validateOfferingForm,
} from './offeringForm';

const DOCUMENT = JSON.stringify({
  metadata: { id: 'data-analysis', name: 'Data Analysis' },
  release: { version: '1.0.0' },
  runtime: {
    harness: 'ocbox',
    image: 'quay.io/example/agent:1',
    interface: { primary: 'chat', supported: ['chat', 'terminal'] },
  },
  configuration: {
    connections: [
      { id: 'model', kind: 'openai', source: 'user', required: true },
      { id: 'optional', kind: 'openai', source: 'user' },
    ],
    defaults: { allowedHosts: ['pypi.org'] },
  },
});

describe('summarizeOffering', () => {
  it('summarizes a JSON document (the Q3 rule: JSON only)', () => {
    expect(summarizeOffering(DOCUMENT)).toEqual({
      id: 'data-analysis',
      name: 'Data Analysis',
      version: '1.0.0',
      harness: 'ocbox',
      registry: 'quay.io',
      interfaces: 'chat (chat, terminal)',
      requiredConnections: ['model (openai, user)'],
      allowedHosts: ['pypi.org'],
    });
  });

  it('returns undefined for YAML, non-object JSON and malformed text', () => {
    expect(summarizeOffering('metadata:\n  id: x\n')).toBeUndefined();
    expect(summarizeOffering('42')).toBeUndefined();
    expect(summarizeOffering('{not json')).toBeUndefined();
  });
});

describe('validateOfferingForm', () => {
  it('requires a document and a valid name', () => {
    const errors = validateOfferingForm({ document: undefined, name: '', firstTask: '' });
    expect(errors.document).toBeDefined();
    expect(errors.name).toBeDefined();
    expect(errors.firstTask).toBeUndefined();
  });

  it('bounds the document at 256 KiB', () => {
    const errors = validateOfferingForm({
      document: 'x'.repeat(OFFERING_DOCUMENT_MAX_BYTES + 1),
      name: 'valid-name',
      firstTask: '',
    });
    expect(errors.document).toBe(DOCUMENT_TOO_LARGE);
    expect(
      validateOfferingForm({ document: '{}', name: 'valid-name', firstTask: '' }).document,
    ).toBeUndefined();
  });

  it('bounds the first task', () => {
    expect(
      validateOfferingForm({
        document: '{}',
        name: 'valid-name',
        firstTask: 'x'.repeat(FIRST_TASK_MAX_LENGTH + 1),
      }).firstTask,
    ).toBe(FIRST_TASK_TOO_LONG);
  });
});

describe('nextIdempotencyKey', () => {
  const submission = { document: DOCUMENT, name: 'agent-one', firstTask: undefined };

  it('reuses the key for an identical retry', () => {
    const first = nextIdempotencyKey(undefined, submission, () => 'key-1');
    expect(first.key).toBe('key-1');
    expect(nextIdempotencyKey(first, { ...submission }, () => 'key-2')).toBe(first);
  });

  it('rotates the key when the document, the name or the first task changes', () => {
    const first = nextIdempotencyKey(undefined, submission, () => 'key-1');
    expect(nextIdempotencyKey(first, { ...submission, document: '{}' }, () => 'key-2').key).toBe(
      'key-2',
    );
    expect(nextIdempotencyKey(first, { ...submission, name: 'other' }, () => 'key-3').key).toBe(
      'key-3',
    );
    expect(
      nextIdempotencyKey(first, { ...submission, firstTask: 'do it' }, () => 'key-4').key,
    ).toBe('key-4');
  });
});
