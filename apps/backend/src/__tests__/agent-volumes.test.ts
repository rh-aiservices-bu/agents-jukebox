import { describe, expect, it } from 'vitest';
import {
  type AgentVolumeConfig,
  AgentVolumeError,
  agentVolumeName,
  composeAgentPvc,
  createAgentVolumes,
  isAgentVolumeName,
  isQuotaExceeded,
  type KubeRequest,
  loadAgentVolumeConfig,
} from '../agents/volumes.js';

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const VOLUME_NAME = `agent-${AGENT_ID}`;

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

function config(overrides?: Partial<AgentVolumeConfig>) {
  return {
    storageClass: 'ocs-external-storagecluster-cephfs',
    // The #79 fixture keeps the historical RWX/Immediate pairing so every
    // existing expectation stays a byte-identical manifest; #401's own tests
    // override these.
    accessMode: 'ReadWriteMany' as const,
    bindingMode: 'Immediate' as const,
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
        accessMode: 'ReadWriteMany',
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

  it('#401 — accessMode is the one the deployment configured', () => {
    const pvc = composeAgentPvc({
      agentId: AGENT_ID,
      workspace: 'default',
      storageClass: '',
      accessMode: 'ReadWriteOnce',
      size: '10Gi',
    });
    // The composer's own output: a structural read, not external input.
    const spec = pvc.spec as { accessModes: string[] };
    expect(spec.accessModes).toEqual(['ReadWriteOnce']);
  });

  it('omits storageClassName when storageClass is empty (cluster default)', () => {
    const pvc = composeAgentPvc({
      agentId: AGENT_ID,
      workspace: 'default',
      storageClass: '',
      accessMode: 'ReadWriteMany',
      size: '10Gi',
    });
    expect('storageClassName' in (pvc.spec as Record<string, unknown>)).toBe(false);
  });
});

describe('loadAgentVolumeConfig', () => {
  it('defaults — no env set', () => {
    expect(loadAgentVolumeConfig({})).toEqual({
      storageClass: '',
      // #401 — single-attach storage is the normal case, and #79's
      // create-time Bound wait is kept as the default behaviour.
      accessMode: 'ReadWriteOnce',
      bindingMode: 'Immediate',
      size: '10Gi',
      bindTimeoutMs: 60_000,
      namespace: undefined,
    });
  });

  it('reads env overrides', () => {
    expect(
      loadAgentVolumeConfig({
        AGENT_VOLUME_STORAGE_CLASS: 'custom-class',
        AGENT_VOLUME_ACCESS_MODE: 'ReadWriteMany',
        AGENT_VOLUME_BINDING_MODE: 'WaitForFirstConsumer',
        AGENT_VOLUME_SIZE: '20Gi',
        AGENT_VOLUME_BIND_TIMEOUT_MS: '1000',
        AGENT_VOLUME_NAMESPACE: 'ns',
      }),
    ).toEqual({
      storageClass: 'custom-class',
      accessMode: 'ReadWriteMany',
      bindingMode: 'WaitForFirstConsumer',
      size: '20Gi',
      bindTimeoutMs: 1000,
      namespace: 'ns',
    });
  });

  it('#401 — an unknown access mode or binding mode fails at boot', () => {
    expect(() => loadAgentVolumeConfig({ AGENT_VOLUME_ACCESS_MODE: 'ReadWrite' })).toThrow(
      /AGENT_VOLUME_ACCESS_MODE/,
    );
    expect(() => loadAgentVolumeConfig({ AGENT_VOLUME_BINDING_MODE: 'Immediate ' })).toThrow(
      /AGENT_VOLUME_BINDING_MODE/,
    );
  });

  it('throws on a malformed size', () => {
    expect(() => loadAgentVolumeConfig({ AGENT_VOLUME_SIZE: '10gb' })).toThrow();
  });

  it('AGENT_VOLUME_NAMESPACE="" is treated as unset', () => {
    expect(loadAgentVolumeConfig({ AGENT_VOLUME_NAMESPACE: '' }).namespace).toBeUndefined();
  });

  it('throws on a non-integer AGENT_VOLUME_BIND_TIMEOUT_MS', () => {
    expect(() => loadAgentVolumeConfig({ AGENT_VOLUME_BIND_TIMEOUT_MS: 'soon' })).toThrow(
      /not a valid positive integer/,
    );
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
    // #79 round-1 quality L6: the manifest and content-type reaching the
    // wire were previously untested.
    expect(calls[0]?.contentType).toBe('application/json');
    expect(calls[0]?.body).toEqual(
      composeAgentPvc({
        agentId: AGENT_ID,
        workspace: 'default',
        storageClass: 'ocs-external-storagecluster-cephfs',
        accessMode: 'ReadWriteMany',
        size: '10Gi',
      }),
    );
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
    expect(calls[1]?.path).toBe(
      `/api/v1/namespaces/openshell/persistentvolumeclaims/${volumeName}`,
    );
  });

  // #401 — a WaitForFirstConsumer claim binds only once its first pod
  // schedules, so provision must NOT wait: it creates the claim and the wait
  // moves to awaitBound, which the runtime calls after the sandbox exists.
  it('WaitForFirstConsumer — provision creates the claim and does not wait (#401)', async () => {
    const { request, calls } = makeFakeRequest((req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      return { status: 200, body: JSON.stringify({ status: { phase: 'Pending' } }) };
    });
    const volumes = createAgentVolumes({
      config: config({ bindingMode: 'WaitForFirstConsumer', accessMode: 'ReadWriteOnce' }),
      workspace: 'default',
      request,
      // Left unbound forever: a wait here would loop to the deadline.
      sleep: async () => {},
    });

    await expect(
      volumes.provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) }),
    ).resolves.toBeUndefined();
    // One POST, no Bound GET — the claim is created and the route answers.
    expect(calls.map((c) => c.method)).toEqual(['POST']);
    expect(calls[0]?.body).toEqual(
      composeAgentPvc({
        agentId: AGENT_ID,
        workspace: 'default',
        storageClass: 'ocs-external-storagecluster-cephfs',
        accessMode: 'ReadWriteOnce',
        size: '10Gi',
      }),
    );
  });

  it('awaitBound — resolves once the claim the sandbox just bound reports Bound (#401)', async () => {
    let getCount = 0;
    const { request, calls } = makeFakeRequest((req) => {
      expect(req.method).toBe('GET');
      getCount += 1;
      return {
        status: 200,
        body: JSON.stringify({ status: { phase: getCount === 1 ? 'Pending' : 'Bound' } }),
      };
    });
    const volumes = createAgentVolumes({
      config: config({ bindingMode: 'WaitForFirstConsumer' }),
      workspace: 'default',
      request,
      sleep: async () => {},
    });

    await expect(volumes.awaitBound(agentVolumeName(AGENT_ID))).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.path).toBe(
      `/api/v1/namespaces/openshell/persistentvolumeclaims/${agentVolumeName(AGENT_ID)}`,
    );
  });

  it('awaitBound — a claim that never binds is the named bind_timeout (#401)', async () => {
    const { request } = makeFakeRequest(() => ({
      status: 200,
      body: JSON.stringify({ status: { phase: 'Pending' } }),
    }));
    let t = 0;
    const volumes = createAgentVolumes({
      config: config({ bindingMode: 'WaitForFirstConsumer', bindTimeoutMs: 10 }),
      workspace: 'default',
      request,
      sleep: async () => {
        t += 20;
      },
      now: () => t,
    });

    await expect(volumes.awaitBound(agentVolumeName(AGENT_ID))).rejects.toMatchObject({
      code: 'bind_timeout',
    });
  });

  it('awaitBound — an Immediate claim that is already Bound costs one GET (#401)', async () => {
    const { request, calls } = makeFakeRequest(() => ({
      status: 200,
      body: JSON.stringify({ status: { phase: 'Bound' } }),
    }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(volumes.awaitBound(agentVolumeName(AGENT_ID))).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('awaitBound — refuses a name that is not agent-<uuid> without a request (#401)', async () => {
    const { request, calls } = makeFakeRequest(() => ({
      status: 200,
      body: JSON.stringify({ status: { phase: 'Bound' } }),
    }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(volumes.awaitBound('someone-elses-pvc')).rejects.toThrow(/agent-<uuid>/);
    expect(calls).toHaveLength(0);
  });

  // #94 — the per-harness `volume_size` override from the harnesses catalog
  // row: the override wins over the global `AGENT_VOLUME_SIZE`, its absence
  // falls back to it, and an invalid override fails loudly before any
  // request (the guard beside the volumeName assertion above).
  it('a size override reaches composeAgentPvc instead of the global size (#94)', async () => {
    const { request, calls } = makeFakeRequest((req) => {
      if (req.method === 'POST') {
        return { status: 201, body: '' };
      }
      return { status: 200, body: JSON.stringify({ status: { phase: 'Bound' } }) };
    });
    const volumes = createAgentVolumes({
      config: config(),
      workspace: 'default',
      request,
      sleep: async () => {},
    });
    await volumes.provision({
      agentId: AGENT_ID,
      volumeName: agentVolumeName(AGENT_ID),
      size: '25Gi',
    });
    expect(calls[0]?.body).toEqual(
      composeAgentPvc({
        agentId: AGENT_ID,
        workspace: 'default',
        storageClass: 'ocs-external-storagecluster-cephfs',
        accessMode: 'ReadWriteMany',
        size: '25Gi',
      }),
    );
  });

  it('no size override falls back to the global size (#94)', async () => {
    const { request, calls } = makeFakeRequest((req) => {
      if (req.method === 'POST') {
        return { status: 201, body: '' };
      }
      return { status: 200, body: JSON.stringify({ status: { phase: 'Bound' } }) };
    });
    const volumes = createAgentVolumes({
      config: config(),
      workspace: 'default',
      request,
      sleep: async () => {},
    });
    await volumes.provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) });
    const body = calls[0]?.body as { spec?: { resources?: { requests?: { storage?: string } } } };
    expect(body.spec?.resources?.requests?.storage).toBe('10Gi');
  });

  it('an invalid size override throws before any request (#94)', async () => {
    const { request, calls } = makeFakeRequest(() => ({ status: 201, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });
    await expect(
      volumes.provision({
        agentId: AGENT_ID,
        volumeName: agentVolumeName(AGENT_ID),
        size: '10gb',
      }),
    ).rejects.toThrow(/not a valid size/);
    expect(calls).toEqual([]);
  });

  it('create_failed — non-201 on create, message carries no response body', async () => {
    const { request } = makeFakeRequest(() => ({
      status: 409,
      body: 'super-secret-conflict-body',
    }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    const err = await volumes
      .provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) })
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'create_failed', httpStatus: 409 });
    expect((err as Error).message).not.toContain('super-secret-conflict-body');
  });

  it('quota_exceeded — 403 namespace ResourceQuota rejection, no body leak, no GET poll', async () => {
    const quotaBody = JSON.stringify({
      kind: 'Status',
      apiVersion: 'v1',
      status: 'Failure',
      reason: 'Forbidden',
      message:
        'persistentvolumeclaims "agent-a0000000-0000-4000-8000-000000000001" is forbidden: ' +
        'exceeded quota: agents-jukebox-storage, requested: requests.storage=10Gi, ' +
        'used: requests.storage=290Gi, limited: requests.storage=300Gi',
    });
    const { request, calls } = makeFakeRequest(() => ({ status: 403, body: quotaBody }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    const err = await volumes
      .provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) })
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'quota_exceeded', httpStatus: 403 });
    expect((err as Error).message).not.toContain('exceeded quota');
    expect((err as Error).message).not.toContain('limited');
    expect((err as Error).message).not.toContain('agents-jukebox-storage');
    // One POST, no GET poll — the create itself was rejected.
    expect(calls).toHaveLength(1);
  });

  it('403 RBAC Status (cannot create resource) stays create_failed', async () => {
    const rbacBody = JSON.stringify({
      kind: 'Status',
      reason: 'Forbidden',
      message:
        'persistentvolumeclaims is forbidden: User "system:serviceaccount:openshell:agents-jukebox-console" ' +
        'cannot create resource "persistentvolumeclaims" in API group ""',
    });
    const { request } = makeFakeRequest(() => ({ status: 403, body: rbacBody }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    const err = await volumes
      .provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) })
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'create_failed', httpStatus: 403 });
  });

  it('403 with a non-JSON body stays create_failed', async () => {
    const { request } = makeFakeRequest(() => ({ status: 403, body: 'not json at all' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    const err = await volumes
      .provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) })
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'create_failed', httpStatus: 403 });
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

  it('bind_failed — a definite non-transient GET status (404) aborts immediately', async () => {
    const { request, calls } = makeFakeRequest((req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      return { status: 404, body: 'not found' };
    });
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(
      volumes.provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) }),
    ).rejects.toMatchObject({ code: 'bind_failed', httpStatus: 404 });
    // One POST + exactly one GET — no retry for a non-transient status.
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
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

  // #79 round-1 quality M1: a transient non-200 GET (429/5xx) or a
  // request-level error must not abort the Bound wait — only Lost/a
  // definite 4xx does.
  it('tolerates a transient 503 during the Bound wait, then resolves once Bound', async () => {
    let getCount = 0;
    const { request } = makeFakeRequest((req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      getCount += 1;
      if (getCount === 1) return { status: 503, body: 'apiserver busy' };
      return { status: 200, body: JSON.stringify({ status: { phase: 'Bound' } }) };
    });
    const volumes = createAgentVolumes({
      config: config(),
      workspace: 'default',
      request,
      sleep: async () => {},
    });

    await expect(
      volumes.provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) }),
    ).resolves.toBeUndefined();
  });

  // #140 (B2): a 200 whose body is not parseable JSON (a truncated body, a
  // proxy HTML page) is a platform hiccup, not a volume failure — tolerate it
  // like a 429/5xx and keep polling.
  it('tolerates a 200 with an unparseable body during the Bound wait, then resolves once Bound', async () => {
    let getCount = 0;
    const { request } = makeFakeRequest((req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      getCount += 1;
      if (getCount === 1) return { status: 200, body: 'not json' };
      return { status: 200, body: JSON.stringify({ status: { phase: 'Bound' } }) };
    });
    const volumes = createAgentVolumes({
      config: config(),
      workspace: 'default',
      request,
      sleep: async () => {},
    });

    await expect(
      volumes.provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) }),
    ).resolves.toBeUndefined();
  });

  it('tolerates a request-level error (socket timeout) during the Bound wait', async () => {
    let getCount = 0;
    const request: KubeRequest = async (req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      getCount += 1;
      if (getCount === 1) throw new Error('agent volume GET … timed out');
      return { status: 200, body: JSON.stringify({ status: { phase: 'Bound' } }) };
    };
    const volumes = createAgentVolumes({
      config: config(),
      workspace: 'default',
      request,
      sleep: async () => {},
    });

    await expect(
      volumes.provision({ agentId: AGENT_ID, volumeName: agentVolumeName(AGENT_ID) }),
    ).resolves.toBeUndefined();
  });

  it('a transient error that never clears still times out at the deadline', async () => {
    const request: KubeRequest = async (req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      return { status: 503, body: 'still busy' };
    };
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

  // #79 round-2 quality L3: an all-transient Bound wait must not report
  // `bind_timeout` with no cause — the last transient GET status/error is
  // carried into the thrown message (and from there into the log via
  // `diagnosticOf`, see agent-routes.test.ts).
  it('bind_timeout carries the last transient HTTP status when every GET was a transient 503', async () => {
    const request: KubeRequest = async (req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      return { status: 503, body: 'apiserver busy' };
    };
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
    ).rejects.toMatchObject({
      code: 'bind_timeout',
      message: expect.stringContaining('HTTP 503'),
    });
  });

  // #140 (B2): JSON `null` parses without throwing but is not a PVC object;
  // it must join the transient class (previously `parsed.status?.phase`
  // threw a TypeError that escaped `provision()` — not an
  // `AgentVolumeError`, so the route cannot map it to `502
  // volume_provision_failed`) and an all-null wait must end in the
  // existing bind_timeout naming the transient.
  it('a 200 body of JSON null never clears → bind_timeout naming the transient', async () => {
    const request: KubeRequest = async (req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      return { status: 200, body: 'null' };
    };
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
    ).rejects.toMatchObject({
      code: 'bind_timeout',
      message: expect.stringContaining('unparseable'),
    });
  });

  it('bind_timeout carries the last transient error message when every GET threw', async () => {
    const request: KubeRequest = async (req) => {
      if (req.method === 'POST') return { status: 201, body: '' };
      throw new Error('socket hang up');
    };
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
    ).rejects.toMatchObject({
      code: 'bind_timeout',
      message: expect.stringContaining('socket hang up'),
    });
  });

  it('rejects a mismatched agentId/volumeName pair (quality/conformance L2)', async () => {
    const { request } = makeFakeRequest(() => ({ status: 201, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(
      volumes.provision({ agentId: AGENT_ID, volumeName: 'agent-not-the-right-one' }),
    ).rejects.toThrow(/does not match/);
  });
});

describe('createAgentVolumes.remove', () => {
  it.each([200, 202, 404])('treats HTTP %s as success', async (status) => {
    const { request, calls } = makeFakeRequest(() => ({ status, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await volumes.remove(VOLUME_NAME);

    expect(calls[0]).toMatchObject({
      method: 'DELETE',
      path: `/api/v1/namespaces/openshell/persistentvolumeclaims/${VOLUME_NAME}`,
    });
  });

  it('delete_failed — any other status', async () => {
    const { request } = makeFakeRequest(() => ({ status: 500, body: 'boom' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(volumes.remove(VOLUME_NAME)).rejects.toMatchObject({
      code: 'delete_failed',
      httpStatus: 500,
    });
  });

  // #79 round-1 security M1: refuse any name that is not exactly
  // `agent-<uuid>`, thrown before any Kubernetes call.
  it.each([
    'agent-x',
    'repos-pvc',
    'openshell-data-openshell-0',
    'data-agents-jukebox-postgresql-0',
    `AGENT-${AGENT_ID}`,
    `agent-${AGENT_ID}x`,
    '',
  ])('rejects a non-canonical volumeName (%s) before any Kubernetes call', async (name) => {
    const { request, calls } = makeFakeRequest(() => ({ status: 404, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(volumes.remove(name)).rejects.toThrow(/not a canonical agent-<uuid> name/);
    expect(calls).toHaveLength(0);
  });

  it('accepts the canonical agent-<uuid> name', async () => {
    const { request } = makeFakeRequest(() => ({ status: 404, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(volumes.remove(agentVolumeName(AGENT_ID))).resolves.toBeUndefined();
  });
});

// #143 — the boolean twin the kept-volume purge route calls before any
// DB/Kubernetes work: accept exactly what agentVolumeName produces.
describe('isAgentVolumeName', () => {
  it.each([`agent-${AGENT_ID}`, agentVolumeName('ffffffff-ffff-4fff-8fff-ffffffffffff')])(
    'accepts the canonical %s',
    (name) => {
      expect(isAgentVolumeName(name)).toBe(true);
    },
  );

  it.each(['agent-', `AGENT-${AGENT_ID}`, 'agent-not-a-uuid', AGENT_ID, '', `agent-${AGENT_ID}x`])(
    'rejects %j',
    (name) => {
      expect(isAgentVolumeName(name)).toBe(false);
    },
  );
});

describe('createAgentVolumes.orphan', () => {
  it.each([200, 404])('treats HTTP %s as success and sends the merge patch', async (status) => {
    const { request, calls } = makeFakeRequest(() => ({ status, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await volumes.orphan(VOLUME_NAME);

    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      path: `/api/v1/namespaces/openshell/persistentvolumeclaims/${VOLUME_NAME}`,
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

    await expect(volumes.orphan(VOLUME_NAME)).rejects.toMatchObject({ code: 'orphan_failed' });
  });

  // #79 round-1 security M1: same guard as `remove`.
  it('rejects a non-canonical volumeName before any Kubernetes call', async () => {
    const { request, calls } = makeFakeRequest(() => ({ status: 404, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(volumes.orphan('openshell-data-openshell-0')).rejects.toThrow(
      /not a canonical agent-<uuid> name/,
    );
    expect(calls).toHaveLength(0);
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

    await volumes.remove(VOLUME_NAME);

    expect(calls[0]?.path).toBe(
      `/api/v1/namespaces/from-sa-file/persistentvolumeclaims/${VOLUME_NAME}`,
    );
  });
});

describe('isQuotaExceeded', () => {
  it('valid quota Status -> true', () => {
    expect(
      isQuotaExceeded(
        JSON.stringify({
          kind: 'Status',
          reason: 'Forbidden',
          message: 'persistentvolumeclaims is forbidden: exceeded quota: agents-jukebox-storage',
        }),
      ),
    ).toBe(true);
  });

  it("reason 'Forbidden' without the phrase -> false", () => {
    expect(
      isQuotaExceeded(
        JSON.stringify({ kind: 'Status', reason: 'Forbidden', message: 'not permitted here' }),
      ),
    ).toBe(false);
  });

  it("phrase present but kind !== 'Status' -> false", () => {
    expect(
      isQuotaExceeded(
        JSON.stringify({ kind: 'Other', reason: 'Forbidden', message: 'exceeded quota: x' }),
      ),
    ).toBe(false);
  });

  it('empty string -> false', () => {
    expect(isQuotaExceeded('')).toBe(false);
  });

  it('garbage (non-JSON) -> false', () => {
    expect(isQuotaExceeded('not json')).toBe(false);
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

// #92 r1 M3 — the REAL getPvc over the KubeRequest seam: the admission
// shape (attachable label, workspace label, accessModes, agent label), the
// 404 arm, and the fail-closed arms (non-200/404, unparseable body,
// transport failure). The route tests above the seam fake getPvc; these
// pin what the real Kubernetes GET decides from.
describe('createAgentVolumes.getPvc (#92 r1 M3)', () => {
  it('404 -> exists:false with the empty admission shape', async () => {
    const { request, calls } = makeFakeRequest(() => ({ status: 404, body: '' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    const pvc = await volumes.getPvc('team-data');
    expect(pvc).toEqual({
      exists: false,
      attachable: false,
      workspaceLabel: undefined,
      accessModes: [],
      agentLabel: undefined,
    });
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.path).toBe('/api/v1/namespaces/openshell/persistentvolumeclaims/team-data');
  });

  it('happy path: a fully admission-shaped PVC reports every field', async () => {
    const { request } = makeFakeRequest(() => ({
      status: 200,
      body: JSON.stringify({
        metadata: {
          labels: {
            'openshell.ai/sandbox-attachable': 'true',
            'openshell.ai/sandbox-attachable-workspace': 'default',
          },
        },
        spec: { accessModes: ['ReadWriteMany'] },
      }),
    }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    const pvc = await volumes.getPvc('team-data');
    expect(pvc).toEqual({
      exists: true,
      attachable: true,
      workspaceLabel: 'default',
      accessModes: ['ReadWriteMany'],
      agentLabel: undefined,
    });
  });

  it('missing attachable label -> attachable:false', async () => {
    const { request } = makeFakeRequest(() => ({
      status: 200,
      body: JSON.stringify({
        metadata: {
          labels: { 'openshell.ai/sandbox-attachable-workspace': 'default' },
        },
        spec: { accessModes: ['ReadWriteMany'] },
      }),
    }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    const pvc = await volumes.getPvc('team-data');
    expect(pvc.exists).toBe(true);
    expect(pvc.attachable).toBe(false);
  });

  it("attachable label not 'true' (e.g. the orphan patch's null) -> attachable:false", async () => {
    const { request } = makeFakeRequest(() => ({
      status: 200,
      body: JSON.stringify({
        metadata: {
          labels: { 'openshell.ai/sandbox-attachable': null },
        },
        spec: { accessModes: ['ReadWriteMany'] },
      }),
    }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    expect((await volumes.getPvc('team-data')).attachable).toBe(false);
  });

  it('wrong-workspace label and agent-owned label are reported verbatim for the route to refuse', async () => {
    const { request } = makeFakeRequest(() => ({
      status: 200,
      body: JSON.stringify({
        metadata: {
          labels: {
            'openshell.ai/sandbox-attachable': 'true',
            'openshell.ai/sandbox-attachable-workspace': 'other-workspace',
            'agents-jukebox.io/agent': AGENT_ID,
          },
        },
        spec: { accessModes: ['ReadWriteMany'] },
      }),
    }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    const pvc = await volumes.getPvc('team-data');
    expect(pvc.workspaceLabel).toBe('other-workspace');
    expect(pvc.agentLabel).toBe(AGENT_ID);
  });

  it('RWO accessModes are reported (the route refuses a non-RWX claim)', async () => {
    const { request } = makeFakeRequest(() => ({
      status: 200,
      body: JSON.stringify({
        metadata: {
          labels: { 'openshell.ai/sandbox-attachable': 'true' },
        },
        spec: { accessModes: ['ReadWriteOnce'] },
      }),
    }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    expect((await volumes.getPvc('team-data')).accessModes).toEqual(['ReadWriteOnce']);
  });

  it('a body without spec.accessModes -> accessModes [] (the route then refuses)', async () => {
    const { request } = makeFakeRequest(() => ({
      status: 200,
      body: JSON.stringify({
        metadata: {
          labels: { 'openshell.ai/sandbox-attachable': 'true' },
        },
      }),
    }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    expect((await volumes.getPvc('team-data')).accessModes).toEqual([]);
  });

  it.each([500, 403])(
    'HTTP %s -> pvc_lookup_failed (fail-closed), status carried',
    async (status) => {
      const { request } = makeFakeRequest(() => ({ status, body: 'secret api-server text' }));
      const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

      const err = await volumes.getPvc('team-data').catch((e) => e);
      expect(err).toMatchObject({ code: 'pvc_lookup_failed', httpStatus: status });
      // CWE-209: the API server body never reaches the message.
      expect((err as Error).message).not.toContain('secret api-server text');
    },
  );

  it('unparseable 200 body -> pvc_lookup_failed', async () => {
    const { request } = makeFakeRequest(() => ({ status: 200, body: 'not json' }));
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    await expect(volumes.getPvc('team-data')).rejects.toMatchObject({
      code: 'pvc_lookup_failed',
    });
  });

  it('transport failure -> pvc_lookup_failed without a status', async () => {
    const { request } = makeFakeRequest(() => {
      throw new Error('socket hang up');
    });
    const volumes = createAgentVolumes({ config: config(), workspace: 'default', request });

    const err = await volumes.getPvc('team-data').catch((e) => e);
    expect(err).toMatchObject({ code: 'pvc_lookup_failed' });
    expect(err.httpStatus).toBeUndefined();
    expect((err as Error).message).toContain('socket hang up');
  });
});
