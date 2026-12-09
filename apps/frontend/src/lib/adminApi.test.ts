import { describe, expect, it } from 'vitest';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import {
  createHarness,
  deleteHarness,
  HARNESS_EXISTS_MESSAGE,
  HARNESS_IN_USE_MESSAGE,
  HARNESS_SAVE_FAILED_MESSAGE,
  listAllHarnesses,
  listEnabledHarnesses,
  mapHarnessFormError,
  updateHarness,
} from './adminApi';
import { ApiError } from '@agents-jukebox/client-logic/api';

const ENTRY = {
  key: 'ccbox',
  displayName: null,
  image: `quay.io/example/ccbox:1@sha256:${'a'.repeat(64)}`,
  tag: '1',
  digest: 'a'.repeat(64),
  defaultCommand: [],
  cpu: '2',
  memory: '4Gi',
  volumeSize: null,
  enabled: true,
  profileTemplate: null,
  exposedPort: null,
  serviceName: null,
  interfaces: ['terminal'],
  sessionCommand: [],
  sessionResume: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('adminApi', () => {
  it('listEnabledHarnesses GETs the enabled-only read', async () => {
    const mock = stubApi({ 'GET /api/harnesses': { status: 200, body: [ENTRY] } });
    await expect(listEnabledHarnesses()).resolves.toEqual([ENTRY]);
    expect(mock.mock.calls[0]?.[0]).toBe('/api/harnesses');
  });

  it('listAllHarnesses GETs the admin list', async () => {
    const mock = stubApi({ 'GET /api/admin/harnesses': { status: 200, body: [ENTRY] } });
    await expect(listAllHarnesses()).resolves.toEqual([ENTRY]);
    expect(mock.mock.calls[0]?.[0]).toBe('/api/admin/harnesses');
  });

  it('createHarness POSTs the request body as JSON', async () => {
    const mock = stubApi({ 'POST /api/admin/harnesses': { status: 201, body: ENTRY } });
    const body = {
      key: 'ccbox' as const,
      image: ENTRY.image,
      cpu: '2',
      memory: '4Gi',
    };
    await expect(createHarness(body)).resolves.toEqual(ENTRY);
    const call = mock.mock.calls[0];
    expect(call?.[0]).toBe('/api/admin/harnesses');
    expect(call?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual(body);
  });

  it('updateHarness PUTs to the key path with the patch', async () => {
    const mock = stubApi({ 'PUT /api/admin/harnesses/qcbox': { status: 200, body: ENTRY } });
    await updateHarness('qcbox', { enabled: false });
    const call = mock.mock.calls[0];
    expect(call?.[0]).toBe('/api/admin/harnesses/qcbox');
    expect(call?.[1]?.method).toBe('PUT');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ enabled: false });
  });

  it('deleteHarness DELETEs the key path', async () => {
    const mock = stubApi({ 'DELETE /api/admin/harnesses/qcbox': { status: 204 } });
    await deleteHarness('qcbox');
    const call = mock.mock.calls[0];
    expect(call?.[0]).toBe('/api/admin/harnesses/qcbox');
    expect(call?.[1]?.method).toBe('DELETE');
  });

  it('a failure surfaces as an ApiError with the server code', async () => {
    stubApi({
      'PUT /api/admin/harnesses/qcbox': {
        status: 409,
        body: { error: { code: 'harness_in_use', message: 'in use' } },
      },
    });
    await expect(updateHarness('qcbox', { enabled: false })).rejects.toMatchObject({
      status: 409,
      code: 'harness_in_use',
    });
    await expect(updateHarness('qcbox', { enabled: false })).rejects.toBeInstanceOf(ApiError);
  });
});

// #189 — the harness form's server refusals: a `invalid_*` 400 names exactly
// one field, so it renders under that field (the backend's fixed bound
// sentence); the codes with no field of their own and anything unclassified
// keep the form alert with our own copy — a raw server string never becomes
// the form's headline.
describe('mapHarnessFormError', () => {
  it.each([
    ['invalid_image', 'image'],
    ['invalid_tag', 'tag'],
    ['invalid_digest', 'digest'],
    ['invalid_cpu', 'cpu'],
    ['invalid_memory', 'memory'],
    ['invalid_volume_size', 'volumeSize'],
    ['invalid_default_command', 'defaultCommand'],
    ['invalid_profile_template', 'profileTemplate'],
    ['invalid_display_name', 'displayName'],
  ])('maps %s to the %s field', (code, field) => {
    expect(mapHarnessFormError(new ApiError(400, code, 'the bound says so'))).toEqual({
      [field]: 'the bound says so',
    });
  });

  it('maps harness_exists to the fixed form sentence', () => {
    expect(
      mapHarnessFormError(new ApiError(409, 'harness_exists', 'a row already exists')),
    ).toEqual({ form: HARNESS_EXISTS_MESSAGE });
  });

  it('maps harness_in_use to the fixed form sentence', () => {
    expect(mapHarnessFormError(new ApiError(409, 'harness_in_use', 'in use'))).toEqual({
      form: HARNESS_IN_USE_MESSAGE,
    });
  });

  it('maps any other ApiError to the fixed form sentence, not the server text', () => {
    expect(mapHarnessFormError(new ApiError(500, 'internal', 'db write failed'))).toEqual({
      form: HARNESS_SAVE_FAILED_MESSAGE,
    });
  });

  it('maps a non-ApiError to the fixed form sentence', () => {
    expect(mapHarnessFormError(new Error('boom'))).toEqual({
      form: HARNESS_SAVE_FAILED_MESSAGE,
    });
  });
});
