import { describe, expect, it } from 'vitest';
import { stubApi } from '../test/api';
import {
  createHarness,
  deleteHarness,
  listAllHarnesses,
  listEnabledHarnesses,
  updateHarness,
} from './adminApi';
import { ApiError } from './api';

const ENTRY = {
  key: 'ccbox',
  displayName: null,
  image: `quay.io/guimou/ccbox:1@sha256:${'a'.repeat(64)}`,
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
