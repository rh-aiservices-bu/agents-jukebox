// #93 — the admin policy panel: read-only YAML, the confirm-gated Apply,
// the verbatim prover verdict, the audit join display and the error mapping.
import type { AgentPolicyReport } from '@agents-jukebox/shared';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { stubApi } from '@agents-jukebox/client-logic/testing';
import { renderWithProviders } from '../test/renderWithProviders';
import { AgentPolicyPanel } from './AgentPolicyPanel';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const POLICY_PATH = `/api/admin/agents/${AGENT_ID}/policy`;
const OVERRIDE_PATH = `/api/admin/agents/${AGENT_ID}/policy-override`;

function report(over: Partial<AgentPolicyReport> = {}): AgentPolicyReport {
  return {
    composedYaml: 'version: 1\nfilesystem:\n  readWrite:\n    - /sandbox\n',
    hosts: [],
    ceiling: {
      mode: 'open',
      allowedHosts: [],
      blockedHosts: [],
      updatedBy: null,
      updatedAt: null,
      source: 'env',
    },
    override: null,
    audit: [],
    chunks: [],
    ...over,
  };
}

describe('AgentPolicyPanel', () => {
  it('renders the composed YAML read-only and the ceiling provenance', async () => {
    stubApi({ [`GET ${POLICY_PATH}`]: { status: 200, body: report() } });
    renderWithProviders(<AgentPolicyPanel agentId={AGENT_ID} />);
    const yaml = await screen.findByLabelText('Composed policy YAML');
    expect(yaml).toHaveTextContent('/sandbox');
    expect(screen.getByText(/Deployment default \(environment\)/)).toBeInTheDocument();
  });

  // #177 — the relayed credentials' hosts arrive as source 'credential';
  // the panel maps sources generically (the grey label), no logic change.
  it('renders a credential-source host with the grey credential label and the blocked marker', async () => {
    stubApi({
      [`GET ${POLICY_PATH}`]: {
        status: 200,
        body: report({
          hosts: [
            {
              host: 'relay.example.com',
              sources: ['credential'],
              allowed: false,
              blockedByAdmin: true,
            },
          ],
        }),
      },
    });
    renderWithProviders(<AgentPolicyPanel agentId={AGENT_ID} />);
    expect(await screen.findByText('relay.example.com')).toBeInTheDocument();
    expect(screen.getByText('credential')).toBeInTheDocument();
    expect(screen.getByLabelText('relay.example.com blocked by the ceiling')).toBeInTheDocument();
  });

  it('Apply opens the confirmation modal and only a confirmed Apply sends the PUT', async () => {
    stubApi({
      [`GET ${POLICY_PATH}`]: { status: 200, body: report() },
      [`PUT ${OVERRIDE_PATH}`]: { status: 200, body: { saved: true } },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    renderWithProviders(<AgentPolicyPanel agentId={AGENT_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Apply override' }));
    expect(await screen.findByText('Apply this policy override?')).toBeInTheDocument();
    // No PUT has flown yet.
    expect(fetchSpy.mock.calls.some(([u, o]) => u === OVERRIDE_PATH && o?.method === 'PUT')).toBe(
      false,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([u, o]) => u === OVERRIDE_PATH && o?.method === 'PUT')).toBe(
        true,
      );
    });
  });

  it('a non-empty validationResult renders verbatim (including an unsupported string)', async () => {
    stubApi({
      [`GET ${POLICY_PATH}`]: {
        status: 200,
        body: report({
          chunks: [
            {
              chunkId: 'c1',
              ruleName: 'allow_c1',
              validationResult: 'unsupported: unresolved_filesystem_path (exit 3)',
            },
          ],
        }),
      },
    });
    renderWithProviders(<AgentPolicyPanel agentId={AGENT_ID} />);
    expect(
      await screen.findByText('unsupported: unresolved_filesystem_path (exit 3)'),
    ).toBeInTheDocument();
  });

  it('the audit lists approvedBy, or the gateway-only fallback', async () => {
    stubApi({
      [`GET ${POLICY_PATH}`]: {
        status: 200,
        body: report({
          audit: [
            {
              eventTime: '2026-11-04T10:00:00.000Z',
              eventType: 'approved',
              description: 'chunk approved',
              chunkId: 'c1',
              approvedBy: 'approver-sub',
            },
            {
              eventTime: null,
              eventType: 'rejected',
              description: 'chunk rejected',
              chunkId: 'c2',
              approvedBy: null,
            },
          ],
        }),
      },
    });
    renderWithProviders(<AgentPolicyPanel agentId={AGENT_ID} />);
    await screen.findByText(/approved by approver-sub/);
    expect(screen.getByText(/gateway record/)).toBeInTheDocument();
  });

  it('a 400 shows the mapped validator reason', async () => {
    stubApi({
      [`GET ${POLICY_PATH}`]: { status: 200, body: report() },
      [`PUT ${OVERRIDE_PATH}`]: {
        status: 400,
        body: {
          error: { code: 'invalid_policy_override', message: 'version must be 1' },
        },
      },
    });
    renderWithProviders(<AgentPolicyPanel agentId={AGENT_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Apply override' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('version must be 1')).toBeInTheDocument();
  });
});
