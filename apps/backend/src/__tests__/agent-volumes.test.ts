import { describe, expect, it } from 'vitest';
import {
  AgentVolumeError,
  agentVolumeName,
  composeAgentPvc,
  createAgentVolumes,
  type KubeRequest,
  loadAgentVolumeConfig,
} from '../agents/volumes.js';

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';

function makeFakeRequest(
  handler: (req: Parameters<KubeRequest>[0]) => { status: number; body: string },
): { request: KubeRequest; calls: Array<Parameters<KubeRequest>[0]> } {
  const calls: Array<Parameters<KubeRequest>[0]> = [];
  const request: KubeRequest = async (req) => {
    calls.push(req);
    return handler(req);
  };
  return { request, calls };
}

function config(overrides?: Partial<ReturnType<typeof loadAgentVolumeConfig>>) {
  return {
    storageClass: 'ocs-external-storagecluster-cephfs',
    size: '10Gi',
    bindTimeoutMs: 5000,
    namespace: 'openshell',
    ...overrides,
  };
}

describe('agentVolumeName', () => {
  it('composes agent-<id> for a canonical UUID', () => {
    expect(agentVolumeName(AGENT_ID)).toBe(`agent-${AGENT_ID}`);
  });

  it('throws on a non-canonical id', () => {
    expect(() => agentVolumeName('not-a-uuid')).toThrow();
    expect(() => agentVolumeName(AGENT_ID.toUpperCase())).toThrow();
  });
});

describe('composeAgentPvc', () => {
  it('shape — deep-equals the expected manifest, storageClassName set', () => {
    expect(
      composeAgentPvc({
        agentId: AGENT_ID,
        workspace: 'default',
        storageClass: 'ocs-external-storagecluster-cephfs',
        size: '10Gi',
      }),
    ).toEqual({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: `agent-${AGENT_ID}`,
        labels: {
          'openshell.ai/sandbox-attachable': 'true',
          'openshell.ai/sandbox-attachable-workspace': 'default',
          'agents-jukebox.io/agent': AGENT_ID,
        },
      },
      spec: {
        accessModes: ['ReadWriteMany'],
        resources: { requests: { storage: '10Gi' } },
        storageClassName: 'ocs-external-storagecluster-cephfs',
      },
    });
  });

  it('omits storageClassName when storageClass is empty (cluster default)', () => {
    const pvc = composeAgentPvc({
      agentId: AGENT_ID,
      workspace: 'default',
      storageClass: '',
      size: '10Gi',
    });
    expect('storageClassName' in (pvc.spec as Record<string, unknown>)).toBe(false);
  });
});

describe('loadAgentVolumeConfig', () => {
  it('defaults — no env set', () => {
    expect(loadAgentVolumeConfig({})).toEqual({
      storageClass: '',
      size: '10Gi',
      bindTimeoutMs: 60_000,
      namespace: undefined,
    });
  });

  it('reads env overrides', () => {
    expect(
      loadAgentVolumeConfig({
        AGENT_VOLUME_STORAGE_CLASS: 'custom-class',
        AGENT_VOLUME_SIZE: '20Gi',
        AGENT_VOLUME_BIND_TIMEOUT_MS: '1000',
        AGENT_VOLUME_NAMESPACE: 'ns',
      }),
    ).toEqual({ storageClass: 'custom-class', size: '20Gi', bindTimeoutMs: 1000, namespace: 'ns' });
  });

  it('throws on a malformed size', () => {
    expect(() => loadAgentVolumeConfig({ AGENT_VOLUME_SIZE: '10gb' })).toThrow();
  });
});

describe('createAgentVolumes.provision', () => {
  it('creates and resolves once the PVC reports Bound', async () => {
    const volumeName = agentVolumeName(AGENT_ID);
    let getCount = 0;
    const { request, calls } = makeFakeRequest((req) => {
      if (req.method === 'POST') {
        return { status: 201, body: '' };
      }
      getCount += 1;
      const phase = getCount < 2 ? 'Pending' : 'Bound';
      return { status: 200, body: JSON.stringify({ status: { phase } }) };
    });

    const volumes = createAgentVolumes({
      config: config(),
      workspace: 'default',
      request,
      sleep: async () => {},
    });

    await volumes.provision({ agentId: AGENT_ID, volumeName });

    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.path).toBe('/api/v1/namespaces/openshell/persistentvolumeclaims');
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
  });

  it('create_failed — non-201 on create', async () => {
    const { request } = makeFakeRequest(() => ({ status: 409, body: 'conflict' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(
      volumes.provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) }),
    ).rejects.toMatchObject({ code: 'create_failed', httpStatus: 409 });
  });

  it('bind_failed — phase Lost', async () => {
    const { request } = makeFakeRequest((req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      return { status: 200, body: JSON.stringify({ status: { phase: 'Lost' } }) };
    });
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(
      volumes.provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) }),
    ).rejects.toMatchObject({ code: 'bind_failed' });
  });

  it('bind_timeout — never reaches Bound before the deadline', async () => {
    const { request } = makeFakeRequest((req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      return { status: 200, body: JSON.stringify({ status: { phase: 'Pending' } }) };
    });
    let t = 0;
    const volumes = createAgentVolumes({
      config: config({ bindTimeoutMs: 10 }),
      workspace: 'default',
      request,
      sleep: async () => {
        t += 20;
      },
      now: () => t,
    });

    await expect(
      volumes.provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) }),
    ).rejects.toMatchObject({ code: 'bind_timeout' });
  });
});

describe('createAgentVolumes.remove', () => {
  it.each([200, 202, 404])('treats HTTP %s as success', async (status) => {
    const { request, calls } = makeFakeRequest(() => ({ status, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await volumes.remove('agent-x');

    expect(calls[0]).toMatchObject({
      method: 'DELETE',
      path: '/api/v1/namespaces/openshell/persistentvolumeclaims/agent-x',
    });
  });

  it('delete_failed — any other status', async () => {
    const { request } = makeFakeRequest(() => ({ status: 500, body: 'boom' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(volumes.remove('agent-x')).rejects.toMatchObject({
      code: 'delete_failed',
      httpStatus: 500,
    });
  });
});

describe('createAgentVolumes.orphan', () => {
  it.each([200, 404])('treats HTTP %s as success and sends the merge patch', async (status) => {
    const { request, calls } = makeFakeRequest(() => ({ status, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await volumes.orphan('agent-x');

    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      path: '/api/v1/namespaces/openshell/persistentvolumeclaims/agent-x',
      contentType: 'application/merge-patch+json',
      body: {
        metadata: {
          labels: { 'agents-jukebox.io/orphaned': 'true', 'openshell.ai/sandbox-attachable': null },
        },
      },
    });
  });

  it('orphan_failed — any other status', async () => {
    const { request } = makeFakeRequest(() => ({ status: 500, body: 'boom' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(volumes.orphan('agent-x')).rejects.toMatchObject({ code: 'orphan_failed' });
  });
});

describe('createAgentVolumes namespace fallback', () => {
  it('uses readNamespace() when config.namespace is unset', async () => {
    const { request, calls } = makeFakeRequest(() => ({ status: 404, body: '' }));
    const volumes = createAgentVolumes({
      config: config({ namespace: undefined }),
      workspace: 'default',
      request,
      readNamespace: () => 'from-sa-file',
    });

    await volumes.remove('agent-x');

    expect(calls[0]?.path).toBe('/api/v1/namespaces/from-sa-file/persistentvolumeclaims/agent-x');
  });
});

describe('AgentVolumeError', () => {
  it('carries code, message and optional httpStatus', () => {
    const err = new AgentVolumeError('create_failed', 'boom', 409);
    expect(err.code).toBe('create_failed');
    expect(err.message).toBe('boom');
    expect(err.httpStatus).toBe(409);
    expect(err).toBeInstanceOf(Error);
  });
});
