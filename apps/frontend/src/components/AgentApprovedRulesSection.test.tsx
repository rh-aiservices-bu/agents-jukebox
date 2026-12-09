// #193 — tests for the Configuration tab's approved network rules section
// (show + revoke). `stubApi` + `renderWithProviders` + `ToastProbe` — the
// AgentCredentialsSection.test.tsx shape.

import {
  APPROVED_RULE_ORIGIN_MISMATCH_MESSAGE,
  APPROVED_RULE_REMOVED_NOT_APPLIED_MESSAGE,
} from '@agents-jukebox/client-logic/agentApi';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import type { AgentApprovedRule, EffectiveNetworkHost } from '@agents-jukebox/shared';
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNotifications } from '../contexts/NotificationContext';
import { renderWithProviders } from '../test/renderWithProviders';
import {
  AgentApprovedRulesSection,
  type AgentApprovedRulesSectionProps,
} from './AgentApprovedRulesSection';
import { AlertToastGroup } from './AlertToastGroup';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';

const RULE: AgentApprovedRule = {
  chunkId: 'chunk_denial',
  ruleName: 'allow_api_example_8443',
  host: 'api.example.com',
  port: 8443,
  binaries: ['/usr/bin/curl'],
  origin: 'denial',
  approvedBy: 'owner-sub',
  approvedAt: '2026-11-01T00:00:00.000Z',
};

const RULE_SECOND: AgentApprovedRule = {
  ...RULE,
  chunkId: 'chunk_advisor',
  ruleName: 'allow_api_example_8443_advisor',
  origin: 'advisor',
  approvedBy: 'admin-sub',
  approvedAt: '2026-11-02T00:00:00.000Z',
};

const REVOKE_PATH = `/api/agents/${AGENT_ID}/approved-rules/api.example.com/8443`;

function ToastProbe() {
  const { toastNotifications, removeToastNotification } = useNotifications();
  return <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />;
}

function renderSection(over: Partial<AgentApprovedRulesSectionProps> = {}) {
  return renderWithProviders(
    <>
      <AgentApprovedRulesSection
        agentId={AGENT_ID}
        canManage={true}
        policyError={false}
        {...over}
      />
      <ToastProbe />
    </>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AgentApprovedRulesSection', () => {
  it('groups two chunk rows into one host:port row showing every approver and the date', async () => {
    stubApi({
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: {
        status: 200,
        body: { rules: [RULE, RULE_SECOND] },
      },
    });
    const { container } = renderSection();
    expect(await screen.findByText('api.example.com:8443')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Approved network rules' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText(/owner-sub/)).toBeInTheDocument();
    expect(screen.getByText(/admin-sub/)).toBeInTheDocument();
    // Both origin labels show (the chip is the union).
    expect(screen.getByText('Denied')).toBeInTheDocument();
    expect(screen.getByText('Policy advisor')).toBeInTheDocument();
    const time = container.querySelector('time');
    expect(time?.getAttribute('datetime')).toBe(RULE.approvedAt);
  });

  it('an empty set shows the empty state', async () => {
    stubApi({
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: { status: 200, body: { rules: [] } },
    });
    renderSection();
    expect(await screen.findByText('No approved network rules yet')).toBeInTheDocument();
  });

  it('canManage=false renders the rows with no Revoke control', async () => {
    stubApi({
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: { status: 200, body: { rules: [RULE] } },
    });
    renderSection({ canManage: false });
    expect(await screen.findByText('api.example.com:8443')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  });

  it('Revoke needs the confirm modal and fires DELETE for the exact endpoint', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: { status: 200, body: { rules: [RULE] } },
    };
    const mock = stubApi(handlers);
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    // The row button alone must not delete: no DELETE until the confirm.
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
    handlers[`DELETE ${REVOKE_PATH}`] = {
      status: 200,
      body: { removed: true, applied: 'live' },
    };
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Rule revoked for api.example.com:8443')).toBeInTheDocument();
    expect(
      mock.mock.calls.some(
        ([input, init]) => String(input) === REVOKE_PATH && init?.method === 'DELETE',
      ),
    ).toBe(true);
  });

  it('an applied:pending revoke toasts the restart copy', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: { status: 200, body: { rules: [RULE] } },
      [`DELETE ${REVOKE_PATH}`]: { status: 200, body: { removed: true, applied: 'pending' } },
    };
    stubApi(handlers);
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Rule revoked; restart the agent to apply')).toBeInTheDocument();
  });

  it('a 502 keeps the modal open with the removed-but-not-applied copy and refetches on close', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: { status: 200, body: { rules: [RULE] } },
      [`DELETE ${REVOKE_PATH}`]: {
        status: 502,
        body: {
          error: { code: 'agent_runtime_failed', message: 'the agent runtime operation failed' },
        },
      },
    };
    const mock = stubApi(handlers);
    renderSection();
    const listCalls = () =>
      mock.mock.calls.filter(
        ([input, init]) =>
          (init?.method ?? 'GET') === 'GET' && String(input).endsWith('/approved-rules'),
      ).length;
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText(APPROVED_RULE_REMOVED_NOT_APPLIED_MESSAGE)).toBeInTheDocument();
    // Still open — the user has to see the explanation, not a vanished modal.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const before = listCalls();
    handlers[`GET /api/agents/${AGENT_ID}/approved-rules`] = { status: 200, body: { rules: [] } };
    // PF renders a header close (X, aria-label "Close") beside the footer
    // button; click the footer one.
    const dialog = screen.getByRole('dialog');
    const closeButtons = within(dialog).getAllByRole('button', { name: 'Close' });
    const close = closeButtons[closeButtons.length - 1];
    if (close === undefined) throw new Error('no Close button rendered');
    fireEvent.click(close);
    await vi.waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(listCalls()).toBeGreaterThan(before);
    });
    expect(await screen.findByText('No approved network rules yet')).toBeInTheDocument();
  });

  it('"Also declared by" lists the other effective-policy sources and the credential note', async () => {
    const effectiveHosts: EffectiveNetworkHost[] = [
      {
        host: 'api.example.com',
        sources: ['approved', 'shared-provider', 'credential'],
        allowed: true,
        blockedByAdmin: false,
      },
    ];
    stubApi({
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: { status: 200, body: { rules: [RULE] } },
    });
    renderSection({ effectiveHosts });
    expect(await screen.findByText('Also declared by:')).toBeInTheDocument();
    expect(screen.getByText('shared provider')).toBeInTheDocument();
    expect(screen.getByText('a relayed credential')).toBeInTheDocument();
    expect(screen.getByText(/Declared by a relayed credential/)).toBeInTheDocument();
    // The rule's own 'approved' source is not repeated as an "other" source.
    expect(screen.queryByText('approved')).not.toBeInTheDocument();
  });

  it('#354 renders the platform console-channel source label', async () => {
    const platformRule: AgentApprovedRule = {
      ...RULE,
      chunkId: 'chunk_platform',
      ruleName: 'allow_console_test_443',
      host: 'console.test',
      port: 443,
    };
    const effectiveHosts: EffectiveNetworkHost[] = [
      {
        host: 'console.test',
        sources: ['platform'],
        allowed: true,
        blockedByAdmin: false,
      },
    ];
    stubApi({
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: {
        status: 200,
        body: { rules: [platformRule] },
      },
    });
    renderSection({ effectiveHosts });
    expect(await screen.findByText('Also declared by:')).toBeInTheDocument();
    expect(screen.getByText('platform (console channel)')).toBeInTheDocument();
  });

  it('policyError renders the provenance-unavailable copy instead of guessing', async () => {
    stubApi({
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: { status: 200, body: { rules: [RULE] } },
    });
    renderSection({ policyError: true, effectiveHosts: undefined });
    expect(
      await screen.findByText('Provenance unavailable (the effective policy could not be loaded)'),
    ).toBeInTheDocument();
  });

  it('a 403 maps to the owner-or-admin copy inside the modal', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: { status: 200, body: { rules: [RULE] } },
      [`DELETE ${REVOKE_PATH}`]: {
        status: 403,
        body: { error: { code: 'agent_owner_required', message: 'only the owner' } },
      },
    };
    stubApi(handlers);
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    expect(
      await screen.findByText('Only the owner or an administrator can revoke an approved rule.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('a 403 origin_mismatch gets the cross-origin copy, not the owner-or-admin copy', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`GET /api/agents/${AGENT_ID}/approved-rules`]: { status: 200, body: { rules: [RULE] } },
      [`DELETE ${REVOKE_PATH}`]: {
        status: 403,
        body: { error: { code: 'origin_mismatch', message: 'origin check failed' } },
      },
    };
    stubApi(handlers);
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText(APPROVED_RULE_ORIGIN_MISMATCH_MESSAGE)).toBeInTheDocument();
    expect(
      screen.queryByText('Only the owner or an administrator can revoke an approved rule.'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
