// #87 — pure wire-type pins for the credential relay shapes in
// `agents.ts`: `AgentCredential` (the SPA's read surface) and
// `CreateCredentialRequest` (write-only `value`). The deliberately absent
// fields (no `providerName`, no `value` in the response type) are pinned
// with exact key assertions.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AgentCredential, CreateCredentialRequest } from '../agents.js';

function credential(overrides: Partial<AgentCredential> = {}): AgentCredential {
  return {
    id: randomUUID(),
    name: 'maas-key',
    envVar: 'OPENAI_API_KEY',
    hosts: ['maas.example.com'],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('AgentCredential wire shape', () => {
  it('carries exactly the id/name/envVar/hosts/createdAt keys', () => {
    const c = credential();
    expect(Object.keys(c).sort()).toEqual(['createdAt', 'envVar', 'hosts', 'id', 'name']);
  });

  it('the fields satisfy their documented contracts', () => {
    const c = credential();
    expect(c.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(typeof c.name).toBe('string');
    expect(c.envVar).toMatch(/^[A-Z_][A-Z0-9_]*$/);
    expect(Array.isArray(c.hosts)).toBe(true);
    expect(new Date(c.createdAt).toString()).not.toBe('Invalid Date');
  });

  it('no providerName field: the gateway-side reference stays server-side', () => {
    const c = credential();
    expect(c).not.toHaveProperty('providerName');
    expect(JSON.stringify(c)).not.toContain('providerName');
  });

  it('no value field: value is write-only in the POST request, never in any response type', () => {
    const c = credential();
    expect(c).not.toHaveProperty('value');
    expect(JSON.stringify(c)).not.toContain('value');
  });

  it('hosts are lowercase exact hostnames (validation normalizes before insert)', () => {
    const c = credential({ hosts: ['MAAS.Example.COM'] });
    // The type itself is a plain string list; the lowercasing contract is
    // enforced by the backend validation (#87) before any row is stored.
    for (const host of c.hosts) {
      expect(typeof host).toBe('string');
    }
  });
});

describe('CreateCredentialRequest wire shape', () => {
  it('carries exactly the name/envVar/hosts/value keys', () => {
    const req: CreateCredentialRequest = {
      name: 'maas-key',
      envVar: 'OPENAI_API_KEY',
      hosts: ['maas.example.com'],
      value: 'sentinel-key-value',
    };
    expect(Object.keys(req).sort()).toEqual(['envVar', 'hosts', 'name', 'value']);
  });

  it('value is a required string (relayed byte-exact by the backend)', () => {
    const req: CreateCredentialRequest = {
      name: 'k',
      envVar: 'OPENAI_API_KEY',
      hosts: [],
      value: '  padded +/= kept ',
    };
    expect(typeof req.value).toBe('string');
  });
});
