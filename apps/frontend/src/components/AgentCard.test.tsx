import { stubApi } from '@agents-jukebox/client-logic/testing';
import type { AgentSummary } from '@agents-jukebox/shared';
import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_OWNED,
  authenticatedApi,
  makeAgent,
  makeOfferingAgent,
  makePresence,
  toSummary,
} from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { AgentCard } from './AgentCard';

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderCard(agent: AgentSummary, variant: 'home' | 'dense' = 'home') {
  stubApi(authenticatedApi());
  return renderWithProviders(
    <AgentCard agent={agent} currentSub="user-1" onDelete={vi.fn()} variant={variant} />,
    { route: '/agents' },
  );
}

describe('AgentCard home (#380)', () => {
  it('offering name, role and provenance render', () => {
    const agent = toSummary(makeOfferingAgent());
    renderCard(agent);
    expect(screen.getByText('Coding Assistant')).toBeInTheDocument();
    expect(screen.getByText(/From/)).toHaveTextContent('From Paul');
    expect(screen.getByRole('link', { name: 'Paul' })).toHaveAttribute(
      'href',
      `/agents/${agent.id}`,
    );
  });

  it('a pre-037 offering row falls back to the harness name and the description', () => {
    const base = makeOfferingAgent().offering;
    const agent = toSummary(
      makeAgent({
        name: 'legacy',
        description: 'Data Analysis Assistant',
        harness: 'ompbox',
        ...(base !== undefined ? { offering: { ...base, name: undefined, role: undefined } } : {}),
      }),
    );
    renderCard(agent);
    expect(screen.getByText('Data Analysis Assistant')).toBeInTheDocument();
    expect(screen.getByText(/From/)).toHaveTextContent('From ompbox');
  });

  it('presence wins over the pod status; no presence + idle stop renders Sleeping', () => {
    const { unmount } = renderCard(
      toSummary(
        makeAgent({
          name: 'busy',
          status: 'running',
          presence: makePresence({ state: 'blocked' }),
        }),
      ),
    );
    expect(screen.getByText('Needs you')).toBeInTheDocument();
    unmount();

    renderCard(
      toSummary(makeAgent({ name: 'sleepy', status: 'off', stopReason: 'idle', presence: null })),
    );
    expect(screen.getByText('Sleeping')).toBeInTheDocument();
  });

  it('last activity uses the presence stamp; without presence it shows Updated', () => {
    const { unmount } = renderCard(
      toSummary(
        makeAgent({
          name: 'worked',
          presence: makePresence({
            state: 'working',
            kind: undefined,
            msg: undefined,
            lastActivityAt: new Date(Date.now() - 4 * 60_000).toISOString(),
          }),
        }),
      ),
    );
    expect(screen.getByText('Last activity 4m ago')).toBeInTheDocument();
    unmount();

    renderCard(
      toSummary(
        makeAgent({
          name: 'updated',
          presence: undefined,
          updatedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
        }),
      ),
    );
    expect(screen.getByText('Updated 4m ago')).toBeInTheDocument();
  });

  it('Open leads to the recorded primary: Chat and Terminal name their tab, unknown stays bare', () => {
    const cases = [
      ['chat', '?tab=chat'],
      ['terminal', '?tab=terminal'],
      [undefined, ''],
    ] as const;
    for (const [primaryInterface, suffix] of cases) {
      const agent = toSummary(makeAgent({ name: `go-${primaryInterface}`, primaryInterface }));
      const { unmount } = renderCard(agent);
      expect(screen.getByRole('link', { name: `Open go-${primaryInterface}` })).toHaveAttribute(
        'href',
        `/agents/${agent.id}${suffix}`,
      );
      unmount();
    }
  });

  it('Open is an external anchor for a running web agent and aria-disabled when stopped', () => {
    const running = toSummary(
      makeAgent({
        name: 'webby',
        status: 'running',
        primaryInterface: 'web',
        appPath: '/apps/webby/',
      }),
    );
    const { unmount } = renderCard(running);
    const link = screen.getByRole('link', { name: 'Open webby' });
    expect(link).toHaveAttribute('href', '/apps/webby/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    unmount();

    const stopped = { ...running, name: 'stopped-webby', status: 'off' as const };
    renderCard(stopped);
    expect(screen.getByRole('link', { name: 'Open stopped-webby' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('Open never leaves the agent page for a non-owner admin (#581)', () => {
    const stoppedWeb = toSummary(
      makeAgent({
        name: 'admin-webby',
        role: 'admin',
        status: 'running',
        primaryInterface: 'web',
        appPath: '/apps/webby/',
      }),
    );
    const { unmount } = renderCard(stoppedWeb);
    // Not the external app: the bare agent page, where the note replaces the
    // content tabs.
    expect(screen.getByRole('link', { name: 'Open admin-webby' })).toHaveAttribute(
      'href',
      `/agents/${stoppedWeb.id}`,
    );
    unmount();

    const chatAdmin = toSummary(
      makeAgent({ name: 'admin-chat', role: 'admin', primaryInterface: 'chat' }),
    );
    renderCard(chatAdmin);
    expect(screen.getByRole('link', { name: 'Open admin-chat' })).toHaveAttribute(
      'href',
      `/agents/${chatAdmin.id}`,
    );
  });

  it('dense: the pre-#380 card body, harness chip, lifecycle buttons and Delete render', () => {
    const agent = toSummary(AGENT_OWNED);
    renderCard(agent, 'dense');
    const card = screen.getByText('demo').closest('.pf-v6-c-card') as HTMLElement;
    expect(within(card).getByText('ompbox')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Start demo' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Delete demo' })).toBeInTheDocument();
    expect(card.className).toContain('pf-v6-c-card');
  });
});

describe('AgentCard owner names (#135)', () => {
  it.each(['home', 'dense'] as const)('%s: ownerName renders instead of the sub', (variant) => {
    const agent = { ...toSummary(AGENT_OWNED), ownerSub: 'user-2', ownerName: 'dana' };
    renderCard(agent, variant);
    expect(screen.getByText('Owner: dana')).toBeInTheDocument();
    expect(screen.queryByText('Owner: user-2')).not.toBeInTheDocument();
  });

  it.each(['home', 'dense'] as const)(
    '%s: an absent ownerName falls back to the sub; the caller still reads "you"',
    (variant) => {
      const agent = { ...toSummary(AGENT_OWNED), ownerSub: 'user-2' };
      renderCard(agent, variant);
      expect(screen.getByText('Owner: user-2')).toBeInTheDocument();
    },
  );

  it('the caller own row reads "you" even with a name present', () => {
    const agent = { ...toSummary(AGENT_OWNED), ownerName: 'alice' };
    renderCard(agent, 'home');
    expect(screen.getByText('Owner: you')).toBeInTheDocument();
    expect(screen.queryByText('Owner: alice')).not.toBeInTheDocument();
  });
});
