import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  AGENT_ID_PATTERN,
  AGENT_SANDBOX_NAME_PATTERN,
  AGENT_STATUSES,
  type Agent,
  agentExposure,
  agentSandboxName,
  isFullGroupPath,
  PRINCIPAL_TYPES,
  SANDBOX_NAME_MAX_LENGTH,
  STORAGE_MODES,
} from '../agents.js';
import type { AgentOfferingRelease } from '../offerings.js';

describe('AGENT_ID_PATTERN', () => {
  it('accepts a randomUUID() output', () => {
    expect(AGENT_ID_PATTERN.test(randomUUID())).toBe(true);
  });

  it('rejects an uppercase UUID', () => {
    expect(AGENT_ID_PATTERN.test(randomUUID().toUpperCase())).toBe(false);
  });

  it('rejects a UUID with no dashes', () => {
    expect(AGENT_ID_PATTERN.test(randomUUID().replace(/-/g, ''))).toBe(false);
  });

  it('rejects an agent-<uuid> sandbox name', () => {
    expect(AGENT_ID_PATTERN.test(`agent-${randomUUID()}`)).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(AGENT_ID_PATTERN.test('')).toBe(false);
  });
});

describe('string list contracts', () => {
  it('STORAGE_MODES matches the agents_shared_volume_ck constraint', () => {
    expect(STORAGE_MODES).toEqual(['private', 'shared']);
  });

  it('PRINCIPAL_TYPES matches the agent_shares.principal_type CHECK', () => {
    expect(PRINCIPAL_TYPES).toEqual(['user', 'group']);
  });

  it('AGENT_STATUSES pins the 8.4 status contract', () => {
    expect(AGENT_STATUSES).toEqual(['off', 'starting', 'running', 'stopping', 'error']);
  });
});

describe('agentSandboxName (#80)', () => {
  it('derives a 19-char name matching AGENT_SANDBOX_NAME_PATTERN and the gateway DNS-1123 cap', () => {
    const id = randomUUID();
    const name = agentSandboxName(id);
    expect(name).toHaveLength(SANDBOX_NAME_MAX_LENGTH);
    expect(AGENT_SANDBOX_NAME_PATTERN.test(name)).toBe(true);
    expect(name).toBe(`agent-${id.replaceAll('-', '').slice(0, 13)}`);
  });

  it('is deterministic', () => {
    const id = randomUUID();
    expect(agentSandboxName(id)).toBe(agentSandboxName(id));
  });

  it('throws on a non-uuid', () => {
    expect(() => agentSandboxName('not-a-uuid')).toThrow();
  });

  it('throws on an empty string', () => {
    expect(() => agentSandboxName('')).toThrow();
  });

  it('throws on an uppercase uuid', () => {
    expect(() => agentSandboxName(randomUUID().toUpperCase())).toThrow();
  });
});

describe('isFullGroupPath (#196)', () => {
  it('accepts root and nested paths', () => {
    expect(isFullGroupPath('/devs')).toBe(true);
    expect(isFullGroupPath('/team/devs')).toBe(true);
  });

  it('rejects bare names, "/" and bad trailing/double slashes', () => {
    expect(isFullGroupPath('devs')).toBe(false);
    expect(isFullGroupPath('/')).toBe(false);
    expect(isFullGroupPath('/devs/')).toBe(false);
    expect(isFullGroupPath('/a//b')).toBe(false);
  });

  it('rejects surrounding whitespace and control characters', () => {
    expect(isFullGroupPath(' /devs')).toBe(false);
    expect(isFullGroupPath('/devs\n')).toBe(false);
    expect(isFullGroupPath('/a\u007fb')).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(isFullGroupPath('')).toBe(false);
  });
});

// #366 — the exposure pair an agent publishes: a recorded offering's `web`
// interface wins over the catalog, and an offering that declares no web
// interface never inherits the catalog row's pair (owner decision 2026-12-03).
describe('agentExposure (#366)', () => {
  function agentWith(
    web: { serviceName: string; port: number } | undefined,
  ): Pick<Agent, 'offering'> {
    const iface =
      web === undefined
        ? { primary: 'terminal' as const, supported: ['terminal' as const] }
        : {
            primary: 'web' as const,
            supported: ['web' as const],
            web: { serviceName: web.serviceName, port: web.port },
          };
    return {
      offering: {
        runtime: {
          cpu: '1',
          memory: '1Gi',
          volumeSize: '1Gi',
          interface: iface,
        },
      } as unknown as AgentOfferingRelease,
    };
  }

  /** The same recorded release with a hand-corrupted `web` value (the
   *  migration-025 CHECK only guards column presence, not the JSON shape). */
  function corruptedWeb(web: unknown): Pick<Agent, 'offering'> {
    return {
      offering: {
        runtime: {
          cpu: '1',
          memory: '1Gi',
          volumeSize: '1Gi',
          interface: { primary: 'web', supported: ['web'], web },
        },
      } as unknown as AgentOfferingRelease,
    };
  }

  const catalogRow = { exposedPort: 3000, serviceName: 'web-ui' };

  it('a recorded web interface wins over the catalog row', () => {
    expect(agentExposure(agentWith({ serviceName: 'app', port: 8080 }), catalogRow)).toEqual({
      serviceName: 'app',
      targetPort: 8080,
    });
  });

  it('a recorded non-web interface never inherits the catalog row', () => {
    expect(agentExposure(agentWith(undefined), catalogRow)).toBeUndefined();
  });

  // The read path must not throw on a corrupted stored release: `web: null`
  // and a `web` missing its required strings degrade to "no exposure".
  it('a null or structurally broken recorded web pair is no exposure, never a throw', () => {
    expect(() => agentExposure(corruptedWeb(null), catalogRow)).not.toThrow();
    expect(agentExposure(corruptedWeb(null), catalogRow)).toBeUndefined();
    expect(agentExposure(corruptedWeb({ port: 8080 }), catalogRow)).toBeUndefined();
    expect(agentExposure(corruptedWeb({ serviceName: 'app' }), catalogRow)).toBeUndefined();
    expect(
      agentExposure(corruptedWeb({ serviceName: 42, port: 8080 }), catalogRow),
    ).toBeUndefined();
  });

  it('an old-way agent keeps the catalog row declaration and its degraded cases', () => {
    expect(agentExposure({}, catalogRow)).toEqual({ serviceName: 'web-ui', targetPort: 3000 });
    expect(agentExposure({}, undefined)).toBeUndefined();
    expect(agentExposure({}, { exposedPort: null, serviceName: 'web-ui' })).toBeUndefined();
    expect(agentExposure({}, { exposedPort: 3000, serviceName: null })).toBeUndefined();
    expect(agentExposure({}, { exposedPort: 3000, serviceName: 'Bad Name' })).toBeUndefined();
  });
});
